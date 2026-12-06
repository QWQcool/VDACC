/**
 * 4.3.3 下载预设与目录/文件名模板测试。
 *
 * 覆盖：
 * 1. 目录/文件名模板白名单、路径穿越拦截、Windows 保留名防撞与变量净化；
 * 2. 内置/自定义预设 CRUD、保护约束与「单次显式 > 预设 > 全局 config」合并优先级；
 * 3. 切换模板后 `ts-archive.sqlite` 既有产物复用与缺失项补下（不破坏历史去重）；
 * 4. CLI / HTTP API / MCP 三个入口的预设与模板参数互通。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, mkdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

import { recordArtifacts } from '../src/core/archive';
import { buildArtifacts } from '../src/core/artifacts';
import { loadConfig, saveConfig } from '../src/core/config';
import { matchActiveJob, reusableHistory } from '../src/core/jobmatch';
import { checkDirTemplate, checkFileTemplate, renderDirSegments, renderFileStem } from '../src/core/naming';
import { assertDirTemplate, resolveTemplateDir, resolveTemplateStem } from '../src/core/output_path';
import { applyPresetOptions, BUILTIN_PRESETS, deletePreset, getPreset, listPresets, savePreset } from '../src/core/presets';
import type { Job } from '../src/core/types';
import { getXiaohongshu } from '../src/engines/xiaohongshu';
import { handleRpc } from '../src/mcp';

const NOTE_ID = '6b123456000000001a2b3c4d';
const NOTE_URL = `https://www.xiaohongshu.com/explore/${NOTE_ID}?xsec_token=tok_tpl`;

const mockNoteHtml = (title: string, author: string) => {
  const state = {
    note: {
      noteDetailMap: {
        [NOTE_ID]: {
          note: {
            noteId: NOTE_ID,
            type: 'normal',
            title,
            desc: '用于验证模板与归档兼容的正文内容',
            time: Date.UTC(2026, 11, 6, 8, 0, 0),
            user: { nickname: author, userId: 'u_tpl' },
            tagList: [{ name: '测试' }],
            imageList: [{
              width: 1080, height: 1440,
              infoList: [{
                imageScene: 'WB_DFT',
                url: 'https://sns-webpic-qc.xhscdn.com/202612060001/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/notes_pre_post/tpl1!nd_dft_wlteh_jpg_3',
              }],
            }],
          },
        },
      },
    },
  };
  return `<html><body><script>window.__INITIAL_STATE__=${JSON.stringify(state)}</script></body></html>`;
};

describe('目录与文件名模板校验和渲染', () => {
  test('拒绝路径穿越、绝对路径、超深层级、未知变量与非法字符', () => {
    for (const bad of [
      '../escape',
      '{platform}/../evil',
      '/abs/dir',
      'C:\\Windows\\System32',
      'a/b/c/d/e',
      '{platform}/{unknown_var}',
      '{platform}/{unclosed',
      '{platform}/bad}brace',
      'ok\0bad',
    ]) {
      expect(checkDirTemplate(bad).ok).toBe(false);
      expect(() => assertDirTemplate(bad)).toThrow();
    }

    for (const badFile of [
      '{author}/{title}',
      '{author}\\{title}',
      '{unknown}_{title}',
      'bad{unclosed',
      'a\0b',
    ]) {
      expect(checkFileTemplate(badFile).ok).toBe(false);
    }

    expect(checkDirTemplate('')).toEqual({ ok: true, template: '' });
    expect(checkDirTemplate('{platform}\\{author}')).toEqual({ ok: true, template: '{platform}/{author}' });
    expect(checkFileTemplate('{date}_{author}_{title}')).toEqual({ ok: true, template: '{date}_{author}_{title}' });
  });

  test('恶意变量值与 Windows 保留名被安全净化且始终落在根输出目录内', () => {
    const root = mkdtempSync(join(tmpdir(), 'vdl-tpl-sec-'));
    try {
      const segs = renderDirSegments('{platform}/{author}/{title}', {
        platform: 'douyin',
        author: '../../etc/passwd',
        title: 'CON',
      });
      expect(segs[0]).toBe('douyin');
      expect(segs[1]).not.toBe('..');
      expect(segs[1]).not.toContain('/');
      expect(segs[1]).not.toContain('\\');
      expect(segs[2]).toBe('_CON');

      const resolvedDir = resolveTemplateDir(root, '{platform}/{author}/{title}', {
        platform: 'douyin',
        author: '..\\..\\Windows',
        title: 'NUL',
      });
      const rel = relative(resolve(root), resolvedDir);
      expect(rel.startsWith('..')).toBe(false);
      expect(resolvedDir.startsWith(resolve(root))).toBe(true);

      expect(renderFileStem('{title}', { title: 'COM1' }, 'fallback')).toBe('_COM1');
      expect(renderFileStem('{date}_{year}_{month}_{id}', { date: '2024-05-06', id: 'abc' }, 'fallback'))
        .toBe('2024-05-06_2024_2024-05_abc');
      expect(resolveTemplateStem('{author}', { author: '   ' }, 'fallback-name')).toBe('unknown');
      expect(resolveTemplateStem('', { author: '甲' }, 'fallback-name')).toBe('fallback-name');
      expect(resolveTemplateStem('...', {}, 'fallback-name')).toBe('fallback-name');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('下载预设 CRUD 与参数优先级', () => {
  let root = '';
  let presetFile = '';
  let configFile = '';

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'vdl-preset-unit-'));
    presetFile = join(root, 'presets.json');
    configFile = join(root, 'config.json');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('内置预设齐全且受保护，自定义预设可保存、覆盖与删除', () => {
    const initial = listPresets(presetFile);
    expect(initial.map((p) => p.id)).toEqual(BUILTIN_PRESETS.map((p) => p.id));
    expect(initial.every((p) => p.builtin)).toBe(true);

    expect(() => savePreset({ id: 'bili-subs', name: '覆盖内置' }, presetFile)).toThrow();
    expect(() => deletePreset('bili-subs', presetFile)).toThrow();
    expect(() => savePreset({ id: 'Bad_Upper', name: '非法 id' }, presetFile)).toThrow();
    expect(() => savePreset({ id: 'bad-tpl', name: '坏模板', dirTemplate: '../evil' }, presetFile)).toThrow();

    const saved = savePreset({
      id: 'my-study',
      name: '我的学习包',
      formatId: 'subtitle',
      subLangs: ['zh-CN', 'en-US'],
      subFormats: ['srt', 'txt'],
      dirTemplate: '{platform}/{author}',
      fileTemplate: '{date}_{title}',
    }, presetFile);
    expect(saved.builtin).toBe(false);
    expect(saved.subs).toBe(true);
    expect(getPreset('my-study', presetFile)?.dirTemplate).toBe('{platform}/{author}');
    expect(listPresets(presetFile)).toHaveLength(BUILTIN_PRESETS.length + 1);

    expect(deletePreset('my-study', presetFile)).toBe(true);
    expect(deletePreset('my-study', presetFile)).toBe(false);
    expect(getPreset('my-study', presetFile)).toBeNull();
  });

  test('参数优先级：单次显式 > 预设 > config.json 全局默认值', () => {
    const cfg = saveConfig({ dirTemplate: '{year}/{platform}', fileTemplate: '{id}_{title}' }, configFile);
    expect(loadConfig(configFile)).toMatchObject({ dirTemplate: '{year}/{platform}', fileTemplate: '{id}_{title}' });

    // 1. 不带预设：回退全局 config 模板
    const fromCfg = applyPresetOptions(null, {}, cfg, presetFile);
    expect(fromCfg.options.dirTemplate).toBe('{year}/{platform}');
    expect(fromCfg.options.fileTemplate).toBe('{id}_{title}');

    // 2. 带预设：预设覆盖全局 dirTemplate，fileTemplate 仍回退全局
    const fromPreset = applyPresetOptions(null, { preset: 'bili-subs' }, cfg, presetFile);
    expect(fromPreset.formatId).toBe('subtitle');
    expect(fromPreset.options.subs).toBe(true);
    expect(fromPreset.options.subLangs).toEqual(['zh-CN', 'en-US']);
    expect(fromPreset.options.subFormats).toEqual(['srt', 'txt', 'json']);
    expect(fromPreset.options.dirTemplate).toBe('{platform}/{author}');
    expect(fromPreset.options.fileTemplate).toBe('{id}_{title}');

    // 3. 单次显式覆盖预设与全局（含显式空串关闭子目录、显式 subs: false 关闭字幕）
    const explicit = applyPresetOptions('bili-1280', {
      preset: 'bili-1080-full',
      cover: false,
      subs: false,
      chapters: false,
      dirTemplate: '',
      fileTemplate: '{title}',
    }, cfg, presetFile);
    expect(explicit.formatId).toBe('bili-1280');
    expect(explicit.options.cover).toBe(false);
    expect(explicit.options.subs).toBe(false);
    expect(explicit.options.chapters).toBe(false);
    expect(explicit.options.dirTemplate).toBeUndefined();
    expect(explicit.options.fileTemplate).toBe('{title}');

    // 4. 未知预设明确报 not_found
    expect(() => applyPresetOptions(null, { preset: 'no-such-preset' }, cfg, presetFile)).toThrow(/未找到下载预设/);
  });
});

describe('模板切换与 ts-archive.sqlite 归档复用兼容', () => {
  let root = '';
  let outDir = '';
  const origArchive = process.env.VDL_ARCHIVE;
  const origAuth = process.env.VDL_AUTH_DIR;
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'vdl-tpl-archive-'));
    outDir = join(root, 'downloads');
    mkdirSync(outDir, { recursive: true });
    process.env.VDL_ARCHIVE = join(root, 'ts-archive.sqlite');
    process.env.VDL_AUTH_DIR = join(root, 'auth');
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    if (origArchive === undefined) delete process.env.VDL_ARCHIVE; else process.env.VDL_ARCHIVE = origArchive;
    if (origAuth === undefined) delete process.env.VDL_AUTH_DIR; else process.env.VDL_AUTH_DIR = origAuth;
    rmSync(root, { recursive: true, force: true });
  });

  test('切换子目录模板后仍复用归档中的未删产物，仅补下缺失文件，force 强制写入新模板目录', async () => {
    const html = mockNoteHtml('归档兼容测试', '博主甲');
    globalThis.fetch = (async () => new Response(html, {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    })) as unknown as typeof fetch;

    // 第 1 次：按 {platform}/{author} 落盘
    const run1 = await getXiaohongshu(NOTE_URL, 'note', outDir, {
      dirTemplate: '{platform}/{author}',
      fileTemplate: '{id}_{title}',
    });
    expect(run1.skipped).toBe(false);
    expect(run1.noteFile).toBe(join(outDir, 'xiaohongshu', '博主甲', `${NOTE_ID}_归档兼容测试.note.txt`));
    expect(run1.metadataFile).toBe(join(outDir, 'xiaohongshu', '博主甲', `${NOTE_ID}_归档兼容测试.metadata.json`));
    expect(existsSync(run1.noteFile)).toBe(true);
    expect(existsSync(run1.metadataFile)).toBe(true);
    recordArtifacts(buildArtifacts(run1, 'note', { dirTemplate: '{platform}/{author}' }), outDir);

    const noteMtime1 = statSync(run1.noteFile).mtimeMs;

    // 删掉 metadata.json，保留旧子目录里的 note.txt；切换新模板再跑
    unlinkSync(run1.metadataFile);
    const run2 = await getXiaohongshu(NOTE_URL, 'note', outDir, {
      dirTemplate: '{year}/{platform}',
      fileTemplate: '{id}_{title}',
    });
    expect(run2.skipped).toBe(false);
    // note.txt 命中归档，直接复用旧目录文件且未重写
    expect(run2.noteFile).toBe(run1.noteFile);
    expect(statSync(run2.noteFile).mtimeMs).toBe(noteMtime1);
    // 缺失的 metadata.json 补下到新模板目录
    expect(run2.metadataFile).toBe(join(outDir, '2026', 'xiaohongshu', `${NOTE_ID}_归档兼容测试.metadata.json`));
    expect(existsSync(run2.metadataFile)).toBe(true);
    recordArtifacts(buildArtifacts(run2, 'note', { dirTemplate: '{year}/{platform}' }), outDir);

    // 第 3 次：两份都在，全部复用（skipped=true）
    const run3 = await getXiaohongshu(NOTE_URL, 'note', outDir, {
      dirTemplate: '{year}/{platform}',
      fileTemplate: '{id}_{title}',
    });
    expect(run3.skipped).toBe(true);
    expect(run3.noteFile).toBe(run1.noteFile);
    expect(run3.metadataFile).toBe(run2.metadataFile);

    // 第 4 次：force=true 跳过复用，两份都落到新模板目录
    const run4 = await getXiaohongshu(NOTE_URL, 'note', outDir, {
      dirTemplate: '{year}/{platform}',
      fileTemplate: '{id}_{title}',
      force: true,
    });
    expect(run4.skipped).toBe(false);
    expect(run4.noteFile).toBe(join(outDir, '2026', 'xiaohongshu', `${NOTE_ID}_归档兼容测试.note.txt`));
    expect(run4.metadataFile).toBe(join(outDir, '2026', 'xiaohongshu', `${NOTE_ID}_归档兼容测试.metadata.json`));
  });

  test('jobmatch 区分模板参数，并允许带 dirTemplate 的任务复用子目录内的已完成产物', () => {
    const subFile = join(outDir, 'xiaohongshu', '博主甲', 'a.note.txt');
    mkdirSync(join(outDir, 'xiaohongshu', '博主甲'), { recursive: true });
    writeFileSync(subFile, 'ok');
    const now = Date.now() + 1000;

    const baseJob: Job = {
      id: 'j1', url: NOTE_URL, formatId: 'note', status: 'done',
      dirTemplate: '{platform}/{author}',
      path: subFile, percent: 100, bytes: 2, total: 2, createdAt: 1, finishedAt: now,
      artifacts: [{
        platform: 'xiaohongshu', kind: 'note', status: 'saved',
        path: subFile, ext: 'txt', bytes: 2,
      }],
    };
    const activeJob = { ...baseJob, status: 'running' };
    expect(matchActiveJob(activeJob, { url: NOTE_URL, formatId: 'note', dirTemplate: '{platform}/{author}' })).toBe('reuse');
    expect(matchActiveJob(activeJob, { url: NOTE_URL, formatId: 'note', dirTemplate: '{year}/{platform}' })).toBe('conflict');
    expect(matchActiveJob(activeJob, { url: NOTE_URL, formatId: 'note', dirTemplate: '{platform}/{author}', fileTemplate: '{title}' })).toBe('conflict');

    expect(reusableHistory(baseJob, { url: NOTE_URL, formatId: 'note', dirTemplate: '{platform}/{author}' }, outDir)).toBe(true);
    // 平铺请求不匹配带子目录模板的历史
    expect(reusableHistory(baseJob, { url: NOTE_URL, formatId: 'note' }, outDir)).toBe(false);
    // 切换不同模板不复用历史任务卡
    expect(reusableHistory(baseJob, { url: NOTE_URL, formatId: 'note', dirTemplate: '{year}/{platform}' }, outDir)).toBe(false);
  });
});

describe('跨入口预设复用（CLI / HTTP / MCP）', () => {
  let root = '';

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'vdl-preset-e2e-'));
    mkdirSync(join(root, 'out'), { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('CLI presets list / save / show / delete 读写隔离配置文件', async () => {
    const env = {
      ...process.env,
      LOCALAPPDATA: join(root, 'user'),
      VDL_AUTH_DIR: join(root, 'auth'),
      VDL_PRESETS_FILE: join(root, 'presets.json'),
    };
    const runCli = async (...args: string[]) => {
      const p = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'src', 'cli.ts'), ...args], {
        cwd: join(import.meta.dir, '..'),
        env,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(p.stdout).text(),
        new Response(p.stderr).text(),
        p.exited,
      ]);
      return { code, stdout, stderr };
    };

    const list1 = await runCli('presets', 'list', '--json');
    expect(list1.code).toBe(0);
    expect(JSON.parse(list1.stdout).presets.map((p: any) => p.id)).toContain('xhs-note-only');

    const save = await runCli(
      'presets', 'save', 'cli-note',
      '--name', 'CLI 笔记预设',
      '--format', 'note',
      '--dir-template', '{platform}/{author}',
      '--file-template', '{id}_{title}',
      '--json',
    );
    expect(save.code).toBe(0);
    expect(JSON.parse(save.stdout).preset).toMatchObject({
      id: 'cli-note',
      formatId: 'note',
      dirTemplate: '{platform}/{author}',
      fileTemplate: '{id}_{title}',
    });

    const show = await runCli('presets', 'show', 'cli-note', '--json');
    expect(show.code).toBe(0);
    expect(JSON.parse(show.stdout).preset.name).toBe('CLI 笔记预设');

    const del = await runCli('presets', 'delete', 'cli-note', '--json');
    expect(del.code).toBe(0);
    expect(JSON.parse(del.stdout).removed).toBe(true);
  });

  test('HTTP /api/presets、/api/settings 模板校验与 /api/jobs 预设展开', async () => {
    const port = 19000 + Math.floor(Math.random() * 1000);
    const token = 'preset-test-token';
    const base = `http://127.0.0.1:${port}`;
    const proc = Bun.spawn([
      process.execPath,
      join(import.meta.dir, '..', 'src', 'server.ts'),
      '--port', String(port), '--token', token,
      '-o', join(root, 'out'),
    ], {
      cwd: join(import.meta.dir, '..'),
      env: {
        ...process.env,
        LOCALAPPDATA: join(root, 'user'),
        VDL_AUTH_DIR: join(root, 'auth'),
        VDL_STORE: join(root, 'jobs.json'),
        VDL_ARCHIVE: join(root, 'ts-archive.sqlite'),
        VDL_PRESETS_FILE: join(root, 'presets.json'),
        VDL_ALLOW_ORIGIN: '',
      },
      stdout: 'ignore',
      stderr: 'ignore',
    });

    const authed = (path: string, init: RequestInit = {}) =>
      fetch(base + path, { ...init, headers: { 'X-VDL-Token': token, ...(init.headers || {}) } });

    try {
      for (let i = 0; i < 80; i += 1) {
        try {
          if ((await authed('/api/health')).ok) break;
        } catch { /* 等待启动 */ }
        await new Promise((r) => setTimeout(r, 100));
      }

      // 1. 列出内置预设
      const listRes = await authed('/api/presets');
      expect(listRes.status).toBe(200);
      const listData = await listRes.json() as any;
      expect(listData.presets.length).toBe(BUILTIN_PRESETS.length);

      // 2. 保存自定义预设 & 拒绝覆盖内置
      const createRes = await authed('/api/presets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'web-xhs', name: '网页笔记归档', formatId: 'note', dirTemplate: '{platform}/{author}' }),
      });
      expect(createRes.status).toBe(201);

      const badBuiltin = await authed('/api/presets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'xhs-note-only', name: '覆盖内置' }),
      });
      expect(badBuiltin.status).toBe(400);

      // 3. 设置保存合法模板 & 拒绝路径穿越模板
      const okSet = await authed('/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dirTemplate: '{platform}/{author}', fileTemplate: '{date}_{title}' }),
      });
      expect(okSet.status).toBe(200);
      expect((await okSet.json() as any).settings).toMatchObject({
        dirTemplate: '{platform}/{author}',
        fileTemplate: '{date}_{title}',
      });

      const badSet = await authed('/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dirTemplate: '../outside' }),
      });
      expect(badSet.status).toBe(400);

      // 4. POST /api/jobs 展开 B 站专属预设到非 B 站链接应直接拒绝
      const wrongPlatform = await authed('/api/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://www.douyin.com/video/123456789012345', preset: 'bili-subs' }),
      });
      expect(wrongPlatform.status).toBe(400);

      // 5. 删除自定义预设成功，删内置被拒
      const delOk = await authed('/api/presets/web-xhs', { method: 'DELETE' });
      expect(delOk.status).toBe(200);
      const delBuiltin = await authed('/api/presets/bili-subs', { method: 'DELETE' });
      expect(delBuiltin.status).toBe(400);
    } finally {
      try { proc.kill(); } catch { /* ignore */ }
      await proc.exited;
    }
  });

  test('MCP presets 工具与 get/batch 的 preset / dir_template / file_template 透传', async () => {
    const listRes = await handleRpc({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'presets', arguments: { action: 'list' } },
    }, {
      call: async (path) => {
        expect(path).toBe('/api/presets');
        return { status: 200, data: { ok: true, presets: [...BUILTIN_PRESETS] } };
      },
    });
    expect(JSON.parse(listRes.result.content[0].text).presets).toHaveLength(BUILTIN_PRESETS.length);

    const saveRes = await handleRpc({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: {
        name: 'presets',
        arguments: {
          action: 'save', id: 'mcp-note', name: 'MCP 笔记',
          format_id: 'note', dir_template: '{platform}/{author}', file_template: '{id}_{title}',
        },
      },
    }, {
      call: async (path, init) => {
        expect(path).toBe('/api/presets');
        expect(init?.method).toBe('POST');
        expect(init?.body).toMatchObject({
          id: 'mcp-note', name: 'MCP 笔记', formatId: 'note',
          dirTemplate: '{platform}/{author}', fileTemplate: '{id}_{title}',
        });
        return { status: 201, data: { ok: true, preset: init?.body } };
      },
    });
    expect(JSON.parse(saveRes.result.content[0].text).preset.id).toBe('mcp-note');

    const delRes = await handleRpc({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'presets', arguments: { action: 'delete', id: 'mcp-note' } },
    }, {
      call: async (path, init) => {
        expect(path).toBe('/api/presets/mcp-note');
        expect(init?.method).toBe('DELETE');
        return { status: 200, data: { ok: true, removed: true } };
      },
    });
    expect(JSON.parse(delRes.result.content[0].text).removed).toBe(true);

    const getRes = await handleRpc({
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: {
        name: 'get',
        arguments: {
          url: NOTE_URL,
          preset: 'xhs-note-only',
          dir_template: '{year}/{platform}',
          file_template: '{id}_{title}',
        },
      },
    }, {
      call: async (path, init) => {
        expect(path).toBe('/api/jobs');
        expect(init?.body).toMatchObject({
          url: NOTE_URL,
          preset: 'xhs-note-only',
          dirTemplate: '{year}/{platform}',
          fileTemplate: '{id}_{title}',
        });
        return { status: 202, data: { ok: true, job: { id: 'j99', status: 'queued' } } };
      },
    });
    expect(JSON.parse(getRes.result.content[0].text).job_id).toBe('j99');
  });
});
