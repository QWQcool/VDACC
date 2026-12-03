import { afterAll, afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { operationState, runOperation } from '../src/core/operation';
import { report } from '../src/core/progress';
import { DownloadCancelled, isCancelled, throwIfCancelled } from '../src/core/cancel';
import { getBilibiliApi, probeBilibiliApi, refetchSidecars } from '../src/engines/bilibili_api';
import { saveConfig } from '../src/core/config';
import { saveCover } from '../src/core/sidecar';
import { buildArtifacts, refreshArtifacts } from '../src/core/artifacts';
import { cliOptions, downloadJson, positionalArgs } from '../src/core/cli_download';

const dir = mkdtempSync(join(tmpdir(), 'vdl-operation-'));
const originalFetch = globalThis.fetch;
const originalLocal = process.env.LOCALAPPDATA;
const originalFfmpeg = process.env.VDL_FFMPEG;
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalLocal === undefined) delete process.env.LOCALAPPDATA;
  else process.env.LOCALAPPDATA = originalLocal;
  if (originalFfmpeg === undefined) delete process.env.VDL_FFMPEG;
  else process.env.VDL_FFMPEG = originalFfmpeg;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test('isCancelled 只看当前任务作用域，不误伤别的任务', () => {
  expect(isCancelled()).toBe(false);
  runOperation(() => {
    expect(isCancelled()).toBe(true);
  }, { cancelled: () => true });
  runOperation(() => {
    expect(isCancelled()).toBe(false);
  }, { cancelled: () => false });
});

test('交错执行的进度、取消和媒体状态只属于各自任务', async () => {
  const state = operationState(() => ({ title: '' }));
  const events: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const a = runOperation(async () => {
    state().title = 'A'; await gate;
    expect(state().title).toBe('A'); report(10, 100);
    expect(() => throwIfCancelled()).toThrow(DownloadCancelled);
  }, { progress: (w) => events.push(`A:${w}`), cancelled: () => true });
  await runOperation(async () => {
    state().title = 'B'; report(20, 100);
    expect(() => throwIfCancelled()).not.toThrow(); release();
  }, { progress: (w) => events.push(`B:${w}`), cancelled: () => false });
  await a;
  expect(events).toEqual(['B:20', 'A:10']);
});

const A = 'BV1234567890', B = 'BV0987654321';
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
function mockBili(onSubtitle: () => Promise<void> = async () => {}, subtitleFails = false) {
  const calls: string[] = [];
  process.env.LOCALAPPDATA = join(dir, 'empty-user');
  globalThis.fetch = (async (input: any) => {
    const url = new URL(String(input)); calls.push(url.href);
    const reply = (data: any) => Response.json({ code: 0, data });
    if (url.pathname === '/x/web-interface/view') {
      const isA = url.searchParams.get('bvid') === A;
      return reply({ aid: isA ? 1 : 2, title: isA ? 'Alpha' : 'Beta', pic: 'https://media.invalid/cover',
        pages: [{ page: 1, cid: isA ? 111 : 222 }], duration: 10 });
    }
    if (url.pathname === '/x/player/playurl') return reply({ timelength: 10000, dash: {
      video: [{ width: 1920, height: 1080, codecs: 'avc1', bandwidth: 100,
        baseUrl: 'https://media.invalid/video' }],
      audio: [{ bandwidth: 10, codecs: 'mp4a', baseUrl: 'https://media.invalid/audio' }],
    } });
    // 字幕列表改成走签名的 wbi/v2：先取 nav 里的两张图名拼密钥
    if (url.pathname === '/x/web-interface/nav') {
      return reply({ wbi_img: {
        img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
        sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
      } });
    }
    if (url.pathname === '/x/player/wbi/v2') {
      // probe B 也会查询自己的字幕列表，只有下载 A 需要等测试放行。
      if (url.searchParams.get('cid') === '222') return reply({ aid: 2, cid: 222, subtitle: { subtitles: [] } });
      await onSubtitle();
      return reply({ aid: 1, cid: 111, subtitle: { subtitles: [{ lan: 'zh', subtitle_url: 'https://media.invalid/sub' }] } });
    }
    if (url.pathname === '/x/v1/dm/list.so') return new Response('<i><d p="0,1,25,16777215">Alpha</d></i>');
    if (url.pathname === '/sub') return subtitleFails ? new Response('failed', { status: 500 })
      : Response.json({ body: [{ from: 0, to: 1, content: 'Alpha subtitle' }] });
    if (url.pathname === '/cover') return new Response(png);
    if (['/video', '/audio'].includes(url.pathname)) return new Response('track', { headers: { 'Content-Length': '5' } });
    throw new Error('未模拟的请求');
  }) as typeof fetch;
  return calls;
}

