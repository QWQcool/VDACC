/**
 * 播客纯 HTTP 解析与探测模块（小宇宙单集/节目主页 + 通用 RSS 2.0 / Atom，零 `node:fs` / `bun:sqlite` 依赖）。
 *
 * 2026-12-25 实测结论：
 * - 小宇宙单集 SSR 含 `<script id="__NEXT_DATA__">` 与 `og:audio`，`media.xyzcdn.net` 支持 HTTP 206 Range；
 * - 小宇宙节目主页 SSR 的 `episodes` 仅内置最近部分单集（实测 40 期节目仅列 15 期），须如实警告；
 * - 部分 RSS 域名（如 `feed.xyzfm.space`）可能跳转返回 HTTP 200 HTML 403 页，必须校验 XML 根节点并拒绝 HTML 假包。
 */
import { createHash } from 'node:crypto';
import { VdlError } from '../core/errors';
import { decodeHtmlEntities, htmlToReadableText, withHttpsFirst } from '../core/html_text';
import { UA } from '../core/http';
import { operationState, scopedOperation } from '../core/operation';
import { firstUrl, isPodcastRssLikeUrl } from '../core/platform';
import { streamUrlAllowed } from '../core/security';
import { format, type ArchiveItemMeta, type Format, type Part, type ProbeResult } from '../core/types';

export const XYZ_HOST = 'https://www.xiaoyuzhoufm.com';
export const XYZ_REFERER = `${XYZ_HOST}/`;
const XYZ_EPISODE_RE = /\/episode\/([0-9a-f]{24})(?:\/|$)/i;
const XYZ_PODCAST_RE = /\/podcast\/([0-9a-f]{24})(?:\/|$)/i;
const EP_HASH_RE = /^#vdacc-ep=([0-9a-f]{8,64})$/i;

export interface PodcastEpisodeInfo {
  id: string;
  provider: 'xiaoyuzhou' | 'rss';
  title: string;
  showTitle: string;
  showId: string;
  author: string;
  desc: string;
  shownotes: string;
  durationMs: number | null;
  publishedAt: string | null;
  cover: string;
  sourceUrl: string;
  feedUrl?: string;
  audioUrl: string;
  audioUrls: string[];
  ext: string;
  mimeType: string;
  bytes: number | null;
  paid: boolean;
  state: 'ok' | 'gone' | 'private';
  unavailableReason?: string;
}

export interface PodcastFeedInfo {
  id: string;
  provider: 'xiaoyuzhou' | 'rss';
  title: string;
  author: string;
  desc: string;
  cover: string;
  sourceUrl: string;
  declaredTotal: number;
  episodes: PodcastEpisodeInfo[];
  warnings: string[];
}

export type ParsedPodcastInput =
  | { kind: 'xyz-episode'; id: string; url: string }
  | { kind: 'xyz-podcast'; id: string; url: string }
  | { kind: 'rss-episode'; feedUrl: string; episodeKey: string; url: string }
  | { kind: 'rss-feed'; feedUrl: string; url: string };

const episodeCache = operationState(() => new Map<string, PodcastEpisodeInfo>());
const previewUrls = operationState(() => new Map<string, string[]>());

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function podcastEpisodes(): Map<string, PodcastEpisodeInfo> {
  return episodeCache();
}

export function previewPodcast(formatId: string): string {
  const list = previewUrls().get(formatId) || [];
  return list.find((u) => streamUrlAllowed(u)) || '';
}

export function rssEpisodeKey(feedUrl: string, seed: string): string {
  return sha256Hex(`${feedUrl}\0${seed}`).slice(0, 16);
}

/** 识别播客订阅源（小宇宙节目主页或通用 RSS），单集链接与 `#vdacc-ep=` 返回 false。 */
export function isPodcastFeedUrl(raw: string): boolean {
  const target = firstUrl(raw) || String(raw || '').trim();
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase();
  if (/(^|\.)xiaoyuzhoufm\.com$/i.test(host)) {
    if (XYZ_EPISODE_RE.test(u.pathname)) return false;
    return XYZ_PODCAST_RE.test(u.pathname);
  }
  if (u.hash && EP_HASH_RE.test(u.hash)) return false;
  return isPodcastRssLikeUrl(target);
}

