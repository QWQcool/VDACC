/**
 * Markdown 知识库 Bundle 导出核心（适配 Obsidian / Notion）。
 *
 * 将已登记的图文（小红书 / 微信公众号 / 抖音图文）、播客、或 B 站视频字幕 + 章节打包为
 * 相对路径干净、离线可读的 `<bundle>/index.md` + `<bundle>/assets/*` 目录。
 *
 * 边界说明：
 * - 所有源文件路径均通过非符号链接 + `jailedPath(outDir, ...)` 校验，禁止越界读取；
 * - 默认导出到 `<outDir>/_exports/<bundle>` 并登记 `kind='markdown'` 档案记录，
 *   但故意不写入 `TEXT_ARTIFACT_KINDS` / FTS5，避免重复索引与破坏 `read(source_id)` 唯一性；
 * - HTTP / MCP 入口不暴露 `exportRoot`，只有本机 CLI 允许 `--export-dir`。
 */
import { randomUUID } from 'node:crypto';
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { normalizePathKey, recordArtifacts } from './archive';
import { parseSubtitleFileCues, type SubtitleCue } from './bilingual_subtitles';
import { readMediaChapters } from './clip';
import { VdlError } from './errors';
import { safeName } from './naming';
import { jailedPath } from './security';
import { MAX_TEXT_FILE_BYTES } from './text_read';
import type { ArchiveItemMeta, BiliChapter, DownloadArtifact } from './types';

export type MarkdownExportStyle = 'standard' | 'obsidian';

export interface MarkdownExportOptions {
  outDir: string;
  candidates: DownloadArtifact[];
  itemMeta?: ArchiveItemMeta | null;
  style?: unknown;
  subtitleLang?: string;
  includeTimestamps?: boolean;
  includeAssets?: boolean;
  includeMedia?: boolean;
  includeMainMedia?: boolean;
  overwrite?: boolean;
  exportRoot?: string;
  record?: boolean;
  skipFfprobe?: boolean;
}

export interface MarkdownExportAsset {
  kind: string;
  relativePath: string;
  path: string;
  bytes: number;
}

export interface MarkdownExportResult {
  schema: 2;
  ok: true;
  platform: string;
  sourceId: string;
  cid?: number | null;
  title: string;
  style: MarkdownExportStyle;
  bundleDir: string;
  markdownPath: string;
  path: string;
  assetsDir: string | null;
  assets: MarkdownExportAsset[];
  stats: {
    images: number;
    media: number;
    chapters: number;
    subtitleCues: number;
    lyricsLines: number;
    hasNote: boolean;
    brokenLinks: number;
  };
  warnings: string[];
  artifacts: DownloadArtifact[];
}

const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'avif']);
const VIDEO_EXTS = new Set(['mp4', 'mov', 'webm', 'mkv', 'm4v']);
const AUDIO_EXTS = new Set(['mp3', 'm4a', 'flac', 'ogg', 'wav', 'aac', 'opus']);
const MAX_COMPANION_MEDIA_BYTES = 64 * 1024 * 1024;
const MAX_MAIN_MEDIA_BYTES = 256 * 1024 * 1024;

const NOTE_HEADER_RE = /^(?:标题|作者|公众号|节目|链接|发布时间|归属地|标签|时长|摘要)：/;
const GALLERY_PLATFORMS = new Set(['wechat', 'xiaohongshu', 'douyin', 'douyin-shop']);
const SUBTITLE_LANG_PREF = ['zh-cn', 'zh-hans', 'zh', 'zh-hk', 'zh-tw', 'ai-zh', 'en-us', 'en'];

const NATURAL_COLLATOR = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

function normalizeStyle(raw: unknown): MarkdownExportStyle {
  if (raw === undefined || raw === null || raw === '') return 'standard';
  const s = String(raw).trim().toLowerCase();
  if (s === 'standard' || s === 'obsidian') return s;
  throw new VdlError('bad_input', `不支持的导出样式：${raw}（可选 standard / obsidian）`);
}

function assertSafeOutFile(outDir: string, rawPath: string): { safePath: string; size: number } {
  const resolved = resolve(rawPath);
  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatSync(resolved);
  } catch {
    throw new VdlError('not_found', `源文件不存在或无法访问：${basename(resolved)}`);
  }
  if (lst.isSymbolicLink()) {
    throw new VdlError('forbidden', `安全边界：拒绝读取符号链接文件 ${basename(resolved)}`);
  }
  const safePath = jailedPath(outDir, resolved, true);
  if (!safePath) {
    throw new VdlError('forbidden', `安全边界：文件路径不在授权输出目录内：${basename(resolved)}`);
  }
  const st = statSync(safePath);
  if (!st.isFile() || st.size <= 0) {
    throw new VdlError('not_found', `源文件为空或不是普通文件：${basename(resolved)}`);
  }
  return { safePath, size: st.size };
}

