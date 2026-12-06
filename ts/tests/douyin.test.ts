import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildArtifacts } from '../src/core/artifacts';
import { GalleryImageError } from '../src/core/gallery';
import { runOperation } from '../src/core/operation';
import { retryPicture } from '../src/core/shop_selection';
import {
  buildDouyinImageProbe, extractDouyinImages, extractDouyinMusic,
  getDouyin, isBlockedResponse, isImageOnly, probeDouyin,
} from '../src/engines/douyin';
import { summarizeProbe } from '../src/mcp';

describe('抖音风控响应识别', () => {
  test('HTTP 403 一律算拦截', () => {
    expect(isBlockedResponse(403, '')).toBe(true);
    expect(isBlockedResponse(403, 'anything')).toBe(true);
  });

  test('200 但 body 为空算拦截', () => {
    // 2026-10-26 实测：Argus 会回 200 + 空 body，旧代码直接落到 bad_json
    expect(isBlockedResponse(200, '')).toBe(true);
    expect(isBlockedResponse(200, '   \n\t ')).toBe(true);
  });

  test('body 里出现 Argus / Uifid Not Found 算拦截', () => {
    expect(isBlockedResponse(200, 'Blocked by ArgusSecurityPlugin Uifid Not Found')).toBe(true);
    expect(isBlockedResponse(400, '{"msg":"Uifid Not Found"}')).toBe(true);
  });

  test('正常 JSON 不算拦截', () => {
    const ok = JSON.stringify({ aweme_detail: { aweme_id: '1', video: {} } });
    expect(isBlockedResponse(200, ok)).toBe(false);
  });

  test('其它 HTTP 错误不算拦截，交给上层按状态码报错', () => {
    expect(isBlockedResponse(500, '<html>internal error</html>')).toBe(false);
    expect(isBlockedResponse(404, 'not found')).toBe(false);
  });
});

describe('抖音图文作品识别', () => {
  test('有图且没有可播视频流 → 图文', () => {
    expect(isImageOnly({ images: [{ url_list: ['http://a/1.jpg'] }, { url_list: ['http://a/2.jpg'] }] })).toBe(true);
    expect(isImageOnly({ images: [{ url_list: [] }], video: { play_addr: { url_list: [] } } })).toBe(true);
  });

  test('有图但 video 带 play_addr → 按视频处理，不误杀', () => {
    expect(isImageOnly({
      images: [{ url_list: ['http://a/1.jpg'] }],
      video: { play_addr: { url_list: ['http://v/1.mp4'] } },
    })).toBe(false);
  });

  test('普通视频与空对象都不算图文', () => {
    expect(isImageOnly({ video: { play_addr: { url_list: ['http://v/1.mp4'] } } })).toBe(false);
    expect(isImageOnly({})).toBe(false);
    expect(isImageOnly(null)).toBe(false);
  });
});

const PNG = Buffer.concat([
  Buffer.from('89504e470d0a1a0a', 'hex'),
  Buffer.from('0000000d', 'hex'), Buffer.from('IHDR'), Buffer.alloc(17),
  Buffer.from('IDAT'), Buffer.alloc(16, 1),
  Buffer.from('0000000049454e44ae426082', 'hex'),
]);
const JPG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
  Buffer.from('JFIF\0'), Buffer.from([0xff, 0xda, 0x01, 0x02, 0x03, 0xff, 0xd9]),
]);
const MP3 = Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), Buffer.alloc(2048, 0x55)]);

