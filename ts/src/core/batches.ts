/**
 * 统一批量任务持久化与滚动入队管理器（`ts-batches.json`）。
 *
 * 为什么独立于 `ts-jobs.json`：单个任务历史只保留最近 100 条终态，
 * 200 条以内的长列表如果一次性全塞进任务队列，既会占满热历史窗口，
 * 也会在并发下创建大量孤立请求；这里由服务侧按窗口滚动入队，重启后未完成项标 `interrupted` 且不自动开跑。
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { jobStorePath } from './backend';
import { matchesMediaArchive } from './archive';
import { fail as failBody, VdlError } from './errors';
import { jailedPath } from './security';
import { writeJsonAtomic } from './storage';
import type {
  Batch, BatchCounts, BatchDownloadOptions, BatchItem, BatchPreview,
  BatchRetryMode, BatchStatus, BatchSummary, Job,
} from './types';

const MAX_FINISHED_BATCHES = 50;

export const batchStorePath = () => resolve(
  process.env.VDL_BATCH_STORE || join(dirname(jobStorePath()), 'ts-batches.json'),
);

/** 统计批次各状态计数（`skipped` 统计已完成的复用/跳过项，`interrupted` 统计中断项）。 */
export function computeBatchCounts(items: BatchItem[]): BatchCounts {
  const counts: BatchCounts = {
    total: items.length, pending: 0, queued: 0, running: 0,
    done: 0, failed: 0, cancelled: 0, skipped: 0, interrupted: 0,
  };
  for (const item of items) {
    if (item.status === 'pending') counts.pending += 1;
    else if (item.status === 'queued') counts.queued += 1;
    else if (item.status === 'running') counts.running += 1;
    else if (item.status === 'done') {
      counts.done += 1;
      if (item.skipped === true) counts.skipped += 1;
    } else if (item.status === 'failed') {
      counts.failed += 1;
      if (item.error?.code === 'interrupted') counts.interrupted += 1;
    } else if (item.status === 'cancelled') {
      counts.cancelled += 1;
    }
  }
  return counts;
}

/** 按成员终态归并批次状态。仍有活跃或待入队成员时保持 `running`。 */
export function computeBatchStatus(items: BatchItem[], _cancelRequested?: boolean): BatchStatus {
  const counts = computeBatchCounts(items);
  if (counts.pending > 0 || counts.queued > 0 || counts.running > 0) return 'running';
  if (counts.total > 0 && counts.done === counts.total) return 'done';
  if (counts.done > 0) return 'partial';
  if (counts.cancelled > 0 && counts.failed === 0) return 'cancelled';
  return 'failed';
}

/** 返回不含 `items` 明细的轻量批次摘要，供列表与 SSE 广播使用。 */
export function summarizeBatch(batch: Batch): BatchSummary {
  const { items: _items, ...summary } = batch;
  return summary;
}

/** 按状态过滤并分页裁剪批次成员明细，避免大列表一次性塞满接口或 MCP 上下文。 */
export function sliceBatch(
  batch: Batch,
  opts: { offset?: number; limit?: number; status?: string } = {},
) {
  const offset = opts.offset === undefined ? 0 : Number(opts.offset);
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new VdlError('bad_input', 'offset 必须是非负整数');
  }
  const limit = opts.limit === undefined ? 200 : Number(opts.limit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw new VdlError('bad_input', 'limit 必须是 1–200 的整数');
  }
  const filter = opts.status && opts.status !== 'all' ? opts.status : '';
  const filtered = filter ? batch.items.filter((item) => item.status === filter) : batch.items;
  const items = filtered.slice(offset, offset + limit);
  const next = offset + items.length;
  return {
    ...summarizeBatch(batch),
    itemsTotal: filtered.length,
    offset,
    limit,
    hasMore: next < filtered.length,
    nextOffset: next < filtered.length ? next : null,
    items,
  };
}

function artifactIntact(outDir: string, filePath: string | null | undefined, expectedBytes?: number | null): boolean {
  if (!filePath) return false;
  const safe = jailedPath(outDir, filePath);
  if (!safe) return false;
  try {
    const stat = statSync(safe);
    return stat.isFile() && stat.size > 0 && (expectedBytes == null || stat.size === expectedBytes);
  } catch {
    return false;
  }
}

export interface BatchManagerDeps {
  enqueueItem: (item: BatchItem, options: BatchDownloadOptions) => { job: Job; reused: boolean };
  cancelJob: (jobId: string) => void;
  onUpdate: (batch: Batch) => void;
  getOutDir: () => string;
}

function syncItemFromJob(item: BatchItem, job: Job, reused?: boolean) {
  item.jobId = job.id;
  if (reused !== undefined) item.reused = reused;
  item.status = job.status;
  item.percent = job.percent;
  item.bytes = job.bytes;
  item.path = job.path ?? null;
  item.skipped = job.skipped === true || (item.reused === true && job.status === 'done');
  if (job.artifacts) item.artifacts = job.artifacts;
  if (job.warnings) item.warnings = job.warnings;
  item.error = job.error ? { ...job.error } : null;
  if (job.finishedAt !== undefined) item.finishedAt = job.finishedAt;
}

