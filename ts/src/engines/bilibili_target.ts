import { VdlError } from '../core/errors';
import { UA } from '../core/http';
import type { Part } from '../core/types';

export type BilibiliTarget =
  | { kind: 'video'; bvid?: string; aid?: string; page: number }
  | { kind: 'ep'; epId: string; page: 1 }
  | { kind: 'ss'; seasonId: string; page: 1 };

/** 标题里可能也有 BV 号。以实际分享链接为准，保留其中的分 P 参数。 */
function shareUrl(input: string): URL {
  const raw = input.trim();
  const link = raw.match(/https?:\/\/[^\s，。、；：！？）】"'<>]+/i)?.[0];
  const bare = /^BV[0-9A-Za-z]{10}(?:\?[^\s]*)?$/.test(raw);
  let url: URL;
  try {
    url = new URL(bare ? `https://www.bilibili.com/video/${raw}` : link || raw);
  } catch {
    throw new VdlError('bad_input', '请提供 B 站视频链接、番剧链接或 BV 号');
  }
  return checkedUrl(url);
}

/** 只请求短链本身。每次跳转先检查目标域，拿到视频页地址即可从中读取稿件和分 P。 */
function checkedUrl(url: URL): URL {
  if (!['http:', 'https:'].includes(url.protocol) || url.port || url.username || url.password
    || !/(^|\.)(b23\.tv|bilibili\.com)$/i.test(url.hostname)) {
    throw new VdlError('bad_input', '分享链接指向了非 B 站地址');
  }
  url.protocol = 'https:';
  return url;
}

export function parseTarget(input: string): BilibiliTarget {
  const url = shareUrl(input);
  const episode = /\/bangumi\/play\/(ep|ss)(\d+)(?:\/|$)/.exec(url.pathname);
  if (episode) return episode[1] === 'ep'
    ? { kind: 'ep', epId: episode[2], page: 1 }
    : { kind: 'ss', seasonId: episode[2], page: 1 };
  const id = /(?:^|\/)(BV[0-9A-Za-z]{10}|av\d+)(?:\/|$)/.exec(url.pathname)?.[1];
  if (!id) throw new VdlError('bad_input', '链接里没有可识别的 B 站稿件或番剧 ID');
  const rawPage = url.searchParams.get('p') || '1';
  const page = Number(rawPage);
  if (!/^\d+$/.test(rawPage) || !Number.isSafeInteger(page) || page < 1) {
    throw new VdlError('bad_input', '分 P 编号必须是正整数');
  }
  return id.startsWith('av')
    ? { kind: 'video', aid: id.slice(2), page }
    : { kind: 'video', bvid: id, page };
}

export async function resolveBiliTarget(input: string): Promise<BilibiliTarget> {
  let url = shareUrl(input);
  const requestedPage = url.searchParams.get('p');
  for (let hop = 0; /(^|\.)b23\.tv$/i.test(url.hostname); hop++) {
    if (hop >= 5) throw new VdlError('bad_input', 'B 站短链跳转次数过多，请粘贴完整链接');
    let res: Response;
    try {
      res = await fetch(url.href, {
        redirect: 'manual', headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new VdlError('network', 'B 站短链请求失败，请检查网络或粘贴完整链接');
    }
    await res.body?.cancel().catch(() => {});
    const location = res.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(res.status) || !location) {
      throw new VdlError(res.status >= 400 ? `http_${res.status}` : 'bad_input',
        `B 站短链没有返回有效跳转（HTTP ${res.status}），请粘贴完整链接`);
    }
    try { url = checkedUrl(new URL(location, url)); }
    catch (err) {
      if (err instanceof VdlError) throw err;
      throw new VdlError('bad_input', 'B 站短链返回的地址无效');
    }
  }
  if (requestedPage) url.searchParams.set('p', requestedPage);
  return parseTarget(url.href);
}

/** 越界时不能静默改下另一 P。播放接口缺时长时，优先取这一 P 的秒数，避免用全稿总长校验字幕。 */
export function selectPage(view: any, target: Extract<BilibiliTarget, { kind: 'video' }>) {
  const bvid = String(view.bvid || target.bvid || '');
  if (!/^BV[0-9A-Za-z]{10}$/.test(bvid) || (target.bvid && bvid !== target.bvid)
    || (target.aid && String(view.aid) !== target.aid)) {
    throw new VdlError('api_error', 'B 站返回的稿件标识与请求不符');
  }
  const pages: any[] = view.pages?.length ? view.pages : [{ page: 1, cid: view.cid }];
  const current = pages.find((p, i) => Number(p.page ?? i + 1) === target.page);
  if (!current) throw new VdlError('bad_input', `找不到第 ${target.page} P（共 ${pages.length} P）`);
  const cid = Number(current.cid);
  if (!Number.isSafeInteger(cid) || cid < 1) throw new VdlError('api_error', '所选分 P 缺少有效 CID');
  const fallbackMs = Number(current.duration || (pages.length === 1 ? view.duration : 0) || 0) * 1000;
  const pageUrl = (n: number) => `https://www.bilibili.com/video/${bvid}${pages.length > 1 ? `?p=${n}` : ''}`;
  const parts: Part[] = pages.map((p, i) => {
    const index = Number(p.page ?? i + 1);
    return {
      index, title: p.part || (pages.length > 1 ? `P${index}` : view.title || ''),
      duration_ms: Number(p.duration || 0) * 1000, url: pageUrl(index),
      selected: index === target.page, cid: Number(p.cid) || undefined,
    };
  });
  return { bvid, cid, fallbackMs, parts, sourceUrl: pageUrl(target.page) };
}
