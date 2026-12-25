/**
 * 微信公众号文章归档引擎（正文 + `metadata.json` + 配图 + 可选内嵌音视频）。
 *
 * - `formatId === 'note'`（且未传选图序号）：零图片/音视频流量，仅写 `.note.txt` 与 `.metadata.json`；
 * - 默认 / `formatId === 'article'`：使用 `.vdacc-gallery.sqlite` 管理文章目录配图，
 *   内嵌音频落 `media/audio_01.mp3`，有直链的内嵌视频落 `media/video_01.mp4`，无直链的如实标 `missing`。
 */
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { findArchivedArtifact } from '../core/archive';
import { DownloadCancelled, throwIfCancelled } from '../core/cancel';
import { VdlError } from '../core/errors';
import {
  digest, GalleryImageError, openGalleryDir, publishBuffer, saveGalleryPictures,
  videoExtension, type GalleryGetResult, type GalleryPicturePlan,
} from '../core/gallery';
import { UA } from '../core/http';
import { safeName } from '../core/naming';
import { scopedOperation } from '../core/operation';
import { resolveTemplateDir, resolveTemplateStem } from '../core/output_path';
import { shopSelection } from '../core/shop_selection';
import type { DownloadOptions } from '../core/types';
import {
  buildWechatMetadata, extractJsContentHtml, extractWechatAudios, extractWechatImages,
  extractWechatVideos, formatWechatNoteText, parseWechatArticleHtml, probeWechatWithFetcher,
  WECHAT_REFERER, wechatArticles, wechatItemMeta,
  type WechatArticleInfo, type WechatAudioItem, type WechatImageItem, type WechatVideoItem,
} from './wechat_probe';

export {
  buildWechatMetadata, extractJsContentHtml, extractWechatAudios, extractWechatImages,
  extractWechatVideos, formatWechatNoteText, parseWechatArticleHtml, wechatItemMeta,
  type WechatArticleInfo, type WechatAudioItem, type WechatImageItem, type WechatVideoItem,
};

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

async function fetchEmbeddedBinary(
  urls: string[],
  kind: 'audio' | 'video',
  label: string,
): Promise<Buffer> {
  let lastErr: unknown = null;
  for (const url of urls) {
    throwIfCancelled();
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, Referer: WECHAT_REFERER, Accept: '*/*' },
        redirect: 'follow',
      });
      if (!res.ok) throw new VdlError(`http_${res.status}`, `${label}下载失败 HTTP ${res.status}`);
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('text/html') || ct.includes('application/xhtml')) {
        throw new VdlError('bad_payload', `${label}返回了 HTML 页面而非媒体内容`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length) throw new VdlError('bad_payload', `${label}内容为空`);
      if (kind === 'video') {
        const ext = videoExtension(buf);
        if (!ext) throw new VdlError('bad_payload', `${label}格式无效（非 MP4/MOV/WebM）`);
      }
      return buf;
    } catch (err) {
      if (err instanceof DownloadCancelled) throw err;
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new VdlError('download_failed', `${label}下载失败`);
}

async function saveNoteOnly(info: WechatArticleInfo, outDir: string, opts: DownloadOptions = {}) {
  const force = opts.force === true;
  const vars = {
    platform: 'wechat', author: info.author, title: info.title, id: info.articleId, format: 'note',
  };
  const targetDir = resolveTemplateDir(outDir, opts.dirTemplate, vars);
  const stem = resolveTemplateStem(opts.fileTemplate, vars, `${info.articleId}_${safeName(info.title)}`);
  const archivedNote = !force
    ? findArchivedArtifact({ platform: 'wechat', sourceId: info.articleId, kind: 'note', actualFormat: 'note', outDir })
    : null;
  const archivedMeta = !force
    ? findArchivedArtifact({ platform: 'wechat', sourceId: info.articleId, kind: 'metadata', actualFormat: 'metadata', outDir })
    : null;
  const notePath = archivedNote ? archivedNote.path : join(targetDir, `${stem}.note.txt`);
  const metaPath = archivedMeta ? archivedMeta.path : join(targetDir, `${stem}.metadata.json`);
  const noteSkipped = archivedNote ? true : writeTextIfChanged(notePath, formatWechatNoteText(info), force);
  const metaSkipped = archivedMeta ? true : writeTextIfChanged(metaPath, JSON.stringify(buildWechatMetadata(info), null, 2) + '\n', force);
  return {
    source: { platform: 'wechat', sourceId: info.articleId, primary: null, actualFormat: 'note' as const },
    path: notePath,
    bytes: statSync(notePath).size,
    skipped: noteSkipped && metaSkipped,
    noteFile: notePath,
    metadataFile: metaPath,
    warnings: [] as string[],
    itemMeta: wechatItemMeta(info),
  };
}

