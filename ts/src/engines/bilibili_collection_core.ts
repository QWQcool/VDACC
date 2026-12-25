/**
 * B站 收藏夹 / 合集 / UP 主投稿 / 稍后再看的纯 HTTP 解析与翻页核心（桌面端与 Android 端共用，零 `node:fs` 依赖）。
 */
import { VdlError } from '../core/errors';
import { httpHint } from '../core/hints';
import { firstUrl } from '../core/platform';
import type { CollectionItem, CollectionKind, CollectionPage } from '../core/types';
import { fetchWbiMixinKey, signWbiParams } from './bilibili_wbi';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
const REFERER = 'https://www.bilibili.com/';

export const COLLECTION_PAGE_SIZE = 20;

export interface CollectionDeps {
  fetch?: typeof fetch;
  pageSize?: number;
  /** 传 `''` 表示不由 JS 侧附加 Cookie（测试或 Android 原生注入场景）。 */
  cookie?: string;
  /** 可选预先获取的 WBI mixinKey（测试或同操作内复用，不引入全局可变状态）。 */
  wbiKey?: string;
}

export interface CollectionTarget {
  kind: CollectionKind;
  id: string;
}

/**
 * 从用户粘的东西里认出收藏夹/合集/UP 主投稿/稍后再看。
 * 不认 `seriesdetail?sid=` 或 `type=series`（「系列」），避免与合集 id 撞车。
 */
export function parseCollectionTarget(input: string, hint?: string): CollectionTarget | null {
  const raw = String(input || '').trim();
  if (!raw) return null;
  if (/seriesdetail/i.test(raw)) return null;

  if (/^(?:toview|watchlater)$/i.test(raw)) {
    return { kind: 'toview', id: 'self' };
  }

  if (/^\d+$/.test(raw)) {
    const kind: CollectionKind = hint === 'season' ? 'season' : hint === 'space' ? 'space' : 'fav';
    return { kind, id: raw };
  }

  let u: URL;
  try {
    u = new URL(firstUrl(raw) || raw);
  } catch {
    return null;
  }
  if (!/(^|\.)bilibili\.com$/i.test(u.hostname)) return null;
  const params = u.searchParams;
  if (params.get('type') === 'series') return null;

  // 1. 稍后再看
  if (/^\/(?:list\/)?watchlater(?:\/|$)/i.test(u.pathname)) {
    return { kind: 'toview', id: 'self' };
  }

  // 2. 收藏夹 / 合集
  const fid = params.get('fid') || params.get('media_id');
  const sid = params.get('sid') || params.get('season_id');
  const looksSeason = /collectiondetail|channel\/collection/i.test(u.href);

  if (looksSeason) {
    const id = sid || fid;
    return id && /^\d+$/.test(id) ? { kind: 'season', id } : null;
  }
  if (fid && /^\d+$/.test(fid)) return { kind: 'fav', id: fid };
  if (sid && /^\d+$/.test(sid)) return { kind: 'season', id: sid };

  // 3. UP 主投稿空间（只认根空间或 video / upload/video，拒认 dynamic/article/无 fid 的 favlist）
  const host = u.hostname.toLowerCase();
  if (host === 'space.bilibili.com') {
    const m = /^\/(\d+)(?:\/(?:upload\/)?video)?\/?$/i.exec(u.pathname);
    if (m) return { kind: 'space', id: m[1] };
  } else if (host === 'm.bilibili.com') {
    const m = /^\/space\/(\d+)(?:\/video)?\/?$/i.exec(u.pathname);
    if (m) return { kind: 'space', id: m[1] };
  }
  return null;
}

const ATTR_INVALID = 9;

interface RawItem {
  bvid?: string;
  title?: string;
  cover?: string;
  pic?: string;
  duration?: number;
  length?: string;
  attr?: number;
  state?: number;
  author?: string;
  upper?: { name?: string };
  owner?: { name?: string };
}

function normalizeCoverUrl(raw: unknown): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  return s.startsWith('//') ? `https:${s}` : s;
}