describe('抖音图文探测纯函数', () => {
  test('优先标准 jpg/webp/png 胜过 heic，并按 uri 生成不受签名参数影响的稳定 imageKey', () => {
    const a = extractDouyinImages({
      images: [
        {
          uri: 'tos-cn-i-0813/img-one',
          width: 1080, height: 1440,
          url_list: [
            'https://p3.douyinpic.com/img-one~tplv-noop.heic?x-expires=100',
            'https://p26.douyinpic.com/img-one~tplv-noop.jpeg?x-expires=100',
          ],
          download_url_list: ['https://p9.douyinpic.com/img-one~tplv-noop.webp?x-expires=100'],
        },
      ],
    });
    const b = extractDouyinImages({
      images: [
        {
          uri: 'tos-cn-i-0813/img-one',
          url_list: ['https://p99.douyinpic.com/img-one~tplv-noop.jpeg?x-expires=999'],
        },
      ],
    });
    expect(a).toHaveLength(1);
    expect(a[0].urls[0]).toContain('.jpeg');
    expect(a[0].urls.at(-1)).toContain('.heic');
    expect(a[0].imageKey).toMatch(/^[0-9a-f]{64}$/);
    expect(a[0].imageKey).toBe(b[0].imageKey);
  });

  test('提取可选背景配乐与时长（秒转毫秒）', () => {
    const m = extractDouyinMusic({
      music: {
        title: '夏日微风',
        duration: 28,
        play_url: { url_list: ['https://sf3.music.com/track.m4a?a=1'] },
      },
    });
    expect(m).toEqual({
      urls: ['https://sf3.music.com/track.m4a?a=1'],
      ext: 'm4a',
      title: '夏日微风',
      durationMs: 28000,
    });
    expect(extractDouyinMusic({})).toBeNull();
  });

  test('buildDouyinImageProbe 构造档位、缩略图与 MCP 摘要；空图集报 no_stream', async () => {
    const probe = await runOperation(async () => buildDouyinImageProbe('7601899463951770978', {
      desc: '城市漫步随拍',
      author: { nickname: '摄影师甲' },
      images: [
        { uri: 'tos/a', width: 1080, height: 1440, url_list: ['https://cdn.example/1.jpg'] },
        { uri: 'tos/b', width: 1080, height: 1440, url_list: ['https://cdn.example/2.webp'] },
      ],
      music: { title: '晚风', duration: 15, play_url: { url_list: ['https://cdn.example/bgm.mp3'] } },
    }));
    expect(probe.ok).toBe(true);
    expect(probe.media?.source_url).toBe('https://www.douyin.com/note/7601899463951770978');
    expect(probe.media?.images).toEqual(['https://cdn.example/1.jpg', 'https://cdn.example/2.webp']);
    expect(Object.keys(probe.media?.imageKeys || {})).toEqual(['image:1', 'image:2']);
    expect(probe.formats.map((f) => f.id)).toEqual(['images', 'audio']);
    expect(probe.formats[0].recommended).toBe(true);

    const summary = summarizeProbe(probe);
    expect(summary.imageCount).toBe(2);
    expect('detailCount' in summary).toBe(false);
    expect(summary.imageKeys).toEqual(probe.media?.imageKeys);

    expect(() => buildDouyinImageProbe('7601899463951770978', { images: [{ url_list: [] }] }))
      .toThrow('没有可下载的图片地址');
  });
});

