/** Skill 专用入口：只含 probe/get，不引 auth/playwright，保持单文件体积可控。 */
import { resolve } from 'node:path';
import { getDouyin, probeDouyin } from './engines/douyin';
import { getNetease, probeNetease } from './engines/netease';
import { getBilibiliApi, inspectBilibiliApi, probeBilibiliApi } from './engines/bilibili_api';
import { requireBili } from './core/bili_options';
import { recordArtifacts } from './core/archive';
import { fail, VdlError } from './core/errors';
import { GalleryImageError } from './core/gallery';
import { platformOf } from './core/platform';
import { imageIndices } from './core/shop_selection';
import type { ProbeResult } from './core/types';
import { cliOptions, downloadJson, positionalArgs } from './core/cli_download';

const argv = Bun.argv.slice(2);
const cmd = argv[0] || '';
const positional = positionalArgs(argv);
const flag = (name: string, def: string | null = null) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('-') ? argv[i + 1] : def;
};

/** Skill 有意只包含三个平台；新平台被识别不等于这个包已经支持。 */
function skillPlatform(url: string): 'douyin' | 'netease' | 'bilibili' {
  const platform = platformOf(url);
  if (!['douyin', 'netease', 'bilibili'].includes(platform)) {
    throw new VdlError('unsupported_url',
      '这个 Skill 只支持抖音 / B站 / 网易云，未内置 yt-dlp 兜底',
      '需要长尾站点请用桌面完整版（可选组件）');
  }
  return platform as 'douyin' | 'netease' | 'bilibili';
}

async function probe(url: string): Promise<ProbeResult> {
  const platform = skillPlatform(url);
  if (platform === 'douyin') return probeDouyin(url);
  if (platform === 'netease') return probeNetease(url);
  return probeBilibiliApi(url);
}

async function main() {
  const url = positional[0];
  if (!url || !['probe', 'get'].includes(cmd)) {
    console.error('用法: vdl probe|get <url> [--inspect-only] [--format id] [-o dir] [--images 1,3] [--cover] [--subs] [--sub-lang 语言码[,语言码]] [--sub-format srt,txt,json] [--chapters] [--danmaku] [--lyrics] [--lyrics-translate] [--force]');
    process.exit(2);
  }

  let format: string | null = null;
  let opts = cliOptions(argv);
  try {
    format = flag('--format');
    if (argv.includes('--images')) {
      const raw = flag('--images') || '';
      if (!/^\d+(,\d+)*$/.test(raw)) throw new VdlError('bad_input', '--images 需要逗号分隔的序号，例如 1,3');
      opts = { ...opts, imageIndices: imageIndices(raw.split(',').map(Number)) };
    }
    const inspect = argv.includes('--inspect-only');
    if (inspect || format === 'subtitle' || opts.subLang || opts.subLangs?.length || opts.subFormats?.length || opts.chapters) requireBili(url);
    if (inspect && cmd !== 'probe') throw new VdlError('bad_input', '--inspect-only 只用于 probe，单取字幕请用 get --format subtitle');
    if (cmd === 'probe') {
      const result = inspect ? await inspectBilibiliApi(url) : await probe(url);
      console.log(JSON.stringify(result, null, 2));
      process.exit(result.ok ? 0 : 1);
    }

    const platform = skillPlatform(url);
    if (opts.imageIndices && platform !== 'douyin') throw new VdlError('bad_input', '独立包选图只支持抖音图文');
    const outDir = resolve(flag('-o', '下载') || '下载');
    const out = platform === 'douyin'
      ? await getDouyin(url, format, outDir, opts)
      : platform === 'netease'
        ? await getNetease(url, format, outDir, {
          lyricsOnly: opts.lyricsOnly, translateLyrics: opts.lyricsTranslate, force: opts.force,
        })
        : await getBilibiliApi(url, format, outDir, opts);
    const payload = downloadJson(out, format, opts);
    recordArtifacts(payload.artifacts, outDir, {
      subtitles: (out as any).subtitles,
      chaptersEmbedded: (out as any).chapterStatus === 'embedded',
    });
    console.log(JSON.stringify(payload, null, 2));
    process.exit(0);
  } catch (err) {
    const body = fail(platformOf(url), 'ts-skill', err);
    if (err instanceof GalleryImageError) {
      const result = downloadJson(err.result, format, opts);
      Object.assign(body, result, { ok: false, platform: err.result.source.platform });
    }
    console.log(JSON.stringify(body, null, 2));
    process.exit(1);
  }
}

await main();
