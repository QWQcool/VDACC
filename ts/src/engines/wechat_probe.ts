/**
 * 微信公众号文章纯 HTTP 解析与探测模块（零 `node:fs` / `bun:sqlite` 依赖）。
 *
 * 2026-12-25 实测结论：
 * - `mp.weixin.qq.com/s/...` 纯 HTTP GET 返回 SSR HTML，含 `msg_title` / `nickname` / `user_name` / `ct` / `biz` / `mid` / `idx`
 *   及正文容器 `<div id="js_content">`；配图在 `data-src`（`mmbiz.qpic.cn` JPEG/GIF 直链 HTTP 200 有效）；
 * - 已迁移/删除/违规页面同样返回 HTTP 200（带 `weui-msg__title`，无 `js_content`），须如实识别报错；
 * - `<mpvoice>` 音频与 `mpvideo.qpic.cn` 内嵌视频结构已做契约解析，但待含内嵌音视频的真实样本线上复核。
 */
import { createHash } from 'node:crypto';
import { VdlError } from '../core/errors';
import { decodeHtmlEntities, htmlToReadableText, withHttpsFirst } from '../core/html_text';
import { UA } from '../core/http';
import { operationState, scopedOperation } from '../core/operation';
import { firstUrl } from '../core/platform';
import { format, type ArchiveItemMeta, type Format, type ProbeResult } from '../core/types';

export const WECHAT_REFERER = 'https://mp.weixin.qq.com/';
const WECHAT_HOST_RE = /(^|\.)weixin\.qq\.com$/i;

export interface WechatImageItem {
  index: number;
  imageKey: string;
  urls: string[];
  rawUrl: string;
}

export interface WechatAudioItem {
  index: number;
  fileId: string;
  title: string;
  durationMs: number | null;
  urls: string[];
}

export interface WechatVideoItem {
  index: number;
  vid: string;
  title: string;
  urls: string[];
  reason?: string;
}

export interface WechatArticleInfo {
  articleId: string;
  title: string;
  author: string;
  accountId: string;
  biz: string;
  mid: string;
  idx: string;
  desc: string;
  tags: string[];
  publishedAt: string | null;
  cover: string;
  sourceUrl: string;
  contentText: string;
  images: WechatImageItem[];
  audios: WechatAudioItem[];
  videos: WechatVideoItem[];
}

const articleCache = operationState(() => new Map<string, WechatArticleInfo>());

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function wechatArticles(): Map<string, WechatArticleInfo> {
  return articleCache();
}

export function extractWechatArticleId(urlStr: string): string {
  try {
    const u = new URL(urlStr);
    const shortMatch = /^\/s\/([A-Za-z0-9_-]{6,})/i.exec(u.pathname);
    if (shortMatch) return shortMatch[1];
    const biz = u.searchParams.get('__biz') || '';
    const mid = u.searchParams.get('mid') || '';
    const idx = u.searchParams.get('idx') || '';
    if (biz && mid) return sha256Hex(`${biz}:${mid}:${idx}`).slice(0, 16);
    return sha256Hex(u.href).slice(0, 16);
  } catch {
    return sha256Hex(String(urlStr || '')).slice(0, 16);
  }
}

function stableWechatImageKey(primaryUrl: string): string {
  try {
    const u = new URL(primaryUrl);
    return sha256Hex(`wechat:img:${u.hostname.toLowerCase()}${u.pathname}`);
  } catch {
    return sha256Hex(`wechat:url:${primaryUrl}`);
  }
}

function metaContent(html: string, attr: 'property' | 'name', key: string): string {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re1 = new RegExp(`<meta\\b[^>]*${attr}=["']${escaped}["'][^>]*content=["']([^"']*)["'][^>]*>`, 'i');
  const re2 = new RegExp(`<meta\\b[^>]*content=["']([^"']*)["'][^>]*${attr}=["']${escaped}["'][^>]*>`, 'i');
  const m = re1.exec(html) || re2.exec(html);
  return m ? decodeHtmlEntities(m[1]).trim() : '';
}

