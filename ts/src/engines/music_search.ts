import { fail, VdlError } from '../core/errors';
import { UA } from '../core/http';
import {
  MUSIC_SITES, type MusicCandidate, type MusicSearchGroup, type MusicSearchResult, type MusicSite,
} from '../core/types';

const songPages = {
  netease: 'https://music.163.com/song?id=',
  qq: 'https://y.qq.com/n/ryqq/songDetail/',
  kuwo: 'https://www.kuwo.cn/play_detail/',
  kugou: 'https://www.kugou.com/song/#hash=',
};

/** 各站页码起点不同。酷我加 mobi=1 才返回标准 JSON，避免解释单引号表达式。 */
function endpoint(site: MusicSite, query: string, page: number, size: number) {
  const key = encodeURIComponent(query);
  switch (site) {
    case 'netease':
      return 'https://music.163.com/api/cloudsearch/pc?s=' + key
        + '&type=1&limit=' + size + '&offset=' + (page - 1) * size;
    case 'qq':
      return 'https://c.y.qq.com/soso/fcgi-bin/client_search_cp?format=json&w=' + key
        + '&p=' + page + '&n=' + size;
    case 'kuwo':
      return 'https://search.kuwo.cn/r.s?ft=music&itemset=web_2013&client=kt&rformat=json&encoding=utf8&mobi=1&all='
        + key + '&pn=' + (page - 1) + '&rn=' + size;
    case 'kugou':
      return 'https://mobiles.kugou.com/api/v3/search/song?format=json&keyword=' + key
        + '&page=' + page + '&pagesize=' + size;
  }
}

function text(value: unknown) {
  if (typeof value !== 'string') return '';
  return value.replace(/<\/?em>/gi, '').replace(/&nbsp;/gi, ' ').replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'").replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&').trim();
}

function artists(list: unknown) {
  return Array.isArray(list) ? list.map(a => text(a?.name)).filter(Boolean).join(' / ') : '';
}

