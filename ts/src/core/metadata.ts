/**
 * 统一结构化元数据标准产物（`metadata.json`）。
 *
 * 目标：为外部 AI Agent 与本地素材库（FTS5）提供跨平台一致的一手元信息（标题、作者、简介、
 * 标签、发布时间、分 P 目录、章节时间轴、字幕轨、音画档位等），不夹带任何 AI 推断结论。
 *
 * 与 `ts-archive.sqlite` 兼容：当 `!force` 时先按 `(platform, sourceId, cid, kind='metadata')`
 * 查找已登记且仍在 root `outDir` 内的归档文件，切换子目录模板后不会重复落盘。
 */
import { join } from 'node:path';
import { findArchivedArtifact } from './archive';
import { writeJsonAtomic } from './storage';
import type { ArchiveItemMeta, AudioFormat, BiliChapter, BiliSubtitleTrack, Media, Part } from './types';

/** 从已解析的 `Media` 对象提取供本地档案索引使用的轻量条目摘要。 */
export function mediaItemMeta(media?: Media | null): ArchiveItemMeta | undefined {
  if (!media) return undefined;
  return {
    title: media.title || undefined,
    author: media.author || undefined,
    desc: media.desc || undefined,
    tags: media.tags?.length ? [...media.tags] : undefined,
    sourceUrl: media.source_url || undefined,
    publishedAt: media.publishedAt ?? null,
  };
}

export interface MediaMetadata {
  schema: 1;
  platform: string;
  sourceId: string;
  url: string;
  title: string;
  author: string;
  authorId?: string | null;
  desc?: string | null;
  tags?: string[];
  publishedAt?: number | string | null;
  durationMs?: number | null;
  thumbnail?: string | null;
  cid?: number | null;
  album?: string | null;
  parts?: Array<Pick<Part, 'index' | 'title' | 'duration_ms' | 'url' | 'cid'>>;
  chapters?: BiliChapter[];
  subtitleTracks?: BiliSubtitleTrack[];
  actualFormat?: Partial<AudioFormat> | null;
  extra?: Record<string, unknown>;
  collectedAt: string;
}

export interface MetadataBuildInput {
  platform: string;
  sourceId: string;
  url: string;
  title: string;
  author?: string | null;
  authorId?: string | null;
  desc?: string | null;
  tags?: string[];
  publishedAt?: number | string | null;
  durationMs?: number | null;
  thumbnail?: string | null;
  cid?: number | null;
  album?: string | null;
  parts?: Part[];
  chapters?: BiliChapter[];
  subtitleTracks?: BiliSubtitleTrack[];
  actualFormat?: Partial<AudioFormat> | null;
  extra?: Record<string, unknown>;
}

/** 构造统一 `schema: 1` 的元数据对象，省略空值噪声字段。 */
export function buildMediaMetadata(input: MetadataBuildInput): MediaMetadata {
  const tags = (input.tags || []).map((t) => String(t || '').trim()).filter(Boolean);
  const out: MediaMetadata = {
    schema: 1,
    platform: input.platform,
    sourceId: input.sourceId,
    url: input.url,
    title: String(input.title || '').trim(),
    author: String(input.author || '').trim(),
    collectedAt: new Date().toISOString(),
  };
  if (input.authorId) out.authorId = String(input.authorId).trim();
  if (input.desc && String(input.desc).trim()) out.desc = String(input.desc).trim();
  if (tags.length) out.tags = [...new Set(tags)];
  if (input.publishedAt !== undefined && input.publishedAt !== null && input.publishedAt !== '') {
    out.publishedAt = input.publishedAt;
  }
  if (typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) && input.durationMs > 0) {
    out.durationMs = Math.round(input.durationMs);
  }
  if (input.thumbnail) out.thumbnail = input.thumbnail;
  if (typeof input.cid === 'number' && input.cid > 0) out.cid = input.cid;
  if (input.album && String(input.album).trim()) out.album = String(input.album).trim();
  if (input.parts?.length) {
    out.parts = input.parts.map((p) => ({
      index: p.index,
      title: p.title,
      duration_ms: p.duration_ms ?? null,
      url: p.url,
      ...(p.cid !== undefined ? { cid: p.cid } : {}),
    }));
  }
  if (input.chapters?.length) out.chapters = input.chapters;
  if (input.subtitleTracks?.length) out.subtitleTracks = input.subtitleTracks;
  if (input.actualFormat?.id) {
    out.actualFormat = {
      id: input.actualFormat.id,
      ...(input.actualFormat.label ? { label: input.actualFormat.label } : {}),
      ...(input.actualFormat.ext ? { ext: input.actualFormat.ext } : {}),
      ...(input.actualFormat.bitrate !== undefined ? { bitrate: input.actualFormat.bitrate } : {}),
    };
  }
  if (input.extra && Object.keys(input.extra).length) out.extra = input.extra;
  return out;
}

