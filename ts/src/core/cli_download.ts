import { buildArtifacts, type ArtifactInput } from './artifacts';
import { subtitleLanguage } from './bili_options';
import { shopImageFields, type AudioFormat, type BiliChapterResult, type DownloadOptions } from './types';

/** 选项可放在链接前，不能把语言码、档位或输出目录误当成链接。 */
export function positionalArgs(argv: string[]): string[] {
  const valued = new Set(['-o', '--format', '--limit', '--offset', '--timeout', '--sub-lang',
    '--platform', '--page', '--page-size', '--images', '--detail-images']);
  const args: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    if (valued.has(argv[i])) i++;
    else if (!argv[i].startsWith('-')) args.push(argv[i]);
  }
  return args;
}

/** 完整版和独立包共用开关及 JSON 映射，保留已有字段供旧调用方读取。 */
export function cliOptions(argv: string[]): DownloadOptions {
  const index = argv.indexOf('--sub-lang');
  const subLang = subtitleLanguage(index < 0 ? undefined : argv[index + 1] || '');
  return {
    cover: argv.includes('--cover'), subs: !!subLang || argv.includes('--subs'), danmaku: argv.includes('--danmaku'),
    subLang, chapters: argv.includes('--chapters'),
    lyricsOnly: argv.includes('--lyrics'), lyricsTranslate: argv.includes('--lyrics-translate'),
  };
}

export function downloadJson(
  out: ArtifactInput & Partial<BiliChapterResult> & { bytes: number; skipped?: boolean; actualFormat?: AudioFormat; lyricsFiles?: string[] },
  requested: string | null, opts: DownloadOptions,
) {
  return {
    schema: 2, ok: true, path: out.path, bytes: out.bytes, skipped: out.skipped ?? false,
    warnings: out.warnings || [], artifacts: buildArtifacts(out, requested, opts),
    actualFormat: out.actualFormat, lyricsFiles: out.lyricsFiles, ...shopImageFields(out),
    chapterStatus: out.chapterStatus, chapterCount: out.chapterCount, chapterReason: out.chapterReason,
    ...(opts.cover ? { cover: out.cover || null } : {}),
    ...(out.srtStatus ? {
      srt: out.srt, srt_count: out.srtCount, srt_status: out.srtStatus, srt_cid: out.srtCid,
      srt_lang: out.srtLang, srt_reason: out.srtReason,
    } : opts.subs ? { srt: null, srt_count: 0 } : {}),
  };
}
