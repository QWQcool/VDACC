/**
 * 端上网易云引擎（M1 清单里的第二项）。
 *
 * 与桌面端 `ts/src/engines/netease.ts` 的关系：
 * - **probe 的判定规则逐条对齐**（四档全探、`available:false` + 真实 code、按字节判重、
 *   显式档位不静默降级、`need_login`/`filtered`/`no_stream`/`incomplete_media`）；
 * - **落盘不走同一段代码**：桌面用 `node:fs` + ffmpeg 打标签，端上只能走原生流式下载
 *   + `audiometa` 写标签。硬要共用就会出现「一端能用、另一端 import 到 node:fs 直接崩」。
 *
 */
import { request } from '../../../../ts/src/core/http';
import { VdlError } from '../../../../ts/src/core/errors';
import { loggedIn } from './account';
import { safeName } from '../../../../ts/src/core/naming';
import { audioFormat, type AudioFormat, type ProbeResult } from '../../../../ts/src/core/types';
import { collectNeteaseFormats, LEVELS, selectNeteaseFormat, type UrlEntry } from '../../../../ts/src/engines/netease_quality';
import { verifyStagedFlac } from './music-common';
import type { AlbumInfo, AlbumTrack } from '../../../../ts/src/core/album';
import { buildAudioTag, imageSize, type Cover } from './audiometa';
import { readHead, rewriteStaged, writeTextAndPublish } from './staging';
import { call } from '../shims/bridge';
import { startTransfer } from '../shims/transfer';

const API = 'https://music.163.com';

/** `song` 只给下载侧取专辑名/发行时间用，不进对外契约。 */
type ProbeBundle = { probe: ProbeResult; urls: Map<string, UrlEntry>; song: any };

/** 桌面端同一套链接解析：裸数字 / `?id=` / `#/song?id=` / `/song/<id>`。 */
export function extractSongId(input: string): string {
  const raw = (input || '').trim();
  if (/^\d+$/.test(raw)) return raw;
  try {
    const url = new URL(raw);
    const id = url.searchParams.get('id');
    if (id && /^\d+$/.test(id)) return id;
    if (/\/song\b/.test(url.hash)) {
      const q = new URLSearchParams(url.hash.split('?')[1] || '');
      const hid = q.get('id') || '';
      if (/^\d+$/.test(hid)) return hid;
      const hm = /\/song\/(\d+)/.exec(url.hash);
      if (hm) return hm[1];
    }
    const m = /\/song\/(\d+)/.exec(url.pathname);
    if (m) return m[1];
  } catch {
    return '';
  }
  return '';
}

function headers(): Record<string, string> {
  // UA 由 core/http 统一加；这里只补网易云要求的 Referer（不带给 `-460` 风控）
  return { Referer: `${API}/` };
}

/** 专辑链接与桌面端同一套解析：裸数字 / `/album?id=` / `/#/album?id=` / `/album/<id>`。 */
export function parseAlbumId(input: string): string {
  const raw = (input || '').trim();
  if (/^\d+$/.test(raw)) return raw;
  try {
    const u = new URL(raw);
    // 分享链接常是 `/#/album?id=123`：id 在 hash 里，search 是空的
    if (/\/album\b/.test(u.hash)) {
      const q = new URLSearchParams(u.hash.split('?')[1] || '');
      const id = q.get('id') || '';
      if (/^\d+$/.test(id)) return id;
    }
    // 只认 album 路径：`/song?id=` 里的 id 是歌曲，拿来当专辑会下错东西
    if (/\/album\b/.test(u.pathname)) {
      const id = u.searchParams.get('id') || '';
      if (/^\d+$/.test(id)) return id;
      const m = /\/album\/(\d+)/.exec(u.pathname);
      if (m) return m[1];
    }
    return '';
  } catch {
    return '';
  }
}

/**
 * 专辑曲目列表（端上）。
 *
 * 为什么整张列表一次取回、分批交给 `core/album.ts` 的 `planAlbum`：
 * 桌面端就是这么做的，端上再切一次会造成「同一张专辑两边首批曲目不同」。
 * cookie 仍由原生按 host 自动补（登录后无损专辑不会掉档）。
 */
