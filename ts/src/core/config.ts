import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { VdlError } from './errors';
import { checkDirTemplate, checkFileTemplate } from './naming';
import { writeJsonAtomic } from './storage';
import type { Config, TranscribeConfig } from './types';
export type { Config, TranscribeConfig } from './types';

export const configPath = () => join(process.env.LOCALAPPDATA || join(homedir(), '.local', 'share'), 'vdl', 'config.json');

function validateTranscribe(value: unknown, allowTranscribe: boolean): TranscribeConfig {
  if (!allowTranscribe) {
    throw new VdlError(
      'bad_input',
      '安全边界：外置转写命令仅允许在本机 config.json 中手动配置，不能通过 HTTP 接口修改',
      '请直接编辑用户目录下的 config.json（transcribe 字段）',
    );
  }
  const bad = () => {
    throw new VdlError('bad_input', '外置转写配置字段或取值无效', '检查 transcribe.enabled / command / args / extractAudio / language / timeoutSec');
  };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return bad();
  const raw = value as Record<string, unknown>;
  const clean: TranscribeConfig = {};
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') return bad();
    clean.enabled = raw.enabled;
  }
  if (raw.command !== undefined) {
    if (typeof raw.command !== 'string' || raw.command.length > 1024 || /[\0\r\n]/.test(raw.command)) return bad();
    const trimmed = raw.command.trim();
    if (trimmed) clean.command = trimmed;
  }
  if (raw.args !== undefined) {
    if (!Array.isArray(raw.args) || raw.args.length > 32) return bad();
    const cleanedArgs: string[] = [];
    for (const item of raw.args) {
      if (typeof item !== 'string' || item.length > 1024 || /[\0\r\n]/.test(item)) return bad();
      cleanedArgs.push(item);
    }
    clean.args = cleanedArgs;
  }
  if (raw.extractAudio !== undefined) {
    if (typeof raw.extractAudio !== 'boolean') return bad();
    clean.extractAudio = raw.extractAudio;
  }
  if (raw.language !== undefined) {
    if (typeof raw.language !== 'string') return bad();
    const lang = raw.language.trim();
    if (lang) {
      if (!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(lang)) return bad();
      clean.language = lang;
    }
  }
  if (raw.timeoutSec !== undefined) {
    if (!Number.isInteger(raw.timeoutSec) || (raw.timeoutSec as number) < 10 || (raw.timeoutSec as number) > 3600) return bad();
    clean.timeoutSec = raw.timeoutSec as number;
  }
  return clean;
}

/** API 和磁盘都做类型检查，防止假值、非法限速或未实现的并发悄悄生效。 */
function validate(value: unknown, allowTranscribe = false): Config {
  const bad = () => { throw new VdlError('bad_input', '设置字段或取值无效', '检查目录、主题、限速和通用组件开关；当前并发固定为 1'); };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return bad();
  const v = value as Config;
  if (v.outDir !== undefined && (typeof v.outDir !== 'string' || v.outDir.length > 4096 || v.outDir.includes('\0'))) return bad();
  if (v.theme !== undefined && v.theme !== 'light' && v.theme !== 'dark') return bad();
  if (v.limitRate !== undefined && (!Number.isSafeInteger(v.limitRate) || v.limitRate < 0)) return bad();
  if (v.allowGeneric !== undefined && typeof v.allowGeneric !== 'boolean') return bad();
  // 组件校验值：64 位十六进制；写坏还不如不记，宁可让 doctor 报「未校验」
  if (v.ytdlpSha256 !== undefined &&
      (typeof v.ytdlpSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(v.ytdlpSha256))) return bad();
  if (v.concurrency !== undefined && (!Number.isInteger(v.concurrency) || v.concurrency < 1 || v.concurrency > 4)) return bad();
  if (v.dirTemplate !== undefined && !checkDirTemplate(v.dirTemplate).ok) return bad();
  if (v.fileTemplate !== undefined && !checkFileTemplate(v.fileTemplate).ok) return bad();
  const clean: Config = {};
  for (const key of ['outDir', 'theme', 'limitRate', 'allowGeneric', 'ytdlpSha256'] as const) {
    if (v[key] !== undefined) (clean as any)[key] = v[key];
  }
  if (v.dirTemplate !== undefined) {
    const dirChecked = checkDirTemplate(v.dirTemplate);
    if (dirChecked.ok) clean.dirTemplate = dirChecked.template;
  }
  if (v.fileTemplate !== undefined) {
    const fileChecked = checkFileTemplate(v.fileTemplate);
    if (fileChecked.ok) clean.fileTemplate = fileChecked.template;
  }
  // 1–4 个 worker；具体取值由服务端 workerLimit() 再夹一次
  if (v.concurrency !== undefined) clean.concurrency = v.concurrency;
  if (v.transcribe !== undefined) clean.transcribe = validateTranscribe(v.transcribe, allowTranscribe);
  return clean;
}

export function loadConfig(file = configPath()): Config {
  if (!existsSync(file)) return {};
  try {
    return validate(JSON.parse(readFileSync(file, 'utf8')), true);
  } catch {
    throw new VdlError('config_invalid', '用户配置无法读取或内容无效', '备份并修复用户数据目录中的 config.json 后重试；不会覆盖原文件');
  }
}

export function saveConfig(
  patch: Config,
  file = configPath(),
  opts: { allowTranscribe?: boolean } = {},
): Config {
  const next = { ...loadConfig(file), ...validate(patch, opts.allowTranscribe === true) };
  writeJsonAtomic(file, next);
  return next;
}
