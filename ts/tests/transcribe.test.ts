import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { recordArtifacts } from '../src/core/archive';
import { buildArtifacts } from '../src/core/artifacts';
import { transcribeLanguage } from '../src/core/bili_options';
import { DownloadCancelled } from '../src/core/cancel';
import { loadConfig, saveConfig } from '../src/core/config';
import { runFfmpeg } from '../src/core/ffmpeg';
import { searchLibrary } from '../src/core/library';
import { runOperation } from '../src/core/operation';
import { readRegisteredTextArtifact, selectReadableArtifact } from '../src/core/text_read';
import {
  applyTranscribeHook, checkTranscribeConfig, parseTranscriptOutput,
} from '../src/core/transcribe';
import { handleRpc } from '../src/mcp';
import { HAS_FFMPEG } from './env';

const TMP = mkdtempSync(join(tmpdir(), 'vdacc-transcribe-test-'));
const OUT = join(TMP, 'out');
const CFG_FILE = join(TMP, 'user', 'vdl', 'config.json');
const MOCK_CLI = join(TMP, 'mock-whisper.mjs');
const COUNTER_FILE = join(TMP, 'calls.json');

const prevEnv = {
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  VDL_STORE: process.env.VDL_STORE,
  VDL_ARCHIVE: process.env.VDL_ARCHIVE,
  VDL_PRESETS_FILE: process.env.VDL_PRESETS_FILE,
};

beforeAll(() => {
  mkdirSync(OUT, { recursive: true });
  process.env.LOCALAPPDATA = join(TMP, 'user');
  process.env.VDL_STORE = join(TMP, 'jobs.json');
  delete process.env.VDL_ARCHIVE;
  process.env.VDL_PRESETS_FILE = join(TMP, 'presets.json');

  // 离线模拟 whisper-cli：记录调用次数与参数，并按模式输出 SRT / 延时等待取消
  writeFileSync(MOCK_CLI, `
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const flag = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : ''; };
const counterFile = flag('--counter');
if (counterFile) {
  let arr = [];
  try { arr = JSON.parse(readFileSync(counterFile, 'utf8')); } catch {}
  arr.push({ args, audioExists: existsSync(flag('--audio')), audioSize: existsSync(flag('--audio')) ? statSync(flag('--audio')).size : 0 });
  writeFileSync(counterFile, JSON.stringify(arr));
}
if (args.includes('--sleep')) {
  await new Promise((r) => setTimeout(r, 8000));
}
const srt = flag('--srt');
const lang = flag('--lang') || 'auto';
if (srt) {
  writeFileSync(srt, [
    '1',
    '00:00:00,000 --> 00:00:02,400',
    '这是一段离线外置转写测试台词（' + lang + '）',
    '',
    '2',
    '00:00:02,500 --> 00:00:05,100',
    '关键词：量子咖啡冲煮笔记与 FTS5 检索验证',
    '',
  ].join('\\n'), 'utf8');
}
`, 'utf8');
});

