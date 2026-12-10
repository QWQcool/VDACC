import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeBatchCounts, sliceBatch } from '../src/core/batches';
import { normalizeBatchOptions, parsePartRange, resolveBatchSource } from '../src/core/batch_plan';
import { saveConfig } from '../src/core/config';
import { getBilibiliApi } from '../src/engines/bilibili_api';
import { buildArtifacts } from '../src/core/artifacts';
import { recordArtifacts } from '../src/core/archive';

const originalFetch = globalThis.fetch;
const originalLocal = process.env.LOCALAPPDATA;
const originalStore = process.env.VDL_STORE;
const originalBatchStore = process.env.VDL_BATCH_STORE;
const originalArchive = process.env.VDL_ARCHIVE;
const originalAuth = process.env.VDL_AUTH_DIR;

let dir: string;
const BV45 = 'BV15E411p7Da';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vdacc-batch-'));
  process.env.LOCALAPPDATA = join(dir, 'local');
  process.env.VDL_AUTH_DIR = join(dir, 'auth');
  process.env.VDL_STORE = join(dir, 'ts-jobs.json');
  process.env.VDL_BATCH_STORE = join(dir, 'ts-batches.json');
  process.env.VDL_ARCHIVE = join(dir, 'ts-archive.sqlite');
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalLocal === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = originalLocal;
  if (originalStore === undefined) delete process.env.VDL_STORE; else process.env.VDL_STORE = originalStore;
  if (originalBatchStore === undefined) delete process.env.VDL_BATCH_STORE; else process.env.VDL_BATCH_STORE = originalBatchStore;
  if (originalArchive === undefined) delete process.env.VDL_ARCHIVE; else process.env.VDL_ARCHIVE = originalArchive;
  if (originalAuth === undefined) delete process.env.VDL_AUTH_DIR; else process.env.VDL_AUTH_DIR = originalAuth;
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('parsePartRange 解析区间/去重与边界校验', () => {
  expect(parsePartRange('1-3,5', 10)).toEqual([1, 2, 3, 5]);
  expect(parsePartRange(' 2 - 4，1，3 ', 10)).toEqual([2, 3, 4, 1]);
  expect(parsePartRange('7', 7)).toEqual([7]);

  for (const bad of ['', '   ', '1,', '0', '5-2', '8-12', 'a-b', '1-2-3']) {
    expect(() => parsePartRange(bad, 10)).toThrow();
  }
  expect(() => normalizeBatchOptions({ formatId: 'subtitle', subLang: 'zh-CN' }, [
    { index: 1, url: 'https://music.163.com/song?id=1', name: 's', state: 'ok' },
  ])).toThrow();
});

