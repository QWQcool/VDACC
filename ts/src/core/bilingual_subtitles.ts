/**
 * 双语字幕时间轴对齐合并与导出（仅桌面端使用，严禁被 Android 引擎引用）。
 *
 * 安全与契约边界：
 * - 只处理已登记且经 `jailedPath` 锁死在输出目录内的 `.srt` / `.json` 字幕文件，拒绝符号链接与超体积文件；
 * - 合并结果写回主轨同目录（`<stem>.bilingual.<primary>+<secondary>.<srt|ass>`），受 `reserveDest`/`releaseDest` 保护；
 * - 再次合并时自动排除已有双语产物（`actualFormat === 'bilingual'` 或语言码含 `+`），避免递归叠层。
 */
import { lstatSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, resolve } from 'node:path';
import { recordArtifacts } from './archive';
import { releaseDest, reserveDest } from './dest';
import { VdlError } from './errors';
import { jailedPath } from './security';
import { MAX_TEXT_FILE_BYTES, parseSrtCues } from './text_read';
import type { DownloadArtifact } from './types';

export interface SubtitleCue {
  from_ms: number;
  to_ms: number;
  content: string;
}

export interface BilingualCue {
  index: number;
  from_ms: number;
  to_ms: number;
  primary: string;
  secondary: string;
}

export interface BilingualMergeStats {
  primaryCount: number;
  secondaryCount: number;
  matchedSecondary: number;
  unmatchedSecondary: number;
  totalCues: number;
}

export type BilingualFormat = 'srt' | 'ass';
export type BilingualOrder = 'primary-top' | 'secondary-top';

export interface BilingualMergeOptions {
  outDir: string;
  candidates: DownloadArtifact[];
  primaryLang?: string;
  secondaryLang?: string;
  formats?: unknown;
  toleranceMs?: unknown;
  order?: unknown;
  record?: boolean;
}

export interface BilingualMergeResult {
  schema: 2;
  ok: true;
  primaryLang: string;
  secondaryLang: string;
  stats: BilingualMergeStats;
  path: string;
  artifacts: DownloadArtifact[];
}

const DEFAULT_TOLERANCE_MS = 600;
const MAX_TOLERANCE_MS = 10_000;
const PRIMARY_LANG_PREF = ['zh-cn', 'zh-hans', 'zh', 'ai-zh'];
const SECONDARY_LANG_PREF = ['en-us', 'en', 'ai-en'];

function clampTolerance(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_TOLERANCE_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > MAX_TOLERANCE_MS) {
    throw new VdlError('bad_input', `toleranceMs 必须是 0–${MAX_TOLERANCE_MS} 之间的数字`);
  }
  return Math.round(n);
}

function normalizeOrder(raw: unknown): BilingualOrder {
  if (raw === undefined || raw === null || raw === '') return 'primary-top';
  if (raw === 'primary-top' || raw === 'secondary-top') return raw;
  throw new VdlError('bad_input', 'order 必须是 primary-top 或 secondary-top');
}

function normalizeFormats(raw: unknown): BilingualFormat[] {
  if (raw === undefined || raw === null || raw === '') return ['srt', 'ass'];
  const list = Array.isArray(raw) ? raw : String(raw).split(',').map((s) => s.trim()).filter(Boolean);
  if (!list.length) throw new VdlError('bad_input', 'formats 不能为空');
  const seen = new Set<BilingualFormat>();
  for (const item of list) {
    const fmt = String(item || '').trim().toLowerCase();
    if (fmt !== 'srt' && fmt !== 'ass') {
      throw new VdlError('bad_input', `不支持的双语导出格式：${fmt}（仅支持 srt、ass）`);
    }
    seen.add(fmt);
  }
  return [...seen];
}

function formatSrtMs(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  const h = String(Math.floor(safe / 3600000)).padStart(2, '0');
  const m = String(Math.floor((safe % 3600000) / 60000)).padStart(2, '0');
  const s = String(Math.floor((safe % 60000) / 1000)).padStart(2, '0');
  const rem = String(safe % 1000).padStart(3, '0');
  return `${h}:${m}:${s},${rem}`;
}

