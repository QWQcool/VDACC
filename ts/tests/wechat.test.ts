import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { recordArtifacts } from '../src/core/archive';
import { buildArtifacts } from '../src/core/artifacts';
import { resolveBatchSource } from '../src/core/batch_plan';
import { GalleryImageError } from '../src/core/gallery';
import { searchLibrary } from '../src/core/library';
import { platformOf } from '../src/core/platform';
import { streamUrlAllowed } from '../src/core/security';
import { retryPicture } from '../src/core/shop_selection';
import { readRegisteredTextArtifact, selectReadableArtifact } from '../src/core/text_read';
import {
  getWechat, parseWechatArticleHtml, probeWechat,
} from '../src/engines/wechat';
import { summarizeProbe } from '../src/mcp';

const JPG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
  Buffer.from('JFIF\0'), Buffer.from([0xff, 0xda, 0x01, 0x02, 0x03, 0xff, 0xd9]),
]);
const MP3 = Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), Buffer.alloc(512, 0x22)]);
const MP4 = Buffer.concat([Buffer.from('\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2'), Buffer.alloc(1024, 0x33)]);

const WX_URL = 'https://mp.weixin.qq.com/s/nQE3F1Z0oAyhWJjoqOM5LA';

describe('微信公众号路由与 HTML 解析', () => {
  test('platformOf 将 mp.weixin.qq.com 判为 wechat 而非 qq', () => {
    expect(platformOf(WX_URL)).toBe('wechat');
    expect(platformOf('https://y.qq.com/n/ryqq/songDetail/001')).toBe('qq');
    expect(streamUrlAllowed('https://res.wx.qq.com/voice/getvoice?mediaid=123')).toBe(true);
    expect(streamUrlAllowed('https://mpvideo.qpic.cn/test.mp4')).toBe(true);
    expect(streamUrlAllowed('https://evil-wx.qq.com/a.mp4')).toBe(false);
  });

  test('parseWechatArticleHtml 解析元数据、嵌套 js_content、配图、音频与视频', () => {
    const html = `<!doctype html><html><head>
      <meta property="og:image" content="http://mmbiz.qpic.cn/cover.jpg"/>
    </head><body>
      <script>
        var msg_title = '二手烟，其实是一种霸凌'.html(false);
        var nickname = htmlDecode("丁香医生");
        var user_name = "wxid_4302923029011";
        var ct = "1748664028";
        var biz = "MjA1ODMxMDQwMQ==";
        var mid = "2657976429";
        var idx = "1";
        var msg_desc = htmlDecode("是时候对二手烟说不了。&amp;nbsp;健康第一");
        var msg_link = "${WX_URL}";
        window.__mpVideoTransInfo = [{ url: "http:\\/\\/mpvideo.qpic.cn\\/demo.mp4?a=1\\x26b=2" }];
      </script>
      <div class="rich_media_content" id="js_content" style="visibility: hidden;">
        <section><div><p>第一段正文内容。</p></div><p>第二段 <strong>加粗</strong>。</p></section>
        <img data-src="http://mmbiz.qpic.cn/mmbiz_jpg/abc123/640?wx_fmt=jpeg" />
        <img data-src="https://res.wx.qq.com/icon.png" />
        <mpvoice voice_encode_fileid="MzI2MTEx_voice1" name="语音摘要" play_length="45000"></mpvoice>
      </div>
      <span class="article-tag__item">#健康科普</span>
    </body></html>`;

    const info = parseWechatArticleHtml(html, WX_URL);
    expect(info.title).toBe('二手烟，其实是一种霸凌');
    expect(info.author).toBe('丁香医生');
    expect(info.accountId).toBe('wxid_4302923029011');
    expect(info.biz).toBe('MjA1ODMxMDQwMQ==');
    expect(info.mid).toBe('2657976429');
    expect(info.idx).toBe('1');
    expect(info.desc).toBe('是时候对二手烟说不了。 健康第一');
    expect(info.publishedAt).toBe(new Date(1748664028 * 1000).toISOString());
    expect(info.tags).toEqual(['健康科普']);
    expect(info.contentText).toContain('第一段正文内容。');
    expect(info.contentText).toContain('第二段 加粗。');
    expect(info.images).toHaveLength(1);
    expect(info.images[0].urls[0]).toBe('https://mmbiz.qpic.cn/mmbiz_jpg/abc123/640?wx_fmt=jpeg');
    expect(info.audios).toHaveLength(1);
    expect(info.audios[0].urls[0]).toContain('res.wx.qq.com/voice/getvoice?mediaid=MzI2MTEx_voice1');
    expect(info.videos).toHaveLength(1);
    expect(info.videos[0].urls[0]).toBe('https://mpvideo.qpic.cn/demo.mp4?a=1&b=2');
  });

  test('验证码页报 blocked；已迁移/删除页（HTTP 200 weui-msg__title）报 not_found', () => {
    expect(() => parseWechatArticleHtml('<html><title>验证</title><body>wappoc_appmsgcaptcha 环境异常</body></html>', WX_URL))
      .toThrow(/安全验证/);
    expect(() => parseWechatArticleHtml('<html><title>账号已迁移</title><h2 class="weui-msg__title">该公众号已迁移</h2></html>', WX_URL))
      .toThrow(/该公众号已迁移/);
  });
});

