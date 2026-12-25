/**
 * 持久下载档案（`ts-archive.sqlite`）：独立于最近 100 条任务热历史，按稳定资源标识和产物维度登记已核对的文件。
 *
 * 为什么按需打开并在 finally 关闭连接：Windows 下单测和短命令频繁创建、清理临时目录，
 * 持有常驻 SQLite 句柄会在清理目录时触发 EBUSY。只在读写期间短暂持锁，进程崩了也不会坏库。
 */
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, extname, resolve } from 'node:path';
import { jobStorePath } from './backend';
import { releaseDest, reserveDest } from './dest';
import { docKeyOf, extractArtifactIndexText, tokenizeForFts } from './library_text';
import { jailedPath } from './security';
import type { ArchiveItemMeta, BiliSubtitleFile, DownloadArtifact } from './types';

const HASH_MAX_BYTES = 4 * 1024 * 1024;

export const archivePath = () => resolve(
  process.env.VDL_ARCHIVE || joinPath(dirname(jobStorePath()), 'ts-archive.sqlite'),
);

function joinPath(dir: string, file: string): string {
  return dir.endsWith('\\') || dir.endsWith('/') ? dir + file : dir + '/' + file;
}

/** 规范化路径键，屏蔽 Windows 盘符大小写与斜杠差异。 */
export function normalizePathKey(p: string): string {
  const abs = resolve(p);
  let real = abs;
  try { real = realpathSync(abs); } catch { /* 目标尚未创建时退回规范绝对路径 */ }
  const slash = real.replace(/\\/g, '/');
  return process.platform === 'win32' ? slash.toLowerCase() : slash;
}

export interface ArchiveRecord {
  platform: string;
  sourceId: string;
  cid: number;
  kind: string;
  language: string;
  ext: string;
  actualFormat: string;
  outDir: string;
  path: string;
  pathNorm: string;
  bytes: number;
  mtimeMs: number;
  sha256: string | null;
  subtitleCount: number | null;
  subtitleAi: boolean | null;
  subtitleLabel: string | null;
  requestedLang: string;
  chaptersEmbedded: boolean;
  recordedAt: number;
}

export interface ArchiveQuery {
  platform: string;
  sourceId: string;
  cid?: number | null;
  kind: string;
  language?: string;
  ext?: string;
  actualFormat?: string | null;
  outDir: string;
  requestedLang?: string;
  requireChapters?: boolean;
}

