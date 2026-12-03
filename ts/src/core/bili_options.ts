import { VdlError } from './errors';
import { platformOf } from './platform';

/** 语言码按平台原值区分人工和 AI 轨。无效输入必须报错，否则可能误用自动选轨。 */
export function subtitleLanguage(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(value.trim())) {
    throw new VdlError('bad_input', '请使用探测结果 subtitleTracks 中的语言码，例如 zh-CN 或 ai-zh');
  }
  return value.trim();
}

/** 只取字幕时拦住其他平台，避免不识别该档位的引擎下载整条视频。 */
export function requireBili(url: string) {
  if (platformOf(url) !== 'bilibili') {
    throw new VdlError('bad_input', '仅 B 站支持独立字幕、指定字幕语言和章节选项');
  }
}