describe('抖音普通图文离线端到端下载', () => {
  const realFetch = globalThis.fetch;
  const origLocalAppData = process.env.LOCALAPPDATA;
  const origStore = process.env.VDL_STORE;
  let root = '';
  let server: ReturnType<typeof Bun.serve>;
  let base = '';
  let hits: string[] = [];
  let handler: (path: string) => Response | Promise<Response> = () => new Response(PNG);
  let detailPayload: any = null;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'vdacc-dy-gallery-'));
    process.env.LOCALAPPDATA = join(root, 'appdata');
    process.env.VDL_STORE = join(root, 'jobs.json');
    hits = [];
    server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        hits.push(path);
        return handler(path);
      },
    });
    base = `http://127.0.0.1:${server.port}`;
    detailPayload = {
      aweme_detail: {
        aweme_id: '7601899463951770978',
        desc: '周末公园图文',
        author: { nickname: '测试作者' },
        images: [
          {
            uri: 'tos-cn/p1', width: 1080, height: 1440,
            // 第一个候选故意报错，验证自动回退第二个候选地址
            url_list: [`${base}/p1-bad.jpg`, `${base}/p1.png`],
          },
          {
            uri: 'tos-cn/p2', width: 1080, height: 1440,
            url_list: [`${base}/p2.jpg`],
          },
        ],
        music: {
          title: '轻音乐',
          duration: 20,
          play_url: { url_list: [`${base}/bgm.mp3`] },
        },
        video: { play_addr: { url_list: [] } },
      },
    };
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/ttwid/register')) {
        return new Response('{}', {
          status: 200,
          headers: { 'set-cookie': 'ttwid=mock_ttwid; Path=/' },
        });
      }
      if (url === 'https://www.douyin.com/') {
        return new Response('<html></html>', {
          status: 200,
          headers: { 'x-tt-trace-host': 'mock_uifid_trace' },
        });
      }
      if (url.includes('/aweme/v1/web/aweme/detail/')) {
        return new Response(JSON.stringify(detailPayload), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return realFetch(input, init);
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    if (origLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = origLocalAppData;
    if (origStore === undefined) delete process.env.VDL_STORE;
    else process.env.VDL_STORE = origStore;
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  });

  test('全量下载图文支持候选 CDN 回退，二次执行零请求复用', async () => {
    handler = (path) => {
      if (path === '/p1-bad.jpg') return new Response('err', { status: 500 });
      if (path === '/p1.png') return new Response(PNG);
      return new Response(JPG);
    };
    const outDir = join(root, 'out');
    const first = await getDouyin('7601899463951770978', null, outDir) as any;
    expect(first.skipped).toBe(false);
    expect(first.imageFiles).toHaveLength(2);
    expect(first.detailImageFiles).toEqual([]);
    expect(first.imageBytes).toBe(PNG.length + JPG.length);
    expect(readFileSync(first.imageFiles[0])).toEqual(PNG);
    expect(readFileSync(first.imageFiles[1])).toEqual(JPG);
    expect(hits).toEqual(['/p1-bad.jpg', '/p1.png', '/p2.jpg']);

    const artifacts = buildArtifacts(first, null, {});
    expect(artifacts).toMatchObject([
      { kind: 'image', platform: 'douyin', sourceId: '7601899463951770978', actualFormat: 'images', status: 'saved', index: 1, ext: 'png' },
      { kind: 'image', platform: 'douyin', sourceId: '7601899463951770978', actualFormat: 'images', status: 'saved', index: 2, ext: 'jpg' },
    ]);

    const second = await getDouyin('7601899463951770978', 'images', outDir) as any;
    expect(second.skipped).toBe(true);
    expect(second.imageFiles).toEqual(first.imageFiles);
    expect(hits).toEqual(['/p1-bad.jpg', '/p1.png', '/p2.jpg']);
  });

  test('按序号选图保留原序号，且 imageKeys 不匹配时拒绝写盘', async () => {
    handler = (path) => new Response(path === '/p2.jpg' ? JPG : PNG);
    const outDir = join(root, 'out');
    const probe = await probeDouyin('https://www.douyin.com/note/7601899463951770978');
    const badKeys = { 'image:2': '0'.repeat(64) };
    await expect(getDouyin('7601899463951770978', 'images', outDir, {
      imageIndices: [2], imageKeys: badKeys,
    })).rejects.toMatchObject({ code: 'identity_mismatch' });
    expect(existsSync(outDir)).toBe(false);

    const res = await getDouyin('7601899463951770978', 'images', outDir, {
      imageIndices: [2], imageKeys: probe.media!.imageKeys,
    }) as any;
    expect(res.imageFiles).toHaveLength(1);
    expect(res.imageFiles[0]).toMatch(/02\.jpg$/);
    expect(hits).toEqual(['/p2.jpg']);
  });

  test('单张失败抛 GalleryImageError，经 retryPicture 只补失败图', async () => {
    let failSecond = true;
    handler = (path) => {
      if (path === '/p1-bad.jpg') return new Response(PNG);
      if (path === '/p2.jpg' && failSecond) return new Response('oops', { status: 502 });
      return new Response(JPG);
    };
    const outDir = join(root, 'out');
    let caught: GalleryImageError | null = null;
    try {
      await getDouyin('7601899463951770978', 'images', outDir);
    } catch (err) {
      caught = err as GalleryImageError;
    }
    expect(caught).toBeInstanceOf(GalleryImageError);
    const partialArtifacts = buildArtifacts(caught!.result, 'images', {});
    expect(partialArtifacts).toMatchObject([
      { kind: 'image', index: 1, status: 'saved', actualFormat: 'images' },
      { kind: 'image', index: 2, status: 'missing', actualFormat: 'images', code: 'http_502' },
    ]);

    const retryReq = retryPicture({
      id: 'job1', url: 'https://www.douyin.com/note/7601899463951770978',
      formatId: 'images', status: 'failed', percent: 50, bytes: PNG.length, total: 0,
      createdAt: Date.now(), artifacts: partialArtifacts,
    }, 'image', 2);
    expect(retryReq.formatId).toBe('images');
    expect(retryReq.imageIndices).toEqual([2]);

    failSecond = false;
    const fixed = await getDouyin(retryReq.url, retryReq.formatId, outDir, {
      imageIndices: retryReq.imageIndices, imageKeys: retryReq.imageKeys,
    }) as any;
    expect(fixed.imageFiles).toHaveLength(1);
    expect(fixed.imageFiles[0]).toMatch(/02\.jpg$/);
    expect(hits).toEqual(['/p1-bad.jpg', '/p2.jpg', '/p2.jpg']);
  });

  test('支持单下配乐音频，或同时下选中图片 + 配乐音频', async () => {
    handler = (path) => {
      if (path === '/bgm.mp3') return new Response(MP3);
      if (path === '/p1-bad.jpg') return new Response(PNG);
      return new Response(JPG);
    };
    const outDir = join(root, 'out');
    const audioOnly = await getDouyin('7601899463951770978', 'audio', outDir) as any;
    expect(audioOnly.path).toMatch(/audio\.mp3$/);
    expect(audioOnly.bytes).toBe(MP3.length);
    expect(audioOnly.imageFiles).toBeUndefined();

    const both = await getDouyin('7601899463951770978', 'audio', outDir, { imageIndices: [1] }) as any;
    expect(both.path).toMatch(/audio\.mp3$/);
    expect(both.bytes).toBe(MP3.length);
    expect(both.imageFiles).toHaveLength(1);
    expect(both.imageBytes).toBe(PNG.length);
    const artifacts = buildArtifacts(both, 'audio', { imageIndices: [1] });
    expect(artifacts).toMatchObject([
      { kind: 'audio', actualFormat: 'audio', status: 'saved', ext: 'mp3' },
      { kind: 'image', actualFormat: 'images', status: 'saved', index: 1, ext: 'png' },
    ]);
  });

  test('错误边界：图文拒绝详情图/无效档位，普通视频拒绝选图', async () => {
    const outDir = join(root, 'out');
    await expect(getDouyin('7601899463951770978', 'images', outDir, { detailIndices: [1] }))
      .rejects.toMatchObject({ code: 'bad_input' });
    await expect(getDouyin('7601899463951770978', 'normal_1080_0', outDir))
      .rejects.toMatchObject({ code: 'bad_input' });

    detailPayload = {
      aweme_detail: {
        aweme_id: '7601899463951770978',
        desc: '普通视频',
        video: {
          bit_rate: [{ bit_rate: 1000, gear_name: 'normal_1080_0', play_addr: { url_list: [`${base}/v.mp4`], width: 1080, height: 1920 } }],
          play_addr: { url_list: [`${base}/v.mp4`] },
        },
      },
    };
    await expect(getDouyin('7601899463951770978', null, outDir, { imageIndices: [1] }))
      .rejects.toMatchObject({ code: 'bad_input' });
  });
});