function recompute(batch: Batch) {
  batch.counts = computeBatchCounts(batch.items);
  batch.status = computeBatchStatus(batch.items, batch.cancelRequested);
  batch.updatedAt = Date.now();
  if (batch.status !== 'running' && batch.finishedAt === undefined) {
    batch.finishedAt = batch.updatedAt;
  } else if (batch.status === 'running') {
    delete batch.finishedAt;
  }
}

export function createBatchManager(deps: BatchManagerDeps) {
  const batches = new Map<string, Batch>();
  const order: string[] = [];
  // 只追踪本进程中仅由批次持有的活跃任务。重启会把旧活跃项标记为中断。
  const batchOnlyJobs = new Set<string>();

  function save() {
    const active = order.filter((id) => batches.get(id)?.status === 'running');
    const finished = order.filter((id) => batches.get(id)?.status !== 'running').slice(-MAX_FINISHED_BATCHES);
    const keep = new Set([...active, ...finished]);
    writeJsonAtomic(batchStorePath(), {
      batches: order.filter((id) => keep.has(id)).map((id) => batches.get(id)),
    });
  }

  function load() {
    batches.clear();
    order.length = 0;
    batchOnlyJobs.clear();
    const storeFile = batchStorePath();
    if (!existsSync(storeFile)) return;
    let interrupted = false;
    try {
      const data = JSON.parse(readFileSync(storeFile, 'utf8'));
      if (!Array.isArray(data.batches)) throw new Error('invalid batch store');
      const now = Date.now();
      for (const batch of data.batches as Batch[]) {
        if (!batch || !batch.id || !Array.isArray(batch.items)) continue;
        for (const item of batch.items) {
          if (item.status === 'pending' || item.status === 'queued' || item.status === 'running') {
            interrupted = true;
            const pendingOnly = item.status === 'pending';
            item.status = 'failed';
            item.error = {
              code: 'interrupted',
              message: pendingOnly ? '上次会话中断，尚未开始入队' : '上次会话中断，未完成',
            };
            item.finishedAt = now;
          }
        }
        recompute(batch);
        batches.set(batch.id, batch);
        order.push(batch.id);
      }
    } catch {
      throw new VdlError('history_invalid', '批次历史无法读取或格式无效', '备份并修复 ts-batches.json 后重启；原文件未改动');
    }
    if (interrupted) save();
  }

  function pump() {
    for (const id of order) {
      const batch = batches.get(id);
      if (!batch || batch.status !== 'running' || batch.cancelRequested) continue;
      let changed = false;
      let active = batch.items.filter((it) => it.status === 'queued' || it.status === 'running').length;
      while (active < batch.windowSize) {
        const next = batch.items.find((it) => it.status === 'pending');
        if (!next) break;
        changed = true;
        try {
          const { job, reused } = deps.enqueueItem(next, batch.options);
          syncItemFromJob(next, job, reused);
          if (next.status === 'queued' || next.status === 'running') {
            if (!reused) batchOnlyJobs.add(job.id);
            active += 1;
          }
        } catch (err) {
          next.status = 'failed';
          next.error = failBody('ts', err).error;
          next.finishedAt = Date.now();
        }
      }
      if (changed) {
        recompute(batch);
        save();
        deps.onUpdate(batch);
      }
    }
  }

  function create(
    preview: BatchPreview,
    options: BatchDownloadOptions,
    opts: { windowSize?: number; title?: string } = {},
  ): Batch {
    const now = Date.now();
    const items: BatchItem[] = preview.items.map((item) => {
      if (item.state !== 'ok') {
        return {
          ...item,
          status: 'failed',
          error: {
            code: 'item_unavailable',
            message: item.state === 'private' ? '条目无访问权限（私密）' : '条目已失效或被删除',
          },
          finishedAt: now,
        };
      }
      return { ...item, status: 'pending', percent: 0, bytes: 0 };
    });
    const batch: Batch = {
      id: `b_${randomBytes(4).toString('hex')}`,
      kind: preview.kind,
      title: opts.title || preview.title,
      ...(preview.sourceUrl ? { sourceUrl: preview.sourceUrl } : {}),
      options,
      windowSize: opts.windowSize || 8,
      status: 'running',
      counts: computeBatchCounts(items),
      createdAt: now,
      updatedAt: now,
      ...(preview.warnings.length ? { warnings: [...preview.warnings] } : {}),
      items,
    };
    recompute(batch);
    batches.set(batch.id, batch);
    order.push(batch.id);
    try {
      save();
    } catch (err) {
      batches.delete(batch.id);
      order.pop();
      throw err;
    }
    pump();
    if (batch.status !== 'running' || batch.counts.pending === batch.items.length) {
      deps.onUpdate(batch);
    }
    return batch;
  }

  function onJobUpdate(job: Job, persist: boolean) {
    if (job.status !== 'queued' && job.status !== 'running') batchOnlyJobs.delete(job.id);
    let anyTerminal = false;
    for (const id of order) {
      const batch = batches.get(id);
      if (!batch) continue;
      let matched = false;
      for (const item of batch.items) {
        if (item.jobId !== job.id) continue;
        matched = true;
        if (persist) {
          syncItemFromJob(item, job);
        } else {
          item.percent = job.percent;
          item.bytes = job.bytes;
        }
      }
      if (!matched) continue;
      if (persist) {
        recompute(batch);
        save();
        deps.onUpdate(batch);
        if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') {
          anyTerminal = true;
        }
      }
    }
    if (anyTerminal) pump();
  }

  function cancel(id: string): Batch {
    const batch = batches.get(id);
    if (!batch) throw new VdlError('not_found', '批次不存在');
    if (batch.status !== 'running') {
      throw new VdlError('bad_input', `批次已结束（${batch.status}）`, '使用 retry 重试或重新创建批次');
    }
    batch.cancelRequested = true;
    const now = Date.now();
    const sharedJobs = new Set<string>();
    for (const other of batches.values()) {
      if (other === batch || other.status !== 'running' || other.cancelRequested) continue;
      for (const item of other.items) {
        if (item.jobId && (item.status === 'queued' || item.status === 'running')) sharedJobs.add(item.jobId);
      }
    }
    const toCancelJobs = new Set<string>();
    for (const item of batch.items) {
      if (item.status !== 'pending' && item.status !== 'queued' && item.status !== 'running') continue;
      if (item.jobId && batchOnlyJobs.has(item.jobId) && !sharedJobs.has(item.jobId)) {
        toCancelJobs.add(item.jobId);
        continue;
      }
      // 共享下载继续为其他请求服务。解除关联后，它的进度与终态不能再改写本项。
      delete item.jobId;
      item.status = 'cancelled';
      item.error = { code: 'cancelled', message: '用户取消' };
      item.finishedAt = now;
    }
    recompute(batch);
    save();
    deps.onUpdate(batch);
    for (const jobId of toCancelJobs) deps.cancelJob(jobId);
    return batch;
  }

  function retry(
    id: string,
    opts: { mode?: BatchRetryMode; force?: boolean } = {},
  ): { batch: Batch; retried: number } {
    const batch = batches.get(id);
    if (!batch) throw new VdlError('not_found', '批次不存在');
    if (batch.status === 'running') {
      throw new VdlError('bad_input', '批次仍在运行中，完成后再重试');
    }
    const mode = opts.mode || 'incomplete';
    if (!['incomplete', 'failed', 'missing', 'all'].includes(mode)) {
      throw new VdlError('bad_input', 'mode 必须是 incomplete、failed、missing 或 all');
    }
    const outDir = deps.getOutDir();
    let retried = 0;
    for (const item of batch.items) {
      if (item.state === 'gone' || item.state === 'private') continue;
      const isIncomplete = item.status === 'failed' || item.status === 'cancelled';
      const hasMissingArtifact = item.status === 'done' && (
        (item.artifacts?.length && (
          item.artifacts.some((a) => a.status === 'missing')
          || item.artifacts.some((a) => a.status === 'saved'
            && (!artifactIntact(outDir, a.path, a.bytes) || !matchesMediaArchive(a, outDir)))
        ))
        || (!item.artifacts?.length && item.path && !artifactIntact(outDir, item.path, item.bytes))
      );
      const shouldRetry = mode === 'all'
        || ((mode === 'incomplete' || mode === 'failed') && isIncomplete)
        || (mode === 'missing' && (isIncomplete || hasMissingArtifact));
      if (!shouldRetry) continue;
      item.status = 'pending';
      delete item.jobId;
      delete item.reused;
      delete item.skipped;
      item.percent = 0;
      item.bytes = 0;
      delete item.error;
      delete item.finishedAt;
      retried += 1;
    }
    if (retried > 0) {
      batch.cancelRequested = false;
      if (opts.force !== undefined) {
        if (opts.force) batch.options.force = true;
        else delete batch.options.force;
      }
      recompute(batch);
      save();
      pump();
      deps.onUpdate(batch);
    }
    return { batch, retried };
  }

  return {
    load,
    save,
    list: () => order.map((id) => summarizeBatch(batches.get(id)!)).filter(Boolean),
    get: (id: string) => batches.get(id),
    hasActive: () => order.some((id) => batches.get(id)?.status === 'running'),
    findByJobId: (jobId: string) => {
      for (const id of order) {
        const batch = batches.get(id);
        const item = batch?.items.find((it) => it.jobId === jobId);
        if (batch && item) return { batch, item };
      }
      return null;
    },
    create,
    pump,
    onJobUpdate,
    retainForDirectRequest(jobId: string) { batchOnlyJobs.delete(jobId); },
    cancel,
    retry,
  };
}
