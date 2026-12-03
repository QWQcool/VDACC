import { createHash } from 'node:crypto';
import { request } from '../core/http';
import { format, type BiliChapter, type BiliSubtitleTrack, type ProbeResult, type SubtitleStatus } from '../core/types';

const REFERER = 'https://www.bilibili.com/';

export interface SubtitleTarget {
  bvid?: string;
  aid?: number;
  cid?: number;
  epId?: string;
  durationMs: number;
}

export type PlayerApi = (path: string, referer: string) => Promise<any>;
type Track = BiliSubtitleTrack & { url: string };
export interface PlayerInfo {
  tracks: Track[];
  failure?: SubtitleResult;
  chapters: BiliChapter[];
  chapterReason?: string;
  chapterQueryFailed?: boolean;
}
type Cue = { from: number; to: number; content: string };

export interface SubtitleResult {
  srtStatus: SubtitleStatus;
  srtCid: number | null;
  srt: string | null;
  srtCount: number;
  srtLang: string | null;
  srtReason: string | null;
}

export function noSubtitle(cid?: number): SubtitleResult {
  return {
    srtStatus: 'not_requested', srtCid: cid || null,
    srt: null, srtCount: 0, srtLang: null, srtReason: null,
  };
}

/** 优先人工中文、其它人工、AI 中文、其它 AI。同级按平台顺序，坏轨可以继续试下一条。 */
function priority(lan: string): number {
  if (/^ai-/i.test(lan)) return /^ai-zh/i.test(lan) ? 2 : 3;
  return /^zh/i.test(lan) ? 0 : 1;
}

export function pickSubtitle<T extends { lan: string }>(tracks: T[]): T | undefined {
  return [...tracks].sort((a, b) => priority(a.lan) - priority(b.lan))[0];
}

/** 普通稿必须能确认 CID。番剧若缺 CID，可用明确对应的 ep_id；返回的其他标识也不能矛盾。 */
function matchesTarget(target: SubtitleTarget, data: any): boolean {
  if (target.aid && data?.aid && Number(data.aid) !== target.aid) return false;
  if (target.bvid && data?.bvid && data.bvid !== target.bvid) return false;
  if (target.epId && data?.ep_id && String(data.ep_id) !== target.epId) return false;
  if (target.cid && data?.cid) return Number(data.cid) === target.cid;
  return !!target.epId && String(data?.ep_id) === target.epId;
}

/** 章节只来自当前 P 的播放器。缺结束时间时按下一章或片长闭合，绝不拿分 P 标题拼章节。 */
function parseChapters(rows: unknown, durationMs: number): BiliChapter[] {
  if (!Array.isArray(rows)) return [];
  const points = rows.map(row => ({
    title: String(row?.content || row?.title || '').trim(),
    startMs: row?.from == null ? NaN : Math.round(Number(row.from) * 1000),
    endMs: Math.round(Number(row?.to) * 1000),
  })).filter(p => p.title && Number.isSafeInteger(p.startMs) && p.startMs >= 0
    && (!durationMs || p.startMs < durationMs)).sort((a, b) => a.startMs - b.startMs);
  const chapters: BiliChapter[] = [];
  for (const [index, point] of points.entries()) {
    const limit = points[index + 1]?.startMs ?? (durationMs || Infinity);
    const endMs = Math.min(limit, point.endMs > point.startMs ? point.endMs : limit);
    if (Number.isSafeInteger(endMs) && endMs > point.startMs) chapters.push({ ...point, endMs });
  }
  return chapters;
}

