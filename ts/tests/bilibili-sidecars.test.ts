import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { platformOf } from '../src/core/platform';
import { cookieHeader, getBilibiliApi, inspectBilibiliApi, probeBilibiliApi, refetchSidecars } from '../src/engines/bilibili_api';
import { buildArtifacts } from '../src/core/artifacts';
import { embedBiliChapters } from '../src/engines/bilibili_chapters';
import { FFMPEG_PATH } from './env';
import { downloadBilibili, probeBilibili } from '../../mobile/android/engine/src/bilibili';
import { resolveBridgeCall, setBridgeTransport } from '../../mobile/android/engine/shims/bridge';
import { bridgeFetch } from '../../mobile/android/engine/shims/fetch';

const originalFetch = globalThis.fetch;
const originalLocal = process.env.LOCALAPPDATA;
const originalAuth = process.env.VDL_AUTH_DIR;
const bv = 'BV1234567890';
const share = '【标题里提到 BV0987654321】 https://b23.tv/example 点开看第二集';
let dir: string;

test('B 站引擎与扫码入口使用同一个独立账号目录', () => {
  const auth = join(dir, 'auth');
  mkdirSync(auth, { recursive: true });
  writeFileSync(join(auth, 'bilibili.json'), JSON.stringify({
    cookies: [{ domain: '.bilibili.com', name: 'test_marker', value: 'fixture' }],
  }));
  expect(cookieHeader().includes('test_marker=')).toBe(true);
});
let failure: 'none' | 'empty' | 'login' | 'wrong_cid' | 'bad_time' | 'bad_text' | 'missing_params';
let audio: boolean;
let chapters: object[];
let requested: string[];
let streams: Map<string, Buffer>;
let played: number[];
let queried: number[];

// 故意让两 P 时长相近，且 playurl 不给时长。必须按选中 P 校验，不能用全稿时长或只靠时长认稿。
async function fixture(input: string, options?: RequestInit): Promise<Response> {
  const url = new URL(input);
  requested.push(url.pathname);
  const ok = (data: object) => Response.json({ code: 0, data });
  const cid = Number(url.searchParams.get('cid'));
  switch (url.pathname) {
    case '/example':
      expect(options?.redirect).toBe('manual');
      return Response.redirect('https://www.bilibili.com/video/' + bv + '?p=2', 302);
    case '/outside':
      return Response.redirect('https://example.invalid/video/' + bv);
    case '/x/web-interface/view':
      return ok({ bvid: bv, aid: 88, title: 'Two', duration: 202, pages: [
        { page: 1, cid: 111, duration: 100 }, { page: 2, cid: 222, duration: 102 },
      ] });
    case '/x/player/playurl':
      played.push(cid);
      return ok({ dash: { video: [{ width: 1920, height: 1080, codecs: 'avc1', bandwidth: 80,
        baseUrl: 'https://media.invalid/video' }], audio: audio
          ? [{ baseUrl: 'https://media.invalid/audio', bandwidth: 32, codecs: 'mp4a.40.2' }] : [] } });
    case '/video': return new Response(streams.get('/video') || 'v');
    case '/audio': return new Response(streams.get('/audio') || 'audio');
    case '/x/web-interface/nav':
      return ok(failure === 'missing_params' ? {} : { wbi_img: {
        img_url: 'a'.repeat(32) + '.png', sub_url: 'b'.repeat(32) + '.png',
      } });
    case '/x/player/wbi/v2': {
      expect(url.searchParams.get('aid')).toBe('88');
      expect(url.searchParams.has('w_rid')).toBe(true);
      queried.push(cid);
      const subtitles = failure === 'empty' || failure === 'login' ? [] : [
        { lan: 'ai-zh', lan_doc: '自动中文', subtitle_url: '//media.invalid/auto' },
        { lan: 'zh-CN', subtitle_url: '//media.invalid/' + (cid === 111 ? 'zh' : 'broken') },
        { lan: 'en', subtitle_url: '//media.invalid/en' },
      ];
      return ok({
        aid: 88, bvid: bv, cid: failure === 'wrong_cid' ? 999 : cid, view_points: chapters,
        need_login_subtitle: failure === 'login', subtitle: { subtitles },
      });
    }
    case '/broken': return new Response(null, { status: 503 });
    case '/zh': case '/en': case '/auto':
      return Response.json({ body: [{
        from: 4, to: failure === 'bad_time' ? 500 : 80,
        content: failure === 'bad_text' ? '  ' : url.pathname === '/zh' ? '第一集' : url.pathname === '/en' ? 'Part two' : '自动字幕',
      }] });
    default: throw new Error('未模拟的请求 ' + url.pathname);
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vdacc-bili-parts-'));
  process.env.LOCALAPPDATA = dir;
  process.env.VDL_AUTH_DIR = join(dir, 'auth');
  failure = 'none';
  audio = false;
  chapters = [];
  requested = [];
  streams = new Map();
  played = [];
  queried = [];
  globalThis.fetch = fixture as typeof fetch;
});

