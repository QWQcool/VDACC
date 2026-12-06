/**
 * 无字幕音视频的可选外置转写钩子（默认关闭、不内置模型、不走 shell）。
 *
 * 定位：针对无 CC 字幕的 B 站 / 抖音 / 小红书等本地音视频文件，调用用户本机在 `config.json`
 * 中显式配置的外部转写 CLI（如 `whisper-cli` / `whisper.cpp` / `faster-whisper`），
 * 将产物统一归一化为 `srt` / `txt` / `json`，登记进 `artifacts` 与 `ts-archive.sqlite`（含 FTS5 索引），
 * 供 `read` 与 `library` 一致消费。
 *
 * 安全红线：
 * 1. `command` 与 `args` 只能来自本机 `config.json`，不接受 HTTP / MCP 远程传入；
 * 2. 一律通过 `Bun.spawn([command, ...args])` 直传 argv 数组，不经过 shell；
 * 3. 转写产物落盘前校验 `jailedPath(outDir, dest)`，且优先复用 `ts-archive.sqlite` 已有转写结果。
 */
import { randomUUID } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  renameSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';

import { findArchivedArtifact } from './archive';
import type { ArtifactInput } from './artifacts';
import { canonicalSubFormats, transcribeLanguage } from './bili_options';
import { DownloadCancelled, isCancelled } from './cancel';
import { loadConfig } from './config';
import { runFfmpeg } from './ffmpeg';
import { jailedPath } from './security';
import { parseSrtCues, type TextCue } from './text_read';
import type { BiliSubtitleFile, Config, DownloadOptions, SubtitleFormat, TranscribeConfig } from './types';

export const DEFAULT_TRANSCRIBE_TIMEOUT_SEC = 600;
export const DEFAULT_TRANSCRIBE_ARGS = ['-f', '{audio}', '-osrt', '-of', '{out_base}'] as const;

function formatMs(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  const h = String(Math.floor(safe / 3600000)).padStart(2, '0');
  const m = String(Math.floor((safe % 3600000) / 60000)).padStart(2, '0');
  const s = String(Math.floor((safe % 60000) / 1000)).padStart(2, '0');
  return `${h}:${m}:${s},${String(safe % 1000).padStart(3, '0')}`;
}

function normalizeCue(index: number, fromMs: number, toMs: number, content: string): TextCue | null {
  const text = String(content || '').replace(/\r/g, '').trim();
  if (!text) return null;
  const start = Number.isFinite(fromMs) && fromMs >= 0 ? Math.round(fromMs) : 0;
  const end = Number.isFinite(toMs) && toMs >= start ? Math.round(toMs) : start;
  return {
    index,
    from_ms: start,
    to_ms: end,
    from: formatMs(start),
    to: formatMs(end),
    content: text,
  };
}

/** 将统一 `TextCue[]` 序列化为标准 SRT。 */
export function cuesToSrt(cues: TextCue[]): string {
  return cues
    .map((cue, i) => `${i + 1}\n${formatMs(cue.from_ms)} --> ${formatMs(cue.to_ms)}\n${cue.content.replace(/\r/g, '')}\n`)
    .join('\n');
}

/** 将统一 `TextCue[]` 序列化为纯文本（按条换行）。 */
export function cuesToTxt(cues: TextCue[]): string {
  const lines = cues.map((cue) => cue.content.replace(/\r/g, '').trim()).filter(Boolean);
  return lines.length ? `${lines.join('\n')}\n` : '';
}

