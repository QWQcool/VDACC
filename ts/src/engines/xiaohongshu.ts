/**
 * 小红书笔记采集引擎（图文 + 视频 + 笔记正文与结构化元数据）。
 *
 * 2026-12-06 实测结论：
 * - `xiaohongshu.com/explore/<24hex>?xsec_token=...` 与 `/discovery/item/<24hex>?xsec_token=...`
 *   纯 HTTP GET 直接返回 SSR HTML，内置 `window.__INITIAL_STATE__`，无需浏览器或登录态；
 * - 缺少 `xsec_token` 的裸链接会被平台重定向到 `/404?source=/404/sec_...`；
 *   App 分享短链（`xhslink.com`）重定向后会自带 `xsec_token`；
 * - 图片 `WB_DFT` / `urlDefault` 直链返回标准 JPEG/WebP，视频 `media.stream.h264[].masterUrl`
 *   支持 HTTP 206 Range 断点续传。
 */
import { existsSync, readFileSync, renameSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { findArchivedArtifact } from '../core/archive';
import { DownloadCancelled, throwIfCancelled } from '../core/cancel';
import { releaseDest, reserveDest } from '../core/dest';
import { VdlError } from '../core/errors';
import {
  digest, GalleryImageError, openGalleryDir, publishBuffer, saveGalleryPictures,
  type GalleryGetResult, type GalleryPicturePlan,
} from '../core/gallery';
import { UA } from '../core/http';
import { safeName } from '../core/naming';
import { resolveTemplateDir, resolveTemplateStem } from '../core/output_path';
import { scopedOperation } from '../core/operation';
import { report } from '../core/progress';
import { throttle } from '../core/rate';
import { shopSelection } from '../core/shop_selection';
import { saveCover } from '../core/sidecar';
import { authDir } from '../core/paths';
import { mediaSource, type DownloadOptions, type ProbeResult, type ShopPicture } from '../core/types';
import {
  buildNoteMetadata, extractNoteId, extractXhsImages, extractXhsVideoStreams,
  formatNoteText, parseInitialState, parseXiaohongshuNote, previewXiaohongshu,
  probeXiaohongshuWithCookie, XHS_REFERER, xiaohongshuNotes, xhsItemMeta,
  type XhsImageItem, type XhsNoteInfo, type XhsVideoStream,
} from './xiaohongshu_probe';

export {
  buildNoteMetadata, extractNoteId, extractXhsImages, extractXhsVideoStreams,
  formatNoteText, parseInitialState, parseXiaohongshuNote, previewXiaohongshu,
  type XhsImageItem, type XhsNoteInfo, type XhsVideoStream,
};

const REFERER = XHS_REFERER;

/** 读取本地可选小红书 cookie（仅域名匹配且未过期），没有时按匿名访问。 */
function xhsCookieHeader(url: URL): string {
  const file = join(authDir(), 'xiaohongshu.json');
  if (!existsSync(file)) return '';
  try {
    const state = JSON.parse(readFileSync(file, 'utf8'));
    const now = Date.now() / 1000;
    return (state.cookies || [])
      .filter((c: any) => {
        const raw = String(c.domain || '').toLowerCase();
        const domain = raw.replace(/^\./, '');
        if (!/(^|\.)xiaohongshu\.com$/.test(domain)) return false;
        if (url.hostname !== domain && !(raw.startsWith('.') && url.hostname.endsWith('.' + domain))) return false;
        const path = String(c.path || '/');
        return url.pathname === path || url.pathname.startsWith(path.endsWith('/') ? path : path + '/');
      })
      .filter((c: any) => !c.expires || c.expires < 0 || c.expires > now)
      .sort((a: any, b: any) => String(b.path || '/').length - String(a.path || '/').length)
      .map((c: any) => `${c.name}=${c.value}`)
      .join('; ');
  } catch {
    return '';
  }
}

async function probeXiaohongshuImpl(input: string): Promise<ProbeResult> {
  return probeXiaohongshuWithCookie(input, xhsCookieHeader);
}

async function streamVideoTo(url: string, part: string): Promise<number> {
  let resume = existsSync(part) ? statSync(part).size : 0;
  const headers: Record<string, string> = { 'User-Agent': UA, Referer: REFERER, Accept: '*/*' };
  if (resume) headers.Range = `bytes=${resume}-`;
  const res = await fetch(url, { headers, redirect: 'follow' });
  if (!res.ok && res.status !== 206) throw new VdlError(`http_${res.status}`, `小红书视频下载失败 HTTP ${res.status}`);
  if (resume && res.status !== 206) resume = 0;

  const total = Number(res.headers.get('content-length') || 0) + resume;
  const fh = await open(part, resume ? 'a' : 'w');
  let written = resume;
  let sinceStart = 0;
  const startedAt = Date.now();
  let last = 0;
  try {
    if (!res.body) throw new VdlError('no_stream', '视频响应没有 body');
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

async function downloadVideoCandidates(urls: string[], dest: string): Promise<number> {
  const part = dest + '.part';
  let last: unknown = null;
  for (const url of urls) {
    try {
      await streamVideoTo(url, part);
      renameSync(part, dest);
      return statSync(dest).size;
    } catch (err) {
      if (err instanceof DownloadCancelled) throw err;
      last = err;
    }
  }
  throw last instanceof Error ? last : new VdlError('download_failed', '所有视频候选地址都失败');
}

function writeTextIfChanged(path: string, text: string, force = false): boolean {
  const buf = Buffer.from(text, 'utf8');
  if (!force && existsSync(path)) {
    try {
      const existing = readFileSync(path);
      if (existing.equals(buf)) return true;
    } catch { /* rewrite */ }
  }
  publishBuffer(path, buf);
  return false;
}

async function saveNoteOnly(info: XhsNoteInfo, outDir: string, opts: DownloadOptions = {}) {
  const force = opts.force === true;
  const vars = {
    platform: 'xiaohongshu', author: info.author, title: info.displayTitle, id: info.noteId, format: 'note',
  };
  const targetDir = resolveTemplateDir(outDir, opts.dirTemplate, vars);
  const stem = resolveTemplateStem(opts.fileTemplate, vars, `${info.noteId}_${safeName(info.displayTitle)}`);
  const archivedNote = !force
    ? findArchivedArtifact({ platform: 'xiaohongshu', sourceId: info.noteId, kind: 'note', actualFormat: 'note', outDir })
    : null;
  const archivedMeta = !force
    ? findArchivedArtifact({ platform: 'xiaohongshu', sourceId: info.noteId, kind: 'metadata', actualFormat: 'metadata', outDir })
    : null;

  const notePath = archivedNote ? archivedNote.path : join(targetDir, `${stem}.note.txt`);
  const metaPath = archivedMeta ? archivedMeta.path : join(targetDir, `${stem}.metadata.json`);
  const noteSkipped = archivedNote ? true : writeTextIfChanged(notePath, formatNoteText(info), force);
  const metaSkipped = archivedMeta ? true : writeTextIfChanged(metaPath, JSON.stringify(buildNoteMetadata(info), null, 2) + '\n', force);
  return {
    source: { platform: 'xiaohongshu', sourceId: info.noteId || null, primary: null, actualFormat: 'note' },
    path: notePath,
    bytes: statSync(notePath).size,
    skipped: noteSkipped && metaSkipped,
    noteFile: notePath,
    metadataFile: metaPath,
    warnings: [] as string[],
    itemMeta: xhsItemMeta(info),
  };
}

async function getXiaohongshuImpl(
  input: string,
  formatId: string | null,
  outDir: string,
  opts: DownloadOptions = {},
) {
  const probe = await probeXiaohongshuImpl(input);
  const info = xiaohongshuNotes().get(probe.media!.id)!;
  const sel = shopSelection(opts);
  if (sel.detailIndices) {
    throw new VdlError('bad_input', '小红书笔记没有详情图分组，请使用 --images 或 image_indices');
  }

  // 仅取笔记正文与元数据（零图片/视频流量）
  if (formatId === 'note' && !sel.imageIndices) {
    return saveNoteOnly(info, outDir, opts);
  }

  // 视频笔记
  if (info.type === 'video' && info.videos.length) {
    if (sel.imageIndices) {
      throw new VdlError('bad_input', '该小红书笔记是视频作品，不支持按序号选图');
    }
    const fmt = formatId
      ? probe.formats.find((f) => f.id === formatId && f.id !== 'note')
      : (probe.formats.find((f) => f.recommended) || probe.formats[0]);
    if (!fmt) {
      const usable = probe.formats.map((f) => f.id).join(' / ');
      throw new VdlError('no_stream', `没有找到档位 ${formatId}（可用：${usable}）`);
    }
    const stream = info.videos.find((v) => v.id === fmt.id);
    if (!stream?.urls.length) throw new VdlError('no_stream', '该视频档位没有可用地址');

    const videoVars = {
      platform: 'xiaohongshu', author: info.author, title: info.displayTitle, id: info.noteId, format: fmt.label,
    };
    const targetDir = resolveTemplateDir(outDir, opts.dirTemplate, videoVars);
    const baseStem = resolveTemplateStem(opts.fileTemplate, videoVars, `${info.noteId}_${safeName(info.displayTitle)}`);
    const videoStem = opts.fileTemplate
      ? baseStem
      : `${baseStem}_${safeName(fmt.label, 16, fmt.id)}`;
    const archived = !opts.force
      ? findArchivedArtifact({ platform: 'xiaohongshu', sourceId: info.noteId, kind: 'video', actualFormat: fmt.id, outDir })
      : null;
    const dest = archived
      ? reserveDest(dirname(archived.path), basename(archived.path))
      : reserveDest(targetDir, `${videoStem}.mp4`);
    try {
      let skipped = true;
      if (!archived && (opts.force || !existsSync(dest))) {
        await downloadVideoCandidates(stream.urls, dest);
        skipped = false;
      }
      const notePath = join(dirname(dest), `${baseStem}.note.txt`);
      const metaPath = join(dirname(dest), `${baseStem}.metadata.json`);
      writeTextIfChanged(notePath, formatNoteText(info), opts.force === true);
      writeTextIfChanged(metaPath, JSON.stringify(buildNoteMetadata(info), null, 2) + '\n', opts.force === true);

      const archivedCover = opts.cover && !opts.force
        ? findArchivedArtifact({ platform: 'xiaohongshu', sourceId: info.noteId, kind: 'cover', actualFormat: fmt.id, outDir })
        : null;
      const cover = opts.cover
        ? (archivedCover ? { cover: archivedCover.path, warnings: [] }
          : await saveCover(dest, info.thumbnail, info.sourceUrl))
        : { warnings: [] };

      return {
        source: mediaSource(probe, fmt, 'video'),
        path: dest,
        bytes: statSync(dest).size,
        skipped,
        noteFile: notePath,
        metadataFile: metaPath,
        ...cover,
        itemMeta: xhsItemMeta(info),
      };
    } finally {
      releaseDest(dest);
    }
  }

  // 图文笔记
  if (formatId && !['images', 'live', 'note'].includes(formatId)) {
    throw new VdlError('bad_input', '小红书图文笔记档位可选 images、live 或 note');
  }
  const liveOnly = formatId === 'live';
  const chosen = sel.imageIndices ? sel.imageIndices : info.images.map((item) => item.index);
  const selectedItems = chosen.map((index) => {
    const item = info.images[index - 1];
    if (!item) throw new VdlError('bad_input', '图片序号越界：' + index);
    if (sel.imageKeys && sel.imageKeys['image:' + index] !== item.imageKey) {
      throw new VdlError('identity_mismatch', '图片清单已变化，请重新解析后选择');
    }
    return item;
  });

  const plan: GalleryPicturePlan[] = [];
  const missingLivePictures: ShopPicture[] = [];
  const warnings: string[] = [];

  if (liveOnly) {
    const liveItems = selectedItems.filter((item) => item.livePhoto);
    if (!liveItems.length) {
      throw new VdlError('bad_input', '所选图片中没有实况图');
    }
    for (const item of liveItems) {
      if (item.liveUrls.length > 0) {
        plan.push({
          kind: 'live_photo',
          group: 'live',
          index: item.index,
          imageKey: item.imageKey,
          urls: item.liveUrls,
          label: '第 ' + item.index + ' 张实况视频',
          referer: REFERER,
        });
      } else {
        missingLivePictures.push({
          kind: 'live_photo',
          index: item.index,
          imageKey: item.imageKey,
          path: null,
          skipped: false,
          code: 'no_stream',
          reason: '第 ' + item.index + ' 张实况图缺少可用视频流地址',
        });
        warnings.push(`第 ${item.index} 张实况图缺少可用视频流地址`);
      }
    }
    if (!plan.length) {
      throw new VdlError('no_stream', '实况图缺少可用视频流地址');
    }
  } else {
    for (const item of selectedItems) {
      plan.push({
        kind: 'image',
        group: 'images',
        index: item.index,
        imageKey: item.imageKey,
        urls: item.urls,
        label: '第 ' + item.index + ' 张笔记图',
        referer: REFERER,
      });
      if (item.livePhoto) {
        if (item.liveUrls.length > 0) {
          plan.push({
            kind: 'live_photo',
            group: 'live',
            index: item.index,
            imageKey: item.imageKey,
            urls: item.liveUrls,
            label: '第 ' + item.index + ' 张实况视频',
            referer: REFERER,
          });
        } else {
          missingLivePictures.push({
            kind: 'live_photo',
            index: item.index,
            imageKey: item.imageKey,
            path: null,
            skipped: false,
            code: 'no_stream',
            reason: '第 ' + item.index + ' 张实况图缺少可用视频流地址',
          });
          warnings.push(`第 ${item.index} 张实况图缺少可用视频流地址，仅保存静态原图`);
        }
      }
    }
  }

  const galleryRoot = resolveTemplateDir(outDir, opts.dirTemplate, {
    platform: 'xiaohongshu', author: info.author, title: info.displayTitle, id: info.noteId, format: liveOnly ? 'live' : 'images',
  });
  const { dir, db } = await openGalleryDir({
    outDir: galleryRoot,
    title: info.displayTitle,
    fallbackTitle: `xiaohongshu_${info.noteId}`,
    identity: digest('xiaohongshu:' + info.noteId),
    suffix: info.noteId.slice(-12),
    dbName: '.vdacc-gallery.sqlite',
    conflictMessage: '同名小红书笔记目录已被占用，请更换输出目录',
  });
  try {
    const notePath = join(dir, 'note.txt');
    const metaPath = join(dir, 'metadata.json');
    const noteSkipped = writeTextIfChanged(notePath, formatNoteText(info), opts.force === true);
    const metaSkipped = writeTextIfChanged(metaPath, JSON.stringify(buildNoteMetadata(info), null, 2) + '\n', opts.force === true);

    const { pictures, imageFiles, detailImageFiles, imageBytes, livePhotoFiles, livePhotoBytes, failures } = await saveGalleryPictures(
      db, dir, plan, { force: opts.force },
    );
    const kindOrder: Record<ShopPicture['kind'], number> = { image: 0, live_photo: 1, detail_image: 2 };
    const allPictures = [...pictures, ...missingLivePictures].sort(
      (a, b) => a.index - b.index || kindOrder[a.kind] - kindOrder[b.kind],
    );
    if (imageFiles.length) warnings.push('笔记图片 ' + imageFiles.length + ' 张：' + join(dir, 'images'));
    if (livePhotoFiles.length) warnings.push('实况视频 ' + livePhotoFiles.length + ' 段：' + join(dir, 'live'));
    const result: GalleryGetResult = {
      source: { platform: 'xiaohongshu', sourceId: info.noteId || null, primary: null, actualFormat: null },
      path: join(dir, liveOnly ? 'live' : 'images'),
      bytes: imageBytes + livePhotoBytes,
      skipped: noteSkipped && metaSkipped && allPictures.every((file) => file.skipped),
      warnings,
      pictures: allPictures,
      imageFiles,
      detailImageFiles,
      imageBytes,
      ...(livePhotoFiles.length ? { livePhotoFiles, livePhotoBytes } : {}),
      noteFile: notePath,
      metadataFile: metaPath,
      itemMeta: xhsItemMeta(info),
    };
    if (failures.length) throw new GalleryImageError(result, failures);
    return result;
  } finally {
    db.close();
  }
}

export const probeXiaohongshu = scopedOperation(probeXiaohongshuImpl);
export const getXiaohongshu = scopedOperation(getXiaohongshuImpl);
