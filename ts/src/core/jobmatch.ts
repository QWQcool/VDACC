import type { DownloadOptions, Job } from './types';

export type JobRequest = Pick<Job, 'url' | 'name'> & { formatId?: string } & DownloadOptions;

const options: (keyof DownloadOptions)[] = ['cover', 'subs', 'danmaku', 'lyricsOnly', 'lyricsTranslate'];

/** 推荐档可能落到任一显式档，纯歌词又不按档位命名。目标可能重叠时只能复用完全相同的请求。 */
export function matchActiveJob(
  job: JobRequest & { status: string }, request: JobRequest,
): 'reuse' | 'conflict' | null {
  if (job.status !== 'queued' && job.status !== 'running') return null;
  if (job.url !== request.url) return null;
  const current = job.formatId || '';
  const wanted = request.formatId || '';
  if (current !== wanted) {
    return !current || !wanted || (job.lyricsOnly && request.lyricsOnly) ? 'conflict' : null;
  }
  // 老任务缺少后来增加的开关，按关闭处理。显示名只影响任务卡。
  return options.every((key) => !!job[key] === !!request[key]) ? 'reuse' : 'conflict';
}