test('resolveBatchSource 覆盖多链接、45P 范围选集（零 playurl）、收藏夹分页与歌单', async () => {
  const calls: string[] = [];
  globalThis.fetch = (async (input: any) => {
    const url = new URL(String(input));
    calls.push(`${url.pathname}${url.search}`);
    if (url.pathname === '/x/web-interface/view') {
      const pages = Array.from({ length: 45 }, (_, idx) => ({
        page: idx + 1,
        cid: 100 + idx + 1,
        part: `Talk ${idx + 1}`,
        duration: 120,
      }));
      return Response.json({
        code: 0,
        data: { bvid: BV45, aid: 77, title: 'TED45', duration: 5400, pages },
      });
    }
    if (url.pathname === '/x/v3/fav/resource/list') {
      const pn = Number(url.searchParams.get('pn') || '1');
      if (pn === 1) {
        return Response.json({
          code: 0,
          data: {
            info: { title: 'MyFav', media_count: 25 },
            has_more: true,
            medias: Array.from({ length: 20 }, (_, idx) => ({
              bvid: idx === 1 ? '' : `BV1fav0000${String(idx + 1).padStart(2, '0')}`,
              title: idx === 1 ? '已失效视频' : `Fav ${idx + 1}`,
              attr: idx === 1 ? 9 : 0,
              duration: 60,
              upper: { name: 'UP' },
            })),
          },
        });
      }
      if (pn === 2) {
        return Response.json({
          code: 0,
          data: {
            info: { title: 'MyFav', media_count: 25 },
            has_more: false,
            medias: Array.from({ length: 5 }, (_, idx) => ({
              bvid: `BV1fav0000${String(21 + idx).padStart(2, '0')}`,
              title: `Fav ${21 + idx}`,
              attr: 0,
              duration: 60,
              upper: { name: 'UP' },
            })),
          },
        });
      }
    }
    if (url.pathname === '/api/v6/playlist/detail') {
      return Response.json({
        code: 200,
        playlist: {
          id: 88,
          name: 'NightMix',
          coverImgUrl: '',
          trackIds: [{ id: 1001 }, { id: 1002 }],
        },
      });
    }
    if (url.pathname === '/api/song/detail/') {
      return Response.json({
        songs: [
          { id: 1001, name: 'First', ar: [{ name: 'A' }], dt: 180000 },
          { id: 1002, name: 'Second', ar: [{ name: 'B' }], dt: 200000 },
        ],
      });
    }
    throw new Error(`unexpected request: ${url.href}`);
  }) as typeof fetch;

  // 1. 多链接分页预览 + 提交
  const multiPreview = await resolveBatchSource({
    urls: ['https://example.com/1', 'https://example.com/2', 'https://example.com/3', 'https://example.com/4'],
    offset: 1, limit: 2,
  }, 'preview');
  expect(multiPreview).toMatchObject({
    kind: 'urls', total: 4, selectedTotal: 4, offset: 1, limit: 2, hasMore: true, nextOffset: 3,
  });
  expect(multiPreview.items.map((i) => i.index)).toEqual([2, 3]);

  // 2. B 站 45 P：零 playurl，预览分页与 partRange 精确命中 CID
  calls.length = 0;
  const biliPage1 = await resolveBatchSource({ url: `https://www.bilibili.com/video/${BV45}/?p=1`, offset: 0, limit: 20 }, 'preview');
  expect(biliPage1).toMatchObject({ kind: 'parts', total: 45, selectedTotal: 45, hasMore: true, nextOffset: 20 });
  expect(biliPage1.items).toHaveLength(20);
  expect(calls.some((p) => p.includes('playurl'))).toBe(false);

  const biliSubmit = await resolveBatchSource({
    url: `https://www.bilibili.com/video/${BV45}/`, partRange: '1-2,45',
  }, 'submit');
  expect(biliSubmit.items.map((i) => ({ p: i.partIndex, cid: i.cid }))).toEqual([
    { p: 1, cid: 101 },
    { p: 2, cid: 102 },
    { p: 45, cid: 145 },
  ]);
  expect(calls.some((p) => p.includes('playurl'))).toBe(false);

  // 3. B 站收藏夹：preview offset=20 只翻第 2 页；submit 保留 gone 条目；系列被拒绝
  calls.length = 0;
  const favPage2 = await resolveBatchSource({
    url: 'https://space.bilibili.com/1/favlist?fid=555', offset: 20, limit: 20,
  }, 'preview');
  expect(calls).toEqual(['/x/v3/fav/resource/list?media_id=555&pn=2&ps=20&keyword=&order=mtime&type=0&tid=0&platform=web']);
  expect(favPage2.items).toHaveLength(5);
  expect(favPage2.hasMore).toBe(false);

  const favAll = await resolveBatchSource({
    url: 'https://space.bilibili.com/1/favlist?fid=555',
  }, 'submit');
  expect(favAll.items).toHaveLength(25);
  expect(favAll.items[1]).toMatchObject({ index: 2, state: 'gone' });
  await expect(resolveBatchSource({ url: 'https://space.bilibili.com/1/channel/seriesdetail?sid=9' }, 'preview'))
    .rejects.toMatchObject({ code: 'unsupported' });

  // 4. 网易云歌单
  const pl = await resolveBatchSource({ url: 'https://music.163.com/playlist?id=88' }, 'submit');
  expect(pl).toMatchObject({ kind: 'playlist', title: 'NightMix', total: 2 });
  expect(pl.items.map((i) => i.name)).toEqual(['A - First', 'B - Second']);
});

