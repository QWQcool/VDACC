/**
 * Watchlist 关注清单与一键/定时增量同步（仅桌面端使用，严禁被 Android 引擎引用）。
 *
 * 设计口径：
 * - 数据落在 `<appDataDir>/watchlist.json`（支持 `VDL_WATCHLIST_FILE` 测试隔离），原子写入；
 * - 复用 `resolveBatchSource({ onlyNew: true })` 与 `normalizeBatchOptions`，跳过本地档案已落盘及已失效/私密条目；
 * - 预设在 add/update 时校验存在，但在 list 时容忍已被删除的自定义预设，避免旧清单整表读坏。
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCollectionTarget } from '../engines/bilibili_collection_core';
import { isPodcastFeedUrl } from '../engines/podcast_probe';
import { MAX_BATCH_ITEMS, normalizeBatchOptions, resolveBatchSource } from './batch_plan';
import { VdlError, fail } from './errors';
import { appDataDir } from './paths';
import { firstUrl, platformOf } from './platform';
import { getPreset } from './presets';
import { writeJsonAtomic } from './storage';
import type {
  BatchCounts, BatchDownloadOptions, BatchPreview, BatchPreviewItem,
  WatchCheckStatus, WatchItem, WatchKind,
} from './types';

const WATCH_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const VALID_KINDS = new Set<WatchKind>(['collection', 'playlist', 'album', 'parts', 'podcast']);
const VALID_STATUSES = new Set<WatchCheckStatus>(['idle', 'up_to_date', 'updates_available', 'synced', 'error']);
const DEFAULT_WATCH_LIMIT = 20;
const MIN_INTERVAL_MIN = 5;
const MAX_INTERVAL_MIN = 10080;

export const watchlistPath = () =>
  process.env.VDL_WATCHLIST_FILE || join(appDataDir(), 'watchlist.json');

function normalizeUrlKey(raw: string): string {
  const s = String(raw || '').trim();
  try {
    const u = new URL(s);
    // 网易云等站点把路由与资源 ID 放在 hash（如 /#/playlist?id=200），不能无条件清空 hash
    if (u.hash && !/^#\/|id=|hash=/i.test(u.hash)) u.hash = '';
    return u.toString().replace(/\/+$/, '').toLowerCase();
  } catch {
    return s.replace(/\/+$/, '').toLowerCase();
  }
}

function cleanName(raw: unknown, fallback: string): string {
  if (raw === undefined || raw === null) return fallback.slice(0, 80);
  const s = String(raw).replace(/\s+/g, ' ').trim();
  if (!s) return fallback.slice(0, 80);
  if (s.length > 80) throw new VdlError('bad_input', '关注名称不能超过 80 字');
  return s;
}

function validateId(raw: unknown): string {
  const id = String(raw || '').trim();
  if (!WATCH_ID_RE.test(id)) {
    throw new VdlError('bad_input', '关注 id 只能包含小写字母、数字、- 和 _，且长度 1–48');
  }
  return id;
}

function validateLimit(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_BATCH_ITEMS) {
    throw new VdlError('bad_input', `limit 必须是 1–${MAX_BATCH_ITEMS} 的整数`);
  }
  return n;
}

function validateIntervalMin(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || (n !== 0 && (n < MIN_INTERVAL_MIN || n > MAX_INTERVAL_MIN))) {
    throw new VdlError('bad_input', `intervalMin 必须是 0（仅手动）或 ${MIN_INTERVAL_MIN}–${MAX_INTERVAL_MIN} 的整数`);
  }
  return n;
}

function validateFormatId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') throw new VdlError('bad_input', 'formatId 必须是字符串');
  const v = raw.trim();
  if (!v) return undefined;
  if (v.length > 64) throw new VdlError('bad_input', 'formatId 过长');
  return v;
}

function validatePresetRef(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') throw new VdlError('bad_input', 'preset 必须是字符串');
  const id = raw.trim();
  if (!id) return undefined;
  if (!getPreset(id)) {
    throw new VdlError('not_found', `未找到下载预设：${id}`);
  }
  return id;
}

/** 识别并校验可纳入 Watchlist 的列表链接，拒绝已知不支持或任意非列表 URL。 */
export function inferWatchTarget(rawUrl: unknown, explicitKind?: unknown): { url: string; kind: WatchKind } {
  const input = String(rawUrl || '').trim();
  if (!input) throw new VdlError('bad_input', '请提供要关注的列表链接');
  const extracted = (firstUrl(input) || input).trim();
  if (!/^https?:\/\//i.test(extracted) && !/^BV[0-9A-Za-z]{10}\b/.test(extracted)) {
    throw new VdlError('bad_input', `无法识别的关注链接：${input}`);
  }

  if (/seriesdetail/i.test(extracted)) {
    throw new VdlError(
      'unsupported',
      'B站「系列」暂不支持关注同步（接口与合集不同）',
      '请改用合集页 collectiondetail?sid=... 或收藏夹 favlist?fid=...',
    );
  }

  const platform = platformOf(extracted);
  if (platform === 'kuwo' && /playlist/i.test(extracted)) {
    throw new VdlError('unsupported', '酷我歌单暂不支持（接口要求 csrf + kw_token，首页不下发）');
  }

  if (explicitKind !== undefined && explicitKind !== null && explicitKind !== '') {
    const k = String(explicitKind) as WatchKind;
    if (!VALID_KINDS.has(k)) {
      throw new VdlError('bad_input', `无效的关注类型：${k}（可选 collection、playlist、album、parts、podcast）`);
    }
    if (k === 'collection' && platform !== 'bilibili') {
      throw new VdlError('bad_input', 'collection 类型仅支持 B 站收藏夹或合集链接');
    }
    if ((k === 'album' || k === 'playlist') && !['netease', 'qq', 'kugou'].includes(platform)) {
      throw new VdlError('bad_input', `${k} 类型仅支持网易云、QQ 音乐或酷狗链接`);
    }
    if (k === 'parts' && platform !== 'bilibili') {
      throw new VdlError('bad_input', 'parts 类型仅支持 B 站稿件链接');
    }
    if (k === 'podcast' && (platform !== 'podcast' || !isPodcastFeedUrl(extracted))) {
      throw new VdlError('bad_input', 'podcast 类型仅支持小宇宙节目主页或播客 RSS 订阅链接');
    }
    return { url: extracted, kind: k };
  }

  if (platform === 'bilibili' && parseCollectionTarget(extracted.replace(/\/+$/, ''))) {
    return { url: extracted, kind: 'collection' };
  }
  if (platform === 'podcast' && isPodcastFeedUrl(extracted)) {
    return { url: extracted, kind: 'podcast' };
  }
  if (['netease', 'qq', 'kugou'].includes(platform)) {
    if (/playlist|special\/single|plist\/list|taoge\.html/i.test(extracted)) {
      return { url: extracted, kind: 'playlist' };
    }
    if (/album/i.test(extracted)) {
      return { url: extracted, kind: 'album' };
    }
  }
  if (platform === 'bilibili' && (/\/video\/BV[0-9A-Za-z]{10}|^BV[0-9A-Za-z]{10}\b/i.test(extracted))) {
    return { url: extracted, kind: 'parts' };
  }

  throw new VdlError(
    'bad_input',
    '仅支持关注 B 站收藏夹/合集/UP 主投稿/稍后再看/多 P、播客（小宇宙节目/RSS）、网易云/QQ/酷狗歌单或专辑链接',
  );
}

