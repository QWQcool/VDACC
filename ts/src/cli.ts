import { resolve } from 'node:path';
import { getDouyin, probeDouyin } from './engines/douyin';
import { getShop, probeShop } from './engines/douyin_shop';
import { getXiaohongshu, probeXiaohongshu } from './engines/xiaohongshu';
import { getPodcast, probePodcast } from './engines/podcast';
import { getWechat, probeWechat } from './engines/wechat';
import { GalleryImageError } from './core/gallery';
import { imageIndices } from './core/shop_selection';
import { resolveTarget } from './core/dispatch';
import { MAX_ALBUM_TRACKS, planAlbum } from './core/album';
import {
  albumTracks as neteaseAlbum, playlistTracks as neteasePlaylist,
  expandShortLink, getNetease, probeNetease,
} from './engines/netease';
import { getBilibiliApi, inspectBilibiliApi, probeBilibiliApi } from './engines/bilibili_api';
import { requireBili, requiresBiliOptions, wantsSubtitles } from './core/bili_options';
import { albumTracks as qqAlbum, playlistTracks as qqPlaylist, getQQ, probeQQ } from './engines/qq';
import { getKuwo, probeKuwo } from './engines/kuwo';
import { searchMusic } from './engines/music_search';
import { albumTracks as kugouAlbum, playlistTracks as kugouPlaylist, getKugou, probeKugou } from './engines/kugou';
import { downloaderFor, musicDownloadPlatforms } from './engines/downloaders';
import { canHandle as canSniff, getSniff, probeSniff } from './engines/sniff';
import { loadConfig } from './core/config';
import { applyPresetOptions, deletePreset, getPreset, listPresets, savePreset } from './core/presets';
import { createMediaClip } from './core/clip';
import { mergeRegisteredBilingualSubtitles } from './core/bilingual_subtitles';
import { exportMarkdownBundle } from './core/markdown_export';
import { addWatchItem, listWatchlist, removeWatchItem, syncWatchlist, updateWatchItem } from './core/watchlist';
import { getArchivedAssetMeta, listArchivedArtifacts, recordArtifacts } from './core/archive';
import { buildArtifacts } from './core/artifacts';
import { applyTranscribeHook } from './core/transcribe';
import { searchLibrary } from './core/library';
import { exitCodeFor, runDoctor } from './core/doctor';
import { VdlError, fail } from './core/errors';
import { platformOf } from './core/platform';
import { parseLimit, setLimitBytesPerSec } from './core/rate';
import { genericInstalled, getGeneric, probeGeneric } from './engines/generic';
import type { DownloadOptions, ProbeResult } from './core/types';
import { cliOptions, downloadJson, positionalArgs } from './core/cli_download';
import { normalizeBatchOptions, resolveBatchSource } from './core/batch_plan';
import { computeBatchCounts } from './core/batches';

const argv = Bun.argv.slice(2);
const cmd = argv[0] || '';
const positional = positionalArgs(argv);
const flag = (name: string, def: string | null = null) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('-') ? argv[i + 1] : def;
};
const has = (name: string) => argv.includes(name);
const outDir = resolve(flag('-o', '下载') || '下载');
const formatId = flag('--format');

/** 参数拼错时给出提示，避免把下载文件写到用户没预期的默认目录。 */
const KNOWN_FLAGS = new Set([
  '--inspect-only', '--sub-lang', '--sub-format', '--chapters', '--force', '--metadata',
  '--transcribe', '--transcribe-lang',
  '--parts', '--preview', '--max', '--only-new',
  '--images', '--detail-images',
  '--preset', '--dir-template', '--file-template', '--name', '--desc',
  '--author', '--kind', '--since', '--until', '--reindex',
  '--mode', '--start', '--end', '--from-ms', '--to-ms', '--pad-ms', '--chapter',
  '--count', '--cols', '--width', '--reencode', '--cid', '--image-format',
  '--id', '--interval', '--enabled', '--disabled', '--due',
  '--primary-lang', '--secondary-lang', '--formats', '--tolerance-ms',
  '--style', '--no-timestamps', '--no-assets', '--no-media', '--include-main-media', '--export-dir',
  '--json', '--limit', '--album', '--playlist', '--offset', '--dry-run', '--format', '--cover',
  '--subs', '--danmaku', '--lyrics', '--lyrics-translate',
  '--status', '--offline', '--clear', '--renew', '--qr', '--timeout',
  '--help', '-h', '-o', '--platform', '--page', '--page-size',
]);
/** 常见手误 → 正确写法。只放**确定**的映射，不猜。 */
const FLAG_TYPOS: Record<string, string> = {
  '--out': '-o', '--output': '-o', '--dir': '-o',
  '--subtitle': '--subs',
  '--sub-langs': '--sub-lang', '--sub-formats': '--sub-format',
  '--lyric': '--lyrics', '--lyrics-trans': '--lyrics-translate',
};

for (const arg of argv) {
  if (!arg.startsWith('-') || arg === '-' || KNOWN_FLAGS.has(arg)) continue;
  const fix = FLAG_TYPOS[arg];
  console.error(`警告：未识别的参数 ${arg}${fix ? `（是不是 ${fix}？）` : ''}——它不会生效`);
}

async function probe(url: string): Promise<ProbeResult> {
  // 短链可能是视频也可能是商城：先解析归属（见 core/dispatch.ts）
  const { platform, target } = await resolveTarget(url);
  url = target;
  switch (platform) {
    case 'douyin': return probeDouyin(url);
    case 'douyin-shop': return probeShop(url);
    case 'xiaohongshu': return probeXiaohongshu(url);
    case 'podcast': return probePodcast(url);
    case 'wechat': return probeWechat(url);
    case 'netease': return probeNetease(url);
    case 'qq': return probeQQ(url);
    case 'kuwo': return probeKuwo(url);
    case 'kugou': return probeKugou(url);
    // 只有一条 B站 路径：原生 API。旧的 `VDL_BILI_ENGINE=ytdlp` 备选已删——
    // 它找的是 %TEMP%\vdacc-ts\yt-dlp.exe（与组件目录不是同一个），没有用例也没有文档，
    // 实际一跑就是「找不到 yt-dlp」，属于假兜底。
    case 'bilibili': return probeBilibiliApi(url);
    default: {
      // L2：直链 / m3u8 自己吃，不依赖 yt-dlp 组件
      if (canSniff(url)) return probeSniff(url);
      if (loadConfig().allowGeneric && genericInstalled()) return probeGeneric(url);
      throw new VdlError('engine_unavailable', `不支持的站点: ${url}`,
        genericInstalled() ? '启用通用解析后重试：bun ts/src/cli.ts config? 或设置 allowGeneric'
          : '下载通用组件：bun ts/src/server.ts 然后在设置里安装');
    }
  }
}