test('真实 B站 get A 等字幕时 probe B，不串弹幕 cid；跳过已有视频仍补封面和字幕', async () => {
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((r) => { entered = r; });
  const gate = new Promise<void>((r) => { release = r; });
  const calls = mockBili(async () => { entered(); await gate; });
  const dest = join(dir, `${A}_Alpha_1080P.mp4`);
  writeFileSync(dest, 'original video');
  const pending = getBilibiliApi(A, 'bili-1920', dir, { subs: true, danmaku: true, cover: true });
  await started;
  try {
    expect((await probeBilibiliApi(B)).media).toMatchObject({ cid: 222, subtitleStatus: 'no_tracks' });
  } finally { release(); }
  const out = await pending;
  expect(out.skipped).toBe(true); expect(out.srtCount).toBe(1); expect(out.danmakuCount).toBe(1);
  expect(out.warnings).toEqual([]); expect(out.cover).toEndWith('.png');
  expect(readFileSync(out.srt!, 'utf8')).toContain('Alpha subtitle');
  expect(readFileSync(dest, 'utf8')).toBe('original video');
  expect(calls.filter((url) => url.includes('list.so'))).toEqual(['https://api.bilibili.com/x/v1/dm/list.so?oid=111']);
});

test('仅音频任务重取字幕时另存 SRT，原音频逐字节保留', async () => {
  mockBili();
  for (const ext of ['m4a', 'flac']) {
    const stem = join(dir, `audio.${ext}.sample`);
    const media = `${stem}.${ext}`;
    const bytes = Buffer.from([0, 1, 255, 42]);
    writeFileSync(media, bytes);
    const result = await runOperation(() => refetchSidecars(A, media));
    expect(result.srt).toBe(`${stem}.srt`);
    expect(readFileSync(result.srt!, 'utf8')).toContain('Alpha subtitle');
    expect(readFileSync(media)).toEqual(bytes);
  }
});

test('ASS 写入失败仍列出已保存的 XML，旧历史补取只沿用已知主文件', async () => {
  mockBili();
  const output = join(dir, 'blocked-ass');
  mkdirSync(output);
  const stem = join(output, A + '_Alpha_1080P');
  writeFileSync(stem + '.mp4', 'video');
  mkdirSync(stem + '.danmaku.ass');
  try {
    const out = await getBilibiliApi(A, null, output, { danmaku: true });
    expect(buildArtifacts(out, null, { danmaku: true })).toMatchObject([
      { kind: 'video', requestedFormat: null, actualFormat: 'bili-1920' },
      { kind: 'danmaku_xml', status: 'saved', path: stem + '.danmaku.xml' },
      { kind: 'danmaku_ass', status: 'missing', path: null, reason: '弹幕 ASS 生成或写入失败' },
    ]);
    const emptyCover = stem + '.png';
    writeFileSync(emptyCover, '');
    const updated = refreshArtifacts({
      id: 'old', url: A, path: out.path, status: 'done', formatId: 'old-format',
      coverPath: emptyCover, danmakuXml: stem + '.danmaku.xml', danmakuAss: stem + '.missing.ass',
      percent: 100, bytes: 5, total: 5, createdAt: 1,
    }, await refetchSidecars(A, out.path));
    expect(updated).toMatchObject([
      { kind: 'media', actualFormat: null, sourceId: null, cid: null, bytes: 5 },
      { kind: 'cover', status: 'missing', path: null, reason: '文件为空或路径指向目录' },
      { kind: 'danmaku_xml', status: 'saved', cid: null },
      { kind: 'danmaku_ass', status: 'missing', path: null, reason: '文件不存在或无法读取' },
      { kind: 'subtitle', actualFormat: null, sourceId: A, cid: 111, language: 'zh' },
    ]);
  } finally {
    rmSync(stem + '.danmaku.ass', { recursive: true, force: true });
  }
});

