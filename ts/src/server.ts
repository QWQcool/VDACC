import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { dirname, join, normalize, resolve } from 'node:path';

import { claimStore, jobStorePath, waitForBackend } from './core/backend';
import { bundledPage } from './web_assets';
import { planAlbum } from './core/album';
import { normalizeSubtitleOptions, requireBili, requiresBiliOptions, transcribeLanguage, wantsSubtitles } from './core/bili_options';
import { DownloadCancelled } from './core/cancel';
import { loadConfig, saveConfig } from './core/config';
import { createMediaClip } from './core/clip';
import { mergeRegisteredBilingualSubtitles } from './core/bilingual_subtitles';
import { exportMarkdownBundle } from './core/markdown_export';
import { addWatchItem, isWatchItemDue, listWatchlist, removeWatchItem, syncWatchlist, updateWatchItem } from './core/watchlist';
import { handleRpc, httpCaller } from './mcp';
import { applyPresetOptions, deletePreset, listPresets, savePreset } from './core/presets';
import { fail, VdlError } from './core/errors';
import { fetchMediaStream, jailedPath, originAllowed } from './core/security';
import { writeJsonAtomic } from './core/storage';
import { UA } from './core/http';
import { platformOf } from './core/platform';
import { pickSha256For, runDoctor } from './core/doctor';
import { matchActiveJob, reusableHistory, type JobRequest } from './core/jobmatch';
import { retryPicture, shopSelection } from './core/shop_selection';
import { runOperation } from './core/operation';
import { currentLimitBytesPerSec, setLimitBytesPerSec } from './core/rate';
import { getDouyin, previewDouyin, probeDouyin } from './engines/douyin';
import { getShop, probeShop } from './engines/douyin_shop';
import { getXiaohongshu, previewXiaohongshu, probeXiaohongshu } from './engines/xiaohongshu';
import { fetchPodcastFeed, getPodcast, isPodcastFeedUrl, previewPodcast, probePodcast } from './engines/podcast';
import { getWechat, probeWechat } from './engines/wechat';
import { GalleryImageError } from './core/gallery';
import { resolveTarget } from './core/dispatch';
import {
  albumTracks as neteaseAlbum, playlistTracks as neteasePlaylist,
  expandShortLink, previewNetease, getNetease, probeNetease,
} from './engines/netease';
import { albumTracks as qqAlbum, playlistTracks as qqPlaylist, getQQ, previewQQ, probeQQ } from './engines/qq';
import { getKuwo, probeKuwo } from './engines/kuwo';
import { searchMusic } from './engines/music_search';
import { albumTracks as kugouAlbum, playlistTracks as kugouPlaylist, getKugou, probeKugou } from './engines/kugou';
import { canHandle as canSniff, getSniff, probeSniff } from './engines/sniff';
import {
  getBilibiliApi, inspectBilibiliApi, previewBilibili, previewBilibiliAudio, probeBilibiliApi, refetchSidecars, sidecarWarnings,
} from './engines/bilibili_api';
import {
  SITES as AUTH_SITES, authErrorOf, clearAuthError, login as authLogin,
  noteAuthError, status as authStatus, verify as authVerify,
} from './auth';
import { QR_SITES, logoutSite as qrLogout, qrGenerate, qrPoll, type QrSite } from './auth_qr';
import { renewStatus } from './auth_renew';
import { fetchCollection, parseCollectionTarget } from './engines/bilibili_collection';
import { findChromiumBrowser, revealCommand } from './core/paths';
import { componentPath, genericInstalled, getGeneric, probeGeneric, ytdlpAssetName } from './engines/generic';
import { MUSIC_SITES, shopImageFields, type Batch, type BatchRetryMode, type DownloadOptions, type Job, type ProbeResult } from './core/types';
import { buildArtifacts, refreshArtifacts } from './core/artifacts';
import { applyTranscribeHook } from './core/transcribe';
import { getArchivedAssetMeta, listArchivedArtifacts, recordArtifacts } from './core/archive';
import { reindexLibrary, searchLibrary } from './core/library';
import { createBatchManager, sliceBatch, summarizeBatch } from './core/batches';
import { normalizeBatchOptions, normalizeBatchWindow, resolveBatchSource } from './core/batch_plan';
import { AmbiguousArtifactError, readRegisteredTextArtifact, selectReadableArtifact } from './core/text_read';
import type { DownloadArtifact } from './core/types';

const argv = process.argv.slice(2);
const flag = (name: string, def: string) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};

let PORT = Number(flag('--port', argv.includes('--open') ? '8765' : '8780'));
let TOKEN = flag('--token', randomBytes(24).toString('hex'));
// 双击启动器时用：服务起来后把带 token 的地址交给默认浏览器，省掉手动复制
const OPEN = argv.includes('--open');
const CONFIG = loadConfig();
// --concurrency N：启动时一次性覆盖设置里的并发（仍夹在 1–4），落盘后设置面板也能看到
const CONCURRENCY_FLAG = Number(flag('--concurrency', ''));
let OUT = resolve(flag('-o', CONFIG.outDir || join(process.cwd(), '下载')));
const WEB = join(import.meta.dir, '..', '..', 'web');
let STORE = jobStorePath();
// 限速是进程级配置，每条下载流单独执行。
setLimitBytesPerSec(CONFIG.limitRate || 0);

const jobs = new Map<string, Job>();
const order: string[] = [];
const queue: string[] = [];
let activeWorkers = 0;
let persistenceWarning = '';

const clients = new Set<ReadableStreamDefaultController>();
const encoder = new TextEncoder();

function loadStore() {
  jobs.clear();
  order.length = 0;
  queue.length = 0;
  if (!existsSync(STORE)) return;
  let interrupted = false;
  try {
    const data = JSON.parse(readFileSync(STORE, 'utf8'));
    if (!Array.isArray(data.jobs)) throw new Error('invalid job store');
    for (const job of data.jobs) {
      if (!job || !job.id) continue;
      if (job.status === 'queued' || job.status === 'running') {
        interrupted = true;
        job.status = 'failed';
        job.error = { code: 'interrupted', message: '上次会话中断，未完成' };
        job.finishedAt = Date.now();
      }
      jobs.set(job.id, job);
      order.push(job.id);
    }
  } catch {
    // 损坏时停止启动，避免一次新下载覆盖用户仍可能恢复的历史。
    throw new VdlError('history_invalid', '任务历史无法读取或格式无效', '备份并修复 ts-jobs.json 后重启；原文件未改动');
  }
  // 首次接管即固定中断时间，避免每次重启都重写这些任务的结束时间。
  if (interrupted) writeJsonAtomic(STORE, { jobs: Array.from(jobs.values()) });
}

function saveStore() {
  // 活跃任务不能被“最近 100 条”挤出，否则重启会悄悄丢掉已接受的队列。
  const finished = order.filter((id) => !['queued', 'running'].includes(jobs.get(id)!.status)).slice(-100);
  const keep = new Set([...finished, ...order.filter((id) => ['queued', 'running'].includes(jobs.get(id)!.status))]);
  writeJsonAtomic(STORE, { jobs: order.filter((id) => keep.has(id)).map((id) => jobs.get(id)) });
  persistenceWarning = '';
}

// 账号在线校验要打三个站点的网络，缓存 20 秒，避免界面每次打开都等十几秒
let authCache: { at: number; rows: Awaited<ReturnType<typeof authVerify>> } | null = null;
const authLogins = new Set<string>();

/** 状态迁移立即落盘；运行中的磁盘失败可见，但不把已下载文件误判成失败。 */
function scheduleSave() {
  try { saveStore(); }
  catch {
    persistenceWarning = '任务历史保存失败，请检查用户数据目录权限和磁盘空间';
    console.error('[storage_write_failed] ' + persistenceWarning);
  }
}


function emit(job: Job) {
  const payload = `data: ${JSON.stringify({ type: 'job', job })}\n\n`;
  for (const client of clients) {
    try { client.enqueue(encoder.encode(payload)); } catch { clients.delete(client); }
  }
}

function emitBatch(batch: Batch) {
  const payload = `data: ${JSON.stringify({ type: 'batch', batch: summarizeBatch(batch) })}\n\n`;
  for (const client of clients) {
    try { client.enqueue(encoder.encode(payload)); } catch { clients.delete(client); }
  }
}

/** 删除/清空后让所有界面同步移除，否则刷新前会看到「幽灵任务」。 */
function emitRemoved(ids: string[]) {
  if (!ids.length) return;
  const payload = `data: ${JSON.stringify({ type: 'job-removed', ids })}\n\n`;
  for (const client of clients) {
    try { client.enqueue(encoder.encode(payload)); } catch { clients.delete(client); }
  }
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status, headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function failBody(platform: string, err: unknown) {
  return fail(platform, 'ts-server', err);
}

async function probeUrl(url: string): Promise<ProbeResult> {
  // 短链可能是短视频也可能是抖音商城：先解析归属（见 core/dispatch.ts）
  const resolved = await resolveTarget(url);
  url = resolved.target;
  switch (resolved.platform) {
    case 'douyin': return probeDouyin(url);
    case 'douyin-shop': return probeShop(url);
    case 'xiaohongshu': return probeXiaohongshu(url);
    case 'podcast': return probePodcast(url);
    case 'wechat': return probeWechat(url);
    case 'netease': return probeNetease(url);
    case 'qq': return probeQQ(url);
    case 'kuwo': return probeKuwo(url);
    case 'kugou': return probeKugou(url);
    case 'bilibili': return probeBilibiliApi(url);
    default: {
      if (canSniff(url)) return probeSniff(url);
      if (loadConfig().allowGeneric && genericInstalled()) return probeGeneric(url);
      throw new VdlError('engine_unavailable', `暂不支持这个站点: ${url}`,
        genericInstalled() ? '在设置里启用「通用解析」后重试' : '在设置里下载 yt-dlp 组件');
    }
  }
}

async function downloadUrl(url: string, formatId: string,
                             opts: DownloadOptions = {}) {
  const resolved = await resolveTarget(url);
  if ((opts.imageIndices || opts.detailIndices) && !['douyin-shop', 'douyin', 'xiaohongshu', 'wechat'].includes(resolved.platform)) {
    throw new VdlError('bad_input', '选图只支持图集或商城商品');
  }
  url = resolved.target;
  const tplOpts = {
    dirTemplate: opts.dirTemplate, fileTemplate: opts.fileTemplate,
    metadata: opts.metadata, force: opts.force,
  };
  switch (resolved.platform) {
    case 'douyin': return getDouyin(url, formatId, OUT, opts);
    case 'douyin-shop': return getShop(url, formatId, OUT, opts);
    case 'xiaohongshu': return getXiaohongshu(url, formatId, OUT, opts);
    case 'podcast': return getPodcast(url, formatId, OUT, opts);
    case 'wechat': return getWechat(url, formatId, OUT, opts);
    case 'netease': return getNetease(url, formatId, OUT, {
      lyricsOnly: opts.lyricsOnly, translateLyrics: opts.lyricsTranslate, ...tplOpts,
    });
    case 'qq': return getQQ(url, formatId, OUT, tplOpts);
    case 'kuwo': return getKuwo(url, formatId, OUT, tplOpts);
    case 'kugou': return getKugou(url, formatId, OUT, tplOpts);
    case 'bilibili': return getBilibiliApi(url, formatId, OUT, opts);
    default: {
      if (canSniff(url)) return getSniff(url, formatId, OUT, tplOpts);
      if (loadConfig().allowGeneric && genericInstalled()) {
        return getGeneric(url, formatId, OUT, tplOpts);
      }
      throw new VdlError('engine_unavailable', `暂不支持这个站点: ${url}`,
        '在设置里启用通用解析并下载组件');
    }
  }
}

/** 显示名只做轻量清洗：单行、去首尾空白、最多 120 字符（不参与落盘命名）。 */
function displayName(value: unknown): string | undefined {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, 120) : undefined;
}

