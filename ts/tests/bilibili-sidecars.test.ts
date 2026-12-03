import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { platformOf } from '../src/core/platform';
import { getBilibiliApi, probeBilibiliApi, refetchSidecars } from '../src/engines/bilibili_api';
import { downloadBilibili } from '../../mobile/android/engine/src/bilibili';
import { resolveBridgeCall, setBridgeTransport } from '../../mobile/android/engine/shims/bridge';
import { bridgeFetch } from '../../mobile/android/engine/shims/fetch';

const originalFetch = globalThis.fetch;
const originalLocal = process.env.LOCALAPPDATA;
const originalAuth = process.env.VDL_AUTH_DIR;
const bv = 'BV1234567890';
const share = '【标题里提到 BV0987654321】 https://b23.tv/example 点开看第二集';
let dir: string;
let failure: 'none' | 'empty' | 'wrong_cid' | 'bad_time' | 'bad_text' | 'missing_params';
let played: number[];
let queried: number[];

// 故意让两 P 时长相近，且 playurl 不给时长。必须按选中 P 校验，不能用全稿时长或只靠时长认稿。
async function fixture(input: string, options?: RequestInit): Promise<Response> {
  const url = new URL(input);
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
        baseUrl: 'https://media.invalid/video' }], audio: [] } });
    case '/video': return new Response('v');
    case '/x/web-interface/nav':
      return ok(failure === 'missing_params' ? {} : { wbi_img: {
        img_url: 'a'.repeat(32) + '.png', sub_url: 'b'.repeat(32) + '.png',
      } });
    case '/x/player/wbi/v2': {
      expect(url.searchParams.get('aid')).toBe('88');
      expect(url.searchParams.has('w_rid')).toBe(true);
      queried.push(cid);
      const subtitles = failure === 'empty' ? [] : [
        { lan: 'ai-zh', subtitle_url: '//media.invalid/wrong' },
        { lan: 'zh-CN', subtitle_url: '//media.invalid/' + (cid === 111 ? 'zh' : 'broken') },
        { lan: 'en', subtitle_url: '//media.invalid/en' },
      ];
      return ok({ aid: 88, bvid: bv, cid: failure === 'wrong_cid' ? 999 : cid, subtitle: { subtitles } });
    }
    case '/broken': return new Response(null, { status: 503 });
    case '/zh': case '/en': case '/wrong':
      return Response.json({ body: [{
        from: 4, to: failure === 'bad_time' ? 500 : 80,
        content: failure === 'bad_text' ? '  ' : url.pathname === '/zh' ? '第一集' : url.pathname === '/en' ? 'Part two' : '错轨',
      }] });
    default: throw new Error('未模拟的请求 ' + url.pathname);
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vdacc-bili-parts-'));
  process.env.LOCALAPPDATA = dir;
  process.env.VDL_AUTH_DIR = join(dir, 'auth');
  failure = 'none';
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

test('Android：走 JS 网络桥、下载与发布入口，两 P 的字幕和桌面一致', async () => {
  const files = new Map<string, string>();
  globalThis.fetch = bridgeFetch as typeof fetch;
  setBridgeTransport((id, method, json) => {
    const payload = JSON.parse(json);
    const reply = (data: object) => resolveBridgeCall(id, JSON.stringify({ ok: true, data }));
    if (method === 'http.request') {
      void fixture(payload.url, { redirect: payload.followRedirects ? 'follow' : 'manual' }).then(async (res) => {
        reply({ status: res.status, headers: Object.fromEntries(res.headers), bodyBase64: Buffer.from(await res.arrayBuffer()).toString('base64') });
      });
    } else if (method === 'transfer.start') {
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
  for (const sample of cases) {
    const out = await downloadBilibili(sample.input, null, {}, { subs: true });
    expect(out).toMatchObject({ srtStatus: 'saved', srtCid: sample.cid, srtLang: sample.lang });
    expect(files.get(out.srt!)).toContain(sample.text);
  }
  expect(played).toEqual([111, 222]);
  expect(queried).toEqual(played);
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
    ['empty', 'no_tracks'], ['wrong_cid', 'identity_mismatch'], ['bad_time', 'invalid_timeline'],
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
