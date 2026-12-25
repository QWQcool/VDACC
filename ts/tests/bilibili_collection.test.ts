import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveBatchSource } from '../src/core/batch_plan';
import { inferWatchTarget } from '../src/core/watchlist';
import { fetchCollection, parseCollectionTarget } from '../src/engines/bilibili_collection';
import { extractMixinKey, signWbiParams } from '../src/engines/bilibili_wbi';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
});

const IMG_KEY = '7cd084941338484aae1ad9425b84077c';
const SUB_KEY = '4932caff0ff746eab6f01bf08b70ac45';
const NAV_OK = {
  code: -101,
  data: {
    wbi_img: {
      img_url: `https://i0.hdslb.com/bfs/wbi/${IMG_KEY}.png`,
      sub_url: `https://i0.hdslb.com/bfs/wbi/${SUB_KEY}.png`,
    },
  },
};

describe('收藏夹/合集链接解析', () => {
  test('favlist?fid= 认成收藏夹', () => {
    expect(parseCollectionTarget('https://space.bilibili.com/123/favlist?fid=456')).toEqual({ kind: 'fav', id: '456' });
  });

  test('media_id= 也认成收藏夹（接口原始参数名）', () => {
    expect(parseCollectionTarget('https://space.bilibili.com/123/favlist?media_id=789')).toEqual({ kind: 'fav', id: '789' });
  });

  test('collectiondetail?sid= 认成合集', () => {
    expect(parseCollectionTarget('https://space.bilibili.com/123/channel/collectiondetail?sid=42'))
      .toEqual({ kind: 'season', id: '42' });
  });

  test('「系列」链接不认（系列与合集是两套 id，硬查可能返回另一个合集）', () => {
    expect(parseCollectionTarget('https://space.bilibili.com/123/channel/seriesdetail?sid=42')).toBeNull();
    // 纯数字 + season 提示仍按合集（显式指定时由用户承担语义）
    expect(parseCollectionTarget('42', 'season')).toEqual({ kind: 'season', id: '42' });
  });

  test('纯数字默认收藏夹，带 season 提示则按合集', () => {
    expect(parseCollectionTarget('100')).toEqual({ kind: 'fav', id: '100' });
    expect(parseCollectionTarget('100', 'season')).toEqual({ kind: 'season', id: '100' });
  });

  test('认不出就返回 null，不瞎猜', () => {
    expect(parseCollectionTarget('https://www.bilibili.com/video/BV1xx')).toBeNull();
    expect(parseCollectionTarget('https://space.bilibili.com/123/dynamic')).toBeNull();
    expect(parseCollectionTarget('https://space.bilibili.com/123/article')).toBeNull();
    expect(parseCollectionTarget('https://space.bilibili.com/123/favlist')).toBeNull();
    expect(parseCollectionTarget('https://space.bilibili.com/123/lists?type=series')).toBeNull();
    expect(parseCollectionTarget('')).toBeNull();
    expect(parseCollectionTarget('not a url')).toBeNull();
  });

  test('UP 主投稿空间与稍后再看链接识别', () => {
    expect(parseCollectionTarget('https://space.bilibili.com/123456')).toEqual({ kind: 'space', id: '123456' });
    expect(parseCollectionTarget('https://space.bilibili.com/123456/video')).toEqual({ kind: 'space', id: '123456' });
    expect(parseCollectionTarget('https://space.bilibili.com/123456/upload/video')).toEqual({ kind: 'space', id: '123456' });
    expect(parseCollectionTarget('https://m.bilibili.com/space/654321')).toEqual({ kind: 'space', id: '654321' });
    expect(parseCollectionTarget('https://m.bilibili.com/space/654321/video')).toEqual({ kind: 'space', id: '654321' });
    expect(parseCollectionTarget('123456', 'space')).toEqual({ kind: 'space', id: '123456' });
    expect(parseCollectionTarget('https://www.bilibili.com/list/watchlater')).toEqual({ kind: 'toview', id: 'self' });
    expect(parseCollectionTarget('https://www.bilibili.com/watchlater/#/list')).toEqual({ kind: 'toview', id: 'self' });
    expect(parseCollectionTarget('toview')).toEqual({ kind: 'toview', id: 'self' });
    expect(parseCollectionTarget('watchlater')).toEqual({ kind: 'toview', id: 'self' });
  });
});

