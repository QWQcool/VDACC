/**
 * 纯 HTML 实体解码与可读文本提取工具（零 `node:fs` / `bun:sqlite` 依赖，供播客与公众号等共用）。
 */

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201c',
  rdquo: '\u201d',
  middot: '·',
  copy: '©',
  reg: '®',
  trade: '™',
};

/** 解码常见 HTML 命名实体、十进制/十六进制数字实体，以及微信脚本常见 `\x26amp;` / `\/` 转义。 */
export function decodeHtmlEntities(raw: string): string {
  if (!raw) return '';
  let text = String(raw)
    .replace(/\\x26/gi, '&')
    .replace(/\\x3c/gi, '<')
    .replace(/\\x3e/gi, '>')
    .replace(/\\x22/gi, '"')
    .replace(/\\x27/gi, "'")
    .replace(/\\\//g, '/');
  // 最多解两轮，兼容微信 `htmlDecode("...&amp;nbsp;...")` 等双重转义，避免无界循环
  for (let round = 0; round < 2; round++) {
    const next = text
      .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
        const cp = parseInt(hex, 16);
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _m;
      })
      .replace(/&#(\d+);/g, (_m, dec) => {
        const cp = parseInt(dec, 10);
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _m;
      })
      .replace(/&([a-zA-Z]+);/g, (m, name) => NAMED_ENTITIES[name.toLowerCase()] ?? m);
    if (next === text) break;
    text = next;
  }
  return text;
}

/** 将 HTML 片段转为结构干净的纯文本段落（去脚本/样式/标签，保留合理换行与列表符号）。 */
export function htmlToReadableText(html: string): string {
  if (!html) return '';
  let s = String(html)
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/(?:p|div|section|article|h[1-6]|li|blockquote|tr|figure|figcaption|pre|header|footer|ul|ol)>/gi, '\n')
    .replace(/<(?:p|div|section|h[1-6]|blockquote|figure|pre)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  s = decodeHtmlEntities(s).replace(/\r\n?/g, '\n');
  const lines = s.split('\n').map((line) => line.replace(/[\t\u00a0 ]+/g, ' ').trim());
  const out: string[] = [];
  let prevEmpty = true;
  for (const line of lines) {
    if (!line) {
      if (!prevEmpty) {
        out.push('');
        prevEmpty = true;
      }
      continue;
    }
    out.push(line);
    prevEmpty = false;
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  return out.join('\n');
}

/** 过滤非 HTTP(S) 地址，对 `http://` 优先生成 `https://` 候选并保持原顺序去重。 */
export function withHttpsFirst(urls: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (u: string) => {
    if (!u || seen.has(u)) return;
    seen.add(u);
    out.push(u);
  };
  for (const raw of urls) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const normalized = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
    if (!/^https?:\/\//i.test(normalized)) continue;
    if (normalized.startsWith('http://')) {
      push('https://' + normalized.slice('http://'.length));
      push(normalized);
    } else {
      push(normalized);
    }
  }
  return out;
}
