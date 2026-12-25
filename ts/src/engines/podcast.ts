/**
 * 播客采集引擎（小宇宙单集/节目主页 + 通用 RSS 2.0 / Atom）。
 *
 * 交付口径：
 * - 默认下载播客音频 + 同目录 `.note.txt`（Shownotes）+ `.metadata.json`，返回 `primary: 'audio'`，
 *   可无缝接入 `applyTranscribeHook`（外置转写）、`ts-archive.sqlite` FTS5 索引与 MCP `read`；
 * - 传 `formatId='note'` 时零音频流量，仅落盘 Shownotes 与结构化元数据。
 */
import { existsSync, readFileSync, renameSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { findArchivedArtifact, reserveMediaDestination } from '../core/archive';
import { DownloadCancelled, throwIfCancelled } from '../core/cancel';
import { releaseDest } from '../core/dest';
import { VdlError } from '../core/errors';
import { publishBuffer } from '../core/gallery';
import { UA } from '../core/http';
import { safeName } from '../core/naming';
import { scopedOperation } from '../core/operation';
import { resolveTemplateDir, resolveTemplateStem } from '../core/output_path';
import { report } from '../core/progress';
import { throttle } from '../core/rate';
import { saveCover } from '../core/sidecar';
import { mediaSource, type DownloadOptions } from '../core/types';
import {
  buildPodcastMetadata, fetchPodcastFeedPure, formatPodcastNoteText, isPodcastFeedUrl,
  parsePodcastInput, parseRssFeedXml, parseXiaoyuzhouEpisodeHtml, parseXiaoyuzhouNextData,
  parseXiaoyuzhouPodcastHtml, podcastEpisodes, podcastItemMeta, previewPodcast,
  probePodcastWithFetcher, rssEpisodeKey, XYZ_REFERER,
  type PodcastEpisodeInfo, type PodcastFeedInfo,
} from './podcast_probe';

export {
  buildPodcastMetadata, formatPodcastNoteText, isPodcastFeedUrl, parsePodcastInput,
  parseRssFeedXml, parseXiaoyuzhouEpisodeHtml, parseXiaoyuzhouNextData,
  parseXiaoyuzhouPodcastHtml, podcastItemMeta, previewPodcast, rssEpisodeKey,
  type PodcastEpisodeInfo, type PodcastFeedInfo,
};

export async function fetchPodcastFeed(input: string): Promise<PodcastFeedInfo> {
  return fetchPodcastFeedPure(input);
}

function writeTextIfChanged(path: string, text: string, force = false): boolean {
  const buf = Buffer.from(text, 'utf8');
  if (!force && existsSync(path)) {
    try {
      if (readFileSync(path).equals(buf)) return true;
    } catch { /* rewrite */ }
  }
  publishBuffer(path, buf);
  return false;
}

async function streamAudioTo(url: string, part: string, referer?: string): Promise<number> {
  let resume = existsSync(part) ? statSync(part).size : 0;
  const headers: Record<string, string> = { 'User-Agent': UA, Accept: '*/*' };
  if (referer) headers.Referer = referer;
  if (resume) headers.Range = `bytes=${resume}-`;
  const res = await fetch(url, { headers, redirect: 'follow' });
  if (!res.ok && res.status !== 206) {
    throw new VdlError(`http_${res.status}`, `播客音频下载失败 HTTP ${res.status}`);
  }
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('text/html') || ct.includes('application/xhtml')) {
    await res.body?.cancel().catch(() => {});
    throw new VdlError('bad_payload', '播客音频地址返回了 HTML 页面而非音频流');
  }
  if (resume && res.status !== 206) resume = 0;

  const total = Number(res.headers.get('content-length') || 0) + resume;
  const fh = await open(part, resume ? 'a' : 'w');
  let written = resume;
  let sinceStart = 0;
  const startedAt = Date.now();
  let last = 0;
  try {
    if (!res.body) throw new VdlError('no_stream', '播客音频响应没有 body');
    for await (const chunk of res.body as any) {
      throwIfCancelled();
      await fh.write(chunk);
      written += chunk.length;
      sinceStart += chunk.length;
      await throttle(sinceStart, startedAt);
      const now = Date.now();
      if (now - last > 200) { last = now; report(written, total); }
    }
  } finally {
    await fh.close();
  }
  report(written, total || written);
  return statSync(part).size;
}

async function downloadAudioCandidates(urls: string[], dest: string, referer?: string): Promise<number> {
  const part = dest + '.part';
  let last: unknown = null;
  for (const url of urls) {
    try {
      await streamAudioTo(url, part, referer);
      renameSync(part, dest);
      return statSync(dest).size;
    } catch (err) {
      if (err instanceof DownloadCancelled) throw err;
      last = err;
    }
  }
  throw last instanceof Error ? last : new VdlError('download_failed', '所有播客音频候选地址都失败');
}