export interface SaveMetadataOptions {
  /** 传 `true` 时写入 `join(base, 'metadata.json')`（用于商品/图集目录）；否则写入 `${base}.metadata.json`。 */
  inDirectory?: boolean;
  /** 持久档案上下文：命中已有归档且非 `force` 时直接复用旧路径。 */
  archive?: {
    outDir: string;
    platform: string;
    sourceId: string | null;
    cid?: number | null;
    force?: boolean;
  };
}

/** 原子保存 `metadata.json`（优先复用持久档案，避免切换目录模板时重复写入）。 */
export function saveMetadataArtifact(
  basePathOrDir: string,
  data: Record<string, unknown>,
  opts: SaveMetadataOptions = {},
): { path: string; skipped: boolean } {
  const arc = opts.archive;
  if (arc && !arc.force && arc.sourceId && arc.outDir) {
    const hit = findArchivedArtifact({
      platform: arc.platform,
      sourceId: arc.sourceId,
      cid: arc.cid ?? 0,
      kind: 'metadata',
      ext: 'json',
      outDir: arc.outDir,
    });
    if (hit) return { path: hit.path, skipped: true };
  }
  const dest = opts.inDirectory ? join(basePathOrDir, 'metadata.json') : `${basePathOrDir}.metadata.json`;
  writeJsonAtomic(dest, data);
  return { path: dest, skipped: false };
}

export interface IndexedMetadataSummary {
  title: string;
  author: string;
  desc: string;
  tags: string[];
  sourceUrl: string;
  publishedAt: string;
  extraText: string;
}

/** 从任意平台 `metadata.json`（含小红书与统一标准结构）抽取用于 FTS5 索引的干净文本字段。 */
export function extractMetadataForIndex(raw: unknown): IndexedMetadataSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const title = String(obj.displayTitle || obj.title || '').trim();
  const author = String(obj.author || obj.shopName || '').trim();
  const desc = String(obj.desc || '').trim();
  const tags = Array.isArray(obj.tags)
    ? obj.tags.map((t) => String(t || '').trim()).filter(Boolean)
    : [];
  const sourceUrl = String(obj.url || obj.sourceUrl || '').trim();
  let publishedAt = '';
  if (typeof obj.publishedAt === 'number' && Number.isFinite(obj.publishedAt) && obj.publishedAt > 0) {
    const ms = obj.publishedAt < 1e12 ? obj.publishedAt * 1000 : obj.publishedAt;
    publishedAt = new Date(ms).toISOString();
  } else if (typeof obj.publishedAt === 'string' && obj.publishedAt.trim()) {
    publishedAt = obj.publishedAt.trim();
  }

  const pieces: string[] = [];
  if (desc) pieces.push(desc);
  if (typeof obj.album === 'string' && obj.album.trim()) pieces.push(obj.album.trim());
  if (Array.isArray(obj.parts)) {
    for (const p of obj.parts) {
      if (p && typeof p === 'object' && typeof (p as any).title === 'string') {
        pieces.push((p as any).title);
      }
    }
  }
  if (Array.isArray(obj.chapters)) {
    for (const ch of obj.chapters) {
      if (ch && typeof ch === 'object' && typeof (ch as any).title === 'string') {
        pieces.push((ch as any).title);
      }
    }
  }
  if (obj.extra && typeof obj.extra === 'object') {
    const ex = obj.extra as Record<string, unknown>;
    if (typeof ex.musicTitle === 'string' && ex.musicTitle.trim()) pieces.push(ex.musicTitle.trim());
  }

  return {
    title,
    author,
    desc,
    tags,
    sourceUrl,
    publishedAt,
    extraText: pieces.join('\n'),
  };
}
