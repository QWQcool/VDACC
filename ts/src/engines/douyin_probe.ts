/**
 * 抖音纯 HTTP 探测与档位解析。
 *
 * 与下载落盘（`douyin.ts`）拆开，供 Android 端 WebView bundle 复用：
 * Android 打包目标为 `browser`，不能经由 `douyin.ts` 间接引入 `bun:sqlite` 或本地磁盘归档逻辑。
 */
import { createHash, randomBytes } from 'node:crypto';

import { VdlError } from '../core/errors';
import { CookieJar, request } from '../core/http';
import { operationState, scopedOperation } from '../core/operation';
import { firstUrl } from '../core/platform';
import { format, type Format, type ProbeResult } from '../core/types';

const HOST = 'https://www.douyin.com';
const DETAIL = HOST + '/aweme/v1/web/aweme/detail/';
const TTWID = HOST + '/ttwid/register';
const SALT = 'A96D855A08C0A9707F8BEF0D9A527E4E';
const AID = 6383;
const UIFID_COOKIES = ['uifid', 'uifid_temp', 'uifidtemp', 'UIFID', 'UIFID_TEMP', 'UIFIDTEMP'];

const VID_RE = /\/(?:video|note)\/(\d{15,20})/;
const MODAL_RE = /[?&]modal_id=(\d{15,20})/;
const BARE_RE = /^\s*(\d{15,20})\s*$/;
const RES_RE = /(\d{3,4})/;

/** 每次请求独立的档位 CDN 地址缓存，供下载阶段与预览接口复用。 */
export const douyinUrls = operationState(() => new Map<string, string[]>());

export interface DouyinImageItem {
  index: number;
  imageKey: string;
  urls: string[];
  width: number;
  height: number;
}

/** 每次请求独立的图文原图清单缓存，供桌面与端上下载阶段复用。 */
export const douyinImages = operationState(() => new Map<string, DouyinImageItem[]>());

/** 供下载前预览：取该档位的第一条 CDN 地址。 */
export function previewDouyin(formatId: string): string {
  return (douyinUrls().get(formatId) || [])[0] || '';
}

interface Candidate {
  rate: number; label: string; url: string;
  width: number; height: number; bytes: number;
  fps: number; codec: string; watermark: boolean;
}

/**
 * 图文作品 = 有 `images` 且没有可播的视频流。
 *
 * 有些图文作品也带 `video`（背景音乐/封面），这时仍按视频处理——
 * 判据必须是「有图**且**没有 play_addr」，只看 `images` 会误杀。
 */
function urlPathExt(raw: string): string {
  try {
    const pathname = new URL(raw).pathname.toLowerCase();
    const m = /\.([a-z0-9]{2,5})$/.exec(pathname);
    return m ? m[1] : '';
  } catch {
    return '';
  }
}

