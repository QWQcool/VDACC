/**
 * 小红书笔记纯 HTTP 解析与探测模块（桌面端与 Android 端共用，零 `node:fs` / `bun:sqlite` 依赖）。
 *
 * 2026-12-06 实测结论：
 * - `xiaohongshu.com/explore/<24hex>?xsec_token=...` 与 `/discovery/item/<24hex>?xsec_token=...`
 *   纯 HTTP GET 直接返回 SSR HTML，内置 `window.__INITIAL_STATE__`，无需浏览器或登录态；
 * - 缺少 `xsec_token` 的裸链接会被平台重定向到 `/404?source=/404/sec_...`；
 *   App 分享短链（`xhslink.com`）重定向后会自带 `xsec_token`。
 */
import { createHash } from 'node:crypto';
import { VdlError } from '../core/errors';
import { UA } from '../core/http';
import { operationState, scopedOperation } from '../core/operation';
import { firstUrl } from '../core/platform';
import { format, type ArchiveItemMeta, type Format, type ProbeResult } from '../core/types';

export const XHS_HOST = 'https://www.xiaohongshu.com';
export const XHS_REFERER = `${XHS_HOST}/explore`;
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

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** 供同一次 operation 内的下载阶段复用已探测的笔记详情。 */
export function xiaohongshuNotes(): Map<string, XhsNoteInfo> {
  return xhsCache();
}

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

function isIdentChar(ch: string): boolean {
  return !!ch && /[A-Za-z0-9_$]/.test(ch);
}

/**
 * 从 SSR HTML 中安全提取并解析 `window.__INITIAL_STATE__`。
 * 逐字符跟踪引号转义与花括号配平，只在字符串外部把裸 `undefined` 替换成 `null`，
 * 不会破坏笔记正文内容。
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
  if (fileId) return sha256Hex('xhs:file:' + fileId);
  const traceId = String(img?.traceId || '').trim();
  if (traceId) return sha256Hex('xhs:trace:' + traceId);
  try {
    const pathname = new URL(primaryUrl).pathname;
    const stripped = pathname.replace(/^\/\d{10,14}\/[0-9a-f]{16,64}\//i, '/');
    return sha256Hex('xhs:path:' + stripped);
  } catch {
    return sha256Hex('xhs:url:' + primaryUrl);
  }
}

function collectStreamUrls(streamObj: any): string[] {
  const urls: string[] = [];
  if (!streamObj || typeof streamObj !== 'object') return urls;
  for (const codec of ['h264', 'h265', 'av1', 'h266']) {
    for (const entry of Array.isArray(streamObj[codec]) ? streamObj[codec] : []) {
      if (typeof entry?.masterUrl === 'string') urls.push(entry.masterUrl);
      if (typeof entry?.url === 'string') urls.push(entry.url);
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
    const liveUrls = collectStreamUrls(img?.stream);
    const livePhoto = Boolean(img?.livePhoto) || liveUrls.length > 0;
    items.push({
      index: items.length + 1,
      imageKey: stableXhsImageKey(img, candidates[0]),
      urls: candidates,
      width: Number(img?.width || 0),
      height: Number(img?.height || 0),
      livePhoto,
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
    sourceUrl: sourceUrl || `${XHS_HOST}/explore/${noteId}`,
    thumbnail: images[0]?.urls[0] || '',
    images,
    videos,
  };
}

/** 构造适合人和 Agent 直接阅读的纯文本笔记（note.txt）。 */
export function formatNoteText(info: XhsNoteInfo): string {
  const canonicalUrl = info.noteId ? `${XHS_HOST}/explore/${info.noteId}` : info.sourceUrl;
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
    url: info.noteId ? `${XHS_HOST}/explore/${info.noteId}` : info.sourceUrl,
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
    livePhotoIndices: info.images.filter((i) => i.livePhoto).map((i) => i.index),
    durationMs: info.durationMs,
  };
}

export function xhsItemMeta(info: XhsNoteInfo): ArchiveItemMeta {
  return {
    title: info.title || info.displayTitle || undefined,
    author: info.author || undefined,
    desc: info.desc || undefined,
    tags: info.tags.length ? [...info.tags] : undefined,
    sourceUrl: info.noteId ? `${XHS_HOST}/explore/${info.noteId}` : info.sourceUrl,
    publishedAt: info.publishedAt ?? null,
  };
}