/** 将转写线索序列化为与 `text_read.ts` / `library_text.ts` 兼容的 `schema: 1` 字幕 JSON。 */
export function toTranscribedSubtitleJson(
  cues: TextCue[],
  meta: { platform: string; sourceId?: string | null; cid?: number | null; lang: string; label: string },
): string {
  const payload = {
    schema: 1,
    platform: meta.platform,
    ...(meta.sourceId ? { sourceId: meta.sourceId } : {}),
    cid: meta.cid ?? null,
    lang: meta.lang,
    label: meta.label,
    ai: true,
    source: 'transcribe',
    count: cues.length,
    cues: cues.map((cue, i) => ({
      index: i + 1,
      from_ms: Math.max(0, Math.round(cue.from_ms)),
      to_ms: Math.max(0, Math.round(cue.to_ms)),
      from: formatMs(cue.from_ms),
      to: formatMs(cue.to_ms),
      content: cue.content.replace(/\r/g, ''),
    })),
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

/** 解析 whisper.cpp 标准输出行：`[00:00:00.000 --> 00:00:03.200] 文本`。 */
function parseBracketTimestampLines(raw: string): TextCue[] {
  const clean = String(raw || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const re = /^\[(\d{2,}):(\d{2}):(\d{2})[.,](\d{3})\s*-->\s*(\d{2,}):(\d{2}):(\d{2})[.,](\d{3})\]\s*(.+)$/;
  const cues: TextCue[] = [];
  for (const line of clean.split('\n')) {
    const m = re.exec(line.trim());
    if (!m) continue;
    const fromMs = (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000 + Number(m[4]);
    const toMs = (Number(m[5]) * 3600 + Number(m[6]) * 60 + Number(m[7])) * 1000 + Number(m[8]);
    const cue = normalizeCue(cues.length + 1, fromMs, toMs, m[9]);
    if (cue) cues.push(cue);
  }
  return cues;
}

/** 解析常见转写 JSON（VDACC `cues`、Whisper/faster-whisper `segments`、whisper.cpp `transcription`）。 */
export function parseTranscriptJson(raw: string): TextCue[] {
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object') return [];
  const cues: TextCue[] = [];

  if (Array.isArray(parsed.cues)) {
    for (const item of parsed.cues) {
      if (!item || typeof item !== 'object') continue;
      const fromMs = typeof item.from_ms === 'number' ? item.from_ms : Number(item.from || 0) * 1000;
      const toMs = typeof item.to_ms === 'number' ? item.to_ms : Number(item.to || 0) * 1000;
      const cue = normalizeCue(cues.length + 1, fromMs, toMs, item.content ?? item.text ?? '');
      if (cue) cues.push(cue);
    }
    return cues;
  }

  if (Array.isArray(parsed.segments)) {
    for (const seg of parsed.segments) {
      if (!seg || typeof seg !== 'object') continue;
      const fromMs = Number(seg.start ?? seg.from ?? 0) * 1000;
      const toMs = Number(seg.end ?? seg.to ?? 0) * 1000;
      const cue = normalizeCue(cues.length + 1, fromMs, toMs, seg.text ?? seg.content ?? '');
      if (cue) cues.push(cue);
    }
    return cues;
  }

  if (Array.isArray(parsed.transcription)) {
    for (const item of parsed.transcription) {
      if (!item || typeof item !== 'object') continue;
      const fromMs = Number(item.offsets?.from ?? 0);
      const toMs = Number(item.offsets?.to ?? fromMs);
      const cue = normalizeCue(cues.length + 1, fromMs, toMs, item.text ?? '');
      if (cue) cues.push(cue);
    }
    return cues;
  }

  return [];
}

/**
 * 依次从 `{srt}`、临时目录内 `.srt`、`.json`、标准输出以及兜底 `.txt` 提取转写结果。
 * 支持 `whisper-cli` / `faster-whisper` / `openai-whisper` 与自定义转写脚本。
 */
export function parseTranscriptOutput(opts: {
  tmpDir: string;
  srtPath: string;
  outBase: string;
  stdout: string;
}): TextCue[] {
  const tryRead = (file: string) => {
    try { return readFileSync(file, 'utf8'); } catch { return ''; }
  };

  if (existsSync(opts.srtPath)) {
    const cues = parseSrtCues(tryRead(opts.srtPath));
    if (cues.length) return cues;
  }

  let entries: string[] = [];
  try {
    entries = readdirSync(opts.tmpDir).sort();
  } catch { /* ignore */ }

  for (const name of entries) {
    if (!name.toLowerCase().endsWith('.srt')) continue;
    const cues = parseSrtCues(tryRead(join(opts.tmpDir, name)));
    if (cues.length) return cues;
  }

  const jsonCandidates = [`${opts.outBase}.json`, ...entries.filter((n) => n.toLowerCase().endsWith('.json')).map((n) => join(opts.tmpDir, n))];
  for (const file of new Set(jsonCandidates)) {
    if (!existsSync(file)) continue;
    const cues = parseTranscriptJson(tryRead(file));
    if (cues.length) return cues;
  }

  if (opts.stdout?.trim()) {
    const fromSrt = parseSrtCues(opts.stdout);
    if (fromSrt.length) return fromSrt;
    const fromBracket = parseBracketTimestampLines(opts.stdout);
    if (fromBracket.length) return fromBracket;
    const fromJson = parseTranscriptJson(opts.stdout);
    if (fromJson.length) return fromJson;
  }

  const txtCandidates = [`${opts.outBase}.txt`, ...entries.filter((n) => n.toLowerCase().endsWith('.txt')).map((n) => join(opts.tmpDir, n))];
  for (const file of new Set(txtCandidates)) {
    if (!existsSync(file)) continue;
    const lines = tryRead(file).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length) {
      return lines.map((line, i) => normalizeCue(i + 1, 0, 0, line)!).filter(Boolean);
    }
  }

  return [];
}

/** 仅按占位符替换参数模板，不做任何 shell 展开。 */
export function expandTranscribeArgs(
  templateArgs: readonly string[] | undefined,
  vars: { audio: string; input: string; outDir: string; outBase: string; srt: string; lang: string },
): string[] {
  const source = templateArgs && templateArgs.length ? templateArgs : DEFAULT_TRANSCRIBE_ARGS;
  return source.map((arg) => arg
    .replaceAll('{audio}', vars.audio)
    .replaceAll('{input}', vars.input)
    .replaceAll('{out_dir}', vars.outDir)
    .replaceAll('{out_base}', vars.outBase)
    .replaceAll('{srt}', vars.srt)
    .replaceAll('{lang}', vars.lang));
}

function writeTextAtomic(file: string, content: string) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(tmp, content, { encoding: 'utf8', flag: 'wx' });
    renameSync(tmp, file);
  } finally {
    try { unlinkSync(tmp); } catch { /* ignore */ }
  }
}

async function runExternalCommand(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([command, ...args], {
      stdout: 'pipe',
      stderr: 'pipe',
      windowsHide: true,
    });
  } catch (err) {
    return { code: -2, stdout: '', stderr: (err as Error).message, timedOut: false };
  }

  let killed = false;
  let timedOut = false;
  const poll = setInterval(() => {
    if (!killed && proc.exitCode === null && isCancelled()) {
      killed = true;
      try { proc.kill(); } catch { /* ignore */ }
    }
  }, 200);

  const timer = setTimeout(() => {
    if (proc.exitCode === null) {
      timedOut = true;
      try { proc.kill(); } catch { /* ignore */ }
    }
  }, timeoutMs);

  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout as ReadableStream).text(),
    new Response(proc.stderr as ReadableStream).text(),
    proc.exited,
  ]);
  clearInterval(poll);
  clearTimeout(timer);

  if (killed) throw new DownloadCancelled('已取消（外置转写已终止）');
  return { code, stdout, stderr, timedOut };
}

