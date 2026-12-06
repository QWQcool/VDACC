/**
 * 桌面端模板目录与文件名解析：结合 `naming.ts` 渲染结果与路径越界兜底校验。
 *
 * 为什么单独从 `naming.ts` 拆出来：Android 端 bundle 会直接引用 `naming.ts`，
 * 不能让它间接拉入桌面路径解析或报错模块。
 */
import { mkdirSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

import { VdlError } from './errors';
import {
  checkDirTemplate, checkFileTemplate, renderDirSegments, renderFileStem, type NamingVars,
} from './naming';

/** 校验目录模板，不合法时抛统一 `bad_input` 错误。 */
export function assertDirTemplate(raw: unknown): string {
  const res = checkDirTemplate(raw);
  if (!res.ok) throw new VdlError('bad_input', res.message, '目录模板示例：{platform}/{author} 或 {date}/{platform}');
  return res.template;
}

/** 校验文件名模板，不合法时抛统一 `bad_input` 错误。 */
export function assertFileTemplate(raw: unknown): string {
  const res = checkFileTemplate(raw);
  if (!res.ok) throw new VdlError('bad_input', res.message, '文件名模板示例：{id}_{title}_{format} 或 {author} - {title}');
  return res.template;
}

/**
 * 将 `dirTemplate` 安全解析为 `rootOutDir` 之内的实际写入目录并确保目录存在。
 *
 * 注意：引擎查询和写入 `ts-archive.sqlite` 时仍必须传**根目录 `rootOutDir`**，
 * 这样即便用户之后更改了 `dirTemplate`，历史档案按资源键依然能精准命中并复用旧目录中的完好文件。
 */
export function resolveTemplateDir(
  rootOutDir: string,
  dirTemplate: string | undefined,
  vars: NamingVars,
  create = true,
): string {
  const base = resolve(rootOutDir);
  const template = assertDirTemplate(dirTemplate);
  if (!template) {
    if (create) mkdirSync(base, { recursive: true });
    return base;
  }
  const segments = renderDirSegments(template, vars);
  const target = segments.length ? resolve(join(base, ...segments)) : base;
  const rel = relative(base, target);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new VdlError('forbidden', '模板解析出的目标目录越出了输出目录边界');
  }
  if (create) mkdirSync(target, { recursive: true });
  return target;
}

/** 使用 `fileTemplate` 渲染文件名主干；未设置模板时原样返回 `defaultStem`。 */
export function resolveTemplateStem(
  fileTemplate: string | undefined,
  vars: NamingVars,
  defaultStem: string,
  limit = 90,
): string {
  const template = assertFileTemplate(fileTemplate);
  if (!template) return defaultStem;
  return renderFileStem(template, vars, defaultStem, limit);
}
