import { describe, expect, test } from 'bun:test';

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { matchActiveJob, reusableHistory } from '../src/core/jobmatch';
import { sniffSourceId } from '../src/engines/sniff';
import type { Job } from '../src/core/types';

const job = (status: string, url = 'u', formatId = 'f') => ({ url, formatId, status });

describe('任务去重判定', () => {
  test('排队中或下载中的同链接同档位算重复', () => {
    const request = { url: 'u', formatId: 'f' };
    expect(matchActiveJob(job('queued'), request)).toBe('reuse');
    expect(matchActiveJob(job('running'), request)).toBe('reuse');
  });

  test('已结束的任务不参与进行中的冲突检查', () => {
    for (const status of ['done', 'failed', 'cancelled']) {
      expect(matchActiveJob(job(status), { url: 'u', formatId: 'f' })).toBeNull();
    }
  });

  test('链接或档位不同都不算重复', () => {
    const request = { url: 'u', formatId: 'f' };
    expect(matchActiveJob(job('running', 'u2'), request)).toBeNull();
    expect(matchActiveJob(job('running', 'u', 'f2'), request)).toBeNull();
  });

  test('旧任务缺省开关等价于关闭，推荐档与显式档可能写到同一文件', () => {
    const old = { url: 'u', status: 'running' };
    expect(matchActiveJob(old, { url: 'u', formatId: '', subs: false, name: '标题' })).toBe('reuse');
    expect(matchActiveJob(old, { url: 'u', formatId: 'bili-1920' })).toBe('conflict');
  });

  test('附属选项变化时不能复用；只取歌词时不同音质也会写同一份歌词', () => {
    const active = job('running');
    for (const key of ['subs', 'danmaku', 'cover', 'lyricsOnly', 'lyricsTranslate', 'chapters'] as const) {
      expect(matchActiveJob(active, { ...active, [key]: true })).toBe('conflict');
    }
    expect(matchActiveJob({ ...active, lyricsOnly: true }, {
      url: 'u', formatId: 'other', lyricsOnly: true,
    })).toBe('conflict');
  });

  test('独立字幕不同语言可并行，选图只复用同一选择', () => {
    const sub = { ...job('running', 'u', 'subtitle'), subLang: 'zh-CN', subs: true };
    expect(matchActiveJob(sub, { url: 'u', formatId: 'subtitle', subLang: 'zh-CN' })).toBe('reuse');
    expect(matchActiveJob(sub, { ...sub, subLang: 'en' })).toBeNull();
    expect(matchActiveJob(sub, { ...sub, subLang: 'zh-cn' })).toBe('conflict');
    const multi = { ...job('running', 'u', 'subtitle'), subLangs: ['zh-CN', 'en'], subFormats: ['srt', 'txt'] as const, subs: true };
    expect(matchActiveJob(multi, { url: 'u', formatId: 'subtitle', subLangs: ['en', 'zh-CN'], subFormats: ['txt', 'srt'] })).toBe('reuse');
    expect(matchActiveJob(sub, { url: 'u', formatId: 'subtitle', subLangs: ['zh-CN'] })).toBe('reuse');
    expect(matchActiveJob(multi, { url: 'u', formatId: 'subtitle', subLang: 'ja' })).toBeNull();
    expect(matchActiveJob(sub, { url: 'u', formatId: 'subtitle', subLang: 'zh-CN', subFormats: ['txt', 'json'] })).toBeNull();
    expect(matchActiveJob(multi, { url: 'u', formatId: 'subtitle', subLangs: ['en', 'ja'] })).toBe('conflict');
    const selection = { ...job('running'), imageIndices: [1] };
    expect(matchActiveJob(selection, { ...selection })).toBe('reuse');
    expect(matchActiveJob(selection, { ...selection, imageIndices: [2] })).toBeNull();
  });

  test('历史必须同目录、同选项、清单完整且每个文件仍在，缺章节也重新检查', () => {
    const root = mkdtempSync(join(tmpdir(), 'vdacc-history-'));
    try {
      const path = join(root, 'video.mp4');
      const cover = join(root, 'cover.png');
      writeFileSync(path, '123');
      writeFileSync(cover, 'abc');
      const base = { platform: 'bilibili', sourceId: 'id', requestedFormat: null, actualFormat: 'f',
        bytes: 3, status: 'saved' as const, reason: null };
      const request = { url: 'u', cover: true };
      const done: Job = {
        ...request, id: 'a', formatId: '', status: 'done', path, percent: 100, bytes: 3, total: 3,
        createdAt: 1, finishedAt: Date.now(), artifacts: [
          { ...base, kind: 'video', ext: 'mp4', path }, { ...base, kind: 'cover', ext: 'png', path: cover },
        ],
      };
      expect(reusableHistory(done, request, root)).toBe(true);
      const directRequest = { url: 'https://media.invalid/course-b/video.mp4' };
      const directJob = { ...done, ...directRequest, cover: false, artifacts: [
        { ...done.artifacts![0], platform: 'sniff', sourceId: 'video' },
      ] };
      expect(reusableHistory(directJob, directRequest, root)).toBe(false);
      directJob.artifacts[0].sourceId = sniffSourceId(directRequest.url);
      expect(reusableHistory(directJob, directRequest, root)).toBe(true);
      expect(reusableHistory(done, request, tmpdir())).toBe(false);
      expect(reusableHistory(done, { ...request, subs: true }, root)).toBe(false);
      expect(reusableHistory({ ...done, artifacts: undefined }, request, root)).toBe(false);
      expect(reusableHistory({ ...done, artifacts: done.artifacts!.slice(0, 1) }, request, root)).toBe(false);
      expect(reusableHistory({ ...done, chapters: true, chapterStatus: 'failed' }, { ...request, chapters: true }, root)).toBe(false);
      writeFileSync(cover, 'shortened');
      expect(reusableHistory(done, request, root)).toBe(false);
      rmSync(cover);
      expect(reusableHistory(done, request, root)).toBe(false);

      const zhSrt = join(root, 'sub.zh-CN.srt');
      const zhJson = join(root, 'sub.zh-CN.json');
      const enSrt = join(root, 'sub.en.srt');
      const enJson = join(root, 'sub.en.json');
      for (const f of [zhSrt, zhJson, enSrt, enJson]) writeFileSync(f, 'data');
      const subBase = {
        kind: 'subtitle' as const, platform: 'bilibili', sourceId: 'BV1', requestedFormat: 'subtitle',
        actualFormat: 'subtitle', cid: 111, bytes: 4, status: 'saved' as const, reason: null,
      };
      const subReq = { url: 'u', formatId: 'subtitle', subLangs: ['zh-CN', 'en'], subFormats: ['srt', 'json'] as const, subs: true };
      const subDone: Job = {
        ...subReq, id: 's1', status: 'done', path: zhSrt, percent: 100, bytes: 16, total: 16,
        createdAt: 1, finishedAt: Date.now(), artifacts: [
          { ...subBase, language: 'zh-CN', subtitleFormat: 'srt', ext: 'srt', path: zhSrt },
          { ...subBase, language: 'zh-CN', subtitleFormat: 'json', ext: 'json', path: zhJson },
          { ...subBase, language: 'en', subtitleFormat: 'srt', ext: 'srt', path: enSrt },
          { ...subBase, language: 'en', subtitleFormat: 'json', ext: 'json', path: enJson },
        ],
      };
      expect(reusableHistory(subDone, { ...subReq, subLangs: ['en', 'zh-CN'], subFormats: ['json', 'srt'] }, root)).toBe(true);
      expect(reusableHistory(subDone, { ...subReq, subFormats: ['srt', 'txt', 'json'] }, root)).toBe(false);
      expect(reusableHistory({
        ...subDone,
        artifacts: [...subDone.artifacts!.slice(0, 3), { ...subBase, language: 'en', subtitleFormat: 'json', ext: 'json', path: null, bytes: null, status: 'missing', reason: 'missing' }],
      }, subReq, root)).toBe(false);
      rmSync(enJson);
      expect(reusableHistory(subDone, subReq, root)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
