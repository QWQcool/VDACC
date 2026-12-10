import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { hasArchivedItem, recordArtifacts } from '../src/core/archive';
import { inferBatchItemIdentity, resolveBatchSource } from '../src/core/batch_plan';
import type { DownloadArtifact } from '../src/core/types';
import { handleRpc } from '../src/mcp';
import { startServer } from '../src/server';

const TMP = mkdtempSync(join(tmpdir(), 'vdacc-batch-inc-'));
const OUT = join(TMP, 'out');
const prevEnv = {
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  VDL_STORE: process.env.VDL_STORE,
  VDL_BATCH_STORE: process.env.VDL_BATCH_STORE,
  VDL_ARCHIVE: process.env.VDL_ARCHIVE,
  VDL_PRESETS_FILE: process.env.VDL_PRESETS_FILE,
};

function makeSavedArtifact(partial: Partial<DownloadArtifact> & {
  platform: string;
  sourceId: string;
  kind: DownloadArtifact['kind'];
  path: string;
}): DownloadArtifact {
  const bytes = Buffer.byteLength(partial.path);
  writeFileSync(partial.path, partial.path, 'utf8');
  return {
    platform: partial.platform,
    sourceId: partial.sourceId,
    kind: partial.kind,
    status: 'saved',
    requestedFormat: partial.requestedFormat ?? null,
    actualFormat: partial.actualFormat ?? 'default',
    path: partial.path,
    bytes,
    ext: partial.ext ?? partial.path.split('.').pop() ?? null,
    reason: null,
    ...(partial.cid !== undefined ? { cid: partial.cid } : {}),
    ...(partial.language !== undefined ? { language: partial.language } : {}),
    ...(partial.subtitleFormat !== undefined ? { subtitleFormat: partial.subtitleFormat } : {}),
  };
}

beforeAll(() => {
  mkdirSync(OUT, { recursive: true });
  process.env.LOCALAPPDATA = join(TMP, 'user');
  process.env.VDL_STORE = join(TMP, 'jobs.json');
  process.env.VDL_BATCH_STORE = join(TMP, 'batches.json');
  delete process.env.VDL_ARCHIVE;
  process.env.VDL_PRESETS_FILE = join(TMP, 'presets.json');
});

