import { describe, expect, test } from 'bun:test';

import { matchActiveJob } from '../src/core/jobmatch';

const job = (status: string, url = 'u', formatId = 'f') => ({ url, formatId, status });

describe('任务去重判定', () => {
  test('排队中或下载中的同链接同档位算重复', () => {
    const request = { url: 'u', formatId: 'f' };
    expect(matchActiveJob(job('queued'), request)).toBe('reuse');
    expect(matchActiveJob(job('running'), request)).toBe('reuse');
  });

  test('已结束的任务不算重复，允许重新下载', () => {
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
    for (const key of ['subs', 'danmaku', 'cover', 'lyricsOnly', 'lyricsTranslate'] as const) {
      expect(matchActiveJob(active, { ...active, [key]: true })).toBe('conflict');
    }
    expect(matchActiveJob({ ...active, lyricsOnly: true }, {
      url: 'u', formatId: 'other', lyricsOnly: true,
    })).toBe('conflict');
  });
});
