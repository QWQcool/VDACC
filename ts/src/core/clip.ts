/**
 * 按时间段 / 章节切片与关键帧提取（仅桌面端使用，严禁被 Android 引擎引用）。
 *
 * 安全边界：
 * - 只接受已登记且经 `jailedPath` 锁死在输出目录内的媒体文件，拒绝符号链接、目录与空文件；
 * - 产物固定落盘 `<outDir>/_clips/`，并发写路径由 `reserveDest` / `releaseDest` 保护；
 * - 仅通过 argv 数组调用异步可取消的 `runFfmpeg`，不拼 shell 字符串。
 */
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { reserveDest, releaseDest } from './dest';
import { VdlError } from './errors';
import { ffmpegBin, runFfmpeg, type FfmpegResult } from './ffmpeg';
import { jailedPath } from './security';
import type { BiliChapter, DownloadArtifact } from './types';

export type ClipMode = 'clip' | 'frames' | 'contact_sheet';
export type ClipImageFormat = 'jpg' | 'png';

export const MAX_CLIP_DURATION_MS = 30 * 60 * 1000;
export const MAX_CLIP_PAD_MS = 120_000;
export const DEFAULT_FRAME_COUNT = 6;
export const MAX_FRAME_COUNT = 24;
export const DEFAULT_FRAME_WIDTH = 480;
export const MIN_FRAME_WIDTH = 120;
export const MAX_FRAME_WIDTH = 1920;
export const DEFAULT_CLIP_TIMEOUT_MS = 180_000;

const AUDIO_ONLY_EXTS = new Set(['m4a', 'mp3', 'flac', 'aac', 'wav', 'ogg', 'opus', 'wma']);
const VIDEO_COPY_EXTS = new Set(['mp4', 'mkv', 'mov', 'webm', 'm4v', 'ts']);
const FASTSTART_EXTS = new Set(['mp4', 'm4a', 'mov', 'm4v']);

export interface ClipWindowInput {
  from_ms?: unknown;
  to_ms?: unknown;
  fromMs?: unknown;
  toMs?: unknown;
  start?: unknown;
  end?: unknown;
  pad_ms?: unknown;
  padMs?: unknown;
  chapter_index?: unknown;
  chapterIndex?: unknown;
}

export interface ClipWindow {
  from_ms: number;
  to_ms: number;
  duration_ms: number;
  chapterTitle?: string;
}

export interface ClipOptions extends ClipWindowInput {
  outDir: string;
  candidates: DownloadArtifact[];
  mode?: unknown;
  count?: unknown;
  cols?: unknown;
  width?: unknown;
  reencode?: unknown;
  format?: unknown;
  timeoutMs?: number;
}

export interface ClipResult {
  schema: 2;
  ok: true;
  mode: ClipMode;
  source: {
    platform: string;
    sourceId: string | null;
    cid: number | null;
    kind: DownloadArtifact['kind'];
    path: string;
  };
  range: ClipWindow;
  path: string;
  artifacts: DownloadArtifact[];
}

export interface ClipDeps {
  runFfmpeg?: (args: string[], opts?: { timeoutMs?: number }) => Promise<FfmpegResult>;
  readChapters?: (sourcePath: string, candidates: DownloadArtifact[], outDir?: string) => Promise<BiliChapter[]>;
}

