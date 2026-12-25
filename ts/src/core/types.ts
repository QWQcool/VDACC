export interface TranscribeConfig {
  /** 默认关闭；只有本机 config.json 显式设为 true 才允许调用外部转写 CLI。 */
  enabled?: boolean;
  /** 本地转写可执行文件（如 whisper-cli / faster-whisper 或完整路径），不经过 shell。 */
  command?: string;
  /** 参数数组模板，支持占位符 {audio} / {input} / {out_dir} / {out_base} / {srt} / {lang}。 */
  args?: string[];
  /** 是否先用 ffmpeg 提取 16kHz 单声道 WAV（默认 true）。 */
  extractAudio?: boolean;
  /** 默认语言提示（如 zh / en / auto），单次请求 transcribeLang 优先。 */
  language?: string;
  /** 转写超时秒数（默认 600，范围 10–3600）。 */
  timeoutSec?: number;
}

export interface Config {
  outDir?: string;
  theme?: 'light' | 'dark';
  concurrency?: number;
  limitRate?: number;
  allowGeneric?: boolean;
  /** 安装通用组件时记下的 SHA256，供 doctor / components 核对「已校验」而不是只看文件存在。 */
  ytdlpSha256?: string;
  /** 可选默认子目录命名模板（相对 outDir，如 `{platform}/{author}`）。 */
  dirTemplate?: string;
  /** 可选默认文件名模板（不含扩展名，如 `{id}_{title}_{format}`）。 */
  fileTemplate?: string;
  /** 可选外置转写 CLI 配置（仅允许在本机 config.json 配置，不接受 HTTP 远程改写）。 */
  transcribe?: TranscribeConfig;
}

export interface DownloadPreset {
  id: string;
  name: string;
  description?: string;
  builtin?: boolean;
  formatId?: string;
  cover?: boolean;
  subs?: boolean;
  subLang?: string;
  subLangs?: string[];
  subFormats?: SubtitleFormat[];
  chapters?: boolean;
  danmaku?: boolean;
  lyricsOnly?: boolean;
  lyricsTranslate?: boolean;
  /** 同时落盘标准化 `metadata.json` 元数据产物。 */
  metadata?: boolean;
  /** 无官方字幕时调用本机可选外置转写 CLI 生成字幕（需在 config.json 启用）。 */
  transcribe?: boolean;
  /** 外置转写语言提示（如 zh / en / auto）。 */
  transcribeLang?: string;
  dirTemplate?: string;
  fileTemplate?: string;
}

export type ShopImageKind = 'image' | 'detail_image' | 'live_photo';

export interface ShopSelection {
  imageIndices?: number[];
  detailIndices?: number[];
  /** 预览或重试时锁定素材，防止同一序号在两次抓取间指向别的图片。 */
  imageKeys?: Record<string, string>;
}

export interface ShopPicture {
  kind: ShopImageKind;
  index: number;
  imageKey: string;
  path: string | null;
  skipped: boolean;
  reason?: string;
  code?: string;
}

export interface DownloadOptions extends ShopSelection {
  cover?: boolean;
  subs?: boolean;
  /** B 站原始语言码。省略时自动优选，指定时不切换到另一种语言或 AI 轨。 */
  subLang?: string;
  /** B 站同 P 多选语言码。 */
  subLangs?: string[];
  /** B 站字幕导出格式，省略默认 ['srt']。 */
  subFormats?: SubtitleFormat[];
  chapters?: boolean;
  danmaku?: boolean;
  /** 网易云：只取歌词，不下载音频（任务级别） */
  lyricsOnly?: boolean;
  /** 网易云：同时保存翻译歌词（`.zh.lrc`） */
  lyricsTranslate?: boolean;
  /** 同时落盘统一标准 `metadata.json` 元数据产物，供外部 Agent 与本地素材库消费。 */
  metadata?: boolean;
  /** 无官方字幕时调用本机可选外置转写 CLI 生成 `srt/txt/json` 字幕（默认关闭）。 */
  transcribe?: boolean;
  /** 外置转写语言提示（如 zh / en / auto）。 */
  transcribeLang?: string;
  /** 跳过持久档案与历史复用，强制重新拉取与校验。 */
  force?: boolean;
  /** 可选下载预设 ID（内置或自定义）。 */
  preset?: string;
  /** 可选子目录模板（相对输出目录，如 `{platform}/{author}`）。 */
  dirTemplate?: string;
  /** 可选文件名模板（不含扩展名）。 */
  fileTemplate?: string;
}
export interface CoverResult { cover: string | null; coverReason?: string; warnings: string[] }

export interface ArchiveItemMeta {
  title?: string;
  author?: string;
  desc?: string;
  tags?: string[];
  sourceUrl?: string;
  publishedAt?: number | string | null;
}