function human(res: ProbeResult) {
  if (!res.ok || !res.media) {
    console.error(`失败 [${res.error?.code}] ${res.error?.message}`);
    if (res.error?.next_action) console.error(`下一步: ${res.error.next_action}`);
    return;
  }
  const m = res.media;
  // 平台名给人看时用中文；引擎名保持原样（排查时要能和代码对上）
  const PLATFORM_LABEL: Record<string, string> = {
    'douyin-shop': '抖音商城', douyin: '抖音', xiaohongshu: '小红书', bilibili: 'B站',
    netease: '网易云', qq: 'QQ音乐', kuwo: '酷我', kugou: '酷狗', podcast: '播客', wechat: '公众号', sniff: '直链',
  };
  console.log(m.title);
  if (m.cid) console.log(`  CID ${m.cid}`);
  for (const track of m.subtitleTracks || []) console.log(`  字幕 ${track.lang}  ${track.label}`);
  if (m.subtitleReason) console.log(`  字幕 ${m.subtitleReason}`);
  if (m.chapters?.length) console.log(`  可封装章节 ${m.chapters.length} 段`);
  console.log(`  ${m.author || '未知作者'} · ${PLATFORM_LABEL[m.platform] || m.platform} / ${res.engine}`);
  for (const f of res.formats) {
    const size = f.bytes ? `${(f.bytes / 1048576).toFixed(2)} MB` : '未知';
    // 不可用档位也要打印：只说「没有这一档」用户不知道是被拒、没返回还是没地址
    const tag = f.recommended ? '  推荐' : '';
    const off = f.available ? '' : `  不可用：${f.reason || '未说明'}`;
    console.log(`  ${f.id.padEnd(14)} ${f.label.padEnd(8)} ${size}${tag}${off}`);
  }
  // warnings 是「不假装支持」的落点（未登录、试听片段、会员档被拒），人读输出也必须看到
  for (const w of res.warnings || []) console.log(`  注意：${w}`);
}

async function downloadSingleTarget(
  targetUrl: string,
  reqFormat: string | null,
  dlOpts: DownloadOptions,
  selection: { imageIndices?: number[]; detailIndices?: number[] } = {},
  warnSidecarScope = true,
) {
  const resolvedPreset = applyPresetOptions(reqFormat, dlOpts);
  const activeFormat = resolvedPreset.formatId;
  const activeOpts = resolvedPreset.options;
  if (requiresBiliOptions(activeOpts, activeFormat)) {
    requireBili(targetUrl);
  }
  const resolvedTarget = await resolveTarget(targetUrl);
  const platform = resolvedTarget.platform;
  const target = resolvedTarget.target;
  const selecting = !!(selection.imageIndices || selection.detailIndices);
  if (selecting && !['douyin-shop', 'douyin', 'xiaohongshu', 'wechat'].includes(platform)) throw new VdlError('bad_input', '选图只支持图集或商城商品');
  const dlLyrics = {
    lyricsOnly: activeOpts.lyricsOnly, translateLyrics: activeOpts.lyricsTranslate, force: activeOpts.force,
    dirTemplate: activeOpts.dirTemplate, fileTemplate: activeOpts.fileTemplate, metadata: activeOpts.metadata,
  };
  const tplOpts = {
    dirTemplate: activeOpts.dirTemplate, fileTemplate: activeOpts.fileTemplate,
    metadata: activeOpts.metadata, force: activeOpts.force,
  };
  if (['douyin', 'douyin-shop', 'xiaohongshu', 'podcast', 'wechat', 'bilibili', 'netease', 'qq', 'kuwo', 'kugou'].includes(platform)) {
    if (warnSidecarScope && (activeOpts.subs || activeOpts.danmaku) && platform !== 'bilibili') {
      console.error(`--subs / --danmaku 目前只支持 B站，${platform} 会忽略这些参数`);
    }
    if (warnSidecarScope && (activeOpts.lyricsOnly || activeOpts.lyricsTranslate) && platform !== 'netease') {
      console.error(`--lyrics / --lyrics-translate 目前只支持网易云，${platform} 会忽略`);
    }
    const rawOut = platform === 'douyin'
      ? await getDouyin(target, activeFormat, outDir, { ...activeOpts, ...selection })
      : platform === 'douyin-shop'
        ? await getShop(target, activeFormat, outDir, { ...selection, dirTemplate: activeOpts.dirTemplate, metadata: activeOpts.metadata, force: activeOpts.force })
        : platform === 'xiaohongshu'
          ? await getXiaohongshu(target, activeFormat, outDir, { ...activeOpts, ...selection })
          : platform === 'podcast'
            ? await getPodcast(target, activeFormat, outDir, activeOpts)
            : platform === 'wechat'
              ? await getWechat(target, activeFormat, outDir, { ...activeOpts, ...selection })
              : platform === 'netease'
          ? await getNetease(targetUrl, activeFormat, outDir, dlLyrics)
          : platform === 'qq'
            ? await getQQ(targetUrl, activeFormat, outDir, tplOpts)
            : platform === 'kuwo'
              ? await getKuwo(targetUrl, activeFormat, outDir, tplOpts)
              : platform === 'kugou'
                ? await getKugou(targetUrl, activeFormat, outDir, tplOpts)
                : await getBilibiliApi(targetUrl, activeFormat, outDir, activeOpts);
    const out = await applyTranscribeHook(rawOut, outDir, activeOpts);
    const payload = downloadJson(out, activeFormat, activeOpts);
    recordArtifacts(payload.artifacts, outDir, {
      subtitles: (out as any).subtitles,
      chaptersEmbedded: (out as any).chapterStatus === 'embedded',
      item: (out as any).itemMeta,
    });
    return { platform, out, payload, activeFormat, activeOpts };
  }
  if (platform === 'unsupported' && canSniff(targetUrl)) {
    if (warnSidecarScope && (activeOpts.subs || activeOpts.danmaku)) {
      console.error('--subs / --danmaku 只支持 B站，嗅探会忽略这些参数');
    }
    const out = await applyTranscribeHook(await getSniff(targetUrl, activeFormat, outDir, tplOpts), outDir, activeOpts);
    const payload = downloadJson(out, activeFormat, activeOpts);
    recordArtifacts(payload.artifacts, outDir, {
      subtitles: (out as any).subtitles,
      item: (out as any).itemMeta,
    });
    return { platform, out, payload, activeFormat, activeOpts };
  }
  if (platform === 'unsupported' && loadConfig().allowGeneric && genericInstalled()) {
    const out = await applyTranscribeHook(await getGeneric(targetUrl, activeFormat, outDir, tplOpts), outDir, activeOpts);
    const payload = downloadJson(out, activeFormat, activeOpts);
    recordArtifacts(payload.artifacts, outDir, {
      subtitles: (out as any).subtitles,
      item: (out as any).itemMeta,
    });
    return { platform, out, payload, activeFormat, activeOpts };
  }
  throw new VdlError('engine_unavailable', `不支持的站点：${targetUrl}（可在设置里启用通用解析）`);
}

