/**
 * 端上小红书引擎：纯 HTTP SSR 解析（与桌面端共用 `ts/src/engines/xiaohongshu_probe.ts`），
 * 支持图文原图集（含按序号选图与 `imageKeys` 核对）、视频原流，以及 `note` 零媒体流量单取正文与元数据。
 */
import { safeName } from '../../../../ts/src/core/naming';
import { runOperation } from '../../../../ts/src/core/operation';
import type { ProbeResult } from '../../../../ts/src/core/types';
import {
  buildNoteMetadata, formatNoteText, probeXiaohongshuPure, probeXiaohongshuWithCookie,
  XHS_REFERER, xiaohongshuNotes, type XhsNoteInfo,
} from '../../../../ts/src/engines/xiaohongshu_probe';
import { startTransfer } from '../shims/transfer';
import { writeTextAndPublish } from './staging';

export type XhsDownloadHooks = {
  onProgress?: (bytes: number, total: number) => void;
  onReady?: (jobId: string, resumeFrom: number) => void;
};

export type XhsDownloadOptions = {
  cover?: boolean;
  imageIndices?: number[];
  imageKeys?: Record<string, string>;
};

export type XhsDownloadResult = {
  path: string;
  bytes: number;
  name: string;
  label: string;
  resumeFrom: number;
  ms: number;
  imageFiles?: string[];
  detailImageFiles?: string[];
  imageBytes?: number;
  livePhotoFiles?: string[];
  livePhotoBytes?: number;
  noteFile?: string | null;
  metadataFile?: string | null;
  warnings: string[];
};

function codedError(code: string, message: string): Error {
  const error = new Error(`${code}: ${message}`) as Error & { code?: string };
  error.code = code;
  return error;
}

export async function probeXiaohongshu(input: string): Promise<ProbeResult> {
  return probeXiaohongshuPure(input);
}

