import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { recordArtifacts } from '../src/core/archive';
import { buildArtifacts } from '../src/core/artifacts';
import { resolveBatchSource } from '../src/core/batch_plan';
import { searchLibrary } from '../src/core/library';
import { platformOf } from '../src/core/platform';
import { streamUrlAllowed } from '../src/core/security';
import { readRegisteredTextArtifact, selectReadableArtifact } from '../src/core/text_read';
import { applyTranscribeHook } from '../src/core/transcribe';
import { addWatchItem, inferWatchTarget, syncWatchlist } from '../src/core/watchlist';
import {
  getPodcast, isPodcastFeedUrl, parsePodcastInput, parseRssFeedXml,
  parseXiaoyuzhouEpisodeHtml, parseXiaoyuzhouPodcastHtml, previewPodcast, probePodcast,
} from '../src/engines/podcast';
import { summarizeProbe } from '../src/mcp';

const MP3 = Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), Buffer.alloc(1024, 0x11)]);
const JPG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
  Buffer.from('JFIF\0'), Buffer.from([0xff, 0xda, 0x01, 0x02, 0x03, 0xff, 0xd9]),
]);

const XYZ_EP_ID = '6808f0ff7a449ae858480ea0';
const XYZ_POD_ID = '66dfdc9dbfd7110df48f5b9a';