function createJob(opts: JobRequest): Job {
  const { url, formatId, name } = opts;
  return {
    id: randomBytes(4).toString('hex'), url, formatId: formatId || '',
    ...(name ? { name } : {}),
    status: 'queued', percent: 0, bytes: 0, total: 0, createdAt: Date.now(),
    ...(wantsSubtitles(opts, formatId) ? { subs: true } : {}),
    ...(opts.subLang ? { subLang: opts.subLang } : {}),
    ...(opts.subLangs?.length ? { subLangs: opts.subLangs } : {}),
    ...(opts.subFormats?.length ? { subFormats: opts.subFormats } : {}),
    ...(opts.chapters ? { chapters: true } : {}),
    ...(opts.danmaku ? { danmaku: true } : {}),
    ...(opts.cover ? { cover: true } : {}),
    // 歌词开关：false 不落字段，任务 JSON 里不出现无意义的 `lyricsOnly:false`
    ...(opts.lyricsOnly ? { lyricsOnly: true } : {}),
    ...(opts.lyricsTranslate ? { lyricsTranslate: true } : {}),
    ...(opts.metadata ? { metadata: true } : {}),
    ...(opts.transcribe ? { transcribe: true } : {}),
    ...(opts.transcribeLang ? { transcribeLang: opts.transcribeLang } : {}),
    ...(opts.force ? { force: true } : {}),
    ...(opts.preset ? { preset: opts.preset } : {}),
    ...(opts.dirTemplate ? { dirTemplate: opts.dirTemplate } : {}),
    ...(opts.fileTemplate ? { fileTemplate: opts.fileTemplate } : {}),
    ...shopSelection(opts),
  };
}

/** 整批先检查冲突（包括批次内部），统一持久化后再启动，避免失败时已有部分任务在下载。 */
function enqueueJobs(requests: JobRequest[], force = false): { created: Job[]; reused: Job[] } {
  const created: Job[] = [];
  const reused: Job[] = [];
  const candidates = [...jobs.values()];
  for (const request of requests) {
    let duplicate: Job | undefined;
    for (const job of candidates) {
      const match = matchActiveJob(job, request);
      if (match === 'conflict') {
        throw new VdlError('job_conflict', '同一链接的下载选项或档位冲突，本批未创建新任务',
          '等待同链接任务结束，或将不同选项的任务分开重试');
      }
      if (match === 'reuse') {
        if (job.cancelRequested) {
          throw new VdlError('job_conflict', `任务 ${job.id} 正在取消`, '等待该任务结束后重试');
        }
        duplicate = job;
      }
    }
    if (duplicate) { reused.push(duplicate); continue; }
    if (!force) {
      const latest = candidates.findLast(job => job.url === request.url);
      if (latest && reusableHistory(latest, request, OUT)) {
        reused.push(latest);
        continue;
      }
    }
    const job = createJob(request);
    candidates.push(job);
    created.push(job);
  }
  if (!created.length) return { created, reused };
  for (const job of created) {
    jobs.set(job.id, job);
    order.push(job.id);
  }
  try { saveStore(); }
  catch (err) {
    for (const job of created) jobs.delete(job.id);
    order.splice(order.length - created.length, created.length);
    throw err;
  }
  for (const job of created) queue.push(job.id);
  void pump();
  return { created, reused };
}

function submitJobs(requests: JobRequest[], force = false) {
  const result = enqueueJobs(requests, force);
  for (const job of result.reused) batchManager.retainForDirectRequest(job.id);
  return result;
}

function cancelJobById(id: string): Job {
  const job = jobs.get(id);
  if (!job) throw new VdlError('not_found', '任务不存在');
  if (['done', 'failed', 'cancelled'].includes(job.status)) {
    throw new VdlError('bad_input', `任务已结束（${job.status}）`, '查询该任务查看结果');
  }
  job.cancelRequested = true;
  if (job.status === 'queued') {
    // 排队任务当场结束，移出队列以免 worker 再发一次终态并改写结束时间。
    const index = queue.indexOf(job.id);
    if (index >= 0) queue.splice(index, 1);
    job.status = 'cancelled';
    job.error = { code: 'cancelled', message: '用户取消' };
    job.finishedAt = Date.now();
  }
  emit(job);
  scheduleSave();
  batchManager.onJobUpdate(job, true);
  return job;
}

const batchManager = createBatchManager({
  enqueueItem(item, options) {
    const res = enqueueJobs([{
      url: item.url,
      formatId: options.formatId,
      name: item.name,
      cover: options.cover,
      subs: options.subs,
      subLang: options.subLang,
      subLangs: options.subLangs,
      subFormats: options.subFormats,
      chapters: options.chapters,
      danmaku: options.danmaku,
      lyricsOnly: options.lyricsOnly,
      lyricsTranslate: options.lyricsTranslate,
      metadata: options.metadata,
      transcribe: options.transcribe,
      transcribeLang: options.transcribeLang,
      preset: options.preset,
      dirTemplate: options.dirTemplate,
      fileTemplate: options.fileTemplate,
      force: options.force,
    }], options.force === true);
    return {
      job: res.created[0] || res.reused[0],
      reused: res.reused.length > 0 && !res.created.length,
    };
  },
  cancelJob(jobId) {
    const job = jobs.get(jobId);
    if (job && (job.status === 'queued' || job.status === 'running')) {
      cancelJobById(jobId);
    }
  },
  onUpdate(batch) {
    emitBatch(batch);
  },
  getOutDir() {
    return OUT;
  },
});

/** 并发数来自设置，但硬上限 4；改设置后下一次 pump 生效，不需要重启。 */
function workerLimit(): number {
  let n = 1;
  try {
    n = Number(loadConfig().concurrency || 1);
  } catch {
    // 配置损坏时按 1 个 worker 跑：不能让队列因为读配置失败整体停摆
  }
  return Math.min(Math.max(Math.trunc(n) || 1, 1), 4);
}

function pump(): void {
  const limit = workerLimit();
  while (activeWorkers < limit && queue.length) void runOne();
}

async function runOne(): Promise<void> {
  const id = queue.shift();
  if (!id) return;
  const job = jobs.get(id);
  if (!job) { pump(); return; }
  activeWorkers += 1;
  try {
    await runJob(job);
  } finally {
    activeWorkers -= 1;
    pump();
  }
}

/** 只复制引擎确认的附属结果，保留任务自己的下载开关。补取失败时也要同步空值。 */
function jobSidecars(out: Omit<Awaited<ReturnType<typeof refetchSidecars>>, 'sourceId'>) {
  return {
    srtStatus: out.srtStatus, srtCid: out.srtCid,
    srt: out.srt, srtCount: out.srtCount, srtLang: out.srtLang, srtReason: out.srtReason,
    ...(out.subtitles ? { subtitles: out.subtitles } : {}),
    danmakuXml: out.danmaku, danmakuAss: out.danmakuAss, danmakuCount: out.danmakuCount,
    danmakuRendered: out.danmakuRendered, danmakuSkipped: out.danmakuSkipped,
    danmakuSupported: out.danmakuSupported,
    danmakuReason: out.danmakuReason, danmakuAssReason: out.danmakuAssReason,
  };
}

async function runJob(job: Job): Promise<void> {
  if (job) {
    job.status = 'running';
    scheduleSave();
    emit(job);
    batchManager.onJobUpdate(job, true);
    try {
      const out = await runOperation(async () => {
        const dlOpts: DownloadOptions = {
          cover: job.cover, subs: job.subs, danmaku: job.danmaku,
          subLang: job.subLang, subLangs: job.subLangs, subFormats: job.subFormats, chapters: job.chapters,
          lyricsOnly: job.lyricsOnly, lyricsTranslate: job.lyricsTranslate, metadata: job.metadata,
          transcribe: job.transcribe, transcribeLang: job.transcribeLang, force: job.force,
          preset: job.preset, dirTemplate: job.dirTemplate, fileTemplate: job.fileTemplate,
          imageIndices: job.imageIndices, detailIndices: job.detailIndices, imageKeys: job.imageKeys,
        };
        const rawOut = await downloadUrl(job.url, job.formatId, dlOpts);
        return applyTranscribeHook(rawOut, OUT, dlOpts);
      }, {
        cancelled: () => !!job.cancelRequested,
        progress(written, total) {
          job.bytes = written;
          job.total = total;
          job.percent = total ? Math.min(99.9, Math.round((written / total) * 1000) / 10) : 0;
          emit(job);
          batchManager.onJobUpdate(job, false);
        },
      });
      Object.assign(job, {
        status: 'done', percent: 100, bytes: out.bytes, total: out.bytes,
        path: out.path, skipped: out.skipped, finishedAt: Date.now(),
        artifacts: buildArtifacts(out, job.formatId, job),
        ...('cover' in out ? { coverPath: out.cover } : {}),
        ...('actualFormat' in out ? { actualFormat: out.actualFormat } : {}),
        ...('lyricsFiles' in out ? { lyricsFiles: out.lyricsFiles } : {}),
        ...('noteFile' in out ? { noteFile: out.noteFile } : {}),
        ...('metadataFile' in out ? { metadataFile: out.metadataFile } : {}),
        ...('imageFiles' in out ? shopImageFields(out) : {}),
        ...('srt' in out ? jobSidecars(out) : {}),
        ...('chapterStatus' in out ? {
          chapterStatus: out.chapterStatus, chapterCount: out.chapterCount, chapterReason: out.chapterReason,
        } : {}),
        warnings: out.warnings || [],
      });
      recordArtifacts(job.artifacts!, OUT, {
        subtitles: job.subtitles,
        chaptersEmbedded: job.chapterStatus === 'embedded',
        item: (out as any).itemMeta,
      });
    } catch (err) {
      if (err instanceof DownloadCancelled) {
        job.status = 'cancelled';
        job.error = { code: 'cancelled', message: '用户取消' };
      } else {
        job.status = 'failed';
        job.error = failBody('ts', err).error;
        if (err instanceof GalleryImageError) {
          const out = err.result;
          Object.assign(job, {
            ...shopImageFields(out), artifacts: buildArtifacts(out, job.formatId, job),
            ...(out.noteFile ? { noteFile: out.noteFile } : {}),
            ...(out.metadataFile ? { metadataFile: out.metadataFile } : {}),
            bytes: out.bytes, total: 0, warnings: out.warnings,
            percent: Math.round(100 * (out.imageFiles.length + out.detailImageFiles.length + (out.livePhotoFiles?.length || 0)) / Math.max(1, out.pictures.length)),
            ...(out.bytes ? { path: out.path } : {}),
          });
        }
      }
      job.finishedAt = Date.now();
    } finally {
      scheduleSave();
      if (persistenceWarning) job.warnings = [...(job.warnings || []), persistenceWarning];
      emit(job);
      batchManager.onJobUpdate(job, true);
    }
  }
}

