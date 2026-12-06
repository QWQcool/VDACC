/**
 * 统一批量解析与选集规划：收敛多链接、B 站分 P 范围、收藏夹/合集分页与音乐专辑/歌单。
 *
 * 桌面专用（含 CLI、HTTP 服务与 MCP）；不要在 `mobile/android/engine/src/entry.ts` 中引入，
 * 以免把 `bilibili_api` 等桌面模块带进 Android `browser` bundle。
 */
import { COLLECTION_PAGE_SIZE, fetchCollection, parseCollectionTarget } from '../engines/bilibili_collection';
import { loadBiliParts } from '../engines/bilibili_api';
import { albumTracks as kugouAlbum, playlistTracks as kugouPlaylist } from '../engines/kugou';
import { albumTracks as neteaseAlbum, expandShortLink, playlistTracks as neteasePlaylist } from '../engines/netease';
import { albumTracks as qqAlbum, playlistTracks as qqPlaylist } from '../engines/qq';
import { normalizeSubtitleOptions } from './bili_options';
import { VdlError } from './errors';
import { platformOf } from './platform';
import { applyPresetOptions } from './presets';
import type { BatchDownloadOptions, BatchKind, BatchPreview, BatchPreviewItem } from './types';

export const MAX_BATCH_ITEMS = 200;
export const DEFAULT_PREVIEW_LIMIT = 20;
export const MAX_PREVIEW_LIMIT = 100;
export const DEFAULT_BATCH_WINDOW = 8;
export const MAX_BATCH_WINDOW = 20;

export interface BatchSourceInput {
  url?: string;
  urls?: Array<string | { url: string; name?: string }>;
  items?: Array<Partial<BatchPreviewItem> & { url: string }>;
  kind?: BatchKind;
  partRange?: string;
  parts?: number[];
  offset?: number;
  limit?: number;
  title?: string;
}

/** 解析 1-based 闭区间范围表达（如 `1-5,8,10-12`，兼容中文逗号），保持首次出现顺序并去重。 */
export function parsePartRange(spec: string, total: number): number[] {
  if (!Number.isSafeInteger(total) || total < 1) {
    throw new VdlError('bad_input', '总条数为 0，无法按序号筛选');
  }
  const normalized = String(spec ?? '').replace(/，/g, ',').trim();
  if (!normalized) {
    throw new VdlError('bad_input', '分 P 范围不能为空（示例：1-5,8）');
  }
  const seen = new Set<number>();
  const result: number[] = [];
  for (const rawToken of normalized.split(',')) {
    const token = rawToken.trim();
    if (!token) {
      throw new VdlError('bad_input', `分 P 范围格式无效（存在空段）：${spec}`);
    }
    const match = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(token);
    if (!match) {
      throw new VdlError('bad_input', `分 P 范围格式无效：${token}（示例：1-5,8）`);
    }
    const start = Number(match[1]);
    const end = match[2] !== undefined ? Number(match[2]) : start;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start || end > total) {
      throw new VdlError('bad_input', `分 P 范围越界或无效：${token}（合法范围 1–${total}）`);
    }
    for (let i = start; i <= end; i++) {
      if (!seen.has(i)) {
        seen.add(i);
        result.push(i);
      }
    }
  }
  return result;
}

/** 校验并归一化按序号筛选条件；`partRange` 与 `parts` 不能同时指定。 */
export function normalizeSelectedParts(total: number, partRange?: string, parts?: number[]): number[] | null {
  if (partRange !== undefined && parts !== undefined) {
    throw new VdlError('bad_input', 'partRange 与 parts 不能同时指定');
  }
  if (partRange !== undefined) return parsePartRange(partRange, total);
  if (parts === undefined) return null;
  if (!Array.isArray(parts) || !parts.length) {
    throw new VdlError('bad_input', 'parts 必须是非空整数数组');
  }
  if (!Number.isSafeInteger(total) || total < 1) {
    throw new VdlError('bad_input', '总条数为 0，无法按序号筛选');
  }
  const seen = new Set<number>();
  const out: number[] = [];
  for (const value of parts) {
    const num = Number(value);
    if (!Number.isSafeInteger(num) || num < 1 || num > total) {
      throw new VdlError('bad_input', `分 P 序号越界或无效：${String(value)}（合法范围 1–${total}）`);
    }
    if (!seen.has(num)) {
      seen.add(num);
      out.push(num);
    }
  }
  return out;
}