test('任务保留真实产物，补取失败清掉旧路径和计数，恢复后清掉旧警告', async () => {
  mockBili();
  const priorStore = process.env.VDL_STORE;
  const store = join(dir, 'jobs.json');
  process.env.VDL_STORE = store;
  saveConfig({ outDir: dir });
  const stem = join(dir, `${A}_Alpha_1080P`);
  writeFileSync(`${stem}.mp4`, 'original video');
  const { startServer } = await import('../src/server');
  const server = startServer({ port: 0, token: 'test-token' });
  // 只在平台端打桩，客户端仍经过真实队列、重取接口和历史持久化。
  const api = async (path: string, body?: object) => {
    const response = await originalFetch(`http://127.0.0.1:${server.port}/api/jobs${path}`, {
      headers: { 'X-VDL-Token': 'test-token' },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
    expect(response.ok).toBe(true);
    return (await response.json() as any).job;
  };
  try {
    let job = await api('', { url: A, formatId: 'bili-1920', cover: true, subs: true, danmaku: true });
    const path = `/${job.id}`;
    for (let i = 0; i < 50 && ['queued', 'running'].includes(job.status); i++) {
      await Bun.sleep(10);
      job = await api(path);
    }
    expect(job).toMatchObject({
      status: 'done', skipped: true, cover: true, coverPath: `${stem}.png`,
      srt: `${stem}.srt`, srtCount: 1, srtLang: 'zh', srtReason: null, srtStatus: 'saved', srtCid: 111,
      danmaku: true, danmakuXml: `${stem}.danmaku.xml`, danmakuAss: `${stem}.danmaku.ass`, danmakuCount: 1,
    });
    expect(job.artifacts).toMatchObject([
      { kind: 'video', platform: 'bilibili', sourceId: A, cid: 111, requestedFormat: 'bili-1920',
        actualFormat: 'bili-1920', status: 'saved', ext: 'mp4', bytes: 14, path: stem + '.mp4', reason: null },
      { kind: 'cover', path: job.coverPath },
      { kind: 'subtitle', language: 'zh', path: job.srt },
      { kind: 'danmaku_xml', path: job.danmakuXml },
      { kind: 'danmaku_ass', path: job.danmakuAss },
    ]);
    mockBili(undefined, true);
    const failed = await api(`${path}/sidecar`, {});
    expect(failed).toMatchObject({ srt: null, srtCount: 0, srtReason: '字幕正文 HTTP 500' });
    expect(failed.warnings.join(' ')).toContain('HTTP 500');
    expect(failed.artifacts[2]).toMatchObject({
      kind: 'subtitle', status: 'missing', path: null, bytes: null, reason: failed.srtReason,
    });
    expect(JSON.parse(readFileSync(store, 'utf8')).jobs[0]).toMatchObject({
      srt: null, srtCount: 0, artifacts: failed.artifacts,
    });
    mockBili();
    await api(`${path}/sidecar`, {});
    expect(await api(path)).toMatchObject({
      srt: `${stem}.srt`, srtCount: 1, srtReason: null, warnings: [], artifacts: job.artifacts,
    });
  } finally {
    await server.stop(true);
    if (priorStore === undefined) delete process.env.VDL_STORE;
    else process.env.VDL_STORE = priorStore;
  }
});

test('字幕列表请求失败时给出重取提示，不能断言稿件没有字幕', async () => {
  mockBili(async () => { throw new Error('offline'); });
  const outDir = join(dir, 'sub-list-fail');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, `${A}_Alpha_1080P.mp4`), 'original video');
  const out = await getBilibiliApi(A, 'bili-1920', outDir, { subs: true });
  expect(out.srtReason).toContain('请求失败');
  expect(out.srt).toBeNull();
  expect(out.bytes).toBe(14);
});

test('字幕下载失败不把轨道数当成已保存行数，不丢主文件', async () => {
  mockBili(undefined, true);
  const outDir = join(dir, 'sub-dl-fail');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, `${A}_Alpha_1080P.mp4`), 'original video');
  const out = await getBilibiliApi(A, 'bili-1920', outDir, { subs: true });
  expect(out.srt).toBeNull(); expect(out.srtCount).toBe(0);
  expect(out.warnings.join(' ')).toContain('字幕'); expect(out.bytes).toBe(14);
});