afterEach(() => {
  setBridgeTransport(null);
  globalThis.fetch = originalFetch;
  if (originalLocal === undefined) delete process.env.LOCALAPPDATA;
  else process.env.LOCALAPPDATA = originalLocal;
  if (originalAuth === undefined) delete process.env.VDL_AUTH_DIR;
  else process.env.VDL_AUTH_DIR = originalAuth;
  rmSync(dir, { recursive: true, force: true });
});

const cases = [
  { input: bv + '?p=1', page: 1, cid: 111, lang: 'zh-CN', text: '第一集' },
  { input: share, page: 2, cid: 222, lang: 'en', text: 'Part two' },
];

test('桌面：分享文案和裸 BV 分 P 的播放、字幕 CID、语言和正文对应，坏轨可回退', async () => {
  for (const sample of cases) {
    expect(platformOf(sample.input)).toBe('bilibili');
    const stem = join(dir, bv + '_Two_P' + sample.page + '_1080P');
    writeFileSync(stem + '.mp4', 'existing video');
    const out = await getBilibiliApi(sample.input, null, dir, { subs: true });
    expect(out).toMatchObject({ srtStatus: 'saved', srtCid: sample.cid, srtLang: sample.lang, srt: stem + '.srt' });
    expect(readFileSync(stem + '.srt', 'utf8')).toContain(sample.text);
  }
  expect(played).toEqual([111, 222]);
  expect(queried).toEqual(played);
});

function useAndroidBridge() {
  const files = new Map<string, string>();
  const transfers: string[] = [];
  globalThis.fetch = bridgeFetch as typeof fetch;
  setBridgeTransport((id, method, json) => {
    const payload = JSON.parse(json);
    const reply = (data: object) => resolveBridgeCall(id, JSON.stringify({ ok: true, data }));
    if (method === 'http.request') {
      void fixture(payload.url, { redirect: payload.followRedirects ? 'follow' : 'manual' }).then(async (res) => {
        reply({ status: res.status, headers: Object.fromEntries(res.headers), bodyBase64: Buffer.from(await res.arrayBuffer()).toString('base64') });
      });
    } else if (method === 'transfer.start') {
      transfers.push(payload.url);
      reply({ jobId: id, resumeFrom: 0 });
      (globalThis as any).__VDACC_EVENT__('transfer', id, JSON.stringify({ status: 'done', bytes: 1 }));
    } else if (method === 'fs.openWrite') {
      reply({ handle: payload.name });
    } else if (method === 'fs.writeChunk') {
      files.set(payload.handle, Buffer.from(payload.base64, 'base64').toString());
      reply({});
    } else if (method === 'fs.publish') reply({ path: payload.name, bytes: 1 });
    else if (['auth.loggedIn', 'fs.rename', 'fs.closeWrite'].includes(method)) reply({});
    else throw new Error('未模拟的桥调用 ' + method);
  });
  return { files, transfers };
}