function readSafeTextFile(outDir: string, rawPath: string): string {
  const { safePath, size } = assertSafeOutFile(outDir, rawPath);
  if (size > MAX_TEXT_FILE_BYTES) {
    throw new VdlError('too_large', `文本文件过大（${size} 字节，上限 ${MAX_TEXT_FILE_BYTES} 字节）`);
  }
  return readFileSync(safePath, 'utf8').replace(/^\uFEFF/, '');
}

function ensureNonSymlinkDir(dirPath: string, label: string): string {
  const resolved = resolve(dirPath);
  try {
    const lst = lstatSync(resolved);
    if (lst.isSymbolicLink()) {
      throw new VdlError('forbidden', `安全边界：${label} 不允许为符号链接`);
    }
    if (!lst.isDirectory()) {
      throw new VdlError('bad_input', `${label} 路径已被非目录文件占用`);
    }
    return resolved;
  } catch (err) {
    if (err instanceof VdlError) throw err;
  }
  mkdirSync(resolved, { recursive: true });
  return resolved;
}

function writeFileAtomic(dest: string, content: string): void {
  const part = `${dest}.${randomUUID()}.part`;
  try {
    writeFileSync(part, content, 'utf8');
    renameSync(part, dest);
  } catch (err) {
    rmSync(part, { force: true });
    throw err;
  }
}

function copyFileAtomic(src: string, dest: string): void {
  const part = `${dest}.${randomUUID()}.part`;
  try {
    copyFileSync(src, part);
    renameSync(part, dest);
  } catch (err) {
    rmSync(part, { force: true });
    throw err;
  }
}

/** 去除引擎写入 `note.txt` 顶部且与 YAML Frontmatter / 标题块重复的元信息行。 */
export function stripDuplicateNoteHeader(raw: string): string {
  const normalized = String(raw || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  let i = 0;
  while (i < lines.length && NOTE_HEADER_RE.test(lines[i])) {
    i += 1;
  }
  if (i > 0 && (i >= lines.length || lines[i].trim() === '')) {
    while (i < lines.length && lines[i].trim() === '') i += 1;
    return lines.slice(i).join('\n').trim();
  }
  return normalized.trim();
}

function isExternalOrAnchor(target: string): boolean {
  return /^(?:https?:|mailto:|data:|#)/i.test(target.trim());
}

/** 校验生成的 Markdown 中所有本地相对链接与 Obsidian 双链是否都在 Bundle 目录内且真实非空。 */
export function verifyMarkdownBundleLinks(bundleDir: string, markdown: string): { valid: number; broken: string[] } {
  const stripped = String(markdown || '').replace(/```[\s\S]*?```/g, '');
  const targets: string[] = [];

  const wikiRe = /!?\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = wikiRe.exec(stripped)) !== null) {
    const t = m[1].trim();
    if (t && !isExternalOrAnchor(t)) targets.push(t);
  }

  const mdRe = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  while ((m = mdRe.exec(stripped)) !== null) {
    const t = m[1].trim().replace(/^<|>$/g, '');
    if (t && !isExternalOrAnchor(t)) targets.push(t);
  }

  let valid = 0;
  const broken: string[] = [];
  for (const rawTarget of targets) {
    let decoded = rawTarget;
    try {
      decoded = decodeURIComponent(rawTarget);
    } catch {
      // 保留原始字符串做路径核验
    }
    const cleanRel = decoded.split('#')[0];
    if (!cleanRel) continue;
    const abs = resolve(bundleDir, cleanRel);
    try {
      const lst = lstatSync(abs);
      if (lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0) {
        broken.push(rawTarget);
        continue;
      }
      const safe = jailedPath(bundleDir, abs, true);
      if (!safe) {
        broken.push(rawTarget);
        continue;
      }
      valid += 1;
    } catch {
      broken.push(rawTarget);
    }
  }
  return { valid, broken };
}

function formatClock(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) {
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatPublishedAt(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return new Date(value < 1e12 ? value * 1000 : value).toISOString();
  }
  if (typeof value === 'string' && value.trim()) return value.trim();
  return '';
}

function normalizeChapters(raw: unknown): BiliChapter[] {
  if (!Array.isArray(raw)) return [];
  const out: BiliChapter[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] as Record<string, unknown> | null;
    if (!ch || typeof ch !== 'object') continue;
    const startMs = ch.startMs ?? ch.start_ms;
    const endMs = ch.endMs ?? ch.end_ms;
    if (typeof startMs === 'number' && typeof endMs === 'number' && Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
      out.push({
        title: typeof ch.title === 'string' && ch.title.trim() ? ch.title.trim() : `第 ${i + 1} 章`,
        startMs: Math.max(0, Math.round(startMs)),
        endMs: Math.round(endMs),
      });
    }
  }
  return out.sort((a, b) => a.startMs - b.startMs);
}

