import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordArtifacts } from '../src/core/archive';
import {
  alignBilingualCues, mergeRegisteredBilingualSubtitles, parseSubtitleFileCues,
  renderBilingualAss, renderBilingualSrt,
} from '../src/core/bilingual_subtitles';
import type { DownloadArtifact } from '../src/core/types';

const TMP = mkdtempSync(join(tmpdir(), 'vdl-b3-test-'));
const OUT = join(TMP, 'out');
const OUTSIDE = join(TMP, 'outside');
const ZH_SRT = join(OUT, 'demo.zh-CN.srt');
const EN_SRT = join(OUT, 'demo.en-US.srt');
const PORT = 19200 + Math.floor(Math.random() * 700);
const TOKEN = 'b3-http-mcp-token';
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

function subArtifact(path: string, language: string, ext: 'srt' | 'json' = 'srt'): DownloadArtifact {
  return {
    kind: 'subtitle',
    platform: 'bilibili',
    sourceId: 'BV1bilingual01',
    requestedFormat: 'subtitle',
    actualFormat: 'subtitle',
    status: 'saved',
    path,
    bytes: statSync(path).size,
    ext,
    reason: null,
    language,
    subtitleFormat: ext,
    cid: 7001,
  };
}

async function waitUp() {
  for (let i = 0; i < 100; i += 1) {
    try {
      const res = await fetch(`${BASE}/api/health`, { headers: { 'X-VDL-Token': TOKEN } });
      if (res.ok) return;
    } catch { /* 等待启动 */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('b3 test server 未在 10s 内启动');
}

beforeAll(async () => {
  for (const k of ENV_KEYS) SAVED_ENV[k] = process.env[k];
  process.env.LOCALAPPDATA = join(TMP, 'user');
  process.env.VDL_AUTH_DIR = join(TMP, 'auth');
  process.env.VDL_STORE = join(TMP, 'jobs.json');
  process.env.VDL_BATCH_STORE = join(TMP, 'batches.json');
  process.env.VDL_PRESETS_FILE = join(TMP, 'presets.json');
  process.env.VDL_WATCHLIST_FILE = join(TMP, 'watchlist.json');
  delete process.env.VDL_ARCHIVE;
  delete process.env.VDACC_BASE_URL;
  delete process.env.VDACC_TOKEN;

  mkdirSync(OUT, { recursive: true });
  mkdirSync(OUTSIDE, { recursive: true });

  writeFileSync(ZH_SRT, [
    '1',
    '00:00:01,000 --> 00:00:03,000',
    '你好 {世界}',
    '',
    '2',
    '00:00:04,000 --> 00:00:06,000',
    '第二句中文',
    '',
  ].join('\n'), 'utf8');

  writeFileSync(EN_SRT, [
    '1',
    '00:00:01,200 --> 00:00:03,100',
    'Hello {world}',
    '',
    '2',
    '00:00:04,400 --> 00:00:06,200',
    'Second English',
    '',
    '3',
    '00:00:09,000 --> 00:00:10,500',
    'Standalone line',
    '',
  ].join('\n'), 'utf8');

  recordArtifacts(
    [subArtifact(ZH_SRT, 'zh-CN'), subArtifact(EN_SRT, 'en-US')],
    OUT,
    { item: { title: '双语测试视频', author: 'UP', sourceUrl: 'https://www.bilibili.com/video/BV1bilingual01' } },
  );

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

describe('双语字幕对齐与渲染', () => {
  test('重叠优先、起点容差、多条归并、未匹配保留与 SRT/ASS 渲染转义', () => {
    const primary = parseSubtitleFileCues(readFileSync(ZH_SRT, 'utf8'), 'srt');
    const secondary = parseSubtitleFileCues(JSON.stringify({
      body: [
        { from: 1.0, to: 1.8, content: 'Part A' },
        { from: 2.0, to: 2.9, content: 'Part B' },
        { from: 6.4, to: 7.0, content: 'Near cue' }, // 仅在无重叠时靠近第 2 条起点？距 4.0 为 2.4s，不匹配
        { from: 4.5, to: 5.9, content: 'Line 2' },
      ],
    }), 'json');

    const { cues, stats } = alignBilingualCues(primary, secondary, { toleranceMs: 600 });
    expect(stats.primaryCount).toBe(2);
    expect(stats.secondaryCount).toBe(4);
    expect(stats.matchedSecondary).toBe(3);
    expect(stats.unmatchedSecondary).toBe(1);
    expect(cues[0].secondary).toBe('Part A\nPart B');
    expect(cues[1].secondary).toBe('Line 2');
    expect(cues[2].primary).toBe('');
    expect(cues[2].secondary).toBe('Near cue');

    const srt = renderBilingualSrt(cues, { order: 'secondary-top' });
    expect(srt).toContain('00:00:01,000 --> 00:00:03,000');
    expect(srt.indexOf('Part A')).toBeLessThan(srt.indexOf('你好 {世界}'));

    const ass = renderBilingualAss(cues);
    expect(ass).toContain('[Script Info]');
    expect(ass).toContain('Style: Primary,');
    expect(ass).toContain('Style: Secondary,');
    expect(ass).toContain('你好 \\{世界\\}\\N{\\rSecondary}Part A\\NPart B');
  });

  test('mergeRegisteredBilingualSubtitles 落盘 SRT+ASS、排除已合并双语轨并拦截越界与符号链接', () => {
    const res = mergeRegisteredBilingualSubtitles({
      outDir: OUT,
      candidates: [subArtifact(ZH_SRT, 'zh-CN'), subArtifact(EN_SRT, 'en-US')],
    });
    expect(res.ok).toBe(true);
    expect(res.primaryLang).toBe('zh-CN');
    expect(res.secondaryLang).toBe('en-US');
    expect(res.artifacts.length).toBe(2);
    for (const art of res.artifacts) {
      expect(existsSync(art.path!)).toBe(true);
      expect(statSync(art.path!).size).toBeGreaterThan(0);
    }

    // 把上次生成的双语产物放回候选里，应被忽略而不会报多轨混淆或递归合并
    const res2 = mergeRegisteredBilingualSubtitles({
      outDir: OUT,
      candidates: [subArtifact(ZH_SRT, 'zh-CN'), subArtifact(EN_SRT, 'en-US'), ...res.artifacts],
      formats: ['srt'],
    });
    expect(res2.primaryLang).toBe('zh-CN');
    expect(res2.secondaryLang).toBe('en-US');

    expect(() => mergeRegisteredBilingualSubtitles({
      outDir: OUT,
      candidates: [subArtifact(ZH_SRT, 'zh-CN')],
    })).toThrow(/至少两轨/);

    const outSub = join(OUTSIDE, 'secret.en-US.srt');
    writeFileSync(outSub, readFileSync(EN_SRT, 'utf8'), 'utf8');
    expect(() => mergeRegisteredBilingualSubtitles({
      outDir: OUT,
      candidates: [subArtifact(ZH_SRT, 'zh-CN'), subArtifact(outSub, 'en-US')],
    })).toThrow(/不在授权输出目录内/);

    const symPath = join(OUT, 'sym.en-US.srt');
    let linked = false;
    try { symlinkSync(outSub, symPath, 'file'); linked = true; } catch { /* Windows 非管理员可能 EPERM */ }
    if (linked) {
      expect(() => mergeRegisteredBilingualSubtitles({
        outDir: OUT,
        candidates: [subArtifact(ZH_SRT, 'zh-CN'), subArtifact(symPath, 'en-US')],
      })).toThrow(/符号链接/);
      rmSync(symPath, { force: true });
    }
  });
});

describe('Streamable HTTP MCP、Resources 与 CLI bilingual（隔离环境）', () => {
  test('HTTP /mcp 鉴权、Origin 防护、会话生命周期、SSE、12 工具与 Resources 读取', async () => {
    const unauth = await fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(unauth.status).toBe(401);

    const evilOrigin = await fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${TOKEN}`,
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(evilOrigin.status).toBe(403);

    const initRes = await fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
      }),
    });
    expect(initRes.status).toBe(200);
    const sid = initRes.headers.get('mcp-session-id');
    expect(sid).toBeTruthy();
    const initJson = await initRes.json() as any;
    expect(initJson.result.protocolVersion).toBe('2025-03-26');
    expect(initJson.result.capabilities.resources).toBeDefined();

    const notifRes = await fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}`, 'Mcp-Session-Id': sid! },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(notifRes.status).toBe(202);

    const listRes = await fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Authorization: `Bearer ${TOKEN}`,
        'Mcp-Session-Id': sid!,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get('content-type')).toContain('text/event-stream');
    const sseText = await listRes.text();
    const dataLine = sseText.split(/\r?\n/).find((l) => l.startsWith('data: '));
    expect(dataLine).toBeTruthy();
    const toolsPayload = JSON.parse(dataLine!.slice(6));
    expect(toolsPayload.result.tools.length).toBe(13);
    expect(toolsPayload.result.tools.map((t: any) => t.name)).toContain('bilingual');
    expect(toolsPayload.result.tools.map((t: any) => t.name)).toContain('export_markdown');

    const callBi = await fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}`, 'Mcp-Session-Id': sid! },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 3, method: 'tools/call',
        params: {
          name: 'bilingual',
          arguments: { platform: 'bilibili', source_id: 'BV1bilingual01', cid: 7001, formats: ['srt', 'ass'] },
        },
      }),
    });
    expect(callBi.status).toBe(200);
    const biJson = await callBi.json() as any;
    expect(biJson.result.isError).toBeUndefined();
    const biData = JSON.parse(biJson.result.content[0].text);
    expect(biData.ok).toBe(true);
    expect(biData.artifacts.length).toBe(2);

    const tplRes = await (await fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}`, 'Mcp-Session-Id': sid! },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'resources/templates/list' }),
    })).json() as any;
    expect(tplRes.result.resourceTemplates[0].uriTemplate).toContain('vdacc://artifact/');

    const resList = await (await fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}`, 'Mcp-Session-Id': sid! },
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'resources/list' }),
    })).json() as any;
    const zhRes = resList.result.resources.find((r: any) => String(r.uri).includes('lang=zh-CN'));
    expect(zhRes).toBeTruthy();

    const readRes = await (await fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}`, 'Mcp-Session-Id': sid! },
      body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'resources/read', params: { uri: zhRes.uri } }),
    })).json() as any;
    expect(readRes.result.contents[0].text).toContain('你好 {世界}');

    const badUri = await (await fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}`, 'Mcp-Session-Id': sid! },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'resources/read', params: { uri: 'file:///etc/passwd' } }),
    })).json() as any;
    expect(badUri.error.code).toBe(-32602);

    const delRes = await fetch(`${BASE}/mcp`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Mcp-Session-Id': sid! },
    });
    expect(delRes.status).toBe(204);

    const expired = await fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}`, 'Mcp-Session-Id': sid! },
      body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'ping' }),
    });
    expect(expired.status).toBe(404);
  });

  test('CLI bilingual <source_id> --json', async () => {
    const cli = join(import.meta.dir, '..', 'src', 'cli.ts');
    const proc = Bun.spawn([
      process.execPath, cli, 'bilingual', 'BV1bilingual01',
      '--platform', 'bilibili', '--cid', '7001',
      '--formats', 'srt,ass', '-o', OUT, '--json',
    ], {
      cwd: join(import.meta.dir, '..'),
      env: childEnv() as Record<string, string>,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const out = await new Response(proc.stdout).text();
    const code = await proc.exited;
    expect(code).toBe(0);
    const parsed = JSON.parse(out);
    expect(parsed.ok).toBe(true);
    expect(parsed.artifacts.length).toBe(2);
  });
});
