import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordArtifacts } from '../src/core/archive';
import {
  createMediaClip, parseTimestampMs, readMediaChapters, resolveClipWindow, selectMediaArtifact,
} from '../src/core/clip';
import { activeDestCount } from '../src/core/dest';
import { runFfmpeg } from '../src/core/ffmpeg';
import type { DownloadArtifact } from '../src/core/types';

const TMP = mkdtempSync(join(tmpdir(), 'vdl-clip-test-'));
const OUT = join(TMP, 'out');
const OUTSIDE = join(TMP, 'outside');
const VIDEO = join(OUT, 'sample.mp4');
const AUDIO = join(OUT, 'sample.m4a');
const META = join(OUT, 'sample.metadata.json');
const OUTSIDE_VIDEO = join(OUTSIDE, 'secret.mp4');
const PORT = 18500 + Math.floor(Math.random() * 1500);
const TOKEN = 'clip-test-token';
const BASE = `http://127.0.0.1:${PORT}`;

const SAVED_ENV: Record<string, string | undefined> = {};
const ENV_KEYS = ['LOCALAPPDATA', 'VDL_AUTH_DIR', 'VDL_STORE', 'VDL_BATCH_STORE', 'VDL_PRESETS_FILE', 'VDL_ARCHIVE'];
let serverProc: ReturnType<typeof Bun.spawn> | null = null;

function videoArtifact(path = VIDEO): DownloadArtifact {
  return {
    kind: 'video',
    platform: 'bilibili',
    sourceId: 'BV1clipTest01',
    requestedFormat: 'bili-1920',
    actualFormat: 'bili-1920',
    status: 'saved',
    path,
    bytes: statSync(path).size,
    ext: 'mp4',
    reason: null,
    cid: 9001,
  };
}

function audioArtifact(path = AUDIO): DownloadArtifact {
  return {
    kind: 'audio',
    platform: 'netease',
    sourceId: '123456',
    requestedFormat: 'standard',
    actualFormat: 'm4a',
    status: 'saved',
    path,
    bytes: statSync(path).size,
    ext: 'm4a',
    reason: null,
  };
}

function isJpeg(filePath: string): boolean {
  const buf = readFileSync(filePath);
  return buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8;
}

