/**
 * 通用兜底：把 `platformOf` 认不出的站点交给 yt-dlp 组件。
 *
 * 它**不是核心路径**：六个平台（抖音/B站/网易云/QQ/酷我/酷狗）与直链、m3u8 都有原生实现，
 * 只有「unsupported + 用户手动开了通用解析 + 组件已下载」才会走到这里。
 *
 * 2026-11-26：把「跑 yt-dlp」与「解析它的 JSON」拆开了——原来的实现整条链路不可测
 * （覆盖率 0%），而它恰恰是最后一道防线。现在 `parseGenericInfo` 是纯函数，
 * spawn 通过 `deps.run` 注入，用例可以离线跑完解析、档位、命名与失败分支。
 */
import { spawn } from 'node:child_process';
import { DownloadCancelled, isCancelled, throwIfCancelled } from '../core/cancel';
import { currentOperation } from '../core/operation';
import { reserveDest, releaseDest } from '../core/dest';
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';

import { componentsDir } from '../core/paths';
import { VdlError } from '../core/errors';
import { safeName } from '../core/naming';
import { buildMediaMetadata, mediaItemMeta, saveMetadataArtifact } from '../core/metadata';
import { resolveTemplateDir, resolveTemplateStem } from '../core/output_path';
import { mediaSource, format, type Format, type ProbeResult } from '../core/types';

const BUCKETS: Array<[number, string]> = [
  [3840, '4K'], [2560, '2K'], [1920, '1080P'], [1280, '720P'], [854, '480P'],
];

/** 按当前系统与架构返回 yt-dlp 官方发布资产名。 */
export function ytdlpAssetName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  if (platform === 'win32') return 'yt-dlp.exe';
  if (platform === 'darwin') return 'yt-dlp_macos';
  if (platform === 'linux' && arch === 'arm64') return 'yt-dlp_linux_aarch64';
  return 'yt-dlp_linux';
}

export function componentPath(): string {
  return join(componentsDir(), ytdlpAssetName());
}

export function genericInstalled(): boolean {
  return existsSync(componentPath());
}

function clean(msg: string): string {
  return String(msg || '').replace(/^ERROR:\s*/gm, '').trim().slice(0, 400);
}

/** 跑一次 yt-dlp 并拿 stdout；失败按「组件缺失 / 退出码非 0」两类报错。 */
function runYtdlp(args: string[]): Promise<string> {
  const exe = componentPath();
  if (!existsSync(exe)) {
    throw new VdlError('engine_unavailable', '通用解析组件未安装',
      '在设置里下载 yt-dlp 组件后重试');
  }
  return runComponent(exe, args);
}

/** yt-dlp 会再拉起合并进程。取消时结束整棵进程树，等输出管道关闭后再交还队列槽位。 */
export async function runComponent(exe: string, args: string[]): Promise<string> {
  throwIfCancelled();
  const windows = process.platform === 'win32';
  const child = spawn(exe, args, { windowsHide: true, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'] });
  let stopped = false;
  let error: Error | undefined;
  function terminate(reason: Error) {
    if (stopped) return;
    stopped = true;
    error = reason;
    if (!child.pid || child.exitCode !== null) return;
    const kill = () => { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } };
    if (windows) {
      const tree = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      tree.on('error', kill);
      tree.on('close', code => { if (code !== 0) kill(); });
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { kill(); }
    }
  }
  const chunks: Buffer[] = [];
  let size = 0;
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > 512 * 1024 * 1024) terminate(new VdlError('download_failed', '通用组件输出过大'));
    else chunks.push(chunk);
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', text => { stderr = (stderr + text).slice(-4096); });
  const cancel = () => terminate(new DownloadCancelled('已取消通用下载'));
  const poll = setInterval(() => { if (isCancelled()) cancel(); }, 150);
  // CLI 直接调用时还要接住 Ctrl+C；服务端的退出信号仍由宿主管理。
  const standalone = !currentOperation();
  if (standalone) process.once('SIGINT', cancel);
  try {
    const code = await new Promise<number | null>(resolve => {
      child.on('error', err => { error ??= new VdlError('download_failed', '通用组件启动失败：' + err.message); });
      child.on('close', resolve);
    });
    if (error) throw error;
    throwIfCancelled();
    if (code !== 0) throw new VdlError('download_failed', clean(stderr) || 'yt-dlp 退出码 ' + code);
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    clearInterval(poll);
    if (standalone) process.off('SIGINT', cancel);
  }
}