function normalizeStoredItem(raw: unknown): WatchItem {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('invalid item');
  }
  const obj = raw as Record<string, unknown>;
  const id = validateId(obj.id);
  const url = String(obj.url || '').trim();
  if (!url) throw new Error('missing url');
  const kind = typeof obj.kind === 'string' && VALID_KINDS.has(obj.kind as WatchKind)
    ? (obj.kind as WatchKind)
    : undefined;
  const preset = typeof obj.preset === 'string' && obj.preset.trim() ? obj.preset.trim() : undefined;
  const formatId = typeof obj.formatId === 'string' && obj.formatId.trim() ? obj.formatId.trim() : undefined;
  const limit = validateLimit(obj.limit);
  const intervalMin = validateIntervalMin(obj.intervalMin);
  const createdAt = Number.isFinite(Number(obj.createdAt)) ? Number(obj.createdAt) : Date.now();
  const updatedAt = Number.isFinite(Number(obj.updatedAt)) ? Number(obj.updatedAt) : createdAt;
  const lastStatus = typeof obj.lastStatus === 'string' && VALID_STATUSES.has(obj.lastStatus as WatchCheckStatus)
    ? (obj.lastStatus as WatchCheckStatus)
    : undefined;

  return {
    id,
    name: cleanName(obj.name, url),
    url,
    ...(kind ? { kind } : {}),
    ...(preset ? { preset } : {}),
    ...(formatId ? { formatId } : {}),
    ...(limit !== undefined ? { limit } : {}),
    enabled: obj.enabled !== false,
    ...(intervalMin !== undefined ? { intervalMin } : {}),
    createdAt,
    updatedAt,
    ...(obj.lastCheckedAt !== undefined && Number.isFinite(Number(obj.lastCheckedAt)) ? { lastCheckedAt: Number(obj.lastCheckedAt) } : {}),
    ...(obj.lastSyncedAt !== undefined && Number.isFinite(Number(obj.lastSyncedAt)) ? { lastSyncedAt: Number(obj.lastSyncedAt) } : {}),
    ...(lastStatus ? { lastStatus } : {}),
    ...(obj.lastTotal !== undefined && Number.isFinite(Number(obj.lastTotal)) ? { lastTotal: Number(obj.lastTotal) } : {}),
    ...(obj.lastNewCount !== undefined && Number.isFinite(Number(obj.lastNewCount)) ? { lastNewCount: Number(obj.lastNewCount) } : {}),
    ...(obj.lastArchivedSkipped !== undefined && Number.isFinite(Number(obj.lastArchivedSkipped)) ? { lastArchivedSkipped: Number(obj.lastArchivedSkipped) } : {}),
    ...(obj.lastBatchId !== undefined ? { lastBatchId: obj.lastBatchId === null ? null : String(obj.lastBatchId) } : {}),
    ...(obj.lastError !== undefined ? { lastError: obj.lastError === null ? null : String(obj.lastError) } : {}),
  };
}