export const ARCHIVE_SCHEMA = `
CREATE TABLE IF NOT EXISTS artifacts (
  platform          TEXT NOT NULL,
  source_id         TEXT NOT NULL,
  cid               INTEGER NOT NULL DEFAULT 0,
  kind              TEXT NOT NULL,
  language          TEXT NOT NULL DEFAULT '',
  ext               TEXT NOT NULL DEFAULT '',
  actual_format     TEXT NOT NULL DEFAULT '',
  out_dir           TEXT NOT NULL,
  path              TEXT NOT NULL,
  path_norm         TEXT NOT NULL,
  bytes             INTEGER NOT NULL,
  mtime_ms          INTEGER NOT NULL,
  sha256            TEXT,
  subtitle_count    INTEGER,
  subtitle_ai       INTEGER,
  subtitle_label    TEXT,
  requested_lang    TEXT NOT NULL DEFAULT '',
  chapters_embedded INTEGER NOT NULL DEFAULT 0,
  recorded_at       INTEGER NOT NULL,
  PRIMARY KEY (platform, source_id, cid, kind, language, ext, actual_format, out_dir)
);
CREATE INDEX IF NOT EXISTS idx_archive_lookup ON artifacts (platform, source_id, cid, out_dir);
CREATE INDEX IF NOT EXISTS idx_archive_path ON artifacts (path_norm, recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_archive_path ON artifacts (path_norm);
CREATE TABLE IF NOT EXISTS asset_meta (
  platform     TEXT NOT NULL,
  source_id    TEXT NOT NULL,
  cid          INTEGER NOT NULL DEFAULT 0,
  out_dir      TEXT NOT NULL,
  title        TEXT NOT NULL DEFAULT '',
  author       TEXT NOT NULL DEFAULT '',
  desc         TEXT NOT NULL DEFAULT '',
  tags         TEXT NOT NULL DEFAULT '',
  source_url   TEXT NOT NULL DEFAULT '',
  published_at TEXT NOT NULL DEFAULT '',
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (platform, source_id, cid, out_dir)
);
CREATE TABLE IF NOT EXISTS text_docs (
  doc_key      TEXT PRIMARY KEY,
  platform     TEXT NOT NULL,
  source_id    TEXT NOT NULL,
  cid          INTEGER NOT NULL DEFAULT 0,
  kind         TEXT NOT NULL,
  language     TEXT NOT NULL DEFAULT '',
  ext          TEXT NOT NULL DEFAULT '',
  out_dir      TEXT NOT NULL,
  path         TEXT NOT NULL DEFAULT '',
  title        TEXT NOT NULL DEFAULT '',
  author       TEXT NOT NULL DEFAULT '',
  tags         TEXT NOT NULL DEFAULT '',
  body         TEXT NOT NULL DEFAULT '',
  recorded_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_text_docs_lookup ON text_docs (platform, source_id, cid, out_dir);
CREATE VIRTUAL TABLE IF NOT EXISTS library_fts USING fts5(
  doc_key UNINDEXED,
  platform UNINDEXED,
  source_id UNINDEXED,
  cid UNINDEXED,
  kind UNINDEXED,
  out_dir UNINDEXED,
  title_idx,
  author_idx,
  tags_idx,
  body_idx,
  tokenize = 'unicode61'
);
`;

const SCHEMA = ARCHIVE_SCHEMA;

