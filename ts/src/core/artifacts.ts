import { statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { wantsSubtitles } from './bili_options';
import type {
  ArchiveItemMeta, ArtifactKind, ArtifactSource, BiliSidecarStatus, DownloadArtifact, DownloadOptions, Job, LyricOutputs, ShopImageFiles, ShopPicture,
} from './types';

interface Sidecars extends BiliSidecarStatus {
  danmaku?: string | null;
}

export interface ArtifactInput extends Sidecars, Partial<ShopImageFiles> {
  source: ArtifactSource;
  pictures?: ShopPicture[];
  extraMedia?: Array<{
    kind: 'audio' | 'video';
    path: string | null;
    actualFormat?: string | null;
    reason?: string | null;
    code?: string;
    index?: number;
    skipped?: boolean;
  }>;
  path: string;
  cover?: string | null;
  coverReason?: string;
  warnings?: string[];
  lyrics?: LyricOutputs;
  noteFile?: string | null;
  metadataFile?: string | null;
  metadataReason?: string | null;
  /** 仅用于持久档案与本地素材库索引，不直接序列化到 `schema=2` 下载 JSON。 */
  itemMeta?: ArchiveItemMeta;
}

/** 只核对引擎明确交付的文件。目录、空文件及先前遗留的同名附属都不能算本次成功。 */
function recorder(source: ArtifactSource, requested: string | null, cid?: number | null) {
  const files: DownloadArtifact[] = [];
  function add(kind: ArtifactKind, file?: string | null, reason?: string | null, actual = source.actualFormat) {
    const item: DownloadArtifact = {
      kind, platform: source.platform, sourceId: source.sourceId,
      requestedFormat: requested || null, actualFormat: actual,
      status: 'missing', path: null, bytes: null, ext: null, reason: reason || '当前平台或档位不支持此项',
    };
    if (source.platform === 'bilibili') item.cid = cid ?? null;
    if (file) {
      const path = resolve(file);
      try {
        const stat = statSync(path);
        if (stat.isFile() && stat.size > 0) {
          item.status = 'saved';
          item.path = path;
          item.ext = extname(path).slice(1).toLowerCase() || null;
          item.bytes = stat.size;
          item.reason = null;
        } else item.reason = '文件为空或路径指向目录';
      } catch {
        item.reason = '文件不存在或无法读取';
      }
    }
    files.push(item);
    return item;
  }
  return { files, add };
}

function addSidecars(add: ReturnType<typeof recorder>['add'], out: Sidecars, opts: DownloadOptions) {
  if (out.subtitles?.length) {
    for (const entry of out.subtitles) {
      const actual = entry.source === 'transcribe' ? 'transcribe' : undefined;
      const item = add('subtitle', entry.path, entry.reason, actual);
      item.language = entry.lang ?? entry.requestedLang ?? null;
      item.subtitleFormat = entry.format;
      if (entry.cid != null && item.cid == null) item.cid = entry.cid;
      if (entry.skipped === true) item.skipped = true;
      if (item.status === 'missing') item.code = entry.status;
    }
  } else if (wantsSubtitles(opts) && !opts.transcribe) {
    add('subtitle', out.srt, out.srtReason).language = out.srtLang ?? opts.subLang ?? null;
  }
  if (opts.danmaku) {
    add('danmaku_xml', out.danmaku, out.danmakuReason);
    add('danmaku_ass', out.danmakuAss, out.danmakuAssReason || out.danmakuReason);
  }
}

/** 三个入口共用。纯歌词的 path 指向第一份歌词，商城的 path 还可能是目录，都不能重复列为媒体。 */
export function buildArtifacts(out: ArtifactInput, requested: string | null, opts: DownloadOptions): DownloadArtifact[] {
  const { files, add } = recorder(out.source, requested, out.srtCid);
  if (out.source.primary) add(out.source.primary, out.path);
  const imageFormat = (kind: 'image' | 'detail_image' | 'live_photo') =>
    kind === 'live_photo'
      ? 'live-photo'
      : out.source.platform === 'douyin-shop'
        ? (kind === 'image' ? 'shop-images' : 'shop-detail')
        : (kind === 'image' ? 'images' : 'detail');
  if (out.pictures) {
    for (const picture of out.pictures) {
      const { kind, path, reason, ...details } = picture;
      Object.assign(add(kind, path, reason, imageFormat(kind)), details);
    }
  } else {
    for (const path of out.imageFiles || []) add('image', path, null, imageFormat('image'));
    for (const path of out.detailImageFiles || []) add('detail_image', path, null, imageFormat('detail_image'));
    for (const path of out.livePhotoFiles || []) add('live_photo', path, null, imageFormat('live_photo'));
  }
  for (const extra of out.extraMedia || []) {
    const item = add(extra.kind, extra.path, extra.reason, extra.actualFormat ?? undefined);
    if (extra.index !== undefined) item.index = extra.index;
    if (extra.skipped === true) item.skipped = true;
    if (extra.code) item.code = extra.code;
  }
  if (opts.cover) add('cover', out.cover, out.coverReason);
  addSidecars(add, out, { ...opts, subs: wantsSubtitles(opts, requested) });
  if (out.lyrics || opts.lyricsOnly) add('lyrics', out.lyrics?.original, out.lyrics?.reason);
  if (opts.lyricsTranslate) add('lyrics_translation', out.lyrics?.translation, out.lyrics?.translationReason);
  if (out.noteFile) add('note', out.noteFile, null, 'note');
  if (out.metadataFile || opts.metadata) add('metadata', out.metadataFile, out.metadataReason || '未生成元数据文件', 'metadata');
  return files;
}

/** 补取只更新这次尝试的种类。旧记录仅沿用已知主文件，不能把当时请求的档位当成实际档位。 */
export function refreshArtifacts(job: Job, out: Sidecars & { sourceId: string | null }): DownloadArtifact[] {
  const main = job.artifacts?.find(file => ['audio', 'video', 'media'].includes(file.kind));
  const source: ArtifactSource = {
    platform: 'bilibili', sourceId: out.sourceId, actualFormat: main?.actualFormat ?? null, primary: null,
  };
  const { files, add } = recorder(source, job.formatId, out.srtCid);
  addSidecars(add, out, {
    subs: true, subLang: job.subLang, subLangs: job.subLangs, subFormats: job.subFormats,
    danmaku: job.danmaku === true,
  });
  const replaced = new Set(files.map(file => file.kind));
  const retained = job.artifacts?.filter(file => !replaced.has(file.kind)) ?? [];
  if (!job.artifacts && job.path) {
    const old = recorder({ ...source, sourceId: null }, job.formatId, job.srtCid);
    old.add('media', job.path);
    if (job.coverPath) old.add('cover', job.coverPath);
    if (!replaced.has('danmaku_xml') && job.danmakuXml) old.add('danmaku_xml', job.danmakuXml);
    if (!replaced.has('danmaku_ass') && job.danmakuAss) old.add('danmaku_ass', job.danmakuAss);
    retained.push(...old.files);
  }
  return [...retained, ...files];
}
