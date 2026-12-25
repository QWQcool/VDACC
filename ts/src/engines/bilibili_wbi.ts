/**
 * B 站 WBI 签名纯函数（桌面端与 Android 端共用，零 `node:fs` / `bun:sqlite` 依赖）。
 *
 * 复用 `node:crypto` 的 `createHash('md5')`——Android 端由 `shims/crypto.ts` 提供纯 JS 实现。
 */
import { createHash } from 'node:crypto';
import { VdlError } from '../core/errors';

export const MIXIN_KEY_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61,
  26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
const DEFAULT_REFERER = 'https://www.bilibili.com/';

function keyBase(url: string): string {
  const file = String(url || '').split('/').pop() || '';
  return file.split('.')[0] || '';
}

/** 从 nav 返回的 `wbi_img.{img_url, sub_url}` 计算 32 位混淆密钥。 */
export function extractMixinKey(imgUrl: string, subUrl: string): string {
  const raw = keyBase(imgUrl) + keyBase(subUrl);
  if (raw.length < 64) {
    throw new VdlError(
      'wbi_failed',
      'B站 WBI 签名参数缺失或格式异常',
      '稍后重试，或先登录 B站 后重试',
    );
  }
  return MIXIN_KEY_TAB.map((i) => raw[i]).join('').slice(0, 32);
}

/** 对参数做 WBI 排序、过滤特殊字符并附加 `wts` 与 `w_rid`。 */
export function signWbiParams(
  params: Record<string, string | number>,
  mixinKey: string,
  wtsSec = Math.floor(Date.now() / 1000),
): string {
  if (!mixinKey || mixinKey.length < 32) {
    throw new VdlError('wbi_failed', 'B站 WBI 密钥无效');
  }
  const all: Record<string, string> = {
    ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])),
    wts: String(wtsSec),
  };
  const query = Object.keys(all).sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(all[k].replace(/[!'()*]/g, ''))}`)
    .join('&');
  const wRid = createHash('md5').update(query + mixinKey).digest('hex');
  return `${query}&w_rid=${wRid}`;
}

export interface FetchWbiOptions {
  fetch?: typeof fetch;
  cookie?: string;
  referer?: string;
  userAgent?: string;
}

/** 请求 `/x/web-interface/nav` 实时获取 WBI mixinKey（无全局可变缓存，缺字段直接抛错）。 */
export async function fetchWbiMixinKey(opts: FetchWbiOptions = {}): Promise<string> {
  const doFetch = opts.fetch || fetch;
  const headers: Record<string, string> = {
    'User-Agent': opts.userAgent || DEFAULT_UA,
    Referer: opts.referer || DEFAULT_REFERER,
    Accept: 'application/json, text/plain, */*',
    ...(opts.cookie ? { Cookie: opts.cookie } : {}),
  };
  let res: Response;
  try {
    res = await doFetch('https://api.bilibili.com/x/web-interface/nav', {
      headers,
      signal: AbortSignal.timeout(10000),
    });
  } catch (err) {
    throw new VdlError('wbi_failed', `获取 B站 WBI 签名参数失败：${(err as Error).message}`, '检查网络后重试');
  }
  if (!res.ok) {
    throw new VdlError('wbi_failed', `获取 B站 WBI 签名参数返回 HTTP ${res.status}`, '稍后重试');
  }
  const nav = await res.json().catch(() => null) as any;
  // nav 的页面参数公开可读，匿名访问时外层 code 也可能非零，因此只按 wbi_img 判真。
  const images = nav?.data?.wbi_img;
  return extractMixinKey(images?.img_url || '', images?.sub_url || '');
}
