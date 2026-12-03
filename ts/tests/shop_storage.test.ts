import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runOperation } from '../src/core/operation';
import { saveShopMedia, type ShopInfo } from '../src/engines/douyin_shop';
import { buildArtifacts } from '../src/core/artifacts';

describe('商城图片逐张续传', () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
  let root: string;
  let server: ReturnType<typeof Bun.serve>;

  // 从已解析的素材清单开始，用本地 HTTP 精确记录重试请求，避免依赖浏览器或外站。
  function fixture(response: (path: string) => Response | Promise<Response>) {
    root = mkdtempSync(join(tmpdir(), 'vdacc-shop-'));
    const hits: string[] = [];
    server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) {
      const path = new URL(req.url).pathname;
      hits.push(path);
      return response(path);
    } });
    const base = 'http://127.0.0.1:' + server.port;
    const info: ShopInfo = {
      title: '商品', productId: '123456', shopName: '', sourceUrl: base, video: null,
      images: [base + '/1', base + '/2'], detailImages: [base + '/3'],
    };
    return { info, hits, base };
  }

  afterEach(() => {
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  });

  test('第 2 张失败后只补缺图；两组图片的路径、字节不计旧文件，损坏后单独修复', async () => {
    let fail = true;
    const { info, hits } = fixture(path => path === '/2' && fail
      ? new Response('稍后重试', { status: 503 }) : new Response(path === '/3' ? gif : png));
    await expect(saveShopMedia(info, null, root)).rejects.toMatchObject({ code: 'http_503' });
    const dir = join(root, info.title);
    const images = join(dir, 'images');
    expect(readdirSync(images)).toEqual(['01.png']);
    writeFileSync(join(images, '09.png'), png);
    writeFileSync(join(images, '02.png.part'), '未完成');
    fail = false;
    const done = await saveShopMedia(info, null, root);
    expect(hits).toEqual(['/1', '/2', '/2', '/3']);
    expect(done).toMatchObject({
      path: dir, skipped: false, bytes: png.length * 2 + gif.length, imageBytes: png.length * 2 + gif.length,
      imageFiles: [join(images, '01.png'), join(images, '02.png')],
      detailImageFiles: [join(dir, 'detail', '01.gif')],
    });
    expect((await saveShopMedia(info, null, root)).skipped).toBe(true);
    writeFileSync(done.imageFiles[0], Buffer.alloc(png.length));
    rmSync(done.detailImageFiles[0]);
    const repaired = await saveShopMedia(info, null, root);
    expect(hits).toEqual(['/1', '/2', '/2', '/3', '/1', '/3']);
    expect(repaired.skipped).toBe(false);
    expect(readFileSync(done.imageFiles[0])).toEqual(png);
    expect(readFileSync(done.detailImageFiles[0])).toEqual(gif);
  });

  test('错误页、截断和局部响应不发布；旧目录中同名文件仍可读', async () => {
    let payload = new Response('<html>error</html>', { headers: { 'content-type': 'image/png' } });
    const { info } = fixture(() => payload);
    const folder = join(root, info.title, 'detail');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, '01.png'), 'legacy');
    const get = () => saveShopMedia(info, 'shop-detail', root);
    await expect(get()).rejects.toMatchObject({ code: 'bad_payload' });
    payload = new Response(png.subarray(0, -4));
    await expect(get()).rejects.toMatchObject({ code: 'bad_payload' });
    payload = new Response(png, { status: 206 });
    await expect(get()).rejects.toMatchObject({ code: 'bad_payload' });
    expect(readdirSync(folder)).toEqual(['01.png']);
    payload = new Response(png);
    const result = await get();
    expect(result.imageFiles).toEqual([]);
    expect(readFileSync(result.detailImageFiles[0])).toEqual(png);
    expect(readFileSync(join(folder, '01.png'), 'utf8')).toBe('legacy');
  });

  test('下载详情时若已落盘的主图被移走，不能报告完成；重试只补这一张', async () => {
    let removeFirst = true;
    const { info, hits } = fixture(path => {
      if (path === '/3' && removeFirst) rmSync(join(root, '商品', 'images', '01.png'));
      return new Response(png);
    });
    await expect(saveShopMedia(info, null, root)).rejects.toMatchObject({ code: 'bad_payload' });
    removeFirst = false;
    expect((await saveShopMedia(info, null, root)).imageBytes).toBe(3 * png.length);
    expect(hits).toEqual(['/1', '/2', '/3', '/1']);
  });

  test('取消后复用已提交图片，换序不把旧序号误报为新素材', async () => {
    const { info, hits } = fixture(path => new Response(path === '/1' ? png : gif));
    let cancelled = false;
    await expect(runOperation(() => saveShopMedia(info, 'shop-images', root), {
      progress: () => { cancelled = true; }, cancelled: () => cancelled,
    })).rejects.toThrow('已取消');
    await saveShopMedia(info, 'shop-images', root);
    expect(hits).toEqual(['/1', '/2']);
    const reordered = await saveShopMedia({ ...info, images: [info.images[1]] }, 'shop-images', root);
    expect(reordered.imageFiles).toHaveLength(1);
    expect(readFileSync(reordered.imageFiles[0])).toEqual(gif);
    expect(reordered.bytes).toBe(gif.length);
  });

  test('并发重试只取一份，同名商品分目录；主视频大小和图片大小分别可核对', async () => {
    const video = Buffer.alloc(12 * 1024);
    const { info, hits, base } = fixture(async path => {
      await Bun.sleep(10);
      return new Response(path === '/video' ? video : png);
    });
    info.video = { url: base + '/video', cover: '', width: 0, height: 0 };
    const both = await Promise.all([saveShopMedia(info, null, root), saveShopMedia(info, null, root)]);
    expect(both.map(x => x.skipped).sort()).toEqual([false, true]);
    expect(hits).toEqual(['/video', '/1', '/2', '/3']);
    expect(both[0].bytes).toBe(video.length);
    expect(both[0].imageBytes).toBe(3 * png.length);
    expect(both[0].imageFiles).toEqual(both[1].imageFiles);
    expect(buildArtifacts(both[0], null, {})).toMatchObject([
      { kind: 'video', actualFormat: 'shop-video', bytes: video.length, sourceId: info.productId },
      { kind: 'image', actualFormat: 'shop-images', path: both[0].imageFiles[0], bytes: png.length },
      { kind: 'image', path: both[0].imageFiles[1] },
      { kind: 'detail_image', actualFormat: 'shop-detail', path: both[0].detailImageFiles[0] },
    ]);
    const other = await saveShopMedia({ ...info, productId: '654321' }, 'shop-detail', root);
    expect(other.detailImageFiles).not.toEqual(both[0].detailImageFiles);
    expect(buildArtifacts(other, 'shop-detail', {})).toMatchObject([
      { kind: 'detail_image', sourceId: '654321', requestedFormat: 'shop-detail', ext: 'png' },
    ]);
    expect(readFileSync(other.detailImageFiles[0])).toEqual(png);
  });
});