export async function downloadXiaohongshu(
  input: string,
  formatId: string | null = null,
  hooks: XhsDownloadHooks = {},
  options: XhsDownloadOptions = {},
): Promise<XhsDownloadResult> {
  const started = Date.now();
  let probe!: ProbeResult;
  let info!: XhsNoteInfo;

  await runOperation(async () => {
    probe = await probeXiaohongshuWithCookie(input);
    const cached = probe.media?.id ? xiaohongshuNotes().get(probe.media.id) : undefined;
    if (!cached) throw codedError('not_found', '未能缓存小红书笔记详情，请重试');
    info = cached;
  });

  const baseName = `${info.noteId}_${safeName(info.displayTitle)}`;
  const warnings: string[] = [];

  async function saveNoteAndMeta() {
    const noteRes = await writeTextAndPublish(`${baseName}.note.txt`, formatNoteText(info));
    const metaRes = await writeTextAndPublish(
      `${baseName}.metadata.json`,
      `${JSON.stringify(buildNoteMetadata(info), null, 2)}\n`,
    );
    return {
      noteFile: noteRes.path,
      metadataFile: metaRes.path,
      noteBytes: noteRes.bytes,
      metaBytes: metaRes.bytes,
    };
  }

  const selective = !!(options.imageIndices && options.imageIndices.length);

  // 1. 仅取笔记正文与元数据（零图片/视频流量）
  if (formatId === 'note' && !selective) {
    const saved = await saveNoteAndMeta();
    return {
      path: saved.noteFile,
      bytes: saved.noteBytes + saved.metaBytes,
      name: `${baseName}.note.txt`,
      label: '仅笔记正文与元数据',
      resumeFrom: 0,
      ms: Date.now() - started,
      noteFile: saved.noteFile,
      metadataFile: saved.metadataFile,
      warnings,
    };
  }

  // 2. 视频笔记
  if (info.type === 'video' && info.videos.length) {
    if (selective) {
      throw codedError('bad_input', '该小红书笔记是视频作品，不支持按序号选图');
    }
    const fmt = formatId
      ? probe.formats.find((f) => f.id === formatId && f.id !== 'note')
      : (probe.formats.find((f) => f.recommended) || probe.formats[0]);
    if (!fmt) {
      const usable = probe.formats.map((f) => f.id).join(' / ');
      throw codedError('no_stream', `没有找到档位 ${formatId}（可用：${usable}）`);
    }
    const stream = info.videos.find((v) => v.id === fmt.id);
    if (!stream?.urls.length) throw codedError('no_stream', '该视频档位没有可用地址');

    const videoName = `${baseName}_${safeName(fmt.label, 16, fmt.id)}.mp4`;
    let out: { path: string; bytes: number; name: string } | null = null;
    let resumeFrom = 0;
    let lastErr: unknown = null;
    for (const candidateUrl of stream.urls) {
      try {
        const handle = await startTransfer({
          url: candidateUrl,
          name: videoName,
          referer: XHS_REFERER,
          onProgress: hooks.onProgress,
        });
        resumeFrom = handle.resumeFrom;
        hooks.onReady?.(handle.jobId, handle.resumeFrom);
        out = await handle.done;
        break;
      } catch (err) {
        if ((err as { code?: string })?.code === 'cancelled') throw err;
        lastErr = err;
      }
    }
    if (!out) {
      throw lastErr instanceof Error ? lastErr : codedError('download_failed', '小红书视频所有候选地址都失败');
    }

    let noteFile: string | null = null;
    let metadataFile: string | null = null;
    try {
      const saved = await saveNoteAndMeta();
      noteFile = saved.noteFile;
      metadataFile = saved.metadataFile;
    } catch (err) {
      warnings.push(`保存笔记正文或元数据失败（视频已保留）：${(err as Error).message}`);
    }

    if (options.cover && info.thumbnail) {
      try {
        const coverHandle = await startTransfer({
          url: info.thumbnail,
          name: `${baseName}_cover.jpg`,
          referer: XHS_REFERER,
        });
        await coverHandle.done;
      } catch (err) {
        warnings.push(`保存封面失败（视频已保留）：${(err as Error).message}`);
      }
    }

    return {
      path: out.path,
      bytes: out.bytes,
      name: out.name || videoName,
      label: fmt.label,
      resumeFrom,
      ms: Date.now() - started,
      noteFile,
      metadataFile,
      warnings,
    };
  }

  // 3. 图文笔记
  if (formatId && !['images', 'live', 'note'].includes(formatId)) {
    throw codedError('bad_input', '小红书图文笔记档位可选 images、live 或 note');
  }
  const liveOnly = formatId === 'live';
  const chosen = selective ? [...new Set(options.imageIndices!)].sort((a, b) => a - b) : info.images.map((x) => x.index);
  const selectedItems = chosen.map((idx) => {
    const item = info.images[idx - 1];
    if (!item) throw codedError('bad_input', `图片序号越界：${idx}`);
    if (options.imageKeys && options.imageKeys['image:' + idx] !== item.imageKey) {
      throw codedError('identity_mismatch', '图片清单已变化，请重新解析后选择');
    }
    return item;
  });

  if (liveOnly) {
    const liveItems = selectedItems.filter((item) => item.livePhoto);
    if (!liveItems.length) {
      throw codedError('bad_input', '所选图片中没有实况图');
    }
    if (!liveItems.some((item) => item.liveUrls.length > 0)) {
      throw codedError('no_stream', '实况图缺少可用视频流地址');
    }
  }

  let noteFile: string | null = null;
  let metadataFile: string | null = null;
  try {
    const saved = await saveNoteAndMeta();
    noteFile = saved.noteFile;
    metadataFile = saved.metadataFile;
  } catch (err) {
    warnings.push(`保存笔记正文或元数据失败：${(err as Error).message}`);
  }

  const imageFiles: string[] = [];
  const livePhotoFiles: string[] = [];
  let imageBytes = 0;
  let livePhotoBytes = 0;
  let doneSteps = 0;
  const liveTargets = selectedItems.filter((item) => item.livePhoto);
  const totalSteps = liveOnly
    ? liveTargets.length
    : selectedItems.length + liveTargets.length;

  const downloadLiveClip = async (item: typeof selectedItems[number]) => {
    const num = String(item.index).padStart(2, '0');
    if (!item.liveUrls.length) {
      warnings.push(`第 ${item.index} 张实况图缺少可用视频流地址${liveOnly ? '' : '，仅保存静态原图'}`);
      return;
    }
    let savedLive: { path: string; bytes: number; name: string } | null = null;
    let lastLiveErr: unknown = null;
    for (const candidateUrl of item.liveUrls) {
      const extMatch = /\.([a-z0-9]{2,5})(?:$|\?|!)/i.exec(candidateUrl);
      const rawExt = extMatch?.[1]?.toLowerCase() || '';
      const ext = ['mp4', 'mov', 'webm'].includes(rawExt) ? rawExt : 'mp4';
      try {
        const handle = await startTransfer({
          url: candidateUrl,
          name: `${baseName}_${num}_live.${ext}`,
          referer: XHS_REFERER,
        });
        hooks.onReady?.(handle.jobId, handle.resumeFrom);
        savedLive = await handle.done;
        break;
      } catch (err) {
        if ((err as { code?: string })?.code === 'cancelled') throw err;
        lastLiveErr = err;
      }
    }
    if (!savedLive) {
      warnings.push(`第 ${item.index} 张实况视频下载失败：${(lastLiveErr as Error)?.message || '请求失败'}`);
    } else {
      livePhotoFiles.push(savedLive.path);
      livePhotoBytes += savedLive.bytes;
    }
  };

  if (liveOnly) {
    for (const item of liveTargets) {
      await downloadLiveClip(item);
      doneSteps += 1;
      hooks.onProgress?.(doneSteps, totalSteps);
    }
    if (!livePhotoFiles.length) {
      throw codedError('download_failed', warnings[0] || '小红书实况视频下载失败');
    }
    return {
      path: livePhotoFiles[0],
      bytes: livePhotoBytes,
      name: `${baseName} (${livePhotoFiles.length} 段实况)`,
      label: `仅实况视频（${livePhotoFiles.length} 段）`,
      resumeFrom: 0,
      ms: Date.now() - started,
      imageFiles: [],
      detailImageFiles: [],
      imageBytes: 0,
      livePhotoFiles,
      livePhotoBytes,
      noteFile,
      metadataFile,
      warnings,
    };
  }

  for (const item of selectedItems) {
    let saved: { path: string; bytes: number; name: string } | null = null;
    let lastErr: unknown = null;
    const num = String(item.index).padStart(2, '0');
    for (const candidateUrl of item.urls) {
      const extMatch = /\.([a-z0-9]{2,5})(?:$|\?|!)/i.exec(candidateUrl);
      const rawExt = extMatch?.[1]?.toLowerCase() || '';
      const ext = ['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(rawExt)
        ? (rawExt === 'jpeg' ? 'jpg' : rawExt)
        : 'jpg';
      try {
        const handle = await startTransfer({
          url: candidateUrl,
          name: `${baseName}_${num}.${ext}`,
          referer: XHS_REFERER,
        });
        hooks.onReady?.(handle.jobId, handle.resumeFrom);
        saved = await handle.done;
        break;
      } catch (err) {
        if ((err as { code?: string })?.code === 'cancelled') throw err;
        lastErr = err;
      }
    }
    if (!saved) {
      warnings.push(`第 ${item.index} 张笔记图下载失败：${(lastErr as Error)?.message || '请求失败'}`);
    } else {
      imageFiles.push(saved.path);
      imageBytes += saved.bytes;
    }
    doneSteps += 1;
    hooks.onProgress?.(doneSteps, totalSteps);

    if (item.livePhoto) {
      await downloadLiveClip(item);
      doneSteps += 1;
      hooks.onProgress?.(doneSteps, totalSteps);
    }
  }

  if (!imageFiles.length && !livePhotoFiles.length && !noteFile) {
    throw codedError('download_failed', warnings[0] || '小红书图集下载失败');
  }

  return {
    path: imageFiles[0] || livePhotoFiles[0] || noteFile || '',
    bytes: imageBytes + livePhotoBytes,
    name: livePhotoFiles.length
      ? `${baseName} (${imageFiles.length} 张 + ${livePhotoFiles.length} 段实况)`
      : `${baseName} (${imageFiles.length} 张)`,
    label: livePhotoFiles.length
      ? `图集（${imageFiles.length} 张，含 ${livePhotoFiles.length} 段实况）`
      : `图集（${imageFiles.length} 张）`,
    resumeFrom: 0,
    ms: Date.now() - started,
    imageFiles,
    detailImageFiles: [],
    imageBytes,
    ...(livePhotoFiles.length ? { livePhotoFiles, livePhotoBytes } : {}),
    noteFile,
    metadataFile,
    warnings,
  };
}