/** 校验滚动入队窗口大小（默认 8，合法 1–20）。 */
export function normalizeBatchWindow(value: unknown): number {
  if (value === undefined || value === null || value === '') return DEFAULT_BATCH_WINDOW;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_BATCH_WINDOW) {
    throw new VdlError('bad_input', `windowSize 必须是 1–${MAX_BATCH_WINDOW} 的整数`);
  }
  return n;
}

/** 校验并归一化整批下载选项，拦截跨平台专属参数误用。 */
export function normalizeBatchOptions(raw: Record<string, unknown>, items: BatchPreviewItem[]): BatchDownloadOptions {
  if (raw.formatId !== undefined && typeof raw.formatId !== 'string') {
    throw new VdlError('bad_input', 'formatId 必须是字符串');
  }
  if (raw.preset !== undefined && typeof raw.preset !== 'string') {
    throw new VdlError('bad_input', 'preset 必须是字符串');
  }
  const subOpts = normalizeSubtitleOptions(raw.subLang, raw.subLangs, raw.subFormats);
  const resolved = applyPresetOptions(
    typeof raw.formatId === 'string' ? raw.formatId.trim() : null,
    {
      ...(typeof raw.preset === 'string' && raw.preset.trim() ? { preset: raw.preset.trim() } : {}),
      ...(raw.dirTemplate !== undefined ? { dirTemplate: raw.dirTemplate as string } : {}),
      ...(raw.fileTemplate !== undefined ? { fileTemplate: raw.fileTemplate as string } : {}),
      ...(raw.cover === true ? { cover: true } : raw.cover === false ? { cover: false } : {}),
      ...(raw.subs === true ? { subs: true } : raw.subs === false ? { subs: false } : {}),
      ...subOpts,
      ...(raw.chapters === true ? { chapters: true } : raw.chapters === false ? { chapters: false } : {}),
      ...(raw.danmaku === true ? { danmaku: true } : raw.danmaku === false ? { danmaku: false } : {}),
      ...(raw.lyricsOnly === true ? { lyricsOnly: true } : raw.lyricsOnly === false ? { lyricsOnly: false } : {}),
      ...(raw.lyricsTranslate === true ? { lyricsTranslate: true } : raw.lyricsTranslate === false ? { lyricsTranslate: false } : {}),
      ...(raw.metadata === true ? { metadata: true } : raw.metadata === false ? { metadata: false } : {}),
      ...(raw.force === true ? { force: true } : {}),
    },
  );
  const formatId = resolved.formatId || '';
  const merged = resolved.options;

  const okItems = items.filter((item) => item.state === 'ok');
  const checkItems = okItems.length ? okItems : items;
  const biliOnly = formatId === 'subtitle'
    || !!(merged.subLang || merged.subLangs?.length || merged.subFormats?.length || merged.chapters);
  if (biliOnly && checkItems.some((item) => (item.platform || platformOf(item.url)) !== 'bilibili')) {
    throw new VdlError('bad_input', 'B 站专属选项（subtitle / subLang / subFormats / chapters）仅支持全部为 B 站链接的批次');
  }
  if ((merged.lyricsOnly || merged.lyricsTranslate) && checkItems.some((item) => (item.platform || platformOf(item.url)) !== 'netease')) {
    throw new VdlError('bad_input', '歌词选项仅支持网易云批次');
  }

  return {
    formatId,
    ...(merged.cover ? { cover: true } : {}),
    ...(merged.subs ? { subs: true } : {}),
    ...(merged.subLang ? { subLang: merged.subLang } : {}),
    ...(merged.subLangs?.length ? { subLangs: merged.subLangs } : {}),
    ...(merged.subFormats?.length ? { subFormats: merged.subFormats } : {}),
    ...(merged.chapters ? { chapters: true } : {}),
    ...(merged.danmaku ? { danmaku: true } : {}),
    ...(merged.lyricsOnly ? { lyricsOnly: true } : {}),
    ...(merged.lyricsTranslate ? { lyricsTranslate: true } : {}),
    ...(merged.metadata ? { metadata: true } : {}),
    ...(merged.force ? { force: true } : {}),
    ...(merged.preset ? { preset: merged.preset } : {}),
    ...(merged.dirTemplate ? { dirTemplate: merged.dirTemplate } : {}),
    ...(merged.fileTemplate ? { fileTemplate: merged.fileTemplate } : {}),
  };
}

