/**
 * 本地素材库检索（SQLite FTS5，纯本地零模型依赖）。
 *
 * 依托 `ts-archive.sqlite` 中的 `artifacts`、`asset_meta`、`text_docs` 与 `library_fts`：
 * - 写入产物时增量更新索引；旧版数据库首次检索或显式 `--reindex` 时自动补建索引；
 * - 支持按关键词（1/2/多字中文 + 英文混合）、平台、作者、产物类型、时间窗口分页查询；
 * - 每条命中均返回可直接传给 MCP `read` / HTTP `/api/read` 的 `readRef`，不泄露任意路径。
 */
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { basename, dirname } from 'node:path';

import {
  ARCHIVE_SCHEMA, archivePath, normalizePathKey, verifyArchivedFile, type ArchiveRecord,
} from './archive';
import { VdlError } from './errors';
import {
  buildFtsQuery, buildSnippet, docKeyOf, extractArtifactIndexText, parseTimeFilter, tokenizeForFts,
} from './library_text';
import { jailedPath } from './security';
import { TEXT_ARTIFACT_EXTS, TEXT_ARTIFACT_KINDS } from './text_read';

export interface LibrarySearchOptions {
  q?: string;
  platform?: string;
  author?: string;
  kind?: string;
  since?: string | number;
  until?: string | number;
  outDir?: string;
  limit?: number;
  offset?: number;
  reindex?: boolean;
}

export interface LibraryArtifactHit {
  kind: string;
  language: string | null;
  ext: string | null;
  bytes: number;
  path: string;
  readable: boolean;
}

export interface LibraryReadRef {
  platform: string;
  source_id: string;
  cid?: number;
  kind?: string;
  language?: string;
  subtitle_format?: string;
}

export interface LibraryItem {
  platform: string;
  sourceId: string;
  cid: number | null;
  title: string | null;
  author: string | null;
  tags: string[];
  sourceUrl: string | null;
  publishedAt: string | null;
  recordedAt: number;
  matchedKind: string;
  snippet: string | null;
  artifacts: LibraryArtifactHit[];
  readRef: LibraryReadRef | null;
}

export interface LibrarySearchResult {
  ok: true;
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  nextOffset: number | null;
  reindexed?: { indexedAssets: number; indexedDocs: number };
  items: LibraryItem[];
}

const READ_PRIORITY = ['note', 'subtitle', 'lyrics', 'lyrics_translation', 'metadata', 'danmaku_xml', 'danmaku_ass'];

function isReadableRec(kind: string, ext: string): boolean {
  return TEXT_ARTIFACT_KINDS.has(kind) && TEXT_ARTIFACT_EXTS.has(String(ext || '').toLowerCase());
}

function assetGroupKey(platform: string, sourceId: string, cid: number, outDirNorm: string): string {
  return `${platform}\0${sourceId}\0${cid}\0${outDirNorm}`;
}