describe('播客路由与纯解析', () => {
  test('platformOf / isPodcastFeedUrl / parsePodcastInput 准确区分单集、订阅与直链', () => {
    expect(platformOf(`https://www.xiaoyuzhoufm.com/episode/${XYZ_EP_ID}`)).toBe('podcast');
    expect(platformOf(`https://www.xiaoyuzhoufm.com/podcast/${XYZ_POD_ID}`)).toBe('podcast');
    expect(platformOf('https://feeds.fireside.fm/stovol/rss')).toBe('podcast');
    expect(platformOf('https://justpodmedia.com/rss/left-right.xml')).toBe('podcast');
    expect(platformOf('https://feed.xyzfm.space/byhkljlbep9j')).toBe('podcast');
    expect(platformOf('https://example.com/custom/feed')).toBe('podcast');
    expect(platformOf('https://cdn.example.com/audio/ep1.mp3')).toBe('unsupported');
    expect(platformOf('https://cdn.example.com/live/master.m3u8')).toBe('unsupported');

    expect(isPodcastFeedUrl(`https://www.xiaoyuzhoufm.com/podcast/${XYZ_POD_ID}`)).toBe(true);
    expect(isPodcastFeedUrl(`https://www.xiaoyuzhoufm.com/episode/${XYZ_EP_ID}`)).toBe(false);
    expect(isPodcastFeedUrl('https://feeds.fireside.fm/stovol/rss')).toBe(true);
    expect(isPodcastFeedUrl('https://feeds.fireside.fm/stovol/rss#vdacc-ep=0123456789abcdef')).toBe(false);

    expect(parsePodcastInput('https://feeds.fireside.fm/stovol/rss#vdacc-ep=0123456789abcdef')).toEqual({
      kind: 'rss-episode',
      feedUrl: 'https://feeds.fireside.fm/stovol/rss',
      episodeKey: '0123456789abcdef',
      url: 'https://feeds.fireside.fm/stovol/rss#vdacc-ep=0123456789abcdef',
    });
    expect(streamUrlAllowed('https://media.xyzcdn.net/abc/ep.m4a')).toBe(true);
    expect(streamUrlAllowed('https://evil-xyzcdn.net/abc/ep.m4a')).toBe(false);
  });

  test('小宇宙单集 SSR 解析（__NEXT_DATA__、og:audio 回退、付费单集拦截）', () => {
    const html = `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
      props: {
        pageProps: {
          episode: {
            eid: XYZ_EP_ID, pid: XYZ_POD_ID, title: 'Vol.1 测试单集',
            duration: 125, pubDate: '2026-01-02T03:04:05.000Z',
            shownotes: '<p>第一段<strong>重点</strong></p><p>第二段内容</p>',
            payType: 'FREE', isPrivateMedia: false,
            media: { size: 4096, mimeType: 'audio/mp4', source: { url: 'https://media.xyzcdn.net/a/b.m4a' } },
            podcast: { pid: XYZ_POD_ID, title: '测试播客', author: '主播甲' },
          },
        },
      },
    })}</script></html>`;
    const ep = parseXiaoyuzhouEpisodeHtml(html, `https://www.xiaoyuzhoufm.com/episode/${XYZ_EP_ID}`);
    expect(ep.title).toBe('Vol.1 测试单集');
    expect(ep.showTitle).toBe('测试播客');
    expect(ep.durationMs).toBe(125_000);
    expect(ep.ext).toBe('m4a');
    expect(ep.shownotes).toBe('第一段重点\n\n第二段内容');

    const ogOnly = `<html><meta property="og:title" content="OG单集"><meta property="og:audio" content="https://media.xyzcdn.net/og.mp3"></html>`;
    const epOg = parseXiaoyuzhouEpisodeHtml(ogOnly, `https://www.xiaoyuzhoufm.com/episode/${XYZ_EP_ID}`);
    expect(epOg.title).toBe('OG单集');
    expect(epOg.audioUrl).toBe('https://media.xyzcdn.net/og.mp3');

    const paidHtml = `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
      props: {
        pageProps: {
          episode: {
            eid: XYZ_EP_ID, title: '付费单集', payType: 'PAY', isPrivateMedia: true,
            podcast: { pid: XYZ_POD_ID, title: '付费节目' },
          },
        },
      },
    })}</script></html>`;
    const epPaid = parseXiaoyuzhouEpisodeHtml(paidHtml, `https://www.xiaoyuzhoufm.com/episode/${XYZ_EP_ID}`);
    expect(epPaid.paid).toBe(true);
    expect(epPaid.state).toBe('private');
    expect(epPaid.unavailableReason).toContain('付费或私密');
  });

  test('小宇宙节目主页 SSR 仅列部分单集时如实警告', () => {
    const html = `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
      props: {
        pageProps: {
          podcast: {
            pid: XYZ_POD_ID, title: '深度对谈', author: '主持人',
            episodeCount: 40,
            episodes: [{ eid: XYZ_EP_ID, title: '最新一期', duration: 600, payType: 'FREE', enclosure: { url: 'https://media.xyzcdn.net/1.m4a' } }],
          },
        },
      },
    })}</script></html>`;
    const feed = parseXiaoyuzhouPodcastHtml(html, `https://www.xiaoyuzhoufm.com/podcast/${XYZ_POD_ID}`);
    expect(feed.declaredTotal).toBe(40);
    expect(feed.episodes).toHaveLength(1);
    expect(feed.warnings[0]).toContain('40 期');
    expect(feed.warnings[0]).toContain('1 期');
  });

  test('RSS 2.0 与 Atom 解析，拒绝 HTML 403 假包与空源', () => {
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
        <channel>
          <title>硬核技术电台</title>
          <itunes:author>主播乙</itunes:author>
          <itunes:image href="https://cdn.example.com/show.jpg"/>
          <item>
            <title>E1 本地媒体内核</title>
            <guid>ep-1</guid>
            <pubDate>Fri, 18 Dec 2026 12:00:00 +0800</pubDate>
            <enclosure url="http://cdn.example.com/e1.mp3" length="12345" type="audio/mpeg"/>
            <itunes:duration>1:02:03</itunes:duration>
            <description><![CDATA[<p>聊聊 <b>FTS5</b> 与本地归档。</p>]]></description>
          </item>
          <item>
            <title>E2 仅有文字</title>
            <guid>ep-2</guid>
            <itunes:duration>04:05</itunes:duration>
          </item>
        </channel>
      </rss>`;
    const parsed = parseRssFeedXml(rss, 'https://example.com/podcast.rss');
    expect(parsed.title).toBe('硬核技术电台');
    expect(parsed.episodes).toHaveLength(2);
    expect(parsed.episodes[0].durationMs).toBe(3_723_000);
    expect(parsed.episodes[0].audioUrl).toBe('https://cdn.example.com/e1.mp3');
    expect(parsed.episodes[0].shownotes).toBe('聊聊 FTS5 与本地归档。');
    expect(parsed.episodes[1].durationMs).toBe(245_000);
    expect(parsed.episodes[1].state).toBe('gone');

    const atom = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">
      <title>Atom 播客</title>
      <entry><id>a1</id><title>Atom 期</title><link rel="enclosure" href="https://cdn.example.com/a1.m4a" type="audio/mp4" length="99"/></entry>
    </feed>`;
    expect(parseRssFeedXml(atom, 'https://example.com/atom.xml').episodes[0].ext).toBe('m4a');

    expect(() => parseRssFeedXml('<!doctype html><html><head><title>403 · 无法访问</title></head><body>blocked</body></html>', 'https://feed.xyzfm.space/abc'))
      .toThrow(/403|拦截/);
    expect(() => parseRssFeedXml('<rss version="2.0"><channel><title>空</title></channel></rss>', 'https://example.com/empty.rss'))
      .toThrow(/没有单集/);
  });
});

