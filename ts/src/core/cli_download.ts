import { buildArtifacts, type ArtifactInput } from './artifacts';
import { normalizeSubtitleOptions, transcribeLanguage, wantsSubtitles } from './bili_options';
import {
  shopImageFields, type AudioFormat, type BiliChapterResult, type BiliSubtitleFile, type DownloadOptions,
} from './types';

/** 选项可放在链接前，不能把语言码、档位或输出目录误当成链接。 */
export function positionalArgs(argv: string[]): string[] {
  const valued = new Set(['-o', '--format', '--limit', '--offset', '--parts', '--max', '--timeout', '--sub-lang', '--sub-format',
    '--platform', '--page', '--page-size', '--images', '--detail-images',
    '--preset', '--dir-template', '--file-template', '--name', '--desc',
    '--author', '--kind', '--since', '--until', '--transcribe-lang']);
  const args: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    if (valued.has(argv[i])) i++;
    else if (!argv[i].startsWith('-')) args.push(argv[i]);
  }
  return args;
}

function collectCommaFlags(argv: string[], flagName: string): string[] | undefined {
  const values: string[] = [];
  let seen = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== flagName) continue;
    seen = true;
    const raw = argv[i + 1];
    if (!raw || raw.startsWith('-')) {
      values.push('');
      continue;
    }
    for (const part of raw.split(',')) values.push(part);
    i++;
  }
  return seen ? values : undefined;
}

function singleFlag(argv: string[], flagName: string): string | undefined {
  const i = argv.indexOf(flagName);
  if (i < 0) return undefined;
  const next = argv[i + 1];
  return next !== undefined && !next.startsWith('-') ? next : '';
}

/** 完整版和独立包共用开关及 JSON 映射，保留已有字段供旧调用方读取。 */
export function cliOptions(argv: string[]): DownloadOptions {
  const langs = collectCommaFlags(argv, '--sub-lang');
  const formats = collectCommaFlags(argv, '--sub-format');
  const subOpts = normalizeSubtitleOptions(
    langs?.length === 1 ? langs[0] : undefined,
    langs && langs.length > 1 ? langs : undefined,
    formats,
  );
  const preset = singleFlag(argv, '--preset');
  const dirTemplate = singleFlag(argv, '--dir-template');
  const fileTemplate = singleFlag(argv, '--file-template');
  const transcribeLang = transcribeLanguage(singleFlag(argv, '--transcribe-lang'));
  const hasExplicitCover = argv.includes('--cover');
  const hasExplicitSubs = argv.includes('--subs');
  const hasExplicitDanmaku = argv.includes('--danmaku');
  const hasExplicitChapters = argv.includes('--chapters');
  const hasExplicitLyrics = argv.includes('--lyrics');
  const hasExplicitLyricsTrans = argv.includes('--lyrics-translate');
  const hasExplicitMetadata = argv.includes('--metadata');
  const hasExplicitTranscribe = argv.includes('--transcribe') || !!transcribeLang;
  return {
    ...(hasExplicitCover ? { cover: true } : {}),
    ...(wantsSubtitles({
      subs: hasExplicitSubs,
      subLang: subOpts.subLang,
      subLangs: subOpts.subLangs,
      subFormats: hasExplicitTranscribe ? undefined : subOpts.subFormats,
    }) ? { subs: true } : {}),
    ...(hasExplicitDanmaku ? { danmaku: true } : {}),
    ...subOpts,
    ...(hasExplicitChapters ? { chapters: true } : {}),
    ...(hasExplicitLyrics ? { lyricsOnly: true } : {}),
    ...(hasExplicitLyricsTrans ? { lyricsTranslate: true } : {}),
    ...(hasExplicitMetadata ? { metadata: true } : {}),
    ...(hasExplicitTranscribe ? { transcribe: true } : {}),
    ...(transcribeLang ? { transcribeLang } : {}),
    ...(argv.includes('--force') ? { force: true } : {}),
    ...(preset !== undefined ? { preset } : {}),
    ...(dirTemplate !== undefined ? { dirTemplate } : {}),
    ...(fileTemplate !== undefined ? { fileTemplate } : {}),
  };
}

export function downloadJson(
  out: ArtifactInput & Partial<BiliChapterResult> & {
    bytes: number; skipped?: boolean; actualFormat?: AudioFormat; lyricsFiles?: string[]; subtitles?: BiliSubtitleFile[];
  },
  requested: string | null, opts: DownloadOptions,
) {
  return {
    schema: 2, ok: true, path: out.path, bytes: out.bytes, skipped: out.skipped ?? false,
    warnings: out.warnings || [], artifacts: buildArtifacts(out, requested, opts),
    actualFormat: out.actualFormat, lyricsFiles: out.lyricsFiles, ...shopImageFields(out),
    ...(out.noteFile ? { noteFile: out.noteFile } : {}),
    ...(out.metadataFile ? { metadataFile: out.metadataFile } : {}),
    chapterStatus: out.chapterStatus, chapterCount: out.chapterCount, chapterReason: out.chapterReason,
    ...(opts.cover ? { cover: out.cover || null } : {}),
    ...(out.subtitles?.length ? { subtitles: out.subtitles } : {}),
    ...(out.srtStatus ? {
      srt: out.srt, srt_count: out.srtCount, srt_status: out.srtStatus, srt_cid: out.srtCid,
      srt_lang: out.srtLang, srt_reason: out.srtReason,
    } : opts.subs ? { srt: null, srt_count: 0 } : {}),
  };
}