function stripUrlQuery(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.origin}${u.pathname}`;
  } catch {
    return raw;
  }
}

function imageUrlPriority(raw: string): number {
  const ext = urlPathExt(raw);
  if (['jpg', 'jpeg', 'png', 'webp'].includes(ext)) return 0;
  if (['heic', 'heif', 'avif'].includes(ext)) return 2;
  return 1;
}

/** 提取抖音图文作品的每张图候选地址，优先保留标准 jpg/png/webp，再用 uri 计算稳定来源键。 */
export function extractDouyinImages(aweme: any): DouyinImageItem[] {
  const rawList: any[] = Array.isArray(aweme?.images) ? aweme.images : [];
  const items: DouyinImageItem[] = [];
  for (const img of rawList) {
    const pool = [
      ...(Array.isArray(img?.url_list) ? img.url_list : []),
      ...(Array.isArray(img?.download_url_list) ? img.download_url_list : []),
    ];
    const seen = new Set<string>();
    const urls = pool
      .filter((u): u is string => typeof u === 'string' && /^https?:\/\//i.test(u))
      .filter((u) => (seen.has(u) ? false : (seen.add(u), true)))
      .sort((a, b) => imageUrlPriority(a) - imageUrlPriority(b));
    if (!urls.length) continue;
    const stable = typeof img?.uri === 'string' && img.uri.trim()
      ? img.uri.trim()
      : stripUrlQuery(urls[0]);
    const imageKey = createHash('sha256').update(stable).digest('hex');
    items.push({
      index: items.length + 1,
      imageKey,
      urls,
      width: Number(img?.width || 0),
      height: Number(img?.height || 0),
    });
  }
  return items;
}

export interface DouyinMusicTrack {
  urls: string[];
  ext: 'mp3' | 'm4a';
  title: string;
  durationMs: number | null;
}

/** 提取抖音图文的背景配乐直链（可选，拿不到不影响图集下载）。 */
export function extractDouyinMusic(aweme: any): DouyinMusicTrack | null {
  const playUrl = aweme?.music?.play_url;
  const pool = [
    ...(Array.isArray(playUrl?.url_list) ? playUrl.url_list : []),
    ...(typeof playUrl?.uri === 'string' ? [playUrl.uri] : []),
  ];
  const seen = new Set<string>();
  const urls = pool
    .filter((u): u is string => typeof u === 'string' && /^https?:\/\//i.test(u))
    .filter((u) => (seen.has(u) ? false : (seen.add(u), true)));
  if (!urls.length) return null;
  const ext: 'mp3' | 'm4a' = urlPathExt(urls[0]) === 'm4a' ? 'm4a' : 'mp3';
  const rawDur = Number(aweme?.music?.duration || 0);
  const durationMs = rawDur > 0 ? Math.round(rawDur <= 3600 ? rawDur * 1000 : rawDur) : null;
  return {
    urls,
    ext,
    title: String(aweme?.music?.title || '').trim(),
    durationMs,
  };
}

/** 将抖音图文 aweme_detail 构造成标准 ProbeResult，并写入当前操作域的图片与配乐缓存。 */
export function buildDouyinImageProbe(vid: string, aweme: any): ProbeResult {
  const items = extractDouyinImages(aweme);
  if (!items.length) throw new VdlError('no_stream', '抖音图文作品没有可下载的图片地址');
  const music = extractDouyinMusic(aweme);
  const id = String(vid);
  douyinImages().set(id, items);

  const firstExt = urlPathExt(items[0].urls[0]);
  const imageExt = ['webp', 'png', 'gif'].includes(firstExt) ? firstExt : 'jpg';
  const formats: Format[] = [
    format({
      id: 'images',
      label: `图集（${items.length} 张）`,
      width: items[0].width,
      height: items[0].height,
      ext: imageExt,
      recommended: true,
    }),
  ];
  if (music) {
    douyinUrls().set('audio', music.urls);
    formats.push(format({
      id: 'audio',
      label: music.title ? `配乐 · ${music.title}` : '配乐音频',
      ext: music.ext,
      acodec: music.ext === 'm4a' ? 'aac' : 'mp3',
      recommended: false,
    }));
  }

  const desc = String(aweme?.desc || '').trim();
  const tags = (Array.isArray(aweme?.text_extra) ? aweme.text_extra : [])
    .map((x: any) => String(x?.hashtag_name || '').trim())
    .filter(Boolean);
  const createSec = Number(aweme?.create_time || 0);
  const imageKeys = Object.fromEntries(items.map((item) => ['image:' + item.index, item.imageKey]));
  return {
    schema: 2, ok: true, platform: 'douyin', engine: 'douyin-http',
    media: {
      id,
      title: desc || `douyin_${id}`,
      author: aweme?.author?.nickname || '',
      ...(desc ? { desc } : {}),
      ...(tags.length ? { tags: [...new Set(tags)] } : {}),
      ...(createSec > 0 ? { publishedAt: createSec * 1000 } : {}),
      duration_ms: music?.durationMs ?? null,
      thumbnail: items[0].urls[0] || (aweme?.video?.cover?.url_list || [''])[0],
      source_url: `${HOST}/note/${id}`,
      platform: 'douyin',
      parts: [],
      images: items.map((item) => item.urls[0]),
      imageKeys,
    },
    formats,
    warnings: [],
    error: null,
  };
}

export function isImageOnly(aweme: any): boolean {
  const images: any[] = Array.isArray(aweme?.images) ? aweme.images : [];
  const hasVideo = (aweme?.video?.play_addr?.url_list || []).length > 0;
  return images.length > 0 && !hasVideo;
}

function extractVid(text: string): string {
  for (const re of [VID_RE, MODAL_RE]) {
    const m = re.exec(text || '');
    if (m) return m[1];
  }
  const m = BARE_RE.exec(text || '');
  return m ? m[1] : '';
}

async function ensureCookies(jar: CookieJar) {
  if (!jar.get('ttwid')) {
    await request(TTWID, {
      method: 'POST', jar,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/plain, */*' },
      body: JSON.stringify({ aid: AID, service: 'www.douyin.com' }),
    });
    if (!jar.get('ttwid')) throw new VdlError('no_ttwid', 'ttwid 注册失败（没有拿到 Set-Cookie）');
  }
  if (!jar.get('passport_csrf_token')) jar.set('passport_csrf_token', randomBytes(16).toString('hex'));
}

async function getUifid(jar: CookieJar): Promise<string> {
  for (const name of UIFID_COOKIES) {
    const value = jar.get(name);
    if (value) return value;
  }
  // 取 x-tt-trace-host 时**不要带 cookie**。
  // 实测 2026-11-08：带 ttwid 请求首页拿到的值与不带 cookie 拿到的值不同
  //（前 32 字符相同、后面分叉）。用不带 cookie 的那个值构造签名，在未被限流的窗口内
  // 能稳定拿到详情（73563 字节）。带 cookie 的版本未能单独对照验证，因为验证期间
  // 触发了按 IP 的限流——而限流的表现同样是 HTTP 200 + 空 body，与签名错误无法区分。
  // 所以这里采取更保守的取法；若将来又出现空 body，先用 VDL_DOUYIN_DEBUG=1 看参数，
  // 再确认是不是限流（等 10–30 分钟同一请求能否恢复）。
  const res = await request(HOST + '/', {
    headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
  });
  const value = res.headers.get('x-tt-trace-host') || '';
  if (!value) throw new VdlError('no_uifid', '拿不到 uifid（cookie 与 x-tt-trace-host 都为空）');
  return value;
}

const DETAIL_ATTEMPTS = 3;
/** 被风控挡是概率性的，短间隔换一套身份重试往往就过；退避避免连续撞同一策略。
 *  2026-11-08：识别到限流时重试反而加剧，退避从 300/900ms 放宽到 1s/3s。 */
const DETAIL_BACKOFF_MS = [1000, 3000];

/**
 * 抖音 Argus 风控会概率性拦截详情请求，有两种表现（2026-10-26 实测）：
 *   1. HTTP 403 + `Blocked by ArgusSecurityPlugin Uifid Not Found`
 *   2. HTTP 200 + **空 body** —— 最坑的一种，之前直接落到 bad_json，看起来像接口改版
 * 两者都该重试，不能当终态。
 */
export function isBlockedResponse(status: number, text: string): boolean {
  if (status === 403) return true;
  const body = (text || '').trim();
  if (!body) return true;
  return /ArgusSecurityPlugin|Uifid Not Found/i.test(body);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 请求详情，拦截时换身份重试。
 * 每次重试都重新注册 ttwid / 取 uifid / 重新签名（timestamp 变了签名也必须变），
 * 复用同一套 cookie 和签名重试基本无效。
 */
async function fetchDetail(jar: CookieJar, vid: string): Promise<{ status: number; text: string }> {
  let lastStatus = 0;
  let lastBytes = 0;
  for (let attempt = 1; attempt <= DETAIL_ATTEMPTS; attempt++) {
    if (attempt > 1) {
      jar.clear();
      await sleep(DETAIL_BACKOFF_MS[attempt - 2] ?? 900);
    }
    await ensureCookies(jar);
    const uifid = await getUifid(jar);
    const query = sign({ aweme_id: vid, aid: String(AID) }, uifid);
    const url = DETAIL + '?' + new URLSearchParams(query).toString();
    const res = await request(url, {
      jar, headers: { Accept: 'application/json, text/plain, */*', Referer: `${HOST}/video/${vid}` },
    });
    if (process.env.VDL_DOUYIN_DEBUG) {
      console.error(`[douyin] url=${url}`);
      console.error(`[douyin] cookie=${jar.header()}`);
    }
    const text = await res.text();
    lastStatus = res.status;
    lastBytes = text.length;
    if (process.env.VDL_DOUYIN_DEBUG) {
      console.error(`[douyin] attempt ${attempt}: status=${res.status} bytes=${text.length} ` +
        `ttwid=${jar.get('ttwid').length} uifid=${uifid.length} prefix=${uifid.slice(0, 40)} ` +
        `cookies=${jar.header().split('; ').map(s => s.split('=')[0]).join(',')}`);
    }
    if (!isBlockedResponse(res.status, text)) return { status: res.status, text };
  }
  throw new VdlError(
    'blocked',
    `抖音详情接口连续 ${DETAIL_ATTEMPTS} 次返回空响应或被拦截（最后 HTTP ${lastStatus}，body ${lastBytes} 字节）`,
    '若刚连续下载过多个视频，多半是频率限制，等 10–30 分钟再试；若持续失败，改用浏览器兜底（legacy/python/dy_dl.py --engine browser）',
  );
}

function sign(query: Record<string, string>, uifid: string) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signed: Record<string, string> = { ...query, uifid, timestamp };
  const encoded = new URLSearchParams(signed).toString();
  const digest = createHash('md5')
    .update(`${uifid}_${timestamp}_${SALT}_${encoded}`).digest('hex');
  return { ...signed, 'x-secsdk-web-signature': digest };
}

function candidates(video: any): Candidate[] {
  const out: Candidate[] = [];
  for (const br of video?.bit_rate || []) {
    const rate = Number(br?.bit_rate || 0);
    const label = br?.gear_name || `${rate}bps`;
    const pa = br?.play_addr || {};
    for (const u of pa.url_list || []) {
      if (typeof u === 'string' && u.startsWith('http')) {
        out.push({
          rate, label, url: u,
          width: Number(pa.width || 0), height: Number(pa.height || 0),
          bytes: Number(pa.data_size || 0), fps: Number(br.FPS || 0),
          codec: br.is_h265 ? 'h265' : 'h264', watermark: false,
        });
      }
    }
  }
  for (const key of ['play_addr_h264', 'play_addr', 'play_addr_265']) {
    const node = video?.[key] || {};
    for (const u of node.url_list || []) {
      if (typeof u === 'string' && u.startsWith('http')) {
        out.push({
          rate: 0, label: key, url: u,
          width: Number(node.width || video?.width || 0),
          height: Number(node.height || video?.height || 0),
          bytes: Number(node.data_size || 0), fps: 0, codec: '', watermark: false,
        });
      }
    }
  }
  const dl = video?.download_addr || {};
  for (const u of dl.url_list || []) {
    if (typeof u === 'string' && u.startsWith('http')) {
      out.push({
        rate: -1, label: 'download_addr(带水印)', url: u,
        width: Number(dl.width || 0), height: Number(dl.height || 0),
        bytes: Number(dl.data_size || 0), fps: 0, codec: '', watermark: true,
      });
    }
  }
  const seen = new Set<string>();
  return out.sort((a, b) => b.rate - a.rate)
    .filter((c) => (seen.has(c.url) ? false : (seen.add(c.url), true)));
}

function prettyLabel(c: Candidate): string {
  const m = RES_RE.exec(c.label || '');
  let base = m ? `${m[1]}P` : (c.label || '未知');
  if (c.watermark && !String(c.label).includes('带水印')) base += '（带水印）';
  return base;
}

function buildFormats(cands: Candidate[]): Format[] {
  const hasClean = cands.some((c) => !c.watermark);
  const groups = new Map<string, { first: Candidate; urls: string[] }>();
  for (const c of cands) {
    if (c.watermark && hasClean) continue;
    if (!groups.has(c.label)) groups.set(c.label, { first: c, urls: [] });
    groups.get(c.label)!.urls.push(c.url);
  }

  const out: Format[] = [];
  const used = new Set<string>();
  for (const [label, group] of groups) {
    const c = group.first;
    const key = c.width && c.height ? `${c.width}x${c.height}` : `${label}:${c.rate}`;
    if (used.has(key)) continue;
    used.add(key);
    const id = label || `fmt-${out.length + 1}`;
    out.push(format({
      id, label: prettyLabel(c), width: c.width, height: c.height, ext: 'mp4',
      vcodec: c.codec || 'h264', acodec: 'aac', fps: c.fps,
      bytes: c.bytes || null, bitrate: c.rate > 0 ? c.rate : null,
      watermark: c.watermark,
    }));
    douyinUrls().set(id, group.urls);
  }
  if (out.length) out[0].recommended = true;
  return out;
}

async function probeDouyinImpl(input: string): Promise<ProbeResult> {
  const jar = new CookieJar();
  let vid = extractVid(input);
  if (!vid) {
    // 分享文案里链接可能夹在句子中间；短链要靠重定向后的最终地址拿 id
    const target = firstUrl(input) || input;
    if (!/^https?:\/\//i.test(target)) {
      throw new VdlError('bad_input', '没能从这段文字里找到抖音链接');
    }
    const res = await request(target, {
      jar, headers: { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
    });
    vid = extractVid(res.url);
    if (!vid) {
      // 少数分享页把 id 放在 HTML 里（重定向到校验页时就靠这一步兜底）
      vid = extractVid(await res.text().catch(() => ''));
    }
  }
  if (!vid) {
    // 合集 / 主页不是"链接坏了"，是另一条（尚未验证的）列表入口。
    // 2026-11-11 探测结论：`/aweme/v1/web/mix/aweme` 与 `/aweme/v1/web/aweme/post` 都要求
    // 签名，现有 `x-secsdk-web-signature` 能过 Argus（HTTP 200），但对不存在的 mix_id 回
    // `status_code=4` + `aweme_list:null`；没有真实合集 ID 无法区分"合集不存在"与"还缺 a_bogus"，
    // 所以不做列表功能，只在错误里说明，而不是报「识别不出视频 ID」。
    const batch = /\/collection\//i.test(input) ? '合集'
      : /\/user\//i.test(input) ? '主页作品列表' : '';
    if (batch) {
      throw new VdlError('unsupported',
        `抖音${batch}暂不支持（接口需要额外签名参数，尚未验证）`,
        '粘单个视频链接；合集/主页可以在 App 里逐条复制分享链接');
    }
    throw new VdlError('bad_input', '没能从这个输入里识别出视频 ID');
  }

  const { status, text } = await fetchDetail(jar, vid);
  if (status !== 200) {
    // 403 已在 fetchDetail 内重试并转成 blocked，这里只剩其它状态码
    throw new VdlError(`http_${status}`, text.slice(0, 400));
  }

  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    throw new VdlError('bad_json', `详情不是 JSON（前 120 字节: ${JSON.stringify(text.slice(0, 120))}）`);
  }

  const aweme = data?.aweme_detail;
  if (!aweme) {
    const fd = data?.filter_detail || {};
    const bits = [fd.filter_reason, fd.detail_msg || data?.status_msg].filter(Boolean).join('；');
    throw new VdlError(fd.filter_reason ? 'filtered' : 'no_detail',
      '响应里没有 aweme_detail' + (bits ? `（${bits}）` : ''));
  }
  if (aweme.aweme_id && String(aweme.aweme_id) !== String(vid)) {
    throw new VdlError('wrong_video', `返回的视频 ID 不匹配（要 ${vid}，拿到 ${aweme.aweme_id}）`);
  }

  const video = aweme.video || {};
  if (isImageOnly(aweme)) {
    return buildDouyinImageProbe(vid, aweme);
  }
  const formats = buildFormats(candidates(video));
  if (!formats.length) throw new VdlError('no_stream', '没有解析到任何可下载档位');

  const desc = String(aweme.desc || '').trim();
  const tags = (Array.isArray(aweme?.text_extra) ? aweme.text_extra : [])
    .map((x: any) => String(x?.hashtag_name || '').trim())
    .filter(Boolean);
  const createSec = Number(aweme?.create_time || 0);
  return {
    schema: 2, ok: true, platform: 'douyin', engine: 'douyin-http',
    media: {
      id: String(vid),
      title: desc || `douyin_${vid}`,
      author: aweme.author?.nickname || '',
      ...(desc ? { desc } : {}),
      ...(tags.length ? { tags: [...new Set(tags)] } : {}),
      ...(createSec > 0 ? { publishedAt: createSec * 1000 } : {}),
      duration_ms: Number(video.duration || 0) || null,
      thumbnail: (video.cover?.url_list || [''])[0],
      source_url: `${HOST}/video/${vid}`,
      platform: 'douyin', parts: [],
    },
    formats, warnings: [], error: null,
  };
}

/** 探测抖音视频链接并返回可下载档位；解析结果会写入当前操作域的 URL 缓存。 */
export const probeDouyin = scopedOperation(probeDouyinImpl);
