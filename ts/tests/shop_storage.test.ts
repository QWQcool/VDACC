import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runOperation } from '../src/core/operation';
import { saveShopMedia, shopMedia, ShopImageError, type ShopInfo } from '../src/engines/douyin_shop';
import { retryPicture } from '../src/core/shop_selection';
import { handleRpc, httpCaller, makeWaiter } from '../src/mcp';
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
    expect(hits).toEqual(['/1', '/2', '/3', '/2']);
    expect(done).toMatchObject({
      path: dir, skipped: false, bytes: png.length * 2 + gif.length, imageBytes: png.length * 2 + gif.length,
      imageFiles: [join(images, '01.png'), join(images, '02.png')],
      detailImageFiles: [join(dir, 'detail', '01.gif')],
    });
    expect((await saveShopMedia(info, null, root)).skipped).toBe(true);
    writeFileSync(done.imageFiles[0], Buffer.alloc(png.length));
    rmSync(done.detailImageFiles[0]);
    const repaired = await saveShopMedia(info, null, root);
    expect(hits).toEqual(['/1', '/2', '/3', '/2', '/1', '/3']);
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

  test('CLI 与 HTTP/MCP 逐张报告部分失败，重试只取该张并保留原任务', async () => {
    let fail = true;
    const { info, hits } = fixture(path => path === '/2' && fail ? new Response('', { status: 503 }) : new Response(png));
    const url = 'https://haohuo.jinritemai.com/ecommerce/trade/detail?id=123456';
    const src = (name: string) => pathToFileURL(join(import.meta.dir, '../src', name)).href;
    const preload = join(root, 'shop-fixture.ts');
    const portFile = join(root, 'port');
    // 在隔离子进程替换浏览器抓取，CLI、队列、文件写入和重试都走生产入口。
    writeFileSync(preload, `
      import { mock } from 'bun:test';
      const id = ${JSON.stringify(src('engines/douyin_shop.ts'))};
      const shop = { ...await import(id) };
      const info = ${JSON.stringify({ ...info, sourceUrl: url })};
      mock.module(id, () => ({
        ...shop,
        getShop: (_, format, dir, opts) => shop.saveShopMedia(info, format, dir, opts),
        probeShop: () => ({ ok: true, platform: 'douyin-shop', media: shop.shopMedia(info), formats: shop.shopFormats(info) }),
      }));
    `);
    const env = { ...process.env, LOCALAPPDATA: join(root, 'local'), VDL_AUTH_DIR: join(root, 'auth'), VDL_STORE: join(root, 'jobs.json') };
    const args = [process.execPath, '--preload', preload];
    const cli = Bun.spawn([...args, join(import.meta.dir, '../src/cli.ts'), 'get', '--images', '2', url,
      '--detail-images', '1', '-o', 'cli', '--json'], { cwd: root, env, stdout: 'pipe' });
    const result = await new Response(cli.stdout).json() as any;
    expect(await cli.exited).toBe(1);
    expect(result).toMatchObject({ ok: false, error: { code: 'http_503' }, artifacts: [
      { index: 2, status: 'missing' }, { index: 1, status: 'saved' },
    ] });
    const entry = join(root, 'serve.ts');
    // 端口文件一旦可见就必须完整。直接写 port 时，父进程可能在创建与写入之间读到空串。
    writeFileSync(entry, `
      import { renameSync, writeFileSync } from 'node:fs';
      import { startServer } from ${JSON.stringify(src('server.ts'))};
      const server = startServer({ port: 0, token: 'local-fixture' });
      const health = await fetch('http://127.0.0.1:' + server.port + '/api/health', {
        headers: { 'X-VDL-Token': 'local-fixture' },
      });
      if (!health.ok || !(await health.json()).ok) throw new Error('测试服务启动失败');
      writeFileSync('port.tmp', String(server.port));
      renameSync('port.tmp', 'port');
    `);
    const proc = Bun.spawn([...args, entry], { cwd: root, env, stdout: 'ignore' });
    try {
      for (let i = 0; i < 200 && !existsSync(portFile) && proc.exitCode == null; i++) await Bun.sleep(20);
      if (!existsSync(portFile)) throw new Error('商城测试服务未就绪，子进程退出码 ' + proc.exitCode);
      const port = readFileSync(portFile, 'utf8');
      expect(port).toMatch(/^[1-9]\d*$/);
      const call = httpCaller('http://127.0.0.1:' + port, 'local-fixture');
      async function rpc(name: string, params: object) {
        const reply = await handleRpc({ id: 1, method: 'tools/call', params: { name, arguments: params } }, { call });
        const text = reply.result.content[0].text;
        try { return JSON.parse(text); }
        catch { throw new Error(`商城 ${name} 返回非 JSON（端口 ${JSON.stringify(port)}）：${text}`); }
      }
      const probe = await rpc('probe', { url });
      expect(probe).toMatchObject({ imageCount: 2, detailCount: 1 });
      const job = await rpc('get', { url, image_indices: [2], detail_indices: [1], image_keys: probe.imageKeys, wait_ms: 3000 });
      expect(job).toMatchObject({ status: 'failed', artifacts: [
        { kind: 'image', index: 2, code: 'http_503' }, { kind: 'detail_image', index: 1, status: 'saved' },
      ] });
      fail = false;
      const retry = await rpc('jobs', { action: 'retry', id: job.job_id, image_kind: 'image', image_index: 2 });
      const done = await makeWaiter({ call })(retry.job_id, 3000);
      expect(done).toMatchObject({ status: 'done', artifacts: [{ kind: 'image', index: 2, status: 'saved' }] });
      expect((await rpc('jobs', { id: job.job_id })).status).toBe('failed');
      expect(hits).toEqual(['/2', '/3', '/2', '/3', '/2']);
    } finally {
      proc.kill();
      await proc.exited;
    }
  }, 12_000);

  test('混选只取原序号，逐张失败继续，单张重试会核对素材顺序', async () => {
    let fail = true;
    const { info, hits, base } = fixture(path => path === '/2' && fail
      ? new Response('', { status: 503 }) : new Response(png));
    info.video = { url: base + '/video', cover: '', width: 0, height: 0 };
    const opts = { imageIndices: [2, 2], detailIndices: [1], imageKeys: shopMedia(info).imageKeys };
    const error = await saveShopMedia(info, null, root, opts).catch(err => err);
    expect(error).toBeInstanceOf(ShopImageError);
    const artifacts = buildArtifacts(error.result, null, {});
    expect(artifacts).toMatchObject([
      { kind: 'image', index: 2, status: 'missing', path: null, code: 'http_503' },
      { kind: 'detail_image', index: 1, status: 'saved', bytes: png.length },
    ]);
    expect(hits).toEqual(['/2', '/3']);
    const job = { id: 'a', url: info.sourceUrl, status: 'failed' as const, formatId: '',
      percent: 0, bytes: 0, total: 0, createdAt: 1, artifacts };
    expect(() => retryPicture(job, 'detail_image', 1)).toThrow();
    const retry = retryPicture(job, 'image', 2);
    fail = false;
    await expect(saveShopMedia({ ...info, images: [...info.images].reverse() }, retry.formatId, root, retry))
      .rejects.toMatchObject({ code: 'identity_mismatch' });
    const result = await saveShopMedia(info, retry.formatId, root, retry);
    expect(result.imageFiles).toEqual([join(root, info.title, 'images', '02.png')]);
    expect(hits).toEqual(['/2', '/3', '/2']);
    expect((await saveShopMedia(info, null, root, opts)).skipped).toBe(true);
    for (const indices of [[], [0], [1.5], [1, 3]]) {
      await expect(saveShopMedia(info, null, root, { imageIndices: indices })).rejects.toMatchObject({ code: 'bad_input' });
    }
    expect(hits).toEqual(['/2', '/3', '/2']);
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