function bilibiliTimeUrl(sourceUrl: string, ms: number): string | null {
  if (!sourceUrl) return null;
  try {
    const u = new URL(sourceUrl);
    if (!/(^|\.)bilibili\.com$/i.test(u.hostname) || !/^\/video\//i.test(u.pathname)) return null;
    u.searchParams.set('t', String(Math.max(0, Math.floor(ms / 1000))));
    return u.toString();
  } catch {
    return null;
  }
}

function pickSubtitleArtifact(candidates: DownloadArtifact[], requestedLang?: string): DownloadArtifact | null {
  const subs = candidates.filter((a) => {
    if (a.kind !== 'subtitle' || a.status !== 'saved' || !a.path) return false;
    const ext = (a.subtitleFormat || a.ext || extname(a.path).slice(1)).toLowerCase();
    return ext === 'srt' || ext === 'json' || ext === 'txt';
  });
  if (!subs.length) return null;

  const extRank = (a: DownloadArtifact) => {
    const ext = (a.subtitleFormat || a.ext || extname(a.path || '').slice(1)).toLowerCase();
    return ext === 'srt' ? 0 : ext === 'json' ? 1 : 2;
  };

  if (requestedLang !== undefined && requestedLang.trim() !== '') {
    const want = requestedLang.trim().toLowerCase();
    const matched = subs
      .filter((a) => String(a.language || '').trim().toLowerCase() === want)
      .sort((a, b) => extRank(a) - extRank(b));
    if (!matched.length) {
      const avail = [...new Set(subs.map((a) => a.language || 'und'))];
      throw new VdlError('not_found', `未找到指定语言的字幕：${requestedLang}（可用：${avail.join(', ')}）`);
    }
    return matched[0];
  }

  const langRank = (a: DownloadArtifact) => {
    const lang = String(a.language || '').trim().toLowerCase();
    if (a.actualFormat === 'bilingual' || lang.includes('+')) return -1;
    const idx = SUBTITLE_LANG_PREF.indexOf(lang);
    return idx >= 0 ? idx : SUBTITLE_LANG_PREF.length;
  };

  return [...subs].sort((a, b) => {
    const lDiff = langRank(a) - langRank(b);
    if (lDiff !== 0) return lDiff;
    return extRank(a) - extRank(b);
  })[0];
}

interface PendingAsset {
  group: 'cover' | 'image' | 'detail_image' | 'live_photo' | 'audio' | 'video' | 'frame' | 'contact_sheet' | 'main_media';
  sourcePath: string;
  size: number;
  ext: string;
}

function fileExtLower(filePathOrExt: string): string {
  const raw = String(filePathOrExt || '').trim();
  const ext = (raw.includes('.') || raw.includes('/') || raw.includes('\\'))
    ? extname(raw).slice(1)
    : raw;
  return ext.toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin';
}

function scanSiblingGalleryAssets(
  outDir: string,
  galleryDir: string,
  seenPaths: Set<string>,
  opts: { includeAssets: boolean; includeMedia: boolean },
  warnings: string[],
): PendingAsset[] {
  const discovered: PendingAsset[] = [];
  const subdirs: Array<{
    name: string;
    group: PendingAsset['group'];
    allowedExts: Set<string>;
    enabled: boolean;
  }> = [
    { name: 'images', group: 'image', allowedExts: IMAGE_EXTS, enabled: opts.includeAssets },
    { name: 'detail', group: 'detail_image', allowedExts: IMAGE_EXTS, enabled: opts.includeAssets },
    { name: 'live', group: 'live_photo', allowedExts: VIDEO_EXTS, enabled: opts.includeMedia },
    { name: 'media', group: 'video', allowedExts: new Set([...AUDIO_EXTS, ...VIDEO_EXTS]), enabled: opts.includeMedia },
  ];

  for (const spec of subdirs) {
    if (!spec.enabled) continue;
    const subDir = join(galleryDir, spec.name);
    let lst: ReturnType<typeof lstatSync>;
    try {
      lst = lstatSync(subDir);
    } catch {
      continue;
    }
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      if (lst.isSymbolicLink()) warnings.push(`跳过符号链接目录：${spec.name}/`);
      continue;
    }
    const safeSubDir = jailedPath(outDir, subDir, false);
    if (!safeSubDir) continue;

    let entries: string[];
    try {
      entries = readdirSync(safeSubDir).sort((a, b) => NATURAL_COLLATOR.compare(a, b));
    } catch {
      continue;
    }
    for (const name of entries) {
      if (name.startsWith('.') || name.endsWith('.part')) continue;
      const ext = fileExtLower(name);
      if (!spec.allowedExts.has(ext)) continue;
      const fullPath = join(safeSubDir, name);
      let fileStat: ReturnType<typeof lstatSync>;
      try {
        fileStat = lstatSync(fullPath);
      } catch {
        continue;
      }
      if (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.size <= 0) continue;
      const safeFile = jailedPath(outDir, fullPath, true);
      if (!safeFile) continue;
      const normKey = normalizePathKey(safeFile);
      if (seenPaths.has(normKey)) continue;
      const isMedia = spec.group === 'live_photo' || spec.group === 'video';
      if (isMedia && fileStat.size > MAX_COMPANION_MEDIA_BYTES) {
        warnings.push(`跳过超过 ${Math.round(MAX_COMPANION_MEDIA_BYTES / 1024 / 1024)} MB 的附属媒体：${spec.name}/${name}`);
        continue;
      }
      const group: PendingAsset['group'] = spec.name === 'media'
        ? (AUDIO_EXTS.has(ext) ? 'audio' : 'video')
        : spec.group;
      seenPaths.add(normKey);
      discovered.push({ group, sourcePath: safeFile, size: fileStat.size, ext });
    }
  }
  return discovered;
}