function validateSliceArgs(input: BatchSourceInput, mode: 'preview' | 'submit') {
  const offset = input.offset === undefined ? 0 : Number(input.offset);
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new VdlError('bad_input', 'offset 必须是非负整数');
  }
  const maxCap = mode === 'preview' ? MAX_PREVIEW_LIMIT : MAX_BATCH_ITEMS;
  const defLimit = mode === 'preview' ? DEFAULT_PREVIEW_LIMIT : MAX_BATCH_ITEMS;
  const limit = input.limit === undefined ? defLimit : Number(input.limit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxCap) {
    throw new VdlError('bad_input', `limit 必须是 1–${maxCap} 的整数`);
  }
  return { offset, limit };
}

function finalizeBatchPreview(
  allItems: BatchPreviewItem[],
  opts: {
    kind: BatchKind;
    title: string;
    sourceUrl?: string;
    warnings: string[];
    partRange?: string;
    parts?: number[];
    offset: number;
    limit: number;
    mode: 'preview' | 'submit';
    declaredTotal?: number;
  },
): BatchPreview {
  const picks = normalizeSelectedParts(allItems.length, opts.partRange, opts.parts);
  const selected = picks ? picks.map((idx) => allItems[idx - 1]) : allItems;
  const selectedTotal = selected.length;
  if (opts.mode === 'submit' && selectedTotal === 0) {
    throw new VdlError('bad_input', '没有可提交的批次条目');
  }
  const sliceEnd = Math.min(selectedTotal, opts.offset + opts.limit);
  const items = selected.slice(opts.offset, sliceEnd);
  if (opts.mode === 'submit' && items.length === 0) {
    throw new VdlError('bad_input', `offset (${opts.offset}) 超出当前已选条目数（${selectedTotal}）`);
  }
  const hasMore = sliceEnd < selectedTotal;
  const warnings = [...opts.warnings];
  if (opts.mode === 'submit' && hasMore) {
    warnings.push(`共 ${selectedTotal} 条，本批选取第 ${opts.offset + 1}–${sliceEnd} 条（单批上限 ${MAX_BATCH_ITEMS} 条，剩余可用 offset=${sliceEnd} 继续）`);
  }
  return {
    kind: opts.kind,
    title: opts.title,
    ...(opts.sourceUrl ? { sourceUrl: opts.sourceUrl } : {}),
    total: opts.declaredTotal ?? allItems.length,
    selectedTotal,
    offset: opts.offset,
    limit: opts.limit,
    hasMore,
    nextOffset: hasMore ? sliceEnd : null,
    items,
    warnings,
  };
}

function cleanDisplayTitle(raw: unknown): string {
  return String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
}

/** 粗略估算筛选条件的最大 1-based 序号，用于分页来源提早停翻。 */
function maxRequestedIndex(partRange?: string, parts?: number[]): number | null {
  if (parts?.length) {
    const nums = parts.map(Number).filter((n) => Number.isSafeInteger(n) && n >= 1);
    return nums.length === parts.length ? Math.max(...nums) : null;
  }
  if (partRange) {
    const nums = [...partRange.matchAll(/\d+/g)].map((m) => Number(m[0])).filter((n) => Number.isSafeInteger(n));
    return nums.length ? Math.max(...nums) : null;
  }
  return null;
}