/** 解析毫秒数字、秒数字符串或 `MM:SS(.mmm)` / `HH:MM:SS(.mmm)` 为毫秒整数。 */
export function parseTimestampMs(input: unknown): number {
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0) {
      throw new VdlError('bad_input', `无效时间戳：${input}`);
    }
    return Math.round(input);
  }
  if (typeof input !== 'string') {
    throw new VdlError('bad_input', '时间戳必须是毫秒数字或时间字符串');
  }
  const text = input.trim();
  if (!text) throw new VdlError('bad_input', '时间戳不能为空');

  // 纯数字字符串按秒解析（如 "12" / "12.5"）
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const sec = Number(text);
    if (!Number.isFinite(sec) || sec < 0) {
      throw new VdlError('bad_input', `无效时间戳：${text}`);
    }
    return Math.round(sec * 1000);
  }

  const mmss = /^(\d{1,3}):([0-5]\d)(?:[.,](\d{1,3}))?$/.exec(text);
  if (mmss) {
    const mins = Number(mmss[1]);
    const secs = Number(mmss[2]);
    const ms = mmss[3] ? Number(mmss[3].padEnd(3, '0')) : 0;
    return (mins * 60 + secs) * 1000 + ms;
  }

  const hhmmss = /^(\d{1,3}):([0-5]\d):([0-5]\d)(?:[.,](\d{1,3}))?$/.exec(text);
  if (hhmmss) {
    const hours = Number(hhmmss[1]);
    const mins = Number(hhmmss[2]);
    const secs = Number(hhmmss[3]);
    const ms = hhmmss[4] ? Number(hhmmss[4].padEnd(3, '0')) : 0;
    return (hours * 3600 + mins * 60 + secs) * 1000 + ms;
  }

  throw new VdlError('bad_input', `无法解析时间戳：${text}（支持毫秒数字、秒数、MM:SS 或 HH:MM:SS(.mmm)）`);
}

function parseOptionalInt(raw: unknown, label: string, min: number, max: number): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new VdlError('bad_input', `${label} 必须是 ${min} 到 ${max} 之间的整数`);
  }
  return n;
}

/** 校验并计算最终切片时间窗口（含 pad_ms 裁剪与 30 分钟上限）。 */
export function resolveClipWindow(opts: ClipWindowInput, chapters: BiliChapter[] = []): ClipWindow {
  const rawPad = opts.pad_ms !== undefined ? opts.pad_ms : opts.padMs;
  const padMs = parseOptionalInt(rawPad, 'pad_ms', 0, MAX_CLIP_PAD_MS) ?? 0;

  const rawChapter = opts.chapter_index !== undefined ? opts.chapter_index : opts.chapterIndex;
  const rawFromMs = opts.from_ms !== undefined ? opts.from_ms : opts.fromMs;
  const rawToMs = opts.to_ms !== undefined ? opts.to_ms : opts.toMs;
  const hasExplicitRange = rawFromMs !== undefined || rawToMs !== undefined
    || opts.start !== undefined || opts.end !== undefined;

  let baseFrom: number;
  let baseTo: number;
  let chapterTitle: string | undefined;

  if (rawChapter !== undefined && rawChapter !== null && rawChapter !== '') {
    if (hasExplicitRange) {
      throw new VdlError('bad_input', 'chapter_index 不能与 from_ms / to_ms / start / end 同时指定');
    }
    const idx = parseOptionalInt(rawChapter, 'chapter_index', 1, 1000)!;
    if (!chapters.length) {
      throw new VdlError('not_found', '当前媒体没有可用章节信息');
    }
    const ch = chapters[idx - 1];
    if (!ch) {
      throw new VdlError('not_found', `章节序号 ${idx} 超出范围（共 ${chapters.length} 章）`);
    }
    baseFrom = Math.max(0, Math.round(ch.startMs));
    baseTo = Math.max(baseFrom, Math.round(ch.endMs));
    chapterTitle = ch.title || `第 ${idx} 章`;
  } else {
    const startInput = rawFromMs !== undefined ? rawFromMs : opts.start;
    const endInput = rawToMs !== undefined ? rawToMs : opts.end;
    if (startInput === undefined || endInput === undefined) {
      throw new VdlError('bad_input', '请指定起止时间（from_ms/to_ms 或 start/end），或指定 chapter_index');
    }
    baseFrom = parseTimestampMs(startInput);
    baseTo = parseTimestampMs(endInput);
  }

  const fromMs = Math.max(0, baseFrom - padMs);
  const toMs = baseTo + padMs;
  if (toMs <= fromMs) {
    throw new VdlError('bad_input', '结束时间必须大于开始时间');
  }
  const durationMs = toMs - fromMs;
  if (durationMs > MAX_CLIP_DURATION_MS) {
    throw new VdlError('bad_input', `切片时长不能超过 ${MAX_CLIP_DURATION_MS / 60000} 分钟`);
  }

  return {
    from_ms: fromMs,
    to_ms: toMs,
    duration_ms: durationMs,
    ...(chapterTitle ? { chapterTitle } : {}),
  };
}