export async function albumTracks(input: string): Promise<AlbumInfo> {
  const id = parseAlbumId(input);
  if (!id) throw new VdlError('bad_input', `识别不出网易云专辑 ID: ${input}`);
  const data = await apiJson(`/api/album/${id}`);
  const album = data?.album || {};
  const songs: any[] = album.songs || [];
  if (!songs.length) {
    throw new VdlError('not_found', `专辑里没有可下载的曲目（id=${id}）`,
      '可能是地区限制或接口限流，稍后重试');
  }
  return {
    id,
    title: String(album.name || `album_${id}`),
    cover: String(album.picUrl || ''),
    tracks: songs.map((s: any) => ({
      id: String(s.id || ''),
      title: String(s.name || ''),
      author: (s.artists || s.ar || []).map((a: any) => String(a.name || '')).filter(Boolean).join(' / '),
      url: `${API}/song?id=${s.id}`,
    })).filter((t: AlbumTrack) => t.id),
  };
}

/** 歌单链接与桌面端同一套解析：裸数字 / `/playlist?id=` / `#/playlist?id=` / `/m/playlist` / `/playlist/<id>`。 */
export function parsePlaylistId(input: string): string {
  const raw = (input || '').trim();
  if (/^\d+$/.test(raw)) return raw;
  try {
    const u = new URL(raw);
    const hay = `${u.pathname}${u.hash}`;
    if (!/\/playlist\b/i.test(hay)) return '';
    const fromQuery = u.searchParams.get('id') || '';
    if (/^\d+$/.test(fromQuery)) return fromQuery;
    const hashQuery = u.hash.includes('?') ? u.hash.slice(u.hash.indexOf('?') + 1) : '';
    const fromHash = new URLSearchParams(hashQuery).get('id') || '';
    if (/^\d+$/.test(fromHash)) return fromHash;
    const m = /\/playlist\/(\d+)/i.exec(hay);
    return m ? m[1] : '';
  } catch {
    return '';
  }
}

/** 单次 `song/detail` 的批量：与桌面端同一个数（实测 100 条正常返回）。 */
export const PLAYLIST_SONG_BATCH = 100;

/**
 * 歌单曲目（端上）。与桌面端同一套实测口径：
 * `playlist/detail?n=0` 只给元信息 + 全量 `trackIds`，曲目详情要另走 `song/detail`。
 * 端上串行发请求（手机网络下并行更容易被限流），结果按 trackIds 顺序还原。
 */
export async function playlistTracks(input: string): Promise<AlbumInfo> {
  const id = parsePlaylistId(input);
  if (!id) throw new VdlError('bad_input', `识别不出网易云歌单 ID: ${input}`);
  const warnings: string[] = [];

  const detail = await apiJson(`/api/v6/playlist/detail?id=${id}&n=0`);
  const playlist = detail?.playlist;
  if (!playlist) {
    const code = Number(detail?.code ?? 0);
    throw new VdlError(code === 404 ? 'not_found' : 'api_error',
      `没拿到歌单信息（id=${id}，code=${code || '无'}）`,
      '确认歌单是公开的；私密歌单需要先在电脑上登录，再重试');
  }

  const pickIds = (list: unknown): string[] => (Array.isArray(list) ? list : [])
    .map((x: any) => String(x?.id ?? x ?? ''))
    .filter((v: string) => /^\d+$/.test(v));

  let trackIds = pickIds(playlist.trackIds);
  const declared = Number(playlist.trackCount || 0);
  if (!trackIds.length && declared > 0) {
    const fallback = await apiJson(`/api/v6/playlist/detail?id=${id}`);
    const fp = fallback?.playlist || {};
    trackIds = pickIds(fp.trackIds);
    if (!trackIds.length) trackIds = pickIds(fp.tracks);
    if (trackIds.length) warnings.push('接口没有返回完整曲目 ID 列表，本次只列详情里的首屏曲目');
  }
  if (!trackIds.length) {
    throw new VdlError('not_found', `歌单里没有可下载的曲目（id=${id}）`,
      declared > 0
        ? `接口声明 ${declared} 首但没有给出曲目 ID：可能是私密歌单或地区限制`
        : '确认这个歌单不是空的');
  }
  if (declared > trackIds.length) {
    warnings.push(`接口声明 ${declared} 首，只给了 ${trackIds.length} 条曲目 ID，本次按实际拿到的列出`);
  }

  const songs: any[] = [];
  for (let i = 0; i < trackIds.length; i += PLAYLIST_SONG_BATCH) {
    const batch = trackIds.slice(i, i + PLAYLIST_SONG_BATCH);
    const data = await apiJson(`/api/song/detail/?ids=%5B${batch.join(',')}%5D`);
    const got: any[] = Array.isArray(data?.songs) ? data.songs : [];
    if (got.length < batch.length) {
      warnings.push(`第 ${i + 1}–${i + batch.length} 首里只拿到 ${got.length} 首详情`);
    }
    songs.push(...got);
  }

  const byId = new Map<string, any>();
  for (const song of songs) byId.set(String(song?.id ?? ''), song);
  const tracks: AlbumTrack[] = [];
  for (const tid of trackIds) {
    const song = byId.get(tid);
    if (!song) continue;
    tracks.push({
      id: tid,
      title: String(song.name || ''),
      author: (song.ar || song.artists || [])
        .map((a: any) => String(a.name || '')).filter(Boolean).join(' / '),
      url: `${API}/song?id=${tid}`,
    });
  }
  const missing = trackIds.length - tracks.length;
  if (missing > 0) warnings.push(`${missing} 首拿不到详情（多为下架或无版权），本地列表里不会有它们`);
  if (!tracks.length) {
    throw new VdlError('not_found', `歌单里的曲目都拿不到详情（id=${id}）`,
      '可能整单下架或地区限制；换一个歌单再试');
  }

  return {
    id,
    kind: 'playlist',
    title: String(playlist.name || `playlist_${id}`),
    cover: String(playlist.coverImgUrl || ''),
    tracks,
    warnings,
  };
}