function authorized(req: Request, url: URL): boolean {
  const authHeader = req.headers.get('authorization') || '';
  const bearer = /^Bearer\s+(.+)$/i.exec(authHeader.trim())?.[1]?.trim() || '';
  const token = url.searchParams.get('token') || req.headers.get('x-vdl-token') || bearer;
  return !!TOKEN && token === TOKEN;
}

let LAN = argv.includes('--lan');

export interface ServeOptions {
  port?: number;
  token?: string;
  lan?: boolean;
  /** 可选输出目录覆盖（便于测试和嵌入式启动直接隔离输出目录）。 */
  outDir?: string;
  /** 直接调用 startServer 时可要求打开页面。 */
  open?: boolean;
  instance?: string;
  background?: boolean;
}

/** 仅持有历史写锁的入口加载队列。测试可在隔离目录直接启动服务。 */
export function startServer(opts: ServeOptions = {}) {
  if (opts.port !== undefined) PORT = opts.port;
  if (opts.token !== undefined) TOKEN = opts.token;
  if (opts.lan !== undefined) LAN = opts.lan;

  if (!TOKEN) throw new Error('本地服务需要非空令牌');
  // 同进程多次调用 startServer（如隔离测试）时环境变量与配置可能已切换，按最新值解析路径。
  const currentConfig = loadConfig();
  OUT = opts.outDir ? resolve(opts.outDir) : resolve(flag('-o', currentConfig.outDir || join(process.cwd(), '下载')));
  STORE = jobStorePath();
  loadStore();
  batchManager.load();
  mkdirSync(OUT, { recursive: true });
  if (Number.isInteger(CONCURRENCY_FLAG) && CONCURRENCY_FLAG >= 1 && CONCURRENCY_FLAG <= 4) {
    try { saveConfig({ concurrency: CONCURRENCY_FLAG }); }
    catch { console.warn('并发设置未写入，本次按原配置运行'); }
  }
  let lastActivity = Date.now();
  let stopping = false;
  let watchSyncRunning = false;
  const MCP_SESSION_TTL_MS = 2 * 60 * 60_000;
  const MCP_MAX_SESSIONS = 64;
  const mcpSessions = new Map<string, { createdAt: number; lastSeenAt: number }>();
  const pruneMcpSessions = (now = Date.now()) => {
    for (const [sid, meta] of mcpSessions) {
      if (now - meta.lastSeenAt > MCP_SESSION_TTL_MS) mcpSessions.delete(sid);
    }
  };
  const mcpDepsFor = (port: number) => ({ call: httpCaller(`http://127.0.0.1:${port}`, TOKEN) });
  const runWatchSync = async (raw: Record<string, unknown>) => {
    if (watchSyncRunning) {
      throw new VdlError('job_conflict', '关注清单正在检查或同步中，请稍候');
    }
    const windowSize = normalizeBatchWindow(raw.windowSize !== undefined ? raw.windowSize : raw.window_size);
    const preview = raw.preview === true;
    const dueOnly = raw.dueOnly === true || raw.due_only === true;
    const ids = Array.isArray(raw.ids) ? raw.ids.map((x) => String(x)) : undefined;
    const id = raw.id !== undefined && raw.id !== null && String(raw.id).trim() !== '' ? String(raw.id).trim() : undefined;
    const limit = raw.limit !== undefined && raw.limit !== null && raw.limit !== '' ? Number(raw.limit) : undefined;
    watchSyncRunning = true;
    try {
      const summary = await syncWatchlist({
        outDir: OUT,
        id,
        ids,
        preview,
        dueOnly,
        limit,
        windowSize,
      }, {
        submitBatch: async (item, batchPreview, options) => {
          const batch = batchManager.create(batchPreview, options, {
            windowSize,
            title: item.name || batchPreview.title,
          });
          return { batchId: batch.id, counts: batch.counts };
        },
      });
      return { ...summary, watchlist: listWatchlist() };
    } finally {
      watchSyncRunning = false;
    }
  };
  const busy = () => activeWorkers > 0 || queue.length > 0 || authLogins.size > 0 || batchManager.hasActive() || watchSyncRunning;
  const server = Bun.serve({
  hostname: LAN ? '0.0.0.0' : '127.0.0.1',
  port: PORT,
  // SSE 每 15s 才发一次 ping，而 Bun 默认 idleTimeout 是 10s：
  // 到点就把连接掐掉（浏览器报 ERR_INCOMPLETE_CHUNKED_ENCODING），前端只能不停重连。
  // 这里放宽到 120s，给心跳留出余量。
  idleTimeout: 120,
  async fetch(req, listener) {
    return runOperation(async () => {
    try {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === '/.well-known/vdacc-instance' && opts.instance) {
      return new Response(opts.instance, { headers: { 'Cache-Control': 'no-store' } });
    }
    if (stopping) return new Response('stopping', { status: 503 });

    // 静态页不需要 token（前端自己带 token 调接口）；/mcp 必须走鉴权与同源 Origin 校验
    if (!path.startsWith('/api/') && path !== '/mcp') {
      if (req.method !== 'GET') return new Response('method not allowed', { status: 405 });
      let rel = path === '/' ? '/vue/index.html' : path;
      if (rel.endsWith('/')) rel += 'index.html';
      if (Bun.embeddedFiles.length) return bundledPage(rel);
      const file = jailedPath(WEB, normalize(join(WEB, rel)));
      if (!file) {
        return new Response('not found', { status: 404 });
      }
      // 页面/脚本/样式必须每次回源校验。以前这里只返回 Bun.file，没有 Cache-Control：
      // 浏览器按「Last-Modified 至今的 10%」做启发式缓存，于是**同步了远端改动、也重启了服务，
      // 页面仍是几天前的旧 JS**（缩略图画廊根本不渲染，看起来像抓不到图）。本地服务校验一次
      // 只花几百字节，别为了这点开销把「明明改好了却看不到」的坑留给自己。
      // 图片/字体这类内容寻址资源不加，保持默认。
      const cacheable = /\.(?:html|js|mjs|css|json)$/i.test(rel);
      return new Response(Bun.file(file), {
        headers: cacheable ? { 'Cache-Control': 'no-cache' } : {},
      });
    }

    if (!authorized(req, url)) return json({ ok: false, error: { code: 'unauthorized', message: 'token 无效' } }, 401);
    if (!originAllowed(req, process.env.VDL_ALLOW_ORIGIN)) return json({ ok: false, error: { code: 'forbidden', message: 'Origin 不被允许' } }, 403);

    lastActivity = Date.now();

    if (path === '/mcp') {
      pruneMcpSessions();
      const reqSessionId = (req.headers.get('mcp-session-id') || '').trim();
      if (req.method === 'DELETE') {
        if (!reqSessionId) {
          return json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Missing Mcp-Session-Id' } }, 400);
        }
        if (!mcpSessions.delete(reqSessionId)) {
          return json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unknown or expired MCP session' } }, 404);
        }
        return new Response(null, { status: 204 });
      }
      if (req.method === 'GET') {
        if (reqSessionId) {
          const sess = mcpSessions.get(reqSessionId);
          if (!sess) {
            return json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unknown or expired MCP session' } }, 404);
          }
          sess.lastSeenAt = Date.now();
        }
        if (!(req.headers.get('accept') || '').includes('text/event-stream')) {
          return new Response('Method Not Allowed', { status: 405 });
        }
        let pingTimer: ReturnType<typeof setInterval> | null = null;
        const stream = new ReadableStream({
          start(c) {
            c.enqueue(encoder.encode(': connected\n\n'));
            pingTimer = setInterval(() => {
              if (stopping) {
                try { c.close(); } catch { /* 已关闭 */ }
                if (pingTimer) clearInterval(pingTimer);
                return;
              }
              try { c.enqueue(encoder.encode(': ping\n\n')); } catch { if (pingTimer) clearInterval(pingTimer); }
            }, 15_000);
            req.signal.addEventListener('abort', () => {
              if (pingTimer) clearInterval(pingTimer);
              try { c.close(); } catch { /* 已关闭 */ }
            }, { once: true });
          },
          cancel() {
            if (pingTimer) clearInterval(pingTimer);
          },
        });
        const headers = new Headers({
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
        });
        if (reqSessionId) headers.set('Mcp-Session-Id', reqSessionId);
        return new Response(stream, { status: 200, headers });
      }
      if (req.method !== 'POST') {
        return new Response('Method Not Allowed', { status: 405 });
      }
      let body: unknown;
      try {
        body = await req.json();
      } catch {
        return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
      }
      const isBatch = Array.isArray(body);
      const messages = isBatch ? body : [body];
      if (!messages.length || messages.length > 20 || messages.some((m) => !m || typeof m !== 'object' || Array.isArray(m))) {
        return json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }, 400);
      }
      const isInit = messages.some((m) => (m as Record<string, unknown>).method === 'initialize');
      let sessionId = reqSessionId;
      if (isInit) {
        if (mcpSessions.size >= MCP_MAX_SESSIONS) {
          const oldest = [...mcpSessions.entries()].sort((a, b) => a[1].lastSeenAt - b[1].lastSeenAt)[0]?.[0];
          if (oldest) mcpSessions.delete(oldest);
        }
        sessionId = randomBytes(16).toString('hex');
        const now = Date.now();
        mcpSessions.set(sessionId, { createdAt: now, lastSeenAt: now });
      } else if (reqSessionId) {
        const sess = mcpSessions.get(reqSessionId);
        if (!sess) {
          return json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unknown or expired MCP session' } }, 404);
        }
        sess.lastSeenAt = Date.now();
      }
      const deps = mcpDepsFor(listener.port!);
      const replies: unknown[] = [];
      for (const msg of messages) {
        const reply = await handleRpc(msg, deps);
        if (reply !== null) replies.push(reply);
      }
      const headers = new Headers();
      if (sessionId) headers.set('Mcp-Session-Id', sessionId);
      if (!replies.length) return new Response(null, { status: 202, headers });
      const payload = isBatch ? replies : replies[0];
      const accept = req.headers.get('accept') || '';
      if (accept.includes('text/event-stream') && !accept.includes('application/json')) {
        headers.set('Content-Type', 'text/event-stream');
        headers.set('Cache-Control', 'no-cache');
        return new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, { status: 200, headers });
      }
      headers.set('Content-Type', 'application/json');
      headers.set('Cache-Control', 'no-store');
      return new Response(JSON.stringify(payload), { status: 200, headers });
    }

    if (path === '/api/backend/stop' && req.method === 'POST') {
      if (!opts.background || busy() || listener.pendingRequests > clients.size + 1) {
        return json({ ok: false, error: { code: 'busy', message: '仅可停止没有在途任务或请求的自动后台。前台服务请在原窗口关闭。' } }, 409);
      }
      stopping = true;
      for (const client of clients) {
        try { client.close(); } catch { /* 浏览器已断开 */ }
      }
      void listener.stop(false);
      return json({ ok: true });
    }

    if (path === '/api/health') {
      const cfg = loadConfig();
      return json({
        // 与根 package.json / ts/package.json 保持一致（server 要能单独编译成 exe，不读文件）
        ok: true, version: '4.7.0', schema: 2, outDir: OUT,
        jobs: order.length, engine: 'ts',
        theme: (cfg.theme || 'light'),
        limitRate: currentLimitBytesPerSec(),
        // qrSites 决定「登录」按钮走扫码弹层还是走电脑上的 Edge。
        capabilities: {
          qrSites: QR_SITES,
          musicSearch: MUSIC_SITES,
          historyReuse: true,
          batches: true,
          read: true,
          library: true,
          watchlist: true,
          clip: true,
          bilingualSubtitles: true,
          markdownExport: true,
          mcpHttp: true,
          transcribe: Boolean(cfg.transcribe?.enabled && cfg.transcribe?.command),
        },
        warnings: persistenceWarning ? [persistenceWarning] : [],
      });
    }

    if (path === '/api/events') {
      let controller: ReadableStreamDefaultController;
      let timer: ReturnType<typeof setInterval>;
      const stream = new ReadableStream({
        start(c) {
          controller = c;
          clients.add(c);
          // 每次重连立即发送快照，补回断线期间丢失的终态，不依赖后续任务事件。
          for (const job of jobs.values()) c.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'job', job })}\n\n`));
          for (const batch of batchManager.list()) {
            c.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'batch', batch })}\n\n`));
          }
          c.enqueue(encoder.encode(': connected\n\n'));
          timer = setInterval(() => {
            try { c.enqueue(encoder.encode(': ping\n\n')); }
            catch { clearInterval(timer); clients.delete(c); }
          }, 15000);
          timer.unref();
        },
        cancel() { clearInterval(timer); clients.delete(controller); },
      });
      return new Response(stream, {
        headers: {
          'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        },
      });
    }

    if (path === '/api/search' && req.method === 'POST') {
      const body = await req.json().catch(() => null);
      const result = await searchMusic(body || {});
      return json(result, result.ok ? 200 : 502);
    }

    if (path === '/api/probe' && req.method === 'POST') {
      const body = (await req.json().catch(() => null)) || {};
      const target = String(body.url || '').trim();
      if (!target) return json({ ok: false, error: { code: 'bad_input', message: '缺少 url' } }, 400);
      try {
        if (body.inspectOnly === true) {
          requireBili(target);
          return json(await inspectBilibiliApi(target));
        }
        return json(await probeUrl(target));
      } catch (err) {
        return json(failBody('ts', err));
      }
    }

    // 收藏夹 / 合集：只返回一页列表，下载仍由用户逐条勾选后走 /api/jobs。
    // 不做「一键全下」——这里的职责是"让用户看见并挑"，不是替他决定。
    if (path === '/api/collection' && req.method === 'POST') {
      const body = (await req.json().catch(() => null)) || {};
      const input = String(body.url || body.id || '').trim();
      const target = parseCollectionTarget(input, body.kind);
      if (!target) {
        // 「系列」与「合集」是两套 id（都会撞数字），把系列 id 当 season_id 查有可能
        // 返回**另一个合集**，所以这里明确说「不支持」，而不是硬查一次
        if (/seriesdetail/i.test(input)) {
          return json({
            ok: false,
            error: {
              code: 'unsupported',
              message: 'B站「系列」暂不支持（系列与合集的接口不同）',
              next_action: '用合集页地址 space.bilibili.com/<uid>/channel/collectiondetail?sid=… 或收藏夹 favlist?fid=…',
            },
          }, 400);
        }
        return json({
          ok: false,
          error: {
            code: 'bad_input',
            message: '认不出这是收藏夹、合集、UP 主投稿还是稍后再看',
            next_action: '粘贴收藏夹（favlist?fid=…）、合集（collectiondetail?sid=…）、UP 主投稿（space.bilibili.com/<uid>/video）或稍后再看（bilibili.com/list/watchlater）链接',
          },
        }, 400);
      }
      try {
        const page = await fetchCollection(target, Number(body.page) || 1);
        return json({ ok: true, ...page });
      } catch (err) {
        return json(failBody('ts', err));
      }
    }

    // 专辑 / 歌单曲目预览：只列前 20（planAlbum），下载仍由 /api/jobs 逐首建任务。
    // 网易云的歌单与专辑在「一批 20 首 + nextOffset」这件事上完全同形，所以共用这个端点：
    // 路径里带 playlist 或显式 body.kind='playlist' 才走歌单，裸数字仍按专辑（不改变既有行为）。
    if (path === '/api/album' && req.method === 'POST') {
      const body = (await req.json().catch(() => null)) || {};
      const target = String(body.url || '').trim();
      if (!target) return json({ ok: false, error: { code: 'bad_input', message: '缺少 url' } }, 400);
      const platform = platformOf(target);
      // 酷我歌单单独说清楚原因：接口要 `csrf` + `kw_token`，而首页/搜索页/H5 页都不下发它
      // （2026-11-11 实测），不是"我们忘了支持"。
      if (platform === 'kuwo' && /playlist/i.test(target)) {
        return json({
          ok: false,
          error: {
            code: 'unsupported',
            message: '酷我歌单暂不支持（接口要求 csrf + kw_token，首页不下发）',
          },
        }, 400);
      }
      if (platform === 'podcast' && isPodcastFeedUrl(target)) {
        const offset = Number(body.offset) || 0;
        try {
          const feed = await fetchPodcastFeed(target);
          const tracks = feed.episodes.map((ep) => ({
            id: ep.id,
            title: ep.title,
            author: ep.author || feed.author,
            url: ep.sourceUrl,
            state: ep.state,
            duration_ms: ep.durationMs,
          }));
          const plan = planAlbum(tracks, offset);
          return json({
            ok: true,
            album: {
              id: feed.id,
              title: feed.title,
              cover: feed.cover,
              total: feed.episodes.length,
              kind: 'podcast',
            },
            tracks: plan.take,
            dropped: plan.dropped,
            offset: plan.offset,
            hasMore: plan.hasMore,
            nextOffset: plan.nextOffset,
            warnings: feed.warnings || [],
          });
        } catch (err) {
          return json(failBody('ts', err));
        }
      }
      if (platform !== 'netease' && platform !== 'qq' && platform !== 'kugou') {
        return json({
          ok: false,
          error: { code: 'unsupported', message: '专辑 / 歌单 / 播客列表只支持 网易云 / QQ 音乐 / 酷狗 / 播客（小宇宙节目或 RSS）' },
        }, 400);
      }
      // offset 用于「加载下一批」：单批仍最多 20 首，不按整个列表硬下
      const offset = Number(body.offset) || 0;
      try {
        // 网易云 App 分享的 163cn.tv 短链要先跟跳转才知道是专辑还是歌单；
        // 其它输入原样返回（不发请求，也不改变既有行为）。短链失效要如实报，不能吞成「识别不出 ID」。
        const resolved = platform === 'netease' ? await expandShortLink(target) : target;
        // 各家歌单链接形状不同：网易云 `/playlist`、QQ `/playlist/<数字>` 或 `taoge.html`、
        // 酷狗 `/special/single/<id>.html` 或 `/plist/list/<id>`
        const wantsPlaylist = body.kind === 'playlist'
          || (platform === 'netease' && /\/playlist\b/i.test(resolved))
          || (platform === 'qq' && (/\/playlist\//i.test(resolved) || /taoge\.html/i.test(resolved)))
          || (platform === 'kugou' && (/\/special\/single\//i.test(resolved) || /\/plist\/list\//i.test(resolved)));
        const info = platform === 'netease'
          ? (wantsPlaylist ? await neteasePlaylist(resolved) : await neteaseAlbum(resolved))
          : platform === 'kugou'
            ? (wantsPlaylist ? await kugouPlaylist(resolved) : await kugouAlbum(resolved))
            : (wantsPlaylist ? await qqPlaylist(resolved) : await qqAlbum(resolved));
        const plan = planAlbum(info.tracks, offset);
        return json({
          ok: true,
          album: {
            id: info.id, title: info.title, cover: info.cover, total: info.tracks.length,
            kind: info.kind || 'album',
          },
          tracks: plan.take,
          dropped: plan.dropped,
          offset: plan.offset,
          hasMore: plan.hasMore,
          nextOffset: plan.nextOffset,
          // 曲目数对不上 / 部分曲目拿不到详情这类事实，跟着响应一起给界面
          warnings: info.warnings || [],
        });
      } catch (err) {
        return json(failBody('ts', err));
      }
    }

    // 只读诊断：ffmpeg / 组件 / 目录 / 凭据，不下载、不改配置
    if (path === '/api/doctor' && req.method === 'GET') {
      try {
        return json(await runDoctor());
      } catch (err) {
        return json(failBody('ts', err));
      }
    }

    // 账号状态：本地是否有凭据 + 在线是否仍有效（缓存 20s）
    if (path === '/api/auth' && req.method === 'GET') {
      const local = authStatus();
      if (!authCache || Date.now() - authCache.at > 20000) {
        try {
          authCache = { at: Date.now(), rows: await authVerify() };
        } catch {
          authCache = { at: Date.now(), rows: [] };
        }
      }
      const bySite = new Map((authCache?.rows || []).map((r) => [r.site, r]));
      return json({
        ok: true,
        // lastError 是"上次登录为什么失败"，跟凭据状态分开报——两者可以同时存在
        sites: local.map((r) => ({
          ...r,
          online: bySite.get(r.site) || null,
          lastError: authErrorOf(r.site),
        })),
        loggingIn: [...authLogins],
      });
    }

    // 扫码登录（B站 / 网易云）：一两个 HTTP 往返就能登完，不需要 Edge / Playwright / profile 锁。
    // 轮询由前端发起（1.5s 一次），服务端不挂后台任务，页面关掉就不会有残留循环。
    const qrMatch = /^\/api\/auth\/([a-z]+)\/qrcode$/.exec(path);
    if (qrMatch && QR_SITES.includes(qrMatch[1] as QrSite)) {
      const site = qrMatch[1] as QrSite;
      if (req.method === 'POST') {
        try {
          return json({ ok: true, site, ...(await qrGenerate(site)) });
        } catch (err) {
          return json(failBody('ts', err));
        }
      }
      if (req.method === 'GET') {
        const key = url.searchParams.get('key') || '';
        if (!key) return json({ ok: false, error: { code: 'bad_input', message: '缺少 key' } }, 400);
        try {
          const result = await qrPoll(site, key);
          // 扫码是"黑盒"流程：平台给的状态码必须留在日志里，否则出错只能靠用户截图猜
          console.error(`[qr] site=${site} state=${result.state} code=${result.rawCode ?? '-'} msg=${result.message}`);
          // 凭据一变就立刻让 /api/auth 的 20s 缓存失效，否则登完还要等半分钟才显示
          if (result.saved) authCache = null;
          // 成功就清掉旧失败，失败就记下来给界面看（pending/scanned 不算失败，别刷屏）
          if (result.state === 'ok' || result.state === 'unverified') clearAuthError(site);
          else if (result.state === 'error') {
            noteAuthError(site, `qr_${result.rawCode ?? 'unknown'}`, result.message);
          }
          return json({ ok: true, site, ...result });
        } catch (err) {
          return json(failBody('ts', err));
        }
      }
    }
    // 凭据续期状态（只读）：问平台"现在需要续期吗"，不动凭据。
    // 自动续期没做——`correspondPath` 那步的公钥拿不到可信来源，做一半会把用户踢下线（见 auth_renew.ts）。
    if (path === '/api/auth/bilibili/renew' && req.method === 'GET') {
      try {
        return json({ ok: true, ...(await renewStatus()) });
      } catch (err) {
        return json(failBody('ts', err));
      }
    }

    const logoutMatch = /^\/api\/auth\/([a-z]+)\/logout$/.exec(path);
    if (logoutMatch && QR_SITES.includes(logoutMatch[1] as QrSite) && req.method === 'POST') {
      try {
        const removed = qrLogout(logoutMatch[1] as QrSite);
        authCache = null;
        clearAuthError(logoutMatch[1]);
        return json({ ok: true, removed });
      } catch (err) {
        return json(failBody('ts', err));
      }
    }

    // 重新登录：在电脑上弹出独立 Edge，扫码结果写回凭据（手机端只负责发起与看状态）
    if (path.startsWith('/api/auth/') && path.endsWith('/login') && req.method === 'POST') {
      const site = path.slice('/api/auth/'.length, -'/login'.length);
      if (!AUTH_SITES[site]) {
        return json({ ok: false, error: { code: 'bad_input', message: '未知站点' } }, 400);
      }
      if (authLogins.has(site)) {
        return json({ ok: true, started: false, message: '已经在等待上一次登录完成' });
      }
      authLogins.add(site);
      authCache = null;
      authLogin(site, 300000)
        .then(() => { authCache = null; clearAuthError(site); })
        .catch((err) => {
          const text = (err as Error).message;
          console.error('[auth_login_failed] ' + text);
          // 以前只落在控制台，界面永远只说"刷新状态"——把原因留给 /api/auth（N19c）
          noteAuthError(site, 'login_failed', text);
        })
        .finally(() => { authLogins.delete(site); });
      return json({
        ok: true, started: true,
        message: '已在电脑上打开 Edge，请完成扫码/登录；完成后点「刷新状态」',
      });
    }

    // 附属重取：只重新拉字幕/弹幕，不重新下载视频
    const sidecarMatch = /^\/api\/jobs\/([^/]+)\/sidecar$/.exec(path);
    if (sidecarMatch && req.method === 'POST') {
      const job = jobs.get(sidecarMatch[1]);
      if (!job) return json({ ok: false, error: { code: 'not_found', message: '任务不存在' } }, 404);
      if (job.status !== 'done' || !job.path || !existsSync(job.path)) {
        return json({
          ok: false,
          error: { code: 'not_ready', message: '只有已完成、且文件还在的任务才能重取附属' },
        }, 409);
      }
      if (platformOf(job.url) !== 'bilibili') {
        return json({ ok: false, error: { code: 'unsupported', message: '附属重取只支持 B站' } }, 400);
      }
      try {
        if (job.formatId === 'subtitle') {
          return json({ ok: false, error: { code: 'bad_input', message: '纯字幕任务请直接重试' } }, 400);
        }
        const raw = await req.text();
        let patch: Record<string, unknown> = {};
        if (raw.trim()) {
          try { patch = JSON.parse(raw); }
          catch { throw new VdlError('bad_input', '重取参数必须是 JSON 对象'); }
          if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
            throw new VdlError('bad_input', '重取参数必须是 JSON 对象');
          }
        }
        const hasLang = patch.subLang !== undefined || patch.subLangs !== undefined;
        const hasFormats = patch.subFormats !== undefined;
        const nextSub = normalizeSubtitleOptions(
          hasLang ? patch.subLang : job.subLang,
          hasLang ? patch.subLangs : job.subLangs,
          hasFormats ? patch.subFormats : job.subFormats,
        );
        const out = await refetchSidecars(job.url, job.path, {
          ...nextSub,
          subs: true, danmaku: job.danmaku === true, expectedCid: job.srtCid,
        });
        if (hasLang) {
          if (nextSub.subLang) job.subLang = nextSub.subLang; else delete job.subLang;
          if (nextSub.subLangs?.length) job.subLangs = nextSub.subLangs; else delete job.subLangs;
        }
        if (hasFormats) {
          if (nextSub.subFormats?.length) job.subFormats = nextSub.subFormats; else delete job.subFormats;
        }
        const previous = sidecarWarnings(job);
        const retained = (job.warnings || []).filter((warning) => !previous.includes(warning));
        Object.assign(job, jobSidecars(out), {
          artifacts: refreshArtifacts(job, out), warnings: [...retained, ...sidecarWarnings(out)],
        });
        recordArtifacts(job.artifacts!, OUT, {
          subtitles: job.subtitles,
          chaptersEmbedded: job.chapterStatus === 'embedded',
        });
        scheduleSave();
        emit(job);
        batchManager.onJobUpdate(job, true);
        return json({
          ok: true, job, artifacts: job.artifacts, ...out,
        });
      } catch (err) {
        return json(failBody('ts', err), err instanceof VdlError && err.code === 'bad_input' ? 400 : 200);
      }
    }

    if (path === '/api/components') {
      const installed = genericInstalled();
      const expected = loadConfig().ytdlpSha256 || '';
      // 只报「记录过校验值且一致」为已校验；旧安装没有记录就如实说未校验
      let verified: boolean | null = null;
      if (installed && expected) {
        try {
          verified = createHash('sha256').update(readFileSync(componentPath())).digest('hex') === expected;
        } catch {
          verified = false;
        }
      }
      return json({
        ok: true,
        components: {
          ytdlp: {
            installed,
            path: componentPath(),
            bytes: installed ? statSync(componentPath()).size : 0,
            verified,
          },
        },
      });
    }

    if (path === '/api/components/ytdlp/install' && req.method === 'POST') {
      const base = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/';
      try {
        // 先拿官方校验和，再下二进制：不校验就写盘等于把「装好了」当「可信」
        const sumsRes = await fetch(base + 'SHA2-256SUMS');
        if (!sumsRes.ok) throw new Error(`校验和下载失败 HTTP ${sumsRes.status}`);
        const sums = await sumsRes.text();
        const asset = ytdlpAssetName();
        const expected = pickSha256For(sums, asset);
        if (!expected) throw new Error(`官方校验和里没有 ${asset}`);

        const res = await fetch(base + asset);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        const actual = createHash('sha256').update(buf).digest('hex');
        if (actual !== expected) {
          throw new Error(`SHA256 校验不通过（期望 ${expected.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…）`);
        }

        const target = componentPath();
        mkdirSync(dirname(target), { recursive: true });
        const tmp = target + '.part';
        await Bun.write(tmp, buf);
        const { renameSync } = await import('node:fs');
        renameSync(tmp, target);
        if (process.platform !== 'win32') chmodSync(target, 0o755);
        saveConfig({ allowGeneric: true, ytdlpSha256: actual });
        return json({
          ok: true, installed: true, verified: true,
          bytes: statSync(target).size, sha256: actual,
        });
      } catch (err) {
        return json({
          ok: false,
          error: { code: 'download_failed', message: `组件下载失败: ${(err as Error).message}` },
        }, 500);
      }
    }

    // 成品预览地址：界面不再自己拼 URL（手机壳里会拼成 `file:///api/preview…`，必然播不出来）。
    // 桌面回一个带 token 的本地地址，端上由 `.local-api.js` 回 `content://`，两边同一个入口。
    if (path === '/api/preview-url' && req.method === 'POST') {
      const body = (await req.json().catch(() => null)) || {};
      const raw = String(body.path || '');
      const target = jailedPath(OUT, raw);
      if (!target) {
        return json({ ok: false, error: { code: 'bad_input', message: '路径不在输出目录内' } }, 400);
      }
      const q = new URLSearchParams({ token: TOKEN, path: raw });
      return json({ ok: true, url: `/api/preview?${q}` });
    }

    if (path === '/api/preview' && req.method === 'POST') {
      const body = (await req.json().catch(() => null)) || {};
      const target = String(body.url || '').trim();
      if (!target) return json({ ok: false, error: { code: 'bad_input', message: '缺少 url' } }, 400);
      await probeUrl(target);
      const formatId = String(body.formatId || '');
      let src = '';
      let ref = '';
      // B站 是 DASH 双轨：视频轨给 <video>，音轨单独给一个 <audio>，否则预览永远是哑片
      let audioSrc = '';
      switch (platformOf(target)) {
        case 'douyin': src = previewDouyin(formatId); ref = 'https://www.douyin.com/'; break;
        case 'xiaohongshu': src = previewXiaohongshu(formatId); ref = 'https://www.xiaohongshu.com/explore'; break;
        case 'podcast': src = previewPodcast(formatId); ref = 'https://www.xiaoyuzhoufm.com/'; break;
        case 'bilibili':
          src = previewBilibili(formatId);
          audioSrc = previewBilibiliAudio(formatId);
          ref = 'https://www.bilibili.com/';
          break;
        case 'netease': src = previewNetease(formatId); ref = 'https://music.163.com/'; break;
        case 'qq': src = previewQQ(formatId); ref = 'https://y.qq.com/'; break;
        default: break;
      }
      if (!src) {
        return json({ ok: false, error: { code: 'no_stream', message: '没有可预览的地址' } });
      }
      const q = new URLSearchParams({ token: TOKEN, src, ref });
      const audioQ = audioSrc ? new URLSearchParams({ token: TOKEN, src: audioSrc, ref }) : null;
      return json({
        ok: true,
        formatId,
        url: `/api/stream?${q}`,
        ...(audioQ ? { audioUrl: `/api/stream?${audioQ}` } : {}),
      });
    }

    if (path === '/api/stream') {
      if (!['GET', 'HEAD'].includes(req.method)) return new Response('method not allowed', { status: 405 });
      const src = url.searchParams.get('src') || '';
      const ref = url.searchParams.get('ref') || '';
      const headers: Record<string, string> = { 'User-Agent': UA, Referer: ref || src };
      const range = req.headers.get('range');
      if (range) headers.Range = range;
      const remote = await fetchMediaStream(src, { headers, method: req.method,
        signal: AbortSignal.any([req.signal, AbortSignal.timeout(30000)]) });
      const out = new Headers();
      for (const key of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
        const value = remote.headers.get(key);
        if (value) out.set(key, value);
      }
      return new Response(remote.body, { status: remote.status, headers: out });
    }

    if (path === '/api/preview' && req.method === 'GET') {
      const target = jailedPath(OUT, url.searchParams.get('path') || '');
      if (!target) {
        return json({ ok: false, error: { code: 'bad_input', message: '路径不在输出目录内' } }, 403);
      }
      return new Response(Bun.file(target));
    }

    if (path === '/api/settings') {
      if (req.method === 'GET') return json({ ok: true, settings: loadConfig() });
      if (req.method === 'PATCH' || req.method === 'POST') {
        const body = await req.json().catch(() => null);
        const next = saveConfig(body);
        // 改完立即生效：否则用户要重启服务才能看到限速变化，会以为设置没保存
        setLimitBytesPerSec(next.limitRate || 0);
        return json({ ok: true, settings: next });
      }
      return json({ ok: false, error: { code: 'bad_input', message: '只支持 GET/PATCH' } }, 405);
    }

    if (path === '/api/presets') {
      if (req.method === 'GET') return json({ ok: true, presets: listPresets() });
      if (req.method === 'POST') {
        const body = await req.json().catch(() => null);
        const preset = savePreset(body);
        return json({ ok: true, preset, presets: listPresets() }, 201);
      }
      return json({ ok: false, error: { code: 'bad_input', message: '只支持 GET/POST' } }, 405);
    }

    const presetDelMatch = /^\/api\/presets\/([a-z0-9][a-z0-9_-]{0,47})$/.exec(path);
    if (presetDelMatch && req.method === 'DELETE') {
      const removed = deletePreset(presetDelMatch[1]);
      if (!removed) return json({ ok: false, error: { code: 'not_found', message: '未找到自定义预设' } }, 404);
      return json({ ok: true, removed: true, presets: listPresets() });
    }

    if (path === '/api/watchlist') {
      if (req.method === 'GET') return json({ ok: true, items: listWatchlist() });
      if (req.method === 'POST') {
        const body = await req.json().catch(() => null);
        const item = addWatchItem(body);
        return json({ ok: true, item, items: listWatchlist() }, 201);
      }
      return json({ ok: false, error: { code: 'bad_input', message: '只支持 GET/POST' } }, 405);
    }

    if (path === '/api/watchlist/sync' && req.method === 'POST') {
      const body = await req.json().catch(() => ({}));
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new VdlError('bad_input', '请求体必须是 JSON 对象');
      }
      const res = await runWatchSync(body as Record<string, unknown>);
      return json(res);
    }

    const watchIdMatch = /^\/api\/watchlist\/([a-z0-9][a-z0-9_-]{0,47})$/.exec(path);
    if (watchIdMatch && req.method === 'PATCH') {
      const body = await req.json().catch(() => null);
      const item = updateWatchItem(watchIdMatch[1], body);
      return json({ ok: true, item, items: listWatchlist() });
    }
    if (watchIdMatch && req.method === 'DELETE') {
      const removed = removeWatchItem(watchIdMatch[1]);
      if (!removed) return json({ ok: false, error: { code: 'not_found', message: '未找到关注项' } }, 404);
      return json({ ok: true, removed: true, items: listWatchlist() });
    }

    if (path === '/api/jobs' && req.method === 'GET') {
      return json({ ok: true, jobs: order.map((id) => jobs.get(id)), warnings: persistenceWarning ? [persistenceWarning] : [] });
    }

    if (path === '/api/jobs' && req.method === 'POST') {
      const body = (await req.json().catch(() => null)) || {};
      const target = String(body.url || '').trim();
      if (!target) return json({ ok: false, error: { code: 'bad_input', message: '缺少 url' } }, 400);
      const ids: string[] = Array.isArray(body.formatIds) && body.formatIds.length
        ? body.formatIds.filter((x: any) => typeof x === 'string')
        : [String(body.formatId || '')];
      if (!ids.length || ids.length > 20 || (Array.isArray(body.formatIds) && body.formatIds.length !== ids.length)) {
        throw new VdlError('bad_input', '每次提交 1–20 个有效档位');
      }
      const subOpts = normalizeSubtitleOptions(body.subLang, body.subLangs, body.subFormats);
      const tLang = transcribeLanguage(body.transcribeLang);
      // 附属产物开关：未传时保持 undefined 以便回退预设，传显式布尔时覆盖预设
      const rawOpts: DownloadOptions = {
        ...(body.cover === true ? { cover: true } : body.cover === false ? { cover: false } : {}),
        ...(body.subs === true ? { subs: true } : body.subs === false ? { subs: false } : {}),
        ...subOpts,
        ...(body.chapters === true ? { chapters: true } : body.chapters === false ? { chapters: false } : {}),
        ...(body.danmaku === true ? { danmaku: true } : body.danmaku === false ? { danmaku: false } : {}),
        ...(body.lyricsOnly === true ? { lyricsOnly: true } : body.lyricsOnly === false ? { lyricsOnly: false } : {}),
        ...(body.lyricsTranslate === true ? { lyricsTranslate: true } : body.lyricsTranslate === false ? { lyricsTranslate: false } : {}),
        ...(body.metadata === true ? { metadata: true } : body.metadata === false ? { metadata: false } : {}),
        ...(body.transcribe === true || tLang ? { transcribe: true } : body.transcribe === false ? { transcribe: false } : {}),
        ...(tLang ? { transcribeLang: tLang } : {}),
        ...(body.force === true ? { force: true } : {}),
        ...(typeof body.preset === 'string' && body.preset.trim() ? { preset: body.preset.trim() } : {}),
        ...(body.dirTemplate !== undefined ? { dirTemplate: body.dirTemplate } : {}),
        ...(body.fileTemplate !== undefined ? { fileTemplate: body.fileTemplate } : {}),
        ...shopSelection(body),
      };
      const resolvedJobs = [...new Set(ids)].map((id) => applyPresetOptions(id || null, rawOpts));
      for (const item of resolvedJobs) {
        const o = item.options;
        if (requiresBiliOptions(o, item.formatId)) {
          requireBili(target);
        }
      }
      // 显示名：批量入口（专辑/歌单/收藏夹/分P）已经知道标题，带上它任务卡才不是一串 id
      const name = displayName(body.name);
      if (ids.length > 1 && (rawOpts.imageIndices || rawOpts.detailIndices)) {
        throw new VdlError('bad_input', '选图时只需一个任务，同时下载视频或配乐可指定对应档位');
      }
      const created = submitJobs(
        resolvedJobs.map((item) => ({ url: target, formatId: item.formatId || '', name, ...item.options })),
        body.force === true,
      );
      return json({
        ok: true, jobs: created.created, reused: created.reused.map((j) => j.id),
        job: created.created[0] || created.reused[0],
      }, 202);
    }

    const jobMatch = /^\/api\/jobs\/([0-9a-f]+)$/.exec(path);
    if (jobMatch && req.method === 'GET') {
      const job = jobs.get(jobMatch[1]);
      return job ? json({ ok: true, job }) : json({ ok: false, error: { code: 'not_found', message: '任务不存在' } }, 404);
    }

    // 删除单条历史：只允许已结束的任务，避免把正在写的文件留在半截
    const deleteMatch = /^\/api\/jobs\/([0-9a-f]+)$/.exec(path);
    if (deleteMatch && req.method === 'DELETE') {
      const job = jobs.get(deleteMatch[1]);
      if (!job) return json({ ok: false, error: { code: 'not_found', message: '任务不存在' } }, 404);
      if (job.status === 'queued' || job.status === 'running') {
        return json({ ok: false, error: { code: 'not_finished', message: '先取消任务再删除' } }, 409);
      }
      jobs.delete(job.id);
      const at = order.indexOf(job.id);
      if (at >= 0) order.splice(at, 1);
      scheduleSave();
      emitRemoved([job.id]);
      return json({ ok: true, removed: [job.id] });
    }

    // 清空已结束（done / failed / cancelled），活跃任务不受影响
    if (path === '/api/jobs/clear-finished' && req.method === 'POST') {
      const removed = order.filter((id) => {
        const job = jobs.get(id);
        return !!job && ['done', 'failed', 'cancelled'].includes(job.status);
      });
      for (const id of removed) {
        jobs.delete(id);
        const at = order.indexOf(id);
        if (at >= 0) order.splice(at, 1);
      }
      scheduleSave();
      emitRemoved(removed);
      return json({ ok: true, removed, count: removed.length });
    }

    // 批量重试失败任务：沿用原档位与附属开关，交给 submitJobs 去重
    if (path === '/api/jobs/retry-failed' && req.method === 'POST') {
      const failed = order
        .map((id) => jobs.get(id))
        .filter((job): job is Job => !!job && job.status === 'failed');
      const result = submitJobs(failed, true);
      return json({ ok: true, failed: failed.length, created: result.created.length });
    }

    const actionMatch = /^\/api\/jobs\/([0-9a-f]+)\/(cancel|retry)$/.exec(path);
    if (actionMatch && req.method === 'POST') {
      if (actionMatch[2] === 'cancel') {
        return json({ ok: true, job: cancelJobById(actionMatch[1]) });
      }
      const job = jobs.get(actionMatch[1]);
      if (!job) return json({ ok: false, error: { code: 'not_found', message: '任务不存在' } }, 404);

      if (!['done', 'failed', 'cancelled'].includes(job.status)) {
        throw new VdlError('bad_input', `任务尚未结束（${job.status}）`, '等待该任务结束后重试');
      }
      const raw = await req.text();
      let selection: { imageKind?: unknown; imageIndex?: unknown } = {};
      if (raw) {
        try { selection = JSON.parse(raw); }
        catch { throw new VdlError('bad_input', '重试参数必须是 JSON 对象'); }
        if (!selection || typeof selection !== 'object' || Array.isArray(selection)) {
          throw new VdlError('bad_input', '重试参数必须是 JSON 对象');
        }
      }
      const request = selection.imageKind !== undefined || selection.imageIndex !== undefined
        ? retryPicture(job, selection.imageKind, selection.imageIndex) : job;
      const { created, reused } = submitJobs([request], true);
      return json({ ok: true, job: created[0] || reused[0], reused: reused.length > 0 }, 202);
    }

    if (path === '/api/batches/preview' && req.method === 'POST') {
      const body = await req.json().catch(() => null);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new VdlError('bad_input', '请求体必须是 JSON 对象');
      }
      const raw = body as Record<string, unknown>;
      const onlyNew = raw.onlyNew === true || raw.only_new === true;
      try {
        const preview = await resolveBatchSource({ ...raw, ...(onlyNew ? { onlyNew: true, outDir: OUT } : {}) }, 'preview');
        return json({ ok: true, ...preview });
      } catch (err) {
        if (err instanceof VdlError && ['bad_input', 'unsupported', 'forbidden', 'not_found', 'job_conflict'].includes(err.code)) {
          throw err;
        }
        return json(failBody('ts', err));
      }
    }

    if (path === '/api/batches' && req.method === 'POST') {
      const body = await req.json().catch(() => null);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new VdlError('bad_input', '请求体必须是 JSON 对象');
      }
      const raw = body as Record<string, unknown>;
      const windowSize = normalizeBatchWindow(raw.windowSize);
      const onlyNew = raw.onlyNew === true || raw.only_new === true;
      try {
        const preview = await resolveBatchSource({ ...(raw as any), ...(onlyNew ? { onlyNew: true, outDir: OUT } : {}) }, 'submit');
        if (preview.onlyNew && preview.items.length === 0) {
          return json({
            ok: true,
            upToDate: true,
            archivedSkipped: preview.archivedSkipped ?? 0,
            preview,
            batch: null,
          });
        }
        const options = normalizeBatchOptions(raw, preview.items);
        const batch = batchManager.create(preview, options, { windowSize, title: displayName(raw.title) });
        return json({ ok: true, batch, ...(preview.onlyNew ? { archivedSkipped: preview.archivedSkipped ?? 0 } : {}) }, 202);
      } catch (err) {
        if (err instanceof VdlError && ['bad_input', 'unsupported', 'forbidden', 'not_found', 'job_conflict'].includes(err.code)) {
          throw err;
        }
        return json(failBody('ts', err));
      }
    }

    if (path === '/api/batches' && req.method === 'GET') {
      return json({ ok: true, batches: batchManager.list() });
    }

    const batchMatch = /^\/api\/batches\/(b_[0-9a-f]+)$/.exec(path);
    if (batchMatch && req.method === 'GET') {
      const batch = batchManager.get(batchMatch[1]);
      if (!batch) return json({ ok: false, error: { code: 'not_found', message: '批次不存在' } }, 404);
      const offset = url.searchParams.has('offset') ? Number(url.searchParams.get('offset')) : undefined;
      const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined;
      const status = url.searchParams.get('status') || undefined;
      return json({ ok: true, batch: sliceBatch(batch, { offset, limit, status }) });
    }

    const batchAction = /^\/api\/batches\/(b_[0-9a-f]+)\/(cancel|retry)$/.exec(path);
    if (batchAction && req.method === 'POST') {
      const id = batchAction[1];
      if (batchAction[2] === 'cancel') {
        return json({ ok: true, batch: batchManager.cancel(id) });
      }
      const raw = await req.text();
      let patch: { mode?: unknown; force?: unknown } = {};
      if (raw.trim()) {
        try { patch = JSON.parse(raw); }
        catch { throw new VdlError('bad_input', '重试参数必须是 JSON 对象'); }
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
          throw new VdlError('bad_input', '重试参数必须是 JSON 对象');
        }
      }
      if (patch.mode !== undefined && typeof patch.mode !== 'string') {
        throw new VdlError('bad_input', 'mode 必须是字符串');
      }
      if (patch.force !== undefined && typeof patch.force !== 'boolean') {
        throw new VdlError('bad_input', 'force 必须是布尔值');
      }
      const res = batchManager.retry(id, {
        mode: patch.mode as BatchRetryMode | undefined,
        force: patch.force as boolean | undefined,
      });
      return json({ ok: true, batch: res.batch, retried: res.retried }, 202);
    }

    const resolveRegisteredCandidates = (raw: Record<string, unknown>, emptyMsg: string): DownloadArtifact[] => {
      if ('path' in raw) {
        throw new VdlError('bad_input', '安全边界：禁止直接传入文件路径，请用 job_id / batch_id / source_id 引用已登记产物');
      }
      const pick = (a: string, b: string) => (raw[a] !== undefined ? raw[a] : raw[b]);
      const rawJobId = pick('jobId', 'job_id');
      const rawBatchId = pick('batchId', 'batch_id');
      const rawItemIndex = pick('itemIndex', 'item_index');
      const rawSourceId = pick('sourceId', 'source_id');
      const rawPlatform = raw.platform;
      const rawCid = raw.cid;

      const locators = [rawJobId !== undefined, rawBatchId !== undefined, rawSourceId !== undefined].filter(Boolean).length;
      if (locators === 0) throw new VdlError('bad_input', emptyMsg);
      if (locators > 1) {
        throw new VdlError('bad_input', 'job_id、batch_id 与 source_id 每次只能指定一种');
      }

      if (rawJobId !== undefined) {
        const jobId = String(rawJobId || '').trim();
        if (!/^[0-9a-f]+$/.test(jobId)) throw new VdlError('bad_input', '无效的 job_id');
        const hot = jobs.get(jobId);
        const record = hot || batchManager.findByJobId(jobId)?.item;
        if (!record) throw new VdlError('not_found', '任务不存在');
        return record.artifacts || [];
      }
      if (rawBatchId !== undefined) {
        const batchId = String(rawBatchId || '').trim();
        if (!/^b_[0-9a-f]+$/.test(batchId)) throw new VdlError('bad_input', '无效的 batch_id');
        const itemIndex = Number(rawItemIndex);
        if (!Number.isSafeInteger(itemIndex) || itemIndex < 1) {
          throw new VdlError('bad_input', '按 batch_id 读取必须提供正整数 item_index');
        }
        const batch = batchManager.get(batchId);
        if (!batch) throw new VdlError('not_found', '批次不存在');
        // 只有旧记录未保存序号时才按位置查找。筛选后的批次仍使用原始条目序号。
        const legacy = batch.items[itemIndex - 1];
        const item = batch.items.find((it) => it.index === itemIndex) ?? (legacy?.index == null ? legacy : undefined);
        if (!item) throw new VdlError('not_found', `批次 ${batchId} 中不存在第 ${itemIndex} 项`);
        return item.artifacts || [];
      }
      const sourceId = String(rawSourceId || '').trim();
      if (!sourceId) throw new VdlError('bad_input', 'source_id 不能为空');
      const cid = rawCid !== undefined ? Number(rawCid) : undefined;
      if (cid !== undefined && (!Number.isSafeInteger(cid) || cid < 1)) {
        throw new VdlError('bad_input', 'cid 必须是正整数');
      }
      const rows = listArchivedArtifacts({
        platform: rawPlatform !== undefined ? String(rawPlatform) : undefined,
        sourceId,
        cid,
        outDir: OUT,
        limit: 200,
      });
      return rows.map((rec) => ({
        kind: rec.kind as DownloadArtifact['kind'],
        platform: rec.platform,
        sourceId: rec.sourceId,
        actualFormat: rec.actualFormat || null,
        requestedFormat: null,
        status: 'saved',
        path: rec.path,
        bytes: rec.bytes,
        ext: rec.ext || null,
        reason: null,
        ...(rec.platform === 'bilibili' ? { cid: rec.cid } : {}),
        ...(rec.language ? { language: rec.language } : {}),
        ...(rec.kind === 'subtitle' && rec.ext ? { subtitleFormat: rec.ext as any } : {}),
      }));
    };

    if (path === '/api/artifacts/read' && req.method === 'POST') {
      const body = await req.json().catch(() => null);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new VdlError('bad_input', '请求体必须是 JSON 对象');
      }
      const raw = body as Record<string, unknown>;
      const pick = (a: string, b: string) => (raw[a] !== undefined ? raw[a] : raw[b]);
      const candidates = resolveRegisteredCandidates(raw, '请提供 job_id、batch_id 或 source_id 引用已登记文本产物');

      const rawKind = raw.kind !== undefined ? String(raw.kind) : undefined;
      const rawLang = raw.language !== undefined ? String(raw.language) : undefined;
      const rawSubFmt = pick('subtitleFormat', 'subtitle_format');
      const rawArtIdx = pick('artifactIndex', 'artifact_index');
      try {
        const chosen = selectReadableArtifact(candidates, {
          kind: rawKind,
          language: rawLang,
          subtitleFormat: rawSubFmt !== undefined ? String(rawSubFmt) : undefined,
          artifactIndex: rawArtIdx !== undefined ? Number(rawArtIdx) : undefined,
        });
        const res = readRegisteredTextArtifact(chosen, OUT, {
          cursor: raw.cursor !== undefined ? Number(raw.cursor) : undefined,
          limit: raw.limit !== undefined ? Number(raw.limit) : undefined,
          maxChars: pick('maxChars', 'max_chars') !== undefined ? Number(pick('maxChars', 'max_chars')) : undefined,
          raw: raw.raw === true,
        });
        return json(res);
      } catch (err) {
        if (err instanceof AmbiguousArtifactError) {
          return json({ ok: false, error: err.toBody(), available: err.available }, 409);
        }
        throw err;
      }
    }

    if (path === '/api/clip' && req.method === 'POST') {
      const body = await req.json().catch(() => null);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new VdlError('bad_input', '请求体必须是 JSON 对象');
      }
      const raw = body as Record<string, unknown>;
      const pick = (a: string, b: string) => (raw[a] !== undefined ? raw[a] : raw[b]);
      const candidates = resolveRegisteredCandidates(raw, '请提供 job_id、batch_id 或 source_id 引用已登记音视频产物');
      const res = await createMediaClip({
        outDir: OUT,
        candidates,
        mode: raw.mode,
        from_ms: pick('fromMs', 'from_ms'),
        to_ms: pick('toMs', 'to_ms'),
        start: raw.start,
        end: raw.end,
        pad_ms: pick('padMs', 'pad_ms'),
        chapter_index: pick('chapterIndex', 'chapter_index'),
        count: raw.count,
        cols: raw.cols,
        width: raw.width,
        reencode: raw.reencode,
        format: raw.format,
      });
      return json(res);
    }

    if (path === '/api/subtitles/bilingual' && req.method === 'POST') {
      const body = await req.json().catch(() => null);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new VdlError('bad_input', '请求体必须是 JSON 对象');
      }
      const raw = body as Record<string, unknown>;
      const pick = (a: string, b: string) => (raw[a] !== undefined ? raw[a] : raw[b]);
      const candidates = resolveRegisteredCandidates(raw, '请提供 job_id、batch_id 或 source_id 引用已登记字幕产物');
      const res = mergeRegisteredBilingualSubtitles({
        outDir: OUT,
        candidates,
        primaryLang: pick('primaryLang', 'primary_lang') !== undefined ? String(pick('primaryLang', 'primary_lang')) : undefined,
        secondaryLang: pick('secondaryLang', 'secondary_lang') !== undefined ? String(pick('secondaryLang', 'secondary_lang')) : undefined,
        formats: raw.formats,
        toleranceMs: pick('toleranceMs', 'tolerance_ms'),
        order: raw.order,
      });
      return json(res);
    }

    if (path === '/api/export/markdown' && req.method === 'POST') {
      const body = await req.json().catch(() => null);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new VdlError('bad_input', '请求体必须是 JSON 对象');
      }
      const raw = body as Record<string, unknown>;
      if ('exportDir' in raw || 'export_dir' in raw) {
        throw new VdlError('bad_input', '安全边界：HTTP 接口禁止指定任意导出路径');
      }
      const pick = (a: string, b: string) => (raw[a] !== undefined ? raw[a] : raw[b]);
      const candidates = resolveRegisteredCandidates(raw, '请提供 job_id、batch_id 或 source_id 引用已登记产物');
      const firstCand = candidates[0];
      const metaPlatform = raw.platform !== undefined ? String(raw.platform) : firstCand?.platform;
      const metaSourceId = String(pick('sourceId', 'source_id') || firstCand?.sourceId || '').trim();
      const rawCid = raw.cid !== undefined
        ? Number(raw.cid)
        : (firstCand?.platform === 'bilibili' && Number(firstCand.cid) > 0 ? Number(firstCand.cid) : undefined);
      const itemMeta = metaSourceId
        ? getArchivedAssetMeta({
            platform: metaPlatform || undefined,
            sourceId: metaSourceId,
            cid: rawCid !== undefined && Number.isSafeInteger(rawCid) && rawCid > 0 ? rawCid : undefined,
            outDir: OUT,
          })
        : null;
      const rawSubLang = pick('subtitleLang', 'subtitle_lang');
      const rawIncTs = pick('includeTimestamps', 'include_timestamps');
      const rawIncAssets = pick('includeAssets', 'include_assets');
      const rawIncMedia = pick('includeMedia', 'include_media');
      const rawIncMain = pick('includeMainMedia', 'include_main_media');
      const res = await exportMarkdownBundle({
        outDir: OUT,
        candidates,
        itemMeta,
        style: raw.style,
        subtitleLang: rawSubLang !== undefined ? String(rawSubLang) : undefined,
        includeTimestamps: rawIncTs !== undefined ? rawIncTs === true : undefined,
        includeAssets: rawIncAssets !== undefined ? rawIncAssets === true : undefined,
        includeMedia: rawIncMedia !== undefined ? rawIncMedia === true : undefined,
        includeMainMedia: rawIncMain !== undefined ? rawIncMain === true : undefined,
        overwrite: raw.overwrite !== undefined ? raw.overwrite === true : undefined,
      });
      return json(res);
    }

    if (path === '/api/library' && (req.method === 'GET' || req.method === 'POST')) {
      const raw = req.method === 'POST'
        ? ((await req.json().catch(() => null)) || {})
        : Object.fromEntries(url.searchParams.entries());
      const res = searchLibrary({
        q: raw.q !== undefined ? String(raw.q) : undefined,
        platform: raw.platform !== undefined ? String(raw.platform) : undefined,
        author: raw.author !== undefined ? String(raw.author) : undefined,
        kind: raw.kind !== undefined ? String(raw.kind) : undefined,
        since: raw.since !== undefined ? raw.since : undefined,
        until: raw.until !== undefined ? raw.until : undefined,
        limit: raw.limit !== undefined && raw.limit !== '' ? Number(raw.limit) : undefined,
        offset: raw.offset !== undefined && raw.offset !== '' ? Number(raw.offset) : undefined,
        reindex: raw.reindex === true || raw.reindex === 'true' || raw.reindex === '1',
        // 安全边界：HTTP / MCP 检索严格限定在当前服务授权的 OUT 目录内
        outDir: OUT,
      });
      return json(res);
    }

    if (path === '/api/library/reindex' && req.method === 'POST') {
      return json({ ok: true, ...reindexLibrary(OUT) });
    }

    const fileMatch = /^\/api\/files\/([0-9a-f]+)$/.exec(path);
    if (fileMatch) {
      const job = jobs.get(fileMatch[1]);
      if (!job || job.status !== 'done' || !job.path) {
        return json({ ok: false, error: { code: 'not_found', message: '任务不存在或未完成' } }, 404);
      }
      const target = jailedPath(OUT, job.path);
      if (!target) {
        return json({ ok: false, error: { code: 'bad_input', message: '路径不在输出目录内' } }, 403);
      }
      return new Response(Bun.file(target), {
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(statSync(target).size),
          'Content-Disposition':
            `attachment; filename*=UTF-8''${encodeURIComponent(target.split(/[\\/]/).pop() || 'file')}`,
        },
      });
    }

    if (path === '/api/reveal' && req.method === 'POST') {
      const body = (await req.json().catch(() => null)) || {};
      const target = jailedPath(OUT, String(body.path || ''), false);
      if (!target) {
        return json({ ok: false, error: { code: 'bad_input', message: '路径不在输出目录内' } }, 400);
      }
      const isDir = statSync(target).isDirectory();
      const { command, args } = revealCommand(target, isDir);
      try {
        const proc = spawn(command, args, { detached: true, stdio: 'ignore' });
        proc.on('error', () => { /* 无桌面环境或缺少 xdg-open 时不拖垮服务 */ });
        proc.unref();
      } catch {
        // 忽略启动失败
      }
      return json({ ok: true });
    }

    return json({ ok: false, error: { code: 'not_found', message: `没有这个接口: ${path}` } }, 404);
    } catch (err) {
      const status = err instanceof VdlError && err.code === 'forbidden' ? 403
        : err instanceof VdlError && err.code === 'not_found' ? 404
        : err instanceof VdlError && err.code === 'job_conflict' ? 409
        : err instanceof VdlError && err.code === 'too_large' ? 413
        : err instanceof VdlError && ['bad_input', 'unsupported', 'unsupported_artifact'].includes(err.code) ? 400 : 500;
      return json(failBody('ts', err), status);
    }
    });
  },
});

  // 空闲退出前同时检查任务和连接。下载、长请求及打开的 Web 事件流都保持后台存活。
  if (opts.background) {
    setInterval(() => {
      if (busy() || server.pendingRequests || clients.size) lastActivity = Date.now();
      if (!stopping && Date.now() - lastActivity >= 10 * 60_000) {
        stopping = true;
        void server.stop(false);
      }
    }, 15_000).unref();
  } else {
    // 前台常驻服务按分钟检查到期关注项，避免自动后台在空闲退出模型下无限续命。
    setInterval(() => {
      if (stopping || watchSyncRunning) return;
      try {
        if (!listWatchlist().some((item) => isWatchItemDue(item, Date.now()))) return;
        void runOperation(() => runWatchSync({ dueOnly: true, preview: false })).catch((err) => {
          console.error('[watchlist] 定时增量检查失败：', (err as Error)?.message || String(err));
        });
      } catch (err) {
        console.error('[watchlist] 读取关注清单失败：', (err as Error)?.message || String(err));
      }
    }, 60_000).unref();
  }
  console.log(`vdl-ts ${server.port} 已启动`);
  if (LAN) {
    // 只报内网地址（10/8、172.16/12、192.168/16）：VPN/虚拟网卡的地址手机连不上，列出来只会误导
    const lan = Object.values(networkInterfaces()).flat()
      .filter((x): x is NonNullable<typeof x> => !!x && x.family === 'IPv4' && !x.internal)
      .map((x) => x.address)
      .filter((ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip));
    console.warn('');
    console.warn('  ⚠️  --lan：服务已绑定 0.0.0.0，同一局域网内的设备都能访问（仍需 token）。');
    console.warn('      公共网络下不要开；用完记得关掉服务。');
    console.warn('      Windows 首次运行可能弹防火墙授权，需允许「专用网络」。');
    for (const ip of lan) console.log(`  手机访问: ${webAddress(`http://${ip}:${server.port}`, TOKEN)}`);
    console.warn('');
  }
  console.log(`  输出: ${OUT}`);
  if (opts.open) openBrowser(webAddress(`http://127.0.0.1:${server.port}`, TOKEN));
  return server;
}