function renderMediaRef(style: MarkdownExportStyle, label: string, relPosix: string, isImage: boolean): string {
  if (style === 'obsidian') {
    return `![[${relPosix}]]`;
  }
  return isImage ? `![${label}](${relPosix})` : `[${label}](${relPosix})`;
}

/** 将已登记产物导出为离线可读、相对路径干净的 Markdown Bundle。 */
export async function exportMarkdownBundle(opts: MarkdownExportOptions): Promise<MarkdownExportResult> {
  if (!opts.candidates?.length) {
    throw new VdlError('not_found', '未找到可导出的已登记产物');
  }
  const style = normalizeStyle(opts.style);
  const includeTimestamps = opts.includeTimestamps !== false;
  const includeAssets = opts.includeAssets !== false;
  const includeMedia = opts.includeMedia !== false;
  const includeMainMedia = opts.includeMainMedia === true;
  const warnings: string[] = [];

  const first = opts.candidates[0];
  const platform = String(first.platform || opts.candidates.find((c) => c.platform)?.platform || 'media').trim();
  const sourceId = String(first.sourceId || opts.candidates.find((c) => c.sourceId)?.sourceId || '').trim();
  if (!sourceId) {
    throw new VdlError('bad_input', '缺少资源 sourceId，无法生成导出目录');
  }
  const cid = first.platform === 'bilibili' && Number(first.cid) > 0
    ? Number(first.cid)
    : (opts.candidates.find((c) => c.platform === 'bilibili' && Number(c.cid) > 0)?.cid ?? null);

  // 1. 读取 metadata.json（如有）并校验路径边界
  let metaObj: Record<string, unknown> = {};
  let galleryHintDir: string | null = null;
  const metaCand = opts.candidates.find((c) => c.kind === 'metadata' && c.status === 'saved' && !!c.path);
  if (metaCand?.path) {
    const raw = readSafeTextFile(opts.outDir, metaCand.path);
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        metaObj = parsed as Record<string, unknown>;
      }
    } catch {
      warnings.push('metadata.json 格式无效，已跳过元数据合并');
    }
    galleryHintDir = dirname(jailedPath(opts.outDir, resolve(metaCand.path), true) || resolve(metaCand.path));
  }

  // 2. 读取 note.txt（如有）并剔除重复元信息头
  let noteBody = '';
  const noteCand = opts.candidates.find((c) => c.kind === 'note' && c.status === 'saved' && !!c.path);
  if (noteCand?.path) {
    const raw = readSafeTextFile(opts.outDir, noteCand.path);
    noteBody = stripDuplicateNoteHeader(raw);
    if (!galleryHintDir) {
      galleryHintDir = dirname(jailedPath(opts.outDir, resolve(noteCand.path), true) || resolve(noteCand.path));
    }
  }

  // 3. 收集元信息（metadata.json > itemMeta > 兜底）
  const im = opts.itemMeta || undefined;
  const title = String(metaObj.displayTitle || metaObj.title || im?.title || sourceId).trim() || sourceId;
  const author = String(metaObj.author || metaObj.shopName || im?.author || '').trim();
  const album = String(metaObj.album || '').trim();
  const desc = String(metaObj.desc || im?.desc || '').trim();
  const rawTags = Array.isArray(metaObj.tags) ? metaObj.tags : (im?.tags || []);
  const tags = [...new Set(rawTags.map((t) => String(t || '').trim()).filter(Boolean))];
  const sourceUrl = String(metaObj.url || metaObj.sourceUrl || im?.sourceUrl || '').trim();
  const publishedAt = formatPublishedAt(metaObj.publishedAt ?? im?.publishedAt);
  const durationMs = typeof metaObj.durationMs === 'number' && Number.isFinite(metaObj.durationMs) && metaObj.durationMs > 0
    ? Math.round(metaObj.durationMs)
    : null;

  // 4. 收集图片、实况、内嵌音视频、关键帧与主媒体
  const pendingAssets: PendingAsset[] = [];
  const seenPaths = new Set<string>();
  let mainMediaSafePath: string | null = null;
  let mainMediaKind: string | null = null;

  const tryAddCandidateAsset = (
    cand: DownloadArtifact,
    group: PendingAsset['group'],
    maxBytes: number,
  ) => {
    if (!cand.path) return;
    const { safePath, size } = assertSafeOutFile(opts.outDir, cand.path);
    const key = normalizePathKey(safePath);
    if (seenPaths.has(key)) return;
    if (size > maxBytes) {
      warnings.push(`跳过超过 ${Math.round(maxBytes / 1024 / 1024)} MB 的文件：${basename(safePath)}`);
      return;
    }
    seenPaths.add(key);
    pendingAssets.push({ group, sourcePath: safePath, size, ext: fileExtLower(cand.ext || safePath) });
  };

  for (const cand of opts.candidates) {
    if (cand.status !== 'saved' || !cand.path) continue;
    if (cand.kind === 'cover' && includeAssets) {
      tryAddCandidateAsset(cand, 'cover', MAX_COMPANION_MEDIA_BYTES);
    } else if (cand.kind === 'image' && includeAssets) {
      tryAddCandidateAsset(cand, 'image', MAX_COMPANION_MEDIA_BYTES);
    } else if (cand.kind === 'detail_image' && includeAssets) {
      tryAddCandidateAsset(cand, 'detail_image', MAX_COMPANION_MEDIA_BYTES);
    } else if (cand.kind === 'frame' && includeAssets) {
      tryAddCandidateAsset(cand, 'frame', MAX_COMPANION_MEDIA_BYTES);
    } else if (cand.kind === 'contact_sheet' && includeAssets) {
      tryAddCandidateAsset(cand, 'contact_sheet', MAX_COMPANION_MEDIA_BYTES);
    } else if (cand.kind === 'live_photo' && includeMedia) {
      tryAddCandidateAsset(cand, 'live_photo', MAX_COMPANION_MEDIA_BYTES);
    } else if ((cand.kind === 'audio' || cand.kind === 'video')
      && (platform === 'wechat' || String(cand.actualFormat || '').startsWith('wechat-'))) {
      if (includeMedia) {
        tryAddCandidateAsset(cand, cand.kind, MAX_COMPANION_MEDIA_BYTES);
      }
    } else if (cand.kind === 'video' || cand.kind === 'media' || cand.kind === 'audio') {
      const { safePath } = assertSafeOutFile(opts.outDir, cand.path);
      if (!mainMediaSafePath || (mainMediaKind === 'audio' && cand.kind !== 'audio')) {
        mainMediaSafePath = safePath;
        mainMediaKind = cand.kind;
      }
      if (includeMainMedia) {
        tryAddCandidateAsset(cand, 'main_media', MAX_MAIN_MEDIA_BYTES);
      }
    }
  }

  // 图集/公众号目录补扫 sibling 子目录（因为 archive.ts 故意不入库单张图片记录）
  if (galleryHintDir) {
    const isRootOutDir = normalizePathKey(galleryHintDir) === normalizePathKey(opts.outDir);
    const hasGalleryDb = existsSync(join(galleryHintDir, '.vdacc-gallery.sqlite'));
    if (!isRootOutDir && (hasGalleryDb || GALLERY_PLATFORMS.has(platform))) {
      pendingAssets.push(
        ...scanSiblingGalleryAssets(opts.outDir, galleryHintDir, seenPaths, { includeAssets, includeMedia }, warnings),
      );
    }
  }

  // 5. 读取章节（优先 metadata.json，缺失时按需 ffprobe）
  let chapters = normalizeChapters(metaObj.chapters);
  if (!chapters.length && mainMediaSafePath && (mainMediaKind === 'video' || mainMediaKind === 'media') && opts.skipFfprobe !== true) {
    chapters = await readMediaChapters(mainMediaSafePath, opts.candidates, opts.outDir);
  }

  // 6. 读取字幕
  const subCand = pickSubtitleArtifact(opts.candidates, opts.subtitleLang);
  let subtitleCues: SubtitleCue[] = [];
  let subtitleLines: string[] = [];
  let subtitleLangLabel = '';
  if (subCand?.path) {
    const subText = readSafeTextFile(opts.outDir, subCand.path);
    const subExt = (subCand.subtitleFormat || subCand.ext || extname(subCand.path).slice(1)).toLowerCase();
    subtitleLangLabel = String(subCand.language || '').trim();
    if (subExt === 'txt') {
      subtitleLines = subText.replace(/\r\n?/g, '\n').split('\n').map((s) => s.trim()).filter(Boolean);
    } else {
      subtitleCues = parseSubtitleFileCues(subText, subExt);
    }
  }

  // 7. 读取歌词
  const lyricsCand = opts.candidates.find((c) => c.kind === 'lyrics' && c.status === 'saved' && !!c.path);
  const transCand = opts.candidates.find((c) => c.kind === 'lyrics_translation' && c.status === 'saved' && !!c.path);
  const lyricsText = lyricsCand?.path ? readSafeTextFile(opts.outDir, lyricsCand.path).replace(/\r\n?/g, '\n').trim() : '';
  const lyricsTransText = transCand?.path ? readSafeTextFile(opts.outDir, transCand.path).replace(/\r\n?/g, '\n').trim() : '';
  const lyricsLines = lyricsText ? lyricsText.split('\n').filter((l) => l.trim()).length : 0;

  const hasText = Boolean(noteBody || desc || subtitleCues.length || subtitleLines.length || lyricsText || chapters.length);
  if (!hasText && !pendingAssets.length) {
    throw new VdlError('bad_input', '当前条目没有可导出的文本、字幕、章节或图片素材');
  }

  // 8. 准备导出目录（默认 <outDir>/_exports/<bundle>）
  const useExternalRoot = Boolean(opts.exportRoot && opts.exportRoot.trim());
  const exportsRoot = useExternalRoot
    ? ensureNonSymlinkDir(opts.exportRoot!, '导出目录')
    : (() => {
      const realOut = jailedPath(opts.outDir, opts.outDir, false);
      if (!realOut) throw new VdlError('forbidden', '授权输出目录不存在或不可访问');
      const rootDir = ensureNonSymlinkDir(join(realOut, '_exports'), '_exports 目录');
      const safeRoot = jailedPath(opts.outDir, rootDir, false);
      if (!safeRoot) throw new VdlError('forbidden', '安全边界：_exports 目录越界');
      return safeRoot;
    })();

  const baseFolder = `${safeName(title, 48, platform)}_${safeName(platform, 16, 'media')}_${safeName(sourceId, 24, 'item')}${cid ? `_cid${cid}` : ''}`;
  let bundleDir = join(exportsRoot, baseFolder);
  if (opts.overwrite === false) {
    let idx = 2;
    while (existsSync(bundleDir) && idx < 1000) {
      bundleDir = join(exportsRoot, `${baseFolder}_${idx}`);
      idx += 1;
    }
  }
  bundleDir = ensureNonSymlinkDir(bundleDir, '导出 Bundle 目录');
  if (!useExternalRoot && !jailedPath(opts.outDir, bundleDir, false)) {
    throw new VdlError('forbidden', '安全边界：导出 Bundle 目录越界');
  }

  // 9. 复制素材至 <bundleDir>/assets/
  const copiedAssets: MarkdownExportAsset[] = [];
  let assetsDir: string | null = null;
  if (pendingAssets.length) {
    assetsDir = ensureNonSymlinkDir(join(bundleDir, 'assets'), 'assets 目录');
    const counters = new Map<string, number>();
    const nameFor = (group: PendingAsset['group'], ext: string): string => {
      if (group === 'cover') return `cover.${ext}`;
      if (group === 'main_media') return `media.${ext}`;
      const n = (counters.get(group) || 0) + 1;
      counters.set(group, n);
      const pad = String(n).padStart(2, '0');
      const prefix = group === 'detail_image' ? 'detail' : group === 'live_photo' ? 'live' : group;
      return `${prefix}_${pad}.${ext}`;
    };
    for (const item of pendingAssets) {
      const fileName = nameFor(item.group, item.ext);
      const destPath = join(assetsDir, fileName);
      copyFileAtomic(item.sourcePath, destPath);
      const st = statSync(destPath);
      copiedAssets.push({
        kind: item.group,
        relativePath: `assets/${fileName}`,
        path: resolve(destPath),
        bytes: st.size,
      });
    }
  }

  // 10. 组装 YAML Frontmatter 与 Markdown 正文
  const mdLines: string[] = [];
  mdLines.push('---');
  mdLines.push(`title: ${JSON.stringify(title)}`);
  mdLines.push(`platform: ${JSON.stringify(platform)}`);
  mdLines.push(`source_id: ${JSON.stringify(sourceId)}`);
  if (cid) mdLines.push(`cid: ${cid}`);
  if (author) mdLines.push(`author: ${JSON.stringify(author)}`);
  if (album) mdLines.push(`album: ${JSON.stringify(album)}`);
  if (sourceUrl) mdLines.push(`source_url: ${JSON.stringify(sourceUrl)}`);
  if (publishedAt) mdLines.push(`published_at: ${JSON.stringify(publishedAt)}`);
  if (durationMs) mdLines.push(`duration: ${JSON.stringify(formatClock(durationMs))}`);
  if (tags.length) {
    mdLines.push('tags:');
    for (const tag of tags) mdLines.push(`  - ${JSON.stringify(tag)}`);
  }
  mdLines.push(`style: ${JSON.stringify(style)}`);
  mdLines.push('exported_by: "vdacc"');
  mdLines.push('---');
  mdLines.push('');
  mdLines.push(`# ${title}`);
  mdLines.push('');

  const metaItems: string[] = [];
  if (author) metaItems.push(`- **作者**：${author}`);
  if (album) metaItems.push(`- **专辑/节目**：${album}`);
  metaItems.push(`- **来源**：\`${platform}\` / \`${sourceId}\`${cid ? ` (CID \`${cid}\`)` : ''}`);
  if (publishedAt) metaItems.push(`- **发布时间**：${publishedAt}`);
  if (durationMs) metaItems.push(`- **时长**：${formatClock(durationMs)}`);
  if (tags.length) metaItems.push(`- **标签**：${tags.map((t) => `\`${t}\``).join(' ')}`);
  if (sourceUrl) metaItems.push(`- **原始链接**：[${sourceUrl}](${sourceUrl})`);

  if (style === 'obsidian') {
    mdLines.push('> [!info] 来源信息');
    for (const line of metaItems) mdLines.push(`> ${line}`);
  } else {
    for (const line of metaItems) mdLines.push(`> ${line.replace(/^- /, '')}`);
  }
  mdLines.push('');

  const covers = copiedAssets.filter((a) => a.kind === 'cover');
  const images = copiedAssets.filter((a) => a.kind === 'image');
  const details = copiedAssets.filter((a) => a.kind === 'detail_image');
  const lives = copiedAssets.filter((a) => a.kind === 'live_photo');
  const embeddedAudios = copiedAssets.filter((a) => a.kind === 'audio');
  const embeddedVideos = copiedAssets.filter((a) => a.kind === 'video');
  const frames = copiedAssets.filter((a) => a.kind === 'frame' || a.kind === 'contact_sheet');
  const mainCopied = copiedAssets.filter((a) => a.kind === 'main_media');

  for (const cov of covers) {
    mdLines.push(renderMediaRef(style, '封面', cov.relativePath, true));
    mdLines.push('');
  }

  const effectiveBody = noteBody || desc;
  if (effectiveBody) {
    mdLines.push('## 正文');
    mdLines.push('');
    mdLines.push(effectiveBody);
    mdLines.push('');
  }
  // 只有 note 正文与 desc 明显不同且非包含关系时才补充简介
  if (noteBody && desc && !noteBody.includes(desc) && desc !== noteBody) {
    mdLines.push('## 简介');
    mdLines.push('');
    mdLines.push(desc);
    mdLines.push('');
  }

  if (images.length) {
    mdLines.push('## 配图');
    mdLines.push('');
    images.forEach((img, idx) => {
      mdLines.push(renderMediaRef(style, `配图 ${idx + 1}`, img.relativePath, true));
      mdLines.push('');
    });
  }

  if (details.length) {
    mdLines.push('## 详情长图');
    mdLines.push('');
    details.forEach((img, idx) => {
      mdLines.push(renderMediaRef(style, `详情图 ${idx + 1}`, img.relativePath, true));
      mdLines.push('');
    });
  }

  if (lives.length) {
    mdLines.push('## 实况视频');
    mdLines.push('');
    lives.forEach((lv, idx) => {
      mdLines.push(style === 'obsidian'
        ? renderMediaRef(style, `实况视频 ${idx + 1}`, lv.relativePath, false)
        : `- ${renderMediaRef(style, `实况视频 ${idx + 1}`, lv.relativePath, false)}`);
    });
    mdLines.push('');
  }

  if (embeddedAudios.length || embeddedVideos.length) {
    mdLines.push('## 内嵌音视频');
    mdLines.push('');
    embeddedAudios.forEach((a, idx) => {
      mdLines.push(style === 'obsidian'
        ? renderMediaRef(style, `内嵌音频 ${idx + 1}`, a.relativePath, false)
        : `- ${renderMediaRef(style, `内嵌音频 ${idx + 1}`, a.relativePath, false)}`);
    });
    embeddedVideos.forEach((v, idx) => {
      mdLines.push(style === 'obsidian'
        ? renderMediaRef(style, `内嵌视频 ${idx + 1}`, v.relativePath, false)
        : `- ${renderMediaRef(style, `内嵌视频 ${idx + 1}`, v.relativePath, false)}`);
    });
    mdLines.push('');
  }

  if (frames.length) {
    mdLines.push('## 关键帧');
    mdLines.push('');
    frames.forEach((f, idx) => {
      const label = f.kind === 'contact_sheet' ? `关键帧拼图 ${idx + 1}` : `关键帧 ${idx + 1}`;
      mdLines.push(renderMediaRef(style, label, f.relativePath, true));
      mdLines.push('');
    });
  }

  if (chapters.length) {
    mdLines.push('## 章节目录');
    mdLines.push('');
    for (const ch of chapters) {
      const rangeLabel = `${formatClock(ch.startMs)} – ${formatClock(ch.endMs)}`;
      const jumpUrl = bilibiliTimeUrl(sourceUrl, ch.startMs);
      if (jumpUrl) {
        mdLines.push(`- [${rangeLabel}](${jumpUrl}) ${ch.title}`);
      } else {
        mdLines.push(`- **${rangeLabel}** ${ch.title}`);
      }
    }
    mdLines.push('');
  }

  if (subtitleCues.length || subtitleLines.length) {
    mdLines.push(`## 字幕文稿${subtitleLangLabel ? `（${subtitleLangLabel}）` : ''}`);
    mdLines.push('');
    const formatCueLine = (cue: SubtitleCue): string => {
      const text = cue.content.replace(/\n+/g, ' / ');
      if (!includeTimestamps) return text;
      const clock = formatClock(cue.from_ms);
      const jumpUrl = bilibiliTimeUrl(sourceUrl, cue.from_ms);
      return jumpUrl ? `- [**${clock}**](${jumpUrl}) ${text}` : `- **${clock}** ${text}`;
    };

    if (subtitleCues.length && chapters.length) {
      const intro = subtitleCues.filter((c) => c.from_ms < chapters[0].startMs);
      if (intro.length) {
        mdLines.push('### 开场');
        mdLines.push('');
        for (const cue of intro) mdLines.push(formatCueLine(cue));
        mdLines.push('');
      }
      for (let i = 0; i < chapters.length; i += 1) {
        const ch = chapters[i];
        const next = chapters[i + 1];
        const upper = next ? next.startMs : ch.endMs;
        const bucket = subtitleCues.filter((c) => c.from_ms >= ch.startMs && c.from_ms < upper);
        mdLines.push(`### ${formatClock(ch.startMs)} ${ch.title}`);
        mdLines.push('');
        if (bucket.length) {
          for (const cue of bucket) mdLines.push(formatCueLine(cue));
        } else {
          mdLines.push('（本段无字幕）');
        }
        mdLines.push('');
      }
      const lastEnd = chapters[chapters.length - 1].endMs;
      const tail = subtitleCues.filter((c) => c.from_ms >= lastEnd);
      if (tail.length) {
        mdLines.push('### 其余内容');
        mdLines.push('');
        for (const cue of tail) mdLines.push(formatCueLine(cue));
        mdLines.push('');
      }
    } else if (subtitleCues.length) {
      for (const cue of subtitleCues) mdLines.push(formatCueLine(cue));
      mdLines.push('');
    } else {
      for (const line of subtitleLines) mdLines.push(line);
      mdLines.push('');
    }
  }

  if (lyricsText) {
    mdLines.push('## 歌词');
    mdLines.push('');
    mdLines.push(lyricsText);
    mdLines.push('');
    if (lyricsTransText) {
      mdLines.push('### 译文');
      mdLines.push('');
      mdLines.push(lyricsTransText);
      mdLines.push('');
    }
  }

  if (mainCopied.length) {
    mdLines.push('## 媒体文件');
    mdLines.push('');
    for (const m of mainCopied) {
      mdLines.push(style === 'obsidian'
        ? renderMediaRef(style, '媒体文件', m.relativePath, false)
        : `- ${renderMediaRef(style, '媒体文件', m.relativePath, false)}`);
    }
    mdLines.push('');
  } else if (mainMediaSafePath) {
    mdLines.push('## 本地媒体记录');
    mdLines.push('');
    mdLines.push(`- 原始主媒体文件未复制进导出包：\`${basename(mainMediaSafePath)}\``);
    mdLines.push('');
  }

  const markdown = mdLines.join('\n').trimEnd() + '\n';
  const linkCheck = verifyMarkdownBundleLinks(bundleDir, markdown);
  if (linkCheck.broken.length > 0) {
    throw new VdlError('internal', `导出校验失败，检测到 ${linkCheck.broken.length} 条无效相对链接：${linkCheck.broken.slice(0, 5).join(', ')}`);
  }

  const markdownPath = join(bundleDir, 'index.md');
  writeFileAtomic(markdownPath, markdown);
  const mdSize = statSync(markdownPath).size;

  const artifact: DownloadArtifact = {
    kind: 'markdown',
    platform,
    sourceId,
    requestedFormat: `markdown-${style}`,
    actualFormat: style === 'obsidian' ? 'markdown-obsidian' : 'markdown-standard',
    status: 'saved',
    path: resolve(markdownPath),
    bytes: mdSize,
    ext: 'md',
    reason: null,
    ...(platform === 'bilibili' ? { cid: cid ?? null } : {}),
  };

  if (opts.record !== false && !useExternalRoot) {
    recordArtifacts([artifact], opts.outDir);
  }

  const imageCount = covers.length + images.length + details.length + frames.length;
  const mediaCount = lives.length + embeddedAudios.length + embeddedVideos.length + mainCopied.length;

  return {
    schema: 2,
    ok: true,
    platform,
    sourceId,
    ...(platform === 'bilibili' ? { cid: cid ?? null } : {}),
    title,
    style,
    bundleDir: resolve(bundleDir),
    markdownPath: resolve(markdownPath),
    path: resolve(markdownPath),
    assetsDir: assetsDir ? resolve(assetsDir) : null,
    assets: copiedAssets,
    stats: {
      images: imageCount,
      media: mediaCount,
      chapters: chapters.length,
      subtitleCues: subtitleCues.length || subtitleLines.length,
      lyricsLines,
      hasNote: Boolean(effectiveBody),
      brokenLinks: 0,
    },
    warnings,
    artifacts: [artifact],
  };
}
