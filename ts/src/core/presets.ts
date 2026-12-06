/**
 * 可保存与跨入口复用的下载预设（CLI / HTTP / Web / MCP 共用）。
 *
 * 设计口径：
 * 1. 内置预设开箱即用且不可被覆盖删除，保证文档与脚本里的预设名恒定有效；
 * 2. 自定义预设保存在 `%LOCALAPPDATA%\vdl\presets.json`（支持 `VDL_PRESETS_FILE` 测试隔离），原子写入；
 * 3. 参数优先级：单次请求显式传入 > 预设 > 全局 `config.json` 模板默认值。
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { normalizeSubtitleOptions, transcribeLanguage, wantsSubtitles } from './bili_options';
import { loadConfig } from './config';
import { VdlError } from './errors';
import { assertDirTemplate, assertFileTemplate } from './output_path';
import { writeJsonAtomic } from './storage';
import type { Config, DownloadOptions, DownloadPreset, SubtitleFormat } from './types';

const PRESET_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export const BUILTIN_PRESETS: readonly DownloadPreset[] = Object.freeze([
  {
    id: 'bili-subs',
    name: 'B 站学习字幕包',
    description: '只下中英双语字幕（SRT/TXT/JSON，零视频流量），按平台与作者分目录',
    builtin: true,
    formatId: 'subtitle',
    subs: true,
    subLangs: ['zh-CN', 'en-US'],
    subFormats: ['srt', 'txt', 'json'],
    dirTemplate: '{platform}/{author}',
  },
  {
    id: 'bili-1080-full',
    name: 'B 站 1080P + 字幕 + 章节',
    description: '1080P 视频附带封面、字幕与章节封装，按平台与作者分目录',
    builtin: true,
    formatId: 'bili-1920',
    cover: true,
    subs: true,
    chapters: true,
    metadata: true,
    dirTemplate: '{platform}/{author}',
  },
  {
    id: 'music-lossless',
    name: '无损音乐 + 翻译歌词',
    description: '优先无损档位并同步保存翻译歌词，按平台与歌手分目录',
    builtin: true,
    formatId: 'lossless',
    lyricsTranslate: true,
    dirTemplate: 'music/{platform}/{author}',
  },
  {
    id: 'note-archive',
    name: '图文 / 笔记归档',
    description: '按平台与作者归档图集、小红书笔记正文与结构化元数据',
    builtin: true,
    metadata: true,
    dirTemplate: '{platform}/{author}',
  },
  {
    id: 'xhs-note-only',
    name: '小红书纯正文采集',
    description: '零图片/视频流量，只保存小红书 note.txt 与 metadata.json 供 Agent 读取',
    builtin: true,
    formatId: 'note',
    metadata: true,
    dirTemplate: '{platform}/{author}',
  },
]);

const BUILTIN_MAP = new Map<string, DownloadPreset>(BUILTIN_PRESETS.map((p) => [p.id, p]));

export const presetsPath = () =>
  process.env.VDL_PRESETS_FILE || join(process.env.LOCALAPPDATA || join(homedir(), '.local', 'share'), 'vdl', 'presets.json');

function validatePreset(raw: unknown): DownloadPreset {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new VdlError('bad_input', '预设必须是 JSON 对象');
  }
  const input = raw as Record<string, unknown>;
  const id = String(input.id || '').trim();
  if (!PRESET_ID_RE.test(id)) {
    throw new VdlError('bad_input', '预设 id 只能包含小写字母、数字、- 和 _，且长度 1–48');
  }
  const name = String(input.name || '').replace(/\s+/g, ' ').trim();
  if (!name || name.length > 60) {
    throw new VdlError('bad_input', '预设名称不能为空且不超过 60 字');
  }
  const description = input.description === undefined ? undefined
    : String(input.description || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  const formatId = input.formatId === undefined || input.formatId === '' ? undefined : String(input.formatId).trim();
  if (formatId && formatId.length > 64) {
    throw new VdlError('bad_input', '预设档位 id 过长');
  }
  const subOpts = normalizeSubtitleOptions(
    input.subLang,
    input.subLangs,
    input.subFormats,
  );
  const transcribeLang = transcribeLanguage(input.transcribeLang);
  const transcribe = input.transcribe === true || !!transcribeLang;
  const dirTemplate = input.dirTemplate !== undefined ? assertDirTemplate(input.dirTemplate) : undefined;
  const fileTemplate = input.fileTemplate !== undefined ? assertFileTemplate(input.fileTemplate) : undefined;

  const clean: DownloadPreset = { id, name, builtin: false };
  if (description) clean.description = description;
  if (formatId) clean.formatId = formatId;
  if (input.cover === true) clean.cover = true;
  if (wantsSubtitles({
    subs: input.subs === true,
    subLang: subOpts.subLang,
    subLangs: subOpts.subLangs,
    subFormats: transcribe ? undefined : subOpts.subFormats,
  }, formatId)) clean.subs = true;
  if (subOpts.subLang) clean.subLang = subOpts.subLang;
  if (subOpts.subLangs?.length) clean.subLangs = subOpts.subLangs;
  if (subOpts.subFormats?.length) clean.subFormats = subOpts.subFormats as SubtitleFormat[];
  if (input.chapters === true) clean.chapters = true;
  if (input.danmaku === true) clean.danmaku = true;
  if (input.lyricsOnly === true) clean.lyricsOnly = true;
  if (input.lyricsTranslate === true) clean.lyricsTranslate = true;
  if (input.metadata === true) clean.metadata = true;
  if (transcribe) clean.transcribe = true;
  if (transcribeLang) clean.transcribeLang = transcribeLang;
  if (dirTemplate) clean.dirTemplate = dirTemplate;
  if (fileTemplate) clean.fileTemplate = fileTemplate;
  return clean;
}

function loadCustomPresets(file = presetsPath()): DownloadPreset[] {
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.presets) ? parsed.presets : null);
    if (!list) throw new Error('invalid shape');
    return list.map((item: unknown) => validatePreset(item));
  } catch (err) {
    if (err instanceof VdlError) throw err;
    throw new VdlError('config_invalid', '自定义预设文件 presets.json 无法读取或格式损坏', '备份并修复 presets.json 后重试');
  }
}

export function listPresets(file = presetsPath()): DownloadPreset[] {
  const custom = loadCustomPresets(file);
  return [...BUILTIN_PRESETS.map((p) => ({ ...p })), ...custom];
}

export function getPreset(id: string, file = presetsPath()): DownloadPreset | null {
  const key = String(id || '').trim();
  if (!key) return null;
  const builtin = BUILTIN_MAP.get(key);
  if (builtin) return { ...builtin };
  return loadCustomPresets(file).find((p) => p.id === key) || null;
}

export function savePreset(raw: unknown, file = presetsPath()): DownloadPreset {
  const clean = validatePreset(raw);
  if (BUILTIN_MAP.has(clean.id)) {
    throw new VdlError('bad_input', `内置预设 ${clean.id} 不可覆盖，请使用新的自定义 id`);
  }
  const existing = loadCustomPresets(file).filter((p) => p.id !== clean.id);
  existing.push(clean);
  writeJsonAtomic(file, { schema: 1, presets: existing });
  return clean;
}

export function deletePreset(id: string, file = presetsPath()): boolean {
  const key = String(id || '').trim();
  if (BUILTIN_MAP.has(key)) {
    throw new VdlError('bad_input', `内置预设 ${key} 不可删除`);
  }
  const existing = loadCustomPresets(file);
  const next = existing.filter((p) => p.id !== key);
  if (next.length === existing.length) return false;
  writeJsonAtomic(file, { schema: 1, presets: next });
  return true;
}

/**
 * 合并预设、全局模板默认值与单次显式选项。
 *
 * 显式传入的字段永远优先于预设；未传的布尔/语言/模板字段回退预设，再回退 `config.json`。
 */