/** 供 `doctor` 只读诊断外置转写配置状态；默认关闭不算告警或失败。 */
export function checkTranscribeConfig(cfg?: TranscribeConfig): {
  level: 'ok' | 'warn';
  detail: string;
  action?: string;
} {
  if (!cfg?.enabled) {
    return {
      level: 'ok',
      detail: '默认关闭（无字幕视频可选在 config.json 配置本机 whisper-cli / faster-whisper）',
    };
  }
  const cmd = String(cfg.command || '').trim();
  if (!cmd) {
    return {
      level: 'warn',
      detail: '已启用但未配置 command',
      action: '在用户目录 config.json 的 transcribe.command 中填写转写可执行文件',
    };
  }
  const hasSep = cmd.includes('/') || cmd.includes('\\');
  const found = hasSep ? existsSync(cmd) : Boolean(Bun.which(cmd));
  if (!found) {
    return {
      level: 'warn',
      detail: `已启用但找不到命令：${cmd}`,
      action: '安装本地转写 CLI 并加入 PATH，或在 config.json 的 transcribe.command 填完整路径',
    };
  }
  return {
    level: 'ok',
    detail: `已启用（${cmd}${cfg.language ? ` · 默认语言 ${cfg.language}` : ''}）`,
  };
}

function makeMissingEntries(
  formats: SubtitleFormat[],
  cid: number | null,
  trackLang: string,
  label: string,
  status: BiliSubtitleFile['status'],
  reason: string,
): BiliSubtitleFile[] {
  return formats.map((format) => ({
    cid,
    lang: trackLang,
    requestedLang: trackLang,
    label,
    ai: true,
    source: 'transcribe',
    format,
    status,
    path: null,
    count: 0,
    reason,
  }));
}