/** 从已登记产物的候选中挑选主媒体：video > media > audio。 */
export function selectMediaArtifact(candidates: DownloadArtifact[]): DownloadArtifact {
  const rank: Record<string, number> = { video: 0, media: 1, audio: 2 };
  const usable = candidates
    .filter((art) => art.status === 'saved' && !!art.path && Object.hasOwn(rank, art.kind))
    .sort((a, b) => rank[a.kind] - rank[b.kind]);
  if (!usable.length) {
    throw new VdlError('not_found', '未找到可切片的已保存音视频产物');
  }
  return usable[0];
}

function ffprobeBin(): string {
  if (process.env.VDL_FFPROBE) return process.env.VDL_FFPROBE;
  const customFfmpeg = process.env.VDL_FFMPEG;
  if (customFfmpeg && (customFfmpeg.includes('/') || customFfmpeg.includes('\\'))) {
    const ext = extname(customFfmpeg);
    return join(dirname(customFfmpeg), `ffprobe${ext}`);
  }
  return 'ffprobe';
}

function normalizeChapters(raw: unknown): BiliChapter[] {
  if (!Array.isArray(raw)) return [];
  const out: BiliChapter[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i] as Record<string, unknown> | null;
    if (!item || typeof item !== 'object') continue;
    const startMs = item.startMs ?? item.start_ms;
    const endMs = item.endMs ?? item.end_ms;
    if (typeof startMs === 'number' && typeof endMs === 'number' && Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
      out.push({
        title: typeof item.title === 'string' && item.title.trim() ? item.title.trim() : `第 ${i + 1} 章`,
        startMs: Math.max(0, Math.round(startMs)),
        endMs: Math.round(endMs),
      });
    }
  }
  return out;
}

/** 先查已登记的 metadata.json（限定在输出目录内），缺失时回退 ffprobe 读取内嵌章节。 */
export async function readMediaChapters(
  sourcePath: string,
  candidates: DownloadArtifact[],
  outDir?: string,
): Promise<BiliChapter[]> {
  const metas = candidates.filter((c) => c.kind === 'metadata' && c.status === 'saved' && !!c.path);
  for (const meta of metas) {
    try {
      const candidatePath = resolve(meta.path!);
      if (lstatSync(candidatePath).isSymbolicLink()) continue;
      const safePath = outDir ? jailedPath(outDir, candidatePath, true) : candidatePath;
      if (!safePath) continue;
      const parsed = JSON.parse(readFileSync(safePath, 'utf8')) as Record<string, unknown>;
      const chapters = normalizeChapters(parsed?.chapters);
      if (chapters.length) return chapters;
    } catch {
      // 忽略损坏或不可读的 metadata.json，回退到 ffprobe
    }
  }

  try {
    const proc = Bun.spawn([
      ffprobeBin(), '-v', 'error', '-print_format', 'json', '-show_chapters', sourcePath,
    ], {
      stdout: 'pipe',
      stderr: 'ignore',
      windowsHide: true,
    });
    const text = await new Response(proc.stdout as ReadableStream).text();
    const code = await proc.exited;
    if (code !== 0 || !text.trim()) return [];
    const data = JSON.parse(text) as { chapters?: Array<Record<string, any>> };
    if (!Array.isArray(data.chapters)) return [];
    return data.chapters
      .map((ch, idx) => {
        const startSec = Number(ch.start_time);
        const endSec = Number(ch.end_time);
        if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) return null;
        const title = typeof ch.tags?.title === 'string' && ch.tags.title.trim()
          ? ch.tags.title.trim()
          : `第 ${idx + 1} 章`;
        return {
          title,
          startMs: Math.max(0, Math.round(startSec * 1000)),
          endMs: Math.round(endSec * 1000),
        };
      })
      .filter((ch): ch is BiliChapter => ch !== null);
  } catch {
    return [];
  }
}