function notePageUrl(raw: string, base?: URL): URL {
  let url: URL;
  try { url = new URL(raw, base); }
  catch { throw new VdlError('bad_input', '小红书笔记链接无效'); }
  if (!base && url.protocol === 'http:') url.protocol = 'https:';
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      (!XHS_SITE_HOST.test(url.hostname) && !XHS_SHORT_HOST.test(url.hostname))) {
    throw new VdlError('bad_input', '笔记链接必须指向小红书的 HTTPS 页面');
  }
  return url;
}

/** 短链和主站是不同的 Cookie 域，每一跳都重新按目标选择凭据。 */
export async function fetchXhsNoteInfo(input: string, cookieFor?: (url: URL) => string): Promise<XhsNoteInfo> {
  const target = firstUrl(input) || (input || '').trim();
  if (!/^https?:\/\//i.test(target)) {
    throw new VdlError('bad_input', '请提供小红书笔记链接或分享文案');
  }
  const baseHeaders: Record<string, string> = {
    'User-Agent': UA,
    'Accept-Language': 'zh-CN,zh;q=0.9',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    Referer: XHS_REFERER,
  };

  let page = notePageUrl(target);
  let res: Response;
  for (let hops = 0; ; hops++) {
    const cookie = XHS_SITE_HOST.test(page.hostname) ? cookieFor?.(page) : '';
    res = await fetch(page.href, { headers: cookie ? { ...baseHeaders, Cookie: cookie } : baseHeaders, redirect: 'manual' });
    if (![301, 302, 303, 307, 308].includes(res.status)) break;
    const location = res.headers.get('location');
    await res.body?.cancel();
    if (!location || hops >= 5) throw new VdlError('bad_input', '小红书页面跳转无效或次数过多');
    page = notePageUrl(location, page);
  }
  const finalUrl = res.url ? notePageUrl(res.url, page).href : page.href;
  const html = await res.text();
  if (!res.ok) {
    throw new VdlError(`http_${res.status}`, `小红书页面请求失败 HTTP ${res.status}`);
  }

  if (/\/website-login\/captcha|\/captcha\b/i.test(finalUrl)) {
    throw new VdlError(
      'blocked',
      '小红书触发安全验证，暂无法直接采集',
      '稍后重试，或先登录后再试',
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
      '重新复制最新分享链接后重试',
    );
  }

  return parseXiaohongshuNote(rawNote, finalUrl);
}

export function buildXhsProbeFromInfo(info: XhsNoteInfo): ProbeResult {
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
    const liveItems = info.images.filter((i) => i.livePhoto);
    const liveCount = liveItems.length;
    const liveWithUrls = liveItems.filter((i) => i.liveUrls.length > 0);
    const liveMissingCount = liveCount - liveWithUrls.length;
    formats.push(format({
      id: 'images',
      label: liveCount > 0 ? `图集（${info.images.length} 张，含 ${liveCount} 张实况）` : `图集（${info.images.length} 张）`,
      width: info.images[0].width,
      height: info.images[0].height,
      ext: 'jpg',
      recommended: true,
    }));
    if (liveCount > 0) {
      formats.push(format({
        id: 'live',
        label: `仅实况视频（${liveCount} 段）`,
        width: liveItems[0].width,
        height: liveItems[0].height,
        ext: 'mp4',
        recommended: false,
        available: liveWithUrls.length > 0,
        reason: liveWithUrls.length > 0 ? null : '平台未返回实况视频流地址',
      }));
    }
    formats.push(format({
      id: 'note',
      label: '仅笔记正文与元数据',
      ext: 'txt',
      recommended: false,
    }));
    if (liveCount > 0 && liveWithUrls.length === 0) {
      warnings.push(`含 ${liveCount} 张实况图，但平台未返回视频流地址（仅能保存静态原图）`);
    } else if (liveMissingCount > 0) {
      warnings.push(`含 ${liveCount} 张实况图，其中 ${liveMissingCount} 张缺少平台返回的视频流地址（将仅保存静态原图并标注缺失）`);
    }
  }

  const imageKeys = info.type === 'normal'
    ? Object.fromEntries(info.images.map((item) => ['image:' + item.index, item.imageKey]))
    : undefined;
  const livePhotoIndices = info.type === 'normal'
    ? info.images.filter((i) => i.livePhoto).map((i) => i.index)
    : [];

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
        ...(livePhotoIndices.length ? { livePhotoIndices } : {}),
      } : {}),
    },
    formats,
    warnings,
    error: null,
  };
}

export async function probeXiaohongshuWithCookie(input: string, cookieFor?: (url: URL) => string): Promise<ProbeResult> {
  const info = await fetchXhsNoteInfo(input, cookieFor);
  return buildXhsProbeFromInfo(info);
}

export const probeXiaohongshuPure = scopedOperation((input: string) => probeXiaohongshuWithCookie(input));