function htmlAttr(tag: string, name: string): string {
  const re = new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, 'i');
  const m = re.exec(tag || '');
  return m ? decodeHtmlEntities(m[1]).trim() : '';
}

function jsStringVar(html: string, varName: string): string {
  const escaped = varName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [
    new RegExp(`\\bvar\\s+${escaped}\\s*=\\s*htmlDecode\\(\\s*"((?:\\\\.|[^"\\\\])*)"\\s*\\)`),
    new RegExp(`\\bvar\\s+${escaped}\\s*=\\s*htmlDecode\\(\\s*'((?:\\\\.|[^'\\\\])*)'\\s*\\)`),
    new RegExp(`\\bvar\\s+${escaped}\\s*=\\s*"((?:\\\\.|[^"\\\\])*)"(?:\\.html\\([^)]*\\))?`),
    new RegExp(`\\bvar\\s+${escaped}\\s*=\\s*'((?:\\\\.|[^'\\\\])*)'(?:\\.html\\([^)]*\\))?`),
  ];
  for (const re of patterns) {
    const m = re.exec(html);
    if (m && m[1] !== undefined) return decodeHtmlEntities(m[1]).trim();
  }
  return '';
}

/** 括号配平式提取 `<div ... id="js_content" ...>...</div>`，避免嵌套 `<div>` 被非贪婪正则提前截断。 */
export function extractJsContentHtml(html: string): string {
  const openMatch = /<div\b[^>]*\bid=["']js_content["'][^>]*>/i.exec(html || '');
  if (!openMatch) return '';
  let idx = openMatch.index + openMatch[0].length;
  const start = idx;
  let depth = 1;
  const tagRe = /<\/?div\b[^>]*>/gi;
  tagRe.lastIndex = idx;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(html)) !== null) {
    const tag = m[0];
    if (/^<\/div/i.test(tag)) {
      depth -= 1;
      if (depth === 0) {
        return html.slice(start, m.index);
      }
    } else if (!/\/\s*>$/.test(tag)) {
      depth += 1;
    }
  }
  return html.slice(start);
}

export function extractWechatImages(contentHtml: string): WechatImageItem[] {
  const items: WechatImageItem[] = [];
  const seenKeys = new Set<string>();
  const re = /<img\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(contentHtml || '')) !== null) {
    const tag = m[0];
    const rawUrl = htmlAttr(tag, 'data-src') || htmlAttr(tag, 'src');
    if (!rawUrl || /^data:/i.test(rawUrl)) continue;
    if (/res\.wx\.qq\.com/i.test(rawUrl)) continue;
    const urls = withHttpsFirst([rawUrl]);
    if (!urls.length) continue;
    const imageKey = stableWechatImageKey(urls[0]);
    if (seenKeys.has(imageKey)) continue;
    seenKeys.add(imageKey);
    items.push({
      index: items.length + 1,
      imageKey,
      urls,
      rawUrl,
    });
  }
  return items;
}

export function extractWechatAudios(html: string, contentHtml: string): WechatAudioItem[] {
  const scope = contentHtml || html || '';
  const items: WechatAudioItem[] = [];
  const seen = new Set<string>();
  const tagRe = /<(?:mpvoice|mp-common-mpaudio)\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(scope)) !== null) {
    const tag = m[0];
    const fileId = htmlAttr(tag, 'voice_encode_fileid') || htmlAttr(tag, 'voice-encode-fileid');
    if (!fileId || seen.has(fileId)) continue;
    seen.add(fileId);
    const title = htmlAttr(tag, 'name') || `音频 ${items.length + 1}`;
    const rawLen = Number(htmlAttr(tag, 'play_length') || 0);
    const durationMs = Number.isFinite(rawLen) && rawLen > 0 ? Math.round(rawLen) : null;
    items.push({
      index: items.length + 1,
      fileId,
      title,
      durationMs,
      urls: [`https://res.wx.qq.com/voice/getvoice?mediaid=${encodeURIComponent(fileId)}`],
    });
  }
  return items;
}