export interface GenericDeps {
  /** 跑 yt-dlp 并回 stdout；用例注入假实现，生产走 `runYtdlp` */
  run: (args: string[]) => string | Promise<string>;
}

const defaultDeps: GenericDeps = { run: runYtdlp };

function codecScore(codec: string): number {
  const low = (codec || '').toLowerCase();
  if (low.startsWith('avc') || low.startsWith('h264')) return 2;
  if (low.startsWith('hev') || low.startsWith('hvc')) return 1;
  return 0;
}

/**
 * yt-dlp 的 `-J` 输出 → 我们的 `ProbeResult`（纯函数）。
 *
 * 只做一件判断：**每个分辨率桶留一条最好的视频轨**（同桶里优先 h264，其次码率高），
 * 体积把「最佳音频轨」加上（yt-dlp 的合并下载就是这么选的）。
 */
export function parseGenericInfo(info: any, url: string): ProbeResult {
  const items = info?.entries?.length ? info.entries.filter(Boolean) : [info || {}];
  const first = items[0] || {};
  const formats: any[] = Array.isArray(first.formats) ? first.formats : [];
  const videos = formats.filter((f) => f.vcodec && f.vcodec !== 'none' && f.width);
  const audios = formats.filter((f) => f.acodec && f.acodec !== 'none' &&
    (!f.vcodec || f.vcodec === 'none'));
  const bestAudio = [...audios].sort((a, b) =>
    Number(b.abr || b.tbr || 0) - Number(a.abr || a.tbr || 0))[0];

  const out: Format[] = [];
  const groups = new Map<number, any[]>();
  for (const f of videos) {
    let limit = 0;
    for (const [l] of BUCKETS) if (Number(f.width) >= l) { limit = l; break; }
    if (!groups.has(limit)) groups.set(limit, []);
    groups.get(limit)!.push(f);
  }
  for (const limit of [...groups.keys()].sort((a, b) => b - a)) {
    const best = [...groups.get(limit)!].sort((a, b) =>
      codecScore(b.vcodec) - codecScore(a.vcodec) ||
      Number(b.tbr || 0) - Number(a.tbr || 0))[0];
    const bytes = Number(best.filesize || best.filesize_approx || 0) +
      Number(bestAudio?.filesize || bestAudio?.filesize_approx || 0);
    out.push(format({
      id: `gen-${best.format_id}`,
      label: (BUCKETS.find(([l]) => l === limit)?.[1]) || `${best.height}P`,
      width: Number(best.width || 0), height: Number(best.height || 0),
      ext: 'mp4', vcodec: String(best.vcodec || '').split('.')[0],
      acodec: bestAudio ? String(bestAudio.acodec || '').split('.')[0] : '',
      fps: Number(best.fps || 0), bytes: bytes || null,
      bitrate: Number(best.tbr || 0) * 1000 || null,
    }));
  }

  // 没有视频轨：先看是不是纯音频作品（SoundCloud 那类），否则按「原文件」处理
  // （直链 .mp4 没有 vcodec/width，用原文件才不会被误标成 mp4 视频）
  if (!out.length && audios.length) {
    const a = bestAudio || audios[0];
    out.push(format({
      id: `gen-${a.format_id}`, label: '音频', ext: String(a.ext || 'm4a'),
      acodec: String(a.acodec || '').split('.')[0],
      bytes: Number(a.filesize || a.filesize_approx || 0) || null,
      bitrate: Number(a.abr || a.tbr || 0) * 1000 || null,
    }));
  } else if (!out.length && formats.length) {
    const f0 = formats[0];
    out.push(format({
      id: `gen-${f0.format_id || 'file'}`,
      label: '原文件', ext: String(f0.ext || 'mp4'),
      bytes: Number(f0.filesize || f0.filesize_approx || 0) || null,
    }));
  }
  if (!out.length) throw new VdlError('no_stream', 'yt-dlp 没有解析到可下载格式');
  out[0].recommended = true;

  return {
    schema: 2, ok: true, platform: 'generic', engine: 'ytdlp-generic',
    media: {
      id: String(first.id || ''),
      title: first.title || '未知标题',
      author: first.uploader || '',
      duration_ms: Number(first.duration || 0) * 1000 || null,
      thumbnail: first.thumbnail || '',
      source_url: first.webpage_url || url,
      platform: 'generic', parts: [],
    },
    formats: out, warnings: [], error: null,
  };
}

