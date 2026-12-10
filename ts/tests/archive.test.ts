import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findArchivedArtifact, listArchivedArtifacts, recordArtifacts, reserveMediaDestination } from '../src/core/archive';
import { releaseDest } from '../src/core/dest';
import { buildArtifacts } from '../src/core/artifacts';
import { saveConfig } from '../src/core/config';
import { getBilibiliApi } from '../src/engines/bilibili_api';
import { getNetease } from '../src/engines/netease';
import { FFMPEG_PATH } from './env';

const originalFetch = globalThis.fetch;
const originalLocal = process.env.LOCALAPPDATA;
const originalStore = process.env.VDL_STORE;
const originalArchive = process.env.VDL_ARCHIVE;
const originalAuth = process.env.VDL_AUTH_DIR;

let dir: string;
let swappedParts: boolean;
let calls: string[];

const BV = 'BV1234567890';

function mockBili(extraRoutes?: (url: URL) => Response | null) {
  calls = [];
  globalThis.fetch = (async (input: any) => {
    const url = new URL(String(input));
    calls.push(url.pathname);
    if (extraRoutes) {
      const hit = extraRoutes(url);
      if (hit) return hit;
    }
    const ok = (data: object) => Response.json({ code: 0, data });
    if (url.pathname === '/x/web-interface/view') {
      const pages = swappedParts
        ? [{ page: 1, cid: 222, duration: 100 }, { page: 2, cid: 111, duration: 100 }]
        : [{ page: 1, cid: 111, duration: 100 }, { page: 2, cid: 222, duration: 100 }];
      return ok({ bvid: BV, aid: 88, title: 'ArchiveTest', duration: 200, pages });
    }
    if (url.pathname === '/x/player/playurl') {
      const cid = Number(url.searchParams.get('cid'));
      return ok({
        timelength: 100_000,
        dash: {
          video: [{ width: 1920, height: 1080, codecs: 'avc1', bandwidth: 80, baseUrl: `https://media.invalid/video-${cid}` }],
          audio: [],
        },
      });
    }
    if (url.pathname === '/video-111') return new Response('video-cid-111');
    if (url.pathname === '/video-222') return new Response('video-cid-222');
    if (url.pathname === '/x/web-interface/nav') {
      return ok({ wbi_img: { img_url: 'a'.repeat(32) + '.png', sub_url: 'b'.repeat(32) + '.png' } });
    }
    if (url.pathname === '/x/player/wbi/v2') {
      const cid = Number(url.searchParams.get('cid'));
      return ok({
        aid: 88, bvid: BV, cid,
        subtitle: {
          subtitles: [
            { lan: 'zh-CN', subtitle_url: `https://media.invalid/zh-${cid}` },
            { lan: 'en', subtitle_url: `https://media.invalid/en-${cid}` },
            { lan: 'ai-zh', subtitle_url: `https://media.invalid/auto-${cid}` },
          ],
        },
      });
    }
    if (url.pathname.startsWith('/zh-')) {
      const cid = url.pathname.slice(4);
      return Response.json({ body: [{ from: 1, to: 98, content: `中文-${cid}` }] });
    }
    if (url.pathname.startsWith('/en-')) {
      const cid = url.pathname.slice(4);
      return Response.json({ body: [{ from: 1, to: 98, content: `English-${cid}` }] });
    }
    throw new Error('未模拟的请求 ' + url.href);
  }) as typeof fetch;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vdacc-archive-'));
  process.env.LOCALAPPDATA = join(dir, 'local');
  process.env.VDL_AUTH_DIR = join(dir, 'auth');
  process.env.VDL_STORE = join(dir, 'ts-jobs.json');
  process.env.VDL_ARCHIVE = join(dir, 'ts-archive.sqlite');
  swappedParts = false;
  calls = [];
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalLocal === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = originalLocal;
  if (originalStore === undefined) delete process.env.VDL_STORE; else process.env.VDL_STORE = originalStore;
  if (originalArchive === undefined) delete process.env.VDL_ARCHIVE; else process.env.VDL_ARCHIVE = originalArchive;
  if (originalAuth === undefined) delete process.env.VDL_AUTH_DIR; else process.env.VDL_AUTH_DIR = originalAuth;
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('移除单份字幕后只补缺件，其余文件 mtime 不变，全齐时零查轨请求，force 强制重拉', async () => {
  mockBili();
  const outDir = join(dir, 'out');
  const opts = { subLangs: ['zh-CN', 'en'], subFormats: ['srt', 'json'] as const };
  const first = await getBilibiliApi(`${BV}?p=1`, 'subtitle', outDir, opts);
  expect(first.skipped).toBe(false);
  expect(first.subtitles.filter((s) => s.status === 'saved')).toHaveLength(4);
  expect(calls.filter((p) => p === '/x/player/playurl')).toHaveLength(0);

  const zhSrt = join(outDir, `${BV}_ArchiveTest_P1_subtitle.zh-CN.srt`);
  const zhJson = join(outDir, `${BV}_ArchiveTest_P1_subtitle.zh-CN.json`);
  const enSrt = join(outDir, `${BV}_ArchiveTest_P1_subtitle.en.srt`);
  const enJson = join(outDir, `${BV}_ArchiveTest_P1_subtitle.en.json`);
  const mtimeBefore = {
    zhSrt: statSync(zhSrt).mtimeMs,
    zhJson: statSync(zhJson).mtimeMs,
    enJson: statSync(enJson).mtimeMs,
  };

  await Bun.sleep(25);
  rmSync(enSrt);
  calls = [];

  const backfill = await getBilibiliApi(`${BV}?p=1`, 'subtitle', outDir, opts);
  expect(backfill.skipped).toBe(false);
  expect(existsSync(enSrt)).toBe(true);
  expect(readFileSync(enSrt, 'utf8')).toContain('English-111');
  expect(statSync(zhSrt).mtimeMs).toBe(mtimeBefore.zhSrt);
  expect(statSync(zhJson).mtimeMs).toBe(mtimeBefore.zhJson);
  expect(statSync(enJson).mtimeMs).toBe(mtimeBefore.enJson);
  expect(calls).not.toContain('/zh-111');
  expect(calls).toContain('/en-111');
  expect(calls).not.toContain('/x/player/playurl');

  const backfillArtifacts = buildArtifacts(backfill, 'subtitle', opts);
  expect(backfillArtifacts.find((a) => a.path === zhSrt)?.skipped).toBe(true);
  expect(backfillArtifacts.find((a) => a.path === enJson)?.skipped).toBe(true);
  expect(backfillArtifacts.find((a) => a.path === enSrt)?.skipped).toBeUndefined();

  await Bun.sleep(25);
  calls = [];
  const allHit = await getBilibiliApi(`${BV}?p=1`, 'subtitle', outDir, opts);
  expect(allHit.skipped).toBe(true);
  expect(calls).toEqual(['/x/web-interface/view']);
  expect(statSync(zhSrt).mtimeMs).toBe(mtimeBefore.zhSrt);

  await Bun.sleep(25);
  calls = [];
  const forced = await getBilibiliApi(`${BV}?p=1`, 'subtitle', outDir, { ...opts, force: true });
  expect(forced.skipped).toBe(false);
  expect(calls).toContain('/x/player/wbi/v2');
  expect(calls).toContain('/zh-111');
  expect(calls).toContain('/en-111');
});

test('文件同长度篡改被 SHA256 检出并自动重拉修复', async () => {
  mockBili();
  const outDir = join(dir, 'tamper');
  const opts = { subLangs: ['zh-CN', 'en'] };
  await getBilibiliApi(`${BV}?p=1`, 'subtitle', outDir, opts);
  const zhSrt = join(outDir, `${BV}_ArchiveTest_P1_subtitle.zh-CN.srt`);
  const enSrt = join(outDir, `${BV}_ArchiveTest_P1_subtitle.en.srt`);
  const origEn = readFileSync(enSrt, 'utf8');
  // 保持完全相同的字节长度，但修改内容使 SHA256 失效。
  const tampered = origEn.replace('English', 'XXXXXXX');
  expect(Buffer.byteLength(tampered)).toBe(Buffer.byteLength(origEn));
  const zhMtime = statSync(zhSrt).mtimeMs;
  writeFileSync(enSrt, tampered, 'utf8');

  await Bun.sleep(25);
  calls = [];
  const repaired = await getBilibiliApi(`${BV}?p=1`, 'subtitle', outDir, opts);
  expect(repaired.skipped).toBe(false);
  expect(calls).not.toContain('/zh-111');
  expect(calls).toContain('/en-111');
  expect(readFileSync(enSrt, 'utf8')).toBe(origEn);
  expect(statSync(zhSrt).mtimeMs).toBe(zhMtime);
});

test('主媒体档案验坏时实际修复，下载失败保留旧文件与档案', async () => {
  const outDir = join(dir, 'damaged-media');
  mkdirSync(outDir, { recursive: true });
  const path = join(outDir, 'sample.m4a');
  const original = Buffer.from('mock-audio-source');
  const opts = { fileTemplate: 'new-name' };
  const query = { platform: 'bilibili', sourceId: BV, cid: 111, kind: 'audio', actualFormat: 'audio', outDir };
  writeFileSync(path, original);
  recordArtifacts([{
    ...query, kind: 'audio', requestedFormat: 'audio', ext: 'm4a', status: 'saved',
    path, bytes: original.length, reason: null,
  }], outDir);
  writeFileSync(path, 'x');
  let available = false;
  mockBili((url) => {
    if (url.pathname === '/x/player/playurl') {
      return Response.json({ code: 0, data: { dash: { audio: [{ bandwidth: 128000, baseUrl: 'https://media.invalid/audio' }] } } });
    }
    if (url.pathname === '/audio') return available ? new Response(original) : new Response(null, { status: 503 });
    return null;
  });
  expect(findArchivedArtifact(query)).toBeNull();
  await expect(getBilibiliApi(BV, 'audio', outDir, opts)).rejects.toThrow();
  expect(calls).toContain('/audio');
  expect(readFileSync(path, 'utf8')).toBe('x');
  expect(findArchivedArtifact(query)).toBeNull();

  available = true;
  const repaired = await getBilibiliApi(BV, 'audio', outDir, opts);
  expect(repaired.skipped).toBe(false);
  expect(repaired.path).toBe(path);
  expect(readFileSync(path)).toEqual(original);
  expect(findArchivedArtifact(query)?.bytes).toBe(original.length);
  expect((await getBilibiliApi(BV, 'audio', outDir, opts)).skipped).toBe(true);
});

test('主媒体预留只复用实际核对的目标，并兼容旧版未入档文件', () => {
  const outDir = join(dir, 'reservation');
  mkdirSync(outDir);
  const path = join(outDir, 'sample.mp4');
  const identity = { platform: 'douyin', sourceId: '123', kind: 'video', actualFormat: 'hd', outDir };
  writeFileSync(path, 'legacy-media');
  const legacy = reserveMediaDestination(identity, path);
  try { expect(legacy.reuse).toBe(true); }
  finally { releaseDest(legacy.dest); }
  recordArtifacts([{
    ...identity, kind: 'video', requestedFormat: 'hd', ext: 'mp4', status: 'saved',
    path, bytes: 12, reason: null,
  }], outDir);
  const first = reserveMediaDestination(identity, path);
  try {
    const second = reserveMediaDestination(identity, path);
    try {
      expect(second.dest).not.toBe(first.dest);
      expect(second.reuse).toBe(false);
    } finally { releaseDest(second.dest); }
  } finally { releaseDest(first.dest); }
  const foreign = reserveMediaDestination({ ...identity, sourceId: '456' }, path);
  try {
    expect(foreign.dest).not.toBe(path);
    expect(foreign.reuse).toBe(false);
  } finally { releaseDest(foreign.dest); }
});

test.skipIf(!FFMPEG_PATH)('B 站分 P 调换顺序后按 CID 精准匹配与避让，不误复用也不覆盖旧 P 文件', async () => {
  const mkMp4 = (name: string, color: string) => {
    const file = join(dir, name);
    const run = Bun.spawnSync([
      FFMPEG_PATH!, '-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=${color}:size=32x32:rate=1:duration=1`,
      '-c:v', 'mpeg4', file,
    ]);
    expect(run.exitCode).toBe(0);
    return readFileSync(file);
  };
  const v111 = mkMp4('src111.mp4', 'black');
  const v222 = mkMp4('src222.mp4', 'white');
  mockBili((url) => {
    if (url.pathname === '/video-111') return new Response(v111);
    if (url.pathname === '/video-222') return new Response(v222);
    return null;
  });
  const outDir = join(dir, 'reorder');
  const firstSub = await getBilibiliApi(`${BV}?p=1`, 'subtitle', outDir, { subLang: 'zh-CN' });
  expect(readFileSync(firstSub.path, 'utf8')).toContain('中文-111');
  const firstVid = await getBilibiliApi(`${BV}?p=1`, 'bili-1920', outDir, {});
  expect(firstVid.skipped).toBe(false);

  // 平台调换 P1 与 P2：现在 ?p=1 是 cid=222，?p=2 是 cid=111。
  swappedParts = true;
  calls = [];

  const newP1Sub = await getBilibiliApi(`${BV}?p=1`, 'subtitle', outDir, { subLang: 'zh-CN' });
  expect(newP1Sub.skipped).toBe(false);
  expect(newP1Sub.srtCid).toBe(222);
  expect(newP1Sub.path).toContain('_cid222.');
  expect(readFileSync(newP1Sub.path, 'utf8')).toContain('中文-222');
  expect(readFileSync(firstSub.path, 'utf8')).toContain('中文-111');

  const newP1Vid = await getBilibiliApi(`${BV}?p=1`, 'bili-1920', outDir, {});
  expect(newP1Vid.skipped).toBe(false);
  expect(newP1Vid.path).toContain('_cid222.');
  expect(newP1Vid.path).not.toBe(firstVid.path);

  calls = [];
  const movedOldSub = await getBilibiliApi(`${BV}?p=2`, 'subtitle', outDir, { subLang: 'zh-CN' });
  expect(movedOldSub.skipped).toBe(true);
  expect(movedOldSub.path).toBe(firstSub.path);
  expect(calls).toEqual(['/x/web-interface/view']);

  calls = [];
  const movedOldVid = await getBilibiliApi(`${BV}?p=2`, 'bili-1920', outDir, {});
  expect(movedOldVid.skipped).toBe(true);
  expect(movedOldVid.path).toBe(firstVid.path);
  expect(calls.filter((p) => p === '/x/player/playurl' || p.startsWith('/video-'))).toHaveLength(0);
});

test('超过 100 条热历史窗口后，持久档案仍可按产物复用（零重写、零正文请求）', async () => {
  mockBili();
  const outDir = join(dir, 'over100');
  mkdirSync(outDir, { recursive: true });
  saveConfig({ outDir });

  // 先预置 105 条已完成占位任务到 ts-jobs.json。
  const dummyJobs = Array.from({ length: 105 }, (_, i) => ({
    id: (i + 1).toString(16).padStart(8, '0'),
    url: `https://example.invalid/dummy-${i}`,
    formatId: 'test',
    status: 'done',
    percent: 100,
    bytes: 1,
    total: 1,
    createdAt: i + 1,
    finishedAt: i + 2,
  }));
  writeFileSync(process.env.VDL_STORE!, JSON.stringify({ jobs: dummyJobs }));

  const { startServer } = await import('../src/server');
  const server = startServer({ port: 0, token: 'arch-token' });
  const req = async (path: string, body?: object) => {
    const res = await originalFetch(`http://127.0.0.1:${server.port}${path}`, {
      headers: { 'X-VDL-Token': 'arch-token' },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, data: await res.json() as any };
  };
  const waitDone = async (id: string) => {
    let job: any;
    for (let i = 0; i < 60; i++) {
      job = (await req(`/api/jobs/${id}`)).data.job;
      if (!['queued', 'running'].includes(job.status)) return job;
      await Bun.sleep(15);
    }
    return job;
  };
  try {
    const first = await req('/api/jobs', {
      url: `${BV}?p=1`, formatId: 'subtitle', subLangs: ['zh-CN', 'en'], subFormats: ['srt', 'json'],
    });
    expect(first.status).toBe(202);
    const done1 = await waitDone(first.data.job.id);
    expect(done1.status).toBe('done');
    expect(done1.artifacts.filter((a: any) => a.status === 'saved')).toHaveLength(4);
    const mtimeZh = statSync(done1.srt).mtimeMs;

    // 推送 105 个相同类型的占位失败/完成不再挤出？直接用 105 个新任务（模拟或重开）把 done1 挤出 100 条热历史：
    // 先停服，在 jobs.json 尾部追加 105 条终态任务再重启，saveStore 后 done1 已彻底不在最近 100 条内。
    await server.stop(true);
    const currentStore = JSON.parse(readFileSync(process.env.VDL_STORE!, 'utf8'));
    const evicted = [
      ...currentStore.jobs,
      ...dummyJobs.map((j, idx) => ({ ...j, id: (1000 + idx).toString(16).padStart(8, '0') })),
    ].slice(-100);
    expect(evicted.some((j: any) => j.id === done1.id)).toBe(false);
    writeFileSync(process.env.VDL_STORE!, JSON.stringify({ jobs: evicted }));

    const server2 = startServer({ port: 0, token: 'arch-token' });
    try {
      const req2 = async (path: string, body?: object) => {
        const res = await originalFetch(`http://127.0.0.1:${server2.port}${path}`, {
          headers: { 'X-VDL-Token': 'arch-token' },
          ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
        });
        return { status: res.status, data: await res.json() as any };
      };
      calls = [];
      const second = await req2('/api/jobs', {
        url: `${BV}?p=1`, formatId: 'subtitle', subLangs: ['zh-CN', 'en'], subFormats: ['srt', 'json'],
      });
      // done1 已不在最近 100 条中，因此会建新任务，但引擎命中持久档案直接复用零请求。
      expect(second.data.reused).toEqual([]);
      let done2: any;
      for (let i = 0; i < 60; i++) {
        done2 = (await req2(`/api/jobs/${second.data.job.id}`)).data.job;
        if (!['queued', 'running'].includes(done2.status)) break;
        await Bun.sleep(15);
      }
      expect(done2.status).toBe('done');
      expect(done2.skipped).toBe(true);
      expect(done2.artifacts.every((a: any) => a.status === 'saved' && a.skipped === true)).toBe(true);
      expect(calls).toEqual(['/x/web-interface/view']);
      expect(statSync(done1.srt).mtimeMs).toBe(mtimeZh);
    } finally {
      await server2.stop(true);
    }
  } finally {
    await server.stop(true).catch(() => {});
  }
});

test('网易云歌词按文件补缺且不改写原词，旧无档案文件可正常登记与兼容', async () => {
  const outDir = join(dir, 'netease');
  let lyricHits = 0;
  globalThis.fetch = (async (input: any) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/song/detail/') {
      return Response.json({ songs: [{ id: 9988, name: 'Song', ar: [{ name: 'Singer' }] }] });
    }
    if (url.pathname === '/api/song/lyric') {
      lyricHits += 1;
      return Response.json({ lrc: { lyric: '[00:01]原文' }, tlyric: { lyric: '[00:01]译文' } });
    }
    throw new Error('unexpected ' + url.href);
  }) as typeof fetch;

  const getOpts = { lyricsOnly: true, translateLyrics: true };
  const artifactOpts = { lyricsOnly: true, lyricsTranslate: true };
  const first = await getNetease('https://music.163.com/song?id=9988', null, outDir, getOpts);
  recordArtifacts(buildArtifacts(first, null, artifactOpts), outDir);
  const [lrcPath, zhPath] = first.lyricsFiles!;
  const origMtime = statSync(lrcPath).mtimeMs;

  await Bun.sleep(25);
  rmSync(zhPath);
  const second = await getNetease('https://music.163.com/song?id=9988', null, outDir, getOpts);
  recordArtifacts(buildArtifacts(second, null, artifactOpts), outDir);
  expect(second.skipped).toBe(false);
  expect(existsSync(zhPath)).toBe(true);
  expect(statSync(lrcPath).mtimeMs).toBe(origMtime);
  expect(lyricHits).toBe(2);

  await Bun.sleep(25);
  const third = await getNetease('https://music.163.com/song?id=9988', null, outDir, getOpts);
  expect(third.skipped).toBe(true);
  expect(lyricHits).toBe(2);

  // 旧无档案文件场景：全新输出目录下预先存在手写文件，首次跑仍能正常工作并登记档案。
  const legacyDir = join(dir, 'legacy-compat');
  mkdirSync(legacyDir, { recursive: true });
  mockBili();
  writeFileSync(join(legacyDir, `${BV}_ArchiveTest_P1_subtitle.zh-CN.srt`), 'legacy');
  const legacyOut = await getBilibiliApi(`${BV}?p=1`, 'subtitle', legacyDir, { subLang: 'zh-CN' });
  expect(legacyOut.skipped).toBe(false);
  expect(readFileSync(legacyOut.path, 'utf8')).toContain('中文-111');
  expect(findArchivedArtifact({
    platform: 'bilibili', sourceId: BV, cid: 111, kind: 'subtitle',
    language: 'zh-CN', ext: 'srt', actualFormat: 'subtitle', outDir: legacyDir,
  })).not.toBeNull();
  expect(listArchivedArtifacts({ outDir: legacyDir })).toHaveLength(1);
});