/** 字幕和章节共用一次身份核验。零轨时仍可有章节，只有明确的空数组才归为零轨。 */
export async function readPlayer(target: SubtitleTarget, api: PlayerApi, retryEmpty = true): Promise<PlayerInfo> {
  const empty = noSubtitle(target.cid);
  const failed = (srtStatus: SubtitleStatus, srtReason: string): PlayerInfo => ({
    tracks: [], failure: { ...empty, srtStatus, srtReason },
    chapters: [], chapterReason: srtReason, chapterQueryFailed: true,
  });
  if (!target.epId && !(target.aid && target.cid)) {
    return failed('identity_mismatch', '稿件缺少 aid 或 CID，无法确认字幕归属');
  }
  const params: Record<string, string | number> = target.epId
    ? { ep_id: target.epId } : { aid: target.aid!, cid: target.cid! };
  let result = failed('request_failed', '字幕列表请求失败，稍后可重取');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const data = await api('/x/player/wbi/v2?' + await signedQuery(params), REFERER);
      if (!matchesTarget(target, data)) {
        return failed('identity_mismatch', '播放器返回的稿件或分集标识与请求不符，未保存字幕');
      }
      const chapters = parseChapters(data.view_points, target.durationMs);
      const info: PlayerInfo = { tracks: [], chapters };
      if (!chapters.length) info.chapterReason = '平台未提供可用章节';
      const rows = data?.subtitle?.subtitles;
      const needsLogin = [data.need_login_subtitle, data.subtitle?.need_login_subtitle]
        .some(value => value === true || value === 1 || value === '1');
      if (needsLogin && (!Array.isArray(rows) || !rows.some(row => row?.subtitle_url))) {
        info.failure = { ...empty, srtStatus: 'login_required', srtReason: '平台提示需要登录才能查看字幕，请登录 B 站后重试' };
        return info;
      }
      if (!Array.isArray(rows)) {
        info.failure = { ...empty, srtStatus: 'invalid_content', srtReason: '平台未返回有效字幕列表' };
        return info;
      }
      for (const row of rows) {
        const lang = String(row?.lan || '').trim();
        const url = String(row?.subtitle_url || '').trim();
        if (!lang || !url) continue;
        info.tracks.push({ lang, label: String(row.lan_doc || lang), ai: /^ai-/i.test(lang), url });
      }
      if (info.tracks.length) {
        info.tracks.sort((a, b) => priority(a.lang) - priority(b.lang));
        return info;
      }
      info.failure = rows.length
        ? { ...empty, srtStatus: 'invalid_content', srtReason: '字幕轨缺少语言或可下载地址' }
        : { ...empty, srtStatus: 'no_tracks', srtReason: '平台返回的字幕列表为空，可登录 B 站后复查当前分 P' };
      if (rows.length || !retryEmpty) return info;
      result = info;
    } catch (err) {
      const code = (err as { code?: string })?.code;
      const detail = code && /^(http_\d+|api_error|not_found)$/.test(code) ? `（${code}）` : '';
      if (!result.chapters.length) result = failed('request_failed', `播放器请求失败${detail}，稍后可重取`);
    }
    if (!attempt) await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return result;
}

/** 只公开语言和章节，临时正文地址仅在本次请求中使用。 */
export async function inspectPlayer(probe: ProbeResult, target: SubtitleTarget, api: PlayerApi) {
  const info = await readPlayer(target, api, false);
  const media = probe.media!;
  media.subtitleTracks = info.tracks.map(({ lang, label, ai }) => ({ lang, label, ai }));
  media.subtitleStatus = info.failure?.srtStatus || 'available';
  media.subtitleReason = info.failure?.srtReason || undefined;
  media.chapters = info.chapters;
  media.chapterReason = info.chapterReason;
  if (info.tracks.length) probe.formats.push(format({ id: 'subtitle', label: '仅字幕', ext: 'srt' }));
  return probe;
}

/** 防止语言码进入路径时与其它语言重名。平台常用语言码保持原样。 */
export function subtitleSuffix(language?: string): string {
  return language ? '.' + encodeURIComponent(language).replace(/\./g, '%2E') + '.srt' : '.srt';
}

/** 丢弃空行、倒序或无时间的条目，防止只有序号和时间码的文件被计为成功。 */
function parseCues(body: unknown): Cue[] {
  if (!Array.isArray(body)) return [];
  const lines: Cue[] = [];
  for (const row of body) {
    if (row?.from == null || row?.to == null || typeof row.content !== 'string') continue;
    const from = Number(row.from), to = Number(row.to);
    const content = row.content.trim();
    if (content && Number.isFinite(from) && Number.isFinite(to) && from >= 0 && to > from) {
      lines.push({ from, to, content });
    }
  }
  return lines.sort((a, b) => a.from - b.from);
}