async function apiJson(path: string): Promise<any> {
  const res = await request(API + path, { headers: headers(), timeoutMs: 15000 });
  if (!res.ok) throw new VdlError('network', `网易云接口 HTTP ${res.status}`, '稍后重试');
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    // 风控页是 HTML：解析失败要说「不是 JSON」，不能说成「下载失败」
    throw new VdlError('api_error', '网易云接口返回的不是 JSON（可能被风控）', '稍后重试');
  }
}

async function headSize(url: string): Promise<number> {
  try {
    // 6 秒够了：HEAD 只为拿字节数，拿不到会退回接口声明的 size（见下面的 `real || declared`）
    const res = await request(url, { method: 'HEAD', headers: headers(), timeoutMs: 6000 });
    const value = Number(res.headers.get('content-length') || 0);
    return value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

async function probeImpl(input: string): Promise<ProbeBundle> {
  const sid = extractSongId(input);
  if (!sid) throw new VdlError('bad_input', `识别不出歌曲 ID: ${input}`);
  const urls = new Map<string, UrlEntry>();

  const detail = await apiJson(`/api/song/detail/?id=${sid}&ids=%5B${sid}%5D`);
  const song = (detail.songs || [])[0];
  if (!song) throw new VdlError('not_found', `查不到这首歌（id=${sid}）`);

  // 端上四档并行，单档接口失败仍保留其它档。归类和显式选档与桌面共用。
  const replies = await Promise.all(LEVELS.map(async ([br]) => {
    const data = await apiJson(`/api/song/enhance/player/url?ids=%5B${sid}%5D&br=${br}`).catch(() => null);
    const item = data?.data?.[0];
    const real = Number(item?.code) === 200 && item?.url ? await headSize(item.url) : 0;
    return { item, real };
  }));
  const { formats, warnings, deniedCodes } = collectNeteaseFormats(replies, urls);
  const available = formats.filter(f => f.available);
  const signedIn = await loggedIn('netease');
  if (!available.length) {
    const suffix = deniedCodes.length ? `（code=${[...new Set(deniedCodes)].join('/')}）` : '';
    // 登录与否决定「下一步」该说什么：已登录还报「去登录」是把用户送进死胡同
    throw new VdlError('need_login', `没有可用的地址${signedIn ? '' : '（未登录）'}${suffix}`,
      signedIn
        ? '已登录但没有放行：该曲可能是付费单曲、地区受限或已下架；接口只给一个 code，不做猜测'
        : '该曲可能需要会员权益：在「设置 → 账号」里登录后再试');
  }
  warnings.unshift(signedIn
    ? '已登录，档位以账号实际权益为准'
    : '未登录，仅匿名可取的档位（无损/320K 通常需要对应权益；可在「设置 → 账号」登录）');
  const album = song.album || {};
  const artists = (song.artists || []).map((a: any) => a.name || '').filter(Boolean);
  const probe: ProbeResult = {
    schema: 2, ok: true, platform: 'netease', engine: 'netease-api-mobile',
    media: {
      id: String(sid),
      title: song.name || `netease_${sid}`,
      author: artists.join(' / '),
      duration_ms: Number(song.duration || 0) || null,
      thumbnail: String(album.picUrl || ''),
      source_url: `${API}/song?id=${sid}`,
      platform: 'netease', parts: [],
    },
    formats, warnings, error: null,
  };
  return { probe, urls, song };
}

export type NeteaseProbeExtras = {
  /** 详情接口给的整曲声明字节（用于下载后的完整性核对）。 */
  declared: number;
  ext: string;
  label: string;
};

/** 端上 probe：只返回契约形状，附带的地址表不外泄（下载时内部重新 probe）。 */
export async function probeNetease(input: string): Promise<ProbeResult> {
  const { probe } = await probeImpl(input);
  return probe;
}

export type NeteaseDownloadHooks = {
  onProgress?: (bytes: number, total: number) => void;
  onReady?: (jobId: string, resumeFrom: number) => void;
};

export type NeteaseDownloadResult = {
  path: string;
  bytes: number;
  name: string;
  label: string;
  actualFormat?: AudioFormat;
  resumeFrom: number;
  ms: number;
  lyricsFiles?: string[];
  warnings: string[];
};

export type NeteaseDownloadOptions = {
  lyricsOnly?: boolean;
  lyricsTranslate?: boolean;
};

/** 封面走网易云的 `?param=600y600`：服务端缩放，省一次端上解码，也避免内嵌 5MB 原图。 */
function coverUrl(raw: string): string {
  if (!raw) return '';
  const sep = raw.includes('?') ? '&' : '?';
  return `${raw}${sep}param=600y600`;
}

async function fetchCover(raw: string, warnings: string[]): Promise<Cover | null> {
  if (!raw) return null;
  try {
    const res = await request(coverUrl(raw), { headers: { Referer: `${API}/` }, timeoutMs: 15000 });
    if (!res.ok) {
      warnings.push(`封面 HTTP ${res.status}，已跳过封面`);
      return null;
    }
    const data = new Uint8Array(await res.arrayBuffer());
    if (!data.length) return null;
    if (data.length > 1.5 * 1024 * 1024) {
      warnings.push(`封面 ${(data.length / 1048576).toFixed(1)} MB 过大，已跳过`);
      return null;
    }
    const size = imageSize(data);
    if (!size.width || !size.height) {
      warnings.push('封面尺寸解析失败，已跳过封面');
      return null;
    }
    return { mime: size.mime, data, width: size.width, height: size.height, depth: 24 };
  } catch (error) {
    warnings.push(`取封面失败：${(error as Error).message}`);
    return null;
  }
}

/**
 * 下载一首歌：原生流式下到 staging → 写标签（+封面）→ publish → 歌词 sidecar。
 *
 * 三个必须如实的地方（对齐桌面端）：
 * 1. 显式点名档位就必须命中且可用，不许静默换成别的档；
 * 2. 实际字节 < 接口声明 60% 时报 `incomplete_media`（试听片段），不报完成；
 * 3. 写标签失败**不回滚音频**——保留完整音频 + 一条明确 warning，比丢文件好。
 */
export async function downloadNetease(
  input: string,
  formatId: string | null,
  hooks: NeteaseDownloadHooks = {},
  options: NeteaseDownloadOptions = {},
): Promise<NeteaseDownloadResult> {
  const started = Date.now();
  const warnings: string[] = [];

  // 仅取歌词（不探测/下载音频，会员曲也能取公开歌词）
  if (options.lyricsOnly) {
    const sid = extractSongId(input);
    if (!sid) throw new VdlError('bad_input', `识别不出歌曲 ID: ${input}`);
    const detail = await apiJson(`/api/song/detail/?id=${sid}&ids=%5B${sid}%5D`);
    const song = (detail.songs || [])[0];
    if (!song) throw new VdlError('not_found', `查不到这首歌（id=${sid}）`);
    const title = String(song.name || `netease_${sid}`);
    const stem = `${sid}_${safeName(title)}`;
    const lyric = await apiJson(`/api/song/lyric?id=${sid}&lv=1&kv=1&tv=-1`);
    const origText = String((lyric.lrc || {}).lyric || '').trim();
    if (!origText) {
      throw new VdlError('no_lyrics', '这首歌没有可用歌词（可能是纯音乐或平台未提供）');
    }
    const origSaved = await writeTextAndPublish(`${stem}.lrc`, `${origText}\n`);
    const lyricsFiles = [origSaved.path];
    let totalBytes = origSaved.bytes;
    if (options.lyricsTranslate) {
      const transText = String((lyric.tlyric || {}).lyric || '').trim();
      if (transText) {
        const transSaved = await writeTextAndPublish(`${stem}.zh.lrc`, `${transText}\n`);
        lyricsFiles.push(transSaved.path);
        totalBytes += transSaved.bytes;
      } else {
        warnings.push('这首歌没有翻译歌词，仅保存原词');
      }
    }
    return {
      path: origSaved.path,
      bytes: totalBytes,
      name: `${stem}.lrc`,
      label: '仅歌词',
      resumeFrom: 0,
      ms: Date.now() - started,
      lyricsFiles,
      warnings,
    };
  }

  const { probe, urls, song } = await probeImpl(input);

  const cached = selectNeteaseFormat(probe.formats, urls, formatId);
  const fmt = cached.format;
  const label = safeName(fmt.label, 14, fmt.id);
  const ext = fmt.ext;
  const name = `${probe.media!.id}_${safeName(probe.media!.title)}_${label}.${ext}`;

  const handle = await startTransfer({
    url: cached.url,
    name,
    referer: `${API}/`,
    // 关键：先停在 staging。标签要在文件落公共目录**之前**写进去，
    // 否则用户会看到「先出现无标签文件、再被替换」的一瞬，且 publish 会删掉 .part
    publish: false,
    onProgress: hooks.onProgress,
  });
  hooks.onReady?.(handle.jobId, handle.resumeFrom);

  const staged = await handle.done;
  const actual = staged.bytes;
  if (actual < 100 * 1024) {
    throw new VdlError('bad_payload', '文件过小，多半是试听片段或错误页');
  }
  if (cached.declared > 0 && actual < cached.declared * 0.6) {
    throw new VdlError('incomplete_media',
      `只拿到 ${actual} 字节，接口声明整曲约 ${cached.declared} 字节`,
      '可能是试听片段或下载被截断：确认账号权益后重试，或改用其它档位');
  }

  await verifyStagedFlac(name, ext);
  // 标签与封面
  try {
    const cover = await fetchCover(String(probe.media!.thumbnail || ''), warnings);
    // 年份 / 专辑名取详情接口的原值（桌面端同一口径：时间戳可能是秒或毫秒）
    const publishedAt = Number(song?.publishTime || 0);
    const year = publishedAt
      ? String(new Date(publishedAt > 1e11 ? publishedAt : publishedAt * 1000).getFullYear())
      : '';
    const head = await readHead(name, 512 * 1024);
    // 不要用 `head.truncated` 预判：readHead 只读前 512KB，**任何超过 512KB 的 flac 都会被截断**，
    // 于是真实的整曲无损档全被跳过写标签（36MB 的会员曲实测 format_tags 为空）。
    // 真正该问的是「元数据块链是否读完」——`buildFlacTag` 自己会判断并在读不全时给出 note。
    const plan = buildAudioTag(head.bytes, {
      title: probe.media!.title,
      artist: probe.media!.author,
      album: String(song?.album?.name || ''),
      year,
      cover,
    }, ext);
    if (plan.note) {
      warnings.push(plan.note);
    } else if (plan.prefix.length) {
      await rewriteStaged(name, plan.prefix, plan.skip);
    }
  } catch (error) {
    warnings.push(`写入标签失败，已保留音频：${(error as Error).message}`);
  }

  const published = await publishStaged(name);

  // 歌词单独落 .lrc（可选翻译歌词 .zh.lrc；歌词失败不影响音频）
  const lyricsFiles: string[] = [];
  try {
    const lyric = await apiJson(`/api/song/lyric?id=${probe.media!.id}&lv=1&kv=1&tv=-1`);
    const baseStem = name.replace(/\.\w+$/, '');
    const text = String((lyric.lrc || {}).lyric || '').trim();
    if (text) {
      const saved = await writeTextAndPublish(`${baseStem}.lrc`, `${text}\n`);
      lyricsFiles.push(saved.path);
    }
    if (options.lyricsTranslate) {
      const trans = String((lyric.tlyric || {}).lyric || '').trim();
      if (trans) {
        const savedTrans = await writeTextAndPublish(`${baseStem}.zh.lrc`, `${trans}\n`);
        lyricsFiles.push(savedTrans.path);
      } else {
        warnings.push('这首歌没有翻译歌词');
      }
    }
  } catch {
    // 歌词失败不影响音频（与桌面端同一条规矩）
  }

  return {
    path: published.path,
    bytes: published.bytes,
    name: published.name || name,
    label: fmt.label,
    actualFormat: audioFormat(fmt),
    resumeFrom: handle.resumeFrom,
    ms: Date.now() - started,
    ...(lyricsFiles.length ? { lyricsFiles } : {}),
    warnings,
  };
}

/** publish 单独包一层：失败要让上层看到「文件还在 staging」，不能报成功。 */
async function publishStaged(name: string): Promise<{ path: string; name: string; bytes: number }> {
  return call<{ path: string; name: string; bytes: number }>('fs.publish', { name }, { timeoutMs: 120_000 });
}
