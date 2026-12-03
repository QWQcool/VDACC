import { lstatSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { DownloadOptions, Job } from './types';
import { jailedPath } from './security';

export type JobRequest = Pick<Job, 'url' | 'name'> & { formatId?: string } & DownloadOptions;

const switches = ['cover', 'danmaku', 'lyricsOnly', 'lyricsTranslate', 'chapters'] as const;

function sameOptions(a: JobRequest, b: JobRequest): boolean {
  const subs = (r: JobRequest) => !!(r.subs || r.subLang || r.formatId === 'subtitle');
  return switches.every(key => !!a[key] === !!b[key]) && subs(a) === subs(b) && (a.subLang || '') === (b.subLang || '')
    && JSON.stringify(a.imageIndices) === JSON.stringify(b.imageIndices)
    && JSON.stringify(a.detailIndices) === JSON.stringify(b.detailIndices)
    && JSON.stringify(a.imageKeys) === JSON.stringify(b.imageKeys);
}

/** 推荐档可能落到任一显式档，纯歌词又不按档位命名。目标可能重叠时只能复用完全相同的请求。 */
export function matchActiveJob(
  job: JobRequest & { status: string }, request: JobRequest,
): 'reuse' | 'conflict' | null {
  if (job.status !== 'queued' && job.status !== 'running') return null;
  if (job.url !== request.url) return null;
  const current = job.formatId || '';
  const wanted = request.formatId || '';
  // 商城写入由商品目录锁串行化，允许分别提交多个序号。
  if (job.imageIndices || job.detailIndices || request.imageIndices || request.detailIndices) {
    return current === wanted && sameOptions(job, request) ? 'reuse' : null;
  }
  if (current !== wanted) {
    return !current || !wanted || (job.lyricsOnly && request.lyricsOnly) ? 'conflict' : null;
  }
  // 老任务缺少后来增加的开关，按关闭处理。显示名只影响任务卡。
  if (sameOptions(job, request)) return 'reuse';
  if (current === 'subtitle' && job.subLang && request.subLang && job.subLang.toLowerCase() !== request.subLang.toLowerCase()) return null;
  return 'conflict';
}

/** 只考虑同链接最近一次任务。较新的下载可能已改写同名附属，不能退回更早的成功记录。 */
export function reusableHistory(job: Job, request: JobRequest, outDir: string): boolean {
  if (job.status !== 'done' || job.url !== request.url || (job.formatId || '') !== (request.formatId || '')
    || !sameOptions(job, request) || !job.path || !job.finishedAt || !job.artifacts?.length) return false;
  const path = resolve(job.path);
  const { artifacts, finishedAt } = job;
  if (dirname(path) !== resolve(outDir) || !artifacts.some(a => a.path === path)) return false;
  // 商城的素材顺序可能变化，每次仍由引擎按来源和摘要逐张确认。
  if (artifacts.some(a => a.platform === 'douyin-shop')) return false;
  const has = (kind: string) => artifacts.some(a => a.kind === kind);
  if ((request.chapters && job.chapterStatus !== 'embedded')
    || (request.cover && !has('cover')) || ((request.subs || request.subLang || request.formatId === 'subtitle') && !has('subtitle'))
    || (request.danmaku && (!has('danmaku_xml') || !has('danmaku_ass')))
    || (request.lyricsOnly && !has('lyrics')) || (request.lyricsTranslate && !has('lyrics_translation'))) return false;
  return artifacts.every(file => {
    if (file.status !== 'saved' || !file.path || !file.bytes || !jailedPath(outDir, file.path)) return false;
    try {
      const stat = lstatSync(file.path);
      return stat.isFile() && stat.size === file.bytes && stat.mtimeMs <= finishedAt + 1;
    } catch { return false; }
  });
}
