/**
 * B站 收藏夹 / 合集的纯 HTTP 解析与翻页核心（桌面端与 Android 端共用，零 `node:fs` 依赖）。
 */
import { VdlError } from '../core/errors';
import { httpHint } from '../core/hints';
import type { CollectionItem, CollectionKind, CollectionPage } from '../core/types';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
const REFERER = 'https://www.bilibili.com/';

export const COLLECTION_PAGE_SIZE = 20;

export interface CollectionDeps {
  fetch?: typeof fetch;
  pageSize?: number;
  /** 传 `''` 表示不由 JS 侧附加 Cookie（测试或 Android 原生注入场景）。 */
  cookie?: string;
}

export interface CollectionTarget {
  kind: CollectionKind;
  id: string;
}

/**
 * 从用户粘的东西里认出收藏夹/合集。
 * 不认 `seriesdetail?sid=`（「系列」），避免与合集 id 撞车。
 */
export function parseCollectionTarget(input: string, hint?: string): CollectionTarget | null {
  const raw = String(input || '').trim();
  if (!raw) return null;
  if (/seriesdetail/i.test(raw)) return null;

  if (/^\d+$/.test(raw)) {
    const kind: CollectionKind = hint === 'season' ? 'season' : 'fav';
    return { kind, id: raw };
  }

  let params: URLSearchParams;
  try {
    params = new URL(raw).searchParams;
  } catch {
    return null;
  }

  const fid = params.get('fid') || params.get('media_id');
  const sid = params.get('sid') || params.get('season_id');
  const looksSeason = /collectiondetail|channel\/collection/i.test(raw);

  if (looksSeason) {
    const id = sid || fid;
    return id && /^\d+$/.test(id) ? { kind: 'season', id } : null;
  }
  if (fid && /^\d+$/.test(fid)) return { kind: 'fav', id: fid };
  if (sid && /^\d+$/.test(sid)) return { kind: 'season', id: sid };
  return null;
}

const ATTR_INVALID = 9;

interface RawItem {
  bvid?: string;
  title?: string;
  cover?: string;
  duration?: number;
  attr?: number;
  upper?: { name?: string };
}

function toItem(raw: RawItem): CollectionItem {
  const bvid = String(raw.bvid || '');
  const gone = !bvid || Number(raw.attr || 0) === ATTR_INVALID;
  return {
    bvid,
    title: String(raw.title || (gone ? '已失效视频' : '')),
    author: String(raw.upper?.name || ''),
    cover: String(raw.cover || ''),
    duration_ms: Number(raw.duration || 0) ? Number(raw.duration) * 1000 : null,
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
  return new VdlError('collection_shape',
    `没认出${kind === 'fav' ? '收藏夹' : '合集'}的返回结构（可能是私密、空、或接口改版）`,
    '确认链接能在浏览器里打开；私密内容需要先在 B站 登录（设置 → 账号）');
}

function returnErr(code: number, message: unknown, kind: CollectionKind): never {
  const text = String(message || '');
  if (code === -101) {
    throw new VdlError('need_login', '这个收藏夹需要登录后才能看',
      '设置 → 账号 → B站 登录后重试');
  }
  if (code === -403) {
    throw new VdlError('collection_private', `没有权限看这个${kind === 'fav' ? '收藏夹' : '合集'}（私密）`,
      '在 B站 网页确认该收藏夹是公开的，或先用有权限的账号登录');
  }
  throw new VdlError('collection_api', `B站 返回 code=${code}${text ? `：${text}` : ''}`,
    '稍后重试；若是链接贴错，请重新复制收藏夹页面地址');
}

export async function fetchCollectionPure(
  target: CollectionTarget,
  page = 1,
  deps: CollectionDeps = {},
): Promise<CollectionPage> {
  const pageSize = deps.pageSize || COLLECTION_PAGE_SIZE;
  const doFetch = deps.fetch || fetch;
  const cookie = deps.cookie || '';

  let res: Response;
  try {
    res = await doFetch(urlOf(target, page, pageSize), {
      headers: {
        'User-Agent': UA,
        Referer: REFERER,
        Accept: 'application/json, text/plain, */*',
        ...(cookie ? { Cookie: cookie } : {}),
      },
      signal: AbortSignal.timeout(10000),
    });
  } catch (err) {
    throw new VdlError('network', `请求 B站 失败：${(err as Error).message}`, '检查网络后重试');
  }
  if (!res.ok) {
    throw new VdlError('collection_http', `B站 返回 HTTP ${res.status}`,
      httpHint(res.status) || '稍后重试');
  }

  const body = await res.json().catch(() => null);
  if (!body || typeof body !== 'object') throw shapeError(target.kind);

  const code = Number(body.code);
  if (code !== 0) {
    returnErr(code, body.message, target.kind);
  }
  const data = body.data;
  if (!data || typeof data !== 'object') throw shapeError(target.kind);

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
        page: Math.max(1, page),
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
  const start = (Math.max(1, page) - 1) * pageSize;
  const pageItems = isSeason ? medias.slice(start, start + pageSize) : medias;
  const hasMore = isSeason ? start + pageItems.length < medias.length : Boolean(data.has_more);

  return {
    source: 'bilibili-fav',
    kind: target.kind,
    id: target.id,
    title: String(info.title || (target.kind === 'fav' ? '收藏夹' : '合集')),
    owner: String(info.upper?.name || ''),
    total,
    page: Math.max(1, page),
    pageSize,
    hasMore,
    items: pageItems.map(toItem),
  };
}
