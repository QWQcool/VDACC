/**
 * 小红书笔记采集引擎（图文 + 视频 + 笔记正文与结构化元数据）。
 *
 * 2026-12-06 实测结论：
 * - `xiaohongshu.com/explore/<24hex>?xsec_token=...` 与 `/discovery/item/<24hex>?xsec_token=...`
 *   纯 HTTP GET 直接返回 SSR HTML，内置 `window.__INITIAL_STATE__`，无需浏览器或登录态；
 * - 缺少 `xsec_token` 的裸链接会被平台重定向到 `/404?source=/404/sec_...`；
 *   App 分享短链（`xhslink.com`）重定向后会自带 `xsec_token`；
 * - 图片 `WB_DFT` / `urlDefault` 直链返回标准 JPEG/WebP，视频 `media.stream.h264[].masterUrl`
 *   支持 HTTP 206 Range 断点续传。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { findArchivedArtifact } from '../core/archive';
import { DownloadCancelled, throwIfCancelled } from '../core/cancel';
import { releaseDest, reserveDest } from '../core/dest';
import { VdlError } from '../core/errors';
import {
  digest, GalleryImageError, openGalleryDir, publishBuffer, saveGalleryPictures,
  type GalleryGetResult, type GalleryPicturePlan,
} from '../core/gallery';
import { UA } from '../core/http';
import { safeName } from '../core/naming';
import { resolveTemplateDir, resolveTemplateStem } from '../core/output_path';
import { operationState, scopedOperation } from '../core/operation';
import { firstUrl } from '../core/platform';
import { report } from '../core/progress';
import { throttle } from '../core/rate';
import { shopSelection } from '../core/shop_selection';
import { saveCover } from '../core/sidecar';
import { format, mediaSource, type DownloadOptions, type Format, type ProbeResult } from '../core/types';

const HOST = 'https://www.xiaohongshu.com';
const REFERER = `${HOST}/explore`;
const NOTE_ID_RE = /(?:\/explore\/|\/discovery\/item\/|\/user\/profile\/[^/]+\/)([0-9a-f]{24})/i;
const XHS_SHORT_HOST = /(^|\.)xhslink\.com$/i;
const XHS_SITE_HOST = /(^|\.)xiaohongshu\.com$/i;

export interface XhsImageItem {
  index: number;
  imageKey: string;
  urls: string[];
  width: number;
  height: number;
  livePhoto: boolean;
  liveUrls: string[];
}

export interface XhsVideoStream {
  id: string;
  label: string;
  codec: string;
  acodec: string;
  width: number;
  height: number;
  fps: number;
  bytes: number | null;
  bitrate: number | null;
  urls: string[];
}

export interface XhsNoteInfo {
  noteId: string;
  type: 'normal' | 'video';
  title: string;
  displayTitle: string;
  desc: string;
  author: string;
  authorId: string;
  tags: string[];
  publishedAt: number | null;
  updatedAt: number | null;
  ipLocation: string | null;
  interact: {
    liked: string | null;
    collected: string | null;
    comments: string | null;
    shared: string | null;
  };
  durationMs: number | null;
  sourceUrl: string;
  thumbnail: string;
  images: XhsImageItem[];
  videos: XhsVideoStream[];
}

const xhsCache = operationState(() => new Map<string, XhsNoteInfo>());
const xhsPreviewUrls = operationState(() => new Map<string, string[]>());

/** 供下载前预览：取小红书视频档位的 HTTPS 直链。 */
export function previewXiaohongshu(formatId: string): string {
  const list = xhsPreviewUrls().get(formatId) || [];
  const https = list.find((u) => u.startsWith('https://'));
  return https || list[0] || '';
}

export function extractNoteId(input: string): string {
  const m = NOTE_ID_RE.exec(input || '');
  return m ? m[1] : '';
}

function authDir(): string {
  return process.env.VDL_AUTH_DIR || join(process.env.LOCALAPPDATA || '', 'vdl', 'auth');
}