test('Android：走 JS 网络桥、下载与发布入口，两 P 的字幕和桌面一致', async () => {
  const { files } = useAndroidBridge();
  for (const sample of cases) {
    const out = await downloadBilibili(sample.input, null, {}, { subs: true });
    expect(out).toMatchObject({ srtStatus: 'saved', srtCid: sample.cid, srtLang: sample.lang });
    expect(files.get(out.srt!)).toContain(sample.text);
  }
  expect(played).toEqual([111, 222]);
  expect(queried).toEqual(played);
});

test('只查当前 P 的语言和章节不取流或正文，常规探测继续推荐视频', async () => {
  chapters = [{ content: '开场', from: 0, to: 10 }, { content: '正文', from: 10 }];
  const result = await inspectBilibiliApi(share);
  expect(result.media).toMatchObject({
    cid: 222, subtitleStatus: 'available',
    chapters: [{ title: '开场', startMs: 0, endMs: 10000 }, { title: '正文', startMs: 10000, endMs: 102000 }],
  });
  expect(result.media?.subtitleTracks).toEqual([
    { lang: 'zh-CN', label: 'zh-CN', ai: false }, { lang: 'en', label: 'en', ai: false },
    { lang: 'ai-zh', label: '自动中文', ai: true },
  ]);
  expect(result.formats.map(f => f.id)).toEqual(['subtitle']);
  expect(requested).toEqual(['/example', '/x/web-interface/view', '/x/web-interface/nav', '/x/player/wbi/v2']);
  const ordinary = await probeBilibiliApi(bv);
  expect(ordinary.media?.cid).toBe(111);
  expect(ordinary.formats.filter(f => f.recommended).map(f => f.id)).toEqual(['bili-1920']);
  expect(ordinary.formats.at(-1)?.id).toBe('subtitle');
  failure = 'wrong_cid';
  expect((await inspectBilibiliApi(bv)).media).toMatchObject({
    subtitleStatus: 'identity_mismatch', subtitleTracks: [], chapters: [],
  });
  failure = 'login';
  expect((await inspectBilibiliApi(bv)).media).toMatchObject({ subtitleStatus: 'login_required', subtitleTracks: [] });
});

test('仅字幕分语言落盘，AI 与人工分开；指定轨不存在或请求失败时不回退', async () => {
  const human = await getBilibiliApi(bv, 'subtitle', dir, { subLang: 'zh-CN' });
  const ai = await getBilibiliApi(bv, 'subtitle', dir, { subLang: 'ai-zh' });
  expect(human.path.endsWith('.zh-CN.srt')).toBe(true);
  expect(ai.path.endsWith('.ai-zh.srt')).toBe(true);
  expect(readFileSync(human.path, 'utf8')).toContain('第一集');
  expect(readFileSync(ai.path, 'utf8')).toContain('自动字幕');
  expect(ai.warnings.join(' ')).toContain('AI');
  const artifacts = buildArtifacts(human, 'subtitle', {});
  expect(artifacts).toHaveLength(1);
  expect(artifacts[0]).toMatchObject({ kind: 'subtitle', status: 'saved', cid: 111, language: 'zh-CN', path: human.path });
  await expect(getBilibiliApi(bv, 'subtitle', dir, { subLang: 'zh' })).rejects.toMatchObject({ code: 'language_unavailable' });
  await expect(getBilibiliApi(share, 'subtitle', dir, { subLang: 'zh-CN' })).rejects.toMatchObject({ code: 'request_failed' });
  expect(requested).not.toContain('/en');
  expect(played).toEqual([]);
});