/**
 * 找系统 Edge；找不到返回 undefined（回退系统默认浏览器）。
 *
 * 2026-11-29：默认浏览器常常是 Firefox，而界面（Vue 3 + 一堆 fetch 流）只在 Chromium
 * 内核上验证过，所以开着 Firefox 时行为会莫名其妙。默认改成 Edge。
 */
export function openBrowser(url: string) {
  const pref = (process.env.VDL_BROWSER || '').trim();
  if (process.platform === 'win32') {
    const exe = pref === 'default' ? '' : (findChromiumBrowser() || '');
    if (exe && existsSync(exe)) {
      try {
        const proc = spawn(exe, [url], { detached: true, stdio: 'ignore' });
        proc.on('error', () => { /* 忽略启动失败 */ });
        proc.unref();
        return;
      } catch {
        // 落到系统默认浏览器
      }
    }
    try {
      const proc = spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' });
      proc.on('error', () => { /* 忽略启动失败 */ });
      proc.unref();
    } catch {
      // 忽略
    }
    return;
  }
  if (pref && pref !== 'default' && existsSync(pref)) {
    try {
      const proc = spawn(pref, [url], { detached: true, stdio: 'ignore' });
      proc.on('error', () => { /* 忽略启动失败 */ });
      proc.unref();
      return;
    } catch {
      // 回退系统默认打开命令
    }
  }
  const [cmd, args]: [string, string[]] = process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    const proc = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    proc.on('error', () => { /* 无桌面环境或缺少 xdg-open 时静默跳过 */ });
    proc.unref();
  } catch {
    // 忽略
  }
}