/** 档位来自引擎实际选择。图集、纯歌词没有单独的主媒体文件。 */
export interface ArtifactSource {
  platform: string;
  sourceId: string | null;
  actualFormat: string | null;
  primary: 'audio' | 'video' | 'media' | null;
}

export function mediaSource(probe: ProbeResult, format: Format, primary: ArtifactSource['primary']): ArtifactSource {
  return { platform: probe.platform, sourceId: probe.media?.id || null, actualFormat: format.id, primary };
}

export type ArtifactKind = NonNullable<ArtifactSource['primary']> | 'image' | 'detail_image' | 'live_photo' | 'cover'
  | 'subtitle' | 'danmaku_xml' | 'danmaku_ass' | 'lyrics' | 'lyrics_translation' | 'note' | 'metadata'
  | 'clip' | 'frame' | 'contact_sheet' | 'markdown';

/** 记录本次交付。自动选档时 requestedFormat 为 null，ext 是落盘扩展名。 */
export interface DownloadArtifact extends Omit<ArtifactSource, 'primary'> {
  kind: ArtifactKind;
  status: 'saved' | 'missing';
  requestedFormat: string | null;
  path: string | null;
  bytes: number | null;
  ext: string | null;
  reason: string | null;
  cid?: number | null;
  language?: string | null;
  subtitleFormat?: SubtitleFormat;
  index?: number;
  imageKey?: string;
  skipped?: boolean;
  code?: string;
}

export interface LyricOutputs {
  original?: string;
  translation?: string;
  reason?: string;
  translationReason?: string;
}

/** 仅列本次清单中已核对的图片（与可选实况视频）。混合任务的 bytes 仍对应主视频，图片大小单列。 */
export interface ShopImageFiles {
  imageFiles: string[];
  detailImageFiles: string[];
  imageBytes: number;
  livePhotoFiles?: string[];
  livePhotoBytes?: number;
}

/** 三个入口共用同一份清单。旧任务缺少记录时不能把未知数量写成零。 */
export function shopImageFields(result: Partial<ShopImageFiles>): Partial<ShopImageFiles> {
  const { imageFiles, detailImageFiles, imageBytes, livePhotoFiles, livePhotoBytes } = result;
  return imageFiles
    ? {
      imageFiles,
      detailImageFiles,
      imageBytes,
      ...(livePhotoFiles?.length ? { livePhotoFiles, livePhotoBytes: livePhotoBytes ?? 0 } : {}),
    }
    : {};
}

export type SubtitleStatus = 'not_requested' | 'unsupported' | 'saved' | 'no_tracks' | 'login_required' | 'language_unavailable' | 'request_failed'
  | 'identity_mismatch' | 'invalid_timeline' | 'invalid_content' | 'write_failed' | 'transcribe_disabled' | 'transcribe_failed';

export const SUBTITLE_FORMATS = ['srt', 'txt', 'json'] as const;
export type SubtitleFormat = typeof SUBTITLE_FORMATS[number];

export interface BiliSubtitleFile {
  cid: number | null;
  lang: string | null;
  requestedLang?: string | null;
  label?: string | null;
  ai?: boolean;
  source?: 'official' | 'transcribe';
  format: SubtitleFormat;
  status: SubtitleStatus;
  path: string | null;
  count: number;
  reason: string | null;
  skipped?: boolean;
}

export interface BiliChapter { title: string; startMs: number; endMs: number }
export interface BiliSubtitleTrack { lang: string; label: string; ai: boolean }
export interface BiliChapterResult {
  chapterStatus: 'not_requested' | 'embedded' | 'unavailable' | 'unsupported' | 'failed';
  chapterCount: number;
  chapterReason: string | null;
}

/** 旧任务可能没有这些字段。已尝试但没有产物时保留 null 和 0，供调用方区分。 */
export interface BiliSidecarStatus {
  srtStatus?: SubtitleStatus;
  srtCid?: number | null;
  srt?: string | null;
  srtCount?: number;
  srtLang?: string | null;
  srtReason?: string | null;
  subtitles?: BiliSubtitleFile[];
  danmakuCount?: number;
  danmakuSupported?: boolean | null;
  /** 弹幕的 ASS 副本（能直接挂播放器看）；XML 原文始终是主产物。 */
  danmakuAss?: string | null;
  danmakuRendered?: number;
  danmakuSkipped?: number;
  danmakuReason?: string | null;
  danmakuAssReason?: string | null;
}