async function probeWechatImpl(input: string) {
  return probeWechatWithFetcher(input);
}

async function getWechatImpl(
  input: string,
  formatId: string | null,
  outDir: string,
  opts: DownloadOptions = {},
) {
  const probe = await probeWechatImpl(input);
  const info = wechatArticles().get(probe.media!.id)!;
  const sel = shopSelection(opts);
  if (sel.detailIndices) {
    throw new VdlError('bad_input', '微信公众号文章没有详情图分组，请使用 --images 或 image_indices');
  }
  if (formatId === 'note' && !sel.imageIndices) {
    return saveNoteOnly(info, outDir, opts);
  }
  if (formatId && !['article', 'images', 'note'].includes(formatId)) {
    throw new VdlError('bad_input', '微信公众号档位可选 article 或 note');
  }

  const chosen = sel.imageIndices ? sel.imageIndices : info.images.map((item) => item.index);
  const plan: GalleryPicturePlan[] = chosen.map((index) => {
    const item = info.images[index - 1];
    if (!item) throw new VdlError('bad_input', '图片序号越界：' + index);
    if (sel.imageKeys && sel.imageKeys['image:' + index] !== item.imageKey) {
      throw new VdlError('identity_mismatch', '文章配图清单已变化，请重新解析后选择');
    }
    return {
      kind: 'image',
      group: 'images',
      index,
      imageKey: item.imageKey,
      urls: item.urls,
      label: `第 ${index} 张配图`,
      referer: WECHAT_REFERER,
    };
  });

  const root = resolveTemplateDir(outDir, opts.dirTemplate, {
    platform: 'wechat', author: info.author, title: info.title, id: info.articleId, format: 'article',
  });
  const { dir, db } = await openGalleryDir({
    outDir: root,
    title: info.title,
    fallbackTitle: `wechat_${info.articleId}`,
    identity: digest(`wechat:${info.articleId}`),
    suffix: info.articleId.slice(-10),
    dbName: '.vdacc-gallery.sqlite',
    conflictMessage: '同名公众号文章目录已被占用，请更换输出目录',
  });
  try {
    const notePath = join(dir, 'note.txt');
    const metaPath = join(dir, 'metadata.json');
    const noteSkipped = writeTextIfChanged(notePath, formatWechatNoteText(info), opts.force === true);
    const metaSkipped = writeTextIfChanged(metaPath, JSON.stringify(buildWechatMetadata(info), null, 2) + '\n', opts.force === true);

    const picRes = plan.length
      ? await saveGalleryPictures(db, dir, plan, { force: opts.force })
      : { pictures: [], imageFiles: [], detailImageFiles: [], imageBytes: 0, livePhotoFiles: [], livePhotoBytes: 0, failures: [] };

    const extraMedia: Array<{
      kind: 'audio' | 'video';
      path: string | null;
      actualFormat?: string | null;
      reason?: string | null;
      code?: string;
      index?: number;
      skipped?: boolean;
    }> = [];
    const warnings: string[] = [];
    let embeddedBytes = 0;
    let embeddedAllSkipped = true;

    if (info.audios.length || info.videos.length) {
      const mediaDir = join(dir, 'media');
      mkdirSync(mediaDir, { recursive: true });

      for (const audio of info.audios) {
        const dest = join(mediaDir, `audio_${String(audio.index).padStart(2, '0')}.mp3`);
        if (!opts.force && existsSync(dest) && statSync(dest).size > 0) {
          embeddedBytes += statSync(dest).size;
          extraMedia.push({ kind: 'audio', path: dest, actualFormat: `wechat-audio-${audio.index}`, index: audio.index, skipped: true });
          continue;
        }
        try {
          const buf = await fetchEmbeddedBinary(audio.urls, 'audio', `第 ${audio.index} 段内嵌音频`);
          publishBuffer(dest, buf);
          embeddedBytes += buf.length;
          embeddedAllSkipped = false;
          extraMedia.push({ kind: 'audio', path: dest, actualFormat: `wechat-audio-${audio.index}`, index: audio.index });
        } catch (err) {
          if (err instanceof DownloadCancelled) throw err;
          const e = err instanceof VdlError ? err : new VdlError('download_failed', (err as Error).message);
          warnings.push(`第 ${audio.index} 段内嵌音频下载失败：${e.message}`);
          extraMedia.push({ kind: 'audio', path: null, actualFormat: `wechat-audio-${audio.index}`, index: audio.index, code: e.code, reason: e.message });
        }
      }

      for (const video of info.videos) {
        if (!video.urls.length) {
          const reason = video.reason || '平台未在文章 SSR 中提供内嵌视频直链';
          warnings.push(`第 ${video.index} 个内嵌视频无法直接下载：${reason}`);
          extraMedia.push({ kind: 'video', path: null, actualFormat: `wechat-video-${video.index}`, index: video.index, code: 'no_stream', reason });
          continue;
        }
        const dest = join(mediaDir, `video_${String(video.index).padStart(2, '0')}.mp4`);
        if (!opts.force && existsSync(dest) && statSync(dest).size > 0) {
          embeddedBytes += statSync(dest).size;
          extraMedia.push({ kind: 'video', path: dest, actualFormat: `wechat-video-${video.index}`, index: video.index, skipped: true });
          continue;
        }
        try {
          const buf = await fetchEmbeddedBinary(video.urls, 'video', `第 ${video.index} 个内嵌视频`);
          publishBuffer(dest, buf);
          embeddedBytes += buf.length;
          embeddedAllSkipped = false;
          extraMedia.push({ kind: 'video', path: dest, actualFormat: `wechat-video-${video.index}`, index: video.index });
        } catch (err) {
          if (err instanceof DownloadCancelled) throw err;
          const e = err instanceof VdlError ? err : new VdlError('download_failed', (err as Error).message);
          warnings.push(`第 ${video.index} 个内嵌视频下载失败：${e.message}`);
          extraMedia.push({ kind: 'video', path: null, actualFormat: `wechat-video-${video.index}`, index: video.index, code: e.code, reason: e.message });
        }
      }
    }

    if (picRes.imageFiles.length) warnings.push(`文章配图 ${picRes.imageFiles.length} 张：${join(dir, 'images')}`);
    const totalBytes = statSync(notePath).size + statSync(metaPath).size + picRes.imageBytes + embeddedBytes;
    const result: GalleryGetResult & { extraMedia?: typeof extraMedia } = {
      source: { platform: 'wechat', sourceId: info.articleId, primary: null, actualFormat: 'article' },
      path: notePath,
      bytes: totalBytes,
      skipped: noteSkipped && metaSkipped && embeddedAllSkipped && picRes.pictures.every((p) => p.skipped),
      warnings,
      pictures: picRes.pictures,
      imageFiles: picRes.imageFiles,
      detailImageFiles: picRes.detailImageFiles,
      imageBytes: picRes.imageBytes,
      noteFile: notePath,
      metadataFile: metaPath,
      ...(extraMedia.length ? { extraMedia } : {}),
      itemMeta: wechatItemMeta(info),
    };
    if (picRes.failures.length) throw new GalleryImageError(result, picRes.failures);
    return result;
  } finally {
    db.close();
  }
}

export const probeWechat = scopedOperation(probeWechatImpl);
export const getWechat = scopedOperation(getWechatImpl);