function parseDurationMs(rawDuration: unknown, rawLength?: unknown): number | null {
  const sec = Number(rawDuration || 0);
  if (Number.isFinite(sec) && sec > 0) return Math.round(sec * 1000);
  const text = String(rawLength || '').trim();
  if (!text) return null;
  const parts = text.split(':').map((p) => Number(p));
  if (parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  const totalSec = parts.length === 3
    ? parts[0] * 3600 + parts[1] * 60 + parts[2]
    : parts[0] * 60 + parts[1];
  return totalSec > 0 ? Math.round(totalSec * 1000) : null;
}

function kindLabel(kind: CollectionKind): string {
  if (kind === 'fav') return '收藏夹';
  if (kind === 'season') return '合集';
  if (kind === 'space') return 'UP 主投稿';
  return '稍后再看';
}

function toItem(raw: RawItem): CollectionItem {
  const bvid = String(raw.bvid || '');
  const gone = !bvid || Number(raw.attr || 0) === ATTR_INVALID;
  return {
    bvid,
    title: String(raw.title || (gone ? '已失效视频' : '')),
    author: String(raw.upper?.name || ''),
    cover: normalizeCoverUrl(raw.cover),
    duration_ms: parseDurationMs(raw.duration),
    url: bvid ? `https://www.bilibili.com/video/${bvid}` : '',
    state: gone ? 'gone' : 'ok',
  };
}

function toSpaceItem(raw: RawItem): CollectionItem {
  const bvid = String(raw.bvid || '').trim();
  const gone = !bvid;
  return {
    bvid,
    title: String(raw.title || (gone ? '已失效视频' : '')),
    author: String(raw.author || raw.owner?.name || ''),
    cover: normalizeCoverUrl(raw.pic || raw.cover),
    duration_ms: parseDurationMs(raw.duration, raw.length),
    url: bvid ? `https://www.bilibili.com/video/${bvid}` : '',
    state: gone ? 'gone' : 'ok',
  };
}

function toToviewItem(raw: RawItem): CollectionItem {
  const bvid = String(raw.bvid || '').trim();
  const hasNegState = raw.state !== undefined && raw.state !== null && Number(raw.state) < 0;
  const gone = !bvid || hasNegState;
  return {
    bvid,
    title: String(raw.title || (gone ? '已失效视频' : '')),
    author: String(raw.owner?.name || raw.upper?.name || raw.author || ''),
    cover: normalizeCoverUrl(raw.pic || raw.cover),
    duration_ms: parseDurationMs(raw.duration, raw.length),
    url: bvid ? `https://www.bilibili.com/video/${bvid}` : '',
    state: gone ? 'gone' : 'ok',
  };
}

function urlOf(target: CollectionTarget, page: number, pageSize: number): string {
  const pn = Math.max(1, page);
  if (target.kind === 'fav') {
    return 'https://api.bilibili.com/x/v3/fav/resource/list'
      + `?media_id=${target.id}&pn=${pn}&ps=${pageSize}`
      + '&keyword=&order=mtime&type=0&tid=0&platform=web';
  }
  return `https://api.bilibili.com/x/space/fav/season/list?season_id=${target.id}&pn=${pn}&ps=${pageSize}`;
}

function shapeError(kind: CollectionKind): VdlError {
  const label = kindLabel(kind);
  return new VdlError('collection_shape',
    `没认出${label}的返回结构（可能是私密、空、或接口改版）`,
    '确认链接能在浏览器里打开；私密内容或稍后再看需要先在 B站 登录（设置 → 账号）');
}

function returnErr(code: number, message: unknown, kind: CollectionKind): never {
  const text = String(message || '');
  const label = kindLabel(kind);
  if (code === -101) {
    throw new VdlError(
      'need_login',
      kind === 'toview' ? '「稍后再看」需要登录后才能查看' : `这个${label}需要登录后才能看`,
      '设置 → 账号 → B站 登录后重试',
    );
  }
  if (code === -352) {
    throw new VdlError(
      'risk_control',
      `B站 风控校验拦截了${label}请求（code=-352${text ? `：${text}` : ''}）`,
      '请先登录 B站（含完整 Cookie），降低请求频率后重试',
    );
  }
  if (code === -401) {
    throw new VdlError(
      'risk_control',
      `B站 未授权或风控拦截了${label}请求（code=-401${text ? `：${text}` : ''}）`,
      '请登录 B站 后重试',
    );
  }
  if (code === -403) {
    throw new VdlError('collection_private', `没有权限看这个${label}（私密）`,
      '在 B站 网页确认该内容是公开的，或先用有权限的账号登录');
  }
  if (code === -404) {
    throw new VdlError('not_found', `未找到该${label}${text ? `：${text}` : ''}`,
      '检查链接或 ID 是否正确');
  }
  if (code === -412) {
    throw new VdlError(
      'risk_control',
      `B站 网关风控拦截了${label}请求（code=-412${text ? `：${text}` : ''}）`,
      '请登录 B站 并降低请求频率，稍后重试',
    );
  }
  if (code === -799) {
    throw new VdlError(
      'risk_control',
      `B站 请求过于频繁或触发安全验证（code=-799${text ? `：${text}` : ''}）`,
      '请稍后重试并降低调用频率',
    );
  }
  throw new VdlError('collection_api', `B站 返回 code=${code}${text ? `：${text}` : ''}`,
    `稍后重试；若是链接贴错，请重新复制${label}页面地址`);
}

async function fetchJson(
  url: string,
  kind: CollectionKind,
  deps: { doFetch: typeof fetch; cookie: string; referer?: string; origin?: string },
): Promise<any> {
  let res: Response;
  try {
    res = await deps.doFetch(url, {
      headers: {
        'User-Agent': UA,
        Referer: deps.referer || REFERER,
        ...(deps.origin ? { Origin: deps.origin } : {}),
        Accept: 'application/json, text/plain, */*',
        ...(deps.cookie ? { Cookie: deps.cookie } : {}),
      },
      signal: AbortSignal.timeout(10000),
    });
  } catch (err) {
    throw new VdlError('network', `请求 B站 失败：${(err as Error).message}`, '检查网络后重试');
  }
  if (!res.ok) {
    if (res.status === 412) {
      throw new VdlError(
        'risk_control',
        `B站 网关风控拦截了${kindLabel(kind)}请求（HTTP 412）`,
        '请登录 B站 并降低请求频率，稍后重试',
      );
    }
    throw new VdlError('collection_http', `B站 返回 HTTP ${res.status}`,
      httpHint(res.status) || '稍后重试');
  }

  const body = await res.json().catch(() => null);
  if (!body || typeof body !== 'object') throw shapeError(kind);
  const code = Number(body.code);
  if (code !== 0) returnErr(code, body.message, kind);
  const data = body.data;
  if (!data || typeof data !== 'object') throw shapeError(kind);
  return data;
}

export async function fetchCollectionPure(
  target: CollectionTarget,
  page = 1,
  deps: CollectionDeps = {},
): Promise<CollectionPage> {
  const pageSize = deps.pageSize || COLLECTION_PAGE_SIZE;
  const doFetch = deps.fetch || fetch;
  const cookie = deps.cookie || '';
  const pn = Math.max(1, page);

  if (target.kind === 'space') {
    const spaceReferer = `https://space.bilibili.com/${target.id}/video`;
    const mixinKey = deps.wbiKey || await fetchWbiMixinKey({
      fetch: doFetch, cookie, referer: spaceReferer, userAgent: UA,
    });
    const signed = signWbiParams({
      mid: target.id,
      ps: pageSize,
      tid: 0,
      pn,
      keyword: '',
      order: 'pubdate',
      platform: 'web',
      web_location: '1550101',
      order_avoided: 'true',
    }, mixinKey);
    const data = await fetchJson(
      `https://api.bilibili.com/x/space/wbi/arc/search?${signed}`,
      'space',
      { doFetch, cookie, referer: spaceReferer, origin: 'https://space.bilibili.com' },
    );
    const vlist: RawItem[] | null = Array.isArray(data?.list?.vlist) ? data.list.vlist : null;
    if (!vlist) throw shapeError('space');
    const items = vlist.map(toSpaceItem);
    const total = Number(data.page?.count ?? items.length);
    const effectivePs = Number(data.page?.ps || pageSize) || pageSize;
    const currentPn = Number(data.page?.pn || pn) || pn;
    const owner = String(items.find((x) => x.author)?.author || '');
    return {
      source: 'bilibili-space',
      kind: 'space',
      id: target.id,
      title: owner ? `${owner} 的投稿` : `UP 主 ${target.id} 的投稿`,
      owner,
      total,
      page: currentPn,
      pageSize: effectivePs,
      hasMore: items.length > 0 && currentPn * effectivePs < total,
      items,
    };
  }

  if (target.kind === 'toview') {
    const data = await fetchJson(
      'https://api.bilibili.com/x/v2/history/toview/web',
      'toview',
      { doFetch, cookie, referer: 'https://www.bilibili.com/list/watchlater' },
    );
    const count = Number(data.count || 0);
    const rawList: RawItem[] | null = Array.isArray(data.list)
      ? data.list
      : (data.list === null && count === 0 ? [] : null);
    if (!rawList) throw shapeError('toview');
    const start = (pn - 1) * pageSize;
    const pageItems = rawList.slice(start, start + pageSize);
    return {
      source: 'bilibili-toview',
      kind: 'toview',
      id: 'self',
      title: '稍后再看',
      owner: '',
      total: Math.max(count, rawList.length),
      page: pn,
      pageSize,
      hasMore: start + pageItems.length < rawList.length,
      items: pageItems.map(toToviewItem),
    };
  }

  const data = await fetchJson(urlOf(target, pn, pageSize), target.kind, { doFetch, cookie });

  const info = data.info || {};
  const rawList: RawItem[] | null = Array.isArray(data.medias) ? data.medias
    : Array.isArray(data.archives) ? data.archives : null;
  if (!rawList) {
    if (data.has_more === false || data.has_more === 0) {
      return {
        source: 'bilibili-fav',
        kind: target.kind,
        id: target.id,
        title: String(info.title || (target.kind === 'fav' ? '收藏夹' : '合集')),
        owner: String(info.upper?.name || ''),
        total: Number(info.media_count || info.count || 0),
        page: pn,
        pageSize,
        hasMore: false,
        items: [],
      };
    }
    throw shapeError(target.kind);
  }
  const medias: RawItem[] = rawList;
  const total = Number(info.media_count || info.count || medias.length);
  const isSeason = target.kind === 'season';
  const start = (pn - 1) * pageSize;
  const pageItems = isSeason ? medias.slice(start, start + pageSize) : medias;
  const hasMore = isSeason ? start + pageItems.length < medias.length : Boolean(data.has_more);

  return {
    source: 'bilibili-fav',
    kind: target.kind,
    id: target.id,
    title: String(info.title || (target.kind === 'fav' ? '收藏夹' : '合集')),
    owner: String(info.upper?.name || ''),
    total,
    page: pn,
    pageSize,
    hasMore,
    items: pageItems.map(toItem),
  };
}