function attachTranscribeFailure<T extends ArtifactInput & { warnings?: string[] }>(
  out: T,
  entries: BiliSubtitleFile[],
  warning: string,
): T {
  const prevSubs = out.subtitles || [];
  const nextSubs = prevSubs.length ? [...prevSubs, ...entries] : entries;
  const warnings = [...(out.warnings || []), warning];
  return {
    ...out,
    warnings,
    subtitles: nextSubs,
    ...(out.srtStatus ? {} : {
      srt: null,
      srtStatus: entries[0]?.status || 'transcribe_failed',
      srtCid: entries[0]?.cid ?? null,
      srtLang: entries[0]?.lang ?? null,
      srtCount: 0,
      srtReason: entries[0]?.reason ?? warning,
    }),
  };
}

function formatContentFor(
  fmt: SubtitleFormat,
  cues: TextCue[],
  meta: { platform: string; sourceId?: string | null; cid?: number | null; lang: string; label: string },
): string {
  if (fmt === 'srt') return cuesToSrt(cues);
  if (fmt === 'txt') return cuesToTxt(cues);
  return toTranscribedSubtitleJson(cues, meta);
}

/**
 * 在主媒体落盘后按需执行外置转写钩子：
 * - 若未请求 `opts.transcribe` 或已有官方 CC 字幕成功落盘，则直接原样返回；
 * - 若档案中已有该资源同语言的转写产物且未 `--force`，直接复用（缺失格式由已有 SRT/JSON 衍生）；
 * - 若本机未在 `config.json` 启用外置转写，保留主媒体并明确登记 `transcribe_disabled` 缺失项与提示。
 */
