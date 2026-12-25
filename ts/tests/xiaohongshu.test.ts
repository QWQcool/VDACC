import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { recordArtifacts } from '../src/core/archive';
import { buildArtifacts } from '../src/core/artifacts';
import { GalleryImageError } from '../src/core/gallery';
import { platformOf } from '../src/core/platform';
import { streamUrlAllowed } from '../src/core/security';
import { retryPicture } from '../src/core/shop_selection';
import { readRegisteredTextArtifact, selectReadableArtifact } from '../src/core/text_read';
import {
  buildNoteMetadata, extractNoteId, extractXhsImages, extractXhsVideoStreams,
  formatNoteText, getXiaohongshu, parseInitialState, parseXiaohongshuNote, probeXiaohongshu,
} from '../src/engines/xiaohongshu';
import { summarizeProbe } from '../src/mcp';

const PNG = Buffer.concat([
  Buffer.from('89504e470d0a1a0a', 'hex'),
  Buffer.from('0000000d', 'hex'), Buffer.from('IHDR'), Buffer.alloc(17),
  Buffer.from('IDAT'), Buffer.alloc(16, 1),
  Buffer.from('0000000049454e44ae426082', 'hex'),
]);
const JPG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
  Buffer.from('JFIF\0'), Buffer.from([0xff, 0xda, 0x01, 0x02, 0x03, 0xff, 0xd9]),
]);
const MP4 = Buffer.concat([Buffer.from('\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2'), Buffer.alloc(4096, 0x42)]);

const NOTE_ID = '6a93a71c000000001f01f9ff';

