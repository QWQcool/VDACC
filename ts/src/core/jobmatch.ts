import { lstatSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { canonicalSubFormats, canonicalSubLangs, wantsSubtitles } from './bili_options';
import type { DownloadArtifact, DownloadOptions, Job, SubtitleFormat } from './types';
import { jailedPath } from './security';
import { sniffSourceId } from '../engines/sniff';
import { matchesMediaArchive } from './archive';

export type JobRequest = Pick<Job, 'url' | 'name'> & { formatId?: string } & DownloadOptions;

const switches = ['cover', 'danmaku', 'lyricsOnly', 'lyricsTranslate', 'chapters', 'metadata', 'transcribe'] as const;

function sameOptions(a: JobRequest, b: JobRequest): boolean {
  const aSubs = wantsSubtitles(a, a.formatId);
  const bSubs = wantsSubtitles(b, b.formatId);
  if (!switches.every(key => !!a[key] === !!b[key]) || aSubs !== bSubs) return false;
  const aLangs = [...canonicalSubLangs(a)].sort();
  const bLangs = [...canonicalSubLangs(b)].sort();
  const aFormats = (aSubs || a.transcribe) ? [...canonicalSubFormats(a)].sort() : [];
  const bFormats = (bSubs || b.transcribe) ? [...canonicalSubFormats(b)].sort() : [];
  return JSON.stringify(aLangs) === JSON.stringify(bLangs)
    && JSON.stringify(aFormats) === JSON.stringify(bFormats)
    && (a.transcribeLang || '') === (b.transcribeLang || '')
    && (a.dirTemplate || '') === (b.dirTemplate || '')
    && (a.fileTemplate || '') === (b.fileTemplate || '')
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
  if (current === 'subtitle') {
    const jobLangs = canonicalSubLangs(job);
    const reqLangs = canonicalSubLangs(request);
    if (jobLangs.length && reqLangs.length) {
      const jobTargets = new Set<string>();
      for (const lang of jobLangs) {
        for (const fmt of canonicalSubFormats(job)) jobTargets.add(`${lang.toLowerCase()}\0${fmt}`);
      }
      const overlaps = reqLangs.some((lang) =>
        canonicalSubFormats(request).some((fmt) => jobTargets.has(`${lang.toLowerCase()}\0${fmt}`)));
      if (!overlaps) return null;
    }
  }
  return 'conflict';
}

/** 只考虑同链接最近一次任务。较新的下载可能已改写同名附属，不能退回更早的成功记录。 */
export function reusableHistory(job: Job, request: JobRequest, outDir: string): boolean {
  if (job.status !== 'done' || job.url !== request.url || (job.formatId || '') !== (request.formatId || '')
    || !sameOptions(job, request) || !job.path || !job.finishedAt || !job.artifacts?.length) return false;
  const path = resolve(job.path);
  const { artifacts, finishedAt } = job;
  const inDir = job.dirTemplate ? !!jailedPath(outDir, path) : dirname(path) === resolve(outDir);
  if (!inDir || !artifacts.some(a => a.path === path)) return false;
  // 旧直链任务按 basename 登记，历史中的同名文件也可能来自另一个 URL。
  const directMedia = artifacts.find(a => a.platform === 'sniff' && a.kind === 'video');
  if (directMedia && (!URL.canParse(request.url) || directMedia.sourceId !== sniffSourceId(request.url))) return false;
  // 图集/商城/公众号的素材顺序或单张文件可能变化，每次仍由引擎按来源和摘要逐张确认。
  if (artifacts.some(a => a.platform === 'douyin-shop' || a.platform === 'wechat' || a.kind === 'image' || a.kind === 'detail_image' || a.kind === 'live_photo')) return false;
  const has = (kind: string) => artifacts.some(a => a.kind === kind);
  if ((request.chapters && job.chapterStatus !== 'embedded')
    || (request.cover && !has('cover'))
    || (request.metadata && !has('metadata'))
    || (request.danmaku && (!has('danmaku_xml') || !has('danmaku_ass')))
    || (request.lyricsOnly && !has('lyrics')) || (request.lyricsTranslate && !has('lyrics_translation'))) return false;
  if (wantsSubtitles(request, request.formatId) || request.transcribe) {
    const reqLangs = canonicalSubLangs(request);
    const reqFormats = canonicalSubFormats(request);
    const savedSubs = artifacts.filter((a) => a.kind === 'subtitle' && a.status === 'saved');
    if (!savedSubs.length) return false;
    const matchesFormat = (a: DownloadArtifact, fmt: SubtitleFormat) => (a.subtitleFormat || a.ext) === fmt;
    if (!reqLangs.length) {
      if (!reqFormats.every((fmt) => savedSubs.some((a) => matchesFormat(a, fmt)))) return false;
    } else {
      for (const lang of reqLangs) {
        for (const fmt of reqFormats) {
          if (!savedSubs.some((a) => a.language === lang && matchesFormat(a, fmt))) return false;
        }
      }
    }
  }
  return artifacts.every(file => {
    if (file.status !== 'saved' || !file.path || !file.bytes || !jailedPath(outDir, file.path)) return false;
    try {
      const stat = lstatSync(file.path);
      return stat.isFile() && stat.size === file.bytes && stat.mtimeMs <= finishedAt + 1
        && matchesMediaArchive(file, outDir);
    } catch { return false; }
  });
}
