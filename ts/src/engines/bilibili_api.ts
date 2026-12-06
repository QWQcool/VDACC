import { operationState, scopedOperation } from '../core/operation';
import { findArchivedArtifact, findArchiveOwnerByPath, recordArtifacts } from '../core/archive';
import { buildArtifacts } from '../core/artifacts';
import { saveCover } from '../core/sidecar';
import { canonicalSubFormats, canonicalSubLangs, wantsSubtitles } from '../core/bili_options';
import type { BiliChapterResult, BiliSidecarStatus, BiliSubtitleFile, DownloadOptions, SubtitleFormat } from '../core/types';
import { releaseDest, reserveDest } from '../core/dest';
import { runFfmpeg } from '../core/ffmpeg';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, extname, join } from 'node:path';

import { throwIfCancelled } from '../core/cancel';
import { VdlError } from '../core/errors';
import { httpHint } from '../core/hints';
import { UA } from '../core/http';
import { safeName } from '../core/naming';
import { buildMediaMetadata, mediaItemMeta, saveMetadataArtifact } from '../core/metadata';
import { resolveTemplateDir, resolveTemplateStem } from '../core/output_path';
import { report } from '../core/progress';
import { currentLimitBytesPerSec, throttle } from '../core/rate';
import { parseDanmakuXml, toAss } from '../core/danmaku';
import { format, mediaSource, type Format, type ProbeResult } from '../core/types';

import { biliStem, loadBiliMedia } from './bilibili_target';
import { embedBiliChapters } from './bilibili_chapters';
import {
  inspectPlayer, noSubtitle, readPlayer, saveBiliSubtitles, subtitleSuffix, type PlayerInfo, type SubtitleTarget,
} from './bilibili_subtitles';
export { pickSubtitle, subtitleFits, srtTime, toSrt, toTxt, toSubtitleJson } from './bilibili_subtitles';

const API = 'https://api.bilibili.com';
const BUCKETS: Array<[number, string]> = [
  [3840, '4K'], [2560, '2K'], [1920, '1080P'], [1280, '720P'], [854, '480P'],
];

const urlCache = operationState(() => new Map<string, {
  video: string;
  /** 合并下载用的音轨（可能是 FLAC / 杜比 / AAC）。 */
  audio: string;
  /** 预览专用音轨：一律用 AAC，浏览器对 flac-in-mp4 与 ec-3 的支持并不可靠。 */
  previewAudio?: string;
}>());

/** 仅音频档位的固定 id：CLI `--format audio`、界面「音频」chip 都认它。 */
export const AUDIO_FORMAT_ID = 'audio';
/** 仅音频的 Hi-Res FLAC 档（只有带 `dash.flac` 的稿件才有）。 */
export const AUDIO_FLAC_FORMAT_ID = 'audio-flac';

/**
 * 「重新解析播放地址」的闭包。
 * B站 的 m4s 地址带签名与时效，长视频下到一半会 403（唧唧Down 里那句「刷新播放地址重试次数已用尽」
 * 就是这件事）。探测时把「再取一遍 DASH 并重填 urlCache」记下来，下载遇 403 才能续传，
 * 而不是把已经下好的几百兆扔掉。
 */
const refresher = operationState(() => ({ value: null as null | (() => Promise<void>) }));


/** 供下载前预览：视频轨地址。 */
export function previewBilibili(formatId: string): string {
  return urlCache().get(formatId)?.video || '';
}

/**
 * 预览用的**音轨**地址。
 *
 * DASH 是双轨：`<video>` 只有画面没有声音，界面预览一直是哑片。前端再挂一个 `<audio>`
 * 跟着 `<video>` 播/停/跳，预览才有声音。`audio` 档本身没有视频轨，这里返回空。
 */
export function previewBilibiliAudio(formatId: string): string {
  const hit = urlCache().get(formatId);
  return hit?.previewAudio || hit?.audio || '';
}

/** 关键：不能把所有 cookie 拼进去（实测 64 条 / 8.9KB 会被 WAF 判 400），
 *  只带 bilibili 域名下、未过期的，约 27 条 / 1.7KB。
 *  收藏夹接口复用同一份（私密收藏夹必须带 cookie）。 */
export function cookieHeader(): string {
  // 与扫码登录和账号状态使用同一个目录，避免独立实例显示已登录却匿名请求字幕。
  const dir = process.env.VDL_AUTH_DIR || join(process.env.LOCALAPPDATA || '', 'vdl', 'auth');
  const txt = join(dir, 'bilibili.cookies.txt');
  if (existsSync(txt)) {
    const now = Date.now() / 1000;
    const pairs = new Map<string, string>();
    for (const line of readFileSync(txt, 'utf8').split(/\r?\n/)) {
      const parts = line.split('\t');
      if (parts.length < 7 || !parts[0].includes('bilibili.com')) continue;
      const exp = Number(parts[4] || 0);
      if (exp && exp < now) continue;
      pairs.set(parts[5], parts[6]);
    }
    if (pairs.size) return [...pairs].map(([n, v]) => `${n}=${v}`).join('; ');
  }
  // 兜底：storage_state JSON，同样过滤域名/过期
  const js = join(dir, 'bilibili.json');
  if (!existsSync(js)) return '';
  try {
    const state = JSON.parse(readFileSync(js, 'utf8'));
    const now = Date.now() / 1000;
    const pairs = new Map<string, string>();
    for (const c of state.cookies || []) {
      if (!String(c.domain || '').includes('bilibili.com')) continue;
      if (Number(c.expires || -1) > 0 && Number(c.expires) < now) continue;
      pairs.set(c.name, c.value);
    }
    return [...pairs].map(([n, v]) => `${n}=${v}`).join('; ');
  } catch {
    return '';
  }
}

async function apiJson(path: string, referer: string): Promise<any> {
  const headers: Record<string, string> = {
    'User-Agent': UA, Referer: referer, Accept: 'application/json, text/plain, */*',
  };
  const cookie = cookieHeader();
  if (cookie) headers.Cookie = cookie;
  const name = path.split('?')[0];
  const res = await fetch(API + path, { headers });
  const text = await res.text();
  if (!res.ok) {
    // 接口层的 HTTP 错误不是「下载失败」——那时还没开始下载
    throw new VdlError(`http_${res.status}`, `B站接口 ${name} HTTP ${res.status}`, httpHint(res.status));
  }
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    // 风控/WAF 会返回 HTML：如实说「不是 JSON」，不要伪装成业务错误
    throw new VdlError('api_error', `B站接口 ${name} 返回的不是 JSON（可能被风控）`);
  }
  if (data?.code !== 0) {
    const message = String(data?.message || '').trim();
    const label = `B站接口 ${name} 返回 code=${data?.code}${message ? ` ${message}` : ''}`;
    // 只有 -404 语义明确（稿件/剧集不存在）。其余码（大会员、地区、风控…）不翻译成结论，
    // 把平台自己的话交给用户判断；原来一律记成 download_failed 会让人以为下载坏了。
    if (Number(data?.code) === -404) throw new VdlError('not_found', label);
    throw new VdlError('api_error', label, '按平台提示确认稿件/账号/地区状态；这不是下载失败');
  }
  return data.result ?? data.data;
}

