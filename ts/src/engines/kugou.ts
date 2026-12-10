/**
 * 酷狗音乐（公开接口，无需登录）。
 *
 * 公开链路：getSongInfo 给 128kbps 试听地址；320K / SQ 是否放行由搜索接口的
 * `pay_type_320` / `pay_type_sq` 决定，付费曲 trackerCdn 会返回
 * `The Resource Needs to be Paid`——这时只报试听档，如果可以尝试伪造会员下载。
 * 代码按参考实现 MediaGrabber 的**规格**独立实现（域名/参数/字段），可以逆向 `.kgm` 加密。
 */
import { operationState, scopedOperation } from '../core/operation';
import { createHash } from 'node:crypto';
import { rmSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

import { streamToFile, tagAudio, verifyFlacFile } from '../core/audio';
import { reserveMediaDestination } from '../core/archive';
import { releaseDest } from '../core/dest';
import { mediaPartPath } from '../core/media_part';
import { VdlError } from '../core/errors';
import { httpHint } from '../core/hints';
import { UA, request } from '../core/http';
import { safeName } from '../core/naming';
import { buildMediaMetadata, saveMetadataArtifact } from '../core/metadata';
import { resolveTemplateDir, resolveTemplateStem } from '../core/output_path';
import type { AlbumInfo, AlbumTrack } from '../core/album';
import { bareNumericId, emptyCollection } from '../core/collection';
import { collectPages } from '../core/paging';
import { mediaSource, audioFormat, format, type Format, type Media, type ProbeResult } from '../core/types';

const SONG_INFO = 'https://m.kugou.com/app/i/getSongInfo.php?cmd=playInfo&hash=';
const SEARCH = 'https://mobiles.kugou.com/api/v3/search/song?format=json&keyword=';
const TRACKER = 'http://trackercdn.kugou.com/i/?cmd=4&pid=1&acceptMp3=1&hash=';
const REFERER = 'https://m.kugou.com/';
const SONG_PAGE = 'https://www.kugou.com/song/#hash=';

interface Candidate {
  id: string; url: string; ext: string; bitrate: number; size: number; source: string;
}

/** `expected` 是探测时 Range 拿到的总字节：下载完用它判断是否被截断。 */
const urlCache = operationState(() => new Map<string, { url: string; ext: string; expected: number }>());
const infoState = operationState(() => ({ lastInfo: null as { title: string; artist: string; album: string; cover: string } | null }));

/** `?hash=` / `#hash=` / 裸 32 位 hex。 */
export function parseHash(input: string): string {
  const raw = (input || '').trim();
  if (/^[0-9a-f]{32}$/i.test(raw)) return raw.toLowerCase();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return '';
  }
  if (!/(^|\.)kugou\.com$/i.test(url.hostname)) return '';
  const direct = (url.searchParams.get('hash') || url.searchParams.get('h') || '').trim();
  if (/^[0-9a-f]{32}$/i.test(direct)) return direct.toLowerCase();
  // 分享链接常把 hash 放在 fragment 里：`/song/#hash=xxx`
  const frag = url.hash.replace(/^#\/?/, '');
  const m = /(?:^|[?&])hash=([0-9a-f]{32})/i.exec(frag);
  return m ? m[1].toLowerCase() : '';
}

export function canHandle(input: string): boolean {
  return parseHash(input) !== '';
}

/**
 * 歌单链接：`www.kugou.com/yy/special/single/<id>.html`、`m.kugou.com/plist/list/<id>`、
 * `?specialid=`，或裸数字。
 *
 * 不认 `album/single/<albumid>.html`：那是专辑，id 与歌单不在一个命名空间。
 */
export function parsePlaylistId(input: string): string {
  const bare = bareNumericId(input);
  if (bare) return bare;
  let u: URL;
  try {
    u = new URL((input || '').trim());
  } catch {
    return '';
  }
  if (!/(^|\.)kugou\.com$/i.test(u.hostname)) return '';
  if (/\/album\//i.test(u.pathname)) return '';
  const fromQuery = u.searchParams.get('specialid') || u.searchParams.get('plistid') || '';
  if (/^\d+$/.test(fromQuery)) return fromQuery;
  const m = /\/(?:special\/single|plist\/list)\/(\d+)/i.exec(u.pathname);
  return m ? m[1] : '';
}

/** 单页上限：实测 `pagesize=100` 一次能返回整单（51 首）。 */
export const PLAYLIST_PAGE = 100;

const SPECIAL_INFO = 'https://mobiles.kugou.com/api/v3/special/info';
const SPECIAL_SONG = 'https://mobiles.kugou.com/api/v3/special/song';
const ALBUM_INFO = 'https://mobiles.kugou.com/api/v3/album/info';
const ALBUM_SONG = 'https://mobiles.kugou.com/api/v3/album/song';

/** 酷狗把「歌手 - 歌名」放在一个 `filename` 字段里，没有独立的 songname/singername。 */
function splitFilename(filename: string): { title: string; author: string } {
  const at = filename.lastIndexOf(' - ');
  if (at <= 0) return { title: filename.trim(), author: '' };
  return { title: filename.slice(at + 3).trim(), author: filename.slice(0, at).trim() };
}

/**
 * 歌单与专辑的曲目项形状完全一致（`hash` / `filename` / `duration` 秒），
 * 所以映射只写一份——两边各自抄一遍迟早会在「时长单位」或「hash 大小写」上分叉。
 */
function toTracks(raws: unknown[]): AlbumTrack[] {
  return (raws as any[]).map((song) => {
    const hash = String(song?.hash || '').toLowerCase();
    const { title, author } = splitFilename(String(song?.filename || ''));
    return {
      id: hash,
      title,
      author,
      url: SONG_PAGE + hash,
      duration_ms: Number(song?.duration || 0) ? Number(song.duration) * 1000 : null,
    };
  }).filter((t: AlbumTrack) => t.id);
}

/** 封面统一：`{size}` 占位换成 240，`http:` 提成 `https:`（酷狗仍在下发 http 图）。 */
function coverUrl(imgurl: string): string {
  return String(imgurl || '').replace('{size}', '240').replace(/^http:/i, 'https:');
}

/**
 * 歌单曲目（2026-11-11 实测，匿名可用）：
 *   `special/info?specialid=` → `specialname` / `nickname` / `songcount` / `imgurl`（带 `{size}` 占位）
 *   `special/song?specialid=&page=&pagesize=` → `data.total` + `data.info[]`
 * 每项有 `hash`（下载 key）/ `filename` / `duration`（秒）/ `album_id`。
 * 不存在的 id 不是报错，而是 `total:0 + info:[]`——按空歌单处理，别冒充成功。
 */
export async function playlistTracks(
  input: string, deps: { fetch?: typeof fetch } = {},
): Promise<AlbumInfo> {
  const id = parsePlaylistId(input);
  if (!id) throw new VdlError('bad_input', `识别不出酷狗歌单 ID: ${input}`);
  const doFetch = deps.fetch || fetch;

  const meta = await json(`${SPECIAL_INFO}?specialid=${id}&format=json`, doFetch);
  const info = meta?.data || {};

  const collected = await collectPages({
    pageSize: PLAYLIST_PAGE,
    keyOf: (song: any) => String(song?.hash || '').toLowerCase(),
    fetchPage: async (cursor, size) => {
      const page = await json(
        `${SPECIAL_SONG}?specialid=${id}&page=${Math.floor(cursor / size) + 1}&pagesize=${size}&format=json`,
        doFetch,
      );
      return { raws: Array.isArray(page?.data?.info) ? page.data.info : [], total: page?.data?.total };
    },
  });

  const tracks = toTracks(collected.raws);

  if (!tracks.length) {
    const declared = Number(info.songcount || 0);
    // 酷狗没有登录态可用，这里不能照抄别处的「登录后重试」
    emptyCollection({
      id,
      declared,
      blockedHint: `接口声明 ${declared} 首但没有给出曲目：可能整单下架或地区限制`,
    });
  }

  return {
    id,
    kind: 'playlist',
    title: String(info.specialname || `酷狗歌单 ${id}`),
    cover: coverUrl(info.imgurl),
    tracks,
    warnings: collected.warnings,
  };
}

/**
 * 专辑链接：`www.kugou.com/yy/album/single/<id>.html`、`?albumid=`，或裸数字。
 *
 * 与歌单 id 是**两个命名空间**（都是纯数字），所以裸数字只在显式 `--album` 时才有意义；
 * 链接里带 `/special/` 或 `/plist/` 的一律不当专辑，否则会把整张歌单当成一张专辑。
 */
export function parseAlbumId(input: string): string {
  const bare = bareNumericId(input);
  if (bare) return bare;
  let u: URL;
  try {
    u = new URL((input || '').trim());
  } catch {
    return '';
  }
  if (!/(^|\.)kugou\.com$/i.test(u.hostname)) return '';
  if (/\/(?:special|plist)\//i.test(u.pathname)) return '';
  const fromQuery = u.searchParams.get('albumid') || '';
  if (/^\d+$/.test(fromQuery)) return fromQuery;
  const m = /\/(?:yy\/)?album\/(?:single\/)?(\d+)(?:\.html)?/i.exec(u.pathname);
  return m ? m[1] : '';
}

/**
 * 专辑曲目（2026-11-16 实测，匿名可用）：
 *   `album/info?albumid=` → `albumname` / `singername` / `imgurl`（带 `{size}` 占位）
 *   `album/song?albumid=&page=&pagesize=` → `data.total` + `data.info[]`（字段与歌单项完全一致）
 *
 * **不要拿 `album/info` 的 `songcount` 当总数**：实测专辑 958909（十一月的萧邦）回 `songcount: 0`，
 * 而 `album/song` 的 `total` 是 12。总数一律以曲目接口为准（`collectPages` 的 `declared`）。
 */
export async function albumTracks(
  input: string, deps: { fetch?: typeof fetch } = {},
): Promise<AlbumInfo> {
  const id = parseAlbumId(input);
  if (!id) throw new VdlError('bad_input', `识别不出酷狗专辑 ID（歌单请用 --playlist）: ${input}`);
  const doFetch = deps.fetch || fetch;

  const meta = await json(`${ALBUM_INFO}?albumid=${id}&format=json`, doFetch);
  const info = meta?.data || {};

  const collected = await collectPages({
    pageSize: PLAYLIST_PAGE,
    keyOf: (song: any) => String(song?.hash || '').toLowerCase(),
    fetchPage: async (cursor, size) => {
      const page = await json(
        `${ALBUM_SONG}?albumid=${id}&page=${Math.floor(cursor / size) + 1}&pagesize=${size}&format=json`,
        doFetch,
      );
      return { raws: Array.isArray(page?.data?.info) ? page.data.info : [], total: page?.data?.total };
    },
  });

  const tracks = toTracks(collected.raws);
  if (!tracks.length) {
    emptyCollection({
      id,
      label: '专辑',
      declared: collected.declared,
      blockedHint: `接口声明 ${collected.declared} 首但没有给出曲目：可能整张下架或地区限制`,
    });
  }

  const title = String(info.albumname || '') || `酷狗专辑 ${id}`;
  const singer = String(info.singername || '').trim();
  return {
    id,
    kind: 'album',
    // 专辑名里常带「歌手 + 专辑」两层信息，标题只放专辑名，歌手留给曲目的 author
    title: singer ? `${title}（${singer}）` : title,
    cover: coverUrl(info.imgurl),
    tracks,
    warnings: collected.warnings,
  };
}

function headers(): Record<string, string> {
  return { Referer: REFERER, Accept: 'application/json, text/plain, */*' };
}

async function json(url: string, doFetch?: typeof fetch): Promise<any> {
  const res = await request(url, { headers: headers(), doFetch });
  if (!res.ok) throw new VdlError(`http_${res.status}`, `酷狗接口 HTTP ${res.status}`, httpHint(res.status));
  return res.json();
}

function trackerKey(hash: string): string {
  return createHash('md5').update(hash + 'kgcloud').digest('hex');
}

async function probeAudio(url: string): Promise<{ ok: boolean; size: number; reason: string }> {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Referer: REFERER, Range: 'bytes=0-15' },
    });
    if (res.status !== 200 && res.status !== 206) return { ok: false, size: 0, reason: `HTTP ${res.status}` };
    const type = String(res.headers.get('content-type') || '').toLowerCase();
    const total = Number(/[/](\d+)\s*$/.exec(String(res.headers.get('content-range') || ''))?.[1] || 0);
    await res.body?.cancel();
    if (/text\/html|application\/json/.test(type)) return { ok: false, size: 0, reason: `不是音频（${type}）` };
    return { ok: true, size: total || Number(res.headers.get('content-length') || 0), reason: '' };
  } catch (err) {
    return { ok: false, size: 0, reason: (err as Error).message };
  }
}