function assertSafeSource(outDir: string, rawPath: string): string {
  const resolved = resolve(rawPath);
  let stat;
  try {
    stat = lstatSync(resolved);
  } catch {
    throw new VdlError('not_found', '源媒体文件不存在或无法读取');
  }
  if (stat.isSymbolicLink()) {
    throw new VdlError('forbidden', '安全边界：拒绝读取符号链接媒体文件');
  }
  if (!stat.isFile() || stat.size <= 0) {
    throw new VdlError('bad_input', '源媒体文件为空或不是普通文件');
  }
  const safe = jailedPath(outDir, resolved, true);
  if (!safe) {
    throw new VdlError('forbidden', '安全边界：源媒体文件不在授权输出目录内');
  }
  return safe;
}

function ensureClipsDir(outDir: string): string {
  const realOut = jailedPath(outDir, outDir, false);
  if (!realOut) {
    throw new VdlError('forbidden', '授权输出目录不存在或不可访问');
  }
  const clipsDir = join(realOut, '_clips');
  let exists = false;
  try {
    const lst = lstatSync(clipsDir);
    if (lst.isSymbolicLink()) {
      throw new VdlError('forbidden', '安全边界：_clips 目录不允许为符号链接');
    }
    if (!lst.isDirectory()) {
      throw new VdlError('bad_input', '_clips 路径已被非目录文件占用');
    }
    exists = true;
  } catch (err) {
    if (err instanceof VdlError) throw err;
  }
  if (!exists) mkdirSync(clipsDir, { recursive: true });
  const safeClips = jailedPath(outDir, clipsDir, false);
  if (!safeClips) {
    throw new VdlError('forbidden', '安全边界：_clips 目录越界');
  }
  return safeClips;
}

function safeStem(filePath: string): string {
  const raw = basename(filePath, extname(filePath))
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_.-]+|[_.-]+$/g, '');
  return (raw || 'clip').slice(0, 64);
}

function formatSecArg(ms: number): string {
  return (ms / 1000).toFixed(3);
}

function checkFfmpegOutcome(res: FfmpegResult, actionLabel: string) {
  if (res.code === 0) return;
  if (res.code === -2) {
    throw new VdlError('engine_unavailable', `未找到 ffmpeg（${ffmpegBin()}），无法${actionLabel}`, '请安装 ffmpeg 并加入 PATH，或设置 VDL_FFMPEG');
  }
  if (res.code === -1) {
    throw new VdlError('timeout', `${actionLabel}超时`, '可缩短切片时长或重试');
  }
  const tail = res.stderr.trim().split(/\r?\n/).slice(-3).join(' | ');
  throw new VdlError('internal', `${actionLabel}失败（exit ${res.code}）${tail ? `：${tail}` : ''}`);
}

function moveFileSafe(src: string, dest: string) {
  try {
    renameSync(src, dest);
  } catch {
    copyFileSync(src, dest);
    unlinkSync(src);
  }
}

function buildSavedArtifact(
  source: DownloadArtifact,
  kind: 'clip' | 'frame' | 'contact_sheet',
  filePath: string,
  requestedFormat: string,
  actualFormat: string,
  index?: number,
): DownloadArtifact {
  let stat;
  try {
    stat = statSync(filePath);
  } catch {
    throw new VdlError('internal', 'ffmpeg 执行完成但未生成目标文件');
  }
  if (!stat.isFile() || stat.size <= 0) {
    throw new VdlError('internal', 'ffmpeg 生成的文件为空');
  }
  const item: DownloadArtifact = {
    kind,
    platform: source.platform,
    sourceId: source.sourceId,
    requestedFormat,
    actualFormat,
    status: 'saved',
    path: resolve(filePath),
    bytes: stat.size,
    ext: extname(filePath).slice(1).toLowerCase() || null,
    reason: null,
  };
  if (source.platform === 'bilibili') item.cid = source.cid ?? null;
  if (index !== undefined) item.index = index;
  return item;
}