function saveItems(items: WatchItem[], file: string) {
  writeJsonAtomic(file, { schema: 1, items });
}

export function listWatchlist(file = watchlistPath()): WatchItem[] {
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.items) ? parsed.items : null);
    if (!list) throw new Error('invalid shape');
    return list.map((item: unknown) => normalizeStoredItem(item));
  } catch (err) {
    if (err instanceof VdlError && err.code === 'config_invalid') throw err;
    throw new VdlError('config_invalid', '关注清单文件 watchlist.json 无法读取或格式损坏', '备份并修复 watchlist.json 后重试');
  }
}

export function getWatchItem(id: string, file = watchlistPath()): WatchItem | null {
  const key = String(id || '').trim();
  if (!key) return null;
  return listWatchlist(file).find((item) => item.id === key) || null;
}

export function addWatchItem(raw: unknown, file = watchlistPath()): WatchItem {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new VdlError('bad_input', '关注项必须是 JSON 对象');
  }
  const input = raw as Record<string, unknown>;
  const { url, kind } = inferWatchTarget(input.url, input.kind);
  const items = listWatchlist(file);

  const id = input.id !== undefined && input.id !== null && String(input.id).trim() !== ''
    ? validateId(input.id)
    : `w_${randomBytes(4).toString('hex')}`;
  if (items.some((item) => item.id === id)) {
    throw new VdlError('job_conflict', `关注 id 已存在：${id}`);
  }

  const urlKey = normalizeUrlKey(url);
  if (items.some((item) => normalizeUrlKey(item.url) === urlKey)) {
    throw new VdlError('job_conflict', '该链接已在关注清单中');
  }

  const preset = validatePresetRef(input.preset);
  const formatId = validateFormatId(input.formatId !== undefined ? input.formatId : input.format_id);
  const limit = validateLimit(input.limit) ?? DEFAULT_WATCH_LIMIT;
  const intervalMin = validateIntervalMin(input.intervalMin !== undefined ? input.intervalMin : input.interval_min) ?? 0;
  const enabled = input.enabled !== false;
  const now = Date.now();

  const item: WatchItem = {
    id,
    name: cleanName(input.name, url),
    url,
    kind,
    ...(preset ? { preset } : {}),
    ...(formatId ? { formatId } : {}),
    limit,
    enabled,
    intervalMin,
    createdAt: now,
    updatedAt: now,
    lastStatus: 'idle',
  };
  items.push(item);
  saveItems(items, file);
  return item;
}