/**
 * DASH 流的完整性预检：两条轨缺一条，合并出来就是无声视频/无画面的音频。
 * 这里只**说明**，不阻断——确实存在无音轨的稿件（录屏、静音视频）。
 */
function dashWarnings(dash: any): string[] {
  const warnings: string[] = [];
  const audio = Array.isArray(dash?.audio) ? dash.audio : [];
  if (!audio.length) warnings.push('这个视频没有音频轨，下载结果会是无声视频');
  if (!cookieHeader()) warnings.push('未登录：清晰度以匿名放行为准（4K/1080P 通常需要登录）');
  return warnings;
}

/**
 * 网页 SSR 里的 DASH 流（只用来**补**API 缺的档位）。
 *
 * 实测（2026-11-06，ep397051，大会员）：`/pgc/player/web/v2/playurl` 最高只给 120（4K 5978k），
 * 而页面 SSR 的 `playurlSSRData` 里还有 **id=122「4K 高码率」**（avc1 8554k / hvc1 5968k）。
 * 参数矩阵 fnval ∈ {4048,12240,16336,20464} × qn ∈ {0,120,125,126,127} × v1/v2 全试过，
 * 122 一次都不出现；签过 wbi 的 `/x/player/wbi/playurl` 也没有。yt-dlp 同样是先读这份 SSR。
 *
 * 失败一律返回空数组、不抛：少了这档只是「差一个更高码率」，探测本身仍然有效。
 */
