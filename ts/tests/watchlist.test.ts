import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordArtifacts } from '../src/core/archive';
import { resolveBatchSource } from '../src/core/batch_plan';
import { deletePreset, savePreset } from '../src/core/presets';
import {
  addWatchItem, getWatchItem, inferWatchTarget, isWatchItemDue,
  listWatchlist, removeWatchItem, syncWatchlist, updateWatchItem,
} from '../src/core/watchlist';
import type { DownloadArtifact } from '../src/core/types';

const TMP = mkdtempSync(join(tmpdir(), 'vdl-watch-test-'));
const OUT = join(TMP, 'out');
const WATCH_FILE = join(TMP, 'watchlist.json');
const PORT = 19000 + Math.floor(Math.random() * 900);
const TOKEN = 'watch-test-token';
const BASE = `http://127.0.0.1:${PORT}`;
const ENV_KEYS = [
  'LOCALAPPDATA', 'VDL_AUTH_DIR', 'VDL_STORE', 'VDL_BATCH_STORE',
  'VDL_PRESETS_FILE', 'VDL_WATCHLIST_FILE', 'VDL_ARCHIVE', 'VDACC_BASE_URL', 'VDACC_TOKEN',
];
const SAVED_ENV: Record<string, string | undefined> = {};
let serverProc: ReturnType<typeof Bun.spawn> | null = null;

function childEnv() {
  const env: Record<string, string | undefined> = {
    ...process.env,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    VDL_AUTH_DIR: process.env.VDL_AUTH_DIR,
    VDL_STORE: process.env.VDL_STORE,
    VDL_BATCH_STORE: process.env.VDL_BATCH_STORE,
    VDL_PRESETS_FILE: process.env.VDL_PRESETS_FILE,
    VDL_WATCHLIST_FILE: process.env.VDL_WATCHLIST_FILE,
    VDL_ALLOW_ORIGIN: '',
  };
  delete env.VDL_ARCHIVE;
  delete env.VDACC_BASE_URL;
  delete env.VDACC_TOKEN;
  return env;
}