export function parsePodcastInput(input: string): ParsedPodcastInput {
  const target = firstUrl(input) || String(input || '').trim();
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    throw new VdlError('bad_input', '播客链接无效');
  }
  if (!['http:', 'https:'].includes(u.protocol)) {
    throw new VdlError('bad_input', '播客链接必须是 HTTP/HTTPS 地址');
  }
  if (/(^|\.)xiaoyuzhoufm\.com$/i.test(u.hostname)) {
    const ep = XYZ_EPISODE_RE.exec(u.pathname);
    if (ep) return { kind: 'xyz-episode', id: ep[1], url: `${XYZ_HOST}/episode/${ep[1]}` };
    const pod = XYZ_PODCAST_RE.exec(u.pathname);
    if (pod) return { kind: 'xyz-podcast', id: pod[1], url: `${XYZ_HOST}/podcast/${pod[1]}` };
    throw new VdlError('bad_input', '未能从小宇宙链接中识别单集或节目 ID');
  }
  const epHash = EP_HASH_RE.exec(u.hash || '');
  const clean = new URL(u.href);
  clean.hash = '';
  if (epHash) {
    return {
      kind: 'rss-episode',
      feedUrl: clean.href,
      episodeKey: epHash[1].toLowerCase(),
      url: `${clean.href}#vdacc-ep=${epHash[1].toLowerCase()}`,
    };
  }
  return { kind: 'rss-feed', feedUrl: clean.href, url: clean.href };
}