async function resolveCollectionPreview(
  url: string,
  offset: number,
  limit: number,
): Promise<BatchPreview> {
  const target = parseCollectionTarget(url);
  if (!target) throw new VdlError('bad_input', '认不出这是收藏夹还是合集');
  const firstPage = Math.floor(offset / COLLECTION_PAGE_SIZE) + 1;
  const lastPage = Math.floor((offset + limit - 1) / COLLECTION_PAGE_SIZE) + 1;
  const pages = [];
  for (let p = firstPage; p <= lastPage; p++) {
    const pg = await fetchCollection(target, p);
    pages.push(pg);
    if (!pg.hasMore) break;
  }
  const head = pages[0];
  const last = pages[pages.length - 1];
  const baseStart = (firstPage - 1) * COLLECTION_PAGE_SIZE;
  const joined: BatchPreviewItem[] = [];
  pages.forEach((pg, pageIdx) => {
    const startIdx = (firstPage + pageIdx - 1) * COLLECTION_PAGE_SIZE;
    pg.items.forEach((item, i) => {
      joined.push({
        index: startIdx + i + 1,
        url: item.url,
        name: item.title || item.bvid || `条目 ${startIdx + i + 1}`,
        platform: 'bilibili',
        ...(item.bvid ? { sourceId: item.bvid } : {}),
        duration_ms: item.duration_ms,
        state: item.state,
      });
    });
  });
  const localStart = Math.max(0, offset - baseStart);
  const sliced = joined.slice(localStart, localStart + limit);
  const total = Math.max(head.total || 0, baseStart + joined.length);
  const hasMore = offset + sliced.length < total || (localStart + sliced.length < joined.length) || last.hasMore;
  return {
    kind: 'collection',
    title: head.title || (target.kind === 'fav' ? 'B 站收藏夹' : 'B 站合集'),
    sourceUrl: url,
    total,
    selectedTotal: total,
    offset,
    limit,
    hasMore,
    nextOffset: hasMore ? offset + sliced.length : null,
    items: sliced,
    warnings: [],
  };
}

/**
 * 解析批量入口并统一返回 `{ kind, title, total, selectedTotal, offset, limit, hasMore, nextOffset, items, warnings }`。
 * `preview` 默认每次返回 20 条（上限 100）；`submit` 默认返回最多 200 条。
 */