export function webAddress(base: string, token: string) {
  return base + '/?' + new URLSearchParams({ token });
}

/** 桌面与独立后台竞争同一份历史的写权，输掉竞争的进程只连接已有服务。 */
export async function serveShared(background = false) {
  const owner = claimStore();
  if (!owner) {
    if (background) return;
    const existing = await waitForBackend();
    if (LAN || argv.includes('-o') || argv.includes('--concurrency')
        || (argv.includes('--token') && existing.token !== TOKEN)
        || (argv.includes('--port') && existing.base !== `http://127.0.0.1:${PORT}`)) {
      throw new Error('已有服务管理此队列。要更改启动参数，请先结束该服务或使用独立的 VDL_STORE。');
    }
    const url = webAddress(existing.base, existing.token);
    console.log(`复用已有队列：${url}`);
    if (OPEN) openBrowser(url);
    return;
  }
  try {
    const server = startServer({
      port: background ? 0 : PORT, lan: !background && LAN,
      instance: owner.instance, background,
    });
    owner.publish(server.port!, TOKEN);
    if (!background) {
      const url = webAddress(`http://127.0.0.1:${server.port}`, TOKEN);
      console.log(`  地址: ${url}`);
      if (OPEN) openBrowser(url);
    }
  } catch (err) {
    owner.release();
    throw err;
  }
}

if (import.meta.main) {
  serveShared().catch(err => {
    console.error((err as Error).message);
    process.exit(1);
  });
}