afterAll(() => {
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete (process.env as any)[k];
    else (process.env as any)[k] = v;
  }
  try { rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('4.5.1 列表增量同步（ts-archive.sqlite + batch --only-new）', () => {
  test('多链接与网易云歌单：过滤档案已落盘项，删磁盘文件后自动重新纳入', async () => {
    const f1 = join(OUT, 'song-1001.flac');
    const f2 = join(OUT, 'song-1002.flac');
    recordArtifacts([
      makeSavedArtifact({ platform: 'netease', sourceId: '1001', kind: 'audio', path: f1, ext: 'flac' }),
      makeSavedArtifact({ platform: 'netease', sourceId: '1002', kind: 'audio', path: f2, ext: 'flac' }),
    ], OUT);

    expect(inferBatchItemIdentity({ url: 'https://music.163.com/#/song?id=1001' }))
      .toEqual({ platform: 'netease', sourceId: '1001' });
    expect(hasArchivedItem({ platform: 'netease', sourceId: '1001', outDir: OUT })).toBe(true);

    const urls = [
      'https://music.163.com/#/song?id=1001',
      'https://music.163.com/#/song?id=1002',
      'https://music.163.com/#/song?id=1003',
      'https://music.163.com/#/song?id=1004',
      'https://music.163.com/#/song?id=1005',
    ];

    const preview1 = await resolveBatchSource({ urls, onlyNew: true, outDir: OUT }, 'preview');
    expect(preview1.onlyNew).toBe(true);
    expect(preview1.archivedSkipped).toBe(2);
    expect(preview1.items.map((it) => it.index)).toEqual([3, 4, 5]);
    expect(preview1.warnings.some((w) => w.includes('跳过 2 条'))).toBe(true);

    // 删除 f2 后，第 2 首必须重新出现在增量列表里
    unlinkSync(f2);
    const preview2 = await resolveBatchSource({ urls, onlyNew: true, outDir: OUT }, 'preview');
    expect(preview2.archivedSkipped).toBe(1);
    expect(preview2.items.map((it) => it.index)).toEqual([2, 3, 4, 5]);
  });

  test('按目标产物种类与 B 站 CID 精确判重：仅下字幕不屏蔽视频，P1 不屏蔽 P2', async () => {
    const subFile = join(OUT, 'BV1subOnly01.zh-CN.srt');
    const p1Video = join(OUT, 'BV1multiP001_p1.mp4');
    recordArtifacts([
      makeSavedArtifact({
        platform: 'bilibili', sourceId: 'BV1subOnly01', cid: 9001, kind: 'subtitle',
        language: 'zh-CN', subtitleFormat: 'srt', path: subFile, ext: 'srt',
      }),
      makeSavedArtifact({
        platform: 'bilibili', sourceId: 'BV1multiP001', cid: 2001, kind: 'video',
        path: p1Video, ext: 'mp4',
      }),
    ], OUT);

    // BV1subOnly01 只有字幕没有视频：默认媒体增量仍应包含它；纯字幕/bili-subs 预设则跳过它
    const mediaPreview = await resolveBatchSource({
      urls: ['https://www.bilibili.com/video/BV1subOnly01'],
      onlyNew: true,
      outDir: OUT,
    }, 'preview');
    expect(mediaPreview.archivedSkipped).toBe(0);
    expect(mediaPreview.items).toHaveLength(1);

    const subsPreview = await resolveBatchSource({
      items: [{ url: 'https://www.bilibili.com/video/BV1subOnly01', cid: 9001 }],
      onlyNew: true,
      outDir: OUT,
      preset: 'bili-subs',
    }, 'preview');
    expect(subsPreview.archivedSkipped).toBe(1);
    expect(subsPreview.items).toHaveLength(0);

    // 多 P 带明确 cid：P1(2001) 跳过，P2(2002) 保留
    const partsPreview = await resolveBatchSource({
      kind: 'parts',
      items: [
        { index: 1, url: 'https://www.bilibili.com/video/BV1multiP001?p=1', name: 'P1', platform: 'bilibili', sourceId: 'BV1multiP001', cid: 2001, state: 'ok' },
        { index: 2, url: 'https://www.bilibili.com/video/BV1multiP001?p=2', name: 'P2', platform: 'bilibili', sourceId: 'BV1multiP001', cid: 2002, state: 'ok' },
      ],
      onlyNew: true,
      outDir: OUT,
    }, 'preview');
    expect(partsPreview.archivedSkipped).toBe(1);
    expect(partsPreview.items).toHaveLength(1);
    expect(partsPreview.items[0].cid).toBe(2002);

    // 普通多链接没有实时 CID；P1 的归档不足以跳过明确请求的 P2。
    const p1 = 'https://www.bilibili.com/video/BV1multiP001?p=1';
    const p2 = 'https://www.bilibili.com/video/BV1multiP001?p=2';
    const source = { urls: [p1, p2], onlyNew: true, outDir: OUT };
    const fetchBefore = globalThis.fetch;
    let views = 0;
    let offline = false;
    try {
      globalThis.fetch = (async (input) => {
        expect(new URL(String(input)).pathname).toBe('/x/web-interface/view');
        views++;
        if (offline) throw new Error('offline');
        return Response.json({ code: 0, data: {
          bvid: 'BV1multiP001', aid: 1234, title: '两集',
          pages: [{ page: 1, cid: 2001 }, { page: 2, cid: 2002 }],
        } });
      }) as typeof fetch;
      const multi = await resolveBatchSource(source, 'submit');
      expect(views).toBe(1);
      expect(multi.items.map((i) => i.url)).toEqual([p2]);
      expect(multi.archivedSkipped).toBe(1);

      // 仅 P2 已归档。裸 BV 和省略 ?p 的链接都指向 P1，三个链接共用一次同稿查询。
      unlinkSync(p1Video);
      recordArtifacts([makeSavedArtifact({
        platform: 'bilibili', sourceId: 'BV1multiP001', cid: 2002, kind: 'video',
        path: join(OUT, 'BV1multiP001-p2.mp4'), ext: 'mp4',
      })], OUT);
      const bare = 'BV1multiP001';
      const defaultPage = p1.split('?')[0];
      const withDefault = await resolveBatchSource({ ...source, urls: [bare, defaultPage, p2] }, 'preview');
      expect(withDefault.items.map((i) => i.url)).toEqual([bare, defaultPage]);
      expect(withDefault.archivedSkipped).toBe(1);
      expect(views).toBe(2);

      offline = true;
      const fallback = await resolveBatchSource(source, 'submit');
      expect(fallback.items.map((i) => i.url)).toEqual([p1, p2]);
      expect(views).toBe(3);
    } finally { globalThis.fetch = fetchBefore; }
  });

  test('B 站收藏夹跨页增量扫描：第 1 页全已归档时自动向后翻页找出第 2 页新增条目', async () => {
    // 预先把第 1 页 20 条全部落盘归档
    const archivedArts: DownloadArtifact[] = [];
    for (let i = 1; i <= 20; i++) {
      const bvid = `BV1favP1${String(i).padStart(4, '0')}`;
      archivedArts.push(makeSavedArtifact({
        platform: 'bilibili', sourceId: bvid, cid: 50000 + i, kind: 'video',
        path: join(OUT, `${bvid}.mp4`), ext: 'mp4',
      }));
    }
    recordArtifacts(archivedArts, OUT);

    const origFetch = globalThis.fetch;
    const requestedPages: number[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(u);
      const pn = Number(parsed.searchParams.get('pn') || '1');
      requestedPages.push(pn);
      if (pn === 1) {
        return new Response(JSON.stringify({
          code: 0,
          data: {
            info: { title: '学习收藏夹', media_count: 23, upper: { name: '测试UP' } },
            has_more: true,
            medias: Array.from({ length: 20 }, (_, idx) => ({
              bvid: `BV1favP1${String(idx + 1).padStart(4, '0')}`,
              title: `旧视频 ${idx + 1}`,
              duration: 60,
              attr: 0,
              upper: { name: 'UP' },
            })),
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        code: 0,
        data: {
          info: { title: '学习收藏夹', media_count: 23, upper: { name: '测试UP' } },
          has_more: false,
          medias: [
            { bvid: 'BV1favNew0001', title: '新视频 A', duration: 90, attr: 0, upper: { name: 'UP' } },
            { bvid: 'BV1favNew0002', title: '新视频 B', duration: 90, attr: 0, upper: { name: 'UP' } },
            { bvid: 'BV1favNew0003', title: '新视频 C', duration: 90, attr: 0, upper: { name: 'UP' } },
          ],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    try {
      const preview = await resolveBatchSource({
        url: 'https://space.bilibili.com/12345/favlist?fid=88888',
        onlyNew: true,
        outDir: OUT,
        limit: 10,
      }, 'preview');
      expect(requestedPages).toEqual([1, 2]);
      expect(preview.kind).toBe('collection');
      expect(preview.total).toBe(23);
      expect(preview.archivedSkipped).toBe(20);
      expect(preview.selectedTotal).toBe(3);
      expect(preview.items.map((it) => it.sourceId)).toEqual(['BV1favNew0001', 'BV1favNew0002', 'BV1favNew0003']);
      expect(preview.items.map((it) => it.index)).toEqual([21, 22, 23]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('跨入口联调：HTTP /api/batches、CLI --only-new、MCP only_new 与全量最新 upToDate=true', async () => {
    const dy1 = join(OUT, 'dy_inc_1.mp4');
    const dy2 = join(OUT, 'dy_inc_2.mp4');
    recordArtifacts([
      makeSavedArtifact({ platform: 'douyin', sourceId: '7555000000000000001', kind: 'video', path: dy1, ext: 'mp4' }),
      makeSavedArtifact({ platform: 'douyin', sourceId: '7555000000000000002', kind: 'video', path: dy2, ext: 'mp4' }),
    ], OUT);

    const token = 'test-inc-token';
    const srv = startServer({ port: 0, token, outDir: OUT });
    const base = `http://127.0.0.1:${srv.port}`;
    const call = async (path: string, body?: unknown, method = 'POST') => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { 'x-vdl-token': token, 'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, data: await res.json() as any };
    };

    try {
      // 顺带验证 HTTP /api/settings 拒绝远程修改 transcribe 命令
      const badSettings = await call('/api/settings', { transcribe: { enabled: true, command: 'calc' } }, 'PATCH');
      expect(badSettings.status).toBe(400);
      expect(badSettings.data.error?.message).toContain('安全边界');

      // 1. HTTP preview 增量过滤
      const prev = await call('/api/batches/preview', {
        urls: [
          'https://www.douyin.com/video/7555000000000000001',
          'https://www.douyin.com/video/7555000000000000003',
        ],
        onlyNew: true,
      });
      expect(prev.status).toBe(200);
      expect(prev.data.archivedSkipped).toBe(1);
      expect(prev.data.items).toHaveLength(1);
      expect(prev.data.items[0].url).toContain('7555000000000000003');

      // 2. HTTP submit 全部已落盘时返回 200 upToDate=true（不报错、不建空批次）
      const upToDate = await call('/api/batches', {
        urls: [
          'https://www.douyin.com/video/7555000000000000001',
          'https://www.douyin.com/video/7555000000000000002',
        ],
        onlyNew: true,
      });
      expect(upToDate.status).toBe(200);
      expect(upToDate.data.ok).toBe(true);
      expect(upToDate.data.upToDate).toBe(true);
      expect(upToDate.data.archivedSkipped).toBe(2);
      expect(upToDate.data.batch).toBeNull();

      // 3. MCP batch(action="submit", only_new=true) 透传并返回干净的 upToDate 结果
      const mcpRes = await handleRpc({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'batch',
          arguments: {
            action: 'submit',
            urls: [
              'https://www.douyin.com/video/7555000000000000001',
              'https://www.douyin.com/video/7555000000000000002',
            ],
            only_new: true,
          },
        },
      }, {
        call: async (p, init) => call(p, init?.body, init?.method || 'GET'),
      });
      expect((mcpRes as any).result.isError).toBeUndefined();
      const mcpPayload = JSON.parse((mcpRes as any).result.content[0].text);
      expect(mcpPayload.upToDate).toBe(true);
      expect(mcpPayload.archivedSkipped).toBe(2);

      // 4. CLI batch --only-new --json 在全部已归档时正常退出 0 且输出 upToDate=true
      const cli = Bun.spawnSync([
        process.execPath,
        'ts/src/cli.ts',
        'batch',
        'https://www.douyin.com/video/7555000000000000001',
        'https://www.douyin.com/video/7555000000000000002',
        '-o', OUT,
        '--only-new',
        '--json',
      ], {
        env: { ...process.env },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(cli.exitCode).toBe(0);
      const cliJson = JSON.parse(new TextDecoder().decode(cli.stdout));
      expect(cliJson.ok).toBe(true);
      expect(cliJson.upToDate).toBe(true);
      expect(cliJson.archivedSkipped).toBe(2);
    } finally {
      srv.stop(true);
    }
  });
});