/** 读取本地可选小红书 cookie（仅域名匹配且未过期），没有时按匿名访问。 */
function xhsCookieHeader(): string {
  const file = join(authDir(), 'xiaohongshu.json');
  if (!existsSync(file)) return '';
  try {
    const state = JSON.parse(readFileSync(file, 'utf8'));
    const now = Date.now() / 1000;
    return (state.cookies || [])
      .filter((c: any) => String(c.domain || '').toLowerCase().includes('xiaohongshu.com'))
      .filter((c: any) => !c.expires || c.expires < 0 || c.expires > now)
      .map((c: any) => `${c.name}=${c.value}`)
      .join('; ');
  } catch {
    return '';
  }
}

function isIdentChar(ch: string): boolean {
  return !!ch && /[A-Za-z0-9_$]/.test(ch);
}

/**
 * 从 SSR HTML 中安全提取并解析 `window.__INITIAL_STATE__`。
 *
 * 为什么不用正则 `\{[\s\S]*?\}</script>` + 全局替换 `undefined`：
 * 1. 笔记正文可能出现 `</script>` 或英文单词 `undefined`；
 * 2. 逐字符跟踪引号转义与花括号配平，只在字符串外部把裸 `undefined` 替换成 `null`，
 *    不会破坏笔记正文内容。
 */
export function parseInitialState(html: string): any {
  const marker = /window\.__INITIAL_STATE__\s*=\s*/.exec(html || '');
  if (!marker) return null;
  let i = marker.index + marker[0].length;
  while (i < html.length && /\s/.test(html[i])) i += 1;
  if (html[i] !== '{') return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  let out = '';

  for (; i < html.length; i += 1) {
    const ch = html[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '{') {
      depth += 1;
      out += ch;
      continue;
    }
    if (ch === '}') {
      depth -= 1;
      out += ch;
      if (depth === 0) break;
      continue;
    }
    if (ch === 'u' && html.startsWith('undefined', i)) {
      const prev = i > 0 ? html[i - 1] : '';
      const next = html[i + 9] || '';
      if (!isIdentChar(prev) && !isIdentChar(next)) {
        out += 'null';
        i += 8;
        continue;
      }
    }
    out += ch;
  }
  if (depth !== 0) return null;
  try {
    return JSON.parse(out);
  } catch {
    return null;
  }
}