describe('微信公众号离线端到端归档与 FTS5 / read', () => {
  const realFetch = globalThis.fetch;
  const origLocal = process.env.LOCALAPPDATA;
  const origAuth = process.env.VDL_AUTH_DIR;
  const origStore = process.env.VDL_STORE;
  const origArchive = process.env.VDL_ARCHIVE;
  let root = '';
  let server: ReturnType<typeof Bun.serve>;
  let base = '';
  let hits: string[] = [];
  let failImg2 = false;
  let pageHtml = '';

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'vdacc-wechat-'));
    process.env.LOCALAPPDATA = join(root, 'local');
    process.env.VDL_AUTH_DIR = join(root, 'auth');
    process.env.VDL_STORE = join(root, 'jobs.json');
    process.env.VDL_ARCHIVE = join(root, 'archive.sqlite');
    hits = [];
    failImg2 = false;

    server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        hits.push(path);
        if (path === '/img2.jpg' && failImg2) return new Response('err', { status: 503 });
        if (path === '/img1.jpg' || path === '/img2.jpg') return new Response(JPG, { headers: { 'content-type': 'image/jpeg' } });
        if (path === '/voice.mp3') return new Response(MP3, { headers: { 'content-type': 'audio/mpeg' } });
        if (path === '/video.mp4') return new Response(MP4, { headers: { 'content-type': 'video/mp4' } });
        return new Response('missing', { status: 404 });
      },
    });
    base = `http://127.0.0.1:${server.port}`;

    pageHtml = `<!doctype html><html><body>
      <script>
        var msg_title = '深度长文归档测试'.html(false);
        var nickname = htmlDecode("技术周刊");
        var ct = "1748664028";
        var msg_desc = htmlDecode("摘要说明文字");
        var msg_link = "${WX_URL}";
        window.__mpVideoTransInfo = [{ url: "https://mpvideo.qpic.cn/demo_local.mp4" }];
      </script>
      <div id="js_content">
        <p>正文包含独特的关键词：微内核归档架构。</p>
        <img data-src="${base}/img1.jpg" />
        <img data-src="${base}/img2.jpg" />
        <mpvoice voice_encode_fileid="test_voice_1" name="附带音频" play_length="12000"></mpvoice>
      </div>
    </body></html>`;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (/^https?:\/\/mp\.weixin\.qq\.com\/s\//i.test(href)) {
        const res = new Response(pageHtml, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
        Object.defineProperty(res, 'url', { value: href });
        return res;
      }
      if (href.startsWith('https://res.wx.qq.com/voice/getvoice')) {
        return realFetch(`${base}/voice.mp3`);
      }
      if (href.startsWith('https://mpvideo.qpic.cn/')) {
        return realFetch(`${base}/video.mp4`);
      }
      if (href.startsWith(`https://127.0.0.1:${server.port}`)) {
        throw new Error('mock https unavailable');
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

  test('完整归档（正文 + 元数据 + 配图 + 内嵌音频/视频），接入 FTS5、read、retryPicture 与 onlyNew', async () => {
    const probe = await probeWechat(WX_URL);
    expect(probe.ok).toBe(true);
    expect(probe.platform).toBe('wechat');
    expect(probe.formats.map((f) => f.id)).toEqual(['article', 'note']);
    expect(summarizeProbe(probe).desc).toContain('摘要说明');

    // note 模式零媒体流量
    const outNote = join(root, 'out-note');
    const noteOnly = await getWechat(WX_URL, 'note', outNote) as any;
    expect(hits).toEqual([]);
    expect(readFileSync(noteOnly.noteFile, 'utf8')).toContain('微内核归档架构');

    const outDir = join(root, 'out');
    const res = await getWechat(WX_URL, 'article', outDir) as any;
    expect(res.skipped).toBe(false);
    expect(res.imageFiles).toHaveLength(2);
    expect(existsSync(res.noteFile)).toBe(true);
    expect(existsSync(res.metadataFile)).toBe(true);
    expect(res.extraMedia.map((m: any) => `${m.kind}:${!!m.path}`)).toEqual(['audio:true', 'video:true']);

    const artifacts = buildArtifacts(res, 'article', {});
    expect(artifacts.some((a) => a.kind === 'note' && a.status === 'saved')).toBe(true);
    expect(artifacts.some((a) => a.kind === 'metadata' && a.status === 'saved')).toBe(true);
    expect(artifacts.some((a) => a.kind === 'audio' && a.status === 'saved')).toBe(true);
    expect(artifacts.some((a) => a.kind === 'video' && a.status === 'saved')).toBe(true);
    recordArtifacts(artifacts, outDir, { item: res.itemMeta });

    // FTS5 检索与 read 分页读回
    const found = searchLibrary({ q: '微内核归档架构', platform: 'wechat', outDir });
    expect(found.total).toBe(1);
    const metaArt = selectReadableArtifact(artifacts, { kind: 'metadata' });
    const metaRead = readRegisteredTextArtifact(metaArt, outDir);
    expect((metaRead as any).data).toMatchObject({ platform: 'wechat', author: '技术周刊', imageCount: 2 });

    // 二次运行零请求复用
    hits.length = 0;
    const second = await getWechat(WX_URL, 'article', outDir) as any;
    expect(second.skipped).toBe(true);
    expect(hits).toEqual([]);

    // batch onlyNew 跳过已归档公众号文章
    const batchPrev = await resolveBatchSource({ urls: [WX_URL], onlyNew: true, outDir }, 'preview');
    expect(batchPrev.archivedSkipped).toBe(1);
    expect(batchPrev.items).toHaveLength(0);

    // 配图失败保留正文并可 retryPicture 补图；无直链视频标 missing
    pageHtml = `<!doctype html><html><body>
      <script>
        var msg_title = '仅占位视频文章'.html(false);
        var nickname = htmlDecode("周刊乙");
        var msg_link = "https://mp.weixin.qq.com/s/noDirectVideo123";
      </script>
      <div id="js_content">
        <p>无直链视频正文</p>
        <img data-src="${base}/img2.jpg" />
        <iframe data-mpvid="wxv_999" data-title="占位视频"></iframe>
      </div>
    </body></html>`;
    failImg2 = true;
    const outFail = join(root, 'out-fail');
    let caught: GalleryImageError | null = null;
    try {
      await getWechat('https://mp.weixin.qq.com/s/noDirectVideo123', 'article', outFail);
    } catch (err) {
      caught = err as GalleryImageError;
    }
    expect(caught).toBeInstanceOf(GalleryImageError);
    const partialArts = buildArtifacts(caught!.result, 'article', {});
    expect(partialArts.find((a) => a.kind === 'video')).toMatchObject({ status: 'missing', code: 'no_stream' });
    const retryReq = retryPicture({
      id: 'wx-j1', url: 'https://mp.weixin.qq.com/s/noDirectVideo123', formatId: 'article',
      status: 'failed', percent: 50, bytes: 0, total: 0, createdAt: Date.now(), artifacts: partialArts,
    }, 'image', 1);
    failImg2 = false;
    const fixed = await getWechat(retryReq.url, 'article', outFail, {
      imageIndices: retryReq.imageIndices, imageKeys: retryReq.imageKeys,
    }) as any;
    expect(fixed.imageFiles).toHaveLength(1);
  });
});
