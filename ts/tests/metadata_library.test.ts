/**
 * 4.4.1 统一结构化元数据（`metadata.json`）与 4.4.2 本地素材库检索（SQLite FTS5 + `library`）测试。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { listArchivedArtifacts, recordArtifacts } from '../src/core/archive';
import { buildArtifacts } from '../src/core/artifacts';
import { reindexLibrary, searchLibrary } from '../src/core/library';
import { buildFtsQuery, buildSnippet, extractArtifactIndexText, tokenizeForFts } from '../src/core/library_text';
import { buildMediaMetadata, saveMetadataArtifact } from '../src/core/metadata';
import { readRegisteredTextArtifact, selectReadableArtifact } from '../src/core/text_read';
import { getBilibiliApi } from '../src/engines/bilibili_api';
import { getDouyin } from '../src/engines/douyin';
import { saveShopMedia } from '../src/engines/douyin_shop';
import { handleRpc } from '../src/mcp';

const BV = 'BV1441441441';
const DY_ID = '7399999999999999999';

describe('4.4.1 统一 metadata.json 标准产物与模板归档兼容', () => {
  let root = '';
  let outDir = '';
  const origArchive = process.env.VDL_ARCHIVE;
  const origLocal = process.env.LOCALAPPDATA;
  const origAuth = process.env.VDL_AUTH_DIR;
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'vdl-meta-441-'));
    outDir = join(root, 'downloads');
    mkdirSync(outDir, { recursive: true });
    process.env.VDL_ARCHIVE = join(root, 'ts-archive.sqlite');
    process.env.LOCALAPPDATA = join(root, 'local');
    process.env.VDL_AUTH_DIR = join(root, 'auth');
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    if (origArchive === undefined) delete process.env.VDL_ARCHIVE; else process.env.VDL_ARCHIVE = origArchive;
    if (origLocal === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = origLocal;
    if (origAuth === undefined) delete process.env.VDL_AUTH_DIR; else process.env.VDL_AUTH_DIR = origAuth;
    rmSync(root, { recursive: true, force: true });
  });

  test('B 站开启 metadata 时生成标准 metadata.json，支持模板切换复用与 read 结构化返回，默认不生成', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/x/web-interface/view')) {
        return Response.json({
          code: 0,
          data: {
            bvid: BV, aid: 12345, title: '量子力学入门', desc: '从波函数到薛定谔方程的直观推导',
            pubdate: 1733443200, pic: 'https://i0.hdslb.com/bfs/archive/cover.jpg',
            owner: { name: '科普UP' },
            pages: [{ page: 1, cid: 9988, part: '第一讲', duration: 60 }],
          },
        });
      }
      if (url.includes('/x/web-interface/nav')) {
        return Response.json({
          code: 0,
          data: { wbi_img: { img_url: 'https://i0.hdslb.com/a/7cd084941338484aae1ad9425b84077c.png', sub_url: 'https://i0.hdslb.com/b/4932caff0ff746eab6f01bf08b70ac45.png' } },
        });
      }
      if (url.includes('/x/player/wbi/v2')) {
        return Response.json({
          code: 0,
          data: {
            bvid: BV,
            cid: 9988,
            subtitle: {
              subtitles: [{ lan: 'zh-CN', lan_doc: '中文', subtitle_url: '//aisub.test/zh.json' }],
            },
          },
        });
      }
      if (url.includes('aisub.test/zh.json')) {
        return Response.json({
          body: [
            { from: 0, to: 25, content: '欢迎来到量子力学与薛定谔方程课程' },
            { from: 26, to: 55, content: '波函数坍缩与概率解释简介' },
          ],
        });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    // 1. 默认不传 metadata：不产出 metadata.json，保持向后兼容
    const plain = await getBilibiliApi(BV, 'subtitle', outDir, { subs: true });
    expect((plain as any).metadataFile).toBeUndefined();
    expect(buildArtifacts(plain, 'subtitle', { subs: true }).some((a) => a.kind === 'metadata')).toBe(false);

    // 2. 开启 metadata=true + 子目录模板：落盘标准 metadata.json 并记入档案
    const withMeta = await getBilibiliApi(BV, 'subtitle', outDir, {
      subs: true,
      metadata: true,
      dirTemplate: '{platform}/{author}',
    }) as any;
    expect(withMeta.metadataFile).toBeTruthy();
    expect(existsSync(withMeta.metadataFile)).toBe(true);
    expect(withMeta.metadataFile).toContain(join('bilibili', '科普UP'));

    const parsed = JSON.parse(readFileSync(withMeta.metadataFile, 'utf8'));
    expect(parsed).toMatchObject({
      schema: 1,
      platform: 'bilibili',
      sourceId: BV,
      title: '量子力学入门',
      author: '科普UP',
      desc: '从波函数到薛定谔方程的直观推导',
      cid: 9988,
      publishedAt: 1733443200 * 1000,
    });
    expect(parsed.parts).toHaveLength(1);
    expect(typeof parsed.collectedAt).toBe('string');

    // 3. read 工具读取 metadata.json 同时提供 text 与结构化 data 字段
    const artifacts = buildArtifacts(withMeta, 'subtitle', { subs: true, metadata: true });
    const metaArt = selectReadableArtifact(artifacts, { kind: 'metadata' });
    const readOut = readRegisteredTextArtifact(metaArt, outDir) as any;
    expect(readOut.ok).toBe(true);
    expect(readOut.text).toContain('薛定谔方程');
    expect(readOut.data).toMatchObject({ sourceId: BV, author: '科普UP' });

    // 4. 切换子目录模板后再次调用：沿用归档中的 metadata.json，不重写
    const mtime1 = statSync(withMeta.metadataFile).mtimeMs;
    const reused = await getBilibiliApi(BV, 'subtitle', outDir, {
      subs: true,
      metadata: true,
      dirTemplate: '{year}/{platform}',
    }) as any;
    expect(reused.metadataFile).toBe(withMeta.metadataFile);
    expect(statSync(reused.metadataFile).mtimeMs).toBe(mtime1);
  });

  test('抖音与抖音商城开启 metadata 时输出官方标签、发布时间与商品概览', async () => {
    const fakeMp4 = Buffer.concat([Buffer.from('\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2'), Buffer.alloc(12000, 1)]);
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/ttwid/register')) {
        return new Response('{"status_code":0}', {
          status: 200,
          headers: { 'set-cookie': 'ttwid=mock_ttwid; Path=/', 'x-tt-trace-host': 'mock-uifid' },
        });
      }
      if (url.includes('/aweme/detail')) {
        return Response.json({
          aweme_detail: {
            aweme_id: DY_ID,
            desc: '冬日咖啡馆探店实录 #上海探店',
            create_time: 1733500000,
            author: { nickname: '咖啡笔记' },
            text_extra: [{ hashtag_name: '上海探店' }, { hashtag_name: '咖啡馆' }],
            video: {
              duration: 15000,
              cover: { url_list: ['https://p3.douyinpic.com/cover.jpg'] },
              play_addr: { url_list: ['https://v3.douyinvod.com/video.mp4'], width: 1080, height: 1920 },
            },
          },
        });
      }
      if (url.includes('v3.douyinvod.com/video.mp4')) {
        return new Response(fakeMp4, { status: 200, headers: { 'content-length': String(fakeMp4.length) } });
      }
      return new Response('', { status: 200, headers: { 'x-tt-trace-host': 'mock-uifid' } });
    }) as typeof fetch;

    const dy = await getDouyin(`https://www.douyin.com/video/${DY_ID}`, null, outDir, { metadata: true }) as any;
    expect(dy.metadataFile).toBeTruthy();
    const dyMeta = JSON.parse(readFileSync(dy.metadataFile, 'utf8'));
    expect(dyMeta).toMatchObject({
      schema: 1,
      platform: 'douyin',
      sourceId: DY_ID,
      author: '咖啡笔记',
      tags: ['上海探店', '咖啡馆'],
      publishedAt: 1733500000 * 1000,
    });

    // 抖音商城目录落盘 metadata.json 且被 recordArtifacts 索引（同时不录入商品图片）
    const png = Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      Buffer.from('0000000d', 'hex'), Buffer.from('IHDR'), Buffer.alloc(17),
      Buffer.from('IDAT'), Buffer.alloc(16, 1),
      Buffer.from('0000000049454e44ae426082', 'hex'),
    ]);
    globalThis.fetch = (async () => new Response(png, { status: 200 })) as typeof fetch;
    const shopRes = await saveShopMedia({
      productId: '371234567890',
      title: '极简陶瓷咖啡杯',
      shopName: '器物严选店',
      video: null,
      images: ['https://p3-aio.ecombdimg.com/obj/img_m_abcdef01'],
      detailImages: [],
      sourceUrl: 'https://haohuo.jinritemai.com/ecommerce/trade/detail/index.html?id=371234567890',
    }, 'shop-images', outDir, { metadata: true });
    expect(shopRes.metadataFile).toBeTruthy();
    const shopMeta = JSON.parse(readFileSync(shopRes.metadataFile!, 'utf8'));
    expect(shopMeta).toMatchObject({
      schema: 1,
      platform: 'douyin-shop',
      sourceId: '371234567890',
      author: '器物严选店',
      extra: { productId: '371234567890', imageCount: 1, detailImageCount: 0, hasVideo: false },
    });
    const shopArts = buildArtifacts(shopRes, 'shop-images', { metadata: true });
    expect(recordArtifacts(shopArts, outDir, { item: shopRes.itemMeta })).toBe(1); // 仅登记 metadata，不登记商品图
  });
});

describe('4.4.2 SQLite FTS5 本地素材库检索（CJK 分词、过滤、重建与跨入口联调）', () => {
  let root = '';
  let outDir = '';
  const origArchive = process.env.VDL_ARCHIVE;
  const origLocal = process.env.LOCALAPPDATA;
  const origAuth = process.env.VDL_AUTH_DIR;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'vdl-lib-442-'));
    outDir = join(root, 'downloads');
    mkdirSync(outDir, { recursive: true });
    process.env.VDL_ARCHIVE = join(root, 'ts-archive.sqlite');
    process.env.LOCALAPPDATA = join(root, 'local');
    process.env.VDL_AUTH_DIR = join(root, 'auth');
  });

  afterEach(() => {
    if (origArchive === undefined) delete process.env.VDL_ARCHIVE; else process.env.VDL_ARCHIVE = origArchive;
    if (origLocal === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = origLocal;
    if (origAuth === undefined) delete process.env.VDL_AUTH_DIR; else process.env.VDL_AUTH_DIR = origAuth;
    rmSync(root, { recursive: true, force: true });
  });

  test('CJK 分词、危险 FTS 语法防注入与多格式文本抽取', () => {
    expect(tokenizeForFts('小红书React19穿搭')).toBe('小 红 书 React19 穿 搭');
    expect(buildFtsQuery('穿搭 指南').match).toBe('"穿 搭" "指 南"');
    expect(buildFtsQuery('NOT (a:b) "foo*bar"').match).toBe('"NOT" "a b" "foo bar"');
    expect(buildFtsQuery('   !!!   ').match).toBe('');
    expect(buildSnippet('前面是一段铺垫内容，核心是极简风穿搭指南分享给大家参考', ['穿搭'])).toContain('极简风穿搭指南');

    const srtFile = join(outDir, 'sample.srt');
    writeFileSync(srtFile, '1\n00:00:01,000 --> 00:00:03,000\n第一句台词\n\n2\n00:00:04,000 --> 00:00:06,000\n第二句台词\n');
    expect(extractArtifactIndexText('subtitle', 'srt', srtFile)?.body).toBe('第一句台词\n第二句台词');

    const lrcFile = join(outDir, 'sample.lrc');
    writeFileSync(lrcFile, '[ti:晴天]\n[00:12.34]故事的小黄花\n[00:18.00]从出生那年就飘着\n');
    expect(extractArtifactIndexText('lyrics', 'lrc', lrcFile)?.body).toBe('故事的小黄花\n从出生那年就飘着');

    const dmFile = join(outDir, 'sample.danmaku.xml');
    writeFileSync(dmFile, '<i><d p="1,1,25,16777215,0,0,0,0">前方高能 &amp; 核能</d></i>');
    expect(extractArtifactIndexText('danmaku_xml', 'xml', dmFile)?.body).toBe('前方高能 & 核能');
  });

  test('跨过 500 条仍能按作者检索、连续翻页，并按素材合并全文命中', () => {
    const note = (i: number) => {
      const sourceId = 'note-' + String(i).padStart(3, '0');
      const path = join(outDir, sourceId + '.txt');
      writeFileSync(path, 'common');
      return {
        sourceId, platform: 'xiaohongshu', kind: 'note' as const, status: 'saved' as const,
        requestedFormat: 'note', actualFormat: 'note', ext: 'txt', path, bytes: 6, reason: null,
      };
    };
    recordArtifacts([note(0)], outDir, { item: { title: 'common', author: 'only-first' } });
    recordArtifacts(Array.from({ length: 500 }, (_, i) => note(i + 1)), outDir, { item: { title: 'common' } });
    const last = searchLibrary({ offset: 500, limit: 1, outDir });
    expect(last.total).toBe(501);
    expect(last.items).toHaveLength(1);
    expect(last.hasMore).toBe(false);
    expect(searchLibrary({ author: 'only-first', outDir }).items.map(i => i.sourceId)).toEqual(['note-000']);
    const fullText = searchLibrary({ q: 'common', offset: 499, limit: 1, outDir });
    expect(fullText.total).toBe(501);
    expect(fullText.nextOffset).toBe(500);
    expect(fullText.items[0].matchedKind).toBe('note');
    expect(fullText.items[0].snippet).toBe('common');
  }, 30_000);

  test('增量建索引、多维筛选、readRef 直连 read、删文件过滤与旧库自动回填', () => {
    // 1. 准备三份跨平台产物（小红书笔记、B 站字幕、网易云歌词）
    const xhsDir = join(outDir, 'xiaohongshu', '旅拍小王');
    mkdirSync(xhsDir, { recursive: true });
    const notePath = join(xhsDir, 'autumn.note.txt');
    const xhsMetaPath = join(xhsDir, 'autumn.metadata.json');
    writeFileSync(notePath, '标题：杭州秋日扫街攻略\n作者：旅拍小王\n\n路线从西湖出发，推荐极简风穿搭与胶片滤镜。\n');
    writeFileSync(xhsMetaPath, JSON.stringify({
      schema: 1, platform: 'xiaohongshu', sourceId: 'xhs001', title: '杭州秋日扫街攻略',
      author: '旅拍小王', desc: '路线从西湖出发，推荐极简风穿搭', tags: ['秋日漫游', '杭州拍照'],
    }));
    recordArtifacts([
      { kind: 'note', platform: 'xiaohongshu', sourceId: 'xhs001', requestedFormat: 'note', actualFormat: 'note', status: 'saved', path: notePath, bytes: statSync(notePath).size, ext: 'txt', reason: null },
      { kind: 'metadata', platform: 'xiaohongshu', sourceId: 'xhs001', requestedFormat: 'note', actualFormat: 'metadata', status: 'saved', path: xhsMetaPath, bytes: statSync(xhsMetaPath).size, ext: 'json', reason: null },
    ], outDir);

    const biliDir = join(outDir, 'bilibili', '科普UP');
    mkdirSync(biliDir, { recursive: true });
    const srtPath = join(biliDir, `${BV}.zh-CN.srt`);
    writeFileSync(srtPath, '1\n00:00:00,000 --> 00:00:05,000\n今天讲 SQLite FTS5 与全文检索实战\n');
    recordArtifacts([
      { kind: 'subtitle', platform: 'bilibili', sourceId: BV, cid: 7788, language: 'zh-CN', subtitleFormat: 'srt', requestedFormat: 'subtitle', actualFormat: 'subtitle', status: 'saved', path: srtPath, bytes: statSync(srtPath).size, ext: 'srt', reason: null },
    ], outDir, {
      item: { title: 'SQLite 实战课', author: '科普UP', sourceUrl: `https://www.bilibili.com/video/${BV}` },
    });

    const lrcPath = join(outDir, 'qingtian.lrc');
    writeFileSync(lrcPath, '[00:01.00]刮风这天我试过握着你手\n');
    recordArtifacts([
      { kind: 'lyrics', platform: 'netease', sourceId: '186016', requestedFormat: null, actualFormat: null, status: 'saved', path: lrcPath, bytes: statSync(lrcPath).size, ext: 'lrc', reason: null },
    ], outDir, { item: { title: '晴天', author: '周杰伦' } });

    // 2. 两字中文命中（验证非 trigram 缺陷）+ snippet 自然无空格 + readRef 可直接喂给 read
    const xhsHit = searchLibrary({ q: '穿搭', outDir });
    expect(xhsHit.total).toBe(1);
    expect(xhsHit.items[0].platform).toBe('xiaohongshu');
    expect(xhsHit.items[0].author).toBe('旅拍小王');
    expect(xhsHit.items[0].snippet).toContain('极简风穿搭');
    expect(xhsHit.items[0].readRef).toEqual({
      platform: 'xiaohongshu', source_id: 'xhs001', kind: 'note',
    });

    // 拿 readRef 直接走 read 链路
    const ref = xhsHit.items[0].readRef!;
    const archivedRows = listArchivedArtifacts({ platform: ref.platform, sourceId: ref.source_id, outDir });
    const chosen = selectReadableArtifact(archivedRows.map((rec) => ({
      kind: rec.kind as any, platform: rec.platform, sourceId: rec.sourceId,
      actualFormat: rec.actualFormat || null, requestedFormat: null, status: 'saved',
      path: rec.path, bytes: rec.bytes, ext: rec.ext || null, reason: null,
    })), { kind: ref.kind });
    expect(readRegisteredTextArtifact(chosen, outDir).text).toContain('极简风穿搭');

    // 3. 中英文混合检索命中 B 站字幕并带出 cid / language / subtitle_format
    const biliHit = searchLibrary({ q: 'FTS5 检索', platform: 'bilibili', outDir });
    expect(biliHit.total).toBe(1);
    expect(biliHit.items[0].readRef).toEqual({
      platform: 'bilibili', source_id: BV, cid: 7788, kind: 'subtitle', language: 'zh-CN', subtitle_format: 'srt',
    });

    // 4. 按作者与产物类型筛选 + 无关键词列表分页
    expect(searchLibrary({ author: '周杰伦', kind: 'lyrics', outDir }).total).toBe(1);
    const page1 = searchLibrary({ outDir, limit: 2, offset: 0 });
    expect(page1.total).toBe(3);
    expect(page1.items).toHaveLength(2);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextOffset).toBe(2);

    // 5. 模拟旧版 ts-archive.sqlite（清空 text_docs 与 library_fts）→ 首次检索自动回填命中
    const db = new Database(process.env.VDL_ARCHIVE!);
    db.exec('DELETE FROM text_docs; DELETE FROM library_fts;');
    db.close();
    const afterBackfill = searchLibrary({ q: '胶片滤镜', outDir });
    expect(afterBackfill.total).toBe(1);
    expect(afterBackfill.reindexed?.indexedAssets).toBe(3);

    // 6. 磁盘文件删除后不返回失效路径，且不同 outDir 严格隔离
    unlinkSync(lrcPath);
    expect(searchLibrary({ q: '刮风', outDir }).total).toBe(0);
    const otherDir = join(root, 'other-dir');
    mkdirSync(otherDir, { recursive: true });
    expect(searchLibrary({ q: '穿搭', outDir: otherDir }).total).toBe(0);

    // 手动 reindex 返回准确统计
    expect(reindexLibrary(outDir).indexedAssets).toBe(2);
  });

  test('跨入口联调：CLI library、HTTP /api/library → /api/artifacts/read 与 MCP library/metadata', async () => {
    const notePath = join(outDir, 'demo.note.txt');
    const metaPath = join(outDir, 'demo.metadata.json');
    writeFileSync(notePath, '这是一篇关于手冲咖啡萃取温度的实测笔记\n');
    writeFileSync(metaPath, JSON.stringify(buildMediaMetadata({
      platform: 'xiaohongshu', sourceId: 'xhs999', url: 'https://www.xiaohongshu.com/explore/xhs999',
      title: '手冲咖啡实测', author: '手冲研习社', tags: ['咖啡', '手冲'],
    })));
    saveMetadataArtifact(join(outDir, 'extra'), buildMediaMetadata({
      platform: 'douyin', sourceId: 'dy888', url: 'https://www.douyin.com/video/dy888',
      title: '测试条目', author: '作者',
    }) as unknown as Record<string, unknown>);
    recordArtifacts([
      { kind: 'note', platform: 'xiaohongshu', sourceId: 'xhs999', requestedFormat: 'note', actualFormat: 'note', status: 'saved', path: notePath, bytes: statSync(notePath).size, ext: 'txt', reason: null },
      { kind: 'metadata', platform: 'xiaohongshu', sourceId: 'xhs999', requestedFormat: 'note', actualFormat: 'metadata', status: 'saved', path: metaPath, bytes: statSync(metaPath).size, ext: 'json', reason: null },
    ], outDir);

    // 1. CLI library
    const cliProc = Bun.spawn([
      process.execPath, join(import.meta.dir, '..', 'src', 'cli.ts'),
      'library', '萃取温度', '-o', outDir, '--json',
    ], {
      cwd: join(import.meta.dir, '..'),
      env: { ...process.env },
      stdout: 'pipe', stderr: 'pipe',
    });
    const [stdout, code] = await Promise.all([new Response(cliProc.stdout).text(), cliProc.exited]);
    expect(code).toBe(0);
    const cliData = JSON.parse(stdout);
    expect(cliData.total).toBe(1);
    expect(cliData.items[0].sourceId).toBe('xhs999');

    // 2. HTTP /api/library → 用 readRef 直接调用 /api/artifacts/read
    const port = 19100 + Math.floor(Math.random() * 800);
    const token = 'lib-http-token';
    const base = `http://127.0.0.1:${port}`;
    const srv = Bun.spawn([
      process.execPath, join(import.meta.dir, '..', 'src', 'server.ts'),
      '--port', String(port), '--token', token, '-o', outDir,
    ], {
      cwd: join(import.meta.dir, '..'),
      env: {
        ...process.env,
        VDL_STORE: join(root, 'jobs.json'),
        VDL_ALLOW_ORIGIN: '',
      },
      stdout: 'ignore', stderr: 'ignore',
    });
    const authed = (p: string, init: RequestInit = {}) =>
      fetch(base + p, { ...init, headers: { 'X-VDL-Token': token, ...(init.headers || {}) } });
    try {
      for (let i = 0; i < 80; i++) {
        try { if ((await authed('/api/health')).ok) break; } catch { /* wait */ }
        await new Promise((r) => setTimeout(r, 100));
      }
      const libRes = await authed('/api/library', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ q: '萃取温度', platform: 'xiaohongshu' }),
      });
      expect(libRes.status).toBe(200);
      const libJson = await libRes.json() as any;
      expect(libJson.total).toBe(1);
      const ref = libJson.items[0].readRef;
      expect(ref).toEqual({ platform: 'xiaohongshu', source_id: 'xhs999', kind: 'note' });

      const readRes = await authed('/api/artifacts/read', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(ref),
      });
      expect(readRes.status).toBe(200);
      expect((await readRes.json() as any).text).toContain('手冲咖啡萃取温度');

      const getRes = await authed('/api/library?q=%E6%89%8B%E5%86%B2&limit=5');
      expect(getRes.status).toBe(200);
      expect((await getRes.json() as any).total).toBe(1);

      const reindexRes = await authed('/api/library/reindex', { method: 'POST' });
      expect(reindexRes.status).toBe(200);
      expect((await reindexRes.json() as any).indexedAssets).toBe(1);
    } finally {
      try { srv.kill(); } catch { /* ignore */ }
      await srv.exited;
    }

    // 3. MCP library 工具与 get 的 metadata 透传
    const mcpLib = await handleRpc({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'library', arguments: { q: '萃取温度', platform: 'xiaohongshu', limit: 10 } },
    }, {
      call: async (path, init) => {
        expect(path).toBe('/api/library');
        expect(init?.body).toEqual({ q: '萃取温度', platform: 'xiaohongshu', limit: 10 });
        return { status: 200, data: { ok: true, total: 1, offset: 0, limit: 10, hasMore: false, nextOffset: null, items: [] } };
      },
    });
    expect(JSON.parse(mcpLib.result.content[0].text).total).toBe(1);

    const mcpGet = await handleRpc({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'get', arguments: { url: 'https://www.bilibili.com/video/BV15E411p7Da/', metadata: true } },
    }, {
      call: async (path, init) => {
        expect(path).toBe('/api/jobs');
        expect((init?.body as any).metadata).toBe(true);
        return { status: 202, data: { ok: true, job: { id: 'm1', status: 'queued' } } };
      },
    });
    expect(JSON.parse(mcpGet.result.content[0].text).job_id).toBe('m1');
  });
});