async function waitUp() {
  for (let i = 0; i < 100; i += 1) {
    try {
      const res = await fetch(`${BASE}/api/health`, { headers: { 'X-VDL-Token': TOKEN } });
      if (res.ok) return;
    } catch { /* 等待服务启动 */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('watchlist test server 未在 10s 内启动');
}

beforeAll(async () => {
  for (const k of ENV_KEYS) SAVED_ENV[k] = process.env[k];
  process.env.LOCALAPPDATA = join(TMP, 'user');
  process.env.VDL_AUTH_DIR = join(TMP, 'auth');
  process.env.VDL_STORE = join(TMP, 'jobs.json');
  process.env.VDL_BATCH_STORE = join(TMP, 'batches.json');
  process.env.VDL_PRESETS_FILE = join(TMP, 'presets.json');
  process.env.VDL_WATCHLIST_FILE = WATCH_FILE;
  delete process.env.VDL_ARCHIVE;
  delete process.env.VDACC_BASE_URL;
  delete process.env.VDACC_TOKEN;

  mkdirSync(OUT, { recursive: true });

  serverProc = Bun.spawn([
    process.execPath,
    join(import.meta.dir, '..', 'src', 'server.ts'),
    '--port', String(PORT), '--token', TOKEN,
    '-o', OUT,
  ], {
    cwd: join(import.meta.dir, '..'),
    env: childEnv() as Record<string, string>,
    stdout: 'ignore',
    stderr: 'ignore',
  });
  await waitUp();
});

afterAll(async () => {
  try { serverProc?.kill(); } catch { /* ignore */ }
  await serverProc?.exited;
  for (const k of ENV_KEYS) {
    if (SAVED_ENV[k] === undefined) delete process.env[k];
    else process.env[k] = SAVED_ENV[k];
  }
  rmSync(TMP, { recursive: true, force: true });
});

describe('watchlist 识别与 CRUD', () => {
  test('inferWatchTarget 识别支持列表并拒绝不支持或任意链接', () => {
    expect(inferWatchTarget('https://space.bilibili.com/1/favlist?fid=100').kind).toBe('collection');
    expect(inferWatchTarget('https://music.163.com/#/playlist?id=200').kind).toBe('playlist');
    expect(inferWatchTarget('https://music.163.com/#/album?id=300').kind).toBe('album');
    expect(inferWatchTarget('https://www.bilibili.com/video/BV1234567890').kind).toBe('parts');

    expect(() => inferWatchTarget('https://space.bilibili.com/1/channel/seriesdetail?sid=1')).toThrow(/系列/);
    expect(() => inferWatchTarget('https://www.kuwo.cn/playlist_detail/123')).toThrow(/酷我歌单/);
    expect(() => inferWatchTarget('https://example.com/random')).toThrow();
  });

  test('CRUD、查重、预设校验、已删预设容忍与损坏文件报错', () => {
    const file = join(TMP, 'crud-watch.json');
    savePreset({ id: 'tmp-watch-preset', name: '临时预设', metadata: true });

    const auto = addWatchItem({
      url: 'https://space.bilibili.com/1/favlist?fid=100',
      name: '收藏夹 A',
      preset: 'tmp-watch-preset',
    }, file);
    expect(auto.id).toMatch(/^w_[0-9a-f]{8}$/);
    expect(auto.enabled).toBe(true);

    const custom = addWatchItem({
      id: 'my-list',
      url: 'https://music.163.com/#/playlist?id=200',
      intervalMin: 60,
    }, file);
    expect(custom.id).toBe('my-list');

    expect(() => addWatchItem({
      id: 'my-list',
      url: 'https://music.163.com/#/album?id=300',
    }, file)).toThrow(/已存在/);
    expect(() => addWatchItem({
      url: 'https://space.bilibili.com/1/favlist?fid=100/',
    }, file)).toThrow(/已在关注清单/);
    expect(() => addWatchItem({
      url: 'https://music.163.com/#/album?id=999',
      preset: 'missing-preset',
    }, file)).toThrow(/未找到下载预设/);

    deletePreset('tmp-watch-preset');
    expect(listWatchlist(file).length).toBe(2);

    const updated = updateWatchItem('my-list', { enabled: false, name: '歌单 B', intervalMin: 0 }, file);
    expect(updated.enabled).toBe(false);
    expect(updated.name).toBe('歌单 B');
    expect(getWatchItem('my-list', file)?.intervalMin).toBe(0);

    expect(removeWatchItem('my-list', file)).toBe(true);
    expect(removeWatchItem('my-list', file)).toBe(false);

    const badFile = join(TMP, 'bad-watch.json');
    writeFileSync(badFile, '{broken');
    expect(() => listWatchlist(badFile)).toThrow(/watchlist\.json/);
  });
});

describe('watchlist 增量检查与同步编排', () => {
  test('preview / sync / 真实归档跳过与失效条目 / dueOnly / 单项错误隔离', async () => {
    const file = join(TMP, 'sync-watch.json');
    const favUrl = 'https://space.bilibili.com/1/favlist?fid=555';
    addWatchItem({ id: 'fav1', url: favUrl, name: '测试收藏', intervalMin: 60 }, file);

    // 1. 首次 preview：发现 2 条可下新增
    const pv1 = await syncWatchlist({ outDir: OUT, preview: true, file }, {
      resolveSource: async () => ({
        kind: 'collection',
        title: '测试收藏',
        sourceUrl: favUrl,
        total: 2,
        selectedTotal: 2,
        offset: 0,
        limit: 20,
        hasMore: false,
        nextOffset: null,
        onlyNew: true,
        archivedSkipped: 0,
        warnings: [],
        items: [
          { index: 1, url: 'https://www.bilibili.com/video/BV1watch00001', name: 'V1', platform: 'bilibili', sourceId: 'BV1watch00001', state: 'ok' },
          { index: 2, url: 'https://www.bilibili.com/video/BV1watch00002', name: 'V2', platform: 'bilibili', sourceId: 'BV1watch00002', state: 'ok' },
        ],
      }),
      now: () => 1_000_000,
    });
    expect(pv1.ok).toBe(true);
    expect(pv1.upToDate).toBe(false);
    expect(pv1.totalNew).toBe(2);
    expect(getWatchItem('fav1', file)?.lastStatus).toBe('updates_available');

    // 2. 执行同步：调用 submitBatch 并记录 lastBatchId
    let submitCalls = 0;
    const sy1 = await syncWatchlist({ outDir: OUT, preview: false, file }, {
      resolveSource: async () => ({
        kind: 'collection',
        title: '测试收藏',
        sourceUrl: favUrl,
        total: 2,
        selectedTotal: 2,
        offset: 0,
        limit: 20,
        hasMore: false,
        nextOffset: null,
        onlyNew: true,
        archivedSkipped: 0,
        warnings: [],
        items: [
          { index: 1, url: 'https://www.bilibili.com/video/BV1watch00001', name: 'V1', platform: 'bilibili', sourceId: 'BV1watch00001', state: 'ok' },
          { index: 2, url: 'https://www.bilibili.com/video/BV1watch00002', name: 'V2', platform: 'bilibili', sourceId: 'BV1watch00002', state: 'ok' },
        ],
      }),
      submitBatch: async () => {
        submitCalls += 1;
        return { batchId: 'b_abc123', failed: 0 };
      },
      now: () => 1_010_000,
    });
    expect(sy1.ok).toBe(true);
    expect(sy1.synced).toBe(1);
    expect(submitCalls).toBe(1);
    expect(getWatchItem('fav1', file)?.lastBatchId).toBe('b_abc123');
    expect(getWatchItem('fav1', file)?.lastStatus).toBe('synced');

    // 3. 落盘真实档案 + 1 条已失效条目：经真实 resolveBatchSource 过滤后应返回 upToDate: true
    for (const bvid of ['BV1watch00001', 'BV1watch00002']) {
      const f = join(OUT, `${bvid}.mp4`);
      writeFileSync(f, `content-${bvid}`);
      const art: DownloadArtifact = {
        kind: 'video', platform: 'bilibili', sourceId: bvid,
        requestedFormat: 'bili-1920', actualFormat: 'bili-1920',
        status: 'saved', path: f, bytes: statSync(f).size, ext: 'mp4', reason: null, cid: 1,
      };
      recordArtifacts([art], OUT);
    }

    let calledOnUpToDate = false;
    const sy2 = await syncWatchlist({ outDir: OUT, preview: false, file }, {
      resolveSource: async (input, mode) => resolveBatchSource({
        ...input,
        url: undefined,
        items: [
          { index: 1, url: 'https://www.bilibili.com/video/BV1watch00001', name: 'V1', platform: 'bilibili', sourceId: 'BV1watch00001', state: 'ok' },
          { index: 2, url: 'https://www.bilibili.com/video/BV1watch00002', name: 'V2', platform: 'bilibili', sourceId: 'BV1watch00002', state: 'ok' },
          { index: 3, url: 'https://www.bilibili.com/video/BV1gone000003', name: 'G1', platform: 'bilibili', sourceId: 'BV1gone000003', state: 'gone' },
        ],
      }, mode),
      submitBatch: async () => {
        calledOnUpToDate = true;
        return { batchId: 'b_never', failed: 0 };
      },
      now: () => 1_020_000,
    });
    expect(calledOnUpToDate).toBe(false);
    expect(sy2.ok).toBe(true);
    expect(sy2.upToDate).toBe(true);
    expect(sy2.totalArchivedSkipped).toBe(2);
    expect(sy2.items[0].unavailableCount).toBe(1);
    expect(getWatchItem('fav1', file)?.lastStatus).toBe('up_to_date');

    // 4. dueOnly：未到期跳过
    expect(isWatchItemDue(getWatchItem('fav1', file)!, 1_020_000 + 5 * 60_000)).toBe(false);
    const notDue = await syncWatchlist({ outDir: OUT, preview: true, dueOnly: true, file }, {
      now: () => 1_020_000 + 5 * 60_000,
    });
    expect(notDue.checked).toBe(0);
    expect(notDue.upToDate).toBe(true);

    // 5. 单项错误隔离
    addWatchItem({ id: 'bad1', url: 'https://music.163.com/#/playlist?id=777', name: '故障项', intervalMin: 0 }, file);
    const isolated = await syncWatchlist({ outDir: OUT, preview: true, file }, {
      resolveSource: async (input) => {
        if (input.url?.includes('777')) throw new Error('network boom');
        return {
          kind: 'collection', title: '测试收藏', total: 0, selectedTotal: 0,
          offset: 0, limit: 20, hasMore: false, nextOffset: null, onlyNew: true, archivedSkipped: 0, warnings: [], items: [],
        };
      },
      now: () => 1_030_000,
    });
    expect(isolated.ok).toBe(false);
    expect(isolated.upToDate).toBe(false);
    expect(isolated.checked).toBe(2);
    expect(isolated.failed).toBe(1);
    expect(isolated.items.find((i) => i.id === 'fav1')?.ok).toBe(true);
    expect(isolated.items.find((i) => i.id === 'bad1')?.ok).toBe(false);
    expect(getWatchItem('bad1', file)?.lastStatus).toBe('error');
  });
});

describe('watchlist HTTP 与 CLI 端到端（隔离环境）', () => {
  test('HTTP /api/watchlist CRUD 与 /api/watchlist/sync', async () => {
    const health = await (await fetch(`${BASE}/api/health`, {
      headers: { 'X-VDL-Token': TOKEN },
    })).json() as any;
    expect(health.capabilities.watchlist).toBe(true);

    const added = await fetch(`${BASE}/api/watchlist`, {
      method: 'POST',
      headers: { 'X-VDL-Token': TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'http-watch',
        url: 'https://space.bilibili.com/1/favlist?fid=900',
        name: 'HTTP 收藏',
        enabled: false,
      }),
    });
    expect(added.status).toBe(201);
    expect(((await added.json()) as any).item.id).toBe('http-watch');

    const listed = await (await fetch(`${BASE}/api/watchlist`, {
      headers: { 'X-VDL-Token': TOKEN },
    })).json() as any;
    expect(listed.items.some((i: any) => i.id === 'http-watch')).toBe(true);

    const patched = await (await fetch(`${BASE}/api/watchlist/http-watch`, {
      method: 'PATCH',
      headers: { 'X-VDL-Token': TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'HTTP 收藏 2' }),
    })).json() as any;
    expect(patched.item.name).toBe('HTTP 收藏 2');

    const synced = await (await fetch(`${BASE}/api/watchlist/sync`, {
      method: 'POST',
      headers: { 'X-VDL-Token': TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ preview: true }),
    })).json() as any;
    expect(synced.ok).toBe(true);
    expect(synced.upToDate).toBe(true);
    expect(synced.checked).toBe(0);

    const del = await fetch(`${BASE}/api/watchlist/http-watch`, {
      method: 'DELETE',
      headers: { 'X-VDL-Token': TOKEN },
    });
    expect(del.status).toBe(200);
  });

  test('CLI watch add/list/remove 与 sync --preview --json', async () => {
    const cli = join(import.meta.dir, '..', 'src', 'cli.ts');
    const run = async (args: string[]) => {
      const p = Bun.spawn([process.execPath, cli, ...args], {
        cwd: join(import.meta.dir, '..'),
        env: childEnv() as Record<string, string>,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const out = await new Response(p.stdout).text();
      const code = await p.exited;
      return { code, out: JSON.parse(out) };
    };

    const addRes = await run([
      'watch', 'add', 'https://music.163.com/#/playlist?id=888',
      '--id', 'cli-watch', '--name', 'CLI 歌单', '--disabled', '--json',
    ]);
    expect(addRes.code).toBe(0);
    expect(addRes.out.item.id).toBe('cli-watch');

    const listRes = await run(['watch', 'list', '--json']);
    expect(listRes.code).toBe(0);
    expect(listRes.out.items.some((i: any) => i.id === 'cli-watch')).toBe(true);

    const syncRes = await run(['sync', '--preview', '--json']);
    expect(syncRes.code).toBe(0);
    expect(syncRes.out.upToDate).toBe(true);
    expect(syncRes.out.checked).toBe(0);

    const rmRes = await run(['watch', 'remove', 'cli-watch', '--json']);
    expect(rmRes.code).toBe(0);
    expect(rmRes.out.removed).toBe(true);

    expect(JSON.parse(readFileSync(WATCH_FILE, 'utf8')).items).toEqual([]);
  });
});
