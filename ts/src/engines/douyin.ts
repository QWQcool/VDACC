/**
 * 抖音桌面下载引擎；探测与预解析逻辑已拆分至 `douyin_probe.ts` 以便端上复用。
 */
import { existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname } from 'node:path';

import { findArchivedArtifact } from '../core/archive';
import { DownloadCancelled, throwIfCancelled } from '../core/cancel';
import { releaseDest, reserveDest } from '../core/dest';
import { VdlError } from '../core/errors';
import { UA } from '../core/http';
import { safeName } from '../core/naming';
import { scopedOperation } from '../core/operation';
import { report } from '../core/progress';
import { throttle } from '../core/rate';
import { saveCover } from '../core/sidecar';
import { mediaSource, type DownloadOptions } from '../core/types';
import { douyinUrls, isBlockedResponse, isImageOnly, previewDouyin, probeDouyin } from './douyin_probe';

export { isBlockedResponse, isImageOnly, previewDouyin, probeDouyin };

async function streamTo(url: string, part: string, referer: string): Promise<number> {
  let resume = existsSync(part) ? statSync(part).size : 0;
  const headers: Record<string, string> = { 'User-Agent': UA, Referer: referer, Accept: '*/*' };
  if (resume) headers.Range = `bytes=${resume}-`;
  const res = await fetch(url, { headers, redirect: 'follow' });
  if (!res.ok && res.status !== 206) throw new VdlError(`http_${res.status}`, `下载失败: ${res.status}`);
  if (resume && res.status !== 206) resume = 0;

  const total = Number(res.headers.get('content-length') || 0) + resume;
  const fh = await open(part, resume ? 'a' : 'w');
  let written = resume;
  let sinceStart = 0;
  const startedAt = Date.now();
  let last = 0;
  try {
    if (!res.body) throw new VdlError('no_stream', '响应没有 body');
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

async function getDouyinImpl(input: string, formatId: string | null, outDir: string, opts: DownloadOptions = {}) {
  const probe = await probeDouyin(input);
  const fmt = probe.formats.find((f) => f.id === formatId) ||
    probe.formats.find((f) => f.recommended) || probe.formats[0];
  const label = safeName(fmt.label, 16, fmt.id);
  mkdirSync(outDir, { recursive: true });
  const stem = `${probe.media!.id}_${safeName(probe.media!.title)}_${label}`;
  const archived = !opts.force
    ? findArchivedArtifact({ platform: 'douyin', sourceId: probe.media!.id, kind: 'video', actualFormat: fmt.id, outDir })
    : null;
  // 并发时同标题会撞名：预留一个只在「同时写」时加后缀的路径
  const dest = archived
    ? reserveDest(dirname(archived.path), basename(archived.path))
    : reserveDest(outDir, `${stem}.mp4`);
  try {
  const completed = async (skipped: boolean) => {
    const archivedCover = opts.cover && !opts.force
      ? findArchivedArtifact({ platform: 'douyin', sourceId: probe.media!.id, kind: 'cover', actualFormat: fmt.id, outDir })
      : null;
    const cover = opts.cover
      ? (archivedCover ? { cover: archivedCover.path, warnings: [] }
        : await saveCover(dest, probe.media!.thumbnail, probe.media!.source_url))
      : { warnings: [] };
    return {
      source: mediaSource(probe, fmt, 'video'),
      path: dest, bytes: statSync(dest).size, skipped,
      ...cover,
    };
  };
  if (archived || (!opts.force && existsSync(dest))) return completed(true);

  const urls = douyinUrls().get(fmt.id) || [];
  if (!urls.length) throw new VdlError('no_stream', '该档位没有可用地址');
  const part = dest + '.part';
  let last: unknown = null;
  for (const url of urls) {
    try {
      await streamTo(url, part, probe.media!.source_url);
      renameSync(part, dest);
      return completed(false);
    } catch (e) {
      if (e instanceof DownloadCancelled) throw e;
      last = e;
    }
  }
  throw last instanceof Error ? last : new VdlError('download_failed', '所有候选都失败');
  } finally {
    releaseDest(dest);
  }
}

export const getDouyin = scopedOperation(getDouyinImpl);
