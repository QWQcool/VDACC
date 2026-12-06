/**
 * 本地素材库全文索引的纯文本处理模块（零数据库依赖，避免与 `archive.ts` 循环引用）。
 *
 * 为什么使用「CJK 单字空格切分 + SQLite FTS5 unicode61」而不是 trigram：
 * 实测 Bun 内置 SQLite FTS5 的 trigram 对 1–2 字中文词（如「穿搭」「字幕」）无法命中，
 * 而 unicode61 配合 CJK 字符级空格切分，可在零外部依赖、零模型下精确支持 1/2/多字中文、
 * 英文单词与数字混合检索，并用原始未切分文本生成自然可读摘要。
 */
import { openSync, readSync, closeSync } from 'node:fs';
import { extractMetadataForIndex, type IndexedMetadataSummary } from './metadata';

export const INDEX_MAX_READ_BYTES = 256 * 1024;
export const INDEX_MAX_BODY_CHARS = 120_000;

const CJK_RE = /([\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af])/g;
const NOISE_PUNCT_RE = /["'`~^$*()+=\[\]{}|\\<>:;,!?/]+/g;

/** 构造可供 SQLite FTS5 `unicode61` 检索的规范化索引串（英文词完整保留，CJK 字符按字空格切分）。 */
export function tokenizeForFts(text: string): string {
  if (!text) return '';
  return String(text)
    .replace(NOISE_PUNCT_RE, ' ')
    .replace(CJK_RE, ' $1 ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 将用户自由查询转为安全的 FTS5 MATCH 表达式。
 *
 * 每个空格分隔词项先清理 FTS 语法符号、再经 `tokenizeForFts` 切分并用双引号包裹，
 * 保证「穿搭」命中相邻「穿 搭」且任何用户输入都不会触发 SQLite FTS5 语法异常。
 */
export function buildFtsQuery(rawQuery: string): { match: string; terms: string[] } {
  const rawTerms = String(rawQuery || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 12);
  const quoted: string[] = [];
  const terms: string[] = [];
  for (const term of rawTerms) {
    const clean = term.replace(NOISE_PUNCT_RE, ' ').trim();
    if (!clean) continue;
    const tokenized = tokenizeForFts(clean);
    if (!tokenized) continue;
    quoted.push(`"${tokenized.replace(/"/g, '')}"`);
    terms.push(clean);
  }
  return { match: quoted.join(' '), terms };
}

/** 安全读取文件前 N 字节 UTF-8 文本，防止超大文件拖慢增量入库。 */
function readHeadUtf8(filePath: string, maxBytes = INDEX_MAX_READ_BYTES): string {
  let fd = -1;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, 0);
    if (n <= 0) return '';
    return buf.subarray(0, n).toString('utf8').replace(/^\uFEFF/, '');
  } catch {
    return '';
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

function cleanSrt(raw: string): string {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^\d+$/.test(trimmed)) continue;
    if (/^\d{2,}:\d{2}:\d{2}[,.]\d{3}\s*-->\s*\d{2,}:\d{2}:\d{2}[,.]\d{3}/.test(trimmed)) continue;
    out.push(trimmed);
  }
  return out.join('\n');
}

function cleanLrc(raw: string): string {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  for (const line of lines) {
    const stripped = line.replace(/\[(?:\d{1,3}:\d{2}(?:[.:]\d{1,3})?|[a-z]{1,6}:[^\]]*)\]/gi, '').trim();
    if (stripped) out.push(stripped);
  }
  return out.join('\n');
}

function cleanDanmakuXml(raw: string): string {
  const out: string[] = [];
  const re = /<d\b[^>]*>([^<]+)<\/d>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null && out.length < 4000) {
    const text = decodeXmlEntities(m[1]).trim();
    if (text) out.push(text);
  }
  return out.join('\n');
}

export interface ExtractedArtifactText {
  body: string;
  metadata?: IndexedMetadataSummary | null;
}