test('桌面音频和补取按语言保存，不取视频轨，不覆盖其它语言', async () => {
  audio = true;
  const result = await getBilibiliApi(bv, 'audio', dir, { subLang: 'en', chapters: true });
  expect(result).toMatchObject({ srtLang: 'en', srtStatus: 'saved', chapterStatus: 'unsupported' });
  expect(requested).toContain('/audio');
  expect(requested).not.toContain('/video');
  const other = await refetchSidecars(bv, result.path, { subLang: 'zh-CN' });
  expect(readFileSync(result.srt!, 'utf8')).toContain('Part two');
  expect(readFileSync(other.srt!, 'utf8')).toContain('第一集');
  expect(played).toEqual([111]);
});

test('Android 仅字幕和音频带字幕按语言发布，章节请求明确报告不支持', async () => {
  const { files, transfers } = useAndroidBridge();
  expect((await probeBilibili(share, true)).media).toMatchObject({ cid: 222, subtitleStatus: 'available' });
  const subtitle = await downloadBilibili(share, 'subtitle', {}, { subLang: 'en' });
  expect(files.get(subtitle.path)).toContain('Part two');
  expect(played).toEqual([]);
  expect(transfers).toEqual([]);
  audio = true;
  const probe = await probeBilibili(bv);
  expect(probe.formats.map(f => f.id)).toEqual(['bili-1920', 'audio', 'subtitle']);
  const result = await downloadBilibili(bv, 'audio', {}, { subLang: 'ai-zh', chapters: true });
  expect(result).toMatchObject({ srtLang: 'ai-zh', srtCid: 111, chapterStatus: 'unsupported' });
  expect(result.path.endsWith('.m4a')).toBe(true);
  expect(files.get(result.srt!)).toContain('自动字幕');
  expect(transfers).toEqual(['https://media.invalid/audio']);
});

test('无章节或封装失败时保留成片，明确返回原因', async () => {
  const path = join(dir, bv + '_Two_P1_1080P.mp4');
  writeFileSync(path, 'existing video');
  const empty = await getBilibiliApi(bv, null, dir, { chapters: true });
  expect(empty).toMatchObject({ chapterStatus: 'unavailable', chapterCount: 0 });
  expect(empty.chapterReason).toBeTruthy();
  chapters = [{ content: '标题', from: 0, to: 100 }];
  const failed = await getBilibiliApi(bv, null, dir, { chapters: true });
  expect(failed).toMatchObject({ chapterStatus: 'failed', chapterCount: 0 });
  expect(readFileSync(path, 'utf8')).toBe('existing video');
});