export function applyPresetOptions(
  reqFormat: string | null | undefined,
  opts: DownloadOptions = {},
  cfg?: Config,
  file = presetsPath(),
): { formatId: string | null; options: DownloadOptions; preset: DownloadPreset | null } {
  const presetId = typeof opts.preset === 'string' ? opts.preset.trim() : '';
  let preset: DownloadPreset | null = null;
  if (presetId) {
    preset = getPreset(presetId, file);
    if (!preset) {
      const names = listPresets(file).map((p) => p.id).join(', ');
      throw new VdlError('not_found', `未找到下载预设：${presetId}`, `可用预设：${names}`);
    }
  }
  const config = cfg ?? loadConfig();

  const explicitFormat = reqFormat && String(reqFormat).trim() ? String(reqFormat).trim() : null;
  const formatId = explicitFormat ?? preset?.formatId ?? null;

  const explicitSubLang = opts.subLang;
  const explicitSubLangs = opts.subLangs?.length ? opts.subLangs : undefined;
  const explicitSubFormats = opts.subFormats?.length ? opts.subFormats : undefined;

  const mergedSubLang = explicitSubLang ?? (!explicitSubLangs ? preset?.subLang : undefined);
  const mergedSubLangs = explicitSubLangs ?? (!explicitSubLang ? preset?.subLangs : undefined);
  const mergedSubFormats = explicitSubFormats ?? preset?.subFormats;

  const rawDirTemplate = opts.dirTemplate !== undefined
    ? opts.dirTemplate
    : (preset?.dirTemplate ?? config.dirTemplate ?? '');
  const rawFileTemplate = opts.fileTemplate !== undefined
    ? opts.fileTemplate
    : (preset?.fileTemplate ?? config.fileTemplate ?? '');

  const dirTemplate = assertDirTemplate(rawDirTemplate) || undefined;
  const fileTemplate = assertFileTemplate(rawFileTemplate) || undefined;

  const mergedTranscribeLang = transcribeLanguage(opts.transcribeLang)
    ?? (opts.transcribe !== false ? preset?.transcribeLang : undefined);
  const mergedTranscribe = opts.transcribe === true
    || (opts.transcribe === undefined && (preset?.transcribe === true || !!mergedTranscribeLang));

  const mergedSubs = wantsSubtitles({
    subs: opts.subs === true || (opts.subs === undefined && preset?.subs === true),
    subLang: mergedSubLang,
    subLangs: mergedSubLangs,
    subFormats: mergedTranscribe ? undefined : mergedSubFormats,
  }, formatId);

  const options: DownloadOptions = {
    ...opts,
    ...(preset ? { preset: preset.id } : {}),
    cover: opts.cover === true || (opts.cover === undefined && preset?.cover === true),
    subs: mergedSubs,
    ...(mergedSubLang ? { subLang: mergedSubLang } : {}),
    ...(mergedSubLangs?.length ? { subLangs: [...mergedSubLangs] } : {}),
    ...(mergedSubFormats?.length ? { subFormats: [...mergedSubFormats] } : {}),
    chapters: opts.chapters === true || (opts.chapters === undefined && preset?.chapters === true),
    danmaku: opts.danmaku === true || (opts.danmaku === undefined && preset?.danmaku === true),
    lyricsOnly: opts.lyricsOnly === true || (opts.lyricsOnly === undefined && preset?.lyricsOnly === true),
    lyricsTranslate: opts.lyricsTranslate === true || (opts.lyricsTranslate === undefined && preset?.lyricsTranslate === true),
    metadata: opts.metadata === true || (opts.metadata === undefined && preset?.metadata === true),
    ...(mergedTranscribe ? { transcribe: true } : { transcribe: false }),
    ...(mergedTranscribeLang ? { transcribeLang: mergedTranscribeLang } : { transcribeLang: undefined }),
    ...(dirTemplate ? { dirTemplate } : { dirTemplate: undefined }),
    ...(fileTemplate ? { fileTemplate } : { fileTemplate: undefined }),
  };

  return { formatId, options, preset };
}
