import { buildArtifacts, type ArtifactInput } from './artifacts';
import { shopImageFields, type AudioFormat, type DownloadOptions } from './types';

/** 完整版和独立包共用开关及 JSON 映射，保留已有字段供旧调用方读取。 */
export function cliOptions(argv: string[]): DownloadOptions {
  return {
    cover: argv.includes('--cover'), subs: argv.includes('--subs'), danmaku: argv.includes('--danmaku'),
    lyricsOnly: argv.includes('--lyrics'), lyricsTranslate: argv.includes('--lyrics-translate'),
  };
}

export function downloadJson(
  out: ArtifactInput & { bytes: number; skipped?: boolean; actualFormat?: AudioFormat; lyricsFiles?: string[] },
  requested: string | null, opts: DownloadOptions,
) {
  return {
    schema: 2, ok: true, path: out.path, bytes: out.bytes, skipped: out.skipped ?? false,
    warnings: out.warnings || [], artifacts: buildArtifacts(out, requested, opts),
    actualFormat: out.actualFormat, lyricsFiles: out.lyricsFiles, ...shopImageFields(out),
    ...(opts.cover ? { cover: out.cover || null } : {}),
    ...(out.srtStatus ? {
      srt: out.srt, srt_count: out.srtCount, srt_status: out.srtStatus, srt_cid: out.srtCid,
      srt_lang: out.srtLang, srt_reason: out.srtReason,
    } : opts.subs ? { srt: null, srt_count: 0 } : {}),
  };
}