test('ffmpeg 不可用保留音视频分离流，不留下貌似成功的 mp4', async () => {
  mockBili();
  process.env.VDL_FFMPEG = join(dir, 'missing-ffmpeg.exe');
  const output = join(dir, 'merge-failure');
  await expect(getBilibiliApi(A, 'bili-1920', output)).rejects.toMatchObject({ code: 'ffmpeg_missing' });
  const dest = join(output, `${A}_Alpha_1080P.mp4`);
  expect(existsSync(dest)).toBe(false);
  expect(readFileSync(dest + '.video.m4s', 'utf8')).toBe('track');
  expect(readFileSync(dest + '.audio.m4s', 'utf8')).toBe('track');
});

test('200 HTML 错误页不能覆盖有效封面；附属失败只返回警告', async () => {
  const dest = join(dir, 'existing.mp4');
  writeFileSync(dest, 'video'); writeFileSync(join(dir, 'existing.jpg'), 'keep image');
  globalThis.fetch = (async () => new Response('<html>error</html>')) as typeof fetch;
  const out = await saveCover(dest, 'https://media.invalid/image', 'https://example.invalid');
  expect(out.cover).toBeNull(); expect(out.warnings).toHaveLength(1);
  expect(readFileSync(join(dir, 'existing.jpg'), 'utf8')).toBe('keep image');
  expect(readFileSync(dest, 'utf8')).toBe('video');
});