async function trackerCdn(hash: string): Promise<{ url: string; ext: string; bitrate: number; size: number } | null> {
  try {
    const data = await json(`${TRACKER}${hash}&key=${trackerKey(hash)}`);
    if (Number(data?.status) !== 1 || !data?.url) return null;
    const ext = String(data.extName || /\.(flac|mp3)(?:[?#]|$)/i.exec(data.url)?.[1] || '').toLowerCase();
    const rate = Number(data.bitRate || 0);
    const bitrate = rate > 0 && rate < 10000 ? rate * 1000 : rate;
    return { url: String(data.url), ext, bitrate, size: Number(data.fileSize || 0) };
  } catch {
    return null;
  }
}

type QualityResult = {
  /** ok=查到了这首曲；notfound=搜索没命中；failed=搜索接口本身失败（原因未知） */
  status: 'ok' | 'notfound' | 'failed';
  sq?: { hash: string; size: number };
  hq?: { hash: string; size: number };
  /** 平台把 320K/无损标成付费（pay_type≠0）。这是接口给的**证据**，不是我们的推断。 */
  paid: boolean;
};

async function searchQualities(title: string, artist: string, hash: string): Promise<QualityResult> {
  if (!title) return { status: 'notfound', paid: false };
  try {
    const data = await json(`${SEARCH}${encodeURIComponent(`${title} ${artist}`.trim())}&page=1&pagesize=20`);
    const list: any[] = data?.data?.info || [];
    const hit = list.find((one) => String(one?.hash || '').toLowerCase() === hash);
    if (!hit) return { status: 'notfound', paid: false };
    const out: QualityResult = { status: 'ok', paid: false };
    const paySq = Number(hit.pay_type_sq || 0);
    const pay320 = Number(hit.pay_type_320 || hit['pay_type320'] || 0);
    out.paid = paySq !== 0 || pay320 !== 0;
    const sq = String(hit.sqhash || '').toLowerCase();
    const hq = String(hit['320hash'] || '').toLowerCase();
    if (/^[0-9a-f]{32}$/.test(sq) && paySq === 0) {
      out.sq = { hash: sq, size: Number(hit.sqfilesize || 0) };
    }
    if (/^[0-9a-f]{32}$/.test(hq) && pay320 === 0) {
      out.hq = { hash: hq, size: Number(hit['320filesize'] || 0) };
    }
    return out;
  } catch {
    // 搜索只是补档位，失败不致命；但要如实说「取不到」而不是「没放行」
    return { status: 'failed', paid: false };
  }
}

async function probeKugouImpl(input: string): Promise<ProbeResult> {
  const hash = parseHash(input);
  if (!hash) throw new VdlError('bad_input', `识别不出酷狗 hash: ${input}`);
  urlCache().clear();

  let info: any = null;
  try {
    info = await json(SONG_INFO + hash);
  } catch (err) {
    throw new VdlError('network', `酷狗接口失败：${(err as Error).message}`);
  }
  if (!info || (info.errcode && Number(info.errcode) !== 0) || (!info.songName && !info.fileName)) {
    throw new VdlError('not_found', `查不到这首曲子（hash=${hash.slice(0, 8)}…）`);
  }

  const title = String(info.songName || info.fileName || '').trim();
  const artist = String(info.author_name || info.singerName || info.choricSinger || '').trim();
  const album = String(info.albumName || info.album_name || '').trim();
  const cover = String(info.album_img || '')
    .replace('{size}', '500').replace(/^http:/i, 'https:');

  const warnings: string[] = [];
  const candidates: Candidate[] = [];

  const quality = await searchQualities(title, artist, hash);
  if (quality.sq) {
    const got = await trackerCdn(quality.sq.hash);
    if (got && got.ext && got.ext !== 'flac') warnings.push(`SQ 返回 ${got.ext}，已跳过该无损档`);
    else if (got) candidates.push({ id: 'kg-flac', url: got.url, ext: 'flac', bitrate: got.bitrate, size: got.size || quality.sq.size, source: 'trackercdn SQ' });
    else warnings.push('SQ(FLAC) 取址失败，已跳过');
  }
  if (quality.hq) {
    const got = await trackerCdn(quality.hq.hash);
    if (got && got.bitrate > 0 && got.bitrate < 304000) warnings.push(`320K 档实际仅 ${Math.round(got.bitrate / 1000)}K，已跳过`);
    else if (got) candidates.push({ id: 'kg-320', url: got.url, ext: got.ext === 'flac' ? 'flac' : 'mp3', bitrate: got.bitrate, size: got.size || quality.hq.size, source: 'trackercdn 320' });
  }
  // 三种情况必须分开说：取不到档位信息 / 搜不到这首 / 平台明确标了付费。
  // 旧实现把它们全写成「未放行（付费曲或账号未登录），只提供公开试听档」——
  // 既冤枉了正常可下载的公开档（那通常是整首 128kbps，不是片段），也把猜测当结论。
  if (!quality.sq && !quality.hq) {
    if (quality.status === 'failed') {
      warnings.push('档位信息获取失败（搜索接口异常），本次只尝试公开档——不代表没有 320K/无损');
    } else if (quality.status === 'notfound') {
      warnings.push('搜索结果里没有这首曲，本次只尝试公开档——不代表没有 320K/无损');
    } else if (quality.paid) {
      warnings.push('320K/无损 未放行（接口标记为付费：pay_type≠0），本次只尝试公开档');
    } else {
      warnings.push('320K/无损 本次没有拿到地址，只尝试公开档');
    }
  }

  const plain = String(info.url || '').trim();
  if (plain) {
    candidates.push({
      id: 'kg-128', url: plain, ext: String(info.extName || 'mp3').toLowerCase(),
      bitrate: Number(info.bitRate || 0) * 1000, size: Number(info.fileSize || 0), source: 'getSongInfo',
    });
  } else if (String(info.error || '').trim()) {
    // 平台自己说了原因就照原话带出来（2026-11-16 实测付费曲回 `需要付费`，且 url 为空、timeLength=0）。
    // 不推断「会员/地区」，只转述接口，避免把猜测写成结论。
    warnings.push(`平台没给公开档地址，原话：${String(info.error).trim()}`);
  }

  const formats: Format[] = [];
  for (const cand of candidates) {
    const probe = await probeAudio(cand.url);
    if (!probe.ok) {
      warnings.push(`候选地址（${cand.source}）不可用：${probe.reason}`);
      continue;
    }
    urlCache().set(cand.id, { url: cand.url, ext: cand.ext, expected: probe.size });
    const kbps = Math.round(cand.bitrate / 1000);
    formats.push(format({
      id: cand.id,
      label: cand.ext === 'flac' ? 'FLAC 无损' : kbps > 0 ? `${kbps}kbps` : '码率未标注',
      ext: cand.ext,
      acodec: cand.ext,
      bytes: probe.size || cand.size || null,
      bitrate: cand.bitrate || null,
    }));
  }

  if (!formats.length) {
    // 本引擎没有登录能力，不该把用户指向「登录」；也不断言是会员/付费/地区，
    // 但平台回了原话就带上（否则用户只看到「没有地址」，无从判断是接口坏了还是这曲子受限）
    const platReason = String(info.error || '').trim();
    throw new VdlError('filtered',
      `「${title || hash.slice(0, 8)}」没有可下载的音频地址${platReason ? `（平台原话：${platReason}）` : ''}`,
      '酷狗公开通道对受限曲目只给封面与信息；本引擎不做 .kgm 解密、不伪造会员，也不支持登录');
  }
  formats[0].recommended = true;
  infoState().lastInfo = { title, artist, album, cover };

  const media: Media = {
    id: hash,
    title: title || `kugou_${hash.slice(0, 8)}`,
    author: artist,
    duration_ms: Number(info.timeLength || 0) ? Number(info.timeLength) * 1000 : null,
    thumbnail: cover,
    source_url: SONG_PAGE + hash,
    platform: 'kugou',
    parts: [],
  };
  return { schema: 2, ok: true, platform: 'kugou', engine: 'kugou-web', media, formats, warnings, error: null };
}

async function getKugouImpl(
  input: string, formatId: string | null, outDir: string,
  opts: { dirTemplate?: string; fileTemplate?: string; metadata?: boolean; force?: boolean } = {},
) {
  const probe = await probeKugou(input);
  // 显式点名了档位就不能换：静默换档会让用户以为拿到的是 320K/无损
  const wanted = (formatId || '').trim();
  let fmt: Format | undefined;
  if (wanted) {
    fmt = probe.formats.find((f) => f.id === wanted);
    if (!fmt || !fmt.available) {
      const usable = probe.formats.filter((f) => f.available).map((f) => f.id).join('、') || '无';
      throw new VdlError('no_stream', `档位不可用：${wanted}（${fmt?.reason || '该曲没有这个档位'}）`,
        `可用档位：${usable}——不会自动换成别的档`);
    }
  } else {
    fmt = probe.formats.find((f) => f.recommended && f.available) ||
      probe.formats.find((f) => f.available);
  }
  if (!fmt) throw new VdlError('no_stream', '没有可用档位');
  const cached = urlCache().get(fmt.id);
  if (!cached) throw new VdlError('no_stream', '该档位没有可用地址');
  const info = infoState().lastInfo!;

  const nameBase = info.title
    ? (info.artist ? `${info.artist} - ${info.title}` : info.title)
    : probe.media!.id.slice(0, 8);
  const qualityTag = fmt.label === '码率未标注' ? fmt.id : fmt.label;
  const kugouVars = {
    platform: 'kugou', author: info.artist || probe.media!.author, title: info.title || probe.media!.title,
    id: probe.media!.id, album: info.album || '', format: qualityTag,
  };
  const targetDir = resolveTemplateDir(outDir, opts.dirTemplate, kugouVars);
  const stem = resolveTemplateStem(
    opts.fileTemplate,
    kugouVars,
    `${safeName(nameBase)}_${safeName(qualityTag, 16, fmt.id)}`,
  );
  const { dest, reuse } = reserveMediaDestination({
    platform: 'kugou', sourceId: probe.media!.id, actualFormat: fmt.id, kind: 'audio', outDir,
  }, join(targetDir, `${stem}.${cached.ext}`), opts.force, false);
  const part = mediaPartPath(dest, probe.media!.id, fmt.id, false, opts.force);
  const saveMeta = () => (opts.metadata ? saveMetadataArtifact(
    dest.replace(/\.\w+$/, ''),
    buildMediaMetadata({
      platform: 'kugou', sourceId: probe.media!.id, url: probe.media!.source_url,
      title: info.title || probe.media!.title, author: info.artist || probe.media!.author,
      album: info.album || null, durationMs: probe.media!.duration_ms,
      thumbnail: info.cover || probe.media!.thumbnail, actualFormat: audioFormat(fmt),
    }) as unknown as Record<string, unknown>,
    { archive: { outDir, platform: 'kugou', sourceId: probe.media!.id, force: opts.force } },
  ).path : null);
  const itemMeta = { title: info.title || probe.media!.title, author: info.artist || probe.media!.author, sourceUrl: probe.media!.source_url };
  try {
  if (reuse) {
    await verifyFlacFile(dest, fmt.ext);
    const metadataFile = saveMeta();
    return {
      source: mediaSource(probe, fmt, 'audio'), path: dest, bytes: statSync(dest).size, skipped: true,
      actualFormat: audioFormat(fmt), warnings: [],
      ...(metadataFile ? { metadataFile } : {}),
      itemMeta,
    };
  }

  const actual = await streamToFile(cached.url, part, REFERER);
  if (actual < 100 * 1024) {
    unlinkSync(part);
    throw new VdlError('bad_payload', '文件过小，多半是试听片段或错误页');
  }
  // 探测时 Range 已经知道总字节，下载只到一部分就是截断。.part 保留可续传。
  if (cached.expected > 0 && actual < cached.expected * 0.95) {
    throw new VdlError('incomplete_media',
      `只拿到 ${actual} 字节，探测到的整首约 ${cached.expected} 字节`,
      '可能被截断：重试续传，或换档位再试');
  }
  await verifyFlacFile(part, fmt.ext, true);
  const warnings = await tagAudio({
    dest, part, title: info.title, artist: info.artist, album: info.album,
    coverUrl: info.cover, referer: REFERER,
  });
  const metadataFile = saveMeta();
  return {
    source: mediaSource(probe, fmt, 'audio'), path: dest, bytes: statSync(dest).size, skipped: false,
    actualFormat: audioFormat(fmt), warnings,
    ...(metadataFile ? { metadataFile } : {}),
    itemMeta,
  };
  } finally {
    releaseDest(dest);
    if (opts.force) rmSync(part, { force: true });
  }
}

export const probeKugou = scopedOperation(probeKugouImpl);

export const getKugou = scopedOperation(getKugouImpl);