test.skipIf(!FFMPEG_PATH || !Bun.which('ffprobe'))('实际封装后用 ffprobe 核对平台章节标题与起止时间', async () => {
  const path = join(dir, bv + '_Two_P1_1080P.mp4');
  const sub = join(dir, 'original.srt');
  writeFileSync(sub, '1\n00:00:00,000 --> 00:00:01,000\n原字幕\n');
  const videoPath = join(dir, 'video.mp4');
  const video = Bun.spawnSync([FFMPEG_PATH!, '-loglevel', 'error', '-f', 'lavfi', '-i',
    'color=black:size=32x32:rate=1:duration=100', '-i', sub, '-c:v', 'mpeg4', '-c:s', 'mov_text', videoPath]);
  expect(video.exitCode).toBe(0);
  const audioPath = join(dir, 'audio.m4a');
  const sound = Bun.spawnSync([FFMPEG_PATH!, '-loglevel', 'error', '-f', 'lavfi', '-i',
    'anullsrc=r=8000:cl=mono:d=100', '-c:a', 'aac', audioPath]);
  expect(sound.exitCode).toBe(0);
  audio = true;
  streams.set('/video', readFileSync(videoPath));
  streams.set('/audio', readFileSync(audioPath));
  chapters = [{ content: '开场 #1; a=b', from: 0, to: 30 }, { content: '演示', from: 30, to: 100 }];
  const out = await getBilibiliApi(bv, null, dir, { chapters: true, subLang: 'en' });
  expect(out).toMatchObject({ skipped: false, chapterStatus: 'embedded', chapterCount: 2, srtLang: 'en' });
  expect(queried).toEqual([111]);
  const probe = Bun.spawnSync(['ffprobe', '-v', 'error', '-show_chapters', '-of', 'json', out.path]);
  expect(probe.exitCode).toBe(0);
  const rows = JSON.parse(probe.stdout.toString()).chapters;
  expect(rows.map((row: any) => [row.tags.title, Number(row.start_time), Number(row.end_time)]))
    .toEqual([['开场 #1; a=b', 0, 30], ['演示', 30, 100]]);
  chapters = [{ content: '修订', from: 0, to: 100 }];
  const again = await getBilibiliApi(bv, null, dir, { chapters: true });
  expect(again).toMatchObject({ skipped: true, chapterStatus: 'embedded', chapterCount: 1 });
  const updated = Bun.spawnSync(['ffprobe', '-v', 'error', '-show_chapters', '-show_streams', '-of', 'json', path]);
  const final = JSON.parse(updated.stdout.toString());
  expect(final.chapters.map((row: any) => row.tags.title)).toEqual(['修订']);
  expect(final.streams.map((row: any) => row.codec_type).sort()).toEqual(['audio', 'data', 'subtitle', 'video']);
  const extracted = Bun.spawnSync([FFMPEG_PATH!, '-loglevel', 'error', '-i', path, '-map', '0:s:0', '-f', 'srt', '-']);
  expect(extracted.stdout.toString()).toContain('原字幕');
});

test.skipIf(!FFMPEG_PATH)('已有 MKV 重封装章节后保留内嵌字幕和附件原文', async () => {
  const path = join(dir, 'existing.mkv');
  const sub = join(dir, 'original.srt');
  const note = join(dir, 'note.txt');
  writeFileSync(sub, '1\n00:00:00,000 --> 00:00:01,000\n内嵌字幕\n');
  writeFileSync(note, '保留的附件');
  const video = Bun.spawnSync([FFMPEG_PATH!, '-loglevel', 'error', '-f', 'lavfi', '-i',
    'color=black:size=32x32:rate=1:duration=2', '-i', sub, '-attach', note, '-metadata:s:t', 'mimetype=text/plain',
    '-c:v', 'mpeg4', '-c:s', 'srt', path]);
  expect(video.exitCode).toBe(0);
  const result = await embedBiliChapters(path, {
    tracks: [], chapters: [{ title: '第一章', startMs: 0, endMs: 2000 }],
  });
  expect(result.chapterStatus).toBe('embedded');
  const extracted = join(dir, 'saved.txt');
  const read = Bun.spawnSync([FFMPEG_PATH!, '-loglevel', 'error', '-dump_attachment:t:0', extracted,
    '-i', path, '-map', '0:s:0', '-f', 'srt', '-']);
  expect(read.exitCode).toBe(0);
  expect(read.stdout.toString()).toContain('内嵌字幕');
  expect(readFileSync(extracted, 'utf8')).toBe('保留的附件');
});

test('无效分 P 和站外跳转直接报错，不能改下其他稿件或分 P', async () => {
  for (const input of [bv + '?p=3', bv + '?p=1.5', 'https://b23.tv/outside']) {
    await expect(probeBilibiliApi(input)).rejects.toMatchObject({ code: 'bad_input' });
  }
  expect(played).toEqual([]);
});

test('补取时分 P 已换 CID，保留原字幕', async () => {
  const video = join(dir, 'video.mp4');
  writeFileSync(join(dir, 'video.srt'), 'existing');
  await expect(refetchSidecars(share, video, { expectedCid: 111 })).rejects.toMatchObject({ code: 'identity_mismatch' });
  expect(queried).toEqual([]);
  expect(readFileSync(join(dir, 'video.srt'), 'utf8')).toBe('existing');
});