test('CLI 多语言多格式参数解析与服务端多轨任务、按轨补取持久化', async () => {
  expect(positionalArgs(['get', '--sub-lang', 'zh-CN,en', '--sub-format', 'srt,json', `https://www.bilibili.com/video/${A}`]))
    .toEqual([`https://www.bilibili.com/video/${A}`]);
  expect(cliOptions(['get', '--sub-lang', 'zh-CN', A])).toMatchObject({ subs: true, subLang: 'zh-CN' });
  const parsed = cliOptions(['get', '--sub-lang', 'zh-CN', '--sub-lang', 'en-US,zh-CN', '--sub-format', 'srt,txt,json', A]);
  expect(parsed).toMatchObject({ subs: true, subLangs: ['zh-CN', 'en-US'], subFormats: ['srt', 'txt', 'json'] });
  expect(() => cliOptions(['get', '--sub-format', 'srt,ass', A])).toThrow();
  expect(() => cliOptions(['get', A, '--sub-lang'])).toThrow();
  expect(() => cliOptions(['get', A, '--sub-format'])).toThrow();

  const priorStore = process.env.VDL_STORE;
  const caseDir = join(dir, 'multi-track');
  mkdirSync(caseDir, { recursive: true });
  const store = join(caseDir, 'jobs.json');
  process.env.VDL_STORE = store;
  process.env.LOCALAPPDATA = join(caseDir, 'empty-user');
  saveConfig({ outDir: caseDir });

  globalThis.fetch = (async (input: any) => {
    const url = new URL(String(input));
    const reply = (data: any) => Response.json({ code: 0, data });
    if (url.pathname === '/x/web-interface/view') {
      return reply({ aid: 1, title: 'Multi', pic: 'https://media.invalid/cover', pages: [{ page: 1, cid: 111 }], duration: 10 });
    }
    if (url.pathname === '/x/player/playurl') {
      return reply({ timelength: 10000, dash: {
        video: [{ width: 1920, height: 1080, codecs: 'avc1', bandwidth: 100, baseUrl: 'https://media.invalid/video' }],
        audio: [{ bandwidth: 10, codecs: 'mp4a', baseUrl: 'https://media.invalid/audio' }],
      } });
    }
    if (url.pathname === '/x/web-interface/nav') {
      return reply({ wbi_img: {
        img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
        sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
      } });
    }
    if (url.pathname === '/x/player/wbi/v2') {
      return reply({ aid: 1, cid: 111, subtitle: { subtitles: [
        { lan: 'zh', subtitle_url: 'https://media.invalid/zh' },
        { lan: 'en', subtitle_url: 'https://media.invalid/en' },
      ] } });
    }
    if (url.pathname === '/zh') return Response.json({ body: [{ from: 0, to: 1, content: '中文一句' }] });
    if (url.pathname === '/en') return Response.json({ body: [{ from: 0, to: 1, content: 'English line' }] });
    throw new Error('未模拟的请求 ' + url.pathname);
  }) as typeof fetch;

  const { startServer } = await import('../src/server');
  const server = startServer({ port: 0, token: 'test-token' });
  const reqJson = async (path: string, body?: object) => {
    const response = await originalFetch(`http://127.0.0.1:${server.port}${path}`, {
      headers: { 'X-VDL-Token': 'test-token' },
      ...(body !== undefined ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, data: await response.json() as any };
  };
  try {
    const created = await reqJson('/api/jobs', {
      url: A, formatId: 'subtitle', subLangs: ['zh', 'en', 'fr'], subFormats: ['srt', 'txt', 'json'],
    });
    expect(created.status).toBe(202);
    let job = created.data.job;
    for (let i = 0; i < 50 && ['queued', 'running'].includes(job.status); i++) {
      await Bun.sleep(10);
      job = (await reqJson(`/api/jobs/${job.id}`)).data.job;
    }
    expect(job.status).toBe('done');
    expect(job.subtitles).toHaveLength(9);
    expect(job.artifacts).toHaveLength(9);
    expect(job.artifacts.filter((a: any) => a.status === 'saved')).toHaveLength(6);
    expect(job.artifacts.filter((a: any) => a.status === 'missing')).toMatchObject([
      { language: 'fr', subtitleFormat: 'srt', code: 'language_unavailable' },
      { language: 'fr', subtitleFormat: 'txt', code: 'language_unavailable' },
      { language: 'fr', subtitleFormat: 'json', code: 'language_unavailable' },
    ]);

    const cliPayload = downloadJson({
      source: { platform: 'bilibili', sourceId: A, actualFormat: 'subtitle', primary: null },
      path: job.path, bytes: job.bytes, subtitles: job.subtitles,
      srt: job.srt, srtStatus: job.srtStatus, srtCid: job.srtCid, srtCount: job.srtCount, srtLang: job.srtLang, srtReason: job.srtReason,
    }, 'subtitle', parsed);
    expect(cliPayload.subtitles).toHaveLength(9);
    expect(cliPayload.artifacts).toHaveLength(9);

    const videoStem = join(caseDir, `${A}_Multi_1080P`);
    writeFileSync(`${videoStem}.mp4`, 'video');
    const videoRes = await reqJson('/api/jobs', { url: A, formatId: 'bili-1920' });
    expect(videoRes.status).toBe(202);
    let videoJob = videoRes.data.job;
    for (let i = 0; i < 50 && ['queued', 'running'].includes(videoJob.status); i++) {
      await Bun.sleep(10);
      videoJob = (await reqJson(`/api/jobs/${videoJob.id}`)).data.job;
    }
    expect(videoJob.status).toBe('done');

    const badSidecar = await reqJson(`/api/jobs/${videoJob.id}/sidecar`, { subFormats: ['vtt'] });
    expect(badSidecar.status).toBe(400);
    expect(badSidecar.data.error.code).toBe('bad_input');

    const refetched = await reqJson(`/api/jobs/${videoJob.id}/sidecar`, {
      subLangs: ['zh', 'en'], subFormats: ['srt', 'json'],
    });
    expect(refetched.status).toBe(200);
    expect(refetched.data.job).toMatchObject({
      subLangs: ['zh', 'en'], subFormats: ['srt', 'json'], srtStatus: 'saved', srtLang: 'zh',
    });
    expect(refetched.data.job.artifacts.filter((a: any) => a.kind === 'subtitle' && a.status === 'saved')).toHaveLength(4);
    expect(existsSync(`${videoStem}.en.json`)).toBe(true);
    const persisted = JSON.parse(readFileSync(store, 'utf8')).jobs.find((j: any) => j.id === videoJob.id);
    expect(persisted.subLangs).toEqual(['zh', 'en']);
    expect(persisted.subFormats).toEqual(['srt', 'json']);
  } finally {
    await server.stop(true);
    if (priorStore === undefined) delete process.env.VDL_STORE;
    else process.env.VDL_STORE = priorStore;
  }
});
