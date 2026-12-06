import { VdlError } from './errors';
import { platformOf } from './platform';
import { SUBTITLE_FORMATS, type DownloadOptions, type SubtitleFormat } from './types';

/** 语言码按平台原值区分人工和 AI 轨。无效输入必须报错，否则可能误用自动选轨。 */
export function subtitleLanguage(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(value.trim())) {
    throw new VdlError('bad_input', '请使用探测结果 subtitleTracks 中的语言码，例如 zh-CN 或 ai-zh');
  }
  return value.trim();
}

/** 校验并去重同 P 多选语言码；仅大小写不同会触发 Windows 路径覆盖，必须拒绝。 */
export function subtitleLanguages(subLang?: unknown, subLangs?: unknown): string[] | undefined {
  const raw: string[] = [];
  const single = subtitleLanguage(subLang);
  if (single) raw.push(single);
  if (subLangs !== undefined) {
    if (!Array.isArray(subLangs) || !subLangs.length || subLangs.length > 20) {
      throw new VdlError('bad_input', 'subLangs 必须是包含 1–20 个语言码的数组');
    }
    for (const item of subLangs) {
      const code = subtitleLanguage(item);
      if (!code) throw new VdlError('bad_input', '请使用探测结果 subtitleTracks 中的语言码，例如 zh-CN 或 ai-zh');
      raw.push(code);
    }
  }
  if (!raw.length) return undefined;
  const deduped: string[] = [];
  const exact = new Set<string>();
  const lower = new Map<string, string>();
  for (const code of raw) {
    if (exact.has(code)) continue;
    const key = code.toLowerCase();
    const prev = lower.get(key);
    if (prev && prev !== code) {
      throw new VdlError('bad_input', '字幕语言列表中存在仅大小写不同的重复项，请使用探测结果中的原始语言码');
    }
    exact.add(code);
    lower.set(key, code);
    deduped.push(code);
  }
  if (deduped.length > 20) throw new VdlError('bad_input', '每次最多选择 20 种字幕语言');
  return deduped;
}

/** 校验字幕导出格式（srt / txt / json），去重并保留顺序。 */
export function subtitleFormats(value: unknown): SubtitleFormat[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.length) {
    throw new VdlError('bad_input', '字幕格式仅支持 srt、txt、json');
  }
  const formats: SubtitleFormat[] = [];
  for (const item of value) {
    if (typeof item !== 'string') throw new VdlError('bad_input', '字幕格式仅支持 srt、txt、json');
    const fmt = item.trim().toLowerCase() as SubtitleFormat;
    if (!SUBTITLE_FORMATS.includes(fmt)) throw new VdlError('bad_input', '字幕格式仅支持 srt、txt、json');
    if (!formats.includes(fmt)) formats.push(fmt);
  }
  return formats;
}

/** 合并新旧语言字段为有序去重数组；空数组代表自动选轨。 */
export function canonicalSubLangs(opts: Pick<DownloadOptions, 'subLang' | 'subLangs'>): string[] {
  const result: string[] = [];
  const add = (value?: string) => {
    const clean = typeof value === 'string' ? value.trim() : '';
    if (clean && !result.includes(clean)) result.push(clean);
  };
  add(opts.subLang);
  for (const lang of opts.subLangs || []) add(lang);
  return result;
}

/** 归整字幕导出格式，未指定时默认 ['srt']。 */
export function canonicalSubFormats(opts: Pick<DownloadOptions, 'subFormats'>): SubtitleFormat[] {
  const result: SubtitleFormat[] = [];
  for (const item of opts.subFormats || []) {
    const fmt = String(item || '').trim().toLowerCase() as SubtitleFormat;
    if (SUBTITLE_FORMATS.includes(fmt) && !result.includes(fmt)) result.push(fmt);
  }
  return result.length ? result : ['srt'];
}

/** 任一字幕开关、语言或格式参数有效即视为请求字幕。 */
export function wantsSubtitles(
  opts: Pick<DownloadOptions, 'subs' | 'subLang' | 'subLangs' | 'subFormats'>,
  formatId?: string | null,
): boolean {
  return !!(opts.subs || opts.subLang || opts.subLangs?.length || opts.subFormats?.length || formatId === 'subtitle');
}

/** 标准化入参：单语言仍用 subLang 兼容旧结构，仅在非默认格式时写入 subFormats。 */
export function normalizeSubtitleOptions(
  subLang?: unknown, subLangs?: unknown, subFormats?: unknown,
): Pick<DownloadOptions, 'subLang' | 'subLangs' | 'subFormats'> {
  const langs = subtitleLanguages(subLang, subLangs);
  const formats = subtitleFormats(subFormats);
  const out: Pick<DownloadOptions, 'subLang' | 'subLangs' | 'subFormats'> = {};
  if (langs?.length === 1) out.subLang = langs[0];
  else if ((langs?.length || 0) > 1) out.subLangs = langs;
  if (formats && !(formats.length === 1 && formats[0] === 'srt')) out.subFormats = formats;
  return out;
}

/** 校验可选的外置转写语言提示（如 zh / en / auto），阻断空格、斜杠与注入字符。 */
export function transcribeLanguage(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(value.trim())) {
    throw new VdlError('bad_input', 'transcribeLang 必须是简短语言码（如 zh、en、ja、auto）');
  }
  return value.trim();
}

/** 仅当请求了 B 站专属字幕/章节选项时才拦截非 B 站链接；外置转写场景允许非 B 站传 subFormats。 */
export function requiresBiliOptions(
  opts: Pick<DownloadOptions, 'subLang' | 'subLangs' | 'subFormats' | 'chapters' | 'transcribe'>,
  formatId?: string | null,
): boolean {
  return formatId === 'subtitle'
    || !!(opts.subLang || opts.subLangs?.length || opts.chapters === true)
    || (!!opts.subFormats?.length && opts.transcribe !== true);
}

/** 只取字幕时拦住其他平台，避免不识别该档位的引擎下载整条视频。 */
export function requireBili(url: string) {
  if (platformOf(url) !== 'bilibili') {
    throw new VdlError('bad_input', '仅 B 站支持独立字幕、指定字幕语言和章节选项');
  }
}
