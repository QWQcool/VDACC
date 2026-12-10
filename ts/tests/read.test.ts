import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveConfig } from '../src/core/config';
import {
  AmbiguousArtifactError, parseSrtCues, readRegisteredTextArtifact, selectReadableArtifact,
} from '../src/core/text_read';
import type { DownloadArtifact } from '../src/core/types';
import { toSubtitleJson } from '../src/engines/bilibili_subtitles';

const originalFetch = globalThis.fetch;
const originalLocal = process.env.LOCALAPPDATA;
const originalStore = process.env.VDL_STORE;
const originalBatchStore = process.env.VDL_BATCH_STORE;
const originalArchive = process.env.VDL_ARCHIVE;
const originalAuth = process.env.VDL_AUTH_DIR;

let dir: string;
const BV = 'BV1234567890';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vdacc-read-'));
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

test('parseSrtCues 解析多行台词与逗号/点毫秒时间轴', () => {
  const srt = '\uFEFF1\r\n00:00:01,500 --> 00:00:03,250\r\nFirst line\r\nSecond line\r\n\r\n2\r\n00:01:02.005 --> 00:01:05.900\r\n中文第三行\r\n';
  expect(parseSrtCues(srt)).toEqual([
    {
      index: 1, from_ms: 1500, to_ms: 3250,
      from: '00:00:01,500', to: '00:00:03,250', content: 'First line\nSecond line',
    },
    {
      index: 2, from_ms: 62005, to_ms: 65900,
      from: '00:01:02,005', to: '00:01:05,900', content: '中文第三行',
    },
  ]);
});

test('readRegisteredTextArtifact 分页读取 JSON/SRT/LRC、多产物消歧与安全边界', () => {
  const outDir = join(dir, 'out');
  const neighbor = join(dir, 'out-neighbor');
  mkdirSync(outDir, { recursive: true });
  mkdirSync(neighbor, { recursive: true });

  const jsonPath = join(outDir, 'sub.zh-CN.json');
  const srtPath = join(outDir, 'sub.en-US.srt');
  const lrcPath = join(outDir, 'song.lrc');
  const mp4Path = join(outDir, 'video.mp4');
  const bigPath = join(outDir, 'huge.txt');
  const outsidePath = join(neighbor, 'secret.txt');

  writeFileSync(jsonPath, toSubtitleJson([
    { from: 6.66, to: 10.83, content: '第一句' },
    { from: 11.0, to: 14.5, content: '第二句' },
    { from: 15.0, to: 18.0, content: '第三句' },
  ], { bvid: BV, aid: 8, cid: 111, lang: 'zh-CN', label: '中文', ai: false }));
  writeFileSync(srtPath, '1\n00:00:06,910 --> 00:00:10,830\nEnglish 1\n\n2\n00:00:11,000 --> 00:00:14,000\nEnglish 2\n');
  writeFileSync(lrcPath, `${'A'.repeat(260)}\n[00:05]第二行\n`);
  writeFileSync(mp4Path, 'binary-mp4');
  writeFileSync(bigPath, Buffer.alloc(16 * 1024 * 1024 + 10, 65));
  writeFileSync(outsidePath, 'secret');

  const candidates: DownloadArtifact[] = [
    {
      kind: 'subtitle', platform: 'bilibili', sourceId: BV, cid: 111,
      language: 'zh-CN', subtitleFormat: 'json', requestedFormat: 'subtitle', actualFormat: 'subtitle',
      status: 'saved', path: jsonPath, bytes: 100, ext: 'json', reason: null,
    },
    {
      kind: 'subtitle', platform: 'bilibili', sourceId: BV, cid: 111,
      language: 'en-US', subtitleFormat: 'srt', requestedFormat: 'subtitle', actualFormat: 'subtitle',
      status: 'saved', path: srtPath, bytes: 80, ext: 'srt', reason: null,
    },
    {
      kind: 'video', platform: 'bilibili', sourceId: BV, cid: 111,
      requestedFormat: 'bili-1920', actualFormat: 'bili-1920',
      status: 'saved', path: mp4Path, bytes: 10, ext: 'mp4', reason: null,
    },
  ];

  // 多份可读产物未筛选时抛出 AmbiguousArtifactError 并列出可选项
  expect(() => selectReadableArtifact(candidates)).toThrow(AmbiguousArtifactError);
  try {
    selectReadableArtifact(candidates);
  } catch (err) {
    expect((err as AmbiguousArtifactError).available).toHaveLength(2);
  }

  // 精确筛选 JSON cues 与字符/条目分页
  const chosenJson = selectReadableArtifact(candidates, { language: 'zh-CN', subtitleFormat: 'json' });
  const page1 = readRegisteredTextArtifact(chosenJson, outDir, { cursor: 0, limit: 2 });
  expect(page1).toMatchObject({
    ok: true, mode: 'cues', total: 3, cursor: 0, count: 2, hasMore: true, nextCursor: 2, truncated: false,
    meta: { cid: 111, lang: 'zh-CN', ai: false },
  });
  expect((page1 as any).cues[0]).toMatchObject({ index: 1, from_ms: 6660, to_ms: 10830, content: '第一句' });

  const page2 = readRegisteredTextArtifact(chosenJson, outDir, { cursor: 2, limit: 2 });
  expect(page2).toMatchObject({ total: 3, cursor: 2, count: 1, hasMore: false, nextCursor: null });

  // SRT 支持结构化 cue 与 raw 按行读取
  const chosenSrt = selectReadableArtifact(candidates, { language: 'en-US', subtitleFormat: 'srt' });
  const srtCues = readRegisteredTextArtifact(chosenSrt, outDir);
  expect(srtCues).toMatchObject({ mode: 'cues', count: 2 });
  expect((srtCues as any).cues[0]).toMatchObject({ from_ms: 6910, content: 'English 1' });

  const srtRaw = readRegisteredTextArtifact(chosenSrt, outDir, { raw: true, cursor: 0, limit: 3 });
  expect(srtRaw).toMatchObject({ mode: 'lines', lines: ['1', '00:00:06,910 --> 00:00:10,830', 'English 1'] });

  // 单行超长截断 + LRC 按行读取
  const lrcArt: DownloadArtifact = {
    kind: 'lyrics', platform: 'netease', sourceId: '9', requestedFormat: null, actualFormat: null,
    status: 'saved', path: lrcPath, bytes: 280, ext: 'lrc', reason: null,
  };
  const longCut = readRegisteredTextArtifact(lrcArt, outDir, { maxChars: 200 });
  expect(longCut).toMatchObject({ mode: 'lines', truncated: true, hasMore: true, nextCursor: 1 });
  expect((longCut as any).lines[0]).toHaveLength(200);

  // 安全拦截：非文本 kind、越界目录、相邻前缀目录、超过 16MiB、artifactIndex=2 选 video
  expect(() => selectReadableArtifact(candidates, { artifactIndex: 2 })).toThrow();
  expect(() => readRegisteredTextArtifact(candidates[2], outDir)).toThrow();
  expect(() => readRegisteredTextArtifact({ ...lrcArt, path: outsidePath }, outDir)).toThrow();
  expect(() => readRegisteredTextArtifact({ ...lrcArt, path: join(outDir, '..', 'out-neighbor', 'secret.txt') }, outDir)).toThrow();
  expect(() => readRegisteredTextArtifact({ ...lrcArt, kind: 'subtitle', path: bigPath, ext: 'txt' }, outDir)).toThrow();
});