function formatAssMs(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  const h = Math.floor(safe / 3600000);
  const m = String(Math.floor((safe % 3600000) / 60000)).padStart(2, '0');
  const s = String(Math.floor((safe % 60000) / 1000)).padStart(2, '0');
  const cs = String(Math.floor((safe % 1000) / 10)).padStart(2, '0');
  return `${h}:${m}:${s}.${cs}`;
}

function escapeAssText(text: string): string {
  return String(text || '')
    .replace(/\r/g, '')
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}')
    .replace(/\n/g, '\\N');
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function safeLangTag(lang: string): string {
  const cleaned = String(lang || 'und').trim().replace(/[\\/:*?"<>|\s+]+/g, '-');
  return cleaned || 'und';
}

/** 解析 SRT 或 JSON 字幕正文（兼容 `cues[].from_ms/to_ms` 与 `body[].from/to`）。 */
export function parseSubtitleFileCues(rawText: string, ext: string): SubtitleCue[] {
  const cleanExt = String(ext || '').trim().toLowerCase().replace(/^\./, '');
  let cues: SubtitleCue[] = [];

  if (cleanExt === 'srt') {
    cues = parseSrtCues(rawText).map((c) => ({
      from_ms: Math.max(0, Math.round(c.from_ms)),
      to_ms: Math.max(Math.round(c.from_ms), Math.round(c.to_ms)),
      content: String(c.content || '').replace(/\r/g, '').trim(),
    }));
  } else if (cleanExt === 'json') {
    let parsed: any;
    try {
      parsed = JSON.parse(String(rawText || '').replace(/^\uFEFF/, ''));
    } catch {
      throw new VdlError('bad_input', 'JSON 字幕文件格式损坏');
    }
    if (Array.isArray(parsed?.cues)) {
      cues = parsed.cues.map((c: any) => ({
        from_ms: Math.max(0, Math.round(Number(c?.from_ms ?? 0))),
        to_ms: Math.max(0, Math.round(Number(c?.to_ms ?? c?.from_ms ?? 0))),
        content: String(c?.content || '').replace(/\r/g, '').trim(),
      }));
    } else if (Array.isArray(parsed?.body)) {
      cues = parsed.body.map((c: any) => {
        const fromMs = Math.max(0, Math.round(Number(c?.from ?? 0) * 1000));
        const toMs = Math.max(fromMs, Math.round(Number(c?.to ?? c?.from ?? 0) * 1000));
        return {
          from_ms: fromMs,
          to_ms: toMs,
          content: String(c?.content || '').replace(/\r/g, '').trim(),
        };
      });
    } else {
      throw new VdlError('bad_input', 'JSON 字幕缺少 cues 或 body 数组');
    }
  } else {
    throw new VdlError('unsupported_artifact', `不支持的字幕格式：${cleanExt || 'unknown'}（仅支持 srt / json）`);
  }

  return cues
    .filter((c) => c.content.length > 0 && Number.isFinite(c.from_ms) && Number.isFinite(c.to_ms))
    .sort((a, b) => (a.from_ms - b.from_ms) || (a.to_ms - b.to_ms));
}

/** 将副轨字幕按重叠度（次选起点容差）对齐到主轨时间轴。 */
export function alignBilingualCues(
  primary: SubtitleCue[],
  secondary: SubtitleCue[],
  opts: { toleranceMs?: number; includeUnmatchedSecondary?: boolean } = {},
): { cues: BilingualCue[]; stats: BilingualMergeStats } {
  const toleranceMs = clampTolerance(opts.toleranceMs);
  const includeUnmatched = opts.includeUnmatchedSecondary !== false;

  const sortedPrimary = [...primary]
    .filter((c) => c.content.trim())
    .sort((a, b) => (a.from_ms - b.from_ms) || (a.to_ms - b.to_ms));
  const sortedSecondary = [...secondary]
    .filter((c) => c.content.trim())
    .sort((a, b) => (a.from_ms - b.from_ms) || (a.to_ms - b.to_ms));

  const buckets: string[][] = sortedPrimary.map(() => []);
  const unmatched: SubtitleCue[] = [];
  let matchedSecondary = 0;

  for (const s of sortedSecondary) {
    let bestIdx = -1;
    let bestRatio = 0;
    let bestOverlapDelta = Number.POSITIVE_INFINITY;

    for (let i = 0; i < sortedPrimary.length; i += 1) {
      const p = sortedPrimary[i];
      const overlap = Math.min(p.to_ms, s.to_ms) - Math.max(p.from_ms, s.from_ms);
      if (overlap <= 0) continue;
      const minDur = Math.max(1, Math.min(Math.max(1, p.to_ms - p.from_ms), Math.max(1, s.to_ms - s.from_ms)));
      const ratio = overlap / minDur;
      const delta = Math.abs(p.from_ms - s.from_ms);
      if (ratio > bestRatio + 1e-9 || (Math.abs(ratio - bestRatio) <= 1e-9 && delta < bestOverlapDelta)) {
        bestIdx = i;
        bestRatio = ratio;
        bestOverlapDelta = delta;
      }
    }

    if (bestIdx < 0) {
      let bestDelta = toleranceMs + 1;
      for (let i = 0; i < sortedPrimary.length; i += 1) {
        const delta = Math.abs(sortedPrimary[i].from_ms - s.from_ms);
        if (delta <= toleranceMs && delta < bestDelta) {
          bestIdx = i;
          bestDelta = delta;
        }
      }
    }

    if (bestIdx >= 0) {
      buckets[bestIdx].push(s.content.trim());
      matchedSecondary += 1;
    } else {
      unmatched.push(s);
    }
  }

  const combined: Array<{ from_ms: number; to_ms: number; primary: string; secondary: string }> = sortedPrimary.map((p, i) => ({
    from_ms: p.from_ms,
    to_ms: p.to_ms,
    primary: p.content.trim(),
    secondary: buckets[i].join('\n'),
  }));

  if (includeUnmatched) {
    for (const s of unmatched) {
      combined.push({
        from_ms: s.from_ms,
        to_ms: s.to_ms,
        primary: '',
        secondary: s.content.trim(),
      });
    }
  }

  combined.sort((a, b) => (a.from_ms - b.from_ms) || (a.to_ms - b.to_ms));
  const cues: BilingualCue[] = combined.map((c, idx) => ({
    index: idx + 1,
    from_ms: c.from_ms,
    to_ms: c.to_ms,
    primary: c.primary,
    secondary: c.secondary,
  }));

  return {
    cues,
    stats: {
      primaryCount: sortedPrimary.length,
      secondaryCount: sortedSecondary.length,
      matchedSecondary,
      unmatchedSecondary: unmatched.length,
      totalCues: cues.length,
    },
  };
}

/** 渲染双语 SRT。 */
export function renderBilingualSrt(
  cues: BilingualCue[],
  opts: { order?: BilingualOrder } = {},
): string {
  const order = normalizeOrder(opts.order);
  if (!cues.length) return '';
  return cues.map((cue, idx) => {
    const pair = order === 'secondary-top'
      ? [cue.secondary, cue.primary]
      : [cue.primary, cue.secondary];
    const body = pair.filter(Boolean).join('\n');
    return `${idx + 1}\n${formatSrtMs(cue.from_ms)} --> ${formatSrtMs(cue.to_ms)}\n${body}\n`;
  }).join('\n');
}

/** 渲染双语 ASS（单条 Dialogue 使用 `\N{\rSecondary}` / `\N{\rPrimary}` 上下堆叠避免重叠）。 */
export function renderBilingualAss(
  cues: BilingualCue[],
  opts: {
    title?: string;
    width?: number;
    height?: number;
    font?: string;
    primaryFontSize?: number;
    secondaryFontSize?: number;
    order?: BilingualOrder;
  } = {},
): string {
  const order = normalizeOrder(opts.order);
  const title = (opts.title || 'VDACC Bilingual Subtitles').replace(/[\r\n]+/g, ' ').trim();
  const width = opts.width ?? 1920;
  const height = opts.height ?? 1080;
  const font = (opts.font || 'Microsoft YaHei').replace(/[\r\n,]+/g, ' ').trim() || 'Microsoft YaHei';
  const primarySize = opts.primaryFontSize ?? 54;
  const secondarySize = opts.secondaryFontSize ?? 40;

  const header = `[Script Info]
; 由 VDACC 合并双语字幕生成
Title: ${title}
ScriptType: v4.00+
WrapStyle: 2
PlayResX: ${width}
PlayResY: ${height}
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Primary,${font},${primarySize},&H00FFFFFF,&H00FFFFFF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,2,1,2,40,40,46,1
Style: Secondary,${font},${secondarySize},&H00D6E6FF,&H00D6E6FF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,2,1,2,40,40,46,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  const lines = cues.map((cue) => {
    const start = formatAssMs(cue.from_ms);
    const end = formatAssMs(Math.max(cue.from_ms, cue.to_ms));
    const pText = cue.primary ? escapeAssText(cue.primary) : '';
    const sText = cue.secondary ? escapeAssText(cue.secondary) : '';

    let style = 'Primary';
    let text = '';
    if (pText && sText) {
      if (order === 'secondary-top') {
        style = 'Secondary';
        text = `${sText}\\N{\\rPrimary}${pText}`;
      } else {
        style = 'Primary';
        text = `${pText}\\N{\\rSecondary}${sText}`;
      }
    } else if (pText) {
      style = 'Primary';
      text = pText;
    } else {
      style = 'Secondary';
      text = sText;
    }
    return `Dialogue: 0,${start},${end},${style},,0,0,0,,${text}`;
  });

  return header + lines.join('\n') + (lines.length ? '\n' : '');
}

function readSafeSubtitleText(outDir: string, rawPath: string): { safePath: string; text: string } {
  const resolved = resolve(rawPath);
  let rawStat;
  try {
    rawStat = lstatSync(resolved);
  } catch {
    throw new VdlError('not_found', '字幕文件不存在或无法读取');
  }
  if (rawStat.isSymbolicLink()) {
    throw new VdlError('forbidden', '安全边界：拒绝读取符号链接字幕文件');
  }
  const safePath = jailedPath(outDir, resolved, true);
  if (!safePath) {
    throw new VdlError('forbidden', '安全边界：字幕文件不在授权输出目录内');
  }
  const st = statSync(safePath);
  if (!st.isFile() || st.size <= 0) {
    throw new VdlError('not_found', '字幕文件为空或不是普通文件');
  }
  if (st.size > MAX_TEXT_FILE_BYTES) {
    throw new VdlError('too_large', `字幕文件过大（${st.size} 字节，上限 ${MAX_TEXT_FILE_BYTES} 字节）`);
  }
  return { safePath, text: readFileSync(safePath, 'utf8') };
}

function artifactSubExt(art: DownloadArtifact): string {
  const fromField = String(art.subtitleFormat || art.ext || '').trim().toLowerCase();
  if (fromField) return fromField;
  return art.path ? extname(art.path).slice(1).toLowerCase() : '';
}

function pickByPref(langs: string[], prefs: string[], exclude?: string): string | undefined {
  for (const pref of prefs) {
    const found = langs.find((l) => l !== exclude && l.toLowerCase() === pref);
    if (found) return found;
  }
  return langs.find((l) => l !== exclude);
}

/** 合并同一条目已登记的两轨不同语言字幕并落盘为 SRT / ASS。 */
export function mergeRegisteredBilingualSubtitles(opts: BilingualMergeOptions): BilingualMergeResult {
  const formats = normalizeFormats(opts.formats);
  const toleranceMs = clampTolerance(opts.toleranceMs);
  const order = normalizeOrder(opts.order);

  const eligible = opts.candidates.filter((art) => {
    if (!art || art.kind !== 'subtitle' || art.status !== 'saved' || !art.path) return false;
    const ext = artifactSubExt(art);
    if (ext !== 'srt' && ext !== 'json') return false;
    const lang = String(art.language || '');
    if (art.actualFormat === 'bilingual' || lang.includes('+')) return false;
    return true;
  });

  // 同一语言同时存在 srt 与 json 时优先选 srt
  const byLang = new Map<string, DownloadArtifact>();
  for (const art of eligible) {
    const langKey = (art.language || '').trim() || 'und';
    const existing = byLang.get(langKey);
    if (!existing) {
      byLang.set(langKey, art);
    } else if (artifactSubExt(existing) !== 'srt' && artifactSubExt(art) === 'srt') {
      byLang.set(langKey, art);
    }
  }

  const langs = [...byLang.keys()];
  if (langs.length < 2) {
    throw new VdlError('bad_input', '需要同一条目下至少两轨不同语言的已保存字幕（SRT/JSON）才能合并双语字幕');
  }

  let primaryLang: string | undefined;
  if (opts.primaryLang !== undefined && String(opts.primaryLang).trim() !== '') {
    const target = String(opts.primaryLang).trim().toLowerCase();
    primaryLang = langs.find((l) => l.toLowerCase() === target);
    if (!primaryLang) {
      throw new VdlError('not_found', `未找到主字幕语言：${opts.primaryLang}（可用：${langs.join(', ')}）`);
    }
  } else {
    primaryLang = pickByPref(langs, PRIMARY_LANG_PREF);
  }

  let secondaryLang: string | undefined;
  if (opts.secondaryLang !== undefined && String(opts.secondaryLang).trim() !== '') {
    const target = String(opts.secondaryLang).trim().toLowerCase();
    secondaryLang = langs.find((l) => l.toLowerCase() === target);
    if (!secondaryLang) {
      throw new VdlError('not_found', `未找到副字幕语言：${opts.secondaryLang}（可用：${langs.join(', ')}）`);
    }
  } else {
    secondaryLang = pickByPref(langs, SECONDARY_LANG_PREF, primaryLang);
  }

  if (!primaryLang || !secondaryLang || primaryLang.toLowerCase() === secondaryLang.toLowerCase()) {
    throw new VdlError('bad_input', '主字幕语言与副字幕语言不能相同');
  }

  const primaryArt = byLang.get(primaryLang)!;
  const secondaryArt = byLang.get(secondaryLang)!;

  const pFile = readSafeSubtitleText(opts.outDir, primaryArt.path!);
  const sFile = readSafeSubtitleText(opts.outDir, secondaryArt.path!);
  const pCues = parseSubtitleFileCues(pFile.text, artifactSubExt(primaryArt));
  const sCues = parseSubtitleFileCues(sFile.text, artifactSubExt(secondaryArt));

  const { cues, stats } = alignBilingualCues(pCues, sCues, { toleranceMs });
  if (!cues.length) {
    throw new VdlError('bad_input', '两轨字幕内容均为空，无法生成双语字幕');
  }

  const outSubDir = dirname(pFile.safePath);
  const safeOutDir = jailedPath(opts.outDir, outSubDir, false);
  if (!safeOutDir) {
    throw new VdlError('forbidden', '安全边界：目标写入目录越界');
  }

  const rawStem = basename(pFile.safePath).replace(/\.(srt|json)$/i, '');
  const stem = rawStem.replace(new RegExp(`\\.${escapeRegExp(primaryLang)}$`, 'i'), '') || rawStem || 'subtitle';
  const langLabel = `${safeLangTag(primaryLang)}+${safeLangTag(secondaryLang)}`;

  const createdPaths: string[] = [];
  const artifacts: DownloadArtifact[] = [];
  try {
    for (const fmt of formats) {
      const content = fmt === 'srt'
        ? renderBilingualSrt(cues, { order })
        : renderBilingualAss(cues, { title: `${stem} (${primaryLang}+${secondaryLang})`, order });
      const dest = reserveDest(safeOutDir, `${stem}.bilingual.${langLabel}.${fmt}`);
      try {
        writeFileSync(dest, content, 'utf8');
        createdPaths.push(dest);
        const st = statSync(dest);
        const item: DownloadArtifact = {
          kind: 'subtitle',
          platform: primaryArt.platform,
          sourceId: primaryArt.sourceId,
          requestedFormat: `bilingual-${fmt}`,
          actualFormat: 'bilingual',
          status: 'saved',
          path: resolve(dest),
          bytes: st.size,
          ext: fmt,
          reason: null,
          language: `${primaryLang}+${secondaryLang}`,
          ...(fmt === 'srt' ? { subtitleFormat: 'srt' as const } : {}),
          ...(primaryArt.platform === 'bilibili' ? { cid: primaryArt.cid ?? null } : {}),
        };
        artifacts.push(item);
      } finally {
        releaseDest(dest);
      }
    }
  } catch (err) {
    for (const p of createdPaths) rmSync(p, { force: true });
    throw err;
  }

  if (opts.record !== false) {
    recordArtifacts(artifacts, opts.outDir);
  }

  return {
    schema: 2,
    ok: true,
    primaryLang,
    secondaryLang,
    stats,
    path: artifacts[0].path!,
    artifacts,
  };
}