async function main() {
  if (cmd === 'search') {
    try {
      const result = await searchMusic({
        query: positional.join(' '),
        platform: has('--platform') ? flag('--platform') : undefined,
        page: has('--page') ? Number(flag('--page')) : undefined,
        pageSize: has('--page-size') ? Number(flag('--page-size')) : undefined,
      });
      if (has('--json')) console.log(JSON.stringify(result, null, 2));
      else {
        const rights = { subscription: '会员标记', paid: '付费标记', paid_download: '付费下载标记' };
        for (const group of result.groups) {
          const next = group.nextPage ? ` · 下一页 --page ${group.nextPage}` : '';
          console.log(`${group.platform} · 第 ${result.page} 页 · 本页 ${group.tracks.length} 首${next}`);
          if (group.error) console.error(`  [${group.error.code}] ${group.error.message}`);
          for (const track of group.tracks) {
            const seconds = track.duration_ms ? Math.round(track.duration_ms / 1000) + ' 秒' : '';
            console.log('  ' + [track.title, track.artist, track.album, seconds,
              track.previewHint && '目录列有试听片段', track.rightsHint && rights[track.rightsHint]].filter(Boolean).join(' · '));
            console.log('  ' + track.url);
          }
        }
      }
      process.exit(result.ok ? 0 : 1);
    } catch (err) {
      const { error } = fail('music', 'search', err);
      if (has('--json')) console.log(JSON.stringify({ schema: 2, ok: false, groups: [], error }));
      else console.error(error.message);
      process.exit(error.code === 'bad_input' ? 2 : 1);
    }
  }
  if (cmd === 'presets') {
    const action = positional[0] || 'list';
    try {
      if (action === 'list') {
        const presets = listPresets();
        if (has('--json')) console.log(JSON.stringify({ ok: true, presets }, null, 2));
        else {
          for (const p of presets) {
            const tag = p.builtin ? '[内置]' : '[自定义]';
            console.log(`${p.id}\t${tag} ${p.name}${p.dirTemplate ? `\t目录:${p.dirTemplate}` : ''}${p.formatId ? `\t档位:${p.formatId}` : ''}`);
          }
        }
        process.exit(0);
      }
      if (action === 'show' || action === 'get') {
        const id = positional[1] || '';
        const preset = getPreset(id);
        if (!preset) throw new VdlError('not_found', `未找到预设：${id}`);
        if (has('--json')) console.log(JSON.stringify({ ok: true, preset }, null, 2));
        else console.log(JSON.stringify(preset, null, 2));
        process.exit(0);
      }
      if (action === 'save') {
        const id = positional[1] || '';
        const base = cliOptions(argv);
        const saved = savePreset({
          id,
          name: flag('--name') || id,
          description: flag('--desc') || undefined,
          formatId: formatId || undefined,
          cover: base.cover,
          subs: base.subs,
          subLang: base.subLang,
          subLangs: base.subLangs,
          subFormats: base.subFormats,
          chapters: base.chapters,
          danmaku: base.danmaku,
          lyricsOnly: base.lyricsOnly,
          lyricsTranslate: base.lyricsTranslate,
          metadata: base.metadata,
          transcribe: base.transcribe,
          transcribeLang: base.transcribeLang,
          dirTemplate: base.dirTemplate,
          fileTemplate: base.fileTemplate,
        });
        if (has('--json')) console.log(JSON.stringify({ ok: true, preset: saved }, null, 2));
        else console.log(`已保存预设 ${saved.id}（${saved.name}）`);
        process.exit(0);
      }
      if (action === 'delete') {
        const id = positional[1] || '';
        const removed = deletePreset(id);
        if (has('--json')) console.log(JSON.stringify({ ok: true, id, removed }, null, 2));
        else console.log(removed ? `已删除预设 ${id}` : `未找到自定义预设 ${id}`);
        process.exit(removed ? 0 : 1);
      }
      throw new VdlError('bad_input', 'presets 子命令支持 list / show <id> / save <id> / delete <id>');
    } catch (err) {
      const body = fail('cli', 'ts', err);
      if (has('--json')) console.log(JSON.stringify(body, null, 2));
      else console.error(body.error?.message || String(err));
      process.exit(1);
    }
  }
  if (cmd === 'library') {
    try {
      const res = searchLibrary({
        q: positional.join(' ') || undefined,
        platform: has('--platform') ? flag('--platform') || undefined : undefined,
        author: has('--author') ? flag('--author') || undefined : undefined,
        kind: has('--kind') ? flag('--kind') || undefined : undefined,
        since: has('--since') ? flag('--since') || undefined : undefined,
        until: has('--until') ? flag('--until') || undefined : undefined,
        limit: has('--limit') ? Number(flag('--limit')) : undefined,
        offset: has('--offset') ? Number(flag('--offset')) : undefined,
        outDir: has('-o') ? outDir : undefined,
        reindex: has('--reindex'),
      });
      if (has('--json')) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        if (res.reindexed) {
          console.log(`已重建本地索引：${res.reindexed.indexedAssets} 条素材 / ${res.reindexed.indexedDocs} 篇文档`);
        }
        console.log(`共命中 ${res.total} 条（本页 ${res.items.length} 条${res.hasMore ? `，下一页 --offset ${res.nextOffset}` : ''}）`);
        for (const item of res.items) {
          const head = [
            `[${item.platform}]`,
            item.title || item.sourceId,
            item.author ? `by ${item.author}` : '',
            `id=${item.sourceId}${item.cid ? `#${item.cid}` : ''}`,
          ].filter(Boolean).join(' ');
          console.log(head);
          if (item.snippet) console.log(`  摘要：${item.snippet}`);
          const kinds = item.artifacts.map((a) => `${a.kind}${a.language ? `(${a.language})` : ''}${a.ext ? `.${a.ext}` : ''}`).join(', ');
          console.log(`  产物：${kinds}`);
        }
      }
      process.exit(0);
    } catch (err) {
      const body = fail('cli', 'ts', err);
      if (has('--json')) console.log(JSON.stringify(body, null, 2));
      else console.error(body.error?.message || String(err));
      process.exit(1);
    }
  }
  if (cmd === 'clip') {
    const sourceId = (positional[0] || '').trim();
    if (!sourceId) {
      console.error('用法: bun src/cli.ts clip <source_id> [--platform p] [--cid N] [--mode clip|frames|contact_sheet] [--start t --end t | --from-ms N --to-ms N | --chapter N] [--pad-ms N] [--count N] [--cols N] [--width N] [--reencode] [--image-format jpg|png] [-o dir] [--json]');
      process.exit(2);
    }
    try {
      const cid = has('--cid') ? Number(flag('--cid')) : undefined;
      if (cid !== undefined && (!Number.isSafeInteger(cid) || cid < 1)) {
        throw new VdlError('bad_input', 'cid 必须是正整数');
      }
      const rows = listArchivedArtifacts({
        platform: has('--platform') ? flag('--platform') || undefined : undefined,
        sourceId,
        cid,
        outDir,
        limit: 200,
      });
      const candidates = rows.map((rec) => ({
        kind: rec.kind as any,
        platform: rec.platform,
        sourceId: rec.sourceId,
        actualFormat: rec.actualFormat || null,
        requestedFormat: null,
        status: 'saved' as const,
        path: rec.path,
        bytes: rec.bytes,
        ext: rec.ext || null,
        reason: null,
        ...(rec.platform === 'bilibili' ? { cid: rec.cid } : {}),
      }));
      const res = await createMediaClip({
        outDir,
        candidates,
        mode: has('--mode') ? flag('--mode') || undefined : undefined,
        from_ms: has('--from-ms') ? Number(flag('--from-ms')) : undefined,
        to_ms: has('--to-ms') ? Number(flag('--to-ms')) : undefined,
        start: has('--start') ? flag('--start') || undefined : undefined,
        end: has('--end') ? flag('--end') || undefined : undefined,
        pad_ms: has('--pad-ms') ? Number(flag('--pad-ms')) : undefined,
        chapter_index: has('--chapter') ? Number(flag('--chapter')) : undefined,
        count: has('--count') ? Number(flag('--count')) : undefined,
        cols: has('--cols') ? Number(flag('--cols')) : undefined,
        width: has('--width') ? Number(flag('--width')) : undefined,
        reencode: has('--reencode'),
        format: has('--image-format') ? flag('--image-format') || undefined : undefined,
      });
      if (has('--json')) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        const rangeLabel = `${(res.range.from_ms / 1000).toFixed(2)}s-${(res.range.to_ms / 1000).toFixed(2)}s`;
        console.log(`完成 [${res.mode}] ${rangeLabel}${res.range.chapterTitle ? `（${res.range.chapterTitle}）` : ''}，产出 ${res.artifacts.length} 项：`);
        for (const art of res.artifacts) {
          console.log(`  ${art.kind}  ${art.path} (${Math.max(1, Math.round((art.bytes || 0) / 1024))} KB)`);
        }
      }
      process.exit(0);
    } catch (err) {
      const body = fail('cli', 'ts', err);
      if (has('--json')) console.log(JSON.stringify(body, null, 2));
      else {
        console.error(body.error?.message || String(err));
        if (body.error?.next_action) console.error(`下一步: ${body.error.next_action}`);
      }
      process.exit(body.error?.code === 'bad_input' ? 2 : 1);
    }
  }
  if (cmd === 'watch') {
    const action = positional[0] || 'list';
    try {
      if (action === 'list') {
        const items = listWatchlist();
        if (has('--json')) console.log(JSON.stringify({ ok: true, items }, null, 2));
        else if (!items.length) console.log('关注清单为空');
        else {
          for (const item of items) {
            const flagState = item.enabled ? '启用' : '暂停';
            const iv = item.intervalMin ? `${item.intervalMin}m` : '手动';
            console.log(`${item.id}\t[${flagState}/${iv}]\t${item.name}\t${item.url}${item.preset ? `\t预设:${item.preset}` : ''}${item.lastStatus ? `\t状态:${item.lastStatus}` : ''}`);
          }
        }
        process.exit(0);
      }
      if (action === 'add') {
        const rawUrl = positional[1] || '';
        const item = addWatchItem({
          id: has('--id') ? flag('--id') : undefined,
          url: rawUrl,
          name: has('--name') ? flag('--name') : undefined,
          kind: has('--kind') ? flag('--kind') : undefined,
          preset: has('--preset') ? flag('--preset') : undefined,
          formatId: formatId || undefined,
          limit: has('--max') ? Number(flag('--max')) : undefined,
          intervalMin: has('--interval') ? Number(flag('--interval')) : undefined,
          enabled: has('--disabled') ? false : true,
        });
        if (has('--json')) console.log(JSON.stringify({ ok: true, item, items: listWatchlist() }, null, 2));
        else console.log(`已加入关注：${item.id}  ${item.name} (${item.kind})`);
        process.exit(0);
      }
      if (action === 'update') {
        const id = positional[1] || '';
        if (!id) throw new VdlError('bad_input', '用法: watch update <id> [--name ...] [--preset ...] [--format ...] [--max N] [--interval N] [--enabled|--disabled]');
        const patch: Record<string, unknown> = {};
        if (has('--name')) patch.name = flag('--name');
        if (has('--kind')) patch.kind = flag('--kind');
        if (has('--preset')) patch.preset = flag('--preset') || '';
        if (has('--format')) patch.formatId = flag('--format') || '';
        if (has('--max')) patch.limit = Number(flag('--max'));
        if (has('--interval')) patch.intervalMin = Number(flag('--interval'));
        if (has('--enabled')) patch.enabled = true;
        else if (has('--disabled')) patch.enabled = false;
        const item = updateWatchItem(id, patch);
        if (has('--json')) console.log(JSON.stringify({ ok: true, item, items: listWatchlist() }, null, 2));
        else console.log(`已更新关注：${item.id}  ${item.name}`);
        process.exit(0);
      }
      if (action === 'remove' || action === 'delete' || action === 'rm') {
        const id = positional[1] || '';
        if (!id) throw new VdlError('bad_input', '用法: watch remove <id>');
        const removed = removeWatchItem(id);
        if (!removed) throw new VdlError('not_found', `未找到关注项：${id}`);
        if (has('--json')) console.log(JSON.stringify({ ok: true, id, removed: true, items: listWatchlist() }, null, 2));
        else console.log(`已移除关注：${id}`);
        process.exit(0);
      }
      throw new VdlError('bad_input', '用法: watch <list|add <url>|update <id>|remove <id>> [--json]');
    } catch (err) {
      const body = fail('cli', 'ts', err);
      if (has('--json')) console.log(JSON.stringify(body, null, 2));
      else console.error(body.error?.message || String(err));
      process.exit(body.error?.code === 'bad_input' ? 2 : 1);
    }
  }
  if (cmd === 'sync') {
    const preview = has('--preview');
    if (!preview) setLimitBytesPerSec(loadConfig().limitRate || 0);
    const jsonMode = has('--json');
    try {
      const id = positional[0] || undefined;
      const summary = await syncWatchlist({
        outDir,
        id,
        preview,
        dueOnly: has('--due'),
        limit: has('--max') ? Number(flag('--max')) : undefined,
      }, {
        submitBatch: async (watchItem, batchPreview, options) => {
          const results: any[] = [];
          for (let i = 0; i < batchPreview.items.length; i += 1) {
            const entry = batchPreview.items[i];
            if (!jsonMode) console.log(`[${watchItem.name} ${i + 1}/${batchPreview.items.length}] ${entry.name}`);
            try {
              const { out, payload } = await downloadSingleTarget(entry.url, options.formatId || null, options, {}, false);
              results.push({
                index: entry.index, name: entry.name, url: entry.url, status: 'done',
                ok: true, skipped: payload.skipped, path: out.path, bytes: out.bytes,
                artifacts: payload.artifacts, warnings: payload.warnings,
              });
              if (!jsonMode) console.log(`  ${out.skipped ? '已存在' : '完成'} ${out.path} (${out.bytes} 字节)`);
            } catch (err) {
              const error = fail(entry.platform || platformOf(entry.url), 'ts', err).error;
              results.push({ index: entry.index, name: entry.name, url: entry.url, status: 'failed', ok: false, artifacts: [], error });
              if (!jsonMode) console.error(`  失败：${error.message}`);
            }
          }
          const counts = computeBatchCounts(results);
          return { batchId: null, counts, items: results, failed: counts.failed };
        },
      });
      if (jsonMode) {
        console.log(JSON.stringify(summary, null, 2));
      } else if (summary.checked === 0) {
        console.log('没有需要检查的关注项（全部最新或已暂停）');
      } else if (summary.upToDate) {
        console.log(`全部最新（已检查 ${summary.checked} 项，跳过归档 ${summary.totalArchivedSkipped} 条）`);
      } else {
        for (const it of summary.items) {
          if (!it.ok) console.error(`[${it.id}] 失败：${it.error?.message}`);
          else if (it.upToDate) console.log(`[${it.id}] 已是最新（跳过归档 ${it.archivedSkipped} 条）`);
          else console.log(`[${it.id}] ${preview ? '发现新增' : '已同步新增'} ${it.newCount} 条（跳过归档 ${it.archivedSkipped} 条）`);
        }
      }
      process.exit(summary.ok ? 0 : 1);
    } catch (err) {
      const body = fail('cli', 'ts', err);
      if (jsonMode) console.log(JSON.stringify(body, null, 2));
      else console.error(body.error?.message || String(err));
      process.exit(body.error?.code === 'bad_input' ? 2 : 1);
    }
  }
  if (cmd === 'bilingual') {
    const sourceId = (positional[0] || '').trim();
    if (!sourceId) {
      console.error('用法: bun src/cli.ts bilingual <source_id> [--platform p] [--cid N] [--primary-lang zh-CN] [--secondary-lang en-US] [--formats srt,ass] [--tolerance-ms 600] [-o dir] [--json]');
      process.exit(2);
    }
    try {
      const cid = has('--cid') ? Number(flag('--cid')) : undefined;
      if (cid !== undefined && (!Number.isSafeInteger(cid) || cid < 1)) {
        throw new VdlError('bad_input', 'cid 必须是正整数');
      }
      const rows = listArchivedArtifacts({
        platform: has('--platform') ? flag('--platform') || undefined : undefined,
        sourceId,
        cid,
        outDir,
        limit: 200,
      });
      const candidates = rows.map((rec) => ({
        kind: rec.kind as any,
        platform: rec.platform,
        sourceId: rec.sourceId,
        actualFormat: rec.actualFormat || null,
        requestedFormat: null,
        status: 'saved' as const,
        path: rec.path,
        bytes: rec.bytes,
        ext: rec.ext || null,
        reason: null,
        ...(rec.platform === 'bilibili' ? { cid: rec.cid } : {}),
        ...(rec.language ? { language: rec.language } : {}),
        ...(rec.kind === 'subtitle' && rec.ext ? { subtitleFormat: rec.ext as any } : {}),
      }));
      const res = mergeRegisteredBilingualSubtitles({
        outDir,
        candidates,
        primaryLang: has('--primary-lang') ? flag('--primary-lang') || undefined : undefined,
        secondaryLang: has('--secondary-lang') ? flag('--secondary-lang') || undefined : undefined,
        formats: has('--formats') ? flag('--formats') || undefined : undefined,
        toleranceMs: has('--tolerance-ms') ? Number(flag('--tolerance-ms')) : undefined,
      });
      if (has('--json')) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`合并双语字幕完成（${res.primaryLang} + ${res.secondaryLang}，共 ${res.stats.totalCues} 条，匹配 ${res.stats.matchedSecondary} / 未匹配 ${res.stats.unmatchedSecondary}）：`);
        for (const art of res.artifacts) {
          console.log(`  ${art.ext}  ${art.path} (${art.bytes} 字节)`);
        }
      }
      process.exit(0);
    } catch (err) {
      const body = fail('cli', 'ts', err);
      if (has('--json')) console.log(JSON.stringify(body, null, 2));
      else {
        console.error(body.error?.message || String(err));
        if (body.error?.next_action) console.error(`下一步: ${body.error.next_action}`);
      }
      process.exit(body.error?.code === 'bad_input' ? 2 : 1);
    }
  }
  if (cmd === 'export') {
    const sourceId = (positional[0] || '').trim();
    if (!sourceId) {
      console.error('用法: bun src/cli.ts export <source_id> [--platform p] [--cid N] [--style standard|obsidian] [--sub-lang zh-CN] [--no-timestamps] [--no-assets] [--no-media] [--include-main-media] [--export-dir dir] [-o dir] [--json]');
      process.exit(2);
    }
    try {
      const cid = has('--cid') ? Number(flag('--cid')) : undefined;
      if (cid !== undefined && (!Number.isSafeInteger(cid) || cid < 1)) {
        throw new VdlError('bad_input', 'cid 必须是正整数');
      }
      const platform = has('--platform') ? flag('--platform') || undefined : undefined;
      const rows = listArchivedArtifacts({ platform, sourceId, cid, outDir, limit: 200 });
      const candidates = rows.map((rec) => ({
        kind: rec.kind as any,
        platform: rec.platform,
        sourceId: rec.sourceId,
        actualFormat: rec.actualFormat || null,
        requestedFormat: null,
        status: 'saved' as const,
        path: rec.path,
        bytes: rec.bytes,
        ext: rec.ext || null,
        reason: null,
        ...(rec.platform === 'bilibili' ? { cid: rec.cid } : {}),
        ...(rec.language ? { language: rec.language } : {}),
        ...(rec.kind === 'subtitle' && rec.ext ? { subtitleFormat: rec.ext as any } : {}),
      }));
      const itemMeta = getArchivedAssetMeta({
        platform: platform || candidates[0]?.platform,
        sourceId,
        cid,
        outDir,
      });
      const exportDirArg = has('--export-dir') ? flag('--export-dir') || undefined : undefined;
      const res = await exportMarkdownBundle({
        outDir,
        candidates,
        itemMeta,
        style: has('--style') ? flag('--style') || undefined : undefined,
        subtitleLang: has('--sub-lang') ? flag('--sub-lang') || undefined : undefined,
        includeTimestamps: !has('--no-timestamps'),
        includeAssets: !has('--no-assets'),
        includeMedia: !has('--no-media'),
        includeMainMedia: has('--include-main-media'),
        exportRoot: exportDirArg,
      });
      if (has('--json')) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`Markdown Bundle 导出完成（${res.style}）：${res.markdownPath}`);
        console.log(`  素材: 图片 ${res.stats.images} / 媒体 ${res.stats.media} / 章节 ${res.stats.chapters} / 字幕 ${res.stats.subtitleCues}`);
        for (const w of res.warnings) console.log(`  提示: ${w}`);
      }
      process.exit(0);
    } catch (err) {
      const body = fail('cli', 'ts', err);
      if (has('--json')) console.log(JSON.stringify(body, null, 2));
      else {
        console.error(body.error?.message || String(err));
        if (body.error?.next_action) console.error(`下一步: ${body.error.next_action}`);
      }
      process.exit(body.error?.code === 'bad_input' ? 2 : 1);
    }
  }
  if (cmd === 'doctor') {
  const report = await runDoctor();
  if (has('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const c of report.checks) {
      const mark = c.level === 'ok' ? '✓' : c.level === 'warn' ? '!' : '✗';
      console.log(`${mark} ${c.label}  ${c.detail}`);
      if (c.action) console.log(`    → ${c.action}`);
    }
    console.log(report.ok ? '\n结论：可以运行' : '\n结论：有阻塞项，先按上面的 → 处理');
  }
  process.exit(exitCodeFor(report.checks));
}