export interface Job extends DownloadOptions, BiliSidecarStatus, Partial<BiliChapterResult>, Partial<ShopImageFiles> {
  /** 旧历史和未完成任务没有清单，不能凭目录里的同名文件推断。 */
  artifacts?: DownloadArtifact[];
  id: string;
  url: string;
  /**
   * 提交时给的显示名（批量入口已经有歌名/分P 标题，顺手带上来）。
   * 队列里/失败的任务没有 `path`，界面只能退回 id 或档位 id——2026-11-23 真机回归
   * 看到任务卡写着 `mmwt04ayr20` 就是这么来的。探测/下载成功后仍以真实产物名为准。
   */
  name?: string;
  formatId: string;
  /** 音乐引擎实际选中的档位。省略表示旧任务、尚未选定或仅取歌词。 */
  actualFormat?: AudioFormat;
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  percent: number;
  bytes: number;
  total: number;
  path?: string;
  error?: { code: string; message: string; next_action?: string };
  createdAt: number;
  finishedAt?: number;
  cancelRequested?: boolean;
  skipped?: boolean;
  /** cover 和 danmaku 是请求开关，不能被同名的引擎产物路径覆盖。 */
  coverPath?: string | null;
  danmakuXml?: string | null;
  lyricsFiles?: string[];
  noteFile?: string | null;
  metadataFile?: string | null;
  warnings?: string[];
}

export interface Part {
  index: number;
  title: string;
  duration_ms: number | null;
  url: string;
  selected: boolean;
  /** B站 分P 的 cid；其它平台没有这一层，留空。 */
  cid?: number;
}

export interface Media {
  id: string;
  title: string;
  author: string;
  duration_ms: number | null;
  thumbnail: string;
  source_url: string;
  platform: string;
  parts: Part[];
  /** B 站仅查询当前 P，切换分 P 后按对应 URL 重新获取。 */
  cid?: number;
  subtitleTracks?: BiliSubtitleTrack[];
  subtitleStatus?: 'available' | SubtitleStatus;
  subtitleReason?: string;
  chapters?: BiliChapter[];
  chapterReason?: string;
  /** 简介/描述。只用于界面展示，不参与命名，也不保证所有平台都有。 */
  desc?: string;
  /** 平台官方发布时间（毫秒时间戳或 ISO 串），未知时省略。 */
  publishedAt?: number | string | null;
  /** 平台官方话题/标签列表。 */
  tags?: string[];
  /** 音乐专辑名等集合归属信息。 */
  album?: string | null;
  /**
   * 抖音商城的商品主图与详情长图 CDN 地址，只给界面预览用（缩略图/点开看原图），
   * 不参与落盘命名。其它平台没有这两组，缺省即空数组——别让壳层自己拼这个字段。
   */
  images?: string[];
  detailImages?: string[];
  imageKeys?: Record<string, string>;
  /** 实况图（Live Photo）对应的 1-based 图片序号列表（如小红书实况图），供界面标注与 MCP 摘要。 */
  livePhotoIndices?: number[];
}

export interface Format {
  id: string;
  label: string;
  width: number;
  height: number;
  ext: string;
  vcodec: string;
  acodec: string;
  fps: number;
  bytes: number | null;
  bitrate: number | null;
  watermark: boolean;
  recommended: boolean;
  available: boolean;
  reason: string | null;
  subtitles: Array<{ lang: string; name: string }>;
}

/** 仅公开可核对的档位字段。码率来自平台，未知时保留 null。 */
export type AudioFormat = Pick<Format, 'id' | 'label' | 'ext' | 'bitrate'>;

export function audioFormat({ id, label, ext, bitrate }: Format): AudioFormat {
  return { id, label, ext, bitrate };
}

export const MUSIC_SITES = ['netease', 'qq', 'kuwo', 'kugou'] as const;
export type MusicSite = typeof MUSIC_SITES[number];

export interface MusicCandidate {
  platform: MusicSite;
  id: string;
  url: string;
  title: string;
  artist: string | null;
  album: string | null;
  version: string | null;
  duration_ms: number | null;
  /** 搜索目录提供的标记。用户当前能否播放或下载某档位，需要另行 probe。 */
  previewHint: 'clip_listed' | null;
  rightsHint: 'subscription' | 'paid' | 'paid_download' | null;
}

export interface MusicSearchGroup {
  platform: MusicSite;
  total: number | null;
  nextPage: number | null;
  tracks: MusicCandidate[];
  dropped: number;
  error: ErrorBody | null;
}

export interface MusicSearchResult {
  schema: 2;
  ok: boolean;
  query: string;
  page: number;
  pageSize: number;
  groups: MusicSearchGroup[];
  error: ErrorBody | null;
}

export interface ErrorBody {
  code: string;
  message: string;
  next_action: string;
}

