import { afterEach, expect, test } from 'bun:test';
import { platformOf } from '../src/core/platform';
import { extractId } from '../src/engines/netease';
import { parseSongmid } from '../src/engines/qq';
import { parseRid } from '../src/engines/kuwo';
import { parseHash } from '../src/engines/kugou';
import { searchMusic } from '../src/engines/music_search';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

test('四站按各自页码搜索，候选能交回原解析器，目录标记和实际权限分开', async () => {
  const query = '歌手 & A+B / 现场';
  const hash = 'ABCDEF0123456789'.repeat(2);
  const params = new Map<string, URLSearchParams>();
  const headers: Headers[] = [];
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    params.set(url.host, url.searchParams);
    headers.push(new Headers(init?.headers));
    switch (url.host) {
      case 'music.163.com':
        return Response.json({ code: 200, result: { songCount: 8, songs: [
          { id: 12345, name: '歌名 Live', ar: [{ name: '甲' }, { name: '乙' }], al: { name: '专辑' }, dt: 235678, version: 12, fee: 1 },
          { id: 12346, name: '歌名', version: 7 },
        ] } });
      case 'c.y.qq.com':
        return Response.json({ code: 0, data: { song: { totalnum: 4, list: [
          { songmid: '001zMQr71F1Qo8', songname: '歌名 (Live)', singer: [{ name: '乙' }], interval: 200,
            preview: { trybegin: 0, tryend: 30000, trysize: 123 }, pay: { paydownload: 1 } },
        ] } } });
      case 'search.kuwo.cn':
        return Response.json({ TOTAL: '4', abslist: [
          { MUSICRID: 'MUSIC_3456', SONGNAME: '歌名&nbsp;（伴奏版）', ARTIST: '甲&amp;乙', DURATION: '190' },
        ] });
      case 'mobiles.kugou.com':
        return Response.json({ status: 1, data: { total: 9, info: [
          { hash, songname: '歌名', singername: '乙', pay_type: 0, duration: 181 },
          { hash: hash.toLowerCase(), songname: '重复项' },
        ] } });
      default: throw new Error('unexpected endpoint');
    }
  }) as typeof fetch;
  const result = await searchMusic({ query, page: 2, pageSize: 2 });
  expect(result.ok).toBe(true);
  expect(headers.every(h => !h.has('cookie') && !h.has('authorization'))).toBe(true);
  const check = (host: string, expected: Record<string, string>) =>
    expect(Object.fromEntries(params.get(host)!)).toMatchObject(expected);
  check('music.163.com', { s: query, offset: '2', limit: '2' });
  check('c.y.qq.com', { w: query, p: '2', n: '2' });
  check('search.kuwo.cn', { all: query, pn: '1', rn: '2', mobi: '1' });
  check('mobiles.kugou.com', { keyword: query, page: '2', pagesize: '2' });

  const [netease, qq, kuwo, kugou] = result.groups;
  expect(result.groups.map(group => group.nextPage)).toEqual([3, null, null, 3]);
  expect(netease.tracks[0]).toMatchObject({ artist: '甲 / 乙', album: '专辑', version: 'Live', duration_ms: 235678, rightsHint: 'subscription' });
  expect(netease.tracks[1]).toMatchObject({ version: null, artist: null, album: null, duration_ms: null });
  expect(qq.tracks[0]).toMatchObject({ version: 'Live', duration_ms: 200000, previewHint: 'clip_listed', rightsHint: 'paid_download' });
  expect(kuwo.tracks[0]).toMatchObject({ title: '歌名 （伴奏版）', artist: '甲&乙', duration_ms: 190000, version: '伴奏版' });
  expect(kugou.dropped).toBe(1);
  expect(kugou.tracks[0]).toMatchObject({ id: hash.toLowerCase(), previewHint: null, rightsHint: null });
  const parse = { netease: extractId, qq: parseSongmid, kuwo: parseRid, kugou: parseHash };
  for (const group of result.groups) {
    for (const track of group.tracks) {
      expect(platformOf(track.url)).toBe(group.platform);
      expect(parse[group.platform](track.url)).toBe(track.id);
    }
  }
});

test('区分空结果、接口异常和全部失败，保留每站错误', async () => {
  globalThis.fetch = (async (input) => {
    const host = new URL(String(input)).host;
    if (host === 'music.163.com') return Response.json({ code: 200, result: { songCount: 0 } });
    if (host === 'search.kuwo.cn') return new Response('<html>');
    if (host === 'c.y.qq.com') return Response.json({ code: 0, data: { song: { list: [{ songname: '缺少 ID' }] } } });
    return new Response('', { status: 503 });
  }) as typeof fetch;
  const mixed = await searchMusic({ query: '歌名' });
  expect(mixed.ok).toBe(true);
  expect(mixed.groups[0]).toMatchObject({ total: 0, tracks: [], nextPage: null, error: null });
  expect(mixed.groups.map(group => group.error?.code)).toEqual([undefined, 'bad_json', 'bad_json', 'network']);
  const failed = await searchMusic({ query: '歌名', platform: 'kugou' });
  expect(failed.ok).toBe(false);
  expect(failed.error?.code).toBe('search_failed');
  expect(failed.groups).toHaveLength(1);
  expect(failed.groups[0].error?.message).toContain('503');
});

test('空关键词、未知平台和越界分页在发请求前拒绝', async () => {
  for (const input of [{ query: ' ' }, { query: 'a'.repeat(121) }, { platform: 'other' }, { page: 0 },
    { page: 1.5 }, { pageSize: '2' }, { pageSize: 21 }]) {
    await expect(searchMusic({ query: '曲名', ...input })).rejects.toMatchObject({ code: 'bad_input' });
  }
});