/** 下载和端上发布共用校验。写盘失败与轨道无关，此时换语言没有帮助。 */
export async function saveBiliSubtitle(
  target: SubtitleTarget, api: PlayerApi, publish: (text: string) => Promise<string>,
  language?: string, player?: PlayerInfo,
): Promise<SubtitleResult> {
  const info = player || await readPlayer(target, api);
  if (info.failure) return info.failure;
  const tracks = language ? info.tracks.filter(track => track.lang === language) : info.tracks;
  if (!tracks.length) return {
    ...noSubtitle(target.cid), srtStatus: 'language_unavailable',
    srtReason: `没有指定字幕轨 ${language}，可用语言：${info.tracks.map(t => t.lang).join('、')}`,
  };
  let firstFailure: SubtitleResult | undefined;
  for (const track of tracks) {
    const result = { ...noSubtitle(target.cid), srtLang: track.lang };
    const fail = (srtStatus: SubtitleStatus, srtReason: string) => ({ ...result, srtStatus, srtReason });
    let response: Response;
    try {
      const url = new URL(track.url, REFERER);
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('invalid subtitle URL');
      response = await request(url.href, { headers: { Referer: REFERER } });
    } catch {
      firstFailure ??= fail('request_failed', '字幕正文请求失败，稍后可重取');
      continue;
    }
    if (!response.ok) {
      firstFailure ??= fail('request_failed', `字幕正文 HTTP ${response.status}`);
      continue;
    }
    const json = await response.json().catch(() => null) as { body?: unknown } | null;
    const lines = parseCues(json?.body);
    if (!lines.length) {
      firstFailure ??= fail('invalid_content', '字幕正文为空或格式无效');
      continue;
    }
    const fits = subtitleFits(lines, target.durationMs);
    if (!fits.ok) {
      firstFailure ??= fail('invalid_timeline', `平台返回的字幕与本视频对不上：${fits.reason}`);
      continue;
    }
    try {
      const srt = await publish(toSrt(lines));
      return { ...result, srtStatus: 'saved', srt, srtCount: lines.length };
    } catch {
      return fail('write_failed', '字幕写入失败，请检查输出目录与可用空间');
    }
  }
  return firstFailure!;
}

/** 两端共用播放器的公开字幕查询格式。取不到参数就明确失败，避免退回会串稿的旧接口。 */
const MIXIN_KEY_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61,
  26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];
async function signedQuery(params: Record<string, string | number>): Promise<string> {
  const all: Record<string, string> = {
    ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])),
    wts: String(Math.floor(Date.now() / 1000)),
  };
  const query = Object.keys(all).sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(all[k].replace(/[!'()*]/g, ''))}`)
    .join('&');
  // nav 的页面参数公开可读，匿名访问时外层 code 也可能非零。缺字段就报查询失败。
  const response = await request('https://api.bilibili.com/x/web-interface/nav', { headers: { Referer: REFERER } });
  if (!response.ok) throw new Error('nav');
  const nav = await response.json() as any;
  const base = (u: string) => String(u).split('/').pop()!.split('.')[0];
  const images = nav?.data?.wbi_img;
  const raw = base(images?.img_url || '') + base(images?.sub_url || '');
  if (raw.length < 64) throw new Error('nav');
  const key = MIXIN_KEY_TAB.map((i) => raw[i]).join('').slice(0, 32);
  const wRid = createHash('md5').update(query + key).digest('hex');
  return `${query}&w_rid=${wRid}`;
}

// 时间轴只用于排除明显异常。同片长的错轨还要靠播放器返回的稿件和分 P 标识识别。
export function subtitleFits(
  body: Array<{ from: number; to: number; content?: string }>, durationMs: number,
): { ok: boolean; reason?: string } {
  if (!body.length) return { ok: false, reason: '字幕正文是空的' };
  if (!durationMs || durationMs < 5000) return { ok: true };
  const duration = durationMs / 1000;
  const last = body.reduce((end, line) => Math.max(end, line.to), 0);
  const tolerance = Math.max(8, duration * 0.02);
  if (last > duration + tolerance) {
    return { ok: false, reason: `字幕时间轴到 ${last.toFixed(0)}s，而视频只有 ${duration.toFixed(0)}s` };
  }
  if (duration >= 60 && last < duration / 2) {
    return { ok: false, reason: `字幕只覆盖到 ${last.toFixed(0)}s / ${duration.toFixed(0)}s，明显不完整` };
  }
  return { ok: true };
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/** 秒 → `HH:MM:SS,mmm`（SRT 用逗号，不是小数点）。 */
export function srtTime(sec: number): string {
  const ms = Math.max(0, Math.round(sec * 1000));
  return `${pad2(Math.floor(ms / 3600000))}:${pad2(Math.floor((ms % 3600000) / 60000))}:` +
    `${pad2(Math.floor((ms % 60000) / 1000))},${String(ms % 1000).padStart(3, '0')}`;
}

/** B站字幕 JSON（`body[].from/to/content`）→ SRT。正文里的换行原样保留。 */
export function toSrt(body: Array<{ from: number; to: number; content: string }>): string {
  return (body || []).map((line, i) =>
    `${i + 1}\n${srtTime(line.from)} --> ${srtTime(line.to)}\n` +
    `${String(line.content || '').replace(/\r/g, '')}\n`).join('\n');
}