describe('播客离线端到端：下载 / 复用 / 外置转写 / FTS5 / read / Watchlist', () => {
  const realFetch = globalThis.fetch;
  const origLocal = process.env.LOCALAPPDATA;
  const origAuth = process.env.VDL_AUTH_DIR;
  const origStore = process.env.VDL_STORE;
  const origArchive = process.env.VDL_ARCHIVE;
  const origWatch = process.env.VDL_WATCHLIST_FILE;
  let root = '';
  let server: ReturnType<typeof Bun.serve>;
  let base = '';
  let hits: string[] = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'vdacc-podcast-'));
    process.env.LOCALAPPDATA = join(root, 'local');
    process.env.VDL_AUTH_DIR = join(root, 'auth');
    process.env.VDL_STORE = join(root, 'jobs.json');
    process.env.VDL_ARCHIVE = join(root, 'archive.sqlite');
    process.env.VDL_WATCHLIST_FILE = join(root, 'watchlist.json');
    hits = [];
    server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        hits.push(path);
        if (path === '/ep1.mp3') {
          return new Response(MP3, { headers: { 'content-type': 'audio/mpeg', 'content-length': String(MP3.length) } });
        }
        if (path === '/cover.jpg') {
          return new Response(JPG, { headers: { 'content-type': 'image/jpeg' } });
        }
        return new Response('missing', { status: 404 });
      },
    });
    base = `http://127.0.0.1:${server.port}`;

    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
        <channel>
          <title>知识工坊</title>
          <itunes:author>老陈</itunes:author>
          <itunes:image href="${base}/cover.jpg"/>
          <item>
            <title>第 1 期 播客与知识库</title>
            <guid>ep-local-1</guid>
            <pubDate>Wed, 25 Dec 2026 08:00:00 +0800</pubDate>
            <enclosure url="${base}/ep1.mp3" length="${MP3.length}" type="audio/mpeg"/>
            <itunes:duration>02:30</itunes:duration>
            <description><![CDATA[<p>本期讨论播客 Shownotes 检索与长期归档。</p>]]></description>
          </item>
        </channel>
      </rss>`;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (href.startsWith('https://feeds.example.com/tech.rss')) {
        return new Response(rssXml, { status: 200, headers: { 'content-type': 'application/xml' } });
      }
      if (href.startsWith(`https://127.0.0.1:${server.port}/cover.jpg`)) {
        return realFetch(`${base}/cover.jpg`);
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
    if (origWatch === undefined) delete process.env.VDL_WATCHLIST_FILE; else process.env.VDL_WATCHLIST_FILE = origWatch;
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  });

  test('下载音频 + Shownotes + 封面 + 外置转写 → FTS5 + read + 零请求复用 + Watchlist upToDate', async () => {
    const feedUrl = 'https://feeds.example.com/tech.rss';
    const probe = await probePodcast(feedUrl);
    expect(probe.ok).toBe(true);
    expect(probe.platform).toBe('podcast');
    expect(probe.media?.parts).toHaveLength(1);
    const summary = summarizeProbe(probe);
    expect(summary.album).toBe('知识工坊');
    expect(summary.desc).toContain('Shownotes');

    // note 模式零音频流量
    const outNote = join(root, 'out-note');
    const noteOnly = await getPodcast(probe.media!.source_url, 'note', outNote) as any;
    expect(hits).toEqual([]);
    expect(noteOnly.noteFile).toMatch(/\.note\.txt$/);
    expect(existsSync(noteOnly.metadataFile)).toBe(true);

    // 准备 mock 外置转写脚本（直接写 SRT）
    const mockScript = join(root, 'mock_asr.js');
    writeFileSync(mockScript, `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      const outBase = args[args.indexOf('-of') + 1];
      fs.writeFileSync(outBase + '.srt', '1\\n00:00:00,000 --> 00:00:04,500\\n大家好欢迎收听播客逐字稿测试\\n');
    `);

    const outDir = join(root, 'out');
    const first = await getPodcast(probe.media!.source_url, 'audio', outDir, { cover: true }) as any;
    expect(first.skipped).toBe(false);
    expect(existsSync(first.path)).toBe(true);
    expect(existsSync(first.cover)).toBe(true);
    expect(readFileSync(first.noteFile, 'utf8')).toContain('Shownotes 检索');
    expect(hits).toEqual(['/ep1.mp3', '/cover.jpg']);

    const transcribed = await applyTranscribeHook(
      first,
      outDir,
      { transcribe: true, transcribeLang: 'zh', subFormats: ['srt', 'txt', 'json'], cover: true },
      { transcribe: { enabled: true, command: process.execPath, args: [mockScript, '-f', '{audio}', '-of', '{out_base}'], extractAudio: false } },
    );
    const artifacts = buildArtifacts(transcribed, 'audio', { cover: true, transcribe: true, subFormats: ['srt', 'txt', 'json'] });
    expect(artifacts.some((a) => a.kind === 'audio' && a.status === 'saved')).toBe(true);
    expect(artifacts.some((a) => a.kind === 'subtitle' && a.subtitleFormat === 'srt' && a.status === 'saved')).toBe(true);
    expect(recordArtifacts(artifacts, outDir, { subtitles: (transcribed as any).subtitles, item: first.itemMeta })).toBeGreaterThanOrEqual(4);

    // 二次运行零网络音频请求复用
    hits.length = 0;
    const second = await getPodcast(probe.media!.source_url, 'audio', outDir, { cover: true }) as any;
    expect(second.skipped).toBe(true);
    expect(hits).toEqual([]);

    // FTS5 检索同时命中 Shownotes 与转写文本，并可用 read 分页读取
    const hitShownotes = searchLibrary({ q: 'Shownotes', outDir });
    expect(hitShownotes.total).toBe(1);
    const hitTranscript = searchLibrary({ q: '逐字稿测试', platform: 'podcast', outDir });
    expect(hitTranscript.total).toBe(1);
    const subArt = selectReadableArtifact(artifacts, { kind: 'subtitle', subtitleFormat: 'json' });
    const subRead = readRegisteredTextArtifact(subArt, outDir);
    expect(subRead.mode).toBe('cues');
    expect((subRead as any).cues[0].content).toContain('逐字稿测试');

    // Batch onlyNew 与 Watchlist 增量同步：已归档后 upToDate: true
    expect(inferWatchTarget(feedUrl).kind).toBe('podcast');
    const preview = await resolveBatchSource({ url: feedUrl, onlyNew: true, outDir }, 'preview');
    expect(preview.kind).toBe('podcast');
    expect(preview.archivedSkipped).toBe(1);
    expect(preview.items).toHaveLength(0);

    addWatchItem({ url: feedUrl, name: '知识工坊' });
    const syncRes = await syncWatchlist({ outDir, preview: true });
    expect(syncRes.ok).toBe(true);
    expect(syncRes.upToDate).toBe(true);
  });
});
