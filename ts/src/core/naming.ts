/**
 * 安全命名与目录/文件名模板（纯函数、无 Node 依赖，桌面与 Android 端共用）。
 *
 * 允许的占位符严格走白名单，防止任意路径穿越或 Windows 保留设备名导致写盘失败。
 */
const ILLEGAL = /[<>:"/\\|?*#\u0000-\u001f]/g;
const WIN_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

export const TEMPLATE_VARS = [
  'platform', 'author', 'title', 'id', 'date', 'year', 'month', 'album', 'format', 'part',
] as const;

export type TemplateVarName = typeof TEMPLATE_VARS[number];
const ALLOWED_VARS = new Set<string>(TEMPLATE_VARS);

export interface NamingVars {
  platform?: string;
  author?: string;
  title?: string;
  id?: string;
  date?: string;
  year?: string;
  month?: string;
  album?: string;
  format?: string;
  part?: string | number;
}

export function safeName(raw: string, limit = 55, fallback = 'media'): string {
  let s = (raw || '').replace(ILLEGAL, '_').replace(/\s+/g, ' ').trim();
  s = s.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
  if (!s) return fallback;
  if (WIN_RESERVED.test(s)) s = '_' + s;
  return s.slice(0, limit);
}

/** 校验并拆解目录模板中的占位符，失败返回可读错误消息（不直接抛 VdlError 以保持零依赖）。 */
export function checkDirTemplate(raw: unknown): { ok: true; template: string } | { ok: false; message: string } {
  if (raw === undefined || raw === null) return { ok: true, template: '' };
  if (typeof raw !== 'string') return { ok: false, message: '目录模板必须是字符串' };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, template: '' };
  if (trimmed.length > 200 || trimmed.includes('\0')) return { ok: false, message: '目录模板过长或包含非法字符' };
  if (/^[/\\]/.test(trimmed) || /^[A-Za-z]:/.test(trimmed)) {
    return { ok: false, message: '目录模板必须是相对路径，不能以根路径或盘符开头' };
  }
  const normalized = trimmed.replace(/\\/g, '/');
  const segments = normalized.split('/').filter((s) => s.length > 0);
  if (segments.length > 4) return { ok: false, message: '目录模板最多支持 4 层子目录' };
  for (const seg of segments) {
    if (seg === '.' || seg === '..') return { ok: false, message: '目录模板禁止包含 . 或 .. 路径段' };
    const ph = checkPlaceholders(seg);
    if (!ph.ok) return ph;
  }
  return { ok: true, template: segments.join('/') };
}

/** 校验文件名模板（禁止路径分隔符，仅允许白名单占位符）。 */
export function checkFileTemplate(raw: unknown): { ok: true; template: string } | { ok: false; message: string } {
  if (raw === undefined || raw === null) return { ok: true, template: '' };
  if (typeof raw !== 'string') return { ok: false, message: '文件名模板必须是字符串' };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, template: '' };
  if (trimmed.length > 160 || trimmed.includes('\0')) return { ok: false, message: '文件名模板过长或包含非法字符' };
  if (/[/\\]/.test(trimmed)) return { ok: false, message: '文件名模板不能包含路径分隔符（子目录请写在 dirTemplate）' };
  if (trimmed === '.' || trimmed === '..') return { ok: false, message: '文件名模板无效' };
  const ph = checkPlaceholders(trimmed);
  if (!ph.ok) return ph;
  return { ok: true, template: trimmed };
}

function checkPlaceholders(text: string): { ok: true } | { ok: false; message: string } {
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '}') return { ok: false, message: '模板中存在未匹配的 }' };
    if (ch === '{') {
      const close = text.indexOf('}', i + 1);
      if (close < 0) return { ok: false, message: '模板中存在未闭合的 {' };
      const name = text.slice(i + 1, close);
      if (!ALLOWED_VARS.has(name)) {
        return {
          ok: false,
          message: `不支持的模板变量 {${name}}（支持：${TEMPLATE_VARS.map((v) => `{${v}}`).join(' ')}）`,
        };
      }
      i = close + 1;
      continue;
    }
    i += 1;
  }
  return { ok: true };
}

function defaultDateParts(now = new Date()) {
  const y = String(now.getFullYear());
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return { year: y, month: `${y}-${m}`, date: `${y}-${m}-${d}` };
}

function lookupVar(name: TemplateVarName, vars: NamingVars, now: Date): string {
  const dates = defaultDateParts(now);
  const dateMatch = typeof vars.date === 'string' ? /^(\d{4})-(\d{2})-\d{2}$/.exec(vars.date.trim()) : null;
  const fallbackYear = dateMatch ? dateMatch[1] : dates.year;
  const fallbackMonth = dateMatch ? `${dateMatch[1]}-${dateMatch[2]}` : dates.month;
  switch (name) {
    case 'platform': return safeName(vars.platform || '', 24, 'unknown');
    case 'author': return safeName(vars.author || '', 40, 'unknown');
    case 'title': return safeName(vars.title || '', 55, 'media');
    case 'id': return safeName(vars.id || '', 40, 'item');
    case 'album': return safeName(vars.album || '', 40, 'album');
    case 'format': return safeName(vars.format || '', 20, 'default');
    case 'part': {
      if (vars.part === undefined || vars.part === null || vars.part === '') return 'P01';
      const num = Number(vars.part);
      return Number.isFinite(num) && num > 0 ? `P${String(Math.trunc(num)).padStart(2, '0')}` : safeName(String(vars.part), 16, 'P01');
    }
    case 'date': return safeName(vars.date || dates.date, 16, dates.date);
    case 'year': return safeName(vars.year || fallbackYear, 8, fallbackYear);
    case 'month': return safeName(vars.month || fallbackMonth, 10, fallbackMonth);
  }
}

function renderChunk(chunk: string, vars: NamingVars, now: Date): string {
  return chunk.replace(/\{([a-z]+)\}/g, (_, key: string) =>
    ALLOWED_VARS.has(key) ? lookupVar(key as TemplateVarName, vars, now) : '');
}

/** 渲染目录模板为经过安全净化的相对路径段数组；空模板返回空数组。 */
export function renderDirSegments(template: string | undefined, vars: NamingVars, now = new Date()): string[] {
  const checked = checkDirTemplate(template);
  if (!checked.ok || !checked.template) return [];
  const rawSegments = checked.template.split('/');
  const out: string[] = [];
  for (const seg of rawSegments) {
    const rendered = safeName(renderChunk(seg, vars, now), 55, 'unknown');
    if (rendered === '.' || rendered === '..') continue;
    out.push(rendered);
  }
  return out;
}

/** 渲染文件名模板（不含扩展名）；模板为空时退回默认文件名。 */
export function renderFileStem(
  template: string | undefined,
  vars: NamingVars,
  fallbackStem: string,
  limit = 90,
  now = new Date(),
): string {
  const checked = checkFileTemplate(template);
  if (!checked.ok || !checked.template) return fallbackStem;
  const rendered = safeName(renderChunk(checked.template, vars, now), limit, '');
  return rendered || fallbackStem;
}