function count(value: unknown): number | null {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/** 只提取标题里明确的版本标注。保留原题，避免把专辑、别名或网易云的记录修订号当成版本。 */
function versionOf(title: string) {
  const tags = Array.from(title.matchAll(/[(（【\[]([^()（）【】[\]]+)[)）】\]]/g), m => m[1].trim());
  const markers = /版|现场|演唱会|伴奏|翻唱|纯音乐|\b(?:live|cover|remix|acoustic|instrumental|demo|remaster(?:ed)?|karaoke|version)\b/i;
  const labels = tags.filter(tag => markers.test(tag));
  const suffix = /\s+(live|remix|acoustic|instrumental|demo|伴奏|现场版|翻唱版)$/i.exec(title);
  if (suffix) labels.push(suffix[1]);
  return labels.join(' / ') || null;
}

function candidate(site: MusicSite, row: any): MusicCandidate | null {
  if (!row || typeof row !== 'object') return null;
  let id: string;
  let title: string;
  let artist: string;
  let album: string;
  let duration: number;
  let previewHint: MusicCandidate['previewHint'] = null;
  let rightsHint: MusicCandidate['rightsHint'] = null;
  switch (site) {
    case 'netease':
      id = String(row.id);
      if (!/^[1-9]\d*$/.test(id)) return null;
      title = text(row.name);
      artist = artists(row.ar);
      album = text(row.al?.name);
      duration = count(row.dt) || 0;
      if (row.fee === 1) rightsHint = 'subscription';
      if (row.fee === 4) rightsHint = 'paid';
      break;
    case 'qq':
      id = String(row.songmid);
      if (!/^[a-z0-9]{14}$/i.test(id)) return null;
      title = text(row.songname);
      artist = artists(row.singer);
      album = text(row.albumname);
      duration = (count(row.interval) || 0) * 1000;
      if (row.pay?.paydownload === 1) rightsHint = 'paid_download';
      if (count(row.preview?.trysize) && Number(row.preview?.tryend) > Number(row.preview?.trybegin)) {
        previewHint = 'clip_listed';
      }
      break;
    case 'kuwo':
      id = String(row.MUSICRID).replace(/^MUSIC_/, '');
      if (!/^[1-9]\d{2,}$/.test(id)) return null;
      title = text(row.SONGNAME) || text(row.NAME);
      artist = text(row.ARTIST);
      album = text(row.ALBUM);
      duration = (count(row.DURATION) || 0) * 1000;
      break;
    case 'kugou':
      id = String(row.hash).toLowerCase();
      if (!/^[a-f0-9]{32}$/.test(id)) return null;
      title = text(row.songname);
      artist = text(row.singername);
      album = text(row.album_name);
      duration = (count(row.duration) || 0) * 1000;
      break;
  }
  if (!title) return null;
  return {
    platform: site, id, url: songPages[site] + id, title, artist: artist || null, album: album || null,
    version: versionOf(title), duration_ms: duration || null, previewHint, rightsHint,
  };
}

function unpack(site: MusicSite, data: any): { rows: unknown[]; total: number | null } {
  let rows: unknown;
  let total: number | null = null;
  switch (site) {
    case 'netease':
      if (data?.code !== 200) break;
      rows = data.result?.songs;
      total = count(data.result?.songCount);
      break;
    case 'qq':
      if (data?.code !== 0) break;
      rows = data.data?.song?.list;
      total = count(data.data?.song?.totalnum);
      break;
    case 'kuwo':
      rows = data?.abslist;
      total = count(data?.TOTAL);
      break;
    case 'kugou':
      if (data?.status !== 1) break;
      rows = data.data?.info;
      total = count(data.data?.total);
      break;
  }
  if (total === 0 && rows == null) return { rows: [], total };
  if (!Array.isArray(rows)) throw new VdlError('bad_json', '平台未返回有效的歌曲列表', '稍后重试或切换平台');
  return { rows, total };
}

/** 各站独立失败，保留其它平台的顺序和候选。同名歌曲可能来自不同录音，只按站内 ID 去重。 */
async function searchSite(platform: MusicSite, query: string, page: number, size: number): Promise<MusicSearchGroup> {
  try {
    const response = await fetch(endpoint(platform, query, page, size), {
      headers: { 'User-Agent': UA, Referer: new URL(songPages[platform]).origin + '/' },
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) throw new VdlError('network', '搜索接口返回 HTTP ' + response.status, '稍后重试或切换平台');
    const data = await response.json().catch(err => {
      if (err instanceof SyntaxError) throw new VdlError('bad_json', '搜索接口未返回 JSON');
      throw err;
    });
    const { rows, total } = unpack(platform, data);
    const unique = new Map<string, MusicCandidate>();
    for (const row of rows.slice(0, size)) {
      const track = candidate(platform, row);
      if (track && !unique.has(track.id)) unique.set(track.id, track);
    }
    if (rows.length && !unique.size) throw new VdlError('bad_json', '搜索结果缺少有效曲名或歌曲标识');
    const more = rows.length > 0 && (total === null ? rows.length >= size : page * size < total);
    return {
      platform, total, nextPage: more && page < 1000 ? page + 1 : null, tracks: [...unique.values()],
      dropped: rows.length - unique.size, error: null,
    };
  } catch (err) {
    return { platform, total: null, nextPage: null, tracks: [], dropped: 0, error: fail(platform, 'search', err).error };
  }
}

export async function searchMusic(input: {
  query?: unknown; platform?: unknown; page?: unknown; pageSize?: unknown;
}): Promise<MusicSearchResult> {
  const { platform = 'all', page = 1, pageSize = 5 } = input;
  const query = typeof input.query === 'string' ? input.query.trim() : '';
  if (!query || query.length > 120) throw new VdlError('bad_input', '搜索关键词长度应为 1–120 个字符');
  const sites = MUSIC_SITES.filter(site => platform === 'all' || platform === site);
  if (!sites.length) throw new VdlError('bad_input', 'platform 仅支持 all、' + MUSIC_SITES.join('、'));
  if (typeof page !== 'number' || !Number.isInteger(page) || page < 1 || page > 1000) {
    throw new VdlError('bad_input', 'page 应为 1–1000 的整数');
  }
  if (typeof pageSize !== 'number' || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 20) {
    throw new VdlError('bad_input', 'pageSize 应为 1–20 的整数');
  }
  const groups = await Promise.all(sites.map(site => searchSite(site, query, page, pageSize)));
  const ok = groups.some(group => !group.error);
  const error = ok ? null : new VdlError('search_failed', '所选平台搜索失败', '查看各平台错误后重试').toBody();
  return { schema: 2, ok, query, page, pageSize, groups, error };
}