/** 按产物类型与扩展名抽取干净可读文本（去除时间戳/标签/JSON 噪声），受体积上限保护。 */
export function extractArtifactIndexText(
  kind: string,
  ext: string,
  filePath: string,
): ExtractedArtifactText | null {
  const lowerExt = String(ext || '').toLowerCase();
  if (!['subtitle', 'lyrics', 'lyrics_translation', 'note', 'metadata', 'danmaku_xml'].includes(kind)) {
    return null;
  }
  const raw = readHeadUtf8(filePath);
  if (!raw.trim()) return null;

  if (kind === 'metadata' && lowerExt === 'json') {
    try {
      const parsed = JSON.parse(raw);
      const summary = extractMetadataForIndex(parsed);
      if (summary) {
        return {
          body: summary.extraText.slice(0, INDEX_MAX_BODY_CHARS),
          metadata: summary,
        };
      }
    } catch { /* 非法 JSON 回退原文 */ }
    return { body: raw.slice(0, INDEX_MAX_BODY_CHARS) };
  }

  if (kind === 'subtitle' && lowerExt === 'json') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed?.cues)) {
        const body = parsed.cues
          .map((c: any) => String(c?.content || '').trim())
          .filter(Boolean)
          .join('\n');
        return { body: body.slice(0, INDEX_MAX_BODY_CHARS) };
      }
    } catch { /* 回退原文 */ }
  }

  if (kind === 'subtitle' && lowerExt === 'srt') {
    return { body: cleanSrt(raw).slice(0, INDEX_MAX_BODY_CHARS) };
  }
  if ((kind === 'lyrics' || kind === 'lyrics_translation') && lowerExt === 'lrc') {
    return { body: cleanLrc(raw).slice(0, INDEX_MAX_BODY_CHARS) };
  }
  if (kind === 'danmaku_xml' && lowerExt === 'xml') {
    return { body: cleanDanmakuXml(raw).slice(0, INDEX_MAX_BODY_CHARS) };
  }
  return { body: raw.replace(/\r\n?/g, '\n').trim().slice(0, INDEX_MAX_BODY_CHARS) };
}

/** 在原始未切分文本中定位命中片段并截取自然可读摘要。 */
export function buildSnippet(text: string, terms: string[], maxLen = 140): string | null {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  if (!terms.length) {
    return clean.length > maxLen ? clean.slice(0, maxLen) + '…' : clean;
  }
  const lower = clean.toLowerCase();
  let hitAt = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term.toLowerCase());
    if (idx >= 0 && (hitAt < 0 || idx < hitAt)) hitAt = idx;
  }
  if (hitAt < 0) {
    return clean.length > maxLen ? clean.slice(0, maxLen) + '…' : clean;
  }
  const half = Math.floor(maxLen / 2);
  const start = Math.max(0, hitAt - Math.floor(half * 0.6));
  const end = Math.min(clean.length, start + maxLen);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < clean.length ? '…' : '';
  return prefix + clean.slice(start, end).trim() + suffix;
}

/** 解析时间筛选条件（支持毫秒时间戳或 ISO 日期如 `2026-12-06`）。 */
export function parseTimeFilter(value: unknown, endOfDay = false): number | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  const raw = String(value).trim();
  if (!raw) return null;
  if (/^\d{10,13}$/.test(raw)) {
    const n = Number(raw);
    return raw.length === 10 ? n * 1000 : n;
  }
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (dateOnly) {
    const iso = endOfDay
      ? `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}T23:59:59.999Z`
      : `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}T00:00:00.000Z`;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : null;
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

export function docKeyOf(parts: {
  platform: string;
  sourceId: string;
  cid: number;
  kind: string;
  language: string;
  ext: string;
  outDirNorm: string;
}): string {
  return [parts.platform, parts.sourceId, String(parts.cid), parts.kind, parts.language, parts.ext, parts.outDirNorm].join('\0');
}