async function saveNoteOnly(ep: PodcastEpisodeInfo, outDir: string, opts: DownloadOptions = {}) {
  const force = opts.force === true;
  const vars = {
    platform: 'podcast', author: ep.author || ep.showTitle, album: ep.showTitle, title: ep.title, id: ep.id, format: 'note',
  };
  const targetDir = resolveTemplateDir(outDir, opts.dirTemplate, vars);
  const stem = resolveTemplateStem(opts.fileTemplate, vars, `${ep.id}_${safeName(ep.title)}`);
  const archivedNote = !force
    ? findArchivedArtifact({ platform: 'podcast', sourceId: ep.id, kind: 'note', actualFormat: 'note', outDir })
    : null;
  const archivedMeta = !force
    ? findArchivedArtifact({ platform: 'podcast', sourceId: ep.id, kind: 'metadata', actualFormat: 'metadata', outDir })
    : null;
  const notePath = archivedNote ? archivedNote.path : join(targetDir, `${stem}.note.txt`);
  const metaPath = archivedMeta ? archivedMeta.path : join(targetDir, `${stem}.metadata.json`);
  const noteSkipped = archivedNote ? true : writeTextIfChanged(notePath, formatPodcastNoteText(ep), force);
  const metaSkipped = archivedMeta ? true : writeTextIfChanged(metaPath, JSON.stringify(buildPodcastMetadata(ep), null, 2) + '\n', force);
  return {
    source: { platform: 'podcast', sourceId: ep.id, primary: null, actualFormat: 'note' as const },
    path: notePath,
    bytes: statSync(notePath).size,
    skipped: noteSkipped && metaSkipped,
    noteFile: notePath,
    metadataFile: metaPath,
    warnings: [] as string[],
    itemMeta: podcastItemMeta(ep),
  };
}

async function probePodcastImpl(input: string) {
  return probePodcastWithFetcher(input);
}

async function getPodcastImpl(
  input: string,
  formatId: string | null,
  outDir: string,
  opts: DownloadOptions = {},
) {
  const probe = await probePodcastImpl(input);
  const ep = podcastEpisodes().get(probe.media!.id)!;
  const requested = formatId || 'audio';
  if (requested === 'note') {
    return saveNoteOnly(ep, outDir, opts);
  }
  if (requested !== 'audio') {
    throw new VdlError('no_stream', `没有找到档位 ${requested}（可用：audio / note）`);
  }
  if (!ep.audioUrl || !ep.audioUrls.length) {
    throw new VdlError(
      ep.paid ? 'paid_content' : 'no_stream',
      ep.unavailableReason || '该播客单集没有可下载的公开音频地址',
    );
  }

  const fmt = probe.formats.find((f) => f.id === 'audio')!;
  const vars = {
    platform: 'podcast',
    author: ep.author || ep.showTitle,
    album: ep.showTitle,
    title: ep.title,
    id: ep.id,
    format: ep.ext,
  };
  const targetDir = resolveTemplateDir(outDir, opts.dirTemplate, vars);
  const baseStem = resolveTemplateStem(opts.fileTemplate, vars, `${ep.id}_${safeName(ep.title)}`);
  const defaultDest = join(targetDir, `${baseStem}.${ep.ext}`);
  const reserved = reserveMediaDestination(
    { platform: 'podcast', sourceId: ep.id, kind: 'audio', actualFormat: fmt.id, outDir },
    defaultDest,
    opts.force === true,
  );
  const dest = reserved.dest;
  try {
    let skipped = reserved.reuse;
    if (!reserved.reuse) {
      await downloadAudioCandidates(
        ep.audioUrls,
        dest,
        ep.provider === 'xiaoyuzhou' ? XYZ_REFERER : undefined,
      );
      skipped = false;
    }

    const basePath = dest.replace(/\.[^.\\/]+$/, '');
    const archivedNote = !opts.force
      ? findArchivedArtifact({ platform: 'podcast', sourceId: ep.id, kind: 'note', ext: 'txt', outDir })
      : null;
    const archivedMeta = !opts.force
      ? findArchivedArtifact({ platform: 'podcast', sourceId: ep.id, kind: 'metadata', ext: 'json', outDir })
      : null;
    const notePath = archivedNote ? archivedNote.path : `${basePath}.note.txt`;
    const metaPath = archivedMeta ? archivedMeta.path : `${basePath}.metadata.json`;
    const noteSkipped = archivedNote ? true : writeTextIfChanged(notePath, formatPodcastNoteText(ep), opts.force === true);
    const metaSkipped = archivedMeta ? true : writeTextIfChanged(metaPath, JSON.stringify(buildPodcastMetadata(ep), null, 2) + '\n', opts.force === true);

    const archivedCover = opts.cover && !opts.force
      ? findArchivedArtifact({ platform: 'podcast', sourceId: ep.id, kind: 'cover', actualFormat: fmt.id, outDir })
      : null;
    const cover = opts.cover
      ? (archivedCover ? { cover: archivedCover.path, warnings: [] as string[] }
        : await saveCover(dest, ep.cover, ep.provider === 'xiaoyuzhou' ? XYZ_REFERER : ''))
      : { warnings: [] as string[] };

    return {
      source: mediaSource(probe, fmt, 'audio'),
      path: dest,
      bytes: statSync(dest).size,
      skipped: skipped && noteSkipped && metaSkipped,
      noteFile: notePath,
      metadataFile: metaPath,
      ...cover,
      warnings: [...(probe.warnings || []), ...(cover.warnings || [])],
      itemMeta: podcastItemMeta(ep),
    };
  } finally {
    releaseDest(dest);
  }
}

export const probePodcast = scopedOperation(probePodcastImpl);
export const getPodcast = scopedOperation(getPodcastImpl);