export function extractWechatVideos(html: string, contentHtml: string): WechatVideoItem[] {
  const items: WechatVideoItem[] = [];
  const seenUrls = new Set<string>();
  const seenVids = new Set<string>();

  // 1. 页面内联视频直链（mp_video_trans_info / video_page_info 中的 mpvideo.qpic.cn）
  const rawVideoMatches = (html || '').match(/https?:(?:\\\/\\\/|\/\/)mpvideo\.qpic\.cn(?:\\\/|\/)[^"'\s<>)]+/gi) || [];
  for (const raw of rawVideoMatches) {
    const cleaned = decodeHtmlEntities(raw).replace(/\\u0026/gi, '&').replace(/\\+$/g, '');
    const urls = withHttpsFirst([cleaned]);
    if (!urls.length) continue;
    const key = urls[0].split('?')[0];
    if (seenUrls.has(key)) continue;
    seenUrls.add(key);
    items.push({
      index: items.length + 1,
      vid: sha256Hex(key).slice(0, 12),
      title: `内嵌视频 ${items.length + 1}`,
      urls,
    });
  }

  // 2. 正文里仅带 vid/data-mpvid 而 SSR 未给出直链的占位标签，如实登记缺失原因
  const tagRe = /<(?:mpvideo|iframe)\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(contentHtml || '')) !== null) {
    const tag = m[0];
    const vid = htmlAttr(tag, 'data-mpvid') || htmlAttr(tag, 'vid')
      || /[?&]vid=([A-Za-z0-9_-]+)/i.exec(htmlAttr(tag, 'data-src') || htmlAttr(tag, 'src'))?.[1] || '';
    if (!vid || seenVids.has(vid)) continue;
    seenVids.add(vid);
    if (items.length === 0) {
      items.push({
        index: items.length + 1,
        vid,
        title: htmlAttr(tag, 'data-title') || `内嵌视频 ${vid}`,
        urls: [],
        reason: '平台未在文章 SSR 中提供内嵌视频直链',
      });
    }
  }
  return items;
}