describe('小红书路由、状态解析与纯函数', () => {
  test('platformOf 与 extractNoteId 识别各类链接与整段分享文案', () => {
    expect(platformOf(`https://www.xiaohongshu.com/explore/${NOTE_ID}?xsec_token=abc`)).toBe('xiaohongshu');
    expect(platformOf(`https://www.xiaohongshu.com/discovery/item/${NOTE_ID}?xsec_token=abc`)).toBe('xiaohongshu');
    expect(platformOf('68 某博主发了笔记 http://xhslink.com/a/xyz123，复制打开小红书')).toBe('xiaohongshu');
    expect(extractNoteId(`https://www.xiaohongshu.com/explore/${NOTE_ID}?xsec_token=abc`)).toBe(NOTE_ID);
    expect(extractNoteId(`https://www.xiaohongshu.com/discovery/item/${NOTE_ID}`)).toBe(NOTE_ID);
    expect(streamUrlAllowed('https://sns-video-v2.xhscdn.com/stream/1/test.mp4')).toBe(true);
    expect(streamUrlAllowed('https://evil-xhscdn.com/stream/1/test.mp4')).toBe(false);
  });

  test('parseInitialState 安全替换裸 undefined，不破坏正文中的 undefined 与 </script>', () => {
    const html = `<html><body><script>window.__INITIAL_STATE__={"note":{"empty":undefined,"desc":"JS 里 undefined 与 </script> 都不能坏","nested":{"x":undefined,"word":"my_undefined_var"}}}</script></body></html>`;
    const parsed = parseInitialState(html);
    expect(parsed).toEqual({
      note: {
        empty: null,
        desc: 'JS 里 undefined 与 </script> 都不能坏',
        nested: { x: null, word: 'my_undefined_var' },
      },
    });
  });

  test('extractXhsImages 优先 WB_DFT，且 imageKey 对动态签名路径保持稳定', () => {
    const imgsA = extractXhsImages({
      imageList: [{
        width: 1080, height: 1440, livePhoto: true,
        urlPre: 'http://sns-webpic-qc.xhscdn.com/202612060001/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/notes_pre_post/asset1!nd_prv_wlteh_jpg_3',
        infoList: [
          { imageScene: 'WB_PRV', url: 'http://sns-webpic-qc.xhscdn.com/202612060001/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/notes_pre_post/asset1!nd_prv_wlteh_jpg_3' },
          { imageScene: 'WB_DFT', url: 'http://sns-webpic-qc.xhscdn.com/202612060001/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/notes_pre_post/asset1!nd_dft_wlteh_jpg_3' },
        ],
        stream: { h264: [{ masterUrl: 'http://sns-video-v2.xhscdn.com/live1.mp4' }] },
      }],
    });
    const imgsB = extractXhsImages({
      imageList: [{
        infoList: [
          { imageScene: 'WB_DFT', url: 'http://sns-webpic-qc.xhscdn.com/202612062359/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/notes_pre_post/asset1!nd_dft_wlteh_jpg_3' },
        ],
      }],
    });
    expect(imgsA).toHaveLength(1);
    expect(imgsA[0].urls[0]).toBe('https://sns-webpic-qc.xhscdn.com/202612060001/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/notes_pre_post/asset1!nd_dft_wlteh_jpg_3');
    expect(imgsA[0].livePhoto).toBe(true);
    expect(imgsA[0].liveUrls[0]).toBe('https://sns-video-v2.xhscdn.com/live1.mp4');
    expect(imgsA[0].imageKey).toMatch(/^[0-9a-f]{64}$/);
    expect(imgsA[0].imageKey).toBe(imgsB[0].imageKey);
  });

  test('extractXhsImages 兼容 entry.url 与非布尔 livePhoto 但带 stream 的实况图', () => {
    const imgs = extractXhsImages({
      imageList: [{
        fileId: 'live_url_only',
        infoList: [{ imageScene: 'WB_DFT', url: 'https://sns-webpic-qc.xhscdn.com/a.jpg' }],
        stream: { h264: [{ url: 'http://sns-video-v2.xhscdn.com/live_alt.mp4' }] },
      }],
    });
    expect(imgs[0].livePhoto).toBe(true);
    expect(imgs[0].liveUrls[0]).toBe('https://sns-video-v2.xhscdn.com/live_alt.mp4');
  });

  test('extractXhsVideoStreams 按分辨率与 H.264 优先排序，空标题回退正文首行', () => {
    const raw = {
      noteId: NOTE_ID,
      type: 'video',
      title: '',
      desc: '第一行做标题\n第二行是补充 #秋日[话题]#',
      user: { nickname: '摄影乙', userId: 'u123' },
      tagList: [{ name: '秋日' }],
      time: 1792899758000,
      video: {
        capa: { duration: 136 },
        media: {
          stream: {
            h265: [{ width: 720, height: 1280, size: 1000, videoCodec: 'h265', audioCodec: 'aac', masterUrl: 'http://sns-video-v2.xhscdn.com/v265.mp4' }],
            h264: [{ width: 720, height: 1280, size: 1500, videoCodec: 'h264', audioCodec: 'aac', masterUrl: 'http://sns-video-v2.xhscdn.com/v264.mp4', backupUrls: ['http://sns-video-v3.xhscdn.com/v264.mp4'] }],
          },
        },
      },
    };
    const streams = extractXhsVideoStreams(raw);
    expect(streams.map((s) => s.id)).toEqual(['xhs-h264-720x1280', 'xhs-h265-720x1280']);
    expect(streams[0].label).toBe('720P');
    expect(streams[1].label).toBe('720P (H265)');
    const info = parseXiaohongshuNote(raw, `https://www.xiaohongshu.com/explore/${NOTE_ID}?xsec_token=tok`);
    expect(info.displayTitle).toBe('第一行做标题');
    expect(formatNoteText(info)).toContain('标签：#秋日');
    expect(buildNoteMetadata(info).tags).toEqual(['秋日']);
  });
});