function withHttpsFirst(urls: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (u: string) => {
    if (!u || seen.has(u)) return;
    seen.add(u);
    out.push(u);
  };
  for (const raw of urls) {
    if (typeof raw !== 'string' || !/^https?:\/\//i.test(raw)) continue;
    if (raw.startsWith('http://')) {
      push('https://' + raw.slice('http://'.length));
      push(raw);
    } else {
      push(raw);
    }
  }
  return out;
}

/** 去掉小红书 CDN 路径前两段动态时间戳与签名，保留稳定素材键。 */
function stableXhsImageKey(img: any, primaryUrl: string): string {
  const fileId = String(img?.fileId || '').trim();
  if (fileId) return digest('xhs:file:' + fileId);
  const traceId = String(img?.traceId || '').trim();
  if (traceId) return digest('xhs:trace:' + traceId);
  try {
    const pathname = new URL(primaryUrl).pathname;
    const stripped = pathname.replace(/^\/\d{10,14}\/[0-9a-f]{16,64}\//i, '/');
    return digest('xhs:path:' + stripped);
  } catch {
    return digest('xhs:url:' + primaryUrl);
  }
}

function collectStreamUrls(streamObj: any): string[] {
  const urls: string[] = [];
  if (!streamObj || typeof streamObj !== 'object') return urls;
  for (const codec of ['h264', 'h265', 'av1', 'h266']) {
    for (const entry of Array.isArray(streamObj[codec]) ? streamObj[codec] : []) {
      if (typeof entry?.masterUrl === 'string') urls.push(entry.masterUrl);
      if (Array.isArray(entry?.backupUrls)) {
        for (const b of entry.backupUrls) if (typeof b === 'string') urls.push(b);
      }
    }
  }
  return withHttpsFirst(urls);
}

/** 提取小红书笔记图片列表（首选 WB_DFT 默认高清图，保留多 CDN 与预览图回退）。 */
export function extractXhsImages(rawNote: any): XhsImageItem[] {
  const list: any[] = Array.isArray(rawNote?.imageList) ? rawNote.imageList : [];
  const items: XhsImageItem[] = [];
  for (const img of list) {
    const infoList: any[] = Array.isArray(img?.infoList) ? img.infoList : [];
    const dft = infoList.find((x) => x?.imageScene === 'WB_DFT')?.url;
    const prv = infoList.find((x) => x?.imageScene === 'WB_PRV')?.url;
    const candidates = withHttpsFirst([
      dft,
      img?.urlDefault,
      img?.url,
      prv,
      img?.urlPre,
    ].filter((u): u is string => typeof u === 'string'));
    if (!candidates.length) continue;
    const liveUrls = img?.livePhoto ? collectStreamUrls(img.stream) : [];
    items.push({
      index: items.length + 1,
      imageKey: stableXhsImageKey(img, candidates[0]),
      urls: candidates,
      width: Number(img?.width || 0),
      height: Number(img?.height || 0),
      livePhoto: !!img?.livePhoto,
      liveUrls,
    });
  }
  return items;
}

function videoLabel(width: number, height: number, codec: string): string {
  const shortSide = width && height ? Math.min(width, height) : (height || width);
  const res = shortSide >= 2160 ? '4K'
    : shortSide >= 1440 ? '2K'
      : shortSide >= 1080 ? '1080P'
        : shortSide >= 720 ? '720P'
          : shortSide >= 480 ? '480P'
            : shortSide > 0 ? `${shortSide}P` : '原画';
  const tag = codec.toUpperCase();
  return tag && tag !== 'H264' ? `${res} (${tag})` : res;
}

/** 提取小红书视频笔记的可下载视频流，按清晰度与 H.264 兼容性排序去重。 */
export function extractXhsVideoStreams(rawNote: any): XhsVideoStream[] {
  const streamObj = rawNote?.video?.media?.stream;
  if (!streamObj || typeof streamObj !== 'object') return [];
  const raw: XhsVideoStream[] = [];
  for (const codecKey of ['h264', 'h265', 'av1', 'h266']) {
    const arr = Array.isArray(streamObj[codecKey]) ? streamObj[codecKey] : [];
    for (const s of arr) {
      const urls = withHttpsFirst([
        ...(typeof s?.masterUrl === 'string' ? [s.masterUrl] : []),
        ...(Array.isArray(s?.backupUrls) ? s.backupUrls : []),
      ]);
      if (!urls.length) continue;
      const width = Number(s?.width || 0);
      const height = Number(s?.height || 0);
      const codec = String(s?.videoCodec || codecKey).toLowerCase();
      const acodec = String(s?.audioCodec || 'aac').toLowerCase();
      const bytes = Number(s?.size || 0) > 0 ? Number(s.size) : null;
      const bitrate = Number(s?.avgBitrate || s?.videoBitrate || 0) > 0
        ? Number(s.avgBitrate || s.videoBitrate) : null;
      const fps = Number(s?.fps || 0);
      const id = width && height
        ? `xhs-${codec}-${width}x${height}`
        : `xhs-${codec}-${raw.length + 1}`;
      raw.push({
        id, label: videoLabel(width, height, codec), codec, acodec,
        width, height, fps, bytes, bitrate, urls,
      });
    }
  }
  raw.sort((a, b) => {
    const pxDiff = (b.width * b.height) - (a.width * a.height);
    if (pxDiff !== 0) return pxDiff;
    const h264Diff = Number(b.codec === 'h264') - Number(a.codec === 'h264');
    if (h264Diff !== 0) return h264Diff;
    return (b.bitrate || b.bytes || 0) - (a.bitrate || a.bytes || 0);
  });
  const seen = new Set<string>();
  return raw.filter((s) => (seen.has(s.id) ? false : (seen.add(s.id), true)));
}

/** 将小红书 `noteDetailMap[id].note` 归一为结构化对象。 */
export function parseXiaohongshuNote(rawNote: any, sourceUrl: string): XhsNoteInfo {
  const noteId = String(rawNote?.noteId || rawNote?.id || extractNoteId(sourceUrl) || '').trim();
  const title = String(rawNote?.title || '').trim();
  const desc = String(rawNote?.desc || '').trim();
  const firstLine = desc.split(/\r?\n/).map((s) => s.trim()).find(Boolean) || '';
  const displayTitle = title || firstLine.slice(0, 60) || `xiaohongshu_${noteId || 'note'}`;
  const author = String(rawNote?.user?.nickname || '').trim();
  const authorId = String(rawNote?.user?.userId || '').trim();
  const tags = (Array.isArray(rawNote?.tagList) ? rawNote.tagList : [])
    .map((t: any) => String(t?.name || '').trim())
    .filter(Boolean);
  const images = extractXhsImages(rawNote);
  const videos = extractXhsVideoStreams(rawNote);
  const type: 'normal' | 'video' = (rawNote?.type === 'video' || videos.length > 0) ? 'video' : 'normal';
  const rawDur = Number(rawNote?.video?.capa?.duration || 0);
  const streamDur = Number(rawNote?.video?.media?.stream?.h264?.[0]?.duration || 0);
  const durationMs = streamDur > 0
    ? Math.round(streamDur)
    : rawDur > 0 ? Math.round(rawDur <= 3600 ? rawDur * 1000 : rawDur) : null;
  const interactInfo = rawNote?.interactInfo || {};
  const strOrNull = (v: unknown) => (v !== undefined && v !== null && String(v).trim() !== '' ? String(v) : null);

  return {
    noteId,
    type,
    title,
    displayTitle,
    desc,
    author,
    authorId,
    tags,
    publishedAt: Number(rawNote?.time || 0) > 0 ? Number(rawNote.time) : null,
    updatedAt: Number(rawNote?.lastUpdateTime || 0) > 0 ? Number(rawNote.lastUpdateTime) : null,
    ipLocation: String(rawNote?.ipLocation || '').trim() || null,
    interact: {
      liked: strOrNull(interactInfo.likedCount),
      collected: strOrNull(interactInfo.collectedCount),
      comments: strOrNull(interactInfo.commentCount),
      shared: strOrNull(interactInfo.shareCount),
    },
    durationMs,
    sourceUrl: sourceUrl || `${HOST}/explore/${noteId}`,
    thumbnail: images[0]?.urls[0] || '',
    images,
    videos,
  };
}

/** 构造适合人和 Agent 直接阅读的纯文本笔记（note.txt）。 */
export function formatNoteText(info: XhsNoteInfo): string {
  const canonicalUrl = info.noteId ? `${HOST}/explore/${info.noteId}` : info.sourceUrl;
  const lines: string[] = [];
  lines.push(`标题：${info.title || info.displayTitle}`);
  if (info.author) lines.push(`作者：${info.author}${info.authorId ? ` (${info.authorId})` : ''}`);
  lines.push(`链接：${canonicalUrl}`);
  if (info.publishedAt) lines.push(`发布时间：${new Date(info.publishedAt).toISOString()}`);
  if (info.ipLocation) lines.push(`归属地：${info.ipLocation}`);
  if (info.tags.length) lines.push(`标签：${info.tags.map((t) => `#${t}`).join(' ')}`);
  lines.push('');
  lines.push(info.desc || '（无正文）');
  return lines.join('\n') + '\n';
}

/** 构造标准化 JSON 元数据（metadata.json），便于外部 Agent 零幻觉消费。 */
export function buildNoteMetadata(info: XhsNoteInfo) {
  return {
    schema: 1,
    platform: 'xiaohongshu',
    sourceId: info.noteId,
    type: info.type,
    url: info.noteId ? `${HOST}/explore/${info.noteId}` : info.sourceUrl,
    title: info.title,
    displayTitle: info.displayTitle,
    author: info.author,
    authorId: info.authorId || null,
    desc: info.desc,
    tags: info.tags,
    publishedAt: info.publishedAt,
    updatedAt: info.updatedAt,
    ipLocation: info.ipLocation,
    interact: info.interact,
    imageCount: info.images.length,
    livePhotoCount: info.images.filter((i) => i.livePhoto).length,
    durationMs: info.durationMs,
  };
}

function xhsItemMeta(info: XhsNoteInfo) {
  return {
    title: info.title || info.displayTitle || undefined,
    author: info.author || undefined,
    desc: info.desc || undefined,
    tags: info.tags.length ? [...info.tags] : undefined,
    sourceUrl: info.noteId ? `${HOST}/explore/${info.noteId}` : info.sourceUrl,
    publishedAt: info.publishedAt ?? null,
  };
}

function hostOf(raw: string): string {
  try { return new URL(raw).hostname.toLowerCase(); } catch { return ''; }
}

/** 请求笔记 SSR 页面（自动跟一次短链重定向，按需携带本地可选 cookie）。 */
async function fetchNoteInfo(input: string): Promise<XhsNoteInfo> {
  let target = firstUrl(input) || (input || '').trim();
  if (!/^https?:\/\//i.test(target)) {
    throw new VdlError('bad_input', '请提供小红书笔记链接或分享文案');
  }
  const cookie = xhsCookieHeader();
  const baseHeaders: Record<string, string> = {
    'User-Agent': UA,
    'Accept-Language': 'zh-CN,zh;q=0.9',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    Referer: REFERER,
    ...(cookie ? { Cookie: cookie } : {}),
  };

  // 短链先解析落点；同时完整链接一次 GET 即可拿到 SSR HTML
  const res = await fetch(target, { headers: baseHeaders, redirect: 'follow' });
  const finalUrl = res.url || target;
  const html = await res.text();
  if (!res.ok) {
    throw new VdlError(`http_${res.status}`, `小红书页面请求失败 HTTP ${res.status}`);
  }

  const finalHost = hostOf(finalUrl);
  if (!XHS_SITE_HOST.test(finalHost) && !XHS_SHORT_HOST.test(finalHost)) {
    throw new VdlError('bad_input', `跳转后的地址不是小红书页面：${finalUrl}`);
  }
  if (/\/website-login\/captcha|\/captcha\b/i.test(finalUrl)) {
    throw new VdlError(
      'blocked',
      '小红书触发安全验证，暂无法直接采集',
      '稍后重试，或先运行 auth xiaohongshu 登录后再试',
    );
  }

  const hadToken = /[?&]xsec_token=[^&]+/i.test(target) || /[?&]xsec_token=[^&]+/i.test(finalUrl);
  const state = parseInitialState(html);
  const map = state?.note?.noteDetailMap;
  let noteId = extractNoteId(finalUrl) || extractNoteId(target);
  let rawNote = noteId && map?.[noteId]?.note ? map[noteId].note : null;
  if (!rawNote && map && typeof map === 'object') {
    for (const [k, v] of Object.entries<any>(map)) {
      if (v?.note && (v.note.noteId || v.note.imageList || v.note.video)) {
        rawNote = v.note;
        if (!noteId) noteId = String(v.note.noteId || k);
        break;
      }
    }
  }

  if (!rawNote) {
    if (/\/404\b/i.test(finalUrl) && !hadToken) {
      throw new VdlError(
        'need_token',
        '该小红书链接缺少 xsec_token，平台已重定向到 404 页面',
        '请从小红书 App 复制分享短链（xhslink.com）或复制浏览器中带 xsec_token 的完整链接',
      );
    }
    throw new VdlError(
      'not_found',
      '未能从页面解析到小红书笔记详情（可能已删除、仅作者可见或 xsec_token 已过期）',
      '重新复制最新分享链接，或运行 auth xiaohongshu 登录后重试',
    );
  }

  return parseXiaohongshuNote(rawNote, finalUrl);
}

function buildProbeFromInfo(info: XhsNoteInfo): ProbeResult {
  xhsCache().set(info.noteId, info);
  const formats: Format[] = [];
  const warnings: string[] = [];

  if (info.type === 'video' && info.videos.length) {
    for (const s of info.videos) {
      xhsPreviewUrls().set(s.id, s.urls);
      formats.push(format({
        id: s.id,
        label: s.label,
        width: s.width,
        height: s.height,
        ext: 'mp4',
        vcodec: s.codec,
        acodec: s.acodec,
        fps: s.fps,
        bytes: s.bytes,
        bitrate: s.bitrate,
      }));
    }
    formats[0].recommended = true;
    formats.push(format({
      id: 'note',
      label: '仅笔记正文与元数据',
      ext: 'txt',
      recommended: false,
    }));
  } else {
    if (!info.images.length) {
      throw new VdlError('no_stream', '这篇小红书笔记没有可下载的图片或视频流');
    }
    formats.push(format({
      id: 'images',
      label: `图集（${info.images.length} 张）`,
      width: info.images[0].width,
      height: info.images[0].height,
      ext: 'jpg',
      recommended: true,
    }));
    formats.push(format({
      id: 'note',
      label: '仅笔记正文与元数据',
      ext: 'txt',
      recommended: false,
    }));
    const liveCount = info.images.filter((i) => i.livePhoto).length;
    if (liveCount > 0) warnings.push(`含 ${liveCount} 张实况图（当前保存静态原图，实况信息记入 metadata.json）`);
  }

  const imageKeys = info.type === 'normal'
    ? Object.fromEntries(info.images.map((item) => ['image:' + item.index, item.imageKey]))
    : undefined;

  return {
    schema: 2,
    ok: true,
    platform: 'xiaohongshu',
    engine: 'xiaohongshu-http',
    media: {
      id: info.noteId,
      title: info.displayTitle,
      author: info.author,
      desc: info.desc || undefined,
      duration_ms: info.durationMs,
      thumbnail: info.thumbnail,
      source_url: info.sourceUrl,
      platform: 'xiaohongshu',
      parts: [],
      ...(info.type === 'normal' ? {
        images: info.images.map((item) => item.urls[0]),
        imageKeys,
      } : {}),
    },
    formats,
    warnings,
    error: null,
  };
}

async function probeXiaohongshuImpl(input: string): Promise<ProbeResult> {
  const info = await fetchNoteInfo(input);
  return buildProbeFromInfo(info);
}

async function streamVideoTo(url: string, part: string): Promise<number> {
  let resume = existsSync(part) ? statSync(part).size : 0;
  const headers: Record<string, string> = { 'User-Agent': UA, Referer: REFERER, Accept: '*/*' };
  if (resume) headers.Range = `bytes=${resume}-`;
  const res = await fetch(url, { headers, redirect: 'follow' });
  if (!res.ok && res.status !== 206) throw new VdlError(`http_${res.status}`, `小红书视频下载失败 HTTP ${res.status}`);
  if (resume && res.status !== 206) resume = 0;

  const total = Number(res.headers.get('content-length') || 0) + resume;
  const fh = await open(part, resume ? 'a' : 'w');
  let written = resume;
  let sinceStart = 0;
  const startedAt = Date.now();
  let last = 0;
  try {
    if (!res.body) throw new VdlError('no_stream', '视频响应没有 body');
    for await (const chunk of res.body as any) {
      throwIfCancelled();
      await fh.write(chunk);
      written += chunk.length;
      sinceStart += chunk.length;
      await throttle(sinceStart, startedAt);
      const now = Date.now();
      if (now - last > 200) { last = now; report(written, total); }
    }
  } finally {
    await fh.close();
  }
  report(written, total || written);
  return statSync(part).size;
}

async function downloadVideoCandidates(urls: string[], dest: string): Promise<number> {
  const part = dest + '.part';
  let last: unknown = null;
  for (const url of urls) {
    try {
      await streamVideoTo(url, part);
      renameSync(part, dest);
      return statSync(dest).size;
    } catch (err) {
      if (err instanceof DownloadCancelled) throw err;
      last = err;
    }
  }
  throw last instanceof Error ? last : new VdlError('download_failed', '所有视频候选地址都失败');
}

function writeTextIfChanged(path: string, text: string, force = false): boolean {
  const buf = Buffer.from(text, 'utf8');
  if (!force && existsSync(path)) {
    try {
      const existing = readFileSync(path);
      if (existing.equals(buf)) return true;
    } catch { /* rewrite */ }
  }
  publishBuffer(path, buf);
  return false;
}

async function saveNoteOnly(info: XhsNoteInfo, outDir: string, opts: DownloadOptions = {}) {
  const force = opts.force === true;
  const vars = {
    platform: 'xiaohongshu', author: info.author, title: info.displayTitle, id: info.noteId, format: 'note',
  };
  const targetDir = resolveTemplateDir(outDir, opts.dirTemplate, vars);
  const stem = resolveTemplateStem(opts.fileTemplate, vars, `${info.noteId}_${safeName(info.displayTitle)}`);
  const archivedNote = !force
    ? findArchivedArtifact({ platform: 'xiaohongshu', sourceId: info.noteId, kind: 'note', actualFormat: 'note', outDir })
    : null;
  const archivedMeta = !force
    ? findArchivedArtifact({ platform: 'xiaohongshu', sourceId: info.noteId, kind: 'metadata', actualFormat: 'metadata', outDir })
    : null;

  const notePath = archivedNote ? archivedNote.path : join(targetDir, `${stem}.note.txt`);
  const metaPath = archivedMeta ? archivedMeta.path : join(targetDir, `${stem}.metadata.json`);
  const noteSkipped = archivedNote ? true : writeTextIfChanged(notePath, formatNoteText(info), force);
  const metaSkipped = archivedMeta ? true : writeTextIfChanged(metaPath, JSON.stringify(buildNoteMetadata(info), null, 2) + '\n', force);
  return {
    source: { platform: 'xiaohongshu', sourceId: info.noteId || null, primary: null, actualFormat: 'note' },
    path: notePath,
    bytes: statSync(notePath).size,
    skipped: noteSkipped && metaSkipped,
    noteFile: notePath,
    metadataFile: metaPath,
    warnings: [] as string[],
    itemMeta: xhsItemMeta(info),
  };
}

async function getXiaohongshuImpl(
  input: string,
  formatId: string | null,
  outDir: string,
  opts: DownloadOptions = {},
) {
  const probe = await probeXiaohongshuImpl(input);
  const info = xhsCache().get(probe.media!.id)!;
  const sel = shopSelection(opts);
  if (sel.detailIndices) {
    throw new VdlError('bad_input', '小红书笔记没有详情图分组，请使用 --images 或 image_indices');
  }

  // 仅取笔记正文与元数据（零图片/视频流量）
  if (formatId === 'note' && !sel.imageIndices) {
    return saveNoteOnly(info, outDir, opts);
  }

  // 视频笔记
  if (info.type === 'video' && info.videos.length) {
    if (sel.imageIndices) {
      throw new VdlError('bad_input', '该小红书笔记是视频作品，不支持按序号选图');
    }
    const fmt = formatId
      ? probe.formats.find((f) => f.id === formatId && f.id !== 'note')
      : (probe.formats.find((f) => f.recommended) || probe.formats[0]);
    if (!fmt) {
      const usable = probe.formats.map((f) => f.id).join(' / ');
      throw new VdlError('no_stream', `没有找到档位 ${formatId}（可用：${usable}）`);
    }
    const stream = info.videos.find((v) => v.id === fmt.id);
    if (!stream?.urls.length) throw new VdlError('no_stream', '该视频档位没有可用地址');

    const videoVars = {
      platform: 'xiaohongshu', author: info.author, title: info.displayTitle, id: info.noteId, format: fmt.label,
    };
    const targetDir = resolveTemplateDir(outDir, opts.dirTemplate, videoVars);
    const baseStem = resolveTemplateStem(opts.fileTemplate, videoVars, `${info.noteId}_${safeName(info.displayTitle)}`);
    const videoStem = opts.fileTemplate
      ? baseStem
      : `${baseStem}_${safeName(fmt.label, 16, fmt.id)}`;
    const archived = !opts.force
      ? findArchivedArtifact({ platform: 'xiaohongshu', sourceId: info.noteId, kind: 'video', actualFormat: fmt.id, outDir })
      : null;
    const dest = archived
      ? reserveDest(dirname(archived.path), basename(archived.path))
      : reserveDest(targetDir, `${videoStem}.mp4`);
    try {
      let skipped = true;
      if (!archived && (opts.force || !existsSync(dest))) {
        await downloadVideoCandidates(stream.urls, dest);
        skipped = false;
      }
      const notePath = join(dirname(dest), `${baseStem}.note.txt`);
      const metaPath = join(dirname(dest), `${baseStem}.metadata.json`);
      writeTextIfChanged(notePath, formatNoteText(info), opts.force === true);
      writeTextIfChanged(metaPath, JSON.stringify(buildNoteMetadata(info), null, 2) + '\n', opts.force === true);

      const archivedCover = opts.cover && !opts.force
        ? findArchivedArtifact({ platform: 'xiaohongshu', sourceId: info.noteId, kind: 'cover', actualFormat: fmt.id, outDir })
        : null;
      const cover = opts.cover
        ? (archivedCover ? { cover: archivedCover.path, warnings: [] }
          : await saveCover(dest, info.thumbnail, info.sourceUrl))
        : { warnings: [] };

      return {
        source: mediaSource(probe, fmt, 'video'),
        path: dest,
        bytes: statSync(dest).size,
        skipped,
        noteFile: notePath,
        metadataFile: metaPath,
        ...cover,
        itemMeta: xhsItemMeta(info),
      };
    } finally {
      releaseDest(dest);
    }
  }

  // 图文笔记
  if (formatId && !['images', 'note'].includes(formatId)) {
    throw new VdlError('bad_input', '小红书图文笔记档位可选 images 或 note');
  }
  const chosen = sel.imageIndices ? sel.imageIndices : info.images.map((item) => item.index);
  const plan: GalleryPicturePlan[] = chosen.map((index) => {
    const item = info.images[index - 1];
    if (!item) throw new VdlError('bad_input', '图片序号越界：' + index);
    if (sel.imageKeys && sel.imageKeys['image:' + index] !== item.imageKey) {
      throw new VdlError('identity_mismatch', '图片清单已变化，请重新解析后选择');
    }
    return {
      kind: 'image',
      group: 'images',
      index,
      imageKey: item.imageKey,
      urls: item.urls,
      label: '第 ' + index + ' 张笔记图',
      referer: REFERER,
    };
  });

  const galleryRoot = resolveTemplateDir(outDir, opts.dirTemplate, {
    platform: 'xiaohongshu', author: info.author, title: info.displayTitle, id: info.noteId, format: 'images',
  });
  const { dir, db } = await openGalleryDir({
    outDir: galleryRoot,
    title: info.displayTitle,
    fallbackTitle: `xiaohongshu_${info.noteId}`,
    identity: digest('xiaohongshu:' + info.noteId),
    suffix: info.noteId.slice(-12),
    dbName: '.vdacc-gallery.sqlite',
    conflictMessage: '同名小红书笔记目录已被占用，请更换输出目录',
  });
  try {
    const notePath = join(dir, 'note.txt');
    const metaPath = join(dir, 'metadata.json');
    const noteSkipped = writeTextIfChanged(notePath, formatNoteText(info), opts.force === true);
    const metaSkipped = writeTextIfChanged(metaPath, JSON.stringify(buildNoteMetadata(info), null, 2) + '\n', opts.force === true);

    const { pictures, imageFiles, detailImageFiles, imageBytes, failures } = await saveGalleryPictures(
      db, dir, plan, { force: opts.force },
    );
    const warnings: string[] = [];
    if (imageFiles.length) warnings.push('笔记图片 ' + imageFiles.length + ' 张：' + join(dir, 'images'));
    const result: GalleryGetResult = {
      source: { platform: 'xiaohongshu', sourceId: info.noteId || null, primary: null, actualFormat: null },
      path: join(dir, 'images'),
      bytes: imageBytes,
      skipped: noteSkipped && metaSkipped && pictures.every((file) => file.skipped),
      warnings,
      pictures,
      imageFiles,
      detailImageFiles,
      imageBytes,
      noteFile: notePath,
      metadataFile: metaPath,
      itemMeta: xhsItemMeta(info),
    };
    if (failures.length) throw new GalleryImageError(result, failures);
    return result;
  } finally {
    db.close();
  }
}

export const probeXiaohongshu = scopedOperation(probeXiaohongshuImpl);
export const getXiaohongshu = scopedOperation(getXiaohongshuImpl);