export function updateWatchItem(id: string, patch: unknown, file = watchlistPath()): WatchItem {
  const key = validateId(id);
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new VdlError('bad_input', '更新参数必须是 JSON 对象');
  }
  const input = patch as Record<string, unknown>;
  const items = listWatchlist(file);
  const idx = items.findIndex((item) => item.id === key);
  if (idx < 0) throw new VdlError('not_found', `未找到关注项：${key}`);

  const current = items[idx];
  const next: WatchItem = { ...current };

  if (input.url !== undefined || input.kind !== undefined) {
    const target = inferWatchTarget(
      input.url !== undefined ? input.url : current.url,
      input.kind !== undefined ? input.kind : current.kind,
    );
    const urlKey = normalizeUrlKey(target.url);
    if (items.some((other, i) => i !== idx && normalizeUrlKey(other.url) === urlKey)) {
      throw new VdlError('job_conflict', '该链接已在关注清单中');
    }
    next.url = target.url;
    next.kind = target.kind;
  }

  if (input.name !== undefined) {
    next.name = cleanName(input.name, next.url);
  }
  if (input.preset !== undefined) {
    const preset = validatePresetRef(input.preset);
    if (preset) next.preset = preset;
    else delete next.preset;
  }
  const rawFormat = input.formatId !== undefined ? input.formatId : input.format_id;
  if (rawFormat !== undefined) {
    const fmt = validateFormatId(rawFormat);
    if (fmt) next.formatId = fmt;
    else delete next.formatId;
  }
  if (input.limit !== undefined) {
    const lim = validateLimit(input.limit);
    if (lim !== undefined) next.limit = lim;
    else delete next.limit;
  }
  const rawInterval = input.intervalMin !== undefined ? input.intervalMin : input.interval_min;
  if (rawInterval !== undefined) {
    const iv = validateIntervalMin(rawInterval);
    if (iv !== undefined) next.intervalMin = iv;
    else delete next.intervalMin;
  }
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') throw new VdlError('bad_input', 'enabled 必须是布尔值');
    next.enabled = input.enabled;
  }

  next.updatedAt = Date.now();
  items[idx] = next;
  saveItems(items, file);
  return next;
}

export function removeWatchItem(id: string, file = watchlistPath()): boolean {
  const key = validateId(id);
  const items = listWatchlist(file);
  const next = items.filter((item) => item.id !== key);
  if (next.length === items.length) return false;
  saveItems(next, file);
  return true;
}

export function isWatchItemDue(item: WatchItem, now = Date.now()): boolean {
  if (!item.enabled) return false;
  const interval = item.intervalMin || 0;
  if (interval <= 0) return false;
  return (now - (item.lastCheckedAt || 0)) >= interval * 60_000;
}