export async function probeGeneric(url: string, provided: Partial<GenericDeps> = {}): Promise<ProbeResult> {
  const run = provided.run || defaultDeps.run;
  return parseGenericInfo(JSON.parse(await run(['-J', '--no-warnings', '--no-playlist', url])), url);
}

/** yt-dlp 的 `-f` 选择器：视频档位要带上最佳音频一起合并，否则下来的片子没声音。 */
export function ytdlpSelector(fmt: Format): string {
  const id = fmt.id.replace(/^gen-/, '');
  return fmt.vcodec ? `${id}+bestaudio/${id}` : id;
}

/** 落盘模板：`<id>_<标题>_<档位>.%(ext)s`，与按前缀回扫的兜底逻辑配套。 */
export function outputTemplate(outDir: string, mediaId: string, title: string, label: string): string {
  return join(outDir, `${safeName(mediaId)}_${safeName(title)}_${safeName(label, 14)}.%(ext)s`);
}

export async function getGeneric(url: string, formatId: string | null, outDir: string,
                          provided: Partial<GenericDeps> & { dirTemplate?: string; fileTemplate?: string; metadata?: boolean; force?: boolean } = {}) {
  const run = provided.run || defaultDeps.run;
  const probe = await probeGeneric(url, { run });
  throwIfCancelled();
  const fmt = probe.formats.find((f) => f.id === formatId) ||
    probe.formats.find((f) => f.recommended) || probe.formats[0];

  const vars = {
    platform: probe.platform || 'generic', author: probe.media!.author, title: probe.media!.title,
    id: probe.media!.id, format: fmt.label,
  };
  const targetDir = resolveTemplateDir(outDir, provided.dirTemplate, vars);
  // 不同分享链接可能解析到同一媒体。扩展名要等合并后才知道，先预留整个输出模板。
  const defaultStem = basename(outputTemplate(targetDir, probe.media!.id, probe.media!.title, fmt.label), '.%(ext)s');
  const filename = `${resolveTemplateStem(provided.fileTemplate, vars, defaultStem)}.%(ext)s`;
  const template = reserveDest(targetDir, filename);
  try {
    const printed = await run([
      '-f', ytdlpSelector(fmt), '--merge-output-format', 'mp4', '--no-playlist',
      '--no-warnings', '-o', template, '--print', 'after_move:filepath', url,
    ]);
    throwIfCancelled();
    let path = printed.trim().split(/\r?\n/).filter(Boolean).pop() || '';
    if (!path || !existsSync(path)) {
      // 旧版可能不输出路径。只认同一标题、档位下唯一的媒体文件，避免把旧档位或封面交给调用方。
      const stem = basename(template, '.%(ext)s');
      const candidates = readdirSync(outDir, { withFileTypes: true }).filter(file =>
        file.isFile() && basename(file.name, extname(file.name)) === stem &&
        /\.(mp4|mkv|webm|mov|flv|m4v|avi|m4a|mp3|aac|ogg|opus|flac|wav|ts)$/i.test(file.name));
      if (candidates.length !== 1) throw new VdlError('download_failed', 'yt-dlp 未报告落盘路径，无法唯一确认媒体文件');
      path = join(outDir, candidates[0].name);
    }
    const source = mediaSource(probe, fmt, fmt.vcodec ? 'video' : fmt.acodec ? 'audio' : 'media');
    const metadataFile = provided.metadata ? saveMetadataArtifact(
      path.replace(/\.\w+$/, ''),
      buildMediaMetadata({
        platform: probe.platform || 'generic', sourceId: probe.media!.id, url: probe.media!.source_url || url,
        title: probe.media!.title, author: probe.media!.author,
        durationMs: probe.media!.duration_ms, thumbnail: probe.media!.thumbnail, actualFormat: fmt,
      }) as unknown as Record<string, unknown>,
      { archive: { outDir, platform: probe.platform || 'generic', sourceId: probe.media!.id, force: provided.force } },
    ).path : null;
    return {
      source, path, bytes: statSync(path).size, skipped: false, warnings: [],
      ...(metadataFile ? { metadataFile } : {}),
      itemMeta: mediaItemMeta(probe.media),
    };
  } finally {
    releaseDest(template);
  }
}
