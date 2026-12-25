import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { getArchivedAssetMeta, listArchivedArtifacts, recordArtifacts } from '../src/core/archive';
import {
  exportMarkdownBundle,
  stripDuplicateNoteHeader,
  verifyMarkdownBundleLinks,
} from '../src/core/markdown_export';
import { selectReadableArtifact } from '../src/core/text_read';
import type { DownloadArtifact } from '../src/core/types';

let TMP = '';
let OUT = '';
const PREV_ENV = new Map<string, string | undefined>();

const ENV_KEYS = [
  'LOCALAPPDATA',
  'VDL_AUTH_DIR',
  'VDL_STORE',
  'VDL_BATCH_STORE',
  'VDL_PRESETS_FILE',
  'VDL_WATCHLIST_FILE',
  'VDL_ARCHIVE',
  'VDACC_BASE_URL',
  'VDACC_TOKEN',
] as const;

function makeJpeg(): Buffer {
  // 最小有效 JPEG 头尾，满足非空文件测试
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xda, 0x00, 0xff, 0xd9]);
}

function makeMp4(): Buffer {
  const b = Buffer.alloc(32);
  b.writeUInt32BE(24, 0);
  b.write('ftypisom', 4, 'ascii');
  return b;
}

function makeMp3(): Buffer {
  return Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00fake-mp3-audio-data');
}

beforeAll(() => {
  for (const k of ENV_KEYS) PREV_ENV.set(k, process.env[k]);
  TMP = mkdtempSync(join(tmpdir(), 'vdacc-md-export-'));
  OUT = join(TMP, 'out');
  mkdirSync(OUT, { recursive: true });
  process.env.LOCALAPPDATA = join(TMP, 'local');
  process.env.VDL_AUTH_DIR = join(TMP, 'auth');
  process.env.VDL_STORE = join(TMP, 'jobs.json');
  process.env.VDL_BATCH_STORE = join(TMP, 'batches.json');
  process.env.VDL_PRESETS_FILE = join(TMP, 'presets.json');
  process.env.VDL_WATCHLIST_FILE = join(TMP, 'watchlist.json');
  delete process.env.VDL_ARCHIVE;
  delete process.env.VDACC_BASE_URL;
  delete process.env.VDACC_TOKEN;
});

afterAll(() => {
  for (const [k, v] of PREV_ENV) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(TMP, { recursive: true, force: true });
});

describe('Markdown Bundle 导出纯函数', () => {
  test('stripDuplicateNoteHeader 剔除顶部重复元信息块并保留正文', () => {
    const raw = [
      '标题：春日咖啡店',
      '作者：小明',
      '链接：https://www.xiaohongshu.com/explore/abc',
      '标签：#咖啡 #探店',
      '',
      '第一段正文内容',
      '第二段正文内容',
    ].join('\n');
    expect(stripDuplicateNoteHeader(raw)).toBe('第一段正文内容\n第二段正文内容');
    expect(stripDuplicateNoteHeader('普通正文\n标题：中间行不删')).toBe('普通正文\n标题：中间行不删');
  });

  test('verifyMarkdownBundleLinks 校验标准相对链接与 Obsidian 双链，忽略外链与代码块', () => {
    const bundleDir = join(TMP, 'link-check');
    mkdirSync(join(bundleDir, 'assets'), { recursive: true });
    writeFileSync(join(bundleDir, 'assets', 'ok.jpg'), makeJpeg());
    const md = [
      '![ok](assets/ok.jpg)',
      '![[assets/ok.jpg]]',
      '[ext](https://example.com/page)',
      '```md',
      '![ignored](assets/nonexistent.png)',
      '```',
      '![missing](assets/missing.png)',
    ].join('\n');
    const check = verifyMarkdownBundleLinks(bundleDir, md);
    expect(check.valid).toBe(2);
    expect(check.broken).toEqual(['assets/missing.png']);
  });
});