test('POST /api/artifacts/read 支持 job_id（含热历史挤出后）、batch_id+item_index 与 source_id+cid', async () => {
  const outDir = join(dir, 'server-out');
  mkdirSync(outDir, { recursive: true });
  saveConfig({ outDir });

  globalThis.fetch = (async (input: any) => {
    const url = new URL(String(input));
    const reply = (data: object) => Response.json({ code: 0, data });
    if (url.pathname === '/x/web-interface/view') {
      return reply({
        bvid: BV, aid: 66, title: 'ReadTest', duration: 200,
        pages: [{ page: 1, cid: 111, part: 'One', duration: 100 }, { page: 2, cid: 222, part: 'Two', duration: 100 }],
      });
    }
    if (url.pathname === '/x/web-interface/nav') {
      return reply({ wbi_img: { img_url: 'a'.repeat(32) + '.png', sub_url: 'b'.repeat(32) + '.png' } });
    }
    if (url.pathname === '/x/player/wbi/v2') {
      const cid = Number(url.searchParams.get('cid'));
      return reply({
        aid: 66, bvid: BV, cid,
        subtitle: {
          subtitles: [
            { lan: 'zh-CN', lan_doc: '中文', subtitle_url: `https://media.invalid/zh-${cid}` },
            { lan: 'en-US', lan_doc: '英文', subtitle_url: `https://media.invalid/en-${cid}` },
          ],
        },
      });
    }
    if (url.pathname.startsWith('/zh-')) {
      return Response.json({ body: [{ from: 1, to: 98, content: `中-${url.pathname.slice(4)}` }] });
    }
    if (url.pathname.startsWith('/en-')) {
      return Response.json({ body: [{ from: 2, to: 99, content: `En-${url.pathname.slice(4)}` }] });
    }
    throw new Error(`unexpected ${url.href}`);
  }) as typeof fetch;

  const { startServer } = await import('../src/server');
  const server = startServer({ port: 0, token: 'read-token' });
  const req = async (path: string, body?: object) => {
    const res = await originalFetch(`http://127.0.0.1:${server.port}${path}`, {
      headers: { 'X-VDL-Token': 'read-token' },
      ...(body !== undefined ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, data: await res.json() as any };
  };

  try {
    // 禁止直接传入 path
    const blockedPath = await req('/api/artifacts/read', { path: join(outDir, 'anything.txt') });
    expect(blockedPath.status).toBe(400);
    expect(blockedPath.data.error.code).toBe('bad_input');

    // 创建批次（2 P × 2 语言 × 2 格式）
    const created = await req('/api/batches', {
      url: `https://www.bilibili.com/video/${BV}/`,
      partRange: '1-2',
      formatId: 'subtitle',
      subLangs: ['zh-CN', 'en-US'],
      subFormats: ['srt', 'json'],
      windowSize: 2,
    });
    expect(created.status).toBe(202);
    const batchId = created.data.batch.id;

    let snap: any;
    for (let i = 0; i < 80; i++) {
      snap = (await req(`/api/batches/${batchId}`)).data.batch;
      if (snap.status !== 'running') break;
      await Bun.sleep(15);
    }
    expect(snap.status).toBe('done');
    const p1JobId = snap.items[0].jobId;

    // 1. batch_id + item_index 未消歧 → 409 + available
    const ambig = await req('/api/artifacts/read', { batch_id: batchId, item_index: 1 });
    expect(ambig.status).toBe(409);
    expect(ambig.data.error.code).toBe('ambiguous_artifact');
    expect(ambig.data.available).toHaveLength(4);

    // 2. batch_id + item_index 精确读取
    const byBatch = await req('/api/artifacts/read', {
      batch_id: batchId, item_index: 2, language: 'en-US', subtitle_format: 'srt',
    });
    expect(byBatch.status).toBe(200);
    expect(byBatch.data).toMatchObject({
      ok: true, mode: 'cues', artifact: { cid: 222, language: 'en-US', ext: 'srt' },
    });
    expect(byBatch.data.cues[0]).toMatchObject({ from_ms: 2000, content: 'En-222' });

    const sparse = await req('/api/batches', {
      url: `https://www.bilibili.com/video/${BV}/`, partRange: '2', formatId: 'subtitle',
      subLangs: ['zh-CN', 'en-US'], subFormats: ['srt', 'json'],
    });
    expect(sparse.data.batch.items.map((item: any) => item.index)).toEqual([2]);
    const ref = { batch_id: sparse.data.batch.id, language: 'en-US', subtitle_format: 'srt' };
    expect((await req('/api/artifacts/read', { ...ref, item_index: 1 })).status).toBe(404);
    expect((await req('/api/artifacts/read', { ...ref, item_index: 2 })).data.artifact.cid).toBe(222);

    // 3. source_id + cid 从持久档案读取
    const bySource = await req('/api/artifacts/read', {
      source_id: BV, cid: 111, language: 'zh-CN', subtitle_format: 'json',
    });
    expect(bySource.status).toBe(200);
    expect(bySource.data.cues[0].content).toBe('中-111');

    // 4. 验证即使 105 条占位任务挤出 ts-jobs.json 100 条热历史，仍可通过 batchManager 回退按 job_id 读取
    await server.stop(true);
    const store = JSON.parse(readFileSync(process.env.VDL_STORE!, 'utf8'));
    const fillers = Array.from({ length: 105 }, (_, i) => ({
      id: (500 + i).toString(16).padStart(8, '0'),
      url: `https://example.invalid/filler-${i}`,
      formatId: 'test', status: 'done', percent: 100, bytes: 1, total: 1, createdAt: i + 1, finishedAt: i + 2,
    }));
    writeFileSync(process.env.VDL_STORE!, JSON.stringify({ jobs: [...store.jobs, ...fillers].slice(-100) }));

    const server2 = startServer({ port: 0, token: 'read-token' });
    try {
      const res2 = await originalFetch(`http://127.0.0.1:${server2.port}/api/artifacts/read`, {
        method: 'POST',
        headers: { 'X-VDL-Token': 'read-token' },
        body: JSON.stringify({ job_id: p1JobId, language: 'zh-CN', subtitle_format: 'json' }),
      });
      expect(res2.status).toBe(200);
      const data2 = await res2.json() as any;
      expect(data2.cues[0].content).toBe('中-111');
    } finally {
      await server2.stop(true);
    }
  } finally {
    await server.stop(true).catch(() => {});
  }
});
