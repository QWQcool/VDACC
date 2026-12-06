/**
 * 抖音桌面下载引擎；探测与预解析逻辑已拆分至 `douyin_probe.ts` 以便端上复用。
 */
import { existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { findArchivedArtifact } from '../core/archive';
import { DownloadCancelled, throwIfCancelled } from '../core/cancel';
import { releaseDest, reserveDest } from '../core/dest';
import { VdlError } from '../core/errors';
import {
  digest, GalleryImageError, openGalleryDir, saveGalleryPictures,
  type GalleryGetResult, type GalleryPicturePlan,
} from '../core/gallery';
import { UA } from '../core/http';
import { safeName } from '../core/naming';
import { buildMediaMetadata, mediaItemMeta, saveMetadataArtifact } from '../core/metadata';
import { resolveTemplateDir, resolveTemplateStem } from '../core/output_path';
import { scopedOperation } from '../core/operation';
import { report } from '../core/progress';
import { throttle } from '../core/rate';
import { shopSelection } from '../core/shop_selection';
import { saveCover } from '../core/sidecar';
import { mediaSource, type DownloadOptions, type ProbeResult } from '../core/types';
import {
  buildDouyinImageProbe, douyinImages, douyinUrls, extractDouyinImages, extractDouyinMusic,
  isBlockedResponse, isImageOnly, previewDouyin, probeDouyin, type DouyinImageItem,
} from './douyin_probe';

export {
  buildDouyinImageProbe, extractDouyinImages, extractDouyinMusic,
  isBlockedResponse, isImageOnly, previewDouyin, probeDouyin,
};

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

async function downloadStreamCandidates(urls: string[], dest: string, referer: string) {
  const part = dest + '.part';
  let last: unknown = null;
  for (const url of urls) {
    try {
      await streamTo(url, part, referer);
      renameSync(part, dest);
      return statSync(dest).size;
    } catch (e) {
      if (e instanceof DownloadCancelled) throw e;
      last = e;
    }
  }
  throw last instanceof Error ? last : new VdlError('download_failed', '所有候选都失败');
}

/** 抖音普通图文：按序号选图、逐张校验续传，并支持单独或随图下载背景配乐。 */
async function getDouyinGallery(
  probe: ProbeResult,
  items: DouyinImageItem[],
  formatId: string | null,
  outDir: string,
  opts: DownloadOptions,
) {
  const sel = shopSelection(opts);
  if (sel.detailIndices) {
    throw new VdlError('bad_input', '抖音图文没有详情图分组，请使用 --images 或 image_indices');
  }
  if (formatId && !['images', 'audio'].includes(formatId)) {
    throw new VdlError('bad_input', '抖音图文档位可选 images 或 audio');
  }
  const selective = !!sel.imageIndices;
  const wantAudio = formatId === 'audio';
  const wantImages = selective || !wantAudio;
  const audioFmt = probe.formats.find((f) => f.id === 'audio') || null;
  const audioUrls = douyinUrls().get('audio') || [];
  if (wantAudio && (!audioFmt || !audioUrls.length)) {
    throw new VdlError('no_stream', '该图文作品没有可下载的配乐音频');
  }

  // 仅取配乐：沿用单文件落盘与持久档案复用逻辑，避免多建一层空图集目录
  if (wantAudio && !wantImages && audioFmt) {
    const audioVars = {
      platform: 'douyin', author: probe.media!.author, title: probe.media!.title,
      id: probe.media!.id, format: 'audio',
    };
    const targetDir = resolveTemplateDir(outDir, opts.dirTemplate, audioVars);
    const stem = resolveTemplateStem(opts.fileTemplate, audioVars, `${probe.media!.id}_${safeName(probe.media!.title)}_audio`);
    const archived = !opts.force
      ? findArchivedArtifact({ platform: 'douyin', sourceId: probe.media!.id, kind: 'audio', actualFormat: 'audio', outDir })
      : null;
    const dest = archived
      ? reserveDest(dirname(archived.path), basename(archived.path))
      : reserveDest(targetDir, `${stem}.${audioFmt.ext}`);
    try {
      const saveMeta = (base: string) => (opts.metadata ? saveMetadataArtifact(
        base.replace(/\.(mp3|m4a|mp4|wav|aac)$/i, ''),
        buildMediaMetadata({
          platform: 'douyin', sourceId: probe.media!.id, url: probe.media!.source_url,
          title: probe.media!.title, author: probe.media!.author, desc: probe.media!.desc,
          tags: probe.media!.tags, publishedAt: probe.media!.publishedAt,
          durationMs: probe.media!.duration_ms, thumbnail: probe.media!.thumbnail,
          actualFormat: audioFmt, extra: { imageCount: items.length },
        }) as unknown as Record<string, unknown>,
        { archive: { outDir, platform: 'douyin', sourceId: probe.media!.id, force: opts.force } },
      ).path : null);
      if (archived || (!opts.force && existsSync(dest))) {
        const metadataFile = saveMeta(dest);
        return {
          source: mediaSource(probe, audioFmt, 'audio'),
          path: dest, bytes: statSync(dest).size, skipped: true, warnings: [],
          ...(metadataFile ? { metadataFile } : {}),
          itemMeta: mediaItemMeta(probe.media),
        };
      }
      const bytes = await downloadStreamCandidates(audioUrls, dest, probe.media!.source_url);
      const metadataFile = saveMeta(dest);
      return {
        source: mediaSource(probe, audioFmt, 'audio'),
        path: dest, bytes, skipped: false, warnings: [],
        ...(metadataFile ? { metadataFile } : {}),
        itemMeta: mediaItemMeta(probe.media),
      };
    } finally {
      releaseDest(dest);
    }
  }

  const chosen = selective ? sel.imageIndices! : items.map((item) => item.index);
  const plan: GalleryPicturePlan[] = chosen.map((index) => {
    const item = items[index - 1];
    if (!item) throw new VdlError('bad_input', '图片序号越界：' + index);
    if (sel.imageKeys && sel.imageKeys['image:' + index] !== item.imageKey) {
      throw new VdlError('identity_mismatch', '图片清单已变化，请重新解析后选择');
    }
    return {
      kind: 'image',
      group: 'images',
      index,
      imageKey: item.imageKey,
      urls: item.urls,
      label: '第 ' + index + ' 张图片',
      referer: probe.media!.source_url,
    };
  });

  const mediaId = probe.media!.id;
  const galleryRoot = resolveTemplateDir(outDir, opts.dirTemplate, {
    platform: 'douyin', author: probe.media!.author, title: probe.media!.title,
    id: mediaId, format: wantAudio ? 'audio' : 'images',
  });
  const { dir, db } = await openGalleryDir({
    outDir: galleryRoot,
    title: probe.media!.title,
    fallbackTitle: `douyin_${mediaId}`,
    identity: digest('douyin:' + mediaId),
    suffix: mediaId,
    dbName: '.vdacc-gallery.sqlite',
    conflictMessage: '同名图文目录已被占用，请更换输出目录',
  });
  try {
    const warnings: string[] = [];
    let audioPath = '';
    let audioBytes = 0;
    let audioSkipped = true;
    if (wantAudio && audioFmt) {
      audioPath = join(dir, `audio.${audioFmt.ext}`);
      if (!opts.force && existsSync(audioPath)) {
        audioBytes = statSync(audioPath).size;
      } else {
        audioBytes = await downloadStreamCandidates(audioUrls, audioPath, probe.media!.source_url);
        audioSkipped = false;
      }
    }

    const { pictures, imageFiles, detailImageFiles, imageBytes, failures } = await saveGalleryPictures(
      db, dir, plan, { force: opts.force },
    );
    const metaOut = opts.metadata ? saveMetadataArtifact(
      dir,
      buildMediaMetadata({
        platform: 'douyin', sourceId: mediaId, url: probe.media!.source_url,
        title: probe.media!.title, author: probe.media!.author, desc: probe.media!.desc,
        tags: probe.media!.tags, publishedAt: probe.media!.publishedAt,
        durationMs: probe.media!.duration_ms, thumbnail: probe.media!.thumbnail,
        actualFormat: wantAudio && audioFmt ? audioFmt : { id: 'images', label: '图集' },
        extra: { imageCount: items.length, hasAudio: !!audioFmt },
      }) as unknown as Record<string, unknown>,
      { inDirectory: true, archive: { outDir, platform: 'douyin', sourceId: mediaId, force: opts.force } },
    ) : null;
    if (imageFiles.length) warnings.push('图文图片 ' + imageFiles.length + ' 张：' + join(dir, 'images'));
    const path = wantAudio && audioPath ? audioPath : join(dir, 'images');
    const result: GalleryGetResult = {
      source: {
        platform: 'douyin',
        sourceId: mediaId || null,
        primary: wantAudio && audioFmt ? 'audio' : null,
        actualFormat: wantAudio && audioFmt ? 'audio' : null,
      },
      path,
      bytes: wantAudio ? audioBytes : imageBytes,
      skipped: audioSkipped && (!metaOut || metaOut.skipped) && pictures.every((file) => file.skipped),
      warnings,
      pictures,
      imageFiles,
      detailImageFiles,
      imageBytes,
      ...(metaOut ? { metadataFile: metaOut.path } : {}),
      itemMeta: mediaItemMeta(probe.media),
    };
    if (failures.length) throw new GalleryImageError(result, failures);
    return result;
  } finally {
    db.close();
  }
}

async function getDouyinImpl(input: string, formatId: string | null, outDir: string, opts: DownloadOptions = {}) {
  const probe = await probeDouyin(input);
  const galleryItems = probe.media?.id ? douyinImages().get(probe.media.id) : undefined;
  if (galleryItems?.length) {
    return getDouyinGallery(probe, galleryItems, formatId, outDir, opts);
  }
  if (opts.imageIndices || opts.detailIndices) {
    throw new VdlError('bad_input', '该链接是普通视频，不支持按序号选图');
  }
  const fmt = probe.formats.find((f) => f.id === formatId) ||
    probe.formats.find((f) => f.recommended) || probe.formats[0];
  const label = safeName(fmt.label, 16, fmt.id);
  const videoVars = {
    platform: 'douyin', author: probe.media!.author, title: probe.media!.title,
    id: probe.media!.id, format: fmt.label,
  };
  const targetDir = resolveTemplateDir(outDir, opts.dirTemplate, videoVars);
  const stem = resolveTemplateStem(opts.fileTemplate, videoVars, `${probe.media!.id}_${safeName(probe.media!.title)}_${label}`);
  const archived = !opts.force
    ? findArchivedArtifact({ platform: 'douyin', sourceId: probe.media!.id, kind: 'video', actualFormat: fmt.id, outDir })
    : null;
  // 并发时同标题会撞名：预留一个只在「同时写」时加后缀的路径
  const dest = archived
    ? reserveDest(dirname(archived.path), basename(archived.path))
    : reserveDest(targetDir, `${stem}.mp4`);
  try {
  const completed = async (skipped: boolean) => {
    const archivedCover = opts.cover && !opts.force
      ? findArchivedArtifact({ platform: 'douyin', sourceId: probe.media!.id, kind: 'cover', actualFormat: fmt.id, outDir })
      : null;
    const cover = opts.cover
      ? (archivedCover ? { cover: archivedCover.path, warnings: [] }
        : await saveCover(dest, probe.media!.thumbnail, probe.media!.source_url))
      : { warnings: [] };
    const metadataFile = opts.metadata ? saveMetadataArtifact(
      dest.replace(/\.mp4$/i, ''),
      buildMediaMetadata({
        platform: 'douyin', sourceId: probe.media!.id, url: probe.media!.source_url,
        title: probe.media!.title, author: probe.media!.author, desc: probe.media!.desc,
        tags: probe.media!.tags, publishedAt: probe.media!.publishedAt,
        durationMs: probe.media!.duration_ms, thumbnail: probe.media!.thumbnail,
        actualFormat: fmt,
      }) as unknown as Record<string, unknown>,
      { archive: { outDir, platform: 'douyin', sourceId: probe.media!.id, force: opts.force } },
    ).path : null;
    return {
      source: mediaSource(probe, fmt, 'video'),
      path: dest, bytes: statSync(dest).size, skipped,
      ...cover,
      ...(metadataFile ? { metadataFile } : {}),
      itemMeta: mediaItemMeta(probe.media),
    };
  };
  if (archived || (!opts.force && existsSync(dest))) return completed(true);

  const urls = douyinUrls().get(fmt.id) || [];
  if (!urls.length) throw new VdlError('no_stream', '该档位没有可用地址');
  await downloadStreamCandidates(urls, dest, probe.media!.source_url);
  return completed(false);
  } finally {
    releaseDest(dest);
  }
}

export const getDouyin = scopedOperation(getDouyinImpl);