describe('WBI 签名纯函数', () => {
  test('extractMixinKey 与 signWbiParams 正确计算 wts/w_rid 并过滤特殊字符', () => {
    const key = extractMixinKey(NAV_OK.data.wbi_img.img_url, NAV_OK.data.wbi_img.sub_url);
    expect(key).toHaveLength(32);
    const qs = signWbiParams({ mid: '123', note: "a!b'c(d)e*" }, key, 1700000000);
    expect(qs).toContain('mid=123');
    expect(qs).toContain('note=abcde');
    expect(qs).toContain('wts=1700000000');
    const [rawQuery, wRidPart] = qs.split('&w_rid=');
    expect(wRidPart).toBe(createHash('md5').update(rawQuery + key).digest('hex'));
    expect(() => extractMixinKey('https://i0.hdslb.com/short.png', '')).toThrow(/WBI/);
  });
});

describe('收藏夹列表拉取', () => {
  const target = { kind: 'fav' as const, id: '456' };

  test('分页参数进 URL，条目映射正确，失效项保留', async () => {
    let seen = '';
    const deps = {
      cookie: '',
      pageSize: 20,
      fetch: (async (url: string) => {
        seen = String(url);
        return json({
          code: 0,
          data: {
            info: { id: 456, title: '我的收藏', media_count: 41, upper: { name: '收藏夹主人' } },
            medias: [
              { bvid: 'BV1aa', title: '第一个', cover: 'http://i0/x.jpg', duration: 125, attr: 0, upper: { name: 'UP1' } },
              { bvid: '', title: '已失效视频', attr: 9 },
            ],
            has_more: true,
          },
        });
      }) as unknown as typeof fetch,
    };

    const page = await fetchCollection(target, 3, deps);
    expect(seen).toContain('media_id=456');
    expect(seen).toContain('pn=3');
    expect(seen).toContain('ps=20');
    expect(seen).toContain('order=mtime');

    expect(page.title).toBe('我的收藏');
    expect(page.owner).toBe('收藏夹主人');
    expect(page.total).toBe(41);
    expect(page.page).toBe(3);
    expect(page.hasMore).toBe(true);
    expect(page.items[0]).toEqual({
      bvid: 'BV1aa',
      title: '第一个',
      author: 'UP1',
      cover: 'http://i0/x.jpg',
      duration_ms: 125_000,
      url: 'https://www.bilibili.com/video/BV1aa',
      state: 'ok',
    });
    // 失效条目必须留下并标 gone：过滤掉会让用户以为收藏夹少了东西
    expect(page.items[1].state).toBe('gone');
    expect(page.items[1].url).toBe('');
  });

  test('合集走 season_id，并兼容 archives 字段名', async () => {
    let seen = '';
    const page = await fetchCollection({ kind: 'season', id: '42' }, 1, {
      cookie: '',
      fetch: (async (url: string) => {
        seen = String(url);
        return json({
          code: 0,
          data: {
            info: { title: '合集A', media_count: 1 },
            archives: [{ bvid: 'BV1bb', title: '合集里的', duration: 60 }],
            has_more: false,
          },
        });
      }) as unknown as typeof fetch,
    });
    expect(seen).toContain('season_id=42');
    expect(seen).toContain('pn=1');
    expect(page.kind).toBe('season');
    expect(page.items[0].bvid).toBe('BV1bb');
    expect(page.items[0].author).toBe('');
  });

  test('合集：接口忽略 pn/ps，本地切片保证「每批 20 + 加载下一页」', async () => {
    // 真实形状（2026-11-17 实测 season_id=4137556「甜点小剧场」共 163 条）：
    // data = { info: {title, media_count, upper}, medias: [...163] }，**没有 has_more**
    const all = Array.from({ length: 163 }, (_, i) => ({
      bvid: `BV${String(i + 1).padStart(6, '0')}`,
      title: `第 ${i + 1} 个`,
      cover: `http://i0/${i + 1}.jpg`,
      duration: 60,
      upper: { name: '破米库' },
    }));
    let seen = '';
    const deps = {
      cookie: '',
      pageSize: 20,
      fetch: (async (url: string) => {
        seen = String(url);
        // 无论 pn 是多少，服务端都回全量——这就是要本地切片的原因
        return json({
          code: 0,
          data: { info: { season_type: 1, title: '甜点小剧场', media_count: 163, upper: { name: '破米库' } }, medias: all },
        });
      }) as unknown as typeof fetch,
    };

    const first = await fetchCollection({ kind: 'season', id: '4137556' }, 1, deps);
    expect(seen).toContain('season_id=4137556');
    expect(first.kind).toBe('season');
    expect(first.title).toBe('甜点小剧场');
    expect(first.owner).toBe('破米库');
    expect(first.total).toBe(163);
    expect(first.items.length).toBe(20);
    expect(first.items[0].title).toBe('第 1 个');
    expect(first.hasMore).toBe(true);

    const ninth = await fetchCollection({ kind: 'season', id: '4137556' }, 9, deps);
    expect(ninth.items.length).toBe(3);
    expect(ninth.items[0].title).toBe('第 161 个');
    expect(ninth.hasMore).toBe(false);

    // 翻过末页：空页，不报形状错误
    const tenth = await fetchCollection({ kind: 'season', id: '4137556' }, 10, deps);
    expect(tenth.items).toEqual([]);
    expect(tenth.hasMore).toBe(false);
    expect(tenth.total).toBe(163);
  });

  test('合集条目少于一批时不切片，hasMore 为 false', async () => {
    const page = await fetchCollection({ kind: 'season', id: '42' }, 1, {
      cookie: '',
      pageSize: 20,
      fetch: (async () => json({
        code: 0,
        data: { info: { title: '小合集', media_count: 2 }, medias: [{ bvid: 'BV1aa' }, { bvid: 'BV1bb' }] },
      })) as unknown as typeof fetch,
    });
    expect(page.items.map((x) => x.bvid)).toEqual(['BV1aa', 'BV1bb']);
    expect(page.hasMore).toBe(false);
    expect(page.total).toBe(2);
  });

  test('data 为 null（不存在的收藏夹）不能被当成空列表', async () => {
    await expect(fetchCollection(target, 1, {
      cookie: '',
      fetch: (async () => json({ code: 0, message: 'OK', data: null })) as unknown as typeof fetch,
    })).rejects.toThrow(/没认出收藏夹的返回结构/);
  });

  test('翻过末页（medias: null + has_more: false）返回空页，不冒充形状错误', async () => {
    // 实测 2026-11-11，media_id=3473916881 共 6 条：pn=2 回 data 对象 + medias:null + has_more:false
    const page = await fetchCollection(target, 2, {
      cookie: '',
      fetch: (async () => json({
        code: 0,
        data: { info: { title: '我的收藏', media_count: 6 }, medias: null, has_more: false },
      })) as unknown as typeof fetch,
    });
    expect(page.items).toEqual([]);
    expect(page.hasMore).toBe(false);
    expect(page.total).toBe(6);
    expect(page.title).toBe('我的收藏');
    expect(page.page).toBe(2);
  });

  test('未登录时给 need_login，而不是空列表', async () => {
    await expect(fetchCollection(target, 1, {
      cookie: '',
      fetch: (async () => json({ code: -101, message: '账号未登录' })) as unknown as typeof fetch,
    })).rejects.toThrow(/需要登录/);
  });

  test('私密收藏夹报权限，而不是内部错误', async () => {
    await expect(fetchCollection(target, 1, {
      cookie: '',
      fetch: (async () => json({ code: -403, message: '访问权限不足' })) as unknown as typeof fetch,
    })).rejects.toThrow(/私密/);
  });

  test('结构里既没有 medias 也没有 archives 时报结构错误', async () => {
    await expect(fetchCollection(target, 1, {
      cookie: '',
      fetch: (async () => json({ code: 0, data: { info: { title: 'x' } } })) as unknown as typeof fetch,
    })).rejects.toThrow(/没认出收藏夹的返回结构/);
  });
});