function parsePublishTime(html: string): string | null {
  const ctMatch = /\bvar\s+ct\s*=\s*["']?(\d{9,13})["']?/.exec(html || '')
    || /\bvar\s+publish_time\s*=\s*["']?(\d{9,13})["']?/.exec(html || '');
  if (ctMatch) {
    const n = Number(ctMatch[1]);
    if (Number.isFinite(n) && n > 0) {
      return new Date(n < 1e12 ? n * 1000 : n).toISOString();
    }
  }
  const createTime = jsStringVar(html, 'createTime') || jsStringVar(html, 'publish_time');
  if (createTime) {
    const ms = Date.parse(createTime);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : createTime;
  }
  return null;
}

function parseTags(html: string): string[] {
  const tags: string[] = [];
  const re = /class=["'][^"']*article-tag__item[^"']*["'][^>]*>([\s\S]*?)<\/[^>]+>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html || '')) !== null) {
    const t = htmlToReadableText(m[1]).replace(/^#/, '').trim();
    if (t && !tags.includes(t)) tags.push(t);
  }
  return tags;
}

export function parseWechatArticleHtml(html: string, finalUrl: string): WechatArticleInfo {
  if (/wappoc_appmsgcaptcha|secitptpage|环境异常|验证后继续访问/i.test(html || '') || /captcha/i.test(finalUrl)) {
    throw new VdlError('blocked', '微信公众号触发安全验证，暂无法直接采集', '稍后重试，或在浏览器打开完成验证后再试');
  }

  const contentHtml = extractJsContentHtml(html);
  if (!contentHtml) {
    const msgMatch = /class=["'][^"']*weui-msg__title[^"']*["'][^>]*>([\s\S]*?)<\/[^>]+>/i.exec(html || '');
    const reason = msgMatch ? htmlToReadableText(msgMatch[1]) : '';
    if (reason || /该内容已被发布者删除|此内容因违规无法查看|该公众号已被屏蔽|该公众号已迁移/i.test(html || '')) {
      throw new VdlError('not_found', `微信公众号文章不可访问：${reason || '内容已删除、违规或账号已迁移'}`);
    }
    throw new VdlError('not_found', '未能从页面解析到微信公众号正文（#js_content 缺失）');
  }

  const title = jsStringVar(html, 'msg_title')
    || metaContent(html, 'property', 'og:title')
    || htmlToReadableText(/id=["']activity-name["'][^>]*>([\s\S]*?)<\/h\d>/i.exec(html)?.[1] || '')
    || `wechat_${extractWechatArticleId(finalUrl)}`;
  const author = jsStringVar(html, 'nickname')
    || htmlToReadableText(/id=["']js_name["'][^>]*>([\s\S]*?)<\/a>/i.exec(html)?.[1] || '')
    || metaContent(html, 'property', 'og:article:author')
    || '';
  const accountId = jsStringVar(html, 'user_name') || '';
  const biz = jsStringVar(html, 'biz') || '';
  const mid = jsStringVar(html, 'mid') || '';
  const idx = jsStringVar(html, 'idx') || '';
  const desc = jsStringVar(html, 'msg_desc') || metaContent(html, 'property', 'og:description') || '';
  const cover = withHttpsFirst([
    jsStringVar(html, 'msg_cdn_url'),
    metaContent(html, 'property', 'og:image'),
  ])[0] || '';
  const contentText = htmlToReadableText(contentHtml);
  const images = extractWechatImages(contentHtml);
  const audios = extractWechatAudios(html, contentHtml);
  const videos = extractWechatVideos(html, contentHtml);

  return {
    articleId: extractWechatArticleId(finalUrl),
    title,
    author,
    accountId,
    biz,
    mid,
    idx,
    desc,
    tags: parseTags(html),
    publishedAt: parsePublishTime(html),
    cover,
    sourceUrl: jsStringVar(html, 'msg_link') || finalUrl,
    contentText,
    images,
    audios,
    videos,
  };
}

function wechatPageUrl(raw: string, base?: URL): URL {
  let u: URL;
  try {
    u = new URL(raw, base);
  } catch {
    throw new VdlError('bad_input', '微信公众号文章链接无效');
  }
  if (!base && u.protocol === 'http:') u.protocol = 'https:';
  if (u.protocol !== 'https:' || u.username || u.password || u.port || !WECHAT_HOST_RE.test(u.hostname)) {
    throw new VdlError('bad_input', '链接必须指向微信公众号 HTTPS 页面');
  }
  return u;
}

export async function fetchWechatArticleInfo(input: string, fetcher: typeof fetch = fetch): Promise<WechatArticleInfo> {
  const target = firstUrl(input) || String(input || '').trim();
  if (!/^https?:\/\//i.test(target)) {
    throw new VdlError('bad_input', '请提供微信公众号文章链接（mp.weixin.qq.com/s/...）');
  }
  let page = wechatPageUrl(target);
  let res: Response;
  for (let hops = 0; ; hops++) {
    res = await fetcher(page.href, {
      headers: {
        'User-Agent': UA,
        'Accept-Language': 'zh-CN,zh;q=0.9',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
    });
    if (![301, 302, 303, 307, 308].includes(res.status)) break;
    const location = res.headers.get('location');
    await res.body?.cancel().catch(() => {});
    if (!location || hops >= 5) throw new VdlError('bad_input', '微信公众号页面跳转无效或次数过多');
    page = wechatPageUrl(location, page);
  }
  const finalUrl = res.url ? wechatPageUrl(res.url, page).href : page.href;
  const html = await res.text();
  if (!res.ok) {
    throw new VdlError(`http_${res.status}`, `微信公众号页面请求失败 HTTP ${res.status}`);
  }
  return parseWechatArticleHtml(html, finalUrl);
}

export function formatWechatNoteText(info: WechatArticleInfo): string {
  const lines: string[] = [];
  lines.push(`标题：${info.title}`);
  if (info.author) lines.push(`公众号：${info.author}${info.accountId ? ` (${info.accountId})` : ''}`);
  lines.push(`链接：${info.sourceUrl}`);
  if (info.publishedAt) lines.push(`发布时间：${info.publishedAt}`);
  if (info.tags.length) lines.push(`标签：${info.tags.map((t) => `#${t}`).join(' ')}`);
  if (info.desc) lines.push(`摘要：${info.desc}`);
  lines.push('');
  lines.push(info.contentText || '（无正文）');
  return lines.join('\n') + '\n';
}

export function buildWechatMetadata(info: WechatArticleInfo) {
  return {
    schema: 1,
    platform: 'wechat',
    sourceId: info.articleId,
    url: info.sourceUrl,
    title: info.title,
    author: info.author,
    authorId: info.accountId || null,
    ...(info.biz ? { biz: info.biz } : {}),
    ...(info.mid ? { mid: info.mid } : {}),
    ...(info.idx ? { idx: info.idx } : {}),
    desc: info.desc,
    tags: info.tags,
    publishedAt: info.publishedAt,
    thumbnail: info.cover || null,
    imageCount: info.images.length,
    embeddedAudioCount: info.audios.length,
    embeddedVideoCount: info.videos.length,
    embeddedAudios: info.audios.map((a) => ({ index: a.index, fileId: a.fileId, title: a.title, durationMs: a.durationMs })),
    embeddedVideos: info.videos.map((v) => ({ index: v.index, vid: v.vid, title: v.title, hasDirectUrl: v.urls.length > 0, reason: v.reason || null })),
  };
}

export function wechatItemMeta(info: WechatArticleInfo): ArchiveItemMeta {
  return {
    title: info.title || undefined,
    author: info.author || undefined,
    desc: (info.desc || info.contentText || '').slice(0, 2000) || undefined,
    tags: info.tags.length ? [...info.tags] : undefined,
    sourceUrl: info.sourceUrl,
    publishedAt: info.publishedAt ?? null,
  };
}

export function buildWechatProbeFromInfo(info: WechatArticleInfo): ProbeResult {
  articleCache().set(info.articleId, info);
  const partsLabel: string[] = ['正文'];
  if (info.images.length) partsLabel.push(`${info.images.length} 图`);
  if (info.audios.length) partsLabel.push(`${info.audios.length} 音`);
  if (info.videos.length) partsLabel.push(`${info.videos.length} 视频`);

  const formats: Format[] = [
    format({
      id: 'article',
      label: `完整归档（${partsLabel.join(' + ')}）`,
      ext: 'txt',
      recommended: true,
    }),
    format({
      id: 'note',
      label: '仅文章正文与元数据',
      ext: 'txt',
      recommended: false,
    }),
  ];

  const warnings: string[] = [];
  const missingVideos = info.videos.filter((v) => v.urls.length === 0).length;
  if (missingVideos > 0) {
    warnings.push(`含 ${missingVideos} 个内嵌视频在文章 SSR 中未提供直链，归档时将标注缺失`);
  }

  const imageKeys = info.images.length
    ? Object.fromEntries(info.images.map((item) => [`image:${item.index}`, item.imageKey]))
    : undefined;

  return {
    schema: 2,
    ok: true,
    platform: 'wechat',
    engine: 'wechat-http',
    media: {
      id: info.articleId,
      title: info.title,
      author: info.author,
      desc: (info.desc || info.contentText || '').slice(0, 300) || undefined,
      publishedAt: info.publishedAt,
      tags: info.tags.length ? info.tags : undefined,
      thumbnail: info.cover || info.images[0]?.urls[0] || '',
      source_url: info.sourceUrl,
      platform: 'wechat',
      parts: [],
      ...(info.images.length ? {
        images: info.images.map((item) => item.urls[0]),
        imageKeys,
      } : {}),
    },
    formats,
    warnings,
    error: null,
  };
}

export async function probeWechatWithFetcher(input: string, fetcher: typeof fetch = fetch): Promise<ProbeResult> {
  const info = await fetchWechatArticleInfo(input, fetcher);
  return buildWechatProbeFromInfo(info);
}

export const probeWechatPure = scopedOperation((input: string) => probeWechatWithFetcher(input));