describe('Markdown Bundle 导出端到端（隔离环境）', () => {
  test('小红书图文 + 实况图：自动发现 sibling images/live，standard/obsidian 双样式且不污染 read', async () => {
    const noteDir = join(OUT, '春日咖啡笔记');
    mkdirSync(join(noteDir, 'images'), { recursive: true });
    mkdirSync(join(noteDir, 'live'), { recursive: true });
    const notePath = join(noteDir, 'note.txt');
    const metaPath = join(noteDir, 'metadata.json');
    writeFileSync(notePath, '标题：春日咖啡\n作者：林夕\n链接：https://www.xiaohongshu.com/explore/xhs001\n\n手冲很香，窗边光线很好。\n', 'utf8');
    writeFileSync(metaPath, JSON.stringify({
      schema: 1,
      platform: 'xiaohongshu',
      sourceId: 'xhs001',
      url: 'https://www.xiaohongshu.com/explore/xhs001',
      title: '春日咖啡',
      author: '林夕',
      desc: '手冲很香，窗边光线很好。',
      tags: ['咖啡', '探店'],
      publishedAt: 1735000000000,
    }, null, 2), 'utf8');
    writeFileSync(join(noteDir, 'images', '01.jpg'), makeJpeg());
    writeFileSync(join(noteDir, 'live', '01.mp4'), makeMp4());

    const baseArtifacts: DownloadArtifact[] = [
      { kind: 'note', platform: 'xiaohongshu', sourceId: 'xhs001', requestedFormat: 'images', actualFormat: 'note', status: 'saved', path: notePath, bytes: 1, ext: 'txt', reason: null },
      { kind: 'metadata', platform: 'xiaohongshu', sourceId: 'xhs001', requestedFormat: 'images', actualFormat: 'metadata', status: 'saved', path: metaPath, bytes: 1, ext: 'json', reason: null },
    ];
    recordArtifacts(baseArtifacts, OUT, {
      item: { title: '春日咖啡', author: '林夕', tags: ['咖啡', '探店'], sourceUrl: 'https://www.xiaohongshu.com/explore/xhs001' },
    });
    expect(getArchivedAssetMeta({ platform: 'xiaohongshu', sourceId: 'xhs001', outDir: OUT })?.tags).toEqual(['咖啡', '探店']);

    const archived = listArchivedArtifacts({ platform: 'xiaohongshu', sourceId: 'xhs001', outDir: OUT });
    const cands: DownloadArtifact[] = archived.map((r) => ({
      kind: r.kind as any, platform: r.platform, sourceId: r.sourceId, actualFormat: r.actualFormat, requestedFormat: null,
      status: 'saved', path: r.path, bytes: r.bytes, ext: r.ext, reason: null,
    }));

    const std = await exportMarkdownBundle({ outDir: OUT, candidates: cands, style: 'standard', skipFfprobe: true });
    expect(std.style).toBe('standard');
    expect(std.stats.images).toBe(1);
    expect(std.stats.media).toBe(1);
    expect(std.stats.brokenLinks).toBe(0);
    expect(existsSync(join(std.bundleDir, 'assets', 'image_01.jpg'))).toBe(true);
    expect(existsSync(join(std.bundleDir, 'assets', 'live_01.mp4'))).toBe(true);
    const stdMd = readFileSync(std.markdownPath, 'utf8');
    expect(stdMd).toContain('![配图 1](assets/image_01.jpg)');
    expect(stdMd).toContain('[实况视频 1](assets/live_01.mp4)');
    expect(stdMd).not.toContain('![[');
    expect(stdMd).not.toContain('标题：春日咖啡');
    expect(verifyMarkdownBundleLinks(std.bundleDir, stdMd).broken).toEqual([]);

    const obs = await exportMarkdownBundle({ outDir: OUT, candidates: cands, style: 'obsidian', skipFfprobe: true });
    const obsMd = readFileSync(obs.markdownPath, 'utf8');
    expect(obsMd).toContain('> [!info] 来源信息');
    expect(obsMd).toContain('![[assets/image_01.jpg]]');
    expect(obsMd).toContain('![[assets/live_01.mp4]]');
    expect(verifyMarkdownBundleLinks(obs.bundleDir, obsMd).broken).toEqual([]);

    // 确认导出记录写入档案后，不影响单件 read('note') 唯一性
    const allAfter = listArchivedArtifacts({ platform: 'xiaohongshu', sourceId: 'xhs001', outDir: OUT });
    expect(allAfter.some((r) => r.kind === 'markdown')).toBe(true);
    const readCandidates: DownloadArtifact[] = allAfter.map((r) => ({
      kind: r.kind as any, platform: r.platform, sourceId: r.sourceId, actualFormat: r.actualFormat, requestedFormat: null,
      status: 'saved', path: r.path, bytes: r.bytes, ext: r.ext, reason: null,
    }));
    expect(selectReadableArtifact(readCandidates, { kind: 'note' }).kind).toBe('note');
  });

  test('微信公众号文章：导出正文、配图、内嵌音频与视频且零死链', async () => {
    const dir = join(OUT, '公众号测试文章');
    mkdirSync(join(dir, 'images'), { recursive: true });
    mkdirSync(join(dir, 'media'), { recursive: true });
    const notePath = join(dir, 'note.txt');
    const metaPath = join(dir, 'metadata.json');
    writeFileSync(notePath, '标题：架构演进\n公众号：技术周刊\n链接：https://mp.weixin.qq.com/s/wx001\n\n这里是公众号正文。\n', 'utf8');
    writeFileSync(metaPath, JSON.stringify({
      schema: 1, platform: 'wechat', sourceId: 'wx001', url: 'https://mp.weixin.qq.com/s/wx001',
      title: '架构演进', author: '技术周刊', desc: '摘要', tags: ['架构'],
    }, null, 2), 'utf8');
    writeFileSync(join(dir, 'images', '01.jpg'), makeJpeg());
    writeFileSync(join(dir, 'media', 'audio_01.mp3'), makeMp3());
    writeFileSync(join(dir, 'media', 'video_01.mp4'), makeMp4());

    const res = await exportMarkdownBundle({
      outDir: OUT,
      candidates: [
        { kind: 'note', platform: 'wechat', sourceId: 'wx001', requestedFormat: 'article', actualFormat: 'note', status: 'saved', path: notePath, bytes: 1, ext: 'txt', reason: null },
        { kind: 'metadata', platform: 'wechat', sourceId: 'wx001', requestedFormat: 'article', actualFormat: 'metadata', status: 'saved', path: metaPath, bytes: 1, ext: 'json', reason: null },
      ],
      skipFfprobe: true,
    });
    expect(res.stats.images).toBe(1);
    expect(res.stats.media).toBe(2);
    expect(res.stats.brokenLinks).toBe(0);
    const md = readFileSync(res.markdownPath, 'utf8');
    expect(md).toContain('## 内嵌音视频');
    expect(md).toContain('assets/audio_01.mp3');
    expect(md).toContain('assets/video_01.mp4');
    expect(verifyMarkdownBundleLinks(res.bundleDir, md).broken).toEqual([]);
  });

  test('B 站视频 + 章节 + 双语/多语字幕：按章节分组、带 ?t= 跳转且默认不复制主视频', async () => {
    const dir = join(OUT, 'bili-demo');
    mkdirSync(dir, { recursive: true });
    const videoPath = join(dir, 'demo.mp4');
    const coverPath = join(dir, 'demo.cover.jpg');
    const metaPath = join(dir, 'demo.metadata.json');
    const subZhPath = join(dir, 'demo.zh-CN.srt');
    const subBiPath = join(dir, 'demo.bilingual.zh-CN+en-US.srt');
    writeFileSync(videoPath, makeMp4());
    writeFileSync(coverPath, makeJpeg());
    writeFileSync(metaPath, JSON.stringify({
      schema: 1,
      platform: 'bilibili',
      sourceId: 'BV1export01',
      cid: 9001,
      url: 'https://www.bilibili.com/video/BV1export01/?p=2',
      title: '章节与字幕演示',
      author: '演示UP',
      durationMs: 120000,
      chapters: [
        { title: '第一章', startMs: 10000, endMs: 40000 },
        { title: '第二章', startMs: 40000, endMs: 80000 },
      ],
    }), 'utf8');
    writeFileSync(subZhPath, [
      '1', '00:00:02,000 --> 00:00:05,000', '开场白中文', '',
      '2', '00:00:12,000 --> 00:00:15,000', '第一章中文', '',
      '3', '00:00:45,000 --> 00:00:48,000', '第二章中文', '',
      '4', '00:01:30,000 --> 00:01:33,000', '结尾补充', '',
    ].join('\n'), 'utf8');
    writeFileSync(subBiPath, [
      '1', '00:00:12,000 --> 00:00:15,000', '第一章中文\nChapter 1 EN', '',
    ].join('\n'), 'utf8');

    const cands: DownloadArtifact[] = [
      { kind: 'video', platform: 'bilibili', sourceId: 'BV1export01', cid: 9001, requestedFormat: 'best', actualFormat: 'best', status: 'saved', path: videoPath, bytes: 1, ext: 'mp4', reason: null },
      { kind: 'cover', platform: 'bilibili', sourceId: 'BV1export01', cid: 9001, requestedFormat: 'best', actualFormat: 'best', status: 'saved', path: coverPath, bytes: 1, ext: 'jpg', reason: null },
      { kind: 'metadata', platform: 'bilibili', sourceId: 'BV1export01', cid: 9001, requestedFormat: 'best', actualFormat: 'metadata', status: 'saved', path: metaPath, bytes: 1, ext: 'json', reason: null },
      { kind: 'subtitle', platform: 'bilibili', sourceId: 'BV1export01', cid: 9001, language: 'zh-CN', subtitleFormat: 'srt', requestedFormat: 'subtitle', actualFormat: 'subtitle', status: 'saved', path: subZhPath, bytes: 1, ext: 'srt', reason: null },
      { kind: 'subtitle', platform: 'bilibili', sourceId: 'BV1export01', cid: 9001, language: 'zh-CN+en-US', subtitleFormat: 'srt', requestedFormat: 'bilingual-srt', actualFormat: 'bilingual', status: 'saved', path: subBiPath, bytes: 1, ext: 'srt', reason: null },
    ];

    // 默认优先选双语轨
    const biRes = await exportMarkdownBundle({ outDir: OUT, candidates: cands, skipFfprobe: true });
    const biMd = readFileSync(biRes.markdownPath, 'utf8');
    expect(biMd).toContain('字幕文稿（zh-CN+en-US）');
    expect(biMd).toContain('assets/cover.jpg');
    expect(biMd).toContain('t=10');
    expect(biMd).toContain('本地媒体记录');
    expect(biRes.stats.media).toBe(0);
    expect(existsSync(join(biRes.bundleDir, 'assets', 'media.mp4'))).toBe(false);
    expect(verifyMarkdownBundleLinks(biRes.bundleDir, biMd).broken).toEqual([]);

    // 指定单语轨，验证开场 / 章节 / 其余内容 分组
    const zhRes = await exportMarkdownBundle({ outDir: OUT, candidates: cands, subtitleLang: 'zh-CN', skipFfprobe: true });
    const zhMd = readFileSync(zhRes.markdownPath, 'utf8');
    expect(zhMd).toContain('### 开场');
    expect(zhMd).toContain('### 00:10 第一章');
    expect(zhMd).toContain('### 00:40 第二章');
    expect(zhMd).toContain('### 其余内容');
    expect(zhMd).toContain('开场白中文');
    expect(zhMd).toContain('结尾补充');

    // 关闭时间戳
    const noTs = await exportMarkdownBundle({ outDir: OUT, candidates: cands, subtitleLang: 'zh-CN', includeTimestamps: false, skipFfprobe: true });
    const noTsMd = readFileSync(noTs.markdownPath, 'utf8');
    expect(noTsMd).not.toContain('- [**00:12**]');
    expect(noTsMd).toContain('第一章中文');
  });

  test('播客导出：shownotes + 封面 + 转写字幕', async () => {
    const dir = join(OUT, 'pod-demo');
    mkdirSync(dir, { recursive: true });
    const notePath = join(dir, 'ep.note.txt');
    const coverPath = join(dir, 'ep.cover.jpg');
    const subPath = join(dir, 'ep.srt');
    writeFileSync(notePath, '标题：第 10 期聊聊工具链\n节目：工程电台\n\n本期讨论本地素材库。\n', 'utf8');
    writeFileSync(coverPath, makeJpeg());
    writeFileSync(subPath, '1\n00:00:01,000 --> 00:00:04,000\n大家好欢迎收听工程电台\n', 'utf8');
    const res = await exportMarkdownBundle({
      outDir: OUT,
      candidates: [
        { kind: 'note', platform: 'podcast', sourceId: 'ep010', requestedFormat: 'audio', actualFormat: 'note', status: 'saved', path: notePath, bytes: 1, ext: 'txt', reason: null },
        { kind: 'cover', platform: 'podcast', sourceId: 'ep010', requestedFormat: 'audio', actualFormat: 'audio', status: 'saved', path: coverPath, bytes: 1, ext: 'jpg', reason: null },
        { kind: 'subtitle', platform: 'podcast', sourceId: 'ep010', language: 'zh', subtitleFormat: 'srt', requestedFormat: 'transcribe', actualFormat: 'transcribe', status: 'saved', path: subPath, bytes: 1, ext: 'srt', reason: null },
      ],
      skipFfprobe: true,
    });
    expect(res.stats.images).toBe(1);
    expect(res.stats.subtitleCues).toBe(1);
    const md = readFileSync(res.markdownPath, 'utf8');
    expect(md).toContain('本期讨论本地素材库。');
    expect(md).toContain('大家好欢迎收听工程电台');
  });

  test('安全边界与错误：拒绝越界路径、符号链接与空可导出内容', async () => {
    const outsideFile = join(TMP, 'outside.txt');
    writeFileSync(outsideFile, 'secret', 'utf8');
    await expect(exportMarkdownBundle({
      outDir: OUT,
      candidates: [
        { kind: 'note', platform: 'xiaohongshu', sourceId: 'evil1', requestedFormat: 'note', actualFormat: 'note', status: 'saved', path: outsideFile, bytes: 6, ext: 'txt', reason: null },
      ],
      skipFfprobe: true,
    })).rejects.toMatchObject({ code: 'forbidden' });

    const symPath = join(OUT, 'sym-note.txt');
    let symlinkCreated = false;
    try {
      symlinkSync(outsideFile, symPath, 'file');
      symlinkCreated = true;
    } catch (err: any) {
      if (err?.code !== 'EPERM') throw err;
    }
    if (symlinkCreated) {
      await expect(exportMarkdownBundle({
        outDir: OUT,
        candidates: [
          { kind: 'note', platform: 'xiaohongshu', sourceId: 'evil2', requestedFormat: 'note', actualFormat: 'note', status: 'saved', path: symPath, bytes: 6, ext: 'txt', reason: null },
        ],
        skipFfprobe: true,
      })).rejects.toMatchObject({ code: 'forbidden' });
    }

    await expect(exportMarkdownBundle({
      outDir: OUT,
      candidates: [
        { kind: 'danmaku_xml', platform: 'bilibili', sourceId: 'empty1', requestedFormat: 'best', actualFormat: 'best', status: 'saved', path: join(OUT, 'missing.xml'), bytes: 1, ext: 'xml', reason: null },
      ],
      skipFfprobe: true,
    })).rejects.toMatchObject({ code: 'bad_input' });
  });

  test('CLI export <source_id> --json 与 HTTP POST /api/export/markdown 端到端', async () => {
    const dir = join(OUT, 'e2e-export');
    mkdirSync(dir, { recursive: true });
    const notePath = join(dir, 'note.txt');
    writeFileSync(notePath, '标题：端到端导出\n\nCLI 与 HTTP 共享内核。\n', 'utf8');
    recordArtifacts([
      { kind: 'note', platform: 'xiaohongshu', sourceId: 'e2e001', requestedFormat: 'note', actualFormat: 'note', status: 'saved', path: notePath, bytes: 1, ext: 'txt', reason: null },
    ], OUT, { item: { title: '端到端导出', author: 'Tester' } });

    // CLI
    const cli = resolve(import.meta.dir, '../src/cli.ts');
    const cliProc = Bun.spawn([process.execPath, cli, 'export', 'e2e001', '--platform', 'xiaohongshu', '--style', 'obsidian', '-o', OUT, '--json'], {
      stdout: 'pipe', stderr: 'pipe', env: { ...process.env },
    });
    const cliOut = await new Response(cliProc.stdout).text();
    const cliErr = await new Response(cliProc.stderr).text();
    expect(await cliProc.exited, cliErr).toBe(0);
    const cliJson = JSON.parse(cliOut);
    expect(cliJson.ok).toBe(true);
    expect(cliJson.style).toBe('obsidian');
    expect(existsSync(cliJson.markdownPath)).toBe(true);

    // HTTP server
    const port = 19100 + Math.floor(Math.random() * 800);
    const token = 'md-test-token';
    const base = `http://127.0.0.1:${port}`;
    const serverScript = resolve(import.meta.dir, '../src/server.ts');
    const srv = Bun.spawn([process.execPath, serverScript, '--port', String(port), '--token', token, '-o', OUT, '--no-open'], {
      stdout: 'pipe', stderr: 'pipe', env: { ...process.env },
    });
    try {
      let up = false;
      for (let i = 0; i < 80; i += 1) {
        try {
          const r = await fetch(`${base}/api/health`, { headers: { 'X-VDL-Token': token } });
          if (r.ok) { up = true; break; }
        } catch { /* wait */ }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(up).toBe(true);

      const badRes = await fetch(`${base}/api/export/markdown`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-VDL-Token': token },
        body: JSON.stringify({ source_id: 'e2e001', export_dir: TMP }),
      });
      expect(badRes.status).toBe(400);

      const okRes = await fetch(`${base}/api/export/markdown`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-VDL-Token': token },
        body: JSON.stringify({ source_id: 'e2e001', platform: 'xiaohongshu', style: 'standard' }),
      });
      expect(okRes.status).toBe(200);
      const data = await okRes.json() as any;
      expect(data.ok).toBe(true);
      expect(data.stats.brokenLinks).toBe(0);
      expect(existsSync(data.markdownPath)).toBe(true);
    } finally {
      srv.kill();
      await srv.exited.catch(() => {});
    }
  });
});