export interface WatchSyncItemResult {
  id: string;
  name: string;
  url: string;
  ok: boolean;
  upToDate: boolean;
  total?: number;
  newCount: number;
  archivedSkipped: number;
  unavailableCount?: number;
  batchId?: string | null;
  counts?: BatchCounts;
  items: BatchPreviewItem[];
  warnings?: string[];
  error?: { code: string; message: string; next_action: string };
}

export interface WatchSyncSummary {
  schema: 2;
  ok: boolean;
  preview: boolean;
  upToDate: boolean;
  checked: number;
  withUpdates: number;
  synced: number;
  failed: number;
  totalNew: number;
  totalArchivedSkipped: number;
  items: WatchSyncItemResult[];
}

export interface WatchSyncOptions {
  outDir: string;
  id?: string;
  ids?: string[];
  preview?: boolean;
  dueOnly?: boolean;
  limit?: number;
  windowSize?: number;
  file?: string;
}

export interface WatchSyncDeps {
  resolveSource?: typeof resolveBatchSource;
  submitBatch?: (
    item: WatchItem,
    preview: BatchPreview,
    options: BatchDownloadOptions,
  ) => Promise<{ batchId?: string | null; counts?: BatchCounts; items?: unknown[]; failed?: number }>;
  now?: () => number;
}