describe('UP 主投稿列表（WBI）与稍后再看（toview）', () => {
  test('UP 主投稿先拉 nav 再带 w_rid/wts/Referer 请求 arc/search，解析 length 与协议相对封面', async () => {
    const calls: Array<{ url: string; referer: string | null }> = [];
    const page = await fetchCollection({ kind: 'space', id: '123456' }, 2, {
      cookie: 'SESSDATA=ok',
      pageSize: 20,
      fetch: (async (url: string, init?: RequestInit) => {
        const href = String(url);
        calls.push({ url: href, referer: new Headers(init?.headers).get('referer') });
        if (href.includes('/x/web-interface/nav')) return json(NAV_OK);
        return json({
          code: 0,
          data: {
            list: {
              vlist: [
                { bvid: 'BV1space0001', title: '视频A', author: 'UP甲', pic: '//i0.hdslb.com/a.jpg', length: '03:45' },
                { bvid: 'BV1space0002', title: '视频B', author: 'UP甲', pic: 'https://i0.hdslb.com/b.jpg', length: '1:02:03' },
              ],
            },
            page: { count: 45, pn: 2, ps: 20 },
          },
        });
      }) as unknown as typeof fetch,
    });

    expect(calls).toHaveLength(2);
    expect(calls[0].url).toContain('/x/web-interface/nav');
    expect(calls[1].url).toContain('/x/space/wbi/arc/search?');
    expect(calls[1].url).toContain('mid=123456');
    expect(calls[1].url).toContain('pn=2');
    expect(calls[1].url).toContain('w_rid=');
    expect(calls[1].url).toContain('wts=');
    expect(calls[1].referer).toBe('https://space.bilibili.com/123456/video');
    expect(page.source).toBe('bilibili-space');
    expect(page.title).toBe('UP甲 的投稿');
    expect(page.owner).toBe('UP甲');
    expect(page.total).toBe(45);
    expect(page.hasMore).toBe(true);
    expect(page.items[0].cover).toBe('https://i0.hdslb.com/a.jpg');
    expect(page.items[0].duration_ms).toBe(225_000);
    expect(page.items[1].duration_ms).toBe(3_723_000);
  });

  test('UP 主投稿如实报告风控（-352/-412/-799/HTTP 412）、-404、WBI 缺字段与结构错误', async () => {
    const key = extractMixinKey(NAV_OK.data.wbi_img.img_url, NAV_OK.data.wbi_img.sub_url);
    for (const code of [-352, -412, -799]) {
      await expect(fetchCollection({ kind: 'space', id: '9' }, 1, {
        cookie: '', wbiKey: key,
        fetch: (async () => json({ code, message: 'blocked' })) as unknown as typeof fetch,
      })).rejects.toMatchObject({ code: 'risk_control' });
    }
    await expect(fetchCollection({ kind: 'space', id: '9' }, 1, {
      cookie: '', wbiKey: key,
      fetch: (async () => json({}, 412)) as unknown as typeof fetch,
    })).rejects.toMatchObject({ code: 'risk_control' });
    await expect(fetchCollection({ kind: 'space', id: '9' }, 1, {
      cookie: '', wbiKey: key,
      fetch: (async () => json({ code: -404, message: 'nothing' })) as unknown as typeof fetch,
    })).rejects.toMatchObject({ code: 'not_found' });
    await expect(fetchCollection({ kind: 'space', id: '9' }, 1, {
      cookie: '',
      fetch: (async () => json({ code: 0, data: {} })) as unknown as typeof fetch,
    })).rejects.toMatchObject({ code: 'wbi_failed' });
    await expect(fetchCollection({ kind: 'space', id: '9' }, 1, {
      cookie: '', wbiKey: key,
      fetch: (async () => json({ code: 0, data: { list: {} } })) as unknown as typeof fetch,
    })).rejects.toMatchObject({ code: 'collection_shape' });
  });

  test('稍后再看（toview）支持本地分页切片、状态映射、空队列与 -101 登录提示', async () => {
    const rawList = Array.from({ length: 22 }, (_, i) => ({
      bvid: `BV1tv${String(i + 1).padStart(6, '0')}`,
      title: `稍看 ${i + 1}`,
      owner: { name: 'UP乙' },
      pic: '//i0.hdslb.com/tv.jpg',
      duration: 90,
      state: i === 20 ? -100 : (i === 1 ? 1 : 0),
    }));
    const doFetch = (async (url: string) => {
      expect(String(url)).toContain('/x/v2/history/toview/web');
      return json({ code: 0, data: { count: 22, list: rawList } });
    }) as unknown as typeof fetch;

    const p1 = await fetchCollection({ kind: 'toview', id: 'self' }, 1, { cookie: 'SESSDATA=ok', fetch: doFetch });
    expect(p1.source).toBe('bilibili-toview');
    expect(p1.title).toBe('稍后再看');
    expect(p1.items).toHaveLength(20);
    expect(p1.items[1].state).toBe('ok');
    expect(p1.items[0].cover).toBe('https://i0.hdslb.com/tv.jpg');
    expect(p1.hasMore).toBe(true);

    const p2 = await fetchCollection({ kind: 'toview', id: 'self' }, 2, { cookie: 'SESSDATA=ok', fetch: doFetch });
    expect(p2.items).toHaveLength(2);
    expect(p2.items[0].state).toBe('gone');
    expect(p2.hasMore).toBe(false);

    const empty = await fetchCollection({ kind: 'toview', id: 'self' }, 1, {
      cookie: 'SESSDATA=ok',
      fetch: (async () => json({ code: 0, data: { count: 0, list: null } })) as unknown as typeof fetch,
    });
    expect(empty.items).toEqual([]);
    expect(empty.total).toBe(0);
    expect(empty.hasMore).toBe(false);

    await expect(fetchCollection({ kind: 'toview', id: 'self' }, 1, {
      cookie: '',
      fetch: (async () => json({ code: -101, message: '账号未登录' })) as unknown as typeof fetch,
    })).rejects.toMatchObject({ code: 'need_login' });
  });

  test('batch_plan 与 watchlist 均识别 UP 主投稿与稍后再看', async () => {
    expect(inferWatchTarget('https://space.bilibili.com/123456/video').kind).toBe('collection');
    expect(inferWatchTarget('https://www.bilibili.com/list/watchlater').kind).toBe('collection');

    const realFetch = globalThis.fetch;
    const origAuth = process.env.VDL_AUTH_DIR;
    const root = mkdtempSync(join(tmpdir(), 'vdacc-bili-c1-'));
    process.env.VDL_AUTH_DIR = join(root, 'auth');
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const href = String(input);
        if (href.includes('/x/web-interface/nav')) return json(NAV_OK);
        if (href.includes('/x/space/wbi/arc/search')) {
          return json({
            code: 0,
            data: {
              list: {
                vlist: [{ bvid: 'BV1up0000001', title: '投稿1', author: 'UP丙', length: '01:30' }],
              },
              page: { count: 1, pn: 1, ps: 20 },
            },
          });
        }
        return json({
          code: 0,
          data: {
            count: 1,
            list: [{ bvid: 'BV1wl0000001', title: '稍看1', owner: { name: 'UP丁' }, duration: 60, state: 0 }],
          },
        });
      }) as typeof fetch;

      const spacePreview = await resolveBatchSource({ url: 'https://space.bilibili.com/123456/video' }, 'preview');
      expect(spacePreview.kind).toBe('collection');
      expect(spacePreview.title).toBe('UP丙 的投稿');
      expect(spacePreview.items[0].sourceId).toBe('BV1up0000001');

      const tvPreview = await resolveBatchSource({ url: 'https://www.bilibili.com/list/watchlater' }, 'preview');
      expect(tvPreview.kind).toBe('collection');
      expect(tvPreview.title).toBe('稍后再看');
      expect(tvPreview.items[0].sourceId).toBe('BV1wl0000001');
    } finally {
      globalThis.fetch = realFetch;
      if (origAuth === undefined) delete process.env.VDL_AUTH_DIR; else process.env.VDL_AUTH_DIR = origAuth;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