if (cmd === 'auth') {
    const auth = await import('./auth');
    if (has('--status')) {
      const rows = auth.status();
      // 默认在线校验：只数 cookie 名会把过期的 SESSDATA 报成「已登录」（实测踩到）
      const online = has('--offline') ? null : await auth.verify();
      const bySite = new Map((online || []).map((r) => [r.site, r]));
      if (has('--json')) {
        console.log(JSON.stringify({
          ok: true,
          sites: rows.map((r) => ({ ...r, online: bySite.get(r.site) || null })),
        }, null, 2));
      } else {
        for (const r of rows) {
          const v = bySite.get(r.site);
          const live = !v ? '未校验'
            : v.ok === true ? `在线有效（${v.message}）`
              : v.ok === false ? `在线无效：${v.message}` : v.message;
          console.log(`${r.label}\t${r.loggedIn ? '本地有凭据' : '本地无凭据'}\t${r.cookies} cookies\t${live}`);
        }
        if (!online) console.log('（--offline：只看本地文件，不代表凭据有效）');
        else if (online.some((v) => v.ok === false)) {
          console.log('失效的站点请重新登录：bun ts/src/cli.ts auth <site>');
        }
      }
      process.exit(0);
    }
    const site = positional[0];
    if (!site) {
      console.error('用法: bun src/cli.ts auth <bilibili|netease> [--status [--offline]|--clear]'
        + '\n       bun src/cli.ts auth bilibili --qr [--timeout 180]   # 终端扫码，不开浏览器');
      process.exit(2);
    }
    if (has('--clear')) {
      auth.clear(site);
      console.log(`已清除 ${site} 凭据`);
      process.exit(0);
    }
    // 凭据续期状态：只读（问平台"要不要续期"），不动凭据
    if (has('--renew')) {
      if (site !== 'bilibili') {
        console.error('续期状态目前只有 B站 有公开接口');
        process.exit(2);
      }
      const renew = await import('./auth_renew');
      const st = await renew.renewStatus();
      if (has('--json')) console.log(JSON.stringify(st, null, 2));
      else console.log(`${st.state}\t${st.needsRenew ? '建议续期' : '不需要续期'}\t${st.message}`);
      process.exit(st.state === 'ok' ? 0 : 1);
    }

    // 扫码登录：B站 / 网易云 都是纯 HTTP，不需要 Edge/Playwright/profile 锁。
    // 二维码过期自动换一张（最多 3 张），用户不用敲任何键——终端里没法"点刷新"。
    if (has('--qr')) {
      const qr = await import('./auth_qr');
      if (!qr.QR_SITES.includes(site as never)) {
        console.error(`扫码登录目前只支持：${qr.QR_SITES.join(' / ')}；其它站点请用默认的 Edge 方式`);
        process.exit(2);
      }
      const target = site as (typeof qr.QR_SITES)[number];
      const appName = target === 'netease' ? '网易云音乐' : 'B站';
      const QRCode = (await import('qrcode')).default;
      const deadline = Date.now() + Number(flag('--timeout', '180')) * 1000;
      let round = 0;
      while (Date.now() < deadline && round < 3) {
        round += 1;
        const start = await qr.qrGenerate(target);
        console.log(await QRCode.toString(start.url, { type: 'terminal', small: true }));
        console.error(`请用${appName} App 扫码（第 ${round} 张，约 ${start.expiresIn} 秒后失效）`);
        let last = '';
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 1500));
          const p = await qr.qrPoll(target, start.key);
          if (p.message !== last) {
            console.error(`  ${p.message}`);
            last = p.message;
          }
          if (p.state === 'ok' || p.state === 'unverified') {
            console.log(JSON.stringify(p));
            process.exit(0);
          }
          if (p.state === 'error') {
            console.error(p.message);
            process.exit(1);
          }
          if (p.state === 'expired') break;
        }
      }
      console.error('超时未完成登录；可重跑，或改用默认 Edge 方式');
      process.exit(1);
    }
    try {
      console.error(`已打开独立 Edge（${site}），请在窗口里完成登录，成功后自动保存并关闭`);
      const out = await auth.login(site, Number(flag('--timeout', '300')) * 1000);
      console.log(JSON.stringify(out));
      process.exit(0);
    } catch (err) {
      console.error((err as Error).message);
      process.exit(1);
    }
  }

  const url = positional[0];
  if (!url || !['probe', 'get', 'batch'].includes(cmd)) {
    console.error('用法: bun src/cli.ts probe|get <url> [--format id] [--preset id] [--dir-template tpl] [--file-template tpl] [--metadata] [-o dir] [--limit 2M] [--json]'
    + ' [--album|--playlist [--offset N]] [--inspect-only] [--subs] [--sub-lang 语言码[,语言码]] [--sub-format srt,txt,json] [--format subtitle] [--chapters] [--danmaku] [--force]'
    + ' [--lyrics [--lyrics-translate]] [--images 1,3] [--detail-images 2]'
    + '\n      bun src/cli.ts batch <url...|urls> [--parts 1-10,15] [--offset N] [--max N] [--preview] [--preset id] [--dir-template tpl] [--file-template tpl] [--metadata] [--format id] [-o dir] [--json]'
    + '\n      bun src/cli.ts presets [list|show <id>|save <id> --name <名称> ...|delete <id>] [--json]'
    + '\n      bun src/cli.ts library [关键词] [--platform p] [--author a] [--kind k] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--limit N] [--offset N] [--reindex] [-o dir] [--json]'
    + '\n      bun src/cli.ts clip <source_id> [--platform p] [--cid N] [--mode clip|frames|contact_sheet] [--start t --end t | --from-ms N --to-ms N | --chapter N] [--pad-ms N] [--count N] [--cols N] [--width N] [--reencode] [--image-format jpg|png] [-o dir] [--json]'
    + '\n      bun src/cli.ts watch <list|add <url>|update <id>|remove <id>> [--id id] [--name 名称] [--preset id] [--format id] [--max N] [--interval 分钟] [--enabled|--disabled] [--json]'
    + '\n      bun src/cli.ts sync [id] [--preview] [--due] [--max N] [-o dir] [--json]'
    + '\n      bun src/cli.ts bilingual <source_id> [--platform p] [--cid N] [--primary-lang zh-CN] [--secondary-lang en-US] [--formats srt,ass] [--tolerance-ms 600] [-o dir] [--json]'
    + '\n      bun src/cli.ts export <source_id> [--platform p] [--cid N] [--style standard|obsidian] [--sub-lang zh-CN] [--no-timestamps] [--no-assets] [--no-media] [--include-main-media] [--export-dir dir] [-o dir] [--json]'
    + '\n      bun src/cli.ts search "<关键词>" [--platform all|netease|qq|kuwo|kugou] [--page N] [--page-size N] [--json]');
    process.exit(2);
  }

  // 限速只在下载时有意义（preview 不限速）；显式 --limit 优先于 config.limitRate
  if (cmd === 'get' || (cmd === 'batch' && !has('--preview'))) {
    const limitArg = flag('--limit');
    if (limitArg) {
      const parsed = parseLimit(limitArg);
      if (parsed === null) {
        console.error(`--limit 格式不对: ${limitArg}（示例: 500K / 2M / 1048576）`);
        process.exit(2);
      }
      setLimitBytesPerSec(parsed);
    } else if (has('--limit')) {
      console.error('--limit 后面要跟速率，例如 --limit 2M');
      process.exit(2);
    } else {
      setLimitBytesPerSec(loadConfig().limitRate || 0);
    }
  }

  try {
    const opts = cliOptions(argv);
    if (has('--inspect-only') || requiresBiliOptions(opts, formatId)) requireBili(url);
    if (has('--inspect-only') && cmd !== 'probe') throw new VdlError('bad_input', '--inspect-only 只用于 probe，单取字幕请用 get --format subtitle');
    if (cmd === 'probe') {
      const res = has('--inspect-only') ? await inspectBilibiliApi(url) : await probe(url);
      if (has('--json')) console.log(JSON.stringify(res, null, 2));
      else human(res);
      process.exit(res.ok ? 0 : 1);
    }

    if (cmd === 'batch') {
      const partRange = has('--parts') ? flag('--parts') || '' : undefined;
      const offset = has('--offset') ? Number(flag('--offset')) : undefined;
      const max = has('--max') ? Number(flag('--max')) : undefined;
      const onlyNew = has('--only-new');
      const sourceInput = {
        ...(positional.length > 1 ? { urls: positional } : { url: positional[0] }),
        partRange,
        offset,
        limit: max,
        ...(onlyNew ? {
          onlyNew: true,
          outDir,
          formatId: formatId || undefined,
          lyricsOnly: opts.lyricsOnly,
          preset: opts.preset,
        } : {}),
      };
      if (has('--preview')) {
        const preview = await resolveBatchSource(sourceInput, 'preview');
        if (has('--json')) console.log(JSON.stringify({ schema: 2, ok: true, ...preview }, null, 2));
        else {
          const skipInfo = preview.onlyNew ? `，已跳过归档 ${preview.archivedSkipped || 0} 条` : '';
          console.log(`${preview.title}（${preview.kind} · 共 ${preview.total} 条，已选 ${preview.selectedTotal} 条，本页 ${preview.items.length} 条${skipInfo}）`);
          for (const w of preview.warnings) console.error(`  提示：${w}`);
          for (const item of preview.items) {
            console.log(`  ${item.index}. ${item.name}${item.state !== 'ok' ? ` [${item.state}]` : ''}`);
          }
          if (preview.hasMore) console.log(`  下一页：--offset ${preview.nextOffset}`);
        }
        process.exit(0);
      }
      const preview = await resolveBatchSource(sourceInput, 'submit');
      const jsonMode = has('--json');
      if (preview.onlyNew && preview.items.length === 0) {
        const counts = computeBatchCounts([]);
        if (jsonMode) {
          console.log(JSON.stringify({
            schema: 2, ok: true, upToDate: true, kind: preview.kind, title: preview.title,
            archivedSkipped: preview.archivedSkipped || 0, counts, items: [], warnings: preview.warnings,
          }, null, 2));
        } else {
          console.log(`${preview.title}：已是最新（已跳过 ${preview.archivedSkipped || 0} 条本地档案已落盘条目，无新增下载）`);
        }
        process.exit(0);
      }
      const batchOpts = normalizeBatchOptions({ ...opts, formatId: formatId || '' }, preview.items);
      const results: any[] = [];
      for (let i = 0; i < preview.items.length; i++) {
        const item = preview.items[i];
        if (!jsonMode) console.log(`[${i + 1}/${preview.items.length}] ${item.name}`);
        if (item.state !== 'ok') {
          const error = {
            code: 'item_unavailable',
            message: item.state === 'private' ? '条目无访问权限（私密）' : '条目已失效或被删除',
            next_action: '',
          };
          results.push({ index: item.index, name: item.name, url: item.url, status: 'failed', ok: false, artifacts: [], error });
          if (!jsonMode) console.error(`  失败：${error.message}`);
          continue;
        }
        try {
          const { out, payload } = await downloadSingleTarget(item.url, batchOpts.formatId || null, batchOpts, {}, false);
          results.push({
            index: item.index, name: item.name, url: item.url, status: 'done',
            ok: true, skipped: payload.skipped, path: out.path, bytes: out.bytes,
            artifacts: payload.artifacts, warnings: payload.warnings,
          });
          if (!jsonMode) {
            console.log(`  ${out.skipped ? '已存在' : '完成'} ${out.path} (${out.bytes} 字节)`);
            for (const w of payload.warnings || []) console.error(`  注意：${w}`);
          }
        } catch (err) {
          const error = fail(item.platform || platformOf(item.url), 'ts', err).error;
          results.push({ index: item.index, name: item.name, url: item.url, status: 'failed', ok: false, artifacts: [], error });
          if (!jsonMode) console.error(`  失败：${error.message}`);
        }
      }
      const counts = computeBatchCounts(results);
      if (jsonMode) {
        console.log(JSON.stringify({
          schema: 2, ok: counts.failed === 0, kind: preview.kind, title: preview.title,
          counts, items: results, warnings: preview.warnings,
        }, null, 2));
      } else {
        console.log(`完成 ${counts.done}/${counts.total}${counts.skipped ? `（复用 ${counts.skipped}）` : ''}${counts.failed ? `，失败 ${counts.failed}` : ''}`);
      }
      process.exit(counts.failed ? 1 : 0);
    }

    const indices = (key: string) => {
      if (!has(key)) return;
      const value = flag(key) || '';
      if (!/^\d+(,\d+)*$/.test(value)) throw new VdlError('bad_input', key + ' 需要逗号分隔的序号，例如 1,3');
      return imageIndices(value.split(',').map(Number));
    };
    const selection = { imageIndices: indices('--images'), detailIndices: indices('--detail-images') };
    const selecting = !!(selection.imageIndices || selection.detailIndices);
    if (selecting && (has('--album') || has('--playlist'))) throw new VdlError('bad_input', '选图只支持图集或商城商品');

    // 专辑 / 歌单批量：显式 --album / --playlist 才走这条路，默认仍然是单曲/单视频。
    // 歌单链接（路径里带 playlist）粘给 --album 也认——用户不需要先分清两者。
    if (cmd === 'get' && (has('--album') || has('--playlist'))) {
      const platform = platformOf(url);
      // 支持范围与「用哪个引擎下」都取自同一张表（engines/downloaders.ts），
      // 免得又出现「列表支持酷狗、批量下载却交给 QQ」这种分叉
      const downloader = downloaderFor(platform);
      if (!downloader) {
        console.error(`--album / --playlist 目前只支持 ${musicDownloadPlatforms().join(' / ')}`);
        process.exit(2);
      }
      // 短链要先跟跳转才知道是专辑还是歌单（其它输入原样返回，不发请求）
      const resolved = platform === 'netease' ? await expandShortLink(url) : url;
      // 各家歌单链接形状不同：网易云 `/playlist`、QQ `/playlist/<数字>` 或 `taoge.html`、
      // 酷狗 `/special/single/<id>.html` 或 `/plist/list/<id>`；酷狗专辑是 `/yy/album/single/<id>.html`
      const wantsPlaylist = has('--playlist')
        || (platform === 'netease' && /\/playlist\b/i.test(resolved))
        || (platform === 'qq' && (/\/playlist\//i.test(resolved) || /taoge\.html/i.test(resolved)))
        || (platform === 'kugou' && (/\/special\/single\//i.test(resolved) || /\/plist\/list\//i.test(resolved)));
      const album = platform === 'netease'
        ? (wantsPlaylist ? await neteasePlaylist(resolved) : await neteaseAlbum(resolved))
        : platform === 'kugou'
          ? (wantsPlaylist ? await kugouPlaylist(resolved) : await kugouAlbum(resolved))
          : (wantsPlaylist ? await qqPlaylist(resolved) : await qqAlbum(resolved));
      const offset = Number(flag('--offset', '0')) || 0;
      const plan = planAlbum(album.tracks, offset);
      const { take, dropped, hasMore, nextOffset } = plan;
      const label = album.kind === 'playlist' ? '歌单' : '专辑';
      const json = has('--json');
      const batch = { schema: 2, title: album.title, total: album.tracks.length, offset: plan.offset,
        hasMore, nextOffset, warnings: album.warnings || [] };
      if (!json) console.log(`${label}：${album.title}（共 ${album.tracks.length} 首，`
        + `本次第 ${Math.floor(plan.offset / MAX_ALBUM_TRACKS) + 1} 批：${take.length} 首`
        + `${dropped ? `，之后还剩 ${dropped}` : ''}）`);
      for (const warning of album.warnings || []) console.error(`  提示：${warning}`);
      if (hasMore && !json) console.log(`  下一批：--offset ${nextOffset}`);
      if (has('--dry-run')) {
        if (json) {
          console.log(JSON.stringify({ ...batch, ok: true, dryRun: true, tracks: take }, null, 2));
          process.exit(0);
        }
        take.forEach((t, i) => console.log(`  ${plan.offset + i + 1}. ${t.title}${t.author ? ` — ${t.author}` : ''}`));
        process.exit(0);
      }
      const resolvedAlbum = applyPresetOptions(formatId, opts);
      const albumFormat = resolvedAlbum.formatId;
      const albumOpts = resolvedAlbum.options;
      const albumLyrics = {
        lyricsOnly: albumOpts.lyricsOnly,
        translateLyrics: albumOpts.lyricsTranslate,
        force: albumOpts.force,
        dirTemplate: albumOpts.dirTemplate,
        fileTemplate: albumOpts.fileTemplate,
        metadata: albumOpts.metadata,
      };
      let ok = 0;
      const failed: string[] = [];
      const tracks: Array<{ title: string; ok: boolean; artifacts: ReturnType<typeof downloadJson>['artifacts']; error?: unknown }> = [];
      for (let i = 0; i < take.length; i += 1) {
        const track = take[i];
        if (!json) console.log(`[${i + 1}/${take.length}] ${track.title}`);
        try {
          // 批量里的每条也走**各自平台**的引擎（表见 engines/downloaders.ts）。
          // 2026-11-16 这里曾经写死「不是网易云就是 QQ」，酷狗歌单 20 首全失败。
          const out = await downloader(track.url, albumFormat, outDir, albumLyrics);
          recordArtifacts(buildArtifacts(out, albumFormat, albumOpts), outDir, { item: (out as any).itemMeta });
          ok += 1;
          if (json) {
            tracks.push({ title: track.title, ...downloadJson(out, albumFormat, albumOpts) });
            continue;
          }
          console.log(`  ${out.skipped ? '已存在' : '完成'} ${out.path} ` +
            `(${(out.bytes / 1048576).toFixed(2)} MB)${out.actualFormat ? ` · ${out.actualFormat.label}` : ''}`);
          for (const w of out.warnings || []) console.error(`  注意：${w}`);
        } catch (err) {
          const e = err as VdlError;
          failed.push(`${track.title}: ${e.message || String(err)}`);
          if (json) tracks.push({ title: track.title, ok: false, artifacts: [], error: fail(platform, 'ts', err).error });
          console.error(`  失败：${e.message || String(err)}`);
        }
      }
      if (json) {
        console.log(JSON.stringify({
          ...batch, ok: !failed.length, tracks, artifacts: tracks.flatMap(track => track.artifacts),
        }, null, 2));
        process.exit(failed.length ? 1 : 0);
      }
      console.log(`完成 ${ok}/${take.length}${failed.length ? `，失败 ${failed.length}` : ''}`);
      for (const f of failed) console.error(`  失败明细：${f}`);
      process.exit(failed.length ? 1 : 0);
    }

    try {
      const { platform, out, payload, activeFormat, activeOpts } = await downloadSingleTarget(url, formatId, opts, selection, true);
      if (['douyin', 'douyin-shop', 'xiaohongshu', 'podcast', 'wechat', 'bilibili', 'netease', 'qq', 'kuwo', 'kugou'].includes(platform)) {
        if (has('--json')) {
          console.log(JSON.stringify(payload, null, 2));
        } else {
          // 小于 1 MB 用 KB 显示：歌词这类 1–2 KB 的产物不该印成 (0.00 MB)
          const size = out.bytes >= 1048576
            ? `${(out.bytes / 1048576).toFixed(2)} MB`
            : `${Math.max(1, Math.round(out.bytes / 1024))} KB`;
          console.log(`${out.skipped ? '已存在' : '完成'} ${out.path} (${size})`);
          if ('noteFile' in out && out.noteFile) console.log(`笔记正文 ${out.noteFile}`);
          if ('metadataFile' in out && out.metadataFile) console.log(`元数据 ${out.metadataFile}`);
          if ('pictures' in out) {
            for (const file of (out as any).pictures) {
              const group = file.kind === 'live_photo'
                ? '实况视频'
                : file.kind === 'image' ? (platform === 'douyin-shop' ? '商品图' : '图片') : '详情图';
              const detail = file.path
                ? `${file.skipped ? '已存在' : '已保存'} ${file.path}`
                : `缺失（${file.reason || file.code || '无可用地址'}）`;
              console.log(`${group} ${file.index} ${detail}`);
            }
          }
          if ('actualFormat' in out && out.actualFormat) console.log(`音质 ${out.actualFormat.label}（${out.actualFormat.ext}）`);
          if ('warnings' in out) for (const warning of out.warnings) console.error(`提示：${warning}`);
          if ((wantsSubtitles(activeOpts, activeFormat) || activeOpts.transcribe) && 'srtStatus' in out && (out as any).srtStatus !== 'unsupported') {
            if ('subtitles' in out && Array.isArray((out as any).subtitles) && (out as any).subtitles.length > 1) {
              for (const sub of (out as any).subtitles) {
                if (sub.status === 'saved') {
                  const kind = sub.ai ? 'AI 自动生成' : '人工';
                  console.log(`字幕 [${sub.format}] ${sub.path}（${kind} · ${sub.lang || '未知轨'} · ${sub.count} 行）`);
                } else {
                  console.log(`字幕 [${sub.format}] ${sub.requestedLang || sub.lang || '未知轨'}：缺失（${sub.reason || sub.status}）`);
                }
              }
            } else {
              const { srt, srtLang: lang, srtReason: reason } = out as any;
              if (srt) {
                const kind = lang && /^ai-/i.test(lang) ? 'AI 自动生成' : '人工';
                console.log(`字幕 ${srt}（${kind} · ${lang || '未知轨'} · ${(out as any).srtCount} 行）`);
              } else {
                console.log(`字幕：没有可用字幕${reason ? `（${reason}）` : ''}`);
              }
            }
          }
          if (activeOpts.danmaku && 'danmakuSupported' in out && (out as any).danmakuSupported !== null) {
            const dm = out as any;
            if (dm.danmakuSupported === false) console.log('弹幕：番剧的弹幕暂不支持');
            else if (dm.danmaku) {
              console.log(`弹幕 ${dm.danmaku}（${dm.danmakuCount} 条）`);
              // ASS 是给人直接挂播放器看的；跳过的条数也报出来，免得以为丢弹幕
              if (dm.danmakuAss) {
                const skipped = Number(dm.danmakuSkipped || 0);
                console.log(`弹幕字幕 ${dm.danmakuAss}（${dm.danmakuRendered} 条${skipped ? `，跳过 ${skipped} 条高级/代码弹幕` : ''}）`);
              }
            } else console.log('弹幕：该视频没有弹幕');
          }
        }
        process.exit(0);
      }
      if (has('--json')) {
        console.log(JSON.stringify(payload, null, 2));
      } else {
        console.log(`完成 ${out.path} (${(out.bytes / 1048576).toFixed(2)} MB)`);
      }
      process.exit(0);
    } catch (e) {
      if (e instanceof VdlError && e.code === 'engine_unavailable' && platformOf(url) === 'unsupported' && !canSniff(url)) {
        console.error(`不支持的站点：${url}（可在设置里启用通用解析）`);
        process.exit(3);
      }
      throw e;
    }
  } catch (err) {
    const body = fail(platformOf(url), 'ts-spike', err);
    if (err instanceof GalleryImageError) {
      const result = downloadJson(err.result, formatId, cliOptions(argv));
      Object.assign(body, result, { ok: false, platform: err.result.source.platform });
      if (!has('--json')) {
        for (const file of result.artifacts) console.error(file.kind, file.index || '', file.path || file.reason);
      }
    }
    if (has('--json')) console.log(JSON.stringify(body, null, 2));
    else {
      console.error(`${(err as Error).message}`);
      // 抛错路径也要给下一步：例如"这是歌单链接"后面紧跟 --playlist 的用法
      if (body.error?.next_action) console.error(`下一步: ${body.error.next_action}`);
    }
    process.exit(1);
  }
}

await main();