test('未请求、零轨、身份不符、时间异常、空正文、查询失败各自可辨，不写伪 SRT', async () => {
  const video = join(dir, 'video.mp4');
  const skipped = await refetchSidecars(bv, video, { subs: false });
  expect(skipped.srtStatus).toBe('not_requested');
  expect(queried).toEqual([]);
  for (const [mode, status] of [
    ['empty', 'no_tracks'], ['login', 'login_required'], ['wrong_cid', 'identity_mismatch'], ['bad_time', 'invalid_timeline'],
    ['bad_text', 'invalid_content'], ['missing_params', 'request_failed'],
  ] as const) {
    failure = mode;
    queried = [];
    const out = await refetchSidecars(bv, video);
    expect(out).toMatchObject({ srtStatus: status, srt: null, srtCount: 0 });
    expect(out.srtReason).toBeTruthy();
    if (mode === 'missing_params') expect(queried).toEqual([]);
    expect(existsSync(join(dir, 'video.srt'))).toBe(false);
  }
});

test('同 P 多选语言与多格式（SRT/TXT/JSON）：一次查表、零正片流量、缺轨不回退 AI（方案 A）', async () => {
  const out = await getBilibiliApi(bv, 'subtitle', dir, {
    subLangs: ['zh-CN', 'en', 'fr-FR'],
    subFormats: ['srt', 'txt', 'json'],
  });
  expect(played).toEqual([]);
  expect(queried).toEqual([111]);
  expect(requested.filter(p => p === '/x/player/wbi/v2')).toHaveLength(1);
  expect(requested.filter(p => p === '/zh')).toHaveLength(1);
  expect(requested.filter(p => p === '/en')).toHaveLength(1);
  expect(requested).not.toContain('/auto');

  const stem = join(dir, `${bv}_Two_P1_subtitle`);
  expect(out).toMatchObject({
    srtStatus: 'saved', srtCid: 111, srtLang: 'zh-CN', srt: `${stem}.zh-CN.srt`,
  });
  expect(out.subtitles).toHaveLength(9);
  expect(out.subtitles.filter(s => s.status === 'saved')).toHaveLength(6);
  expect(out.subtitles.filter(s => s.status === 'language_unavailable')).toHaveLength(3);
  expect(out.warnings.some(w => w.includes('fr-FR'))).toBe(true);
  expect(out.warnings.join(' ')).not.toContain('AI');

  expect(readFileSync(`${stem}.zh-CN.txt`, 'utf8')).toBe('第一集\n');
  expect(readFileSync(`${stem}.en.txt`, 'utf8')).toBe('Part two\n');
  const enJson = JSON.parse(readFileSync(`${stem}.en.json`, 'utf8'));
  expect(enJson).toMatchObject({ schema: 1, cid: 111, lang: 'en', count: 1 });
  expect(enJson.cues[0]).toMatchObject({ index: 1, from_ms: 4000, to_ms: 80000, content: 'Part two' });

  const artifacts = buildArtifacts(out, 'subtitle', {
    subLangs: ['zh-CN', 'en', 'fr-FR'], subFormats: ['srt', 'txt', 'json'],
  });
  expect(artifacts).toHaveLength(9);
  expect(artifacts.filter(a => a.status === 'saved')).toHaveLength(6);
  expect(artifacts.filter(a => a.status === 'missing')).toMatchObject([
    { kind: 'subtitle', language: 'fr-FR', subtitleFormat: 'srt', code: 'language_unavailable', cid: 111 },
    { kind: 'subtitle', language: 'fr-FR', subtitleFormat: 'txt', code: 'language_unavailable', cid: 111 },
    { kind: 'subtitle', language: 'fr-FR', subtitleFormat: 'json', code: 'language_unavailable', cid: 111 },
  ]);
});