function rowToArchiveRecord(row: any): ArchiveRecord {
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

function upsertDocAndFts(
  db: Database,
  doc: {
    docKey: string;
    platform: string;
    sourceId: string;
    cid: number;
    kind: string;
    language: string;
    ext: string;
    outDirNorm: string;
    path: string;
    title: string;
    author: string;
    tags: string;
    body: string;
    recordedAt: number;
  },
) {
  db.query(`
    INSERT OR REPLACE INTO text_docs (
      doc_key, platform, source_id, cid, kind, language, ext, out_dir,
      path, title, author, tags, body, recorded_at
    ) VALUES (
      $doc_key, $platform, $source_id, $cid, $kind, $language, $ext, $out_dir,
      $path, $title, $author, $tags, $body, $recorded_at
    )
  `).run({
    $doc_key: doc.docKey,
    $platform: doc.platform,
    $source_id: doc.sourceId,
    $cid: doc.cid,
    $kind: doc.kind,
    $language: doc.language,
    $ext: doc.ext,
    $out_dir: doc.outDirNorm,
    $path: doc.path,
    $title: doc.title,
    $author: doc.author,
    $tags: doc.tags,
    $body: doc.body,
    $recorded_at: doc.recordedAt,
  });

  db.query('DELETE FROM library_fts WHERE doc_key = ?').run(doc.docKey);
  db.query(`
    INSERT INTO library_fts (
      doc_key, platform, source_id, cid, kind, out_dir,
      title_idx, author_idx, tags_idx, body_idx
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    doc.docKey,
    doc.platform,
    doc.sourceId,
    doc.cid,
    doc.kind,
    doc.outDirNorm,
    tokenizeForFts(doc.title),
    tokenizeForFts(doc.author),
    tokenizeForFts(doc.tags),
    tokenizeForFts(doc.body),
  );
}

/**
 * 重建 `ts-archive.sqlite` 中的 FTS5 全文索引（用于旧库升级回填或手动重建）。
 * 仅扫描仍存在且通过 jail 校验的已登记产物。
 */
export function reindexLibrary(outDir?: string): { indexedAssets: number; indexedDocs: number } {
  const file = archivePath();
  if (!existsSync(file)) return { indexedAssets: 0, indexedDocs: 0 };
  let db: Database | null = null;
  try {
    mkdirSync(dirname(file), { recursive: true });
    db = new Database(file, { create: true });
    db.exec('PRAGMA busy_timeout=3000');
    db.exec(ARCHIVE_SCHEMA);

    const outKey = outDir ? normalizePathKey(outDir) : null;
    const rawRows = outKey
      ? db.query('SELECT * FROM artifacts WHERE out_dir = ? ORDER BY recorded_at DESC').all(outKey)
      : db.query('SELECT * FROM artifacts ORDER BY recorded_at DESC').all();
    const records = rawRows.map(rowToArchiveRecord);

    const metaRows = outKey
      ? db.query('SELECT * FROM asset_meta WHERE out_dir = ?').all(outKey)
      : db.query('SELECT * FROM asset_meta').all();
    const metaMap = new Map<string, any>();
    for (const m of metaRows as any[]) {
      metaMap.set(assetGroupKey(m.platform, m.source_id, Number(m.cid || 0), m.out_dir), m);
    }

    const groups = new Map<string, ArchiveRecord[]>();
    for (const rec of records) {
      if (outDir && !verifyArchivedFile(rec, outDir)) continue;
      if (!outDir && !existsSync(rec.path)) continue;
      const gKey = assetGroupKey(rec.platform, rec.sourceId, rec.cid, rec.outDir);
      const list = groups.get(gKey) || [];
      list.push(rec);
      groups.set(gKey, list);
    }

    let indexedDocs = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (outKey) {
        db.query('DELETE FROM text_docs WHERE out_dir = ?').run(outKey);
        db.query('DELETE FROM library_fts WHERE out_dir = ?').run(outKey);
      } else {
        db.exec('DELETE FROM text_docs; DELETE FROM library_fts;');
      }

      for (const [gKey, recs] of groups) {
        const first = recs[0];
        const existingMeta = metaMap.get(gKey);
        let title = String(existingMeta?.title || '').trim();
        let author = String(existingMeta?.author || '').trim();
        let desc = String(existingMeta?.desc || '').trim();
        let tags = String(existingMeta?.tags || '').trim();
        let sourceUrl = String(existingMeta?.source_url || '').trim();
        let publishedAt = String(existingMeta?.published_at || '').trim();
        let latestAt = Math.max(...recs.map((r) => r.recordedAt));

        // 优先从 metadata.json 补全条目的结构化标题/作者/标签
        const metaRec = recs.find((r) => r.kind === 'metadata' && r.ext === 'json');
        if (metaRec) {
          const extracted = extractArtifactIndexText('metadata', 'json', metaRec.path);
          if (extracted?.metadata) {
            const m = extracted.metadata;
            title = title || m.title;
            author = author || m.author;
            desc = desc || m.desc;
            if (!tags && m.tags.length) tags = m.tags.join(' ');
            sourceUrl = sourceUrl || m.sourceUrl;
            publishedAt = publishedAt || m.publishedAt;
            db.query(`
              INSERT OR REPLACE INTO asset_meta (
                platform, source_id, cid, out_dir, title, author, desc, tags, source_url, published_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(first.platform, first.sourceId, first.cid, first.outDir, title, author, desc, tags, sourceUrl, publishedAt, latestAt);
          }
        }

        const fallbackTitle = title || basename(first.path).replace(/\.[^.]+$/, '');
        // 写入条目汇总文档，确保即使没有字幕/正文也能按标题、作者、简介、标签与资源 ID 搜到
        upsertDocAndFts(db, {
          docKey: docKeyOf({
            platform: first.platform, sourceId: first.sourceId, cid: first.cid,
            kind: 'asset', language: '', ext: '', outDirNorm: first.outDir,
          }),
          platform: first.platform,
          sourceId: first.sourceId,
          cid: first.cid,
          kind: 'asset',
          language: '',
          ext: '',
          outDirNorm: first.outDir,
          path: first.path,
          title: fallbackTitle,
          author,
          tags,
          body: [desc, first.sourceId].filter(Boolean).join('\n'),
          recordedAt: latestAt,
        });
        indexedDocs += 1;

        for (const rec of recs) {
          const extracted = extractArtifactIndexText(rec.kind, rec.ext, rec.path);
          if (!extracted) continue;
          upsertDocAndFts(db, {
            docKey: docKeyOf({
              platform: rec.platform, sourceId: rec.sourceId, cid: rec.cid,
              kind: rec.kind, language: rec.language, ext: rec.ext, outDirNorm: rec.outDir,
            }),
            platform: rec.platform,
            sourceId: rec.sourceId,
            cid: rec.cid,
            kind: rec.kind,
            language: rec.language,
            ext: rec.ext,
            outDirNorm: rec.outDir,
            path: rec.path,
            title: fallbackTitle,
            author,
            tags,
            body: extracted.body,
            recordedAt: rec.recordedAt,
          });
          indexedDocs += 1;
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }

    return { indexedAssets: groups.size, indexedDocs };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

function buildReadRef(
  platform: string,
  sourceId: string,
  cid: number,
  artifacts: LibraryArtifactHit[],
  preferred?: { kind: string; language?: string; ext?: string } | null,
): LibraryReadRef | null {
  const readable = artifacts.filter((a) => a.readable);
  if (!readable.length) return null;

  let chosen: LibraryArtifactHit | undefined;
  if (preferred && TEXT_ARTIFACT_KINDS.has(preferred.kind)) {
    chosen = readable.find((a) =>
      a.kind === preferred.kind
      && (!preferred.language || a.language === preferred.language)
      && (!preferred.ext || a.ext === preferred.ext));
  }
  if (!chosen) {
    for (const kind of READ_PRIORITY) {
      chosen = readable.find((a) => a.kind === kind);
      if (chosen) break;
    }
  }
  chosen = chosen || readable[0];
  return {
    platform,
    source_id: sourceId,
    ...(platform === 'bilibili' && cid > 0 ? { cid } : {}),
    kind: chosen.kind,
    ...(chosen.language ? { language: chosen.language } : {}),
    ...(chosen.kind === 'subtitle' && chosen.ext ? { subtitle_format: chosen.ext } : {}),
  };
}

/** 检索本地持久素材库（支持全文关键词、平台、作者、产物类型与时间窗口过滤）。 */
export function searchLibrary(opts: LibrarySearchOptions = {}): LibrarySearchResult {
  const limit = opts.limit === undefined ? 20 : Number(opts.limit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new VdlError('bad_input', 'limit 必须是 1–100 的整数');
  }
  const offset = opts.offset === undefined ? 0 : Number(opts.offset);
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new VdlError('bad_input', 'offset 必须是非负整数');
  }

  const sinceMs = parseTimeFilter(opts.since, false);
  if (opts.since !== undefined && opts.since !== '' && sinceMs === null) {
    throw new VdlError('bad_input', `无法解析 since 时间：${String(opts.since)}（示例：2026-12-01）`);
  }
  const untilMs = parseTimeFilter(opts.until, true);
  if (opts.until !== undefined && opts.until !== '' && untilMs === null) {
    throw new VdlError('bad_input', `无法解析 until 时间：${String(opts.until)}（示例：2026-12-31）`);
  }

  let reindexed: { indexedAssets: number; indexedDocs: number } | undefined;
  if (opts.reindex === true) {
    reindexed = reindexLibrary(opts.outDir);
  }

  const file = archivePath();
  if (!existsSync(file)) {
    return {
      ok: true, total: 0, offset, limit, hasMore: false, nextOffset: null,
      ...(reindexed ? { reindexed } : {}),
      items: [],
    };
  }

  // 旧库首次检索自动回填 FTS5 索引（仅当有 artifacts 记录但 text_docs 为空时触发）
  if (!reindexed) {
    let needsBackfill = false;
    let probeDb: Database | null = null;
    try {
      probeDb = new Database(file, { readonly: true });
      const hasTable = probeDb.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='text_docs'").get();
      if (!hasTable) {
        needsBackfill = true;
      } else {
        const outKey = opts.outDir ? normalizePathKey(opts.outDir) : null;
        const artCount = (outKey
          ? probeDb.query('SELECT COUNT(*) AS c FROM artifacts WHERE out_dir = ?').get(outKey)
          : probeDb.query('SELECT COUNT(*) AS c FROM artifacts').get()) as any;
        const docCount = (outKey
          ? probeDb.query('SELECT COUNT(*) AS c FROM text_docs WHERE out_dir = ?').get(outKey)
          : probeDb.query('SELECT COUNT(*) AS c FROM text_docs').get()) as any;
        if (Number(artCount?.c || 0) > 0 && Number(docCount?.c || 0) === 0) needsBackfill = true;
      }
    } catch {
      needsBackfill = false;
    } finally {
      try { probeDb?.close(); } catch { /* ignore */ }
    }
    if (needsBackfill) reindexed = reindexLibrary(opts.outDir);
  }

  const platformFilter = opts.platform ? String(opts.platform).trim().toLowerCase() : '';
  const authorFilter = opts.author ? String(opts.author).trim().toLowerCase() : '';
  const kindFilter = opts.kind ? String(opts.kind).trim().toLowerCase() : '';
  const outKey = opts.outDir ? normalizePathKey(opts.outDir) : '';
  const { match, terms } = buildFtsQuery(opts.q || '');

  let db: Database | null = null;
  try {
    db = new Database(file, { readonly: true });
    db.exec('PRAGMA busy_timeout=3000');

    type CandidateGroup = {
      platform: string;
      sourceId: string;
      cid: number;
      outDirNorm: string;
      matchedKind: string;
      matchedLanguage: string;
      matchedExt: string;
      docId?: number;
      recordedAt: number;
    };

    const orderedGroups: CandidateGroup[] = [];

    if (match) {
      const clauses = ['library_fts MATCH $match'];
      const params: Record<string, string | number> = { $match: match };
      if (platformFilter) { clauses.push('d.platform = $platform'); params.$platform = platformFilter; }
      if (outKey) { clauses.push('d.out_dir = $out_dir'); params.$out_dir = outKey; }
      if (sinceMs !== null) { clauses.push('d.recorded_at >= $since'); params.$since = sinceMs; }
      if (untilMs !== null) { clauses.push('d.recorded_at <= $until'); params.$until = untilMs; }
      if (kindFilter && (TEXT_ARTIFACT_KINDS.has(kindFilter) || kindFilter === 'asset')) {
        clauses.push('d.kind = $kind');
        params.$kind = kindFilter;
      }

      const rows = db.query(`
        SELECT d.rowid AS doc_id, d.platform, d.source_id, d.cid, d.out_dir, d.kind, d.language, d.ext, d.recorded_at,
               bm25(library_fts, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 4.0, 3.0, 2.5, 1.0) AS rank
        FROM library_fts
        JOIN text_docs d ON d.doc_key = library_fts.doc_key
        WHERE ${clauses.join(' AND ')}
        ORDER BY rank ASC, d.recorded_at DESC, d.doc_key
      `).iterate(params) as Iterable<any>;

      const kindRank = (k: string) => {
        const idx = READ_PRIORITY.indexOf(k);
        return idx >= 0 ? idx : READ_PRIORITY.length + 1;
      };
      const byGroup = new Map<string, { idx: number; kindScore: number }>();
      for (const r of rows) {
        const gKey = assetGroupKey(r.platform, r.source_id, Number(r.cid || 0), r.out_dir);
        const entry: CandidateGroup = {
          platform: String(r.platform),
          sourceId: String(r.source_id),
          cid: Number(r.cid || 0),
          outDirNorm: String(r.out_dir),
          matchedKind: String(r.kind),
          matchedLanguage: String(r.language || ''),
          matchedExt: String(r.ext || ''),
          docId: Number(r.doc_id),
          recordedAt: Number(r.recorded_at || 0),
        };
        const prev = byGroup.get(gKey);
        const score = kindRank(entry.matchedKind);
        if (!prev) {
          byGroup.set(gKey, { idx: orderedGroups.length, kindScore: score });
          orderedGroups.push(entry);
        } else if (score < prev.kindScore) {
          // 同素材多文档均命中时优先用正文/字幕/歌词作为摘要与 readRef 目标
          orderedGroups[prev.idx] = entry;
          prev.kindScore = score;
        }
      }
    } else {
      const clauses: string[] = [];
      const params: Record<string, string | number> = {};
      if (platformFilter) { clauses.push('platform = $platform'); params.$platform = platformFilter; }
      if (outKey) { clauses.push('out_dir = $out_dir'); params.$out_dir = outKey; }
      if (kindFilter && kindFilter !== 'asset') { clauses.push('kind = $kind'); params.$kind = kindFilter; }
      if (sinceMs !== null) { clauses.push('recorded_at >= $since'); params.$since = sinceMs; }
      if (untilMs !== null) { clauses.push('recorded_at <= $until'); params.$until = untilMs; }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = db.query(`
        SELECT platform, source_id, cid, out_dir, MAX(recorded_at) AS recorded_at, MAX(kind) AS kind
        FROM artifacts
        ${where}
        GROUP BY platform, source_id, cid, out_dir
        ORDER BY recorded_at DESC, platform, source_id, cid, out_dir
      `).iterate(params) as Iterable<any>;

      for (const r of rows) {
        orderedGroups.push({
          platform: String(r.platform),
          sourceId: String(r.source_id),
          cid: Number(r.cid || 0),
          outDirNorm: String(r.out_dir),
          matchedKind: kindFilter || String(r.kind || 'asset'),
          matchedLanguage: '',
          matchedExt: '',
          recordedAt: Number(r.recorded_at || 0),
        });
      }
    }

    const artStmt = db.query(
      'SELECT * FROM artifacts WHERE platform = ? AND source_id = ? AND cid = ? AND out_dir = ? ORDER BY recorded_at DESC',
    );
    const metaStmt = db.query(
      'SELECT * FROM asset_meta WHERE platform = ? AND source_id = ? AND cid = ? AND out_dir = ?',
    );

    const docStmt = db.query('SELECT body, title FROM text_docs WHERE rowid = ?');
    const page: LibraryItem[] = [];
    let total = 0;
    for (const grp of orderedGroups) {
      const meta = metaStmt.get(grp.platform, grp.sourceId, grp.cid, grp.outDirNorm) as any;
      const author = String(meta?.author || '').trim() || null;
      if (authorFilter && !(author || '').toLowerCase().includes(authorFilter)) continue;
      const artRows = (artStmt.all(grp.platform, grp.sourceId, grp.cid, grp.outDirNorm) as any[])
        .map(rowToArchiveRecord);
      const validArts: LibraryArtifactHit[] = [];
      let latestRecorded = grp.recordedAt;
      for (const rec of artRows) {
        if (opts.outDir) {
          if (!jailedPath(opts.outDir, rec.path) || !verifyArchivedFile(rec, opts.outDir)) continue;
        } else if (!existsSync(rec.path)) {
          continue;
        }
        if (rec.recordedAt > latestRecorded) latestRecorded = rec.recordedAt;
        validArts.push({
          kind: rec.kind,
          language: rec.language || null,
          ext: rec.ext || null,
          bytes: rec.bytes,
          path: rec.path,
          readable: isReadableRec(rec.kind, rec.ext),
        });
      }
      if (!validArts.length) continue;
      if (kindFilter && kindFilter !== 'asset' && !validArts.some((a) => a.kind === kindFilter)) continue;

      // 核验通过才计入总数；当前页以外的命中无需装载正文或构建摘要。
      total++;
      if (total <= offset || page.length >= limit) continue;
      const title = String(meta?.title || '').trim() || basename(validArts[0].path).replace(/\.[^.]+$/, '');

      const tags = String(meta?.tags || '').trim()
        ? String(meta.tags).trim().split(/\s+/).filter(Boolean)
        : [];
      const doc = grp.docId ? docStmt.get(grp.docId) as { body: string; title: string } | null : null;
      const snippetSource = doc?.body || doc?.title || String(meta?.desc || '').trim() || title;
      const snippet = buildSnippet(snippetSource, terms);
      const readRef = buildReadRef(
        grp.platform,
        grp.sourceId,
        grp.cid,
        validArts,
        match ? { kind: grp.matchedKind, language: grp.matchedLanguage, ext: grp.matchedExt } : null,
      );

      page.push({
        platform: grp.platform,
        sourceId: grp.sourceId,
        cid: grp.platform === 'bilibili' && grp.cid > 0 ? grp.cid : null,
        title,
        author,
        tags,
        sourceUrl: String(meta?.source_url || '').trim() || null,
        publishedAt: String(meta?.published_at || '').trim() || null,
        recordedAt: latestRecorded,
        matchedKind: grp.matchedKind,
        snippet,
        artifacts: validArts,
        readRef,
      });
    }

    const next = offset + page.length;
    const hasMore = next < total;

    return {
      ok: true,
      total,
      offset,
      limit,
      hasMore,
      nextOffset: hasMore ? next : null,
      ...(reindexed ? { reindexed } : {}),
      items: page,
    };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}