function withDb<T>(create: boolean, fallback: T, fn: (db: Database) => T): T {
  const file = archivePath();
  if (!create && !existsSync(file)) return fallback;
  let db: Database | null = null;
  try {
    if (create) mkdirSync(dirname(file), { recursive: true });
    db = new Database(file, create ? { create: true } : { readonly: true });
    db.exec('PRAGMA busy_timeout=3000');
    if (create) db.exec(SCHEMA);
    return fn(db);
  } catch (err) {
    console.error('[archive]', (err as Error).message);
    return fallback;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function rowToRecord(row: any): ArchiveRecord {
  return {
    platform: String(row.platform),
    sourceId: String(row.source_id),
    cid: Number(row.cid || 0),
    kind: String(row.kind),
    language: String(row.language || ''),
    ext: String(row.ext || ''),
    actualFormat: String(row.actual_format || ''),
    outDir: String(row.out_dir),
    path: String(row.path),
    pathNorm: String(row.path_norm),
    bytes: Number(row.bytes),
    mtimeMs: Number(row.mtime_ms),
    sha256: row.sha256 == null ? null : String(row.sha256),
    subtitleCount: row.subtitle_count == null ? null : Number(row.subtitle_count),
    subtitleAi: row.subtitle_ai == null ? null : row.subtitle_ai === 1,
    subtitleLabel: row.subtitle_label == null ? null : String(row.subtitle_label),
    requestedLang: String(row.requested_lang || ''),
    chaptersEmbedded: row.chapters_embedded === 1,
    recordedAt: Number(row.recorded_at),
  };
}

/** 核对归档文件仍在输出目录 jail 内、大小匹配且未被篡改。 */
export function verifyArchivedFile(record: ArchiveRecord, outDir: string): boolean {
  if (!jailedPath(outDir, record.path)) return false;
  try {
    const stat = lstatSync(record.path);
    if (!stat.isFile() || stat.size <= 0 || stat.size !== record.bytes) return false;
    if (record.sha256) return sha256File(record.path) === record.sha256;
    return Math.abs(Math.floor(stat.mtimeMs) - record.mtimeMs) <= 2;
  } catch {
    return false;
  }
}

/** 将本次已验证落盘的产物写入持久档案并增量更新 FTS5 索引；商城图集仍沿用目录清单，B站缺有效 CID 不登记。 */
export function recordArtifacts(
  artifacts: DownloadArtifact[],
  outDir: string,
  meta?: { subtitles?: BiliSubtitleFile[]; chaptersEmbedded?: boolean; item?: ArchiveItemMeta },
): number {
  const candidates = (artifacts || []).filter((a) => {
    if (a.status !== 'saved' || !a.path || !a.sourceId || a.kind === 'image' || a.kind === 'detail_image' || a.kind === 'live_photo') return false;
    if (a.platform === 'douyin-shop' && a.kind !== 'metadata') return false;
    if (a.platform === 'bilibili' && !(Number(a.cid) > 0)) return false;
    return true;
  });
  if (!candidates.length) return 0;

  const outKey = normalizePathKey(outDir);
  const subs = meta?.subtitles || [];
  const rows: Array<Record<string, string | number | null>> = [];
  const extractedByKey = new Map<string, { body: string }>();
  const metaFromJson = new Map<string, {
    title: string; author: string; desc: string; tags: string[]; sourceUrl: string; publishedAt: string;
  }>();
  const now = Date.now();

  for (const a of candidates) {
    const filePath = resolve(a.path!);
    if (!jailedPath(outDir, filePath)) continue;
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(filePath);
    } catch { continue; }
    if (!stat.isFile() || stat.size <= 0) continue;

    const pathNorm = normalizePathKey(filePath);
    const ext = (a.subtitleFormat || a.ext || '').toLowerCase();
    const cid = a.platform === 'bilibili' ? Number(a.cid) : 0;
    const sha256 = stat.size <= HASH_MAX_BYTES ? sha256File(filePath) : null;
    const subMeta = a.kind === 'subtitle'
      ? subs.find((s) => s.status === 'saved' && s.path && normalizePathKey(s.path) === pathNorm && s.format === ext)
      : undefined;

    rows.push({
      $platform: a.platform,
      $source_id: a.sourceId!,
      $cid: cid,
      $kind: a.kind,
      $language: a.language || '',
      $ext: ext,
      $actual_format: a.actualFormat || '',
      $out_dir: outKey,
      $path: filePath,
      $path_norm: pathNorm,
      $bytes: stat.size,
      $mtime_ms: Math.floor(stat.mtimeMs),
      $sha256: sha256,
      $subtitle_count: subMeta ? subMeta.count : null,
      $subtitle_ai: subMeta?.ai === undefined ? null : (subMeta.ai ? 1 : 0),
      $subtitle_label: subMeta?.label ?? null,
      $requested_lang: subMeta ? (subMeta.requestedLang || '') : (a.kind === 'subtitle' ? (a.language || '') : ''),
      $chapters_embedded: (a.kind === 'video' && meta?.chaptersEmbedded) ? 1 : 0,
      $recorded_at: now,
    });

    const extracted = extractArtifactIndexText(a.kind, ext, filePath);
    if (extracted) {
      const dKey = docKeyOf({
        platform: a.platform, sourceId: a.sourceId!, cid, kind: a.kind,
        language: a.language || '', ext, outDirNorm: outKey,
      });
      extractedByKey.set(dKey, { body: extracted.body });
      if (extracted.metadata) {
        const assetKey = `${a.platform}\0${a.sourceId!}\0${cid}`;
        metaFromJson.set(assetKey, extracted.metadata);
      }
    }
  }
  if (!rows.length) return 0;

  const formatPub = (v: number | string | null | undefined): string => {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      return new Date(v < 1e12 ? v * 1000 : v).toISOString();
    }
    return typeof v === 'string' ? v.trim() : '';
  };

  return withDb(true, 0, (db) => {
    const stmt = db.query(`
      INSERT OR REPLACE INTO artifacts (
        platform, source_id, cid, kind, language, ext, actual_format, out_dir,
        path, path_norm, bytes, mtime_ms, sha256, subtitle_count, subtitle_ai,
        subtitle_label, requested_lang, chapters_embedded, recorded_at
      ) VALUES (
        $platform, $source_id, $cid, $kind, $language, $ext, $actual_format, $out_dir,
        $path, $path_norm, $bytes, $mtime_ms, $sha256, $subtitle_count, $subtitle_ai,
        $subtitle_label, $requested_lang, $chapters_embedded, $recorded_at
      )
    `);
    const getAssetMeta = db.query(
      'SELECT * FROM asset_meta WHERE platform = ? AND source_id = ? AND cid = ? AND out_dir = ?',
    );
    const putAssetMeta = db.query(`
      INSERT OR REPLACE INTO asset_meta (
        platform, source_id, cid, out_dir, title, author, desc, tags, source_url, published_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const putDoc = db.query(`
      INSERT OR REPLACE INTO text_docs (
        doc_key, platform, source_id, cid, kind, language, ext, out_dir,
        path, title, author, tags, body, recorded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const delFts = db.query('DELETE FROM library_fts WHERE doc_key = ?');
    const putFts = db.query(`
      INSERT INTO library_fts (
        doc_key, platform, source_id, cid, kind, out_dir,
        title_idx, author_idx, tags_idx, body_idx
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const upsertIndexDoc = (
      docKey: string, platform: string, sourceId: string, cid: number,
      kind: string, language: string, ext: string, path: string,
      title: string, author: string, tags: string, body: string, recordedAt: number,
    ) => {
      putDoc.run(docKey, platform, sourceId, cid, kind, language, ext, outKey, path, title, author, tags, body, recordedAt);
      delFts.run(docKey);
      putFts.run(
        docKey, platform, sourceId, cid, kind, outKey,
        tokenizeForFts(title), tokenizeForFts(author), tokenizeForFts(tags), tokenizeForFts(body),
      );
    };

    db.exec('BEGIN IMMEDIATE');
    try {
      const assets = new Map<string, { platform: string; sourceId: string; cid: number; samplePath: string }>();
      for (const row of rows) {
        stmt.run(row);
        const p = String(row.$platform);
        const s = String(row.$source_id);
        const c = Number(row.$cid || 0);
        const aKey = `${p}\0${s}\0${c}`;
        if (!assets.has(aKey)) assets.set(aKey, { platform: p, sourceId: s, cid: c, samplePath: String(row.$path) });
      }

      const resolvedMeta = new Map<string, { title: string; author: string; desc: string; tags: string }>();
      for (const [aKey, info] of assets) {
        const prev = getAssetMeta.get(info.platform, info.sourceId, info.cid, outKey) as any;
        const fromJson = metaFromJson.get(aKey);
        const fromCall = meta?.item;
        const title = String(fromJson?.title || fromCall?.title || prev?.title || '').trim();
        const author = String(fromJson?.author || fromCall?.author || prev?.author || '').trim();
        const desc = String(fromJson?.desc || fromCall?.desc || prev?.desc || '').trim();
        const tagsList = fromJson?.tags?.length ? fromJson.tags : (fromCall?.tags?.length ? fromCall.tags : []);
        const tags = tagsList.length ? [...new Set(tagsList)].join(' ') : String(prev?.tags || '').trim();
        const sourceUrl = String(fromJson?.sourceUrl || fromCall?.sourceUrl || prev?.source_url || '').trim();
        const publishedAt = fromJson?.publishedAt || formatPub(fromCall?.publishedAt) || String(prev?.published_at || '').trim();

        putAssetMeta.run(info.platform, info.sourceId, info.cid, outKey, title, author, desc, tags, sourceUrl, publishedAt, now);
        const displayTitle = title || basename(info.samplePath).replace(/\.[^.]+$/, '');
        resolvedMeta.set(aKey, { title: displayTitle, author, desc, tags });

        const assetDocKey = docKeyOf({
          platform: info.platform, sourceId: info.sourceId, cid: info.cid,
          kind: 'asset', language: '', ext: '', outDirNorm: outKey,
        });
        upsertIndexDoc(
          assetDocKey, info.platform, info.sourceId, info.cid, 'asset', '', '', info.samplePath,
          displayTitle, author, tags, [desc, info.sourceId].filter(Boolean).join('\n'), now,
        );
      }

      for (const row of rows) {
        const p = String(row.$platform);
        const s = String(row.$source_id);
        const c = Number(row.$cid || 0);
        const k = String(row.$kind);
        const lang = String(row.$language || '');
        const ext = String(row.$ext || '');
        const dKey = docKeyOf({ platform: p, sourceId: s, cid: c, kind: k, language: lang, ext, outDirNorm: outKey });
        const hit = extractedByKey.get(dKey);
        if (!hit) continue;
        const am = resolvedMeta.get(`${p}\0${s}\0${c}`) || { title: '', author: '', desc: '', tags: '' };
        upsertIndexDoc(dKey, p, s, c, k, lang, ext, String(row.$path), am.title, am.author, am.tags, hit.body, now);
      }

      db.exec('COMMIT');
      return rows.length;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  });
}

/** 按稳定资源标识查找并核验磁盘上仍完好的历史产物。 */
export function findArchivedArtifact(query: ArchiveQuery): ArchiveRecord | null {
  return findArchiveTarget(query, false);
}

function findArchiveTarget(query: ArchiveQuery, allowRepair: boolean): ArchiveRecord | null {
  if (!query.sourceId || !query.outDir) return null;
  if (query.platform === 'bilibili' && !(Number(query.cid) > 0)) return null;
  const outKey = normalizePathKey(query.outDir);
  const cid = query.platform === 'bilibili' ? Number(query.cid) : 0;

  return withDb(false, null, (db) => {
    const clauses = ['platform = $platform', 'source_id = $source_id', 'cid = $cid', 'kind = $kind', 'out_dir = $out_dir'];
    const params: Record<string, string | number> = {
      $platform: query.platform,
      $source_id: query.sourceId,
      $cid: cid,
      $kind: query.kind,
      $out_dir: outKey,
    };
    if (query.language !== undefined) {
      clauses.push('language = $language');
      params.$language = query.language;
    }
    if (query.ext !== undefined) {
      clauses.push('ext = $ext');
      params.$ext = query.ext.toLowerCase();
    }
    if (query.actualFormat !== undefined) {
      clauses.push('actual_format = $actual_format');
      params.$actual_format = query.actualFormat || '';
    }
    if (query.requestedLang !== undefined) {
      clauses.push('requested_lang = $requested_lang');
      params.$requested_lang = query.requestedLang;
    }
    if (query.requireChapters) {
      clauses.push('chapters_embedded = 1');
    }
    const rows = db.query(`SELECT * FROM artifacts WHERE ${clauses.join(' AND ')} ORDER BY recorded_at DESC`).all(params);
    let repairTarget: ArchiveRecord | null = null;
    for (const raw of rows) {
      const record = rowToRecord(raw);
      if (verifyArchivedFile(record, query.outDir)) return record;
      // 旧模板下的主文件损坏时仍在原位修复，避免新路径下载成功而旧路径继续损坏。
      if (allowRepair && !repairTarget && jailedPath(query.outDir, record.path)) repairTarget = record;
    }
    return repairTarget;
  });
}

/** 按磁盘路径反查档案登记归属，避免分 P 换序后误覆盖或误复用其他 CID 的文件。 */
export function findArchiveOwnerByPath(filePath: string): ArchiveRecord | null {
  const norm = normalizePathKey(filePath);
  return withDb(false, null, (db) => {
    const row = db.query('SELECT * FROM artifacts WHERE path_norm = ? ORDER BY recorded_at DESC LIMIT 1').get(norm);
    return row ? rowToRecord(row) : null;
  });
}

/** 热历史与批次缺件检查也要遵守同一份主媒体档案，防止同大小的损坏绕过引擎核验。 */
export function matchesMediaArchive(file: DownloadArtifact, outDir: string): boolean {
  if (!file.path || !['audio', 'video', 'media'].includes(file.kind)) return true;
  const owner = findArchiveOwnerByPath(file.path);
  if (!owner) return true;
  return owner.platform === file.platform && owner.sourceId === file.sourceId
    && owner.cid === (file.cid || 0) && owner.kind === file.kind
    && owner.actualFormat === (file.actualFormat || '') && verifyArchivedFile(owner, outDir);
}

/** 已登记的主媒体只凭档案核验复用；旧版未登记的非空文件保留原有兼容行为。 */
export function reserveMediaDestination(query: ArchiveQuery, defaultPath: string, force = false, allowUnarchived = true) {
  const archived = force ? null : findArchiveTarget(query, true);
  const target = archived?.path || defaultPath;
  const dir = dirname(target);
  const ext = extname(target);
  const stem = basename(target, ext);
  for (let n = 1; ; n++) {
    const dest = reserveDest(dir, n === 1 ? basename(target) : `${stem} (${n})${ext}`);
    try {
      if (!existsSync(dest)) return { dest, reuse: false };
      const owner = findArchiveOwnerByPath(dest);
      const foreign = owner && (owner.platform !== query.platform || owner.sourceId !== query.sourceId
        || owner.cid !== (query.cid || 0) || owner.kind !== query.kind || owner.actualFormat !== query.actualFormat);
      if (foreign || (!owner && !allowUnarchived)) {
        // 文件名模板可能让不同资源或档位同名，继续找空闲目标，避免覆盖别的素材。
        releaseDest(dest);
        continue;
      }
      const stat = lstatSync(dest);
      const intact = !force && (owner ? verifyArchivedFile(owner, query.outDir)
        : stat.isFile() && stat.size > 0 && !!jailedPath(query.outDir, dest));
      return { dest, reuse: intact };
    } catch (err) {
      releaseDest(dest);
      throw err;
    }
  }
}

/** 列出归档产物，供诊断和后续批次核对。 */
export function listArchivedArtifacts(
  filter: { platform?: string; sourceId?: string; cid?: number; outDir?: string; limit?: number } = {},
): ArchiveRecord[] {
  return withDb(false, [], (db) => {
    const clauses: string[] = [];
    const params: Record<string, string | number> = {};
    if (filter.platform) { clauses.push('platform = $platform'); params.$platform = filter.platform; }
    if (filter.sourceId) { clauses.push('source_id = $source_id'); params.$source_id = filter.sourceId; }
    if (filter.cid !== undefined) { clauses.push('cid = $cid'); params.$cid = filter.cid; }
    if (filter.outDir) { clauses.push('out_dir = $out_dir'); params.$out_dir = normalizePathKey(filter.outDir); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(500, Math.trunc(filter.limit || 200)));
    const rows = db.query(`SELECT * FROM artifacts ${where} ORDER BY recorded_at DESC LIMIT ${limit}`).all(params);
    return rows.map(rowToRecord);
  });
}

/** 读取持久档案中某条资源的最近一条 `asset_meta` 摘要（只读，供 Markdown 导出补全标题/作者/标签）。 */
export function getArchivedAssetMeta(
  filter: { platform?: string; sourceId: string; cid?: number; outDir?: string },
): { title: string; author: string; desc: string; tags: string[]; sourceUrl: string; publishedAt: string } | null {
  if (!filter.sourceId) return null;
  return withDb(false, null, (db) => {
    const clauses: string[] = ['source_id = $source_id'];
    const params: Record<string, string | number> = { $source_id: filter.sourceId };
    if (filter.platform) { clauses.push('platform = $platform'); params.$platform = filter.platform; }
    if (filter.cid !== undefined) { clauses.push('cid = $cid'); params.$cid = filter.cid; }
    if (filter.outDir) { clauses.push('out_dir = $out_dir'); params.$out_dir = normalizePathKey(filter.outDir); }
    const row = db.query(
      `SELECT title, author, desc, tags, source_url, published_at FROM asset_meta WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC LIMIT 1`,
    ).get(params) as Record<string, unknown> | null;
    if (!row) return null;
    const rawTags = String(row.tags || '').trim();
    return {
      title: String(row.title || '').trim(),
      author: String(row.author || '').trim(),
      desc: String(row.desc || '').trim(),
      tags: rawTags ? rawTags.split(/\s+/).filter(Boolean) : [],
      sourceUrl: String(row.source_url || '').trim(),
      publishedAt: String(row.published_at || '').trim(),
    };
  });
}

export interface BatchArchiveCandidate {
  key: string;
  platform: string;
  sourceId: string;
  cid?: number | null;
}

/**
 * 批量检查一组资源在指定输出目录下是否已有完好落盘的目标产物（供列表增量同步 `--only-new` 使用）。
 *
 * 一次只打开 SQLite 只读连接并逐条调用 `verifyArchivedFile` 核验磁盘文件仍在且未被篡改；
 * B 站收藏夹/合集条目列表不含 `cid`，此时按 `(platform='bilibili', source_id)` 匹配任意已落盘分 P，
 * 而多 P 列表带明确 `cid` 时按精确 `cid` 匹配，避免 P1 已下导致 P2 被跳过。
 */
export function findArchivedKeysForBatch(
  items: BatchArchiveCandidate[],
  outDir: string,
  kinds: string[] = ['video', 'audio', 'media'],
): Set<string> {
  const archived = new Set<string>();
  if (!items.length || !outDir) return archived;
  const cleanKinds = kinds.filter(Boolean);
  if (!cleanKinds.length) return archived;
  const outKey = normalizePathKey(outDir);

  return withDb(false, archived, (db) => {
    const kindPlaceholders = cleanKinds.map(() => '?').join(', ');
    const stmtWithCid = db.query(
      `SELECT * FROM artifacts WHERE platform = ? AND source_id = ? AND cid = ? AND out_dir = ? AND kind IN (${kindPlaceholders}) ORDER BY recorded_at DESC`,
    );
    const stmtAnyBiliCid = db.query(
      `SELECT * FROM artifacts WHERE platform = 'bilibili' AND source_id = ? AND cid > 0 AND out_dir = ? AND kind IN (${kindPlaceholders}) ORDER BY recorded_at DESC`,
    );

    for (const item of items) {
      if (!item.platform || !item.sourceId) continue;
      let rows: any[];
      if (item.platform === 'bilibili' && !(Number(item.cid) > 0)) {
        rows = stmtAnyBiliCid.all(item.sourceId, outKey, ...cleanKinds) as any[];
      } else {
        const cid = item.platform === 'bilibili' ? Number(item.cid) : 0;
        rows = stmtWithCid.all(item.platform, item.sourceId, cid, outKey, ...cleanKinds) as any[];
      }
      for (const raw of rows) {
        const record = rowToRecord(raw);
        if (verifyArchivedFile(record, outDir)) {
          archived.add(item.key);
          break;
        }
      }
    }
    return archived;
  });
}

/** 检查单个资源在指定输出目录下是否已有完好落盘的目标产物。 */
export function hasArchivedItem(query: {
  platform: string;
  sourceId: string;
  cid?: number | null;
  kinds?: string[];
  outDir: string;
}): boolean {
  const found = findArchivedKeysForBatch(
    [{ key: 'single', platform: query.platform, sourceId: query.sourceId, cid: query.cid }],
    query.outDir,
    query.kinds,
  );
  return found.has('single');
}
