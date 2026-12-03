import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { extname } from 'node:path';
import { DownloadCancelled } from '../core/cancel';
import { runFfmpeg } from '../core/ffmpeg';
import type { BiliChapterResult } from '../core/types';
import type { PlayerInfo } from './bilibili_subtitles';

/**
 * MP4 把章节同时记作文本轨。直接映射全部流会在每次重封装时多出一条旧章节轨；
 * 按 handler 名称或删除全部 data 流又会误删用户内容。只排除 tref/chap 明确引用的轨道。
 * 按 box 长度跳过 mdat，读取量与视频大小无关。
 */
function mp4ChapterTracks(path: string): Set<number> {
  const ids = new Set<number>();
  const fd = openSync(path, 'r');
  function read(offset: number, size: number) {
    const data = Buffer.alloc(size);
    if (readSync(fd, data, 0, size, offset) !== size) throw new Error('MP4 元数据不完整');
    return data;
  }
  const route = ['moov', 'trak', 'tref', 'chap'];
  function scan(offset: number, end: number, depth: number) {
    while (offset + 8 <= end) {
      const header = read(offset, 8);
      const size = header.readUInt32BE();
      const payload = offset + (size === 1 ? 16 : 8);
      const next = size === 0 ? end : offset + (size === 1 ? Number(read(offset + 8, 8).readBigUInt64BE()) : size);
      if (!Number.isSafeInteger(next) || next < payload || next > end) throw new Error('MP4 元数据长度无效');
      if (header.toString('ascii', 4, 8) === route[depth]) {
        if (depth + 1 < route.length) scan(payload, next, depth + 1);
        else {
          if ((next - payload) % 4 || next - payload > 4096) throw new Error('MP4 章节引用无效');
          const tracks = read(payload, next - payload);
          for (let i = 0; i < tracks.length; i += 4) {
            const id = tracks.readUInt32BE(i);
            if (id) ids.add(id);
          }
        }
      }
      offset = next;
    }
  }
  try {
    scan(0, fstatSync(fd).size, 0);
    return ids;
  } finally {
    closeSync(fd);
  }
}

/** 新下载和已存在的成片都能追加平台章节。临时文件与成片同目录，仅在封装成功后替换。 */
export async function embedBiliChapters(
  path: string, player: PlayerInfo, inputs: string[] = [path],
): Promise<BiliChapterResult> {
  if (!player.chapters.length) return {
    chapterStatus: player.chapterQueryFailed ? 'failed' : 'unavailable', chapterCount: 0,
    chapterReason: player.chapterReason || '平台未提供可用章节',
  };
  const base = path + '.' + randomUUID();
  const metadata = base + '.ffmetadata';
  const output = base + extname(path);
  try {
    const lines = [';FFMETADATA1'];
    for (const chapter of player.chapters) {
      // ffmetadata 把分号、井号当注释；标题中的换行也不能开启下一条元数据。
      const title = chapter.title.replace(/[\r\n]+/g, ' ').replace(/[\\=;#]/g, '\\$&');
      lines.push('[CHAPTER]', 'TIMEBASE=1/1000', 'START=' + chapter.startMs, 'END=' + chapter.endMs, 'title=' + title);
    }
    writeFileSync(metadata, lines.join('\n') + '\n', 'utf8');
    // 已有成片可能另带用户的字幕、附件、多音轨等。要求映射全部流，容器放不下就保留原片。
    const maps = inputs.flatMap((_, index) => ['-map', String(index)]);
    const mp4 = extname(path).toLowerCase() === '.mp4';
    if (inputs[0] === path && mp4) {
      for (const id of mp4ChapterTracks(path)) maps.push('-map', `-0:i:${id}`);
    }
    const run = await runFfmpeg([
      '-hide_banner', '-loglevel', 'error', '-xerror', ...inputs.flatMap(input => ['-i', input]),
      '-f', 'ffmetadata', '-i', metadata, ...maps, '-map_metadata', '0',
      '-map_chapters', String(inputs.length), '-c', 'copy',
      // 带内嵌字幕的 MP4 可能自动选极高时间基，长章节时长溢出后 ffmpeg 仍会退出 0。
      ...(mp4 ? ['-movie_timescale', '1000'] : []), output,
    ]);
    if (run.code !== 0) throw new Error('mux');
    renameSync(output, path);
    return { chapterStatus: 'embedded', chapterCount: player.chapters.length, chapterReason: null };
  } catch (error) {
    if (error instanceof DownloadCancelled) throw error;
    return { chapterStatus: 'failed', chapterCount: 0, chapterReason: '章节封装失败，已保留原视频，请检查 ffmpeg 和磁盘空间' };
  } finally {
    for (const file of [metadata, output]) {
      try { unlinkSync(file); } catch { /* 临时文件清理不改变交付状态 */ }
    }
  }
}