export async function resolveBatchSource(
  input: BatchSourceInput,
  mode: 'preview' | 'submit',
): Promise<BatchPreview> {
  const { offset, limit } = validateSliceArgs(input, mode);
  const customTitle = cleanDisplayTitle(input.title);

  // 1. 直接传入前端/调用方已勾选好的条目数组
  if (input.items !== undefined) {
    if (!Array.isArray(input.items) || !input.items.length || input.items.length > MAX_BATCH_ITEMS) {
      throw new VdlError('bad_input', `items 必须是非空数组且最多 ${MAX_BATCH_ITEMS} 条`);
    }
    if (input.partRange !== undefined || input.parts !== undefined) {
      throw new VdlError('bad_input', '传入 items 时不能同时指定 partRange 或 parts');
    }
    const items: BatchPreviewItem[] = input.items.map((item, idx) => {
      const url = String(item?.url || '').trim();
      const state = item?.state === 'gone' || item?.state === 'private' ? item.state : 'ok';
      if (!url && state === 'ok') {
        throw new VdlError('bad_input', `第 ${idx + 1} 项缺少有效的 url`);
      }
      return {
        index: Number.isSafeInteger(item.index) && Number(item.index) > 0 ? Number(item.index) : idx + 1,
        url,
        name: cleanDisplayTitle(item.name) || url || `条目 ${idx + 1}`,
        platform: item.platform || (url ? platformOf(url) : undefined),
        ...(item.sourceId ? { sourceId: item.sourceId } : {}),
        ...(item.cid ? { cid: item.cid } : {}),
        ...(item.partIndex ? { partIndex: item.partIndex } : {}),
        ...(item.duration_ms !== undefined ? { duration_ms: item.duration_ms } : {}),
        state,
      };
    });
    return finalizeBatchPreview(items, {
      kind: input.kind || 'urls',
      title: customTitle || `自选批次（${items.length} 条）`,
      sourceUrl: input.url ? String(input.url).trim() : undefined,
      warnings: [],
      offset,
      limit,
      mode,
    });
  }

  // 2. 多链接数组
  if (input.urls !== undefined) {
    if (!Array.isArray(input.urls) || !input.urls.length) {
      throw new VdlError('bad_input', 'urls 必须是非空数组');
    }
    if (input.urls.length > MAX_BATCH_ITEMS) {
      throw new VdlError('bad_input', `多链接批次一次最多接受 ${MAX_BATCH_ITEMS} 个输入`);
    }
    const items: BatchPreviewItem[] = input.urls.map((entry, idx) => {
      const rawUrl = typeof entry === 'string' ? entry : entry?.url;
      const url = String(rawUrl || '').trim();
      if (!url) throw new VdlError('bad_input', `第 ${idx + 1} 条链接为空`);
      const name = typeof entry === 'string' ? '' : cleanDisplayTitle(entry?.name);
      return {
        index: idx + 1,
        url,
        name: name || url,
        platform: platformOf(url),
        state: 'ok',
      };
    });
    return finalizeBatchPreview(items, {
      kind: 'urls',
      title: customTitle || `多链接批次（${items.length} 条）`,
      warnings: [],
      partRange: input.partRange,
      parts: input.parts,
      offset,
      limit,
      mode,
    });
  }

  // 3. 单入口 URL（B 站收藏夹/合集、音乐专辑/歌单、B 站分 P / 番剧、单链接）
  const url = String(input.url || '').trim();
  if (!url) throw new VdlError('bad_input', '请提供 url、urls 或 items');

  if (/seriesdetail/i.test(url)) {
    throw new VdlError('unsupported', 'B站「系列」暂不支持（系列与合集的接口不同）',
      '用合集页地址 space.bilibili.com/<uid>/channel/collectiondetail?sid=… 或收藏夹 favlist?fid=…');
  }

  // 3a. B 站收藏夹 / 合集
  const looksCollection = input.kind === 'collection'
    || /favlist|collectiondetail|media_id=|season_id=|\/channel\/collection/i.test(url);
  if (looksCollection) {
    const colTarget = parseCollectionTarget(url);
    if (!colTarget) throw new VdlError('bad_input', '认不出这是收藏夹还是合集');
    if (mode === 'preview' && input.partRange === undefined && input.parts === undefined) {
      const preview = await resolveCollectionPreview(url, offset, limit);
      if (customTitle) preview.title = customTitle;
      return preview;
    }
    const wantedMax = maxRequestedIndex(input.partRange, input.parts);
    const maxPages = 25;
    const neededCount = wantedMax ? Math.min(wantedMax, MAX_BATCH_ITEMS * 2) : offset + limit;
    const collected: BatchPreviewItem[] = [];
    let title = '';
    let declaredTotal = 0;
    let lastHasMore = false;
    for (let page = 1; page <= maxPages; page++) {
      const pg = await fetchCollection(colTarget, page);
      if (!title && pg.title) title = pg.title;
      declaredTotal = Math.max(declaredTotal, pg.total || 0);
      lastHasMore = pg.hasMore;
      const base = (pg.page - 1) * pg.pageSize;
      pg.items.forEach((item, i) => {
        collected.push({
          index: base + i + 1,
          url: item.url,
          name: item.title || item.bvid || `条目 ${base + i + 1}`,
          platform: 'bilibili',
          ...(item.bvid ? { sourceId: item.bvid } : {}),
          duration_ms: item.duration_ms,
          state: item.state,
        });
      });
      if (!pg.hasMore || collected.length >= neededCount) break;
    }
    const warnings: string[] = [];
    if (lastHasMore && !wantedMax && declaredTotal > collected.length) {
      warnings.push(`列表共 ${declaredTotal} 条，本次展开前 ${collected.length} 条；可用 partRange 或 offset/limit 分批提交`);
    }
    return finalizeBatchPreview(collected, {
      kind: 'collection',
      title: customTitle || title || (colTarget.kind === 'fav' ? 'B 站收藏夹' : 'B 站合集'),
      sourceUrl: url,
      warnings,
      partRange: input.partRange,
      parts: input.parts,
      offset,
      limit,
      mode,
      declaredTotal: Math.max(declaredTotal, collected.length),
    });
  }

  const platform = platformOf(url);

  // 3b. 酷我歌单明确不支持；网易云 / QQ / 酷狗 专辑或歌单
  if (platform === 'kuwo' && /playlist/i.test(url)) {
    throw new VdlError('unsupported', '酷我歌单暂不支持（接口要求 csrf + kw_token，首页不下发）');
  }
  const looksMusicList = ['netease', 'qq', 'kugou'].includes(platform) && (
    input.kind === 'album' || input.kind === 'playlist'
    || /album|playlist|special\/single|plist\/list|taoge\.html/i.test(url)
  );
  if (looksMusicList) {
    const resolved = platform === 'netease' ? await expandShortLink(url) : url;
    const wantsPlaylist = input.kind === 'playlist'
      || (platform === 'netease' && /\/playlist\b/i.test(resolved))
      || (platform === 'qq' && (/\/playlist\//i.test(resolved) || /taoge\.html/i.test(resolved)))
      || (platform === 'kugou' && (/\/special\/single\//i.test(resolved) || /\/plist\/list\//i.test(resolved)));
    const info = platform === 'netease'
      ? (wantsPlaylist ? await neteasePlaylist(resolved) : await neteaseAlbum(resolved))
      : platform === 'kugou'
        ? (wantsPlaylist ? await kugouPlaylist(resolved) : await kugouAlbum(resolved))
        : (wantsPlaylist ? await qqPlaylist(resolved) : await qqAlbum(resolved));
    const kind: BatchKind = info.kind === 'playlist' || wantsPlaylist ? 'playlist' : 'album';
    const items: BatchPreviewItem[] = info.tracks.map((t, idx) => ({
      index: idx + 1,
      url: t.url,
      name: t.author ? `${t.author} - ${t.title}` : t.title,
      platform,
      sourceId: t.id,
      duration_ms: t.duration_ms ?? null,
      state: 'ok',
    }));
    return finalizeBatchPreview(items, {
      kind,
      title: customTitle || info.title || (kind === 'playlist' ? '歌单' : '专辑'),
      sourceUrl: url,
      warnings: info.warnings || [],
      partRange: input.partRange,
      parts: input.parts,
      offset,
      limit,
      mode,
    });
  }

  // 3c. B 站单稿 / 多 P / 番剧（仅拉取基础信息 + CID，不请求 playurl）
  if (platform === 'bilibili') {
    const { probe } = await loadBiliParts(url);
    const media = probe.media!;
    const rawParts = media.parts.length
      ? media.parts
      : [{ index: 1, title: media.title, duration_ms: media.duration_ms, url: media.source_url, selected: true, cid: media.cid }];
    const items: BatchPreviewItem[] = rawParts.map((p) => ({
      index: p.index,
      url: p.url,
      name: rawParts.length > 1 ? `P${p.index} ${p.title}`.trim() : media.title,
      platform: 'bilibili',
      sourceId: media.id,
      ...(p.cid ? { cid: p.cid } : {}),
      partIndex: p.index,
      duration_ms: p.duration_ms,
      state: 'ok',
    }));
    return finalizeBatchPreview(items, {
      kind: 'parts',
      title: customTitle || media.title,
      sourceUrl: media.source_url,
      warnings: probe.warnings || [],
      partRange: input.partRange,
      parts: input.parts,
      offset,
      limit,
      mode,
    });
  }

  // 3d. 兜底单链接
  const single: BatchPreviewItem[] = [{
    index: 1, url, name: customTitle || url, platform, state: 'ok',
  }];
  return finalizeBatchPreview(single, {
    kind: 'urls',
    title: customTitle || url,
    sourceUrl: url,
    warnings: [],
    partRange: input.partRange,
    parts: input.parts,
    offset,
    limit,
    mode,
  });
}
