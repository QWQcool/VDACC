/**
 * 受限文本产物读取（仅限授权输出目录内、已登记的字幕 / 歌词 / 弹幕文本）。
 *
 * 为什么不做通用任意文件读取：避免把本地服务的输出目录目录穿越或密钥文件暴露给外部 Agent。
 * 只认任务 / 批次 / 持久档案登记的文本产物，并经过扩展名、种类、`jailedPath`、非符号链接与体积五重校验。
 */
import { lstatSync, readFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { VdlError } from './errors';
import { jailedPath } from './security';
import type { DownloadArtifact } from './types';

export const TEXT_ARTIFACT_KINDS = new Set([
  'subtitle', 'lyrics', 'lyrics_translation', 'danmaku_xml', 'danmaku_ass', 'note', 'metadata',
]);
export const TEXT_ARTIFACT_EXTS = new Set(['srt', 'txt', 'json', 'lrc', 'xml', 'ass']);
export const MAX_TEXT_FILE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_READ_LIMIT = 100;
export const MAX_READ_LIMIT = 500;
export const DEFAULT_READ_MAX_CHARS = 12000;
export const MAX_READ_MAX_CHARS = 40000;

export interface TextCue {
  index: number;
  from_ms: number;
  to_ms: number;
  from: string;
  to: string;
  content: string;
}

export interface TextArtifactOption {
  artifactIndex: number;
  kind: string;
  language: string | null;
  subtitleFormat: string | null;
  ext: string | null;
  bytes: number | null;
  cid?: number | null;
}

export class AmbiguousArtifactError extends VdlError {
  constructor(message: string, public available: TextArtifactOption[]) {
    super('ambiguous_artifact', message, '请补充 language、subtitle_format、kind 或 artifact_index 后重试');
    this.name = 'AmbiguousArtifactError';
  }
}

function formatMs(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  const h = String(Math.floor(safe / 3600000)).padStart(2, '0');
  const m = String(Math.floor((safe % 3600000) / 60000)).padStart(2, '0');
  const s = String(Math.floor((safe % 60000) / 1000)).padStart(2, '0');
  return `${h}:${m}:${s},${String(safe % 1000).padStart(3, '0')}`;
}

function toMs(h: string, m: string, s: string, ms: string): number {
  return (Number(h) * 3600 + Number(m) * 60 + Number(s)) * 1000 + Number(ms);
}

/** 将 SRT 正文解析为统一时间轴线索，支持多行台词与 `,`/`.` 毫秒分隔符。 */
export function parseSrtCues(raw: string): TextCue[] {
  const clean = String(raw || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (!clean) return [];
  const blocks = clean.split(/\n{2,}/);
  const cues: TextCue[] = [];
  const timeRe = /^(\d{2,}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{2,}):(\d{2}):(\d{2})[,.](\d{3})(?:\s.*)?$/;
  for (const block of blocks) {
    const lines = block.split('\n');
    let timeIdx = -1;
    let m: RegExpExecArray | null = null;
    if (lines.length >= 2 && /^\d+$/.test(lines[0].trim())) {
      m = timeRe.exec(lines[1].trim());
      if (m) timeIdx = 1;
    } else if (lines.length >= 1) {
      m = timeRe.exec(lines[0].trim());
      if (m) timeIdx = 0;
    }
    if (!m || timeIdx < 0) continue;
    const fromMs = toMs(m[1], m[2], m[3], m[4]);
    const toMsVal = toMs(m[5], m[6], m[7], m[8]);
    const content = lines.slice(timeIdx + 1).join('\n').trim();
    if (!content) continue;
    cues.push({
      index: cues.length + 1,
      from_ms: fromMs,
      to_ms: toMsVal,
      from: formatMs(fromMs),
      to: formatMs(toMsVal),
      content,
    });
  }
  return cues;
}

function artifactExt(artifact: DownloadArtifact): string {
  const fromField = (artifact.subtitleFormat || artifact.ext || '').trim().toLowerCase();
  if (fromField) return fromField;
  return artifact.path ? extname(artifact.path).slice(1).toLowerCase() : '';
}

/** 判断产物是否为已落盘且允许文本读取的类型。 */
export function isReadableTextArtifact(artifact: DownloadArtifact): boolean {
  if (!artifact || artifact.status !== 'saved' || !artifact.path) return false;
  if (!TEXT_ARTIFACT_KINDS.has(artifact.kind)) return false;
  return TEXT_ARTIFACT_EXTS.has(artifactExt(artifact));
}

/** 从候选清单中精确挑选一份可读取文本产物；多个命中时抛 `AmbiguousArtifactError` 列出可选项。 */
export function selectReadableArtifact(
  candidates: DownloadArtifact[],
  selector: { kind?: string; language?: string; subtitleFormat?: string; artifactIndex?: number } = {},
): DownloadArtifact {
  if (selector.artifactIndex !== undefined) {
    if (!Number.isSafeInteger(selector.artifactIndex) || selector.artifactIndex < 0 || selector.artifactIndex >= candidates.length) {
      throw new VdlError('bad_input', 'artifact_index 超出当前任务产物数量范围');
    }
    const picked = candidates[selector.artifactIndex];
    if (picked.status !== 'saved' || !picked.path) {
      throw new VdlError('not_found', picked.reason || '指定下标的产物未保存成功');
    }
    if (!isReadableTextArtifact(picked)) {
      throw new VdlError('unsupported_artifact', '仅支持读取已保存的字幕、歌词、弹幕、笔记正文或元数据文本产物');
    }
    return picked;
  }

  if (!candidates.length) {
    throw new VdlError('not_found', '未找到已登记的产物清单');
  }

  const readable = candidates
    .map((artifact, artifactIndex) => ({ artifact, artifactIndex }))
    .filter(({ artifact }) => isReadableTextArtifact(artifact));
  if (!readable.length) {
    throw new VdlError('unsupported_artifact', '当前记录没有可读取的文本产物（视频、音频和图片不支持读取）');
  }

  const filtered = readable.filter(({ artifact }) => {
    if (selector.kind !== undefined && artifact.kind !== selector.kind) return false;
    if (selector.language !== undefined && (artifact.language || '') !== selector.language) return false;
    if (selector.subtitleFormat !== undefined) {
      const fmt = (artifact.subtitleFormat || artifact.ext || '').toLowerCase();
      if (fmt !== selector.subtitleFormat.toLowerCase()) return false;
    }
    return true;
  });

  if (!filtered.length) {
    throw new VdlError('not_found', '未找到匹配筛选条件的已保存文本产物');
  }
  if (filtered.length > 1) {
    const available: TextArtifactOption[] = filtered.map(({ artifact, artifactIndex }) => ({
      artifactIndex,
      kind: artifact.kind,
      language: artifact.language ?? null,
      subtitleFormat: artifact.subtitleFormat ?? null,
      ext: artifactExt(artifact) || null,
      bytes: artifact.bytes ?? null,
      ...(artifact.cid !== undefined ? { cid: artifact.cid } : {}),
    }));
    throw new AmbiguousArtifactError(
      `共匹配到 ${filtered.length} 份可读文本产物，请进一步指定 language / subtitle_format / kind / artifact_index`,
      available,
    );
  }
  return filtered[0].artifact;
}

/** 分页并按字符预算读取授权输出目录内的已登记文本产物。 */
export function readRegisteredTextArtifact(
  artifact: DownloadArtifact,
  outDir: string,
  opts: { cursor?: number; limit?: number; maxChars?: number; raw?: boolean } = {},
) {
  if (!isReadableTextArtifact(artifact)) {
    throw new VdlError('unsupported_artifact', '仅支持读取已保存的字幕、歌词、弹幕、笔记正文或元数据文本产物');
  }
  const safePath = jailedPath(outDir, artifact.path!);
  if (!safePath) {
    throw new VdlError('forbidden', '产物路径不在授权输出目录内或已失效');
  }
  let rawStat: ReturnType<typeof lstatSync>;
  let stat: ReturnType<typeof lstatSync>;
  try {
    rawStat = lstatSync(resolve(artifact.path!));
    if (rawStat.isSymbolicLink()) {
      throw new VdlError('forbidden', '安全边界：禁止读取符号链接产物');
    }
    stat = lstatSync(safePath);
  } catch (err) {
    if (err instanceof VdlError) throw err;
    throw new VdlError('not_found', '文本产物文件不存在或无法读取');
  }
  if (!stat.isFile() || stat.size <= 0) {
    throw new VdlError('not_found', '文本产物文件不存在或为空');
  }
  if (stat.size > MAX_TEXT_FILE_BYTES) {
    throw new VdlError('too_large', `文本产物过大（${stat.size} 字节，上限 ${MAX_TEXT_FILE_BYTES} 字节）`);
  }

  const cursor = opts.cursor === undefined ? 0 : Number(opts.cursor);
  if (!Number.isSafeInteger(cursor) || cursor < 0) {
    throw new VdlError('bad_input', 'cursor 必须是非负整数');
  }
  const limit = opts.limit === undefined ? DEFAULT_READ_LIMIT : Number(opts.limit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_READ_LIMIT) {
    throw new VdlError('bad_input', `limit 必须是 1–${MAX_READ_LIMIT} 的整数`);
  }
  const maxChars = opts.maxChars === undefined ? DEFAULT_READ_MAX_CHARS : Number(opts.maxChars);
  if (!Number.isSafeInteger(maxChars) || maxChars < 200 || maxChars > MAX_READ_MAX_CHARS) {
    throw new VdlError('bad_input', `max_chars 必须是 200–${MAX_READ_MAX_CHARS} 的整数`);
  }

  const rawText = readFileSync(safePath, 'utf8');
  const ext = artifactExt(artifact);
  const artifactMeta = {
    kind: artifact.kind,
    platform: artifact.platform,
    sourceId: artifact.sourceId,
    cid: artifact.cid ?? null,
    language: artifact.language ?? null,
    subtitleFormat: artifact.subtitleFormat ?? null,
    ext: ext || null,
    bytes: stat.size,
    path: safePath,
  };

  const paginateCues = (allCues: TextCue[], meta?: Record<string, unknown>) => {
    const total = allCues.length;
    const cues: TextCue[] = [];
    let chars = 0;
    let truncated = false;
    for (let i = cursor; i < total && cues.length < limit; i++) {
      const cue = allCues[i];
      const cost = JSON.stringify(cue).length;
      if (cues.length > 0 && chars + cost > maxChars) {
        truncated = true;
        break;
      }
      cues.push(cue);
      chars += cost;
    }
    const next = cursor + cues.length;
    const hasMore = next < total;
    return {
      ok: true,
      artifact: artifactMeta,
      mode: 'cues' as const,
      total,
      cursor,
      count: cues.length,
      hasMore,
      nextCursor: hasMore ? next : null,
      truncated,
      ...(meta ? { meta } : {}),
      cues,
    };
  };

  if (opts.raw !== true && ext === 'json') {
    let parsed: any = null;
    try { parsed = JSON.parse(rawText); } catch { /* 非标准 JSON 退回按行读取 */ }
    if (parsed && Array.isArray(parsed.cues)) {
      return paginateCues(parsed.cues as TextCue[], {
        schema: parsed.schema ?? null,
        bvid: parsed.bvid ?? null,
        cid: parsed.cid ?? null,
        lang: parsed.lang ?? null,
        label: parsed.label ?? null,
        ai: parsed.ai ?? null,
      });
    }
  }

  if (opts.raw !== true && ext === 'srt') {
    const srtCues = parseSrtCues(rawText);
    if (srtCues.length) {
      return paginateCues(srtCues);
    }
  }

  const normalized = rawText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const allLines = normalized.split('\n');
  if (allLines.length && allLines[allLines.length - 1] === '') allLines.pop();
  const total = allLines.length;
  const lines: string[] = [];
  let chars = 0;
  let truncated = false;
  for (let i = cursor; i < total && lines.length < limit; i++) {
    const line = allLines[i];
    const sep = lines.length > 0 ? 1 : 0;
    if (lines.length === 0 && line.length > maxChars) {
      lines.push(line.slice(0, maxChars));
      truncated = true;
      break;
    }
    if (lines.length > 0 && chars + sep + line.length > maxChars) {
      truncated = true;
      break;
    }
    lines.push(line);
    chars += sep + line.length;
  }
  const next = cursor + lines.length;
  const hasMore = next < total;
  // 标准元数据产物在首页未截断且未显式要求 raw 时附带解析后的结构化 JSON，方便 Agent 零解析消费，同时保留 lines/text 兼容旧调用方
  let parsedMeta: unknown = undefined;
  if (opts.raw !== true && artifact.kind === 'metadata' && ext === 'json' && cursor === 0 && !hasMore && !truncated) {
    try { parsedMeta = JSON.parse(rawText); } catch { /* 保持文本模式 */ }
  }
  return {
    ok: true,
    artifact: artifactMeta,
    mode: 'lines' as const,
    total,
    cursor,
    count: lines.length,
    hasMore,
    nextCursor: hasMore ? next : null,
    truncated,
    lines,
    text: lines.join('\n'),
    ...(parsedMeta !== undefined ? { data: parsedMeta } : {}),
  };
}