/** 收藏夹 / 合集这类"列表入口"的条目。只描述可下载对象，不携带播放地址。 */
export interface CollectionItem {
  bvid: string;
  title: string;
  author: string;
  cover: string;
  duration_ms: number | null;
  url: string;
  /** `gone` = 已失效/被删；`private` = 无权限。两种都要如实显示，不能过滤掉。 */
  state: 'ok' | 'gone' | 'private';
}

export type CollectionKind = 'fav' | 'season' | 'space' | 'toview';

export interface CollectionPage {
  source: 'bilibili-fav' | 'bilibili-space' | 'bilibili-toview';
  kind: CollectionKind;
  id: string;
  title: string;
  owner: string;
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
  items: CollectionItem[];
}

export interface ProbeResult {
  schema: number;
  ok: boolean;
  platform: string;
  engine: string;
  media: Media | null;
  formats: Format[];
  warnings: string[];
  error: ErrorBody | null;
}

export function emptyMedia(platform: string): Media {
  return {
    id: '', title: '', author: '', duration_ms: null, thumbnail: '',
    source_url: '', platform, parts: [],
  };
}

export function format(partial: Partial<Format> & { id: string; label: string }): Format {
  return {
    width: 0, height: 0, ext: 'mp4', vcodec: '', acodec: '', fps: 0,
    bytes: null, bitrate: null, watermark: false, recommended: false,
    available: true, reason: null, subtitles: [],
    ...partial,
  };
}

export type BatchKind = 'urls' | 'parts' | 'collection' | 'album' | 'playlist' | 'podcast';
export type BatchStatus = 'running' | 'done' | 'partial' | 'failed' | 'cancelled';
export type BatchItemStatus = 'pending' | 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
export type BatchRetryMode = 'incomplete' | 'failed' | 'missing' | 'all';

export interface BatchDownloadOptions extends Pick<
  DownloadOptions,
  'cover' | 'subs' | 'subLang' | 'subLangs' | 'subFormats' | 'chapters' | 'danmaku' | 'lyricsOnly' | 'lyricsTranslate' | 'metadata' | 'transcribe' | 'transcribeLang' | 'force' | 'preset' | 'dirTemplate' | 'fileTemplate'
> {
  formatId: string;
}

export interface BatchPreviewItem {
  index: number;
  url: string;
  name: string;
  platform?: string;
  sourceId?: string;
  cid?: number;
  partIndex?: number;
  duration_ms?: number | null;
  state: 'ok' | 'gone' | 'private';
}

export interface BatchPreview {
  kind: BatchKind;
  title: string;
  sourceUrl?: string;
  total: number;
  selectedTotal: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  nextOffset: number | null;
  /** 仅包含档案中尚未落盘的新增条目时为 true。 */
  onlyNew?: boolean;
  /** 因本地档案已完好落盘而跳过的条目数。 */
  archivedSkipped?: number;
  items: BatchPreviewItem[];
  warnings: string[];
}

export interface BatchItem extends Omit<BatchPreviewItem, 'state'> {
  state?: 'ok' | 'gone' | 'private';
  status: BatchItemStatus;
  jobId?: string | null;
  reused?: boolean;
  skipped?: boolean;
  percent?: number;
  bytes?: number;
  path?: string | null;
  artifacts?: DownloadArtifact[];
  warnings?: string[];
  error?: { code: string; message: string; next_action?: string } | null;
  finishedAt?: number;
}

export interface BatchCounts {
  total: number;
  pending: number;
  queued: number;
  running: number;
  done: number;
  failed: number;
  cancelled: number;
  skipped: number;
  interrupted: number;
}

export interface Batch {
  id: string;
  kind: BatchKind;
  title: string;
  sourceUrl?: string;
  options: BatchDownloadOptions;
  windowSize: number;
  status: BatchStatus;
  cancelRequested?: boolean;
  counts: BatchCounts;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
  warnings?: string[];
  items: BatchItem[];
}

export type BatchSummary = Omit<Batch, 'items'>;

export type WatchKind = 'collection' | 'playlist' | 'album' | 'parts' | 'podcast';
export type WatchCheckStatus = 'idle' | 'up_to_date' | 'updates_available' | 'synced' | 'error';

export interface WatchItem {
  id: string;
  name: string;
  url: string;
  kind?: WatchKind;
  preset?: string;
  formatId?: string;
  limit?: number;
  enabled: boolean;
  intervalMin?: number;
  createdAt: number;
  updatedAt: number;
  lastCheckedAt?: number;
  lastSyncedAt?: number;
  lastStatus?: WatchCheckStatus;
  lastTotal?: number;
  lastNewCount?: number;
  lastArchivedSkipped?: number;
  lastBatchId?: string | null;
  lastError?: string | null;
}