test('两集双语与方案 A 部分失败：P1 双语齐全、P2 单轨失败保留可用轨、全失败仍报错', async () => {
  const p1 = await getBilibiliApi(`${bv}?p=1`, 'subtitle', dir, { subLangs: ['zh-CN', 'en'] });
  expect(p1.subtitles.map(s => [s.cid, s.lang, s.status])).toEqual([
    [111, 'zh-CN', 'saved'],
    [111, 'en', 'saved'],
  ]);

  const p2 = await getBilibiliApi(share, 'subtitle', dir, { subLangs: ['zh-CN', 'en'] });
  expect(p2).toMatchObject({ srtStatus: 'saved', srtCid: 222, srtLang: 'en' });
  expect(p2.subtitles).toMatchObject([
    { cid: 222, lang: 'zh-CN', status: 'request_failed', path: null },
    { cid: 222, lang: 'en', status: 'saved' },
  ]);
  expect(readFileSync(p2.srt!, 'utf8')).toContain('Part two');
  expect(requested).not.toContain('/auto');

  await expect(getBilibiliApi(bv, 'subtitle', dir, { subLangs: ['fr-FR', 'ja'] }))
    .rejects.toMatchObject({ code: 'language_unavailable' });
});

test('音频、章节视频和补取共用多轨字幕，且章节与多轨只查一次播放器', async () => {
  audio = true;
  const audioOut = await getBilibiliApi(bv, 'audio', dir, {
    subLangs: ['zh-CN', 'en'], subFormats: ['srt', 'txt'],
  });
  expect(played).toEqual([111]);
  expect(queried).toEqual([111]);
  expect(audioOut.subtitles.filter(s => s.status === 'saved')).toHaveLength(4);
  expect(requested).not.toContain('/video');

  const refetched = await refetchSidecars(bv, audioOut.path, {
    subLangs: ['zh-CN', 'en'], subFormats: ['srt', 'json'], expectedCid: 111,
  });
  expect(refetched.subtitles?.filter(s => s.status === 'saved')).toHaveLength(4);
  expect(existsSync(audioOut.path.replace(/\.m4a$/, '.en.json'))).toBe(true);

  queried = [];
  chapters = [{ content: '序章', from: 0, to: 100 }];
  writeFileSync(join(dir, `${bv}_Two_P1_1080P.mp4`), 'existing video');
  const videoOut = await getBilibiliApi(bv, null, dir, {
    chapters: true, subLangs: ['zh-CN', 'en'], subFormats: ['srt', 'txt'],
  });
  expect(queried).toEqual([111]);
  expect(videoOut.subtitles.filter(s => s.status === 'saved')).toHaveLength(4);
});

test('Android 桥接支持同 P 多轨多格式及方案 A 部分缺轨', async () => {
  const { files, transfers } = useAndroidBridge();
  const out = await downloadBilibili(bv, 'subtitle', {}, {
    subLangs: ['zh-CN', 'en', 'fr-FR'], subFormats: ['srt', 'txt', 'json'],
  });
  expect(played).toEqual([]);
  expect(transfers).toEqual([]);
  expect(out.subtitles.filter(s => s.status === 'saved')).toHaveLength(6);
  expect(out.subtitles.filter(s => s.status === 'language_unavailable')).toHaveLength(3);
  expect(files.get(`${bv}_Two_P1_subtitle.zh-CN.txt`)).toBe('第一集\n');
  expect(JSON.parse(files.get(`${bv}_Two_P1_subtitle.en.json`)!)).toMatchObject({ cid: 111, lang: 'en', count: 1 });

  const p2 = await downloadBilibili(share, 'subtitle', {}, { subLangs: ['zh-CN', 'en'] });
  expect(p2).toMatchObject({ srtStatus: 'saved', srtCid: 222, srtLang: 'en' });
  expect(p2.subtitles[0]).toMatchObject({ lang: 'zh-CN', status: 'request_failed' });
  expect(files.get(p2.srt!)).toContain('Part two');
  expect(requested).not.toContain('/auto');
});