async function waitUp() {
  for (let i = 0; i < 100; i += 1) {
    try {
      const res = await fetch(`${BASE}/api/health`, { headers: { 'X-VDL-Token': TOKEN } });
      if (res.ok) return;
    } catch { /* 等待启动 */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('clip test server 未在 10s 内启动');
}

beforeAll(async () => {
  for (const key of ENV_KEYS) SAVED_ENV[key] = process.env[key];
  process.env.LOCALAPPDATA = join(TMP, 'user');
  process.env.VDL_AUTH_DIR = join(TMP, 'auth');
  process.env.VDL_STORE = join(TMP, 'jobs.json');
  process.env.VDL_BATCH_STORE = join(TMP, 'batches.json');
  process.env.VDL_PRESETS_FILE = join(TMP, 'presets.json');
  delete process.env.VDL_ARCHIVE;

  mkdirSync(OUT, { recursive: true });
  mkdirSync(OUTSIDE, { recursive: true });

  const mkVideo = await runFfmpeg([
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc=duration=5:size=320x240:rate=15',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest',
    VIDEO,
  ]);
  expect(mkVideo.code).toBe(0);

  const mkAudio = await runFfmpeg([
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
    '-c:a', 'aac', AUDIO,
  ]);
  expect(mkAudio.code).toBe(0);

  writeFileSync(OUTSIDE_VIDEO, readFileSync(VIDEO));
  writeFileSync(META, JSON.stringify({
    chapters: [
      { title: '开场', startMs: 0, endMs: 2000 },
      { title: '正片', startMs: 2000, endMs: 4500 },
    ],
  }));

  const vidArt = videoArtifact(VIDEO);
  recordArtifacts([vidArt], OUT);

  serverProc = Bun.spawn([
    process.execPath,
    join(import.meta.dir, '..', 'src', 'server.ts'),
    '--port', String(PORT), '--token', TOKEN,
    '-o', OUT,
  ], {
    cwd: join(import.meta.dir, '..'),
    env: {
      ...process.env,
      LOCALAPPDATA: process.env.LOCALAPPDATA,
      VDL_AUTH_DIR: process.env.VDL_AUTH_DIR,
      VDL_STORE: process.env.VDL_STORE,
      VDL_BATCH_STORE: process.env.VDL_BATCH_STORE,
      VDL_PRESETS_FILE: process.env.VDL_PRESETS_FILE,
      VDL_ALLOW_ORIGIN: '',
    },
    stdout: 'ignore',
    stderr: 'ignore',
  });
  await waitUp();
});

afterAll(async () => {
  try { serverProc?.kill(); } catch { /* ignore */ }
  await serverProc?.exited;
  for (const key of ENV_KEYS) {
    if (SAVED_ENV[key] === undefined) delete process.env[key];
    else process.env[key] = SAVED_ENV[key];
  }
  rmSync(TMP, { recursive: true, force: true });
});

describe('clip 纯函数', () => {
  test('parseTimestampMs 支持毫秒数字、秒数字符串与 MM:SS / HH:MM:SS(.mmm)', () => {
    expect(parseTimestampMs(1500)).toBe(1500);
    expect(parseTimestampMs('12.5')).toBe(12500);
    expect(parseTimestampMs('01:02.5')).toBe(62500);
    expect(parseTimestampMs('01:02:03.450')).toBe(3723450);
    expect(() => parseTimestampMs(-1)).toThrow();
    expect(() => parseTimestampMs('bad')).toThrow();
  });

  test('resolveClipWindow 处理 pad_ms 钳制、章节互斥与时长上限', () => {
    const win = resolveClipWindow({ from_ms: 2000, to_ms: 4000, pad_ms: 5000 });
    expect(win).toEqual({ from_ms: 0, to_ms: 9000, duration_ms: 9000 });

    const chWin = resolveClipWindow(
      { chapter_index: 2, pad_ms: 500 },
      [{ title: '开场', startMs: 0, endMs: 2000 }, { title: '正片', startMs: 2000, endMs: 4500 }],
    );
    expect(chWin).toEqual({ from_ms: 1500, to_ms: 5000, duration_ms: 3500, chapterTitle: '正片' });

    expect(() => resolveClipWindow({ chapter_index: 1, from_ms: 0, to_ms: 1000 }, [{ title: 'A', startMs: 0, endMs: 2000 }])).toThrow();
    expect(() => resolveClipWindow({ from_ms: 3000, to_ms: 2000 })).toThrow();
    expect(() => resolveClipWindow({ from_ms: 0, to_ms: 31 * 60 * 1000 })).toThrow();
  });

  test('selectMediaArtifact 按 video > media > audio 选取已保存产物', () => {
    const base = { platform: 'bilibili', sourceId: 'x', requestedFormat: null, actualFormat: null, bytes: 1, ext: 'mp4', reason: null };
    const picked = selectMediaArtifact([
      { ...base, kind: 'audio', status: 'saved', path: AUDIO, ext: 'm4a' },
      { ...base, kind: 'video', status: 'missing', path: null },
      { ...base, kind: 'media', status: 'saved', path: VIDEO },
    ]);
    expect(picked.kind).toBe('media');
    expect(() => selectMediaArtifact([{ ...base, kind: 'subtitle', status: 'saved', path: META, ext: 'json' }])).toThrow();
  });
});

describe('clip 安全与 ffmpeg 端到端', () => {
  test('拒绝目录外路径与符号链接', async () => {
    await expect(createMediaClip({
      outDir: OUT,
      candidates: [videoArtifact(OUTSIDE_VIDEO)],
      from_ms: 0,
      to_ms: 1000,
    })).rejects.toMatchObject({ code: 'forbidden' });

    const linkPath = join(OUT, 'sym.mp4');
    let symlinkCreated = false;
    try {
      symlinkSync(OUTSIDE_VIDEO, linkPath, 'file');
      symlinkCreated = true;
    } catch {
      // Windows 非管理员环境下创建文件符号链接可能报 EPERM
    }
    if (symlinkCreated) {
      await expect(createMediaClip({
        outDir: OUT,
        candidates: [{ ...videoArtifact(linkPath), path: linkPath }],
        from_ms: 0,
        to_ms: 1000,
      })).rejects.toMatchObject({ code: 'forbidden' });
      rmSync(linkPath, { force: true });
    }

    const symDirRoot = join(TMP, 'sym-out');
    const targetDir = join(TMP, 'sym-target');
    mkdirSync(symDirRoot, { recursive: true });
    mkdirSync(targetDir, { recursive: true });
    const symClips = join(symDirRoot, '_clips');
    symlinkSync(targetDir, symClips, process.platform === 'win32' ? 'junction' : 'dir');
    const localVideo = join(symDirRoot, 'v.mp4');
    writeFileSync(localVideo, readFileSync(VIDEO));
    await expect(createMediaClip({
      outDir: symDirRoot,
      candidates: [videoArtifact(localVideo)],
      from_ms: 0,
      to_ms: 1000,
    })).rejects.toMatchObject({ code: 'forbidden' });
  });

  test('真实 ffmpeg 切片（copy 与 reencode）、关键帧、拼图与章节读取', async () => {
    const clipCopy = await createMediaClip({
      outDir: OUT,
      candidates: [videoArtifact()],
      mode: 'clip',
      start: '00:01',
      end: '00:03',
    });
    expect(clipCopy.ok).toBe(true);
    expect(clipCopy.artifacts[0].kind).toBe('clip');
    expect(clipCopy.path).toContain('_clips');
    expect(statSync(clipCopy.path).size).toBeGreaterThan(0);

    const clipEnc = await createMediaClip({
      outDir: OUT,
      candidates: [videoArtifact()],
      mode: 'clip',
      from_ms: 500,
      to_ms: 2500,
      reencode: true,
    });
    expect(clipEnc.ok).toBe(true);
    expect(statSync(clipEnc.path).size).toBeGreaterThan(0);

    const metaArt: DownloadArtifact = {
      kind: 'metadata', platform: 'bilibili', sourceId: 'BV1clipTest01',
      requestedFormat: null, actualFormat: 'metadata', status: 'saved',
      path: META, bytes: statSync(META).size, ext: 'json', reason: null, cid: 9001,
    };
    const chapters = await readMediaChapters(VIDEO, [videoArtifact(), metaArt], OUT);
    expect(chapters.length).toBe(2);
    const clipCh = await createMediaClip({
      outDir: OUT,
      candidates: [videoArtifact(), metaArt],
      chapter_index: 2,
      mode: 'clip',
    });
    expect(clipCh.range.chapterTitle).toBe('正片');
    expect(statSync(clipCh.path).size).toBeGreaterThan(0);

    const frames = await createMediaClip({
      outDir: OUT,
      candidates: [videoArtifact()],
      mode: 'frames',
      from_ms: 0,
      to_ms: 5000,
      count: 3,
      width: 240,
      format: 'jpg',
    });
    expect(frames.artifacts.length).toBe(3);
    frames.artifacts.forEach((art, i) => {
      expect(art.kind).toBe('frame');
      expect(art.index).toBe(i + 1);
      expect(isJpeg(art.path!)).toBe(true);
    });

    const sheet = await createMediaClip({
      outDir: OUT,
      candidates: [videoArtifact()],
      mode: 'contact_sheet',
      from_ms: 0,
      to_ms: 5000,
      count: 4,
      cols: 2,
      width: 240,
      format: 'jpg',
    });
    expect(sheet.artifacts.length).toBe(1);
    expect(sheet.artifacts[0].kind).toBe('contact_sheet');
    expect(isJpeg(sheet.path)).toBe(true);

    expect(activeDestCount()).toBe(0);
  });

  test('纯音频拒绝抽取关键帧与拼图', async () => {
    await expect(createMediaClip({
      outDir: OUT,
      candidates: [audioArtifact()],
      mode: 'frames',
      from_ms: 0,
      to_ms: 2000,
    })).rejects.toMatchObject({ code: 'unsupported' });

    await expect(createMediaClip({
      outDir: OUT,
      candidates: [audioArtifact()],
      mode: 'contact_sheet',
      from_ms: 0,
      to_ms: 2000,
    })).rejects.toMatchObject({ code: 'unsupported' });
  });

  test('隔离 server POST /api/clip 拒绝任意 path 并支持 source_id 切片', async () => {
    const blocked = await fetch(`${BASE}/api/clip`, {
      method: 'POST',
      headers: { 'X-VDL-Token': TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: VIDEO, from_ms: 0, to_ms: 1000 }),
    });
    expect(blocked.status).toBe(400);

    const health = await (await fetch(`${BASE}/api/health`, {
      headers: { 'X-VDL-Token': TOKEN },
    })).json() as any;
    expect(health.capabilities.clip).toBe(true);

    const okRes = await fetch(`${BASE}/api/clip`, {
      method: 'POST',
      headers: { 'X-VDL-Token': TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        platform: 'bilibili',
        source_id: 'BV1clipTest01',
        cid: 9001,
        mode: 'contact_sheet',
        from_ms: 0,
        to_ms: 4000,
        count: 4,
        cols: 2,
        width: 240,
      }),
    });
    expect(okRes.status).toBe(200);
    const data = await okRes.json() as any;
    expect(data.schema).toBe(2);
    expect(data.ok).toBe(true);
    expect(data.artifacts[0].kind).toBe('contact_sheet');
    expect(isJpeg(data.path)).toBe(true);
  });
});