async function ssrDash(pageUrl: string): Promise<any[]> {
  try {
    const headers: Record<string, string> = { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' };
    const cookie = cookieHeader();
    if (cookie) headers.Cookie = cookie;
    const res = await fetch(pageUrl, { headers });
    if (!res.ok) return [];
    const html = await res.text();
    const data = extractJsonAfter(html, 'playurlSSRData');
    const dash = data?.data?.result?.video_info?.dash
      || data?.data?.result?.dash
      || data?.result?.video_info?.dash
      || data?.result?.dash;
    return Array.isArray(dash?.video) ? dash.video : [];
  } catch {
    return [];
  }
}

/** 从 marker 后面第一个 `{` 起按括号配平取一个完整 JSON（字符串里的括号不算）。 */
function extractJsonAfter(html: string, marker: string): any | null {
  const at = html.indexOf(marker);
  if (at < 0) return null;
  const start = html.indexOf('{', at);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/** 把 SSR 里 API 没有的流并进来（按 id+codecs+bandwidth 去重，不覆盖 API 的同一条）。 */
function mergeDash(primary: any, extra: any[]): any {
  const videos: any[] = Array.isArray(primary?.video) ? primary.video.slice() : [];
  const seen = new Set(videos.map((v) => `${v.id}|${v.codecs}|${v.bandwidth}`));
  for (const one of extra) {
    const key = `${one?.id}|${one?.codecs}|${one?.bandwidth}`;
    if (seen.has(key)) continue;
    seen.add(key);
    videos.push(one);
  }
  return { ...primary, video: videos };
}

/**
 * 档位按**长边**归档：横屏用宽，竖屏用高。
 *
 * 2026-11-10 实测（竖屏 BV1smWt6EE9L，1080×1920 / 60fps / 10.3Mbps）：
 * 只按宽看，1080 落在 854 与 1280 之间 → 被标成「480P」，界面上一个 1080P 级的流
 * 显示成 480P，用户会以为登录没生效。横屏不受影响（长边就是宽），
 * 4096×1740 这类宽银幕仍然按 4096 归档，跟 AGENTS 里「按宽度」的结论一致。
 */
function bucketOf(width: number, height = 0): [number, string] {
  const span = Math.max(Number(width || 0), Number(height || 0));
  for (const [limit, label] of BUCKETS) if (span >= limit) return [limit, label];
  return [0, '标清'];
}

function codecScore(codec: string): number {
  const low = (codec || '').toLowerCase();
  if (low.startsWith('avc')) return 2;
  if (low.startsWith('hev') || low.startsWith('hvc')) return 1;
  return 0;
}

/** 一条音轨的取舍结果：`url` 用于合并下载，`previewUrl` 给预览（AAC，兼容性最好）。 */
interface AudioTrack {
  url: string;
  previewUrl: string;
  codecs: string;
  bandwidth: number;
  kind: 'flac' | 'dolby' | 'aac';
  label: string;
}

/** `dash.flac.audio` 是对象、`dash.dolby.audio` 是数组、`dash.audio` 也是数组——统一成单条。 */
function asTrack(node: any): any | null {
  if (!node) return null;
  if (Array.isArray(node)) return asTrack(node.find((x) => x && (x.baseUrl || x.base_url)));
  if (node.audio) return asTrack(node.audio);
  return node.baseUrl || node.base_url ? node : null;
}

function byBandwidth(list: any): any | null {
  if (!Array.isArray(list)) return null;
  return list.filter((x) => x && (x.baseUrl || x.base_url))
    .sort((a, b) => Number(b.bandwidth || 0) - Number(a.bandwidth || 0))[0] || null;
}

const urlOf = (track: any): string => String(track?.baseUrl || track?.base_url || '');

/**
 * 音轨优先级：**Hi-Res FLAC > 杜比全景声 > 带宽最大的 AAC**（与唧唧Down 的取舍一致）。
 *
 * 实测（2026-11-12，BV1nutz6mEgY，大会员登录）：
 * `dash.flac = { display: true, audio: { id: 30251, codecs: 'fLaC', bandwidth: 1434259 } }`
 * `dash.dolby = { type: 2, audio: [{ id: 30250, codecs: 'ec-3', bandwidth: 1665173 }] }`
 * 匿名访问同一个稿件时 `flac.display` 仍是 true、但 `audio` 为空，`dolby.type=0` ——
 * 所以判据必须是「有没有可用的 audio」，不能只看 display / type 这两个标志。
 */
function pickAudio(dash: any): AudioTrack | null {
  const aac = byBandwidth(dash?.audio);
  const flac = asTrack(dash?.flac?.audio);
  const dolby = asTrack(dash?.dolby?.audio);
  const mk = (track: any, kind: AudioTrack['kind'], label: string): AudioTrack | null => {
    const url = urlOf(track);
    if (!url) return null;
    return {
      url,
      previewUrl: urlOf(aac) || url,
      codecs: String(track?.codecs || ''),
      bandwidth: Number(track?.bandwidth || 0),
      kind,
      label,
    };
  };
  return mk(flac, 'flac', 'Hi-Res FLAC')
    || mk(dolby, 'dolby', '杜比全景声')
    || mk(aac, 'aac', 'AAC');
}

/** 音轨 codec → 合并后的容器。FLAC / ec-3 装进 mp4 兼容性差，统一用 mkv。 */
function containerFor(acodec: string): 'mp4' | 'mkv' {
  return acodec === 'flac' || acodec === 'eac3' ? 'mkv' : 'mp4';
}

function foldDash(dash: any, durationMs: number): Format[] {
  const videos: any[] = dash?.video || [];
  const aac = byBandwidth(dash?.audio);
  const audio = pickAudio(dash);
  const seconds = durationMs / 1000;

  const groups = new Map<number, any[]>();
  for (const v of videos) {
    const [limit] = bucketOf(Number(v.width || 0), Number(v.height || 0));
    if (!groups.has(limit)) groups.set(limit, []);
    groups.get(limit)!.push(v);
  }

  const out: Format[] = [];
  for (const limit of [...groups.keys()].sort((a, b) => b - a)) {
    const best = groups.get(limit)!
      .sort((a, b) => codecScore(b.codecs) - codecScore(a.codecs) ||
        Number(b.bandwidth || 0) - Number(a.bandwidth || 0))[0];
    const id = `bili-${limit || 'sd'}`;
    const acodec = audio
      ? (audio.kind === 'flac' ? 'flac' : audio.kind === 'dolby' ? 'eac3' : 'aac')
      : '';
    const totalBw = Number(best.bandwidth || 0) + Number(audio?.bandwidth || 0);
    out.push(format({
      id,
      // 不落在已知档位的（竖屏 720×1280、640×360 等）用「宽×高」，别只报高度——
      // 竖屏视频只报高度会显示成「1280P」，看着像 4K 档
      label: BUCKETS.find(([l]) => l === limit)?.[1] || `${best.width}×${best.height}`,
      width: Number(best.width || 0), height: Number(best.height || 0),
      // 体积按**实际会下到的那条音轨**算：带 FLAC 的稿件一选 4K 就是 900MB 级，
      // 界面上的预估必须把这个也算进去，否则用户会以为只有几百兆。
      ext: containerFor(acodec), vcodec: String(best.codecs || '').split('.')[0],
      acodec,
      fps: Number(best.frameRate || 0) || 0,
      bytes: Math.round((totalBw * seconds) / 8) || null,
      bitrate: Math.round(totalBw) || null,
    }));
    urlCache().set(id, {
      video: urlOf(best),
      audio: audio?.url || '',
      previewAudio: audio?.previewUrl || '',
    });
  }
  // 单独一条「仅音频」：B站 的 DASH 音频轨本来就是独立文件（不下载视频轨就能拿）。
  // 它的 bytes 只按音频带宽算，不混进视频档位的体积。
  if (aac || audio) {
    const track = aac || audio!;
    const audioBw = Number(track.bandwidth || 0);
    out.push(format({
      id: AUDIO_FORMAT_ID,
      label: '仅音频 M4A',
      ext: 'm4a',
      acodec: String(track.codecs || '').split('.')[0],
      bitrate: audioBw || null,
      bytes: audioBw && seconds ? Math.round((audioBw * seconds) / 8) : null,
    }));
    urlCache().set(AUDIO_FORMAT_ID, {
      video: '', audio: urlOf(track), previewAudio: urlOf(track),
    });
  }
  // 有 Hi-Res FLAC 时再单列一条：它是「整轨无损」，与上面的 320K AAC 不是一个东西，
  // 而且体积差 8 倍，必须单独成一个可选档位而不是偷偷替换。
  const flacTrack = asTrack(dash?.flac?.audio);
  if (flacTrack) {
    const bw = Number(flacTrack.bandwidth || 0);
    out.push(format({
      id: AUDIO_FLAC_FORMAT_ID,
      label: '仅音频 Hi-Res FLAC',
      ext: 'flac',
      acodec: 'flac',
      bitrate: bw || null,
      bytes: bw && seconds ? Math.round((bw * seconds) / 8) : null,
    }));
    urlCache().set(AUDIO_FLAC_FORMAT_ID, {
      video: '', audio: urlOf(flacTrack), previewAudio: urlOf(aac) || urlOf(flacTrack),
    });
  }
  // 推荐 1080P：批量/分P 默认勾 4K 会变成 1.4GB/集，用户一次误点就是几十 GB
  const preferred = out.find((f) => f.width === 1920) ||
    out.find((f) => f.width <= 1920) || out[0];
  if (preferred) preferred.recommended = true;
  return out;
}

/** 只需语言和章节时直接查询播放器，避免依赖正片档位和番剧页面。 */
export const inspectBilibiliApi = scopedOperation(async (input: string) => {
  const { probe, sub } = await loadBiliMedia(input, apiJson);
  return inspectPlayer(probe, sub, apiJson);
});

/** 仅拉取稿件基础信息与分 P 列表（含 CID），不请求 playurl，供批量预览与分 P 范围选择。 */
export const loadBiliParts = scopedOperation(async (input: string) => loadBiliMedia(input, apiJson));

/** 下载按需请求字幕。单独 probe 才主动展示可选轨道，避免下载时重复查询。 */
async function resolveStreams(input: string, loaded?: Awaited<ReturnType<typeof loadBiliMedia>>) {
  urlCache().clear();
  refresher().value = null;
  const { probe, sub, playPath } = loaded ?? await loadBiliMedia(input, apiJson);
  const media = probe.media!;
  const referer = media.source_url;

  async function fetchDash(refresh: boolean) {
    const play = await apiJson(playPath, referer);
    const dash = play?.video_info?.dash || play?.dash;
    if (!dash) {
      if (refresh) throw new VdlError('url_expired', '播放地址已过期，重新获取失败', '稍后重试；持续失败请重新解析');
      throw new VdlError('no_stream', '没有 DASH 流（可能需要登录或该视频受限）');
    }
    if (!refresh) {
      const playMs = Number(play.timelength || 0);
      sub.durationMs = sub.epId ? sub.durationMs || playMs : playMs || sub.durationMs;
      media.duration_ms = sub.durationMs || null;
      if (media.parts.length === 1) media.parts[0].duration_ms = sub.durationMs;
      probe.warnings = dashWarnings(dash);
    }
    // 番剧的高码率档还需要页面提供的轨道，地址刷新时同样补齐。
    const extra = sub.epId ? await ssrDash(referer) : [];
    const formats = foldDash(extra.length ? mergeDash(dash, extra) : dash, sub.durationMs);
    if (!formats.length) throw new VdlError('no_stream', '没有可用轨道');
    return formats;
  }

  probe.formats = await fetchDash(false);
  refresher().value = async () => { await fetchDash(true); };
  return { probe, sub };
}

async function probeBilibiliApiImpl(input: string): Promise<ProbeResult> {
  const { probe, sub } = await resolveStreams(input);
  return inspectPlayer(probe, sub, apiJson);
}

async function streamOnce(url: string, part: string,
                          onProgress: (w: number, t: number) => void = report,
                          expected = 0): Promise<number> {
  let resume = existsSync(part) ? statSync(part).size : 0;
  const headers: Record<string, string> = { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' };
  if (resume) headers.Range = `bytes=${resume}-`;
  const res = await fetch(url, { headers });
  if (res.status === 416 && resume > 0) {
    // 续传起点落在文件末尾（或更后面）：最常见的是「上次其实已经下完，只是最后一块的响应被中断」
    // ——实测 2026-11-12 一次 ECONNRESET 之后，两个 .part 都是完整长度，重试却报 416。
    // CDN 这时给 `content-range: bytes */<total>`，据此判断到底是不是已经够了。
    // 实测：B站 的 416 **不带** content-range，所以还要退回调用方探测到的总字节
    const total = parseContentRangeTotal(res.headers.get('content-range')) || expected;
    if (total > 0 && resume >= total) {
      onProgress(resume, resume);
      return resume;
    }
    // 其它情况（part 比远端还大 / 远端换了文件）：丢掉重下一次，别让任务永久卡在 416
    try { unlinkSync(part); } catch { /* ignore */ }
    return streamOnce(url, part, onProgress);
  }
  if (!res.ok && res.status !== 206) throw new VdlError(`http_${res.status}`, `下载失败 ${res.status}`);
  if (resume && res.status !== 206) resume = 0;
  const total = Number(res.headers.get('content-length') || 0) + resume;
  const fh = await open(part, resume ? 'a' : 'w');
  let written = resume;
  // 限速按单条流算：音轨会重新起算一份预算，见 core/rate.ts 的已知边界说明
  let sinceStart = 0;
  const startedAt = Date.now();
  let last = 0;
  try {
    for await (const chunk of res.body as any) {
      throwIfCancelled();
      await fh.write(chunk);
      written += chunk.length;
      sinceStart += chunk.length;
      await throttle(sinceStart, startedAt);
      const now = Date.now();
      if (now - last > 200) { last = now; onProgress(written, total); }
    }
  } finally {
    await fh.close();
  }
  onProgress(written, total || written);
  return statSync(part).size;
}

/** 重试上限。地址过期不是「网络抖动」，2 次足够；再多说明是账号/权限问题，重试没用。 */
const URL_EXPIRED_RETRIES = 2;
/** 连接中断的重试次数：CDN 在长传输里掐连接时，续传一次通常就好了。 */
const NETWORK_RETRIES = 2;

/**
 * 下载一条流，遇到 **403 / 410**（B站 签名地址过期）时先刷新地址再续传。
 *
 * 为什么不重试其它错误：404 通常是被删/被限权，刷新地址也拿不到；5xx 会由外层任务的
 * 重试机制处理，在这里重试只会把一次失败拖成三次。
 * 续传本身由 `streamOnce` 里的 `.part` + `Range` 完成，所以重试不会重下已完成的字节。
 */
async function streamTo(
  url: string, part: string,
  onProgress: (w: number, t: number) => void = report,
  refetch?: () => Promise<string>,
  expected = 0,
): Promise<number> {
  let current = url;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await streamOnce(current, part, onProgress, expected);
    } catch (err) {
      const code = err instanceof VdlError ? err.code : '';
      const expired = code === 'http_403' || code === 'http_410';
      // 连接被对端掐断（ECONNRESET / terminated / socket closed）在这类 CDN 上很常见，
      // 尤其传到几百兆时。续传是现成的（.part + Range），所以直接接着下，不必让任务失败。
      const transient = !(err instanceof VdlError)
        && /ECONNRESET|EPIPE|ETIMEDOUT|terminated|socket|fetch failed/i.test(String((err as Error)?.message || err));

      if (expired && refetch && attempt < URL_EXPIRED_RETRIES) {
        current = await refetch();
        if (!current) throw err;
        continue;
      }
      if (transient && attempt < NETWORK_RETRIES) {
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
        continue;
      }
      // 已经到了上限还失败：把「地址过期」说明白，别让用户以为是网络问题
      if (expired && refetch && attempt >= URL_EXPIRED_RETRIES) {
        throw new VdlError('url_expired',
          `播放地址已过期，刷新 ${URL_EXPIRED_RETRIES} 次后仍然失败`,
          '该视频可能刚被限权/删除；重试可续传，或换档位再试');
      }
      throw err;
    }
  }
}

/** 从 `content-range: bytes 0-0/21154992` 里取总字节；`*` 或畸形值返回 0。 */
export function parseContentRangeTotal(header: string | null): number {
  const m = /\/(\d+)\s*$/.exec(header || '');
  return m ? Number(m[1]) : 0;
}

/**
 * 进度折算：两条流共用同一个分母。
 * planned 是「探测到的视频+音频真实总字节」（探不到时退回 bandwidth 估算），
 * 它非 0 就一直用它，否则退回「已完成 + 当前流总量」——后者在切到音轨时分会变，
 * 但至少不会卡在 100% 不动。
 */
export function aggregateProgress(
  base: number, written: number, planned: number, streamTotal: number,
): [number, number] {
  if (planned > 0) return [base + written, planned];
  return [base + written, streamTotal > 0 ? base + streamTotal : 0];
}

/**
 * 用 `Range: bytes=0-0` 探真实总字节。B站 CDN 支持 Range（续传就靠它），
 * 只读响应头、立刻取消 body，不会真下一个字节；失败返回 0 由调用方回退。
 */
async function probeStreamSize(url: string): Promise<number> {
  if (!url) return 0;
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/', Range: 'bytes=0-0' },
    });
    const ranged = parseContentRangeTotal(res.headers.get('content-range'));
    const length = Number(res.headers.get('content-length') || 0);
    await res.body?.cancel();
    if (ranged > 0) return ranged;
    // 服务端忽略 Range 返回 200 时，Content-Length 就是完整大小
    return res.status === 200 && length > 0 ? length : 0;
  } catch {
    return 0;
  }
}