export async function applyTranscribeHook<T extends ArtifactInput & { warnings?: string[] }>(
  out: T,
  outDir: string,
  opts: DownloadOptions,
  cfg?: Config,
): Promise<T> {
  if (!opts.transcribe) return out;

  const existingSubs = out.subtitles || [];
  const hasSavedOfficial = existingSubs.some((s) => s.status === 'saved' && !!s.path)
    || (!!out.srt && out.srtStatus === 'saved');
  if (hasSavedOfficial) return out;

  const config = cfg ?? loadConfig();
  const tcfg = config.transcribe;
  const formats = canonicalSubFormats(opts);
  const langHint = transcribeLanguage(opts.transcribeLang) || transcribeLanguage(tcfg?.language);
  const trackLang = langHint && langHint.toLowerCase() !== 'auto' ? `transcribe-${langHint}` : 'transcribe';
  const label = langHint && langHint.toLowerCase() !== 'auto' ? `外置转写 (${langHint})` : '外置转写';
  const cid = out.source.platform === 'bilibili' ? (out.srtCid ?? null) : null;

  // 1. 必须存在本地已落盘的音视频主文件（图文/纯正文/纯歌词不触发转写）
  const mediaPath = out.source.primary && out.path ? resolve(out.path) : '';
  const safeMedia = mediaPath ? jailedPath(outDir, mediaPath) : null;
  let validMedia = false;
  if (safeMedia) {
    try {
      const st = lstatSync(safeMedia);
      validMedia = st.isFile() && st.size > 0;
    } catch { validMedia = false; }
  }
  if (!validMedia || !safeMedia) {
    const reason = '当前任务没有可转写的本地音视频文件（图集、纯正文或纯歌词任务跳过转写）';
    return attachTranscribeFailure(out, makeMissingEntries(formats, cid, trackLang, label, 'unsupported', reason), reason);
  }

  // 2. 优先复用 ts-archive.sqlite 中已落盘且完好的转写产物（切换目录模板后同样命中）
  const archivedByFormat = new Map<SubtitleFormat, { path: string; count: number | null }>();
  if (!opts.force && out.source.sourceId) {
    for (const fmt of formats) {
      const hit = findArchivedArtifact({
        platform: out.source.platform,
        sourceId: out.source.sourceId,
        cid: cid ?? 0,
        kind: 'subtitle',
        language: trackLang,
        ext: fmt,
        actualFormat: 'transcribe',
        outDir,
      });
      if (hit) archivedByFormat.set(fmt, { path: hit.path, count: hit.subtitleCount });
    }
  }

  const missingFormats = formats.filter((fmt) => !archivedByFormat.has(fmt));
  const stem = safeMedia.replace(/\.[^.\\/]+$/, '');
  const metaForJson = {
    platform: out.source.platform,
    sourceId: out.source.sourceId,
    cid,
    lang: trackLang,
    label,
  };

  let cues: TextCue[] | null = null;
  // 若需要补齐的仅是衍生格式且已有归档 SRT/JSON，直接本地衍生，避免重复跑外部转写
  if (missingFormats.length > 0 && !opts.force && out.source.sourceId) {
    for (const seedFmt of ['srt', 'json'] as const) {
      const seed = archivedByFormat.get(seedFmt) || (() => {
        const hit = findArchivedArtifact({
          platform: out.source.platform,
          sourceId: out.source.sourceId!,
          cid: cid ?? 0,
          kind: 'subtitle',
          language: trackLang,
          ext: seedFmt,
          actualFormat: 'transcribe',
          outDir,
        });
        return hit ? { path: hit.path, count: hit.subtitleCount } : undefined;
      })();
      if (!seed) continue;
      try {
        const raw = readFileSync(seed.path, 'utf8');
        const parsed = seedFmt === 'srt' ? parseSrtCues(raw) : parseTranscriptJson(raw);
        if (parsed.length) {
          cues = parsed;
          break;
        }
      } catch { /* 继续尝试外部转写 */ }
    }
  }

  // 3. 确实需要调用外部转写 CLI
  if (missingFormats.length > 0 && !cues) {
    if (!tcfg?.enabled || !tcfg.command?.trim()) {
      const reason = '外置转写默认关闭，请在本地 config.json 中配置 transcribe.enabled=true 与转写 CLI 命令（不内置模型）';
      return attachTranscribeFailure(out, makeMissingEntries(formats, cid, trackLang, label, 'transcribe_disabled', reason), reason);
    }
    if (isCancelled()) throw new DownloadCancelled('已取消');

    const timeoutMs = Math.max(10, Math.min(3600, tcfg.timeoutSec || DEFAULT_TRANSCRIBE_TIMEOUT_SEC)) * 1000;
    const tmpDir = mkdtempSync(join(tmpdir(), 'vdacc-transcribe-'));
    try {
      const outBase = join(tmpDir, 'transcript');
      const srtPath = `${outBase}.srt`;
      let audioPath = safeMedia;

      if (tcfg.extractAudio !== false && extname(safeMedia).toLowerCase() !== '.wav') {
        const wavPath = join(tmpDir, 'input.wav');
        const ff = await runFfmpeg(
          ['-y', '-i', safeMedia, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wavPath],
          { timeoutMs },
        );
        if (ff.code !== 0 || !existsSync(wavPath)) {
          const detail = ff.code === -2
            ? '未找到 ffmpeg，无法抽取转写音轨'
            : `ffmpeg 抽取转写音轨失败（退出码 ${ff.code}）`;
          return attachTranscribeFailure(out, makeMissingEntries(formats, cid, trackLang, label, 'transcribe_failed', detail), detail);
        }
        audioPath = wavPath;
      }

      if (isCancelled()) throw new DownloadCancelled('已取消');
      const expandedArgs = expandTranscribeArgs(tcfg.args, {
        audio: audioPath,
        input: safeMedia,
        outDir: tmpDir,
        outBase,
        srt: srtPath,
        lang: langHint || 'auto',
      });
      const run = await runExternalCommand(tcfg.command.trim(), expandedArgs, timeoutMs);
      if (run.timedOut) {
        const reason = `外置转写超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`;
        return attachTranscribeFailure(out, makeMissingEntries(formats, cid, trackLang, label, 'transcribe_failed', reason), reason);
      }
      if (run.code !== 0) {
        const snippet = (run.stderr || run.stdout || '').trim().split(/\r?\n/).slice(-2).join(' ').slice(0, 160);
        const reason = run.code === -2
          ? `找不到外置转写命令：${tcfg.command.trim()}`
          : `外置转写失败（退出码 ${run.code}${snippet ? `：${snippet}` : ''}）`;
        return attachTranscribeFailure(out, makeMissingEntries(formats, cid, trackLang, label, 'transcribe_failed', reason), reason);
      }

      const parsed = parseTranscriptOutput({ tmpDir, srtPath, outBase, stdout: run.stdout });
      if (!parsed.length) {
        const reason = '外置转写执行结束但未产出有效字幕内容（请确认参数模板输出 .srt/.json 或标准时间轴）';
        return attachTranscribeFailure(out, makeMissingEntries(formats, cid, trackLang, label, 'transcribe_failed', reason), reason);
      }
      cues = parsed;
    } finally {
      try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  // 4. 落盘缺失格式并汇总所有格式条目
  const results: BiliSubtitleFile[] = [];
  for (const fmt of formats) {
    const cached = archivedByFormat.get(fmt);
    if (cached) {
      results.push({
        cid,
        lang: trackLang,
        requestedLang: trackLang,
        label,
        ai: true,
        source: 'transcribe',
        format: fmt,
        status: 'saved',
        path: cached.path,
        count: cached.count ?? (cues?.length || 0),
        reason: null,
        skipped: true,
      });
      continue;
    }
    const dest = resolve(`${stem}.${trackLang}.${fmt}`);
    if (!jailedPath(outDir, dirname(dest), false)) {
      const reason = '转写产物路径越出授权输出目录';
      results.push({
        cid, lang: trackLang, requestedLang: trackLang, label, ai: true, source: 'transcribe',
        format: fmt, status: 'write_failed', path: null, count: 0, reason,
      });
      continue;
    }
    try {
      const text = formatContentFor(fmt, cues!, metaForJson);
      writeTextAtomic(dest, text);
      if (!jailedPath(outDir, dest)) {
        try { unlinkSync(dest); } catch { /* ignore */ }
        throw new Error('落盘文件不在授权输出目录内');
      }
      results.push({
        cid,
        lang: trackLang,
        requestedLang: trackLang,
        label,
        ai: true,
        source: 'transcribe',
        format: fmt,
        status: 'saved',
        path: dest,
        count: cues!.length,
        reason: null,
        skipped: false,
      });
    } catch (err) {
      results.push({
        cid,
        lang: trackLang,
        requestedLang: trackLang,
        label,
        ai: true,
        source: 'transcribe',
        format: fmt,
        status: 'write_failed',
        path: null,
        count: 0,
        reason: `转写字幕写入失败：${(err as Error).message}`,
      });
    }
  }

  const saved = results.filter((r) => r.status === 'saved' && r.path);
  const primarySub = saved.find((r) => r.format === 'srt') || saved[0] || results[0];
  const warnings = [...(out.warnings || [])];
  if (out.srtStatus && out.srtStatus !== 'saved' && out.srtStatus !== 'not_requested' && saved.length) {
    warnings.push(`原视频无可用官方字幕（${out.srtReason || out.srtStatus}），已通过外置转写生成 ${saved.map((s) => s.format).join('/')} 字幕`);
  }

  return {
    ...out,
    warnings,
    subtitles: results,
    srt: primarySub?.path ?? null,
    srtStatus: primarySub?.status ?? 'transcribe_failed',
    srtCid: cid,
    srtLang: primarySub?.lang ?? trackLang,
    srtCount: primarySub?.count ?? 0,
    srtReason: primarySub?.reason ?? null,
  };
}