describe('小红书离线端到端采集与文本读取', () => {
  const realFetch = globalThis.fetch;
  const origLocal = process.env.LOCALAPPDATA;
  const origAuth = process.env.VDL_AUTH_DIR;
  const origStore = process.env.VDL_STORE;
  const origArchive = process.env.VDL_ARCHIVE;
  let root = '';
  let server: ReturnType<typeof Bun.serve>;
  let base = '';
  let hits: string[] = [];
  let mediaHandler: (path: string) => Response = () => new Response(JPG);
  let pageResponse: (url: string) => { status?: number; finalUrl?: string; html: string };

  function makeStateHtml(note: any) {
    return `<!doctype html><html><script>window.__INITIAL_STATE__=${JSON.stringify({
      note: { noteDetailMap: { [note.noteId]: { note } } },
    })}</script></html>`;
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'vdacc-xhs-'));
    process.env.LOCALAPPDATA = join(root, 'local');
    process.env.VDL_AUTH_DIR = join(root, 'auth');
    process.env.VDL_STORE = join(root, 'jobs.json');
    process.env.VDL_ARCHIVE = join(root, 'archive.sqlite');
    hits = [];
    server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        hits.push(path);
        return mediaHandler(path);
      },
    });
    base = `http://127.0.0.1:${server.port}`;

    const defaultNote = {
      noteId: NOTE_ID,
      type: 'normal',
      title: '杭州秋日扫街攻略',
      desc: '路线从西湖出发，全程拍照很出片。\n#杭州拍照[话题]# #秋日漫游[话题]#',
      user: { nickname: '旅拍小王', userId: 'u_99' },
      tagList: [{ name: '杭州拍照' }, { name: '秋日漫游' }],
      time: 1794101181000,
      ipLocation: '浙江',
      interactInfo: { likedCount: '1280', collectedCount: '430', commentCount: '56' },
      imageList: [
        { fileId: 'f1', width: 1080, height: 1440, infoList: [{ imageScene: 'WB_DFT', url: `${base}/img1.jpg` }] },
        { fileId: 'f2', width: 1080, height: 1440, infoList: [{ imageScene: 'WB_DFT', url: `${base}/img2.png` }] },
      ],
    };
    pageResponse = (url) => ({ finalUrl: url, html: makeStateHtml(defaultNote) });

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (/^https?:\/\/(www\.)?(xiaohongshu\.com|xhslink\.com)/i.test(url)) {
        const r = pageResponse(url);
        const res = new Response(r.html, {
          status: r.status ?? 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
        Object.defineProperty(res, 'url', { value: r.finalUrl || url });
        return res;
      }
      // 本地测试服务器仅监听 http，跳过 https 优先候选以验证回退机制
      if (url.startsWith(`https://127.0.0.1:${server.port}`)) {
        throw new Error('mock https unavailable on local test server');
      }
      return realFetch(input, init);
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    if (origLocal === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = origLocal;
    if (origAuth === undefined) delete process.env.VDL_AUTH_DIR; else process.env.VDL_AUTH_DIR = origAuth;
    if (origStore === undefined) delete process.env.VDL_STORE; else process.env.VDL_STORE = origStore;
    if (origArchive === undefined) delete process.env.VDL_ARCHIVE; else process.env.VDL_ARCHIVE = origArchive;
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  });

  test('分享短链逐跳按域、路径和有效期选择主站凭据', async () => {
    const auth = process.env.VDL_AUTH_DIR!;
    mkdirSync(auth, { recursive: true });
    const cookies = [
      { name: 'site', domain: '.xiaohongshu.com', path: '/' },
      { name: 'host', domain: 'www.xiaohongshu.com', path: '/explore' },
      { name: 'path', domain: '.xiaohongshu.com', path: '/discovery' },
      { name: 'expired', domain: '.xiaohongshu.com', path: '/', expires: 1 },
    ].map(c => ({ value: 'fixture', ...c }));
    writeFileSync(join(auth, 'xiaohongshu.json'), JSON.stringify({ cookies }));
    const seen: Array<[string, string | null]> = [];
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      seen.push([url, new Headers(init?.headers).get('cookie')]);
      expect(init?.redirect).toBe('manual');
      if (seen.length === 1) return Response.redirect('https://xiaohongshu.com/explore/start', 302);
      if (seen.length === 2) return Response.redirect('https://www.xiaohongshu.com/explore/' + NOTE_ID, 302);
      return new Response(pageResponse(url).html);
    }) as typeof fetch;
    await probeXiaohongshu('http://xhslink.com/a/note');
    expect(seen).toEqual([
      ['https://xhslink.com/a/note', null],
      ['https://xiaohongshu.com/explore/start', 'site=fixture'],
      ['https://www.xiaohongshu.com/explore/' + NOTE_ID, 'host=fixture; site=fixture'],
    ]);
  });

  test('图文笔记：全量下载图片+正文+元数据，支持 read 读取与二次零请求复用', async () => {
    mediaHandler = (p) => new Response(p === '/img2.png' ? PNG : JPG);
    const noteUrl = `https://www.xiaohongshu.com/explore/${NOTE_ID}?xsec_token=tok1`;
    const probe = await probeXiaohongshu(noteUrl);
    expect(probe.ok).toBe(true);
    expect(probe.platform).toBe('xiaohongshu');
    expect(probe.formats.map((f) => f.id)).toEqual(['images', 'note']);
    const summary = summarizeProbe(probe);
    expect(summary.imageCount).toBe(2);
    expect(summary.desc).toContain('路线从西湖出发');

    const outDir = join(root, 'out');
    const first = await getXiaohongshu(noteUrl, null, outDir) as any;
    expect(first.skipped).toBe(false);
    expect(first.imageFiles).toHaveLength(2);
    expect(existsSync(first.noteFile)).toBe(true);
    expect(existsSync(first.metadataFile)).toBe(true);
    expect(readFileSync(first.noteFile, 'utf8')).toContain('杭州秋日扫街攻略');
    expect(JSON.parse(readFileSync(first.metadataFile, 'utf8'))).toMatchObject({
      platform: 'xiaohongshu', sourceId: NOTE_ID, author: '旅拍小王', imageCount: 2,
    });
    expect(hits).toEqual(['/img1.jpg', '/img2.png']);

    const artifacts = buildArtifacts(first, null, {});
    expect(artifacts.map((a) => `${a.kind}:${a.status}`)).toEqual([
      'image:saved', 'image:saved', 'note:saved', 'metadata:saved',
    ]);
    expect(recordArtifacts(artifacts, outDir)).toBe(2); // note + metadata 记入持久档案

    const noteArtifact = selectReadableArtifact(artifacts, { kind: 'note' });
    const noteRead = readRegisteredTextArtifact(noteArtifact, outDir);
    expect(noteRead.mode).toBe('lines');
    expect(noteRead.text).toContain('路线从西湖出发');

    const metaArtifact = selectReadableArtifact(artifacts, { kind: 'metadata' });
    const metaRead = readRegisteredTextArtifact(metaArtifact, outDir);
    expect(metaRead.text).toContain('"杭州拍照"');

    const second = await getXiaohongshu(noteUrl, 'images', outDir) as any;
    expect(second.skipped).toBe(true);
    expect(hits).toEqual(['/img1.jpg', '/img2.png']);
  });

  test('图文笔记：formatId=note 零图片流量只下正文与元数据；单张失败可经 retryPicture 补图', async () => {
    const outDir = join(root, 'out');
    const noteUrl = `https://www.xiaohongshu.com/explore/${NOTE_ID}?xsec_token=tok1`;
    const onlyNote = await getXiaohongshu(noteUrl, 'note', outDir) as any;
    expect(hits).toEqual([]);
    expect(onlyNote.noteFile).toMatch(/\.note\.txt$/);
    expect(onlyNote.metadataFile).toMatch(/\.metadata\.json$/);
    recordArtifacts(buildArtifacts(onlyNote, 'note', {}), outDir);
    const reusedNote = await getXiaohongshu(noteUrl, 'note', outDir) as any;
    expect(reusedNote.skipped).toBe(true);

    let failImg2 = true;
    mediaHandler = (p) => {
      if (p === '/img2.png' && failImg2) return new Response('fail', { status: 503 });
      return new Response(p === '/img2.png' ? PNG : JPG);
    };
    let caught: GalleryImageError | null = null;
    try {
      await getXiaohongshu(noteUrl, 'images', outDir);
    } catch (err) {
      caught = err as GalleryImageError;
    }
    expect(caught).toBeInstanceOf(GalleryImageError);
    const partial = buildArtifacts(caught!.result, 'images', {});
    expect(partial.find((a) => a.kind === 'note')?.status).toBe('saved');
    const retryReq = retryPicture({
      id: 'j1', url: noteUrl, formatId: 'images', status: 'failed', percent: 50,
      bytes: JPG.length, total: 0, createdAt: Date.now(), artifacts: partial,
    }, 'image', 2);
    expect(retryReq.formatId).toBe('images');
    expect(retryReq.imageIndices).toEqual([2]);

    failImg2 = false;
    const fixed = await getXiaohongshu(retryReq.url, retryReq.formatId, outDir, {
      imageIndices: retryReq.imageIndices, imageKeys: retryReq.imageKeys,
    }) as any;
    expect(fixed.imageFiles).toHaveLength(1);
    expect(fixed.imageFiles[0]).toMatch(/02\.png$/);
  });

  test('视频笔记：下载视频并同步落盘正文与元数据，xhslink 短链重定向生效', async () => {
    mediaHandler = (p) => new Response(p === '/v.mp4' ? MP4 : JPG);
    pageResponse = () => ({
      finalUrl: `https://www.xiaohongshu.com/discovery/item/${NOTE_ID}?xsec_token=short_tok`,
      html: makeStateHtml({
        noteId: NOTE_ID,
        type: 'video',
        title: '小狗秋日视频',
        desc: '记录一次秋游',
        user: { nickname: 'vicky' },
        tagList: [{ name: '宠物' }],
        imageList: [{ fileId: 'cover1', urlDefault: `${base}/cover.jpg` }],
        video: {
          capa: { duration: 15 },
          media: {
            stream: {
              h264: [{ width: 720, height: 1280, size: MP4.length, videoCodec: 'h264', audioCodec: 'aac', masterUrl: `${base}/v.mp4` }],
            },
          },
        },
      }),
    });

    const outDir = join(root, 'out');
    const res = await getXiaohongshu('https://xhslink.com/a/abc123', null, outDir) as any;
    expect(res.path).toMatch(/\.mp4$/);
    expect(res.bytes).toBe(MP4.length);
    expect(readFileSync(res.noteFile, 'utf8')).toContain('记录一次秋游');
    expect(existsSync(res.metadataFile)).toBe(true);
    expect(hits).toEqual(['/v.mp4']);
    const artifacts = buildArtifacts(res, null, {});
    expect(artifacts.map((a) => `${a.kind}:${a.status}`)).toEqual(['video:saved', 'note:saved', 'metadata:saved']);
  });

  test('缺 xsec_token 跳 404 报 need_token；验证码跳页报 blocked', async () => {
    pageResponse = () => ({
      finalUrl: 'https://www.xiaohongshu.com/404?source=/404/sec_abc',
      html: '<html><script>window.__INITIAL_STATE__={"note":{"noteDetailMap":{}}}</script></html>',
    });
    await expect(probeXiaohongshu(`https://www.xiaohongshu.com/explore/${NOTE_ID}`))
      .rejects.toMatchObject({ code: 'need_token' });

    pageResponse = () => ({
      finalUrl: 'https://www.xiaohongshu.com/website-login/captcha?verifyUuid=1',
      html: '<html></html>',
    });
    await expect(probeXiaohongshu(`https://www.xiaohongshu.com/explore/${NOTE_ID}?xsec_token=tok`))
      .rejects.toMatchObject({ code: 'blocked' });
  });

  test('实况图笔记：images 同落静态与实况、二次零请求复用、删实况只补实况、live 档零静态图流量', async () => {
    const liveNote = {
      noteId: NOTE_ID,
      type: 'normal',
      title: '实况图测试笔记',
      desc: '含 1 张实况与 1 张静态图',
      user: { nickname: '实况博主' },
      imageList: [
        {
          fileId: 'lp1', width: 1080, height: 1440, livePhoto: true,
          infoList: [{ imageScene: 'WB_DFT', url: `${base}/lp1.jpg` }],
          stream: { h264: [{ masterUrl: `${base}/lp1.mp4` }] },
        },
        {
          fileId: 'lp2', width: 1080, height: 1440, livePhoto: false,
          infoList: [{ imageScene: 'WB_DFT', url: `${base}/lp2.png` }],
        },
      ],
    };
    pageResponse = (url) => ({ finalUrl: url, html: makeStateHtml(liveNote) });
    mediaHandler = (p) => {
      if (p === '/lp1.mp4') return new Response(MP4);
      if (p === '/lp2.png') return new Response(PNG);
      return new Response(JPG);
    };

    const noteUrl = `https://www.xiaohongshu.com/explore/${NOTE_ID}?xsec_token=tok_live`;
    const probe = await probeXiaohongshu(noteUrl);
    expect(probe.formats.map((f) => f.id)).toEqual(['images', 'live', 'note']);
    expect(probe.media?.livePhotoIndices).toEqual([1]);
    expect(probe.warnings).toEqual([]);
    const summary = summarizeProbe(probe);
    expect(summary.livePhotoCount).toBe(1);
    expect(summary.livePhotoIndices).toEqual([1]);

    const outDir = join(root, 'out-live');
    const first = await getXiaohongshu(noteUrl, 'images', outDir) as any;
    expect(first.skipped).toBe(false);
    expect(first.imageFiles).toHaveLength(2);
    expect(first.livePhotoFiles).toHaveLength(1);
    expect(first.livePhotoFiles[0]).toMatch(/live[\\/]01\.mp4$/);
    expect(first.livePhotoBytes).toBe(MP4.length);
    expect(first.bytes).toBe(first.imageBytes + MP4.length);
    expect(JSON.parse(readFileSync(first.metadataFile, 'utf8'))).toMatchObject({
      livePhotoCount: 1, livePhotoIndices: [1],
    });
    expect(hits).toEqual(['/lp1.jpg', '/lp1.mp4', '/lp2.png']);

    const artifacts = buildArtifacts(first, 'images', {});
    expect(artifacts.map((a) => `${a.kind}:${a.status}`)).toEqual([
      'image:saved', 'live_photo:saved', 'image:saved', 'note:saved', 'metadata:saved',
    ]);
    // image / live_photo 由图集 sqlite 逐槽校验，ts-archive 只登记 note + metadata
    expect(recordArtifacts(artifacts, outDir)).toBe(2);

    const second = await getXiaohongshu(noteUrl, 'images', outDir) as any;
    expect(second.skipped).toBe(true);
    expect(hits).toEqual(['/lp1.jpg', '/lp1.mp4', '/lp2.png']);

    // 删除实况视频后重跑：静态图零请求复用，只重拉实况视频
    rmSync(first.livePhotoFiles[0]);
    const repaired = await getXiaohongshu(noteUrl, 'images', outDir) as any;
    expect(repaired.skipped).toBe(false);
    expect(hits).toEqual(['/lp1.jpg', '/lp1.mp4', '/lp2.png', '/lp1.mp4']);

    // live 档零静态图流量，且支持 imageIndices 选择实况序号
    hits.length = 0;
    const outLiveOnly = join(root, 'out-live-only');
    const onlyLive = await getXiaohongshu(noteUrl, 'live', outLiveOnly, { imageIndices: [1] }) as any;
    expect(hits).toEqual(['/lp1.mp4']);
    expect(onlyLive.imageFiles).toEqual([]);
    expect(onlyLive.livePhotoFiles).toHaveLength(1);
    expect(onlyLive.path).toMatch(/live$/);
    await expect(getXiaohongshu(noteUrl, 'live', outLiveOnly, { imageIndices: [2] }))
      .rejects.toMatchObject({ code: 'bad_input' });
  });

  test('实况图缺 liveUrls 不阻断静态图并标记 missing；下载失败或伪造 HTML 可经 retryPicture 补齐', async () => {
    const missingUrlNote = {
      noteId: NOTE_ID,
      type: 'normal',
      title: '缺流实况图',
      desc: '无 stream',
      user: { nickname: '作者' },
      imageList: [{
        fileId: 'nostream1', width: 1080, height: 1440, livePhoto: true,
        infoList: [{ imageScene: 'WB_DFT', url: `${base}/ns1.jpg` }],
      }],
    };
    pageResponse = (url) => ({ finalUrl: url, html: makeStateHtml(missingUrlNote) });
    mediaHandler = () => new Response(JPG);

    const noteUrl = `https://www.xiaohongshu.com/explore/${NOTE_ID}?xsec_token=tok_ns`;
    const probe = await probeXiaohongshu(noteUrl);
    expect(probe.formats.find((f) => f.id === 'live')?.available).toBe(false);
    expect(probe.warnings[0]).toContain('未返回视频流地址');

    const outDir = join(root, 'out-ns');
    const res = await getXiaohongshu(noteUrl, 'images', outDir) as any;
    expect(res.imageFiles).toHaveLength(1);
    expect(res.warnings.some((w: string) => w.includes('缺少可用视频流地址'))).toBe(true);
    const arts = buildArtifacts(res, 'images', {});
    expect(arts.find((a) => a.kind === 'live_photo')).toMatchObject({ status: 'missing', code: 'no_stream' });

    // 模拟 200 HTML 假包与 503 失败后重试
    const failNote = {
      ...missingUrlNote,
      imageList: [{
        fileId: 'retry_lp1', width: 1080, height: 1440, livePhoto: true,
        infoList: [{ imageScene: 'WB_DFT', url: `${base}/r1.jpg` }],
        stream: { h264: [{ masterUrl: `${base}/r1.mp4` }] },
      }],
    };
    pageResponse = (url) => ({ finalUrl: url, html: makeStateHtml(failNote) });
    let mode: 'html' | '503' | 'ok' = 'html';
    mediaHandler = (p) => {
      if (p === '/r1.mp4') {
        if (mode === 'html') return new Response('<html>error</html>', { status: 200 });
        if (mode === '503') return new Response('err', { status: 503 });
        return new Response(MP4);
      }
      return new Response(JPG);
    };

    const outRetry = join(root, 'out-retry');
    let caught: GalleryImageError | null = null;
    try { await getXiaohongshu(noteUrl, 'images', outRetry); } catch (err) { caught = err as GalleryImageError; }
    expect(caught).toBeInstanceOf(GalleryImageError);
    expect(caught!.code).toBe('bad_payload');
    expect(caught!.result.imageFiles).toHaveLength(1);

    mode = '503';
    let caught503: GalleryImageError | null = null;
    try { await getXiaohongshu(noteUrl, 'images', outRetry); } catch (err) { caught503 = err as GalleryImageError; }
    expect(caught503).toBeInstanceOf(GalleryImageError);
    expect(caught503!.code).toBe('http_503');

    const partial = buildArtifacts(caught503!.result, 'images', {});
    const retryReq = retryPicture({
      id: 'j-live', url: noteUrl, formatId: 'images', status: 'failed', percent: 50,
      bytes: JPG.length, total: 0, createdAt: Date.now(), artifacts: partial,
    }, 'live_photo', 1);
    expect(retryReq.formatId).toBe('images');
    expect(retryReq.imageIndices).toEqual([1]);

    mode = 'ok';
    hits.length = 0;
    const fixed = await getXiaohongshu(retryReq.url, retryReq.formatId, outRetry, {
      imageIndices: retryReq.imageIndices, imageKeys: retryReq.imageKeys,
    }) as any;
    expect(fixed.livePhotoFiles).toHaveLength(1);
    expect(hits).toEqual(['/r1.mp4']); // 静态图已落盘并零请求复用
  });
});