/** 基于已登记媒体执行切片、关键帧抽取或拼图，统一返回 `schema=2` 结果。 */
export async function createMediaClip(opts: ClipOptions, deps: ClipDeps = {}): Promise<ClipResult> {
  const rawMode = opts.mode === undefined || opts.mode === null || opts.mode === '' ? 'clip' : String(opts.mode);
  if (!['clip', 'frames', 'contact_sheet'].includes(rawMode)) {
    throw new VdlError('bad_input', `不支持的 mode：${rawMode}（可选 clip、frames、contact_sheet）`);
  }
  const mode = rawMode as ClipMode;

  const rawFmt = opts.format === undefined || opts.format === null || opts.format === '' ? 'jpg' : String(opts.format).toLowerCase();
  if (!['jpg', 'png'].includes(rawFmt)) {
    throw new VdlError('bad_input', `不支持的图片格式：${rawFmt}（可选 jpg、png）`);
  }
  const imageExt = rawFmt as ClipImageFormat;

  const count = parseOptionalInt(opts.count, 'count', 1, MAX_FRAME_COUNT) ?? DEFAULT_FRAME_COUNT;
  const cols = parseOptionalInt(opts.cols, 'cols', 1, 8) ?? Math.min(3, count);
  const width = parseOptionalInt(opts.width, 'width', MIN_FRAME_WIDTH, MAX_FRAME_WIDTH) ?? DEFAULT_FRAME_WIDTH;
  const reencode = opts.reencode === true;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_CLIP_TIMEOUT_MS;

  const chosen = selectMediaArtifact(opts.candidates);
  const realSource = assertSafeSource(opts.outDir, chosen.path!);
  const sourceExt = extname(realSource).slice(1).toLowerCase();
  const isAudioOnly = chosen.kind === 'audio' || AUDIO_ONLY_EXTS.has(sourceExt);

  if (isAudioOnly && (mode === 'frames' || mode === 'contact_sheet')) {
    throw new VdlError('unsupported', '纯音频产物不支持抽取关键帧或拼图');
  }

  const rawChapter = opts.chapter_index !== undefined ? opts.chapter_index : opts.chapterIndex;
  const chapters = rawChapter !== undefined && rawChapter !== null && rawChapter !== ''
    ? await (deps.readChapters ?? readMediaChapters)(realSource, opts.candidates, opts.outDir)
    : [];
  const window = resolveClipWindow(opts, chapters);

  const clipsDir = ensureClipsDir(opts.outDir);
  const execFfmpeg = deps.runFfmpeg ?? runFfmpeg;
  const base = `${safeStem(realSource)}_${window.from_ms}-${window.to_ms}`;
  const startSec = formatSecArg(window.from_ms);
  const durSec = formatSecArg(window.duration_ms);

  if (mode === 'clip') {
    const targetExt = reencode
      ? (isAudioOnly ? 'm4a' : 'mp4')
      : (isAudioOnly ? (sourceExt || 'm4a') : (VIDEO_COPY_EXTS.has(sourceExt) ? sourceExt : 'mp4'));
    const dest = reserveDest(clipsDir, `${base}.${targetExt}`);
    try {
      const args = ['-hide_banner', '-loglevel', 'error', '-y', '-ss', startSec, '-i', realSource, '-t', durSec];
      if (!reencode) {
        args.push('-c', 'copy', '-avoid_negative_ts', 'make_zero');
        if (FASTSTART_EXTS.has(targetExt)) args.push('-movflags', '+faststart');
      } else if (isAudioOnly) {
        args.push('-vn', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart');
      } else {
        args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart');
      }
      args.push(dest);

      const res = await execFfmpeg(args, { timeoutMs });
      checkFfmpegOutcome(res, '切片');
      const art = buildSavedArtifact(
        chosen,
        'clip',
        dest,
        reencode ? 'clip-reencode' : 'clip-copy',
        reencode ? (isAudioOnly ? 'aac' : 'h264-aac') : 'copy',
      );
      return {
        schema: 2,
        ok: true,
        mode,
        source: {
          platform: chosen.platform,
          sourceId: chosen.sourceId,
          cid: chosen.cid ?? null,
          kind: chosen.kind,
          path: realSource,
        },
        range: window,
        path: art.path!,
        artifacts: [art],
      };
    } catch (err) {
      rmSync(dest, { force: true });
      throw err;
    } finally {
      releaseDest(dest);
    }
  }

  if (mode === 'frames') {
    const stageDir = mkdtempSync(join(clipsDir, '.frames-'));
    const fps = count / Math.max(0.1, window.duration_ms / 1000);
    const vf = `fps=${fps.toFixed(6)},scale=${width}:-2`;
    const pattern = join(stageDir, `frame_%03d.${imageExt}`);
    const reserved: string[] = [];
    const created: string[] = [];
    try {
      const args = [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-ss', startSec, '-i', realSource, '-t', durSec,
        '-vf', vf, '-frames:v', String(count),
        ...(imageExt === 'jpg' ? ['-q:v', '3'] : []),
        pattern,
      ];
      const res = await execFfmpeg(args, { timeoutMs });
      checkFfmpegOutcome(res, '抽取关键帧');

      const staged = readdirSync(stageDir)
        .filter((f) => f.endsWith(`.${imageExt}`))
        .sort()
        .slice(0, count)
        .map((f) => join(stageDir, f))
        .filter((p) => {
          try {
            const st = statSync(p);
            return st.isFile() && st.size > 0;
          } catch {
            return false;
          }
        });
      if (!staged.length) {
        throw new VdlError('internal', '未能从指定时间段抽取任何关键帧');
      }

      const artifacts: DownloadArtifact[] = [];
      for (let i = 0; i < staged.length; i += 1) {
        const name = `${base}_f${String(i + 1).padStart(2, '0')}.${imageExt}`;
        const dest = reserveDest(clipsDir, name);
        reserved.push(dest);
        moveFileSafe(staged[i], dest);
        created.push(dest);
        artifacts.push(buildSavedArtifact(chosen, 'frame', dest, 'frames', imageExt, i + 1));
      }

      return {
        schema: 2,
        ok: true,
        mode,
        source: {
          platform: chosen.platform,
          sourceId: chosen.sourceId,
          cid: chosen.cid ?? null,
          kind: chosen.kind,
          path: realSource,
        },
        range: window,
        path: artifacts[0].path!,
        artifacts,
      };
    } catch (err) {
      for (const p of created) rmSync(p, { force: true });
      throw err;
    } finally {
      for (const p of reserved) releaseDest(p);
      rmSync(stageDir, { recursive: true, force: true });
    }
  }

  // mode === 'contact_sheet'
  const rows = Math.ceil(count / cols);
  const fps = count / Math.max(0.1, window.duration_ms / 1000);
  const vf = `fps=${fps.toFixed(6)},scale=${width}:-2,tile=${cols}x${rows}`;
  const dest = reserveDest(clipsDir, `${base}_sheet.${imageExt}`);
  try {
    const args = [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-ss', startSec, '-i', realSource, '-t', durSec,
      '-vf', vf, '-frames:v', '1',
      ...(imageExt === 'jpg' ? ['-q:v', '3'] : []),
      dest,
    ];
    const res = await execFfmpeg(args, { timeoutMs });
    checkFfmpegOutcome(res, '生成关键帧拼图');
    const art = buildSavedArtifact(chosen, 'contact_sheet', dest, 'contact_sheet', `${imageExt}-${cols}x${rows}`);
    return {
      schema: 2,
      ok: true,
      mode,
      source: {
        platform: chosen.platform,
        sourceId: chosen.sourceId,
        cid: chosen.cid ?? null,
        kind: chosen.kind,
        path: realSource,
      },
      range: window,
      path: art.path!,
      artifacts: [art],
    };
  } catch (err) {
    rmSync(dest, { force: true });
    throw err;
  } finally {
    releaseDest(dest);
  }
}