/** 数 `<d ` 标签；弹幕 XML 的条目就是 `<d p="...">文本</d>`。 */
export function countDanmaku(xml: string): number {
  return (xml.match(/<d /g) || []).length;
}

interface ArchiveCtx {
  outDir: string;
  sourceId: string;
  actualFormat: string;
  force?: boolean;
}

/** 分 P 换序后旧文件仍在原名下时改用带 CID 的文件名，防止误覆盖或误复用旧 P。 */
function avoidArchiveCollision(
  dir: string, filename: string, altFilename: string, sourceId: string, cid?: number | null,
): string {
  if (cid && existsSync(join(dir, filename))) {
    const owner = findArchiveOwnerByPath(join(dir, filename));
    if (owner && owner.platform === 'bilibili' && (owner.sourceId !== sourceId || (owner.cid > 0 && owner.cid !== cid))) {
      return altFilename;
    }
  }
  return filename;
}

/**
 * 弹幕 XML 落盘。只有普通视频（有 cid）支持；番剧的分段弹幕接口还没验，直接说「不支持」，
 * 不要用空文件冒充。
 */
async function saveDanmaku(videoPath: string, subCtx: SubtitleTarget, archive?: ArchiveCtx) {
  const empty = { xml: null, ass: null, count: 0, rendered: 0, skipped: 0 };
  if (!subCtx?.bvid || !subCtx.cid) return { ...empty, supported: false, reason: '番剧弹幕暂不支持' };
  if (archive && !archive.force) {
    const xmlHit = findArchivedArtifact({
      platform: 'bilibili', sourceId: archive.sourceId, cid: subCtx.cid,
      kind: 'danmaku_xml', actualFormat: archive.actualFormat, outDir: archive.outDir,
    });
    const assHit = findArchivedArtifact({
      platform: 'bilibili', sourceId: archive.sourceId, cid: subCtx.cid,
      kind: 'danmaku_ass', actualFormat: archive.actualFormat, outDir: archive.outDir,
    });
    if (xmlHit && assHit) {
      const count = countDanmaku(readFileSync(xmlHit.path, 'utf8'));
      const rendered = (readFileSync(assHit.path, 'utf8').match(/^Dialogue:/gm) || []).length;
      if (count > 0 && rendered > 0) {
        return { xml: xmlHit.path, ass: assHit.path, count, rendered, skipped: 0, supported: true, reason: null };
      }
    }
  }
  let xml: string | null = null;
  let count = 0;
  let failure = '弹幕请求失败';
  try {
    const res = await fetch(`https://api.bilibili.com/x/v1/dm/list.so?oid=${subCtx.cid}`,
      { headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' } });
    if (!res.ok) return { ...empty, supported: true, reason: failure + '（HTTP ' + res.status + '）' };
    const text = await res.text();
    count = countDanmaku(text);
    if (!count) return { ...empty, supported: true, reason: '没有可用弹幕' };
    // 容器可能是 mkv（合入无损音轨时），不能再按 .mp4 推名字——否则会覆盖视频本身
    const base = videoPath.replace(/\.[^.]+$/, '');
    const target = `${base}.danmaku.xml`;
    failure = '弹幕 XML 写入失败';
    writeFileSync(target, text, 'utf8');
    xml = target;
    failure = '弹幕 ASS 生成或写入失败';
    // 同时落一份 ASS：XML 只有专用播放器认，ASS 几乎所有播放器都能挂
    const { ass, stats } = toAss(parseDanmakuXml(text));
    let assPath: string | null = null;
    if (stats.rendered > 0) {
      assPath = `${base}.danmaku.ass`;
      writeFileSync(assPath, ass, 'utf8');
    }
    return {
      xml: target, ass: assPath, count,
      rendered: stats.rendered, skipped: stats.skipped, supported: true,
      reason: assPath ? null : '没有可转换为 ASS 的弹幕',
    };
  } catch {
    // ASS 失败时保留先前已交付的 XML。
    return { ...empty, xml, count: xml ? count : 0, supported: true, reason: failure };
  }
}

/** 语言指定时单独命名；写入失败保留上次成功的字幕，补取也不能覆盖主文件。 */
async function saveSubtitles(
  stem: string, target: SubtitleTarget, opts: DownloadOptions, player?: PlayerInfo, archive?: ArchiveCtx,
) {
  const languages = canonicalSubLangs(opts);
  const formats = canonicalSubFormats(opts);
  const existing = archive && !archive.force && target.cid
    ? (language: string | undefined, subtitleFormat: SubtitleFormat): BiliSubtitleFile | null => {
      const hit = findArchivedArtifact({
        platform: 'bilibili',
        sourceId: archive.sourceId,
        cid: target.cid,
        kind: 'subtitle',
        ...(language ? { language } : {}),
        ext: subtitleFormat,
        actualFormat: archive.actualFormat,
        outDir: archive.outDir,
        requestedLang: language ?? '',
      });
      if (!hit) return null;
      return {
        cid: target.cid ?? null,
        lang: hit.language || language || null,
        requestedLang: language ?? null,
        label: hit.subtitleLabel ?? undefined,
        ai: hit.subtitleAi ?? undefined,
        format: subtitleFormat,
        status: 'saved',
        path: hit.path,
        count: hit.subtitleCount ?? 1,
        reason: null,
        skipped: true,
      };
    }
    : undefined;
  return saveBiliSubtitles(target, apiJson, async (language, subtitleFormat, text) => {
    const baseName = basename(stem);
    const rawName = baseName + subtitleSuffix(language, subtitleFormat);
    const altName = `${baseName}_cid${target.cid || 0}${subtitleSuffix(language, subtitleFormat)}`;
    const chosenName = archive
      ? avoidArchiveCollision(dirname(stem), rawName, altName, archive.sourceId, target.cid)
      : rawName;
    const path = reserveDest(dirname(stem), chosenName);
    const tmp = path + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(tmp, text, 'utf8');
      renameSync(tmp, path);
      return path;
    } finally {
      try { unlinkSync(tmp); } catch { /* 临时文件未创建或已发布 */ }
      releaseDest(path);
    }
  }, { languages, formats, player, existing });
}

export const refetchSidecars = scopedOperation(async (
  input: string, videoPath: string,
  opts: {
    subs?: boolean; subLang?: string; subLangs?: string[]; subFormats?: SubtitleFormat[];
    danmaku?: boolean; expectedCid?: number | null;
  } = {},
) => {
  const { probe, sub } = await loadBiliMedia(input, apiJson);
  // 稿件可能改过分 P 顺序，短链也可能重新指向别处。补取时必须仍是原下载的那一 P。
  if (opts.expectedCid && opts.expectedCid !== sub.cid) {
    throw new VdlError('identity_mismatch', '当前分 P 的 CID 与原下载不同，已停止补取');
  }
  return {
    sourceId: probe.media?.id || null,
    // 显式补取必须真正向平台重拉，不走旧字幕档案缓存。
    ...await saveSidecars(videoPath, sub, { ...opts, subs: opts.subs !== false, force: true }),
  };
});

/** 首次下载和补取共用相同的结果，失败也要覆盖旧路径和计数。 */
async function saveSidecars(
  mediaPath: string, target: SubtitleTarget, opts: DownloadOptions, player?: PlayerInfo, archive?: ArchiveCtx,
) {
  const ext = extname(mediaPath);
  const stem = ext && ext.toLowerCase() !== '.srt' ? mediaPath.slice(0, -ext.length) : mediaPath;
  const sub = wantsSubtitles(opts)
    ? await saveSubtitles(stem, target, opts, player, archive) : noSubtitle(target.cid);
  const dm = opts.danmaku ? await saveDanmaku(mediaPath, target, archive) : null;
  return sidecarResult(sub, dm);
}

function sidecarResult(
  sub: ReturnType<typeof noSubtitle> & { subtitles?: BiliSubtitleFile[] },
  dm: Awaited<ReturnType<typeof saveDanmaku>> | null,
) {
  return {
    ...sub,
    danmaku: dm?.xml || null, danmakuCount: dm?.count || 0,
    danmakuAss: dm?.ass || null, danmakuRendered: dm?.rendered || 0, danmakuSkipped: dm?.skipped || 0,
    danmakuSupported: dm ? dm.supported : null,
    danmakuReason: dm && !dm.xml ? dm.reason : null,
    danmakuAssReason: dm && !dm.ass ? dm.reason : null,
  };
}

/** 补取时可按旧状态精确替换字幕和弹幕提示，保留封面、音轨等独立警告。 */
export function sidecarWarnings(result: BiliSidecarStatus): string[] {
  const warnings: string[] = [];
  if (result.subtitles?.length) {
    const missingSeen = new Set<string>();
    const aiSeen = new Set<string>();
    const langs = new Set(result.subtitles.map((item) => item.requestedLang ?? item.lang ?? ''));
    for (const item of result.subtitles) {
      const langKey = item.requestedLang ?? item.lang ?? '';
      if (item.status !== 'saved') {
        const key = `${langKey}|${item.status}|${item.reason || ''}`;
        if (!missingSeen.has(key) && item.reason) {
          missingSeen.add(key);
          warnings.push(langs.size > 1 && langKey
            ? `没有可用字幕（${langKey}）：${item.reason}（已保留其余可用文件）`
            : `没有可用字幕：${item.reason}（主文件已保留）`);
        }
      } else if (item.lang && /^ai-/i.test(item.lang) && !aiSeen.has(item.lang)) {
        aiSeen.add(item.lang);
        warnings.push(`字幕来自平台 AI 自动生成（${item.lang}），可能与音频不完全一致`);
      }
    }
  } else {
    if (result.srtReason) warnings.push(`没有可用字幕：${result.srtReason}（主文件已保留）`);
    if (result.srt && /^ai-/i.test(result.srtLang || '')) {
      warnings.push(`字幕来自平台 AI 自动生成（${result.srtLang}），可能与音频不完全一致`);
    }
  }
  if (result.danmakuSupported != null && !result.danmakuCount) {
    warnings.push(result.danmakuSupported
      ? '没有可用弹幕或弹幕获取失败，主文件已保留' : '番剧弹幕暂不支持，主文件已保留');
  }
  if (result.danmakuSupported == null && result.danmakuReason) warnings.push(result.danmakuReason);
  if (result.danmakuCount && result.danmakuAssReason) warnings.push(result.danmakuAssReason);
  return warnings;
}

/**
 * 选档：指定了 id 就必须命中，缺档位直接报错而不是悄悄换成别的清晰度。
 * 分P/番剧各集档位不一定一致，静默换档会让用户以为下到了 1080P。
 */
export function chooseFormat<T extends { id: string; recommended?: boolean }>(
  formats: T[], formatId: string | null,
): T {
  if (formatId) {
    const hit = formats.find((f) => f.id === formatId);
    if (hit) return hit;
    throw new VdlError('no_stream', `该视频没有 ${formatId} 档位`,
      `可用档位：${formats.map((f) => f.id).join(' / ') || '无'}`);
  }
  const best = formats.find((f) => f.recommended) || formats[0];
  if (!best) throw new VdlError('no_stream', '没有可用档位');
  return best;
}

function saveBiliMetadataIfRequested(
  basePath: string,
  media: NonNullable<ProbeResult['media']>,
  sub: SubtitleTarget,
  outDir: string,
  opts: DownloadOptions,
  actualFormat?: { id: string; label?: string; ext?: string } | null,
  player?: PlayerInfo,
): string | null {
  if (!opts.metadata) return null;
  const stem = basePath.replace(/\.(mp4|mkv|m4a|flac|mp3)$/i, '');
  const payload = buildMediaMetadata({
    platform: 'bilibili',
    sourceId: media.id,
    url: media.source_url,
    title: media.title,
    author: media.author,
    desc: media.desc,
    publishedAt: media.publishedAt,
    durationMs: media.duration_ms,
    thumbnail: media.thumbnail,
    cid: sub.cid ?? media.cid ?? null,
    parts: media.parts,
    chapters: player?.chapters?.length ? player.chapters : media.chapters,
    subtitleTracks: player?.tracks?.length ? player.tracks : media.subtitleTracks,
    actualFormat,
  });
  return saveMetadataArtifact(stem, payload as unknown as Record<string, unknown>, {
    archive: { outDir, platform: 'bilibili', sourceId: media.id, cid: sub.cid ?? 0, force: opts.force },
  }).path;
}

async function getBilibiliApiImpl(
  input: string, formatId: string | null, outDir: string,
  opts: DownloadOptions = {},
) {
  const noChapters: BiliChapterResult = opts.chapters
    ? { chapterStatus: 'unsupported', chapterCount: 0, chapterReason: '仅视频档支持章节封装' }
    : { chapterStatus: 'not_requested', chapterCount: 0, chapterReason: null };
  if (formatId === 'subtitle') {
    const { probe, sub } = await loadBiliMedia(input, apiJson);
    mkdirSync(outDir, { recursive: true });
    const archive: ArchiveCtx = { outDir, sourceId: probe.media!.id, actualFormat: 'subtitle', force: opts.force };
    const selectedPart = probe.media!.parts.find((p) => p.selected)?.index || 1;
    const subVars = {
      platform: 'bilibili',
      author: probe.media!.author,
      title: probe.media!.title,
      id: probe.media!.id,
      part: selectedPart,
      format: 'subtitle',
    };
    const subTargetDir = resolveTemplateDir(outDir, opts.dirTemplate, subVars);
    const subStem = resolveTemplateStem(opts.fileTemplate, subVars, biliStem(probe.media!) + '_subtitle');
    const subtitle = await saveSubtitles(join(subTargetDir, subStem), sub, opts, undefined, archive);
    const saved = subtitle.subtitles.filter((item) => item.status === 'saved' && item.path);
    if (!saved.length) throw new VdlError(subtitle.srtStatus, subtitle.srtReason || '字幕获取失败');
    const source = { platform: 'bilibili', sourceId: probe.media!.id, actualFormat: 'subtitle', primary: null };
    const warnings = sidecarWarnings(subtitle);
    if (noChapters.chapterReason) warnings.push(noChapters.chapterReason);
    const uniquePaths = [...new Set(saved.map((item) => item.path!))];
    const bytes = uniquePaths.reduce((total, file) => total + statSync(file).size, 0);
    const allSkipped = saved.length === subtitle.subtitles.length && saved.every((item) => item.skipped === true);
    const metadataFile = saveBiliMetadataIfRequested(
      join(subTargetDir, subStem), probe.media!, sub, outDir, opts, { id: 'subtitle', label: '仅字幕' },
    );
    const itemMeta = mediaItemMeta(probe.media);
    const out = {
      source, path: subtitle.srt!, bytes, skipped: allSkipped, warnings,
      ...sidecarResult(subtitle, null), ...noChapters,
      ...(metadataFile ? { metadataFile } : {}),
      itemMeta,
    };
    recordArtifacts(buildArtifacts(out, 'subtitle', opts), outDir, { subtitles: subtitle.subtitles, item: itemMeta });
    return out;
  }

  let loaded: Awaited<ReturnType<typeof loadBiliMedia>> | undefined;
  if (formatId && !opts.force && !opts.chapters) {
    loaded = await loadBiliMedia(input, apiJson);
    const fastAudioOnly = formatId === AUDIO_FORMAT_ID || formatId === AUDIO_FLAC_FORMAT_ID;
    const fastKind = fastAudioOnly ? 'audio' : 'video';
    const fastHit = loaded.sub.cid
      ? findArchivedArtifact({
        platform: 'bilibili',
        sourceId: loaded.probe.media!.id,
        cid: loaded.sub.cid,
        kind: fastKind,
        actualFormat: formatId,
        outDir,
      })
      : null;
    if (fastHit) {
      mkdirSync(outDir, { recursive: true });
      const source = {
        platform: 'bilibili',
        sourceId: loaded.probe.media!.id,
        actualFormat: formatId,
        primary: fastKind,
      } as const;
      const archive: ArchiveCtx = { outDir, sourceId: loaded.probe.media!.id, actualFormat: formatId, force: false };
      const dest = reserveDest(dirname(fastHit.path), basename(fastHit.path));
      try {
        if (fastAudioOnly) {
          const sidecars = await saveSidecars(dest, loaded.sub, { ...opts, danmaku: false }, undefined, archive);
          if (opts.danmaku) sidecars.danmakuReason = '仅音频档下载时不取弹幕';
          const warnings = [...sidecarWarnings(sidecars)];
          const metadataFile = saveBiliMetadataIfRequested(dest, loaded.probe.media!, loaded.sub, outDir, opts, { id: formatId });
          const itemMeta = mediaItemMeta(loaded.probe.media);
          const out = {
            source, path: dest, bytes: statSync(dest).size, skipped: true, warnings, ...sidecars, ...noChapters,
            ...(metadataFile ? { metadataFile } : {}),
            itemMeta,
          };
          recordArtifacts(buildArtifacts(out, formatId, opts), outDir, { subtitles: sidecars.subtitles, item: itemMeta });
          return out;
        }
        const sidecars = await saveSidecars(dest, loaded.sub, opts, undefined, archive);
        const archivedCover = opts.cover && loaded.sub.cid
          ? findArchivedArtifact({
            platform: 'bilibili', sourceId: loaded.probe.media!.id, cid: loaded.sub.cid,
            kind: 'cover', actualFormat: formatId, outDir,
          })
          : null;
        const cover = opts.cover
          ? (archivedCover ? { cover: archivedCover.path, warnings: [] }
            : await saveCover(dest, loaded.probe.media!.thumbnail, loaded.probe.media!.source_url))
          : { cover: null, warnings: [] };
        const warnings = [...cover.warnings, ...sidecarWarnings(sidecars)];
        const metadataFile = saveBiliMetadataIfRequested(dest, loaded.probe.media!, loaded.sub, outDir, opts, { id: formatId });
        const itemMeta = mediaItemMeta(loaded.probe.media);
        const out = {
          source, path: dest, bytes: statSync(dest).size, skipped: true, ...cover, warnings, ...sidecars, ...noChapters,
          ...(metadataFile ? { metadataFile } : {}),
          itemMeta,
        };
        recordArtifacts(buildArtifacts(out, formatId, opts), outDir, {
          subtitles: sidecars.subtitles,
          chaptersEmbedded: fastHit.chaptersEmbedded,
          item: itemMeta,
        });
        return out;
      } finally {
        releaseDest(dest);
      }
    }
  }

  const { probe, sub } = await resolveStreams(input, loaded);
  const fmt = chooseFormat(probe.formats, formatId);
  const urls = urlCache().get(fmt.id);
  if (!urls) throw new VdlError('no_stream', '该档位没有可用地址');

  const selectedPart = probe.media!.parts.find((p) => p.selected)?.index || 1;
  const mediaVars = {
    platform: 'bilibili',
    author: probe.media!.author,
    title: probe.media!.title,
    id: probe.media!.id,
    part: selectedPart,
    format: fmt.label,
  };
  const targetDir = resolveTemplateDir(outDir, opts.dirTemplate, mediaVars);
  const stem = resolveTemplateStem(
    opts.fileTemplate,
    mediaVars,
    biliStem(probe.media!) + '_' + safeName(fmt.label, 16, fmt.id),
  );
  const isAudioOnly = fmt.id === AUDIO_FORMAT_ID || fmt.id === AUDIO_FLAC_FORMAT_ID;
  const primaryKind = isAudioOnly ? 'audio' : 'video';
  const source = mediaSource(probe, fmt, primaryKind);
  const archive: ArchiveCtx = { outDir, sourceId: probe.media!.id, actualFormat: fmt.id, force: opts.force };
  // 音轨是无损/环绕时容器必须是 mkv（flac-in-mp4 与 ec-3-in-mp4 的播放器支持都很差）
  const destExt = isAudioOnly ? fmt.ext : containerFor(fmt.acodec);
  const archivedMedia = !opts.force && sub.cid
    ? findArchivedArtifact({
      platform: 'bilibili', sourceId: probe.media!.id, cid: sub.cid,
      kind: primaryKind, actualFormat: fmt.id, outDir,
    })
    : null;
  const rawDestName = `${stem}.${destExt}`;
  const altDestName = `${stem}_cid${sub.cid || 0}.${destExt}`;
  const dest = archivedMedia
    ? reserveDest(dirname(archivedMedia.path), basename(archivedMedia.path))
    : reserveDest(targetDir, avoidArchiveCollision(targetDir, rawDestName, altDestName, probe.media!.id, sub.cid));
  try {
  // 两种仅音频档都只下音轨。显式要求附属时让 CLI、Web、MCP 得到同一提示。
  if (isAudioOnly) {
    const audioUrl = urlCache().get(fmt.id)?.audio || '';
    if (!audioUrl) throw new VdlError('no_stream', '这个视频没有音频轨，不能单独下载音频');
    const warnings: string[] = [];
    const finishAudio = async (skipped: boolean) => {
      const sidecars = await saveSidecars(dest, sub, { ...opts, danmaku: false }, undefined, archive);
      if (opts.danmaku) sidecars.danmakuReason = '仅音频档下载时不取弹幕';
      if (noChapters.chapterReason) warnings.push(noChapters.chapterReason);
      warnings.push(...sidecarWarnings(sidecars));
      const metadataFile = saveBiliMetadataIfRequested(dest, probe.media!, sub, outDir, opts, fmt);
      const itemMeta = mediaItemMeta(probe.media);
      const out = {
        source, path: dest, bytes: statSync(dest).size, skipped, warnings, ...sidecars, ...noChapters,
        ...(metadataFile ? { metadataFile } : {}),
        itemMeta,
      };
      recordArtifacts(buildArtifacts(out, formatId, opts), outDir, { subtitles: sidecars.subtitles, item: itemMeta });
      return out;
    };
    if (archivedMedia || (!opts.force && existsSync(dest))) return await finishAudio(true);

    const aPart = dest + '.audio.m4s';
    const planned = await probeStreamSize(audioUrl);
    await streamTo(audioUrl, aPart, (written, total) => report(written, total), async () => {
      await refresher().value?.();
      return urlCache().get(fmt.id)?.audio || '';
    }, planned);
    const got = statSync(aPart).size;
    if (planned > 0 && got < planned * 0.95) {
      throw new VdlError('incomplete_media',
        `音频轨只拿到 ${got} 字节，探测到 ${planned} 字节`, '重试可续传');
    }

    // DASH 音频是 fMP4：`-c copy` 只转封装、不重编码（FLAC 也是原样搬，不重采样）。
    // 没有 ffmpeg 时保留原始字节，但**要说明没转封装**，不能假装已经变成标准容器。
    const tmp = `${dest}.mux.${destExt}`;
    const run = await runFfmpeg(['-y', '-hide_banner', '-loglevel', 'error', '-i', aPart, '-vn', '-c', 'copy', tmp]);
    if (run.code === 0 && existsSync(tmp)) {
      renameSync(tmp, dest);
      try { unlinkSync(aPart); } catch { /* ignore */ }
    } else {
      if (existsSync(tmp)) { try { unlinkSync(tmp); } catch { /* ignore */ } }
      renameSync(aPart, dest);
      warnings.push(run.code === -2
        ? `没有找到 ffmpeg：已保留 DASH 原始音频（仍是 fMP4 容器，部分播放器可能不识别 .${destExt}）`
        : `转封装为 ${destExt} 失败（ffmpeg 退出码 ${run.code}）：已保留 DASH 原始音频`);
    }
    return await finishAudio(false);
  }
  const completed = async (parts?: string[]) => {
    // 视频已存在也要让 --subs / --danmaku 生效：附属产物不能因为跳过视频就一起跳过
    const player = opts.chapters ? await readPlayer(sub, apiJson, wantsSubtitles(opts)) : undefined;
    // 新下载的章节随音视频一次合并。章节不可用或封装失败时仍交付普通视频。
    const chapters = player ? await embedBiliChapters(dest, player, parts) : noChapters;
    if (parts) {
      if (chapters.chapterStatus !== 'embedded') await mergeVideo(parts, dest);
      for (const part of parts) { try { unlinkSync(part); } catch { /* 已交付成片 */ } }
    }
    const sidecars = await saveSidecars(dest, sub, opts, player, archive);
    const archivedCover = opts.cover && !opts.force && sub.cid
      ? findArchivedArtifact({
        platform: 'bilibili', sourceId: probe.media!.id, cid: sub.cid,
        kind: 'cover', actualFormat: fmt.id, outDir,
      })
      : null;
    const cover = opts.cover
      ? (archivedCover ? { cover: archivedCover.path, warnings: [] }
        : await saveCover(dest, probe.media!.thumbnail, probe.media!.source_url))
      : { cover: null, warnings: [] };
    const warnings = [...cover.warnings, ...sidecarWarnings(sidecars)];
    if (chapters.chapterReason) warnings.push(chapters.chapterReason);
    // 音轨不是 AAC 时体积与播放器要求都变了，必须在结果里说清楚，不能悄悄给个 mkv
    if (fmt.acodec === 'flac') {
      warnings.push('已合入 Hi-Res FLAC 无损音轨；容器为 mkv（Windows 自带播放器可能不放），建议用 VLC / PotPlayer');
    } else if (fmt.acodec === 'eac3') {
      warnings.push('已合入杜比全景声（ec-3）音轨；容器为 mkv，需要支持杜比解码的播放器');
    }
    const metadataFile = saveBiliMetadataIfRequested(dest, probe.media!, sub, outDir, opts, fmt, player);
    const itemMeta = mediaItemMeta(probe.media);
    const out = {
      source, path: dest, bytes: statSync(dest).size, skipped: !parts, ...cover, warnings,
      ...sidecars, ...chapters,
      ...(metadataFile ? { metadataFile } : {}),
      itemMeta,
    };
    recordArtifacts(buildArtifacts(out, formatId, opts), outDir, {
      subtitles: sidecars.subtitles,
      chaptersEmbedded: chapters.chapterStatus === 'embedded',
      item: itemMeta,
    });
    return out;
  };
  if (archivedMedia || (!opts.force && existsSync(dest))) return await completed();

  const vPart = dest + '.video.m4s';
  const aPart = dest + '.audio.m4s';

  // 视频+音频两条流共用一个分母：优先用 Range 探到的真实总字节（精确），
  // 探不到才退回 playurl 的带宽估算（实测差 0.3%，且带宽缺失时会先到 100% 再回落）
  const expected = fmt.bytes || 0;
  const [vPlanned, aPlanned] = await Promise.all([
    probeStreamSize(urls.video),
    urls.audio ? probeStreamSize(urls.audio) : Promise.resolve(0),
  ]);
  let planned = 0;
  if (vPlanned) planned = urls.audio ? (aPlanned ? vPlanned + aPlanned : 0) : vPlanned;
  if (!planned) planned = expected;

  // 两条流各记各的字节，进度取「两条之和 / 探测到的总和」。
  // 并行时不能再用「已完成流的 base + 当前流 written」那种算法（两流会同时增长）。
  let vWritten = 0;
  let aWritten = 0;
  const progress = () => report(vWritten + aWritten, planned || vWritten + aWritten);
  // 地址过期时重取一次再续传（同一档位的新地址，不是换档）
  const refetchVideo = async () => {
    await refresher().value?.();
    return urlCache().get(fmt.id)?.video || '';
  };
  const refetchAudio = async () => {
    await refresher().value?.();
    return urlCache().get(fmt.id)?.audio || '';
  };
  const runVideo = () => streamTo(urls.video, vPart, (w) => { vWritten = w; progress(); }, refetchVideo, vPlanned);
  const runAudio = () => streamTo(urls.audio, aPart, (w) => { aWritten = w; progress(); }, refetchAudio, aPlanned);

  // 双轨并行：视频轨通常是大头，音轨几十 MB，并行能把音轨那段时间省掉。
  // **限速时退回串行**——限速按「每条流」算（AGENTS 里写明的边界），
  // 并行会让总带宽翻倍，那等于用户设的限速被悄悄打破。
  if (urls.audio && currentLimitBytesPerSec() <= 0) {
    // allSettled 而不是 all：一条失败时要等另一条收尾，否则函数返回后它还在写 .part，
    // 下次同目标重试会与这个后台写入撞车。
    const [vRes, aRes] = await Promise.allSettled([runVideo(), runAudio()]);
    if (vRes.status === 'rejected') throw vRes.reason;
    if (aRes.status === 'rejected') throw aRes.reason;
  } else {
    await runVideo();
    if (urls.audio) await runAudio();
  }

  const vGot = statSync(vPart).size;
  // 探测到的总字节是同一个 CDN 给的真值：短了就是截断（或被中途降档）。
  // 校验必须放在合并之前——合并成功只说明 ffmpeg 跑通了，不说明内容完整。
  if (vPlanned > 0 && vGot < vPlanned * 0.95) {
    throw new VdlError('incomplete_media',
      `视频轨只拿到 ${vGot} 字节，探测到 ${vPlanned} 字节`,
      '重试可续传；若持续偏小，可能是该清晰度被降级，换档再试');
  }
  if (urls.audio) {
    const aGot = statSync(aPart).size;
    if (aPlanned > 0 && aGot < aPlanned * 0.95) {
      throw new VdlError('incomplete_media',
        `音频轨只拿到 ${aGot} 字节，探测到 ${aPlanned} 字节`,
        '重试可续传');
    }
  }
  if (process.env.VDL_DEBUG_SIZE) {
    console.log('[size] vPlanned', vPlanned, 'aPlanned', aPlanned, 'planned', planned,
      'expected', expected, 'vPart', statSync(vPart).size, 'aPart', statSync(aPart).size);
  }

  return await completed(urls.audio ? [vPart, aPart] : [vPart]);
  } finally {
    releaseDest(dest);
  }
}

async function mergeVideo(parts: string[], dest: string) {
  const merged = dest.replace(/\.(mp4|mkv)$/i, '.mux.$1');
  const run = await runFfmpeg([
    '-y', '-hide_banner', '-loglevel', 'error', ...parts.flatMap(part => ['-i', part]), '-c', 'copy', merged,
  ]);
  if (run.code !== 0) {
    try { unlinkSync(merged); } catch { /* 只移除本次未完成的合并产物。 */ }
    throw new VdlError(run.code === -2 ? 'ffmpeg_missing' : 'ffmpeg_failed',
      '音视频合并失败，已保留分离流供重试', '检查 ffmpeg 是否可用和磁盘空间后重试');
  }
  renameSync(merged, dest);
}

export const probeBilibiliApi = scopedOperation(probeBilibiliApiImpl);

export const getBilibiliApi = scopedOperation(getBilibiliApiImpl);