test('服务端批次滚动入队（windowSize=3 并发峰值不超限）、取消与持久化', async () => {
  const outDir = join(dir, 'out-rolling');
  mkdirSync(outDir, { recursive: true });
  saveConfig({ outDir, concurrency: 2 });

  let gateResolve: (() => void) | null = null;
  let gate: Promise<void> | null = null;
  const fetchedCids: number[] = [];

  globalThis.fetch = (async (input: any) => {
    const url = new URL(String(input));
    const reply = (data: object) => Response.json({ code: 0, data });
    if (url.pathname === '/x/web-interface/view') {
      const pages = Array.from({ length: 12 }, (_, idx) => ({
        page: idx + 1, cid: 500 + idx + 1, part: `Part ${idx + 1}`, duration: 100,
      }));
      return reply({ bvid: BV45, aid: 99, title: 'RollTest', duration: 1200, pages });
    }
    if (url.pathname === '/x/web-interface/nav') {
      return reply({ wbi_img: { img_url: 'a'.repeat(32) + '.png', sub_url: 'b'.repeat(32) + '.png' } });
    }
    if (url.pathname === '/x/player/wbi/v2') {
      const cid = Number(url.searchParams.get('cid'));
      return reply({
        aid: 99, bvid: BV45, cid,
        subtitle: { subtitles: [{ lan: 'zh-CN', subtitle_url: `https://media.invalid/sub-${cid}` }] },
      });
    }
    if (url.pathname.startsWith('/sub-')) {
      const cid = Number(url.pathname.slice(5));
      fetchedCids.push(cid);
      if (gate) await gate;
      else await Bun.sleep(20);
      return Response.json({ body: [{ from: 1, to: 98, content: `line-${cid}` }] });
    }
    throw new Error(`unexpected request: ${url.href}`);
  }) as typeof fetch;

  const { startServer } = await import('../src/server');
  const server = startServer({ port: 0, token: 'batch-token' });
  const req = async (path: string, body?: object) => {
    const res = await originalFetch(`http://127.0.0.1:${server.port}${path}`, {
      headers: { 'X-VDL-Token': 'batch-token' },
      ...(body !== undefined ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, data: await res.json() as any };
  };

  try {
    const health = await req('/api/health');
    expect(health.data.capabilities.batches).toBe(true);

    const previewRes = await req('/api/batches/preview', {
      url: `https://www.bilibili.com/video/${BV45}/`,
      partRange: '1-6',
      limit: 4,
    });
    expect(previewRes.status).toBe(200);
    expect(previewRes.data).toMatchObject({
      ok: true, kind: 'parts', total: 12, selectedTotal: 6, limit: 4, hasMore: true, nextOffset: 4,
    });

    const created = await req('/api/batches', {
      url: `https://www.bilibili.com/video/${BV45}/`,
      partRange: '1-12',
      formatId: 'subtitle',
      subLangs: ['zh-CN'],
      subFormats: ['srt', 'json'],
      windowSize: 3,
    });
    expect(created.status).toBe(202);
    const batchId = created.data.batch.id;
    expect(created.data.batch.windowSize).toBe(3);

    const listRes = await req('/api/batches');
    expect(listRes.status).toBe(200);
    expect(listRes.data.batches.some((b: any) => b.id === batchId)).toBe(true);

    let peakActiveJobs = 0;
    let snap: any;
    for (let i = 0; i < 120; i++) {
      const jobsResp = (await req('/api/jobs')).data.jobs as any[];
      const activeJobs = jobsResp.filter((j) => j.status === 'queued' || j.status === 'running').length;
      peakActiveJobs = Math.max(peakActiveJobs, activeJobs);
      snap = (await req(`/api/batches/${batchId}`)).data.batch;
      if (snap.status !== 'running') break;
      await Bun.sleep(15);
    }

    expect(peakActiveJobs).toBeLessThanOrEqual(3);
    expect(snap.status).toBe('done');
    expect(snap.counts).toMatchObject({ total: 12, done: 12, failed: 0, cancelled: 0 });
    expect(snap.items.every((it: any) => it.status === 'done' && (it.artifacts || []).length === 2)).toBe(true);
    expect(fetchedCids).toHaveLength(12);

    const persisted = JSON.parse(readFileSync(process.env.VDL_BATCH_STORE!, 'utf8'));
    expect(persisted.batches.find((b: any) => b.id === batchId)?.items).toHaveLength(12);

    // 取消中断正在进行的批次：剩余 pending 立刻 cancelled，不再继续滚动入队。
    gate = new Promise<void>((resolve) => { gateResolve = resolve; });
    const slow = await req('/api/batches', {
      url: `https://www.bilibili.com/video/${BV45}/`,
      partRange: '1-8',
      formatId: 'subtitle',
      subLang: 'zh-CN',
      windowSize: 2,
      force: true,
    });
    expect(slow.status).toBe(202);
    const slowId = slow.data.batch.id;
    await Bun.sleep(40);
    const cancelled = await req(`/api/batches/${slowId}/cancel`, {});
    expect(cancelled.status).toBe(200);
    expect(cancelled.data.batch.counts.cancelled).toBeGreaterThanOrEqual(6);
    gateResolve?.();

    let slowEnd: any;
    for (let i = 0; i < 60; i++) {
      slowEnd = (await req(`/api/batches/${slowId}`)).data.batch;
      if (slowEnd.status !== 'running') break;
      await Bun.sleep(15);
    }
    expect(['cancelled', 'partial']).toContain(slowEnd.status);
    expect(slowEnd.counts.pending).toBe(0);
    expect(slowEnd.counts.running + slowEnd.counts.queued).toBe(0);
  } finally {
    await server.stop(true);
  }
});

test('重启恢复与跨端续查：中断后不自动开跑，retry(incomplete/missing) 精准补齐缺件', async () => {
  const outDir = join(dir, 'out-restart');
  mkdirSync(outDir, { recursive: true });
  saveConfig({ outDir, concurrency: 2 });

  const calls: string[] = [];
  globalThis.fetch = (async (input: any) => {
    const url = new URL(String(input));
    calls.push(url.pathname);
    const reply = (data: object) => Response.json({ code: 0, data });
    if (url.pathname === '/x/web-interface/view') {
      const pages = Array.from({ length: 4 }, (_, idx) => ({
        page: idx + 1, cid: 700 + idx + 1, part: `P${idx + 1}`, duration: 100,
      }));
      return reply({ bvid: BV45, aid: 88, title: 'RestartBatch', duration: 400, pages });
    }
    if (url.pathname === '/x/web-interface/nav') {
      return reply({ wbi_img: { img_url: 'a'.repeat(32) + '.png', sub_url: 'b'.repeat(32) + '.png' } });
    }
    if (url.pathname === '/x/player/wbi/v2') {
      const cid = Number(url.searchParams.get('cid'));
      return reply({
        aid: 88, bvid: BV45, cid,
        subtitle: { subtitles: [{ lan: 'zh-CN', subtitle_url: `https://media.invalid/sub-${cid}` }] },
      });
    }
    if (url.pathname.startsWith('/sub-')) {
      const cid = Number(url.pathname.slice(5));
      return Response.json({ body: [{ from: 1, to: 98, content: `text-${cid}` }] });
    }
    throw new Error(`unexpected request: ${url.href}`);
  }) as typeof fetch;

  // 先真实产出第 1 P 的字幕并登记到持久档案，随后写入一个中断于运行/排队/等待中的批次文件。
  const p1Done = await getBilibiliApi(`${BV45}?p=1`, 'subtitle', outDir, { subLang: 'zh-CN' });
  const p1Artifacts = buildArtifacts(p1Done, 'subtitle', { subLang: 'zh-CN' });
  recordArtifacts(p1Artifacts, outDir, { subtitles: p1Done.subtitles });
  const p1Srt = p1Done.srt!;
  const p1MtimeBefore = statSync(p1Srt).mtimeMs;

  const batchId = 'b_deadbeef';
  writeFileSync(process.env.VDL_BATCH_STORE!, JSON.stringify({
    batches: [{
      id: batchId,
      kind: 'parts',
      title: 'RestartBatch',
      sourceUrl: `https://www.bilibili.com/video/${BV45}/`,
      options: { formatId: 'subtitle', subs: true, subLang: 'zh-CN' },
      windowSize: 2,
      status: 'running',
      counts: computeBatchCounts([
        { index: 1, url: `https://www.bilibili.com/video/${BV45}/?p=1`, name: 'P1', status: 'done', path: p1Srt, artifacts: p1Artifacts },
        { index: 2, url: `https://www.bilibili.com/video/${BV45}/?p=2`, name: 'P2', status: 'running' },
        { index: 3, url: `https://www.bilibili.com/video/${BV45}/?p=3`, name: 'P3', status: 'queued' },
        { index: 4, url: `https://www.bilibili.com/video/${BV45}/?p=4`, name: 'P4', status: 'pending' },
      ]),
      createdAt: 1000,
      updatedAt: 1000,
      items: [
        { index: 1, url: `https://www.bilibili.com/video/${BV45}/?p=1`, name: 'P1', cid: 701, partIndex: 1, status: 'done', path: p1Srt, artifacts: p1Artifacts },
        { index: 2, url: `https://www.bilibili.com/video/${BV45}/?p=2`, name: 'P2', cid: 702, partIndex: 2, status: 'running', jobId: '22222222' },
        { index: 3, url: `https://www.bilibili.com/video/${BV45}/?p=3`, name: 'P3', cid: 703, partIndex: 3, status: 'queued', jobId: '33333333' },
        { index: 4, url: `https://www.bilibili.com/video/${BV45}/?p=4`, name: 'P4', cid: 704, partIndex: 4, status: 'pending' },
      ],
    }],
  }));

  calls.length = 0;
  const { startServer } = await import('../src/server');
  const server = startServer({ port: 0, token: 'restart-token' });
  const clientA = async (path: string, body?: object) => {
    const res = await originalFetch(`http://127.0.0.1:${server.port}${path}`, {
      headers: { 'X-VDL-Token': 'restart-token' },
      ...(body !== undefined ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, data: await res.json() as any };
  };
  const clientB = async (path: string, body?: object) => {
    const res = await originalFetch(`http://127.0.0.1:${server.port}${path}`, {
      headers: { 'X-VDL-Token': 'restart-token' },
      ...(body !== undefined ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, data: await res.json() as any };
  };

  try {
    await Bun.sleep(40);
    // 重启后不得自动下载，未完成项应全部转为 interrupted。
    expect(calls).toEqual([]);
    const afterBoot = (await clientA(`/api/batches/${batchId}`)).data.batch;
    expect(afterBoot.status).toBe('partial');
    expect(afterBoot.counts).toMatchObject({ total: 4, done: 1, failed: 3, interrupted: 3, pending: 0 });
    expect(afterBoot.items[0].status).toBe('done');
    expect(afterBoot.items.slice(1).map((it: any) => it.error.code)).toEqual(['interrupted', 'interrupted', 'interrupted']);
    expect(sliceBatch(afterBoot, { offset: 1, limit: 2, status: 'failed' }).items).toHaveLength(2);

    // 仅续传未完成项（P1 不重抓）
    await Bun.sleep(25);
    const resumed = await clientA(`/api/batches/${batchId}/retry`, { mode: 'incomplete' });
    expect(resumed.status).toBe(202);
    expect(resumed.data.retried).toBe(3);

    let finished: any;
    for (let i = 0; i < 80; i++) {
      finished = (await clientB(`/api/batches/${batchId}`)).data.batch;
      if (finished.status !== 'running') break;
      await Bun.sleep(15);
    }
    expect(finished.status).toBe('done');
    expect(finished.counts).toMatchObject({ total: 4, done: 4, failed: 0, interrupted: 0 });
    expect(calls).not.toContain('/sub-701');
    expect(statSync(p1Srt).mtimeMs).toBe(p1MtimeBefore);

    // 删掉 P2 已落盘文件，由第二客户端检查并以 mode='missing' 只重跑缺失的 P2。
    const p2Srt = finished.items[1].path!;
    const p3Srt = finished.items[2].path!;
    const p3MtimeBefore = statSync(p3Srt).mtimeMs;
    rmSync(p2Srt);
    expect(existsSync(p2Srt)).toBe(false);

    await Bun.sleep(25);
    calls.length = 0;
    const backfill = await clientB(`/api/batches/${batchId}/retry`, { mode: 'missing' });
    expect(backfill.status).toBe(202);
    expect(backfill.data.retried).toBe(1);

    let repaired: any;
    for (let i = 0; i < 80; i++) {
      repaired = (await clientA(`/api/batches/${batchId}`)).data.batch;
      if (repaired.status !== 'running') break;
      await Bun.sleep(15);
    }
    expect(repaired.status).toBe('done');
    expect(existsSync(p2Srt)).toBe(true);
    expect(calls).toContain('/sub-702');
    expect(calls).not.toContain('/sub-701');
    expect(calls).not.toContain('/sub-703');
    expect(statSync(p3Srt).mtimeMs).toBe(p3MtimeBefore);
  } finally {
    await server.stop(true);
  }
});

test('取消批次只终止独占下载，保留其他批次或单项请求复用的任务', async () => {
  const { startServer } = await import('../src/server');
  const server = startServer({ port: 0, token: 'shared-batch', outDir: join(dir, 'out') });
  const post = async (path: string, body: unknown) => {
    const res = await originalFetch(new URL(path, server.url), {
      method: 'POST', headers: { 'x-vdl-token': 'shared-batch' }, body: JSON.stringify(body),
    });
    const data = await res.json() as any;
    expect(data.ok).toBe(true);
    return data;
  };
  const get = async (path: string) => {
    const res = await originalFetch(new URL(path, server.url), { headers: { 'x-vdl-token': 'shared-batch' } });
    return await res.json() as any;
  };
  const payload = Buffer.alloc(24 * 1024, 7);
  let release!: () => void;
  let gate: Promise<void>;
  globalThis.fetch = (async (_url, init) => {
    await gate;
    return new Response(init?.method === 'HEAD' ? null : payload, {
      headers: { 'content-type': 'video/mp4', 'content-length': String(payload.length) },
    });
  }) as typeof fetch;
  try {
    for (const scenario of ['cancel-original', 'cancel-reuser', 'direct-first', 'direct-last', 'cancel-both']) {
      gate = new Promise<void>(resolve => { release = resolve; });
      const url = 'https://media.invalid/' + scenario + '.mp4';
      const batch = async () => (await post('/api/batches', { items: [{ url }] })).batch;
      const direct = async () => (await post('/api/jobs', { url })).job.id;
      const directId = scenario === 'direct-first' ? await direct() : null;
      const first = await batch();
      const jobId = first.items[0].jobId;
      let toCancel = first;
      let survivor;
      if (scenario.startsWith('cancel-')) {
        const second = await batch();
        expect(second.items[0].jobId).toBe(jobId);
        toCancel = scenario === 'cancel-original' ? first : second;
        survivor = toCancel === first ? second : first;
      } else {
        expect(directId ?? await direct()).toBe(jobId);
      }
      const cancelPath = '/api/batches/' + toCancel.id;
      expect((await post(cancelPath + '/cancel', {})).batch.status).toBe('cancelled');
      if (scenario === 'cancel-both') await post('/api/batches/' + survivor.id + '/cancel', {});
      release();
      let job;
      for (let attempt = 0; attempt < 100; attempt++) {
        job = (await get('/api/jobs/' + jobId)).job;
        if (job.status !== 'running' && job.status !== 'queued') break;
        await Bun.sleep(10);
      }
      expect(job.status).toBe(scenario === 'cancel-both' ? 'cancelled' : 'done');
      expect((await get(cancelPath)).batch.status).toBe('cancelled');
      if (survivor) {
        expect((await get('/api/batches/' + survivor.id)).batch.status).toBe(job.status);
      }
    }
  } finally {
    release?.();
    await server.stop(true);
  }
});

test('CLI batch --preview --json 解析多链接（离线零网络）', async () => {
  const proc = Bun.spawn([
    process.execPath,
    join(import.meta.dir, '..', 'src', 'cli.ts'),
    'batch', '--preview', '--json', '--parts', '2-3',
    'https://example.com/1', 'https://example.com/2', 'https://example.com/3',
  ], {
    env: {
      ...process.env,
      LOCALAPPDATA: join(dir, 'cli-local'),
      VDL_AUTH_DIR: join(dir, 'cli-auth'),
      VDL_STORE: join(dir, 'cli-jobs.json'),
    },
    stdout: 'pipe', stderr: 'pipe',
  });
  const code = await proc.exited;
  const stdout = await new Response(proc.stdout).text();
  expect(code).toBe(0);
  const data = JSON.parse(stdout);
  expect(data).toMatchObject({ ok: true, kind: 'urls', total: 3, selectedTotal: 2 });
  expect(data.items.map((i: any) => i.index)).toEqual([2, 3]);
});