function audioExtOf(url: string, mimeType = ''): string {
  const m = mimeType.toLowerCase();
  if (m.includes('mp4') || m.includes('m4a') || m.includes('aac')) return 'm4a';
  if (m.includes('mpeg') || m.includes('mp3')) return 'mp3';
  if (m.includes('ogg')) return 'ogg';
  if (m.includes('opus')) return 'opus';
  if (m.includes('flac')) return 'flac';
  if (m.includes('wav')) return 'wav';
  const extMatch = /\.([a-z0-9]{2,5})(?:[?#]|$)/i.exec(url || '');
  const ext = extMatch?.[1]?.toLowerCase() || '';
  if (['m4a', 'mp3', 'aac', 'ogg', 'opus', 'flac', 'wav'].includes(ext)) return ext;
  return 'mp3';
}

function parseDurationMs(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.round(raw * 1000);
  }
  const text = String(raw).trim();
  if (!text) return null;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const sec = Number(text);
    return Number.isFinite(sec) && sec > 0 ? Math.round(sec * 1000) : null;
  }
  const parts = text.split(':').map((p) => Number(p));
  if (parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  const totalSec = parts.length === 3
    ? parts[0] * 3600 + parts[1] * 60 + parts[2]
    : parts[0] * 60 + parts[1];
  return totalSec > 0 ? Math.round(totalSec * 1000) : null;
}

function normalizeIsoDate(raw: unknown): string | null {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : s;
}

function pickImageUrl(img: any): string {
  const candidates = [
    img?.largePicUrl,
    img?.middlePicUrl,
    img?.picUrl,
    img?.smallPicUrl,
    img?.thumbnailUrl,
    typeof img === 'string' ? img : '',
  ].filter((u): u is string => typeof u === 'string' && !!u.trim());
  return withHttpsFirst(candidates)[0] || '';
}

function metaContent(html: string, attr: 'property' | 'name', key: string): string {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re1 = new RegExp(`<meta\\b[^>]*${attr}=["']${escaped}["'][^>]*content=["']([^"']*)["'][^>]*>`, 'i');
  const re2 = new RegExp(`<meta\\b[^>]*content=["']([^"']*)["'][^>]*${attr}=["']${escaped}["'][^>]*>`, 'i');
  const m = re1.exec(html) || re2.exec(html);
  return m ? decodeHtmlEntities(m[1]).trim() : '';
}

/** 安全提取小宇宙 Next.js SSR 注入的 `__NEXT_DATA__` JSON。 */
export function parseXiaoyuzhouNextData(html: string): any {
  const m = /<script\b[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i.exec(html || '');
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

function mapXiaoyuzhouEpisode(ep: any, pageUrl: string, fallbackPodcast?: any): PodcastEpisodeInfo {
  const pod = ep?.podcast || fallbackPodcast || {};
  const eid = String(ep?.eid || XYZ_EPISODE_RE.exec(pageUrl)?.[1] || '').trim();
  const pid = String(ep?.pid || pod?.pid || '').trim();
  const title = String(ep?.title || `xiaoyuzhou_${eid || 'episode'}`).trim();
  const showTitle = String(pod?.title || '').trim();
  const author = String(pod?.author || showTitle || '').trim();
  const desc = htmlToReadableText(String(ep?.description || ''));
  const shownotes = htmlToReadableText(String(ep?.shownotes || ep?.description || ''));
  const rawUrls = [
    ep?.media?.source?.url,
    ep?.enclosure?.url,
  ].filter((u): u is string => typeof u === 'string' && !!u.trim());
  const audioUrls = withHttpsFirst(rawUrls);
  const audioUrl = audioUrls[0] || '';
  const mimeType = String(ep?.media?.mimeType || '').trim();
  const bytes = Number(ep?.media?.size || 0) > 0 ? Number(ep.media.size) : null;
  const paid = (!!ep?.payType && String(ep.payType).toUpperCase() !== 'FREE') || ep?.isPrivateMedia === true;
  const state: PodcastEpisodeInfo['state'] = audioUrl ? 'ok' : (paid ? 'private' : 'gone');
  const unavailableReason = audioUrl
    ? undefined
    : paid
      ? '该小宇宙单集为付费或私密内容，未提供公开音频直链'
      : '未找到该单集的公开音频地址';

  return {
    id: eid || rssEpisodeKey(pageUrl, title),
    provider: 'xiaoyuzhou',
    title,
    showTitle,
    showId: pid,
    author,
    desc,
    shownotes,
    durationMs: parseDurationMs(ep?.duration),
    publishedAt: normalizeIsoDate(ep?.pubDate),
    cover: pickImageUrl(ep?.image) || pickImageUrl(pod?.image),
    sourceUrl: eid ? `${XYZ_HOST}/episode/${eid}` : pageUrl,
    audioUrl,
    audioUrls,
    ext: audioExtOf(audioUrl, mimeType),
    mimeType,
    bytes,
    paid,
    state,
    ...(unavailableReason ? { unavailableReason } : {}),
  };
}

export function parseXiaoyuzhouEpisodeHtml(html: string, pageUrl: string): PodcastEpisodeInfo {
  const nextData = parseXiaoyuzhouNextData(html);
  const ep = nextData?.props?.pageProps?.episode;
  if (ep && typeof ep === 'object') {
    return mapXiaoyuzhouEpisode(ep, pageUrl);
  }
  const ogAudio = metaContent(html, 'property', 'og:audio');
  const ogTitle = metaContent(html, 'property', 'og:title');
  if (!ogAudio && !ogTitle) {
    throw new VdlError('not_found', '未能从小宇宙页面解析出单集详情（可能已删除或触发拦截）');
  }
  const audioUrls = withHttpsFirst(ogAudio ? [ogAudio] : []);
  const audioUrl = audioUrls[0] || '';
  const eid = XYZ_EPISODE_RE.exec(pageUrl)?.[1] || rssEpisodeKey(pageUrl, ogTitle || ogAudio);
  return {
    id: eid,
    provider: 'xiaoyuzhou',
    title: ogTitle || `xiaoyuzhou_${eid}`,
    showTitle: '',
    showId: '',
    author: '',
    desc: metaContent(html, 'property', 'og:description'),
    shownotes: metaContent(html, 'property', 'og:description'),
    durationMs: null,
    publishedAt: null,
    cover: withHttpsFirst([metaContent(html, 'property', 'og:image')])[0] || '',
    sourceUrl: pageUrl,
    audioUrl,
    audioUrls,
    ext: audioExtOf(audioUrl),
    mimeType: '',
    bytes: null,
    paid: false,
    state: audioUrl ? 'ok' : 'gone',
    ...(audioUrl ? {} : { unavailableReason: '小宇宙页面未提供公开音频地址' }),
  };
}

export function parseXiaoyuzhouPodcastHtml(html: string, pageUrl: string): PodcastFeedInfo {
  const nextData = parseXiaoyuzhouNextData(html);
  const pod = nextData?.props?.pageProps?.podcast;
  if (!pod || typeof pod !== 'object') {
    throw new VdlError('not_found', '未能从小宇宙节目主页解析出节目信息（可能已删除或触发拦截）');
  }
  const pid = String(pod.pid || XYZ_PODCAST_RE.exec(pageUrl)?.[1] || '').trim();
  const rawEps = Array.isArray(pod.episodes) ? pod.episodes : [];
  if (!rawEps.length) {
    throw new VdlError('not_found', '该小宇宙节目页面未包含单集列表');
  }
  const declaredTotal = Math.max(Number(pod.episodeCount || 0), rawEps.length);
  const warnings: string[] = [];
  if (declaredTotal > rawEps.length) {
    warnings.push(`节目共 ${declaredTotal} 期，小宇宙网页 SSR 仅列出最近 ${rawEps.length} 期`);
  }
  const episodes = rawEps.map((ep: any) => mapXiaoyuzhouEpisode(ep, `${XYZ_HOST}/episode/${ep?.eid || ''}`, pod));
  return {
    id: pid || rssEpisodeKey(pageUrl, String(pod.title || '')),
    provider: 'xiaoyuzhou',
    title: String(pod.title || '小宇宙播客').trim(),
    author: String(pod.author || '').trim(),
    desc: htmlToReadableText(String(pod.description || '')),
    cover: pickImageUrl(pod.image),
    sourceUrl: pid ? `${XYZ_HOST}/podcast/${pid}` : pageUrl,
    declaredTotal,
    episodes,
    warnings,
  };
}

function unwrapCdata(raw: string): string {
  const s = String(raw || '').trim();
  const m = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(s);
  return m ? m[1] : decodeHtmlEntities(s);
}

function xmlTagValue(block: string, tags: string[]): string {
  for (const tag of tags) {
    const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, 'i');
    const m = re.exec(block);
    if (m) {
      const val = unwrapCdata(m[1]).trim();
      if (val) return val;
    }
  }
  return '';
}

function xmlAttr(tagText: string, attr: string): string {
  const re = new RegExp(`\\b${attr}\\s*=\\s*["']([^"']*)["']`, 'i');
  const m = re.exec(tagText || '');
  return m ? decodeHtmlEntities(m[1]).trim() : '';
}

/** 解析通用 RSS 2.0 / Atom 播客 XML，拒绝 HTTP 200 返回的 HTML 拦截页或空源。 */
export function parseRssFeedXml(xml: string, feedUrl: string): PodcastFeedInfo {
  const raw = String(xml || '').replace(/^\uFEFF/, '').trim();
  if (!raw) throw new VdlError('bad_payload', 'RSS 响应内容为空');

  const head = raw.slice(0, 1000);
  if (/^\s*(?:<!doctype\s+html|<html\b)/i.test(head) && !/<(?:rss|feed|rdf:RDF)\b/i.test(raw)) {
    const title = xmlTagValue(raw, ['title']);
    if (/403|forbidden|access denied|无法访问/i.test(title)) {
      throw new VdlError('blocked', `播客 RSS 返回拦截页面（${title || 'HTTP 403'}）`, '请确认订阅地址是否允许直接访问或更换官方 RSS');
    }
    throw new VdlError('bad_payload', '链接返回的是网页而非有效的 RSS/Atom 播客源');
  }
  if (!/<(?:rss|rdf:RDF|feed|channel)\b/i.test(raw)) {
    throw new VdlError('bad_payload', '响应不是有效的 RSS/Atom XML 播客源');
  }

  const isAtom = /<feed\b/i.test(head) && !/<rss\b/i.test(head);
  const blockRe = isAtom ? /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi : /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  const headerPart = raw.split(isAtom ? /<entry\b/i : /<item\b/i)[0] || raw;
  const channelPart = /<channel\b[^>]*>([\s\S]*)/i.exec(headerPart)?.[1] || headerPart;

  const showTitle = xmlTagValue(channelPart, ['title']) || '播客订阅';
  const showAuthor = xmlTagValue(channelPart, ['itunes:author', 'author', 'dc:creator', 'name']);
  const showDesc = htmlToReadableText(xmlTagValue(channelPart, ['itunes:summary', 'description', 'subtitle', 'tagline']));
  const itunesImgTag = /<itunes:image\b[^>]*>/i.exec(channelPart)?.[0] || '';
  const rssImgUrl = xmlTagValue(/<image\b[^>]*>([\s\S]*?)<\/image>/i.exec(channelPart)?.[1] || '', ['url']);
  const showCover = withHttpsFirst([xmlAttr(itunesImgTag, 'href'), rssImgUrl])[0] || '';

  const cleanFeed = new URL(feedUrl);
  cleanFeed.hash = '';
  const canonicalFeed = cleanFeed.href;
  const feedId = sha256Hex(canonicalFeed).slice(0, 16);

  const episodes: PodcastEpisodeInfo[] = [];
  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(raw)) !== null) {
    const itemXml = match[1];
    const title = xmlTagValue(itemXml, ['title']) || `第 ${episodes.length + 1} 期`;
    const guid = xmlTagValue(itemXml, ['guid', 'id']);
    let audioUrl = '';
    let mimeType = '';
    let bytes: number | null = null;

    if (isAtom) {
      const linkTags = itemXml.match(/<link\b[^>]*>/gi) || [];
      const encTag = linkTags.find((t) => /\brel\s*=\s*["']enclosure["']/i.test(t));
      if (encTag) {
        audioUrl = xmlAttr(encTag, 'href');
        mimeType = xmlAttr(encTag, 'type');
        const len = Number(xmlAttr(encTag, 'length') || 0);
        bytes = Number.isFinite(len) && len > 0 ? len : null;
      }
    } else {
      const encTag = /<enclosure\b[^>]*>/i.exec(itemXml)?.[0] || '';
      if (encTag) {
        audioUrl = xmlAttr(encTag, 'url');
        mimeType = xmlAttr(encTag, 'type');
        const len = Number(xmlAttr(encTag, 'length') || 0);
        bytes = Number.isFinite(len) && len > 0 ? len : null;
      }
    }

    const audioUrls = withHttpsFirst(audioUrl ? [audioUrl] : []);
    const primaryAudio = audioUrls[0] || '';
    const epSeed = guid || primaryAudio || title || String(episodes.length + 1);
    const epId = rssEpisodeKey(canonicalFeed, epSeed);
    const itemImgTag = /<itunes:image\b[^>]*>/i.exec(itemXml)?.[0] || '';
    const itemCover = withHttpsFirst([xmlAttr(itemImgTag, 'href')])[0] || showCover;
    const rawShownotes = xmlTagValue(itemXml, ['content:encoded', 'description', 'itunes:summary', 'summary', 'content']);
    const shownotes = htmlToReadableText(rawShownotes);
    const rawDesc = xmlTagValue(itemXml, ['itunes:subtitle', 'summary', 'description']);
    const desc = htmlToReadableText(rawDesc) || shownotes.slice(0, 300);

    episodes.push({
      id: epId,
      provider: 'rss',
      title,
      showTitle,
      showId: feedId,
      author: xmlTagValue(itemXml, ['itunes:author', 'author', 'dc:creator']) || showAuthor,
      desc,
      shownotes,
      durationMs: parseDurationMs(xmlTagValue(itemXml, ['itunes:duration'])),
      publishedAt: normalizeIsoDate(xmlTagValue(itemXml, ['pubDate', 'published', 'updated'])),
      cover: itemCover,
      sourceUrl: `${canonicalFeed}#vdacc-ep=${epId}`,
      feedUrl: canonicalFeed,
      audioUrl: primaryAudio,
      audioUrls,
      ext: audioExtOf(primaryAudio, mimeType),
      mimeType,
      bytes,
      paid: false,
      state: primaryAudio ? 'ok' : 'gone',
      ...(primaryAudio ? {} : { unavailableReason: '该 RSS 单集未提供 enclosure 音频直链' }),
    });
  }

  if (!episodes.length) {
    throw new VdlError('not_found', '该 RSS 订阅源里没有单集条目');
  }

  return {
    id: feedId,
    provider: 'rss',
    title: showTitle,
    author: showAuthor,
    desc: showDesc,
    cover: showCover,
    sourceUrl: canonicalFeed,
    declaredTotal: episodes.length,
    episodes,
    warnings: [],
  };
}

export function formatPodcastNoteText(ep: PodcastEpisodeInfo): string {
  const lines: string[] = [];
  lines.push(`标题：${ep.title}`);
  if (ep.showTitle) lines.push(`节目：${ep.showTitle}`);
  if (ep.author) lines.push(`作者：${ep.author}`);
  lines.push(`链接：${ep.sourceUrl}`);
  if (ep.publishedAt) lines.push(`发布时间：${ep.publishedAt}`);
  if (ep.durationMs) lines.push(`时长：${Math.round(ep.durationMs / 1000)} 秒`);
  lines.push('');
  lines.push(ep.shownotes || ep.desc || '（无 Shownotes）');
  return lines.join('\n') + '\n';
}

export function buildPodcastMetadata(ep: PodcastEpisodeInfo) {
  return {
    schema: 1,
    platform: 'podcast',
    sourceId: ep.id,
    provider: ep.provider,
    url: ep.sourceUrl,
    ...(ep.feedUrl ? { feedUrl: ep.feedUrl } : {}),
    title: ep.title,
    author: ep.author,
    album: ep.showTitle || null,
    ...(ep.showId ? { authorId: ep.showId } : {}),
    desc: ep.shownotes || ep.desc || '',
    publishedAt: ep.publishedAt,
    durationMs: ep.durationMs,
    thumbnail: ep.cover || null,
    paid: ep.paid,
    ext: ep.ext,
    bytes: ep.bytes,
  };
}

export function podcastItemMeta(ep: PodcastEpisodeInfo): ArchiveItemMeta {
  return {
    title: ep.title || undefined,
    author: ep.author || ep.showTitle || undefined,
    desc: (ep.shownotes || ep.desc || '').slice(0, 2000) || undefined,
    sourceUrl: ep.sourceUrl,
    publishedAt: ep.publishedAt ?? null,
  };
}

async function fetchText(url: string, fetcher: typeof fetch, accept: string, referer?: string): Promise<{ text: string; finalUrl: string }> {
  let res: Response;
  try {
    res = await fetcher(url, {
      headers: {
        'User-Agent': UA,
        Accept: accept,
        ...(referer ? { Referer: referer } : {}),
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    throw new VdlError('network', `播客请求失败：${(err as Error).message}`, '检查网络后重试');
  }
  const text = await res.text();
  if (!res.ok) {
    throw new VdlError(`http_${res.status}`, `播客页面请求失败 HTTP ${res.status}`);
  }
  return { text, finalUrl: res.url || url };
}

export async function fetchPodcastFeedPure(input: string, fetcher: typeof fetch = fetch): Promise<PodcastFeedInfo> {
  const parsed = parsePodcastInput(input);
  if (parsed.kind === 'xyz-podcast') {
    const { text, finalUrl } = await fetchText(
      parsed.url,
      fetcher,
      'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      XYZ_REFERER,
    );
    return parseXiaoyuzhouPodcastHtml(text, finalUrl);
  }
  if (parsed.kind === 'rss-feed' || parsed.kind === 'rss-episode') {
    const { text, finalUrl } = await fetchText(
      parsed.feedUrl,
      fetcher,
      'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
    );
    return parseRssFeedXml(text, finalUrl || parsed.feedUrl);
  }
  throw new VdlError('bad_input', '请提供小宇宙节目主页或播客 RSS 订阅链接');
}

export function buildPodcastProbe(ep: PodcastEpisodeInfo, feed?: PodcastFeedInfo): ProbeResult {
  episodeCache().set(ep.id, ep);
  const fmtId = 'audio';
  if (ep.audioUrls.length) previewUrls().set(fmtId, ep.audioUrls);
  const formats: Format[] = [
    format({
      id: fmtId,
      label: ep.paid ? '播客音频（付费/私密）' : `播客音频（${ep.ext.toUpperCase()}）`,
      ext: ep.ext,
      acodec: ep.ext === 'm4a' ? 'aac' : ep.ext,
      bytes: ep.bytes,
      recommended: true,
      available: Boolean(ep.audioUrl),
      reason: ep.unavailableReason || null,
    }),
    format({
      id: 'note',
      label: '仅 Shownotes 与元数据',
      ext: 'txt',
      recommended: false,
    }),
  ];
  const parts: Part[] = feed
    ? feed.episodes.map((item, idx) => ({
      index: idx + 1,
      title: item.title,
      duration_ms: item.durationMs,
      url: item.sourceUrl,
      selected: item.id === ep.id,
    }))
    : [];

  return {
    schema: 2,
    ok: true,
    platform: 'podcast',
    engine: ep.provider === 'xiaoyuzhou' ? 'podcast-xiaoyuzhou' : 'podcast-rss',
    media: {
      id: ep.id,
      title: ep.title,
      author: ep.author || ep.showTitle,
      album: ep.showTitle || null,
      desc: ep.shownotes || ep.desc || undefined,
      duration_ms: ep.durationMs,
      publishedAt: ep.publishedAt,
      thumbnail: ep.cover,
      source_url: ep.sourceUrl,
      platform: 'podcast',
      parts,
    },
    formats,
    warnings: feed?.warnings ? [...feed.warnings] : (ep.unavailableReason ? [ep.unavailableReason] : []),
    error: null,
  };
}

export async function probePodcastWithFetcher(input: string, fetcher: typeof fetch = fetch): Promise<ProbeResult> {
  const parsed = parsePodcastInput(input);
  if (parsed.kind === 'xyz-episode') {
    const { text, finalUrl } = await fetchText(
      parsed.url,
      fetcher,
      'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      XYZ_REFERER,
    );
    const ep = parseXiaoyuzhouEpisodeHtml(text, finalUrl);
    return buildPodcastProbe(ep);
  }
  const feed = await fetchPodcastFeedPure(input, fetcher);
  if (parsed.kind === 'rss-episode') {
    const hit = feed.episodes.find((ep) => ep.id === parsed.episodeKey);
    if (!hit) {
      throw new VdlError('not_found', `在 RSS 订阅源中未找到对应单集（${parsed.episodeKey}）`);
    }
    return buildPodcastProbe(hit, feed);
  }
  return buildPodcastProbe(feed.episodes[0], feed);
}

export const probePodcastPure = scopedOperation((input: string) => probePodcastWithFetcher(input));