/** 对关注清单执行增量检查或同步，并把状态回写 `watchlist.json`。 */
export async function syncWatchlist(
  opts: WatchSyncOptions,
  deps: WatchSyncDeps = {},
): Promise<WatchSyncSummary> {
  const file = opts.file || watchlistPath();
  const previewMode = opts.preview === true;
  const nowFn = deps.now || Date.now;
  const resolveSource = deps.resolveSource || resolveBatchSource;

  const allItems = listWatchlist(file);
  let targetIds: string[];

  if (opts.id !== undefined && String(opts.id).trim() !== '') {
    const key = validateId(opts.id);
    if (!allItems.some((item) => item.id === key)) {
      throw new VdlError('not_found', `未找到关注项：${key}`);
    }
    targetIds = [key];
  } else if (opts.ids?.length) {
    const seen = new Set<string>();
    targetIds = [];
    for (const rawId of opts.ids) {
      const key = validateId(rawId);
      if (!allItems.some((item) => item.id === key)) {
        throw new VdlError('not_found', `未找到关注项：${key}`);
      }
      if (!seen.has(key)) {
        seen.add(key);
        targetIds.push(key);
      }
    }
  } else {
    const now = nowFn();
    targetIds = allItems
      .filter((item) => item.enabled && (!opts.dueOnly || isWatchItemDue(item, now)))
      .map((item) => item.id);
  }

  if (!targetIds.length) {
    return {
      schema: 2,
      ok: true,
      preview: previewMode,
      upToDate: true,
      checked: 0,
      withUpdates: 0,
      synced: 0,
      failed: 0,
      totalNew: 0,
      totalArchivedSkipped: 0,
      items: [],
    };
  }

  if (!previewMode && !deps.submitBatch) {
    throw new VdlError('internal', '缺少 submitBatch 执行器');
  }

  const results: WatchSyncItemResult[] = [];
  let checked = 0;
  let withUpdates = 0;
  let synced = 0;
  let failed = 0;
  let totalNew = 0;
  let totalArchivedSkipped = 0;

  for (const id of targetIds) {
    const idx = allItems.findIndex((item) => item.id === id);
    if (idx < 0) continue;
    const item = allItems[idx];
    const now = nowFn();
    checked += 1;

    try {
      const limit = opts.limit !== undefined ? validateLimit(opts.limit)! : (item.limit ?? DEFAULT_WATCH_LIMIT);
      const previewRes = await resolveSource(
        {
          url: item.url,
          kind: item.kind,
          onlyNew: true,
          outDir: opts.outDir,
          limit,
          preset: item.preset,
          formatId: item.formatId,
        },
        previewMode ? 'preview' : 'submit',
      );

      const downloadable = previewRes.items.filter((it) => it.state === 'ok');
      const unavailableCount = previewRes.items.length - downloadable.length;
      const warnings = [...(previewRes.warnings || [])];
      if (unavailableCount > 0) {
        warnings.push(`跳过 ${unavailableCount} 条已失效或私密条目`);
      }
      const archivedSkipped = previewRes.archivedSkipped ?? 0;

      // 首次拉取时若名称仍是原始链接，自动回填远端标题便于识别
      if ((!item.name || item.name === item.url.slice(0, 80)) && previewRes.title) {
        item.name = previewRes.title.replace(/\s+/g, ' ').trim().slice(0, 80) || item.name;
      }

      totalArchivedSkipped += archivedSkipped;
      item.lastCheckedAt = now;
      item.lastTotal = previewRes.total;
      item.lastArchivedSkipped = archivedSkipped;
      item.updatedAt = now;

      if (downloadable.length === 0) {
        item.lastStatus = 'up_to_date';
        item.lastNewCount = 0;
        item.lastError = null;
        results.push({
          id: item.id,
          name: item.name,
          url: item.url,
          ok: true,
          upToDate: true,
          total: previewRes.total,
          newCount: 0,
          archivedSkipped,
          ...(unavailableCount ? { unavailableCount } : {}),
          items: [],
          ...(warnings.length ? { warnings } : {}),
        });
      } else if (previewMode) {
        withUpdates += 1;
        totalNew += downloadable.length;
        item.lastStatus = 'updates_available';
        item.lastNewCount = downloadable.length;
        item.lastError = null;
        results.push({
          id: item.id,
          name: item.name,
          url: item.url,
          ok: true,
          upToDate: false,
          total: previewRes.total,
          newCount: downloadable.length,
          archivedSkipped,
          ...(unavailableCount ? { unavailableCount } : {}),
          items: downloadable,
          ...(warnings.length ? { warnings } : {}),
        });
      } else {
        withUpdates += 1;
        totalNew += downloadable.length;
        const options = normalizeBatchOptions(
          { preset: item.preset, formatId: item.formatId || '' },
          downloadable,
        );
        const subRes = await deps.submitBatch!(
          item,
          { ...previewRes, items: downloadable },
          options,
        );
        const failCount = subRes.failed ?? 0;
        item.lastSyncedAt = now;
        item.lastNewCount = downloadable.length;
        item.lastBatchId = subRes.batchId ?? null;
        if (failCount > 0) {
          failed += 1;
          item.lastStatus = 'error';
          item.lastError = `${failCount} 项下载失败`;
        } else {
          synced += 1;
          item.lastStatus = 'synced';
          item.lastError = null;
        }
        results.push({
          id: item.id,
          name: item.name,
          url: item.url,
          ok: failCount === 0,
          upToDate: false,
          total: previewRes.total,
          newCount: downloadable.length,
          archivedSkipped,
          ...(unavailableCount ? { unavailableCount } : {}),
          batchId: subRes.batchId ?? null,
          ...(subRes.counts ? { counts: subRes.counts } : {}),
          items: downloadable,
          ...(warnings.length ? { warnings } : {}),
        });
      }
    } catch (err) {
      failed += 1;
      const { error } = fail('watchlist', 'ts', err);
      item.lastCheckedAt = now;
      item.lastStatus = 'error';
      item.lastError = error.message;
      item.updatedAt = now;
      results.push({
        id: item.id,
        name: item.name,
        url: item.url,
        ok: false,
        upToDate: false,
        newCount: 0,
        archivedSkipped: 0,
        items: [],
        error,
      });
    }
  }

  saveItems(allItems, file);

  return {
    schema: 2,
    ok: failed === 0,
    preview: previewMode,
    upToDate: failed === 0 && withUpdates === 0,
    checked,
    withUpdates,
    synced,
    failed,
    totalNew,
    totalArchivedSkipped,
    items: results,
  };
}