afterAll(() => {
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete (process.env as any)[k];
    else (process.env as any)[k] = v;
  }
  try { rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('4.4.3 外置转写钩子：安全边界与解析器', () => {
  test('HTTP 路径禁止写入 transcribe 配置；本机授权写入后其他设置修改不丢失 transcribe', () => {
    expect(() => saveConfig({
      transcribe: { enabled: true, command: process.execPath },
    }, CFG_FILE)).toThrow(/安全边界/);

    const saved = saveConfig({
      transcribe: {
        enabled: true,
        command: process.execPath,
        args: [MOCK_CLI, '--audio', '{audio}', '--srt', '{srt}', '--lang', '{lang}'],
        extractAudio: false,
        language: 'zh',
        timeoutSec: 60,
      },
    }, CFG_FILE, { allowTranscribe: true });
    expect(saved.transcribe?.enabled).toBe(true);

    // 常规设置更新（allowTranscribe 默认 false）不应抹掉磁盘已有 transcribe
    const afterTheme = saveConfig({ theme: 'dark' }, CFG_FILE);
    expect(afterTheme.theme).toBe('dark');
    expect(afterTheme.transcribe?.command).toBe(process.execPath);
    expect(loadConfig(CFG_FILE).transcribe?.language).toBe('zh');
  });

  test('非法语言码与配置校验', () => {
    expect(transcribeLanguage('zh')).toBe('zh');
    expect(transcribeLanguage('zh-CN')).toBe('zh-CN');
    expect(transcribeLanguage(undefined)).toBeUndefined();
    expect(() => transcribeLanguage('zh; rm -rf /')).toThrow(/transcribeLang/);
    expect(() => transcribeLanguage('../en')).toThrow(/transcribeLang/);
    expect(() => saveConfig({
      transcribe: { enabled: true, command: 'whisper', timeoutSec: 3 },
    }, CFG_FILE, { allowTranscribe: true })).toThrow(/外置转写配置/);
  });

  test('默认关闭与无音视频任务安全降级，不丢失已落盘主文件', async () => {
    const video = join(OUT, 'demo-disabled.mp4');
    writeFileSync(video, 'fake-mp4-bytes');
    const baseOut = {
      source: { platform: 'douyin', sourceId: 'dy_disabled_1', actualFormat: 'h264_1080p', primary: 'video' as const },
      path: video,
      bytes: 14,
      warnings: [],
    };
    const disabledRes = await applyTranscribeHook(baseOut, OUT, { transcribe: true, subFormats: ['srt', 'txt'] }, {});
    expect(disabledRes.path).toBe(video);
    expect(disabledRes.srtStatus).toBe('transcribe_disabled');
    const arts = buildArtifacts(disabledRes, 'h264_1080p', { transcribe: true, subFormats: ['srt', 'txt'] });
    expect(arts.find((a) => a.kind === 'video')?.status).toBe('saved');
    const subArts = arts.filter((a) => a.kind === 'subtitle');
    expect(subArts).toHaveLength(2);
    expect(subArts.every((a) => a.status === 'missing' && a.code === 'transcribe_disabled')).toBe(true);

    // 无主音视频（如图文笔记）跳过转写并给明确原因
    const noteOut = {
      source: { platform: 'xiaohongshu', sourceId: 'xhs_img_1', actualFormat: 'note', primary: null },
      path: join(OUT, 'note.txt'),
      bytes: 10,
      warnings: [],
    };
    const imgRes = await applyTranscribeHook(noteOut, OUT, { transcribe: true }, { transcribe: { enabled: true, command: process.execPath } });
    expect(imgRes.srtStatus).toBe('unsupported');
  });

  test('解析 whisper / faster-whisper JSON 与 whisper.cpp 标准输出时间轴', () => {
    const dir = mkdtempSync(join(TMP, 'parse-'));
    const outBase = join(dir, 'transcript');
    const srtPath = `${outBase}.srt`;

    // 1. faster-whisper JSON segments
    writeFileSync(`${outBase}.json`, JSON.stringify({
      segments: [
        { start: 0.5, end: 2.0, text: '第一句英文 Hello' },
        { start: 2.2, end: 4.8, text: '第二句中文测试' },
      ],
    }), 'utf8');
    const fromSegments = parseTranscriptOutput({ tmpDir: dir, srtPath, outBase, stdout: '' });
    expect(fromSegments).toHaveLength(2);
    expect(fromSegments[0].from_ms).toBe(500);
    expect(fromSegments[1].content).toBe('第二句中文测试');
    rmSync(`${outBase}.json`);

    // 2. whisper.cpp -oj JSON transcription
    writeFileSync(`${outBase}.json`, JSON.stringify({
      transcription: [{ offsets: { from: 1200, to: 3400 }, text: 'whisper.cpp 原生 JSON' }],
    }), 'utf8');
    const fromWhisperCpp = parseTranscriptOutput({ tmpDir: dir, srtPath, outBase, stdout: '' });
    expect(fromWhisperCpp).toHaveLength(1);
    expect(fromWhisperCpp[0].from_ms).toBe(1200);
    expect(fromWhisperCpp[0].to_ms).toBe(3400);
    rmSync(`${outBase}.json`);

    // 3. whisper.cpp bracket stdout
    const fromStdout = parseTranscriptOutput({
      tmpDir: dir,
      srtPath,
      outBase,
      stdout: '[00:00:01.000 --> 00:00:03.500]  标准输出字幕行\n',
    });
    expect(fromStdout).toHaveLength(1);
    expect(fromStdout[0].from_ms).toBe(1000);
    expect(fromStdout[0].content).toBe('标准输出字幕行');
  });

  test('doctor 诊断辅助函数状态准确', () => {
    expect(checkTranscribeConfig(undefined).level).toBe('ok');
    expect(checkTranscribeConfig({ enabled: true, command: process.execPath }).level).toBe('ok');
    expect(checkTranscribeConfig({ enabled: true, command: 'nonexistent-vdacc-whisper-bin-xyz' }).level).toBe('warn');
  });
});

describe('4.4.3 外置转写端到端：落盘 / 归档复用 / read / FTS5 / 取消 / MCP', () => {
  test('完整转写生成 srt/txt/json，接入 read 与 FTS5 检索，且二次运行与衍生格式零重复调用', async () => {
    const mediaPath = join(OUT, 'douyin_transcribe_demo.mp4');
    let useFfmpegExtract = false;
    if (HAS_FFMPEG) {
      const ff = await runFfmpeg([
        '-y', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '1',
        '-c:a', 'aac', mediaPath,
      ]);
      if (ff.code === 0 && existsSync(mediaPath)) useFfmpegExtract = true;
    }
    if (!useFfmpegExtract) writeFileSync(mediaPath, 'dummy-audio-data');

    const cfg = {
      transcribe: {
        enabled: true,
        command: process.execPath,
        args: [MOCK_CLI, '--counter', COUNTER_FILE, '--audio', '{audio}', '--srt', '{srt}', '--lang', '{lang}'],
        extractAudio: useFfmpegExtract,
        timeoutSec: 60,
      },
    };

    const rawOut = {
      source: { platform: 'douyin', sourceId: '7444000000000000001', actualFormat: 'h264_1080p', primary: 'video' as const },
      path: mediaPath,
      bytes: readFileSync(mediaPath).length,
      warnings: [],
      itemMeta: { title: '手冲咖啡分享', author: '小王咖啡馆' },
    };

    // 首次仅要 srt：应触发 1 次外部 CLI
    const first = await applyTranscribeHook(rawOut, OUT, { transcribe: true, transcribeLang: 'zh', subFormats: ['srt'] }, cfg);
    expect(first.srtStatus).toBe('saved');
    expect(first.srtLang).toBe('transcribe-zh');
    expect(first.srtCount).toBe(2);
    expect(first.subtitles).toHaveLength(1);
    const firstCalls = JSON.parse(readFileSync(COUNTER_FILE, 'utf8'));
    expect(firstCalls).toHaveLength(1);
    if (useFfmpegExtract) {
      expect(firstCalls[0].audioExists).toBe(true);
      expect(firstCalls[0].audioSize).toBeGreaterThan(1000);
    }

    const firstArts = buildArtifacts(first, 'h264_1080p', { transcribe: true, transcribeLang: 'zh', subFormats: ['srt'] });
    const subSrt = firstArts.find((a) => a.kind === 'subtitle' && a.subtitleFormat === 'srt');
    expect(subSrt?.status).toBe('saved');
    expect(subSrt?.actualFormat).toBe('transcribe');
    expect(subSrt?.language).toBe('transcribe-zh');
    recordArtifacts(firstArts, OUT, { subtitles: first.subtitles, item: rawOut.itemMeta });

    // 第二次补齐 txt + json：应直接复用归档 srt 并本地衍生，外部 CLI 调用次数仍为 1！
    const second = await applyTranscribeHook(
      rawOut,
      OUT,
      { transcribe: true, transcribeLang: 'zh', subFormats: ['srt', 'txt', 'json'] },
      cfg,
    );
    expect(second.subtitles).toHaveLength(3);
    expect(second.subtitles?.find((s) => s.format === 'srt')?.skipped).toBe(true);
    expect(second.subtitles?.find((s) => s.format === 'txt')?.status).toBe('saved');
    expect(second.subtitles?.find((s) => s.format === 'json')?.status).toBe('saved');
    expect(JSON.parse(readFileSync(COUNTER_FILE, 'utf8'))).toHaveLength(1);

    const secondArts = buildArtifacts(second, 'h264_1080p', { transcribe: true, transcribeLang: 'zh', subFormats: ['srt', 'txt', 'json'] });
    recordArtifacts(secondArts, OUT, { subtitles: second.subtitles, item: rawOut.itemMeta });

    // read 工具读取 JSON / SRT 均按带时间轴 cues 模式返回
    const pickedJson = selectReadableArtifact(secondArts, { kind: 'subtitle', subtitleFormat: 'json' });
    const readJson = readRegisteredTextArtifact(pickedJson, OUT);
    expect(readJson.mode).toBe('cues');
    if (readJson.mode === 'cues') {
      expect(readJson.cues).toHaveLength(2);
      expect(readJson.cues[1].content).toContain('量子咖啡冲煮笔记');
    }

    // library FTS5 检索直接命中转写台词并返回 readRef
    const search = searchLibrary({ q: '量子咖啡', platform: 'douyin', kind: 'subtitle', outDir: OUT });
    expect(search.total).toBe(1);
    expect(search.items[0].sourceId).toBe('7444000000000000001');
    expect(search.items[0].snippet).toContain('量子咖啡');
    expect(search.items[0].readRef?.kind).toBe('subtitle');
  });

  test('已有官方 CC 字幕时不重复触发外置转写', async () => {
    const mediaPath = join(OUT, 'bili_official.mp4');
    const officialSrt = join(OUT, 'bili_official.zh-CN.srt');
    writeFileSync(mediaPath, 'mp4');
    writeFileSync(officialSrt, '1\n00:00:00,000 --> 00:00:01,000\n官方字幕\n');
    const beforeCalls = JSON.parse(readFileSync(COUNTER_FILE, 'utf8')).length;
    const out = await applyTranscribeHook({
      source: { platform: 'bilibili', sourceId: 'BV1xx411c7mD', actualFormat: 'bili-1920', primary: 'video' },
      path: mediaPath,
      bytes: 3,
      srt: officialSrt,
      srtStatus: 'saved',
      srtCid: 12345,
      subtitles: [{
        cid: 12345, lang: 'zh-CN', format: 'srt', status: 'saved', path: officialSrt, count: 1, reason: null,
      }],
    }, OUT, { subs: true, transcribe: true }, {
      transcribe: { enabled: true, command: process.execPath, args: [MOCK_CLI, '--counter', COUNTER_FILE], extractAudio: false },
    });
    expect(out.srt).toBe(officialSrt);
    expect(JSON.parse(readFileSync(COUNTER_FILE, 'utf8')).length).toBe(beforeCalls);
  });

  test('取消任务可及时终止外置转写子进程并抛出 DownloadCancelled', async () => {
    const mediaPath = join(OUT, 'cancel_demo.mp4');
    writeFileSync(mediaPath, 'dummy');
    let cancelled = false;
    setTimeout(() => { cancelled = true; }, 120);
    await expect(runOperation(
      () => applyTranscribeHook({
        source: { platform: 'douyin', sourceId: '7444000000000000002', actualFormat: 'h264', primary: 'video' },
        path: mediaPath,
        bytes: 5,
      }, OUT, { transcribe: true, force: true }, {
        transcribe: {
          enabled: true,
          command: process.execPath,
          args: [MOCK_CLI, '--sleep', '--audio', '{audio}', '--srt', '{srt}'],
          extractAudio: false,
          timeoutSec: 30,
        },
      }),
      { cancelled: () => cancelled },
    )).rejects.toBeInstanceOf(DownloadCancelled);
  });

  test('MCP get：抖音启用 transcribe 时放行 sub_formats，未启用 transcribe 时仍拒绝 B 站专属 sub_formats', async () => {
    const calls: Array<{ path: string; body?: any }> = [];
    const deps = {
      call: async (path: string, init?: { method?: string; body?: unknown }) => {
        calls.push({ path, body: init?.body });
        return { status: 202, data: { ok: true, job: { id: 'a1b2c3d4', status: 'queued' }, reused: [] } };
      },
    };

    const allowed = await handleRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'get',
        arguments: {
          url: 'https://www.douyin.com/video/7444000000000000001',
          transcribe: true,
          transcribe_lang: 'zh',
          sub_formats: ['srt', 'txt', 'json'],
        },
      },
    }, deps);
    expect((allowed as any).result.isError).toBeUndefined();
    expect(calls[0].body.transcribe).toBe(true);
    expect(calls[0].body.transcribeLang).toBe('zh');
    expect(calls[0].body.subFormats).toEqual(['srt', 'txt', 'json']);
    expect(calls[0].body.subs).toBeUndefined();

    const rejected = await handleRpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'get',
        arguments: {
          url: 'https://www.douyin.com/video/7444000000000000001',
          sub_formats: ['srt', 'txt'],
        },
      },
    }, deps);
    expect((rejected as any).result.isError).toBe(true);
    expect((rejected as any).result.content[0].text).toContain('仅 B 站支持');
  });
});
