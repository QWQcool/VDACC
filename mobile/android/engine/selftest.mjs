/**
 * 无设备自检：在 Bun 里加载**构建产物**（不是源码），用一个假桥跑引擎自检 + 落盘探针。
 *
 * 为什么值得写：`assembleDebug` 成功只证明 Kotlin/Java 能编译，不证明「打进 APK 的那份 JS
 * 算出来的东西是对的」，也不证明「JS 调桥时传的字段形状与原生约定一致」。
 * 这里用 node:crypto 当 md5 参照物、用内存假 fs 模仿 Kotlin 侧的返回结构，
 * 于是「打包错 / shim 错 / 字段名错」在命令行就会红，不必等到真机上猜。
 *
 * 用法：bun run build && bun run selftest
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import assert from 'node:assert/strict';

const here = import.meta.dir;
const bundlePath = path.resolve(here, '../app/src/main/assets/engine/engine.bundle.js');

const code = await Bun.file(bundlePath).text();
if (!code.includes('VDACC_ENGINE')) {
  console.error('[selftest] 产物里找不到 VDACC_ENGINE —— build 配置被改坏了？');
  process.exit(1);
}

// 真机上桥由壳在 UI 脚本之前注入，引擎加载时就会把 `fetch` 换成走桥的实现。
// 这里补一个占位 `post` 复现同样的加载顺序；真正的应答由下面的 transport 负责。
// 不这么做的话 `fetch` 会留在 Bun 原生实现上，专辑这类「要发请求」的能力就没法离线验证。
globalThis.VDACC_BRIDGE = { post() {} };

// 产物是经典 script（给 WebView 用），不是 ES module，所以用 Function 执行而不是 import
new Function(code)();
const engine = globalThis.VDACC_ENGINE;
if (!engine) {
  console.error('[selftest] 产物没有把 VDACC_ENGINE 挂到 globalThis');
  process.exit(1);
}

/* ─────────────── 假桥：字段形状必须与 Kotlin 侧逐字一致 ─────────────── */

const staging = new Map(); // name -> Buffer
const openHandles = new Map(); // handle -> {name, chunks: Buffer[]}
let seq = 0;
let publishCalls = 0;

function fakeBridge(method, payload) {
  switch (method) {
    case 'crypto.md5Hex':
      // 参照物用 node:crypto，不是再抄一份 JS 实现（抄一份等于自己验自己）
      return { ok: true, data: createHash('md5').update(payload.text ?? '').digest('hex') };

    case 'transfer.start': {
      seq += 1;
      const jobId = `tx${seq}`;
      const name = String(payload.name || `file_${seq}`);
      const bytes = 1024;
      staging.set(name, Buffer.alloc(bytes, 1));
      setTimeout(() => {
        globalThis.__VDACC_EVENT__?.('transfer', jobId, JSON.stringify({
          status: 'done',
          bytes,
          path: `Download/VDACC/${name}`,
          name,
          outKind: 'mediastore',
          staged: payload.publish === false,
        }));
      }, 0);
      return { ok: true, data: { jobId, name, resumeFrom: 0 } };
    }

    case 'fs.openWrite': {
      seq += 1;
      const handle = `h${seq}`;
      openHandles.set(handle, { name: payload.name, chunks: [] });
      return { ok: true, data: { handle, stagingPath: `/fake/staging/${payload.name}.part` } };
    }
    case 'fs.writeChunk': {
      const one = openHandles.get(payload.handle);
      if (!one) return { ok: false, error: { code: 'EBADHANDLE', message: `句柄不存在：${payload.handle}` } };
      const bytes = Buffer.from(payload.base64 ?? '', 'base64');
      one.chunks.push(bytes);
      return { ok: true, data: { bytes: bytes.length } };
    }
    case 'fs.closeWrite': {
      const one = openHandles.get(payload.handle);
      if (!one) return { ok: false, error: { code: 'EBADHANDLE', message: `句柄不存在：${payload.handle}` } };
      openHandles.delete(payload.handle);
      const all = Buffer.concat(one.chunks);
      staging.set(one.name, all);
      return { ok: true, data: { bytes: all.length, path: `/fake/staging/${one.name}.part`, name: one.name } };
    }
    case 'fs.publish': {
      publishCalls += 1;
      const all = staging.get(payload.name);
      if (!all) return { ok: false, error: { code: 'ENOENT', message: `暂存文件不存在：${payload.name}` } };
      return {
        ok: true,
        data: { path: `Download/VDACC/${payload.name}`, name: payload.name, outKind: 'mediastore', bytes: all.length },
      };
    }
    case 'fs.stat': {
      const all = staging.get(payload.name);
      if (!all) return { ok: true, data: { exists: false, size: 0, path: '', staging: false } };
      return { ok: true, data: { exists: true, size: all.length, path: `Download/VDACC/${payload.name}`, staging: false } };
    }
    case 'fs.readHead': {
      const all = staging.get(payload.name);
      if (!all) return { ok: false, error: { code: 'ENOENT', message: `暂存文件不存在：${payload.name}` } };
      const want = Math.min(payload.bytes ?? 65536, all.length);
      return {
        ok: true,
        data: { size: all.length, bytes: want, base64: all.subarray(0, want).toString('base64'), truncated: all.length > want },
      };
    }
    case 'fs.rewrite': {
      const all = staging.get(payload.name);
      if (!all) return { ok: false, error: { code: 'ENOENT', message: `暂存文件不存在：${payload.name}` } };
      const skip = payload.skip ?? 0;
      const prefix = Buffer.from(payload.base64 ?? '', 'base64');
      const next = Buffer.concat([prefix, all.subarray(skip)]);
      staging.set(payload.name, next);
      return { ok: true, data: { bytes: next.length, prefixBytes: prefix.length, skip } };
    }
    case 'http.request': {
      // 只喂「专辑」两条真实接口的响应形状；其它 URL 一律 404，避免自检偷偷依赖外网
      const url = String(payload.url || '');
      let body = null;
      if (/\/api\/album\/\d+/.test(url)) {
        body = {
          album: {
            name: '自检专辑', picUrl: 'https://p1.music.126.net/cover.jpg',
            songs: Array.from({ length: 25 }, (_, i) => ({
              id: 1000 + i, name: `曲目 ${i + 1}`,
              artists: [{ name: i % 2 ? '歌手B' : '歌手A' }],
            })),
          },
        };
      } else if (/fcg_v8_album_info_cp/.test(url)) {
        body = {
          code: 0,
          data: {
            name: 'QQ 自检专辑',
            list: [
              { songmid: '0039MnYb0qxYhV', songname: 'Q1', singer: [{ name: '甲' }] },
              { songmid: '004Z8Ihr0JIu5s', songname: 'Q2', singer: [{ name: '乙' }] },
              { songmid: '001OyHbk2MSIi4', songname: 'Q3', singer: [{ name: '丙' }] },
            ],
          },
        };
      } else if (/\/api\/v6\/playlist\/detail/.test(url)) {
        // 与真实接口同形：n=0 时 tracks 为空、trackIds 全量
        body = {
          code: 200,
          playlist: {
            name: '自检歌单',
            coverImgUrl: 'https://p1.music.126.net/playlist.jpg',
            trackCount: 25,
            trackIds: Array.from({ length: 25 }, (_, i) => ({ id: 2000 + i })),
            tracks: [],
          },
        };
      } else if (/\/api\/song\/detail/.test(url)) {
        // 故意**倒序**返回：端上必须按 trackIds 还原，不能直接用返回顺序
        const raw = decodeURIComponent(url);
        const ids = (/ids=\[([^\]]*)\]/.exec(raw)?.[1] || '').split(',').filter(Boolean).map(Number);
        body = {
          code: 200,
          songs: ids.slice().reverse().map((id) => ({
            id,
            name: `歌 ${id - 2000 + 1}`,
            ar: [{ name: id % 2 ? '歌手B' : '歌手A' }],
          })),
        };
      } else if (/\/special\/info/.test(url)) {
        body = {
          data: {
            specialname: '酷狗自检歌单', songcount: 25,
            imgurl: 'http://imge.kugou.com/soft/collection/{size}/cover.jpg',
          },
        };
      } else if (/\/special\/song/.test(url)) {
        const page = Number(/[?&]page=(\d+)/.exec(url)?.[1] || 1);
        const size = Number(/[?&]pagesize=(\d+)/.exec(url)?.[1] || 100);
        const all = Array.from({ length: 25 }, (_, i) => ({
          hash: String(i + 1).padStart(32, 'a'),
          filename: `歌手${i + 1} - 酷狗歌 ${i + 1}`,
          duration: 200 + i,
        }));
        body = { data: { total: 25, info: all.slice((page - 1) * size, page * size) } };
      } else if (/\/album\/info/.test(url)) {
        // 真实接口的 songcount 恒为 0（2026-11-16 实测），端上也必须按曲目接口的总数为准
        body = {
          data: {
            albumname: '酷狗自检专辑', singername: '某歌手', songcount: 0,
            imgurl: 'http://imge.kugou.com/stdmusic/{size}/album.jpg',
          },
        };
      } else if (/\/album\/song/.test(url)) {
        const page = Number(/[?&]page=(\d+)/.exec(url)?.[1] || 1);
        const size = Number(/[?&]pagesize=(\d+)/.exec(url)?.[1] || 100);
        const all = Array.from({ length: 12 }, (_, i) => ({
          hash: String(i + 1).padStart(32, 'b'),
          filename: `某歌手 - 专辑曲 ${i + 1}`,
          duration: 180 + i,
        }));
        body = { data: { total: 12, info: all.slice((page - 1) * size, page * size) } };
      } else if (/\/api\/song\/lyric/.test(url)) {
        body = {
          code: 200,
          lrc: { lyric: '[00:01.00]故事的小黄花\n[00:05.00]从出生那年就飘着' },
          tlyric: { lyric: '[00:01.00]The little yellow flower\n[00:05.00]Floating since birth' },
        };
      } else if (/\/api\/cloudsearch\/pc/.test(url)) {
        body = {
          code: 200,
          result: {
            songCount: 1,
            songs: [{
              id: 186016, name: '晴天', dt: 269000,
              ar: [{ name: '周杰伦' }], al: { name: '叶惠美' }, fee: 8,
            }],
          },
        };
      } else if (/\/x\/v3\/fav\/resource\/list/.test(url)) {
        body = {
          code: 0,
          data: {
            info: { title: '端上收藏夹自检', media_count: 2, upper: { name: '测试UP' } },
            has_more: false,
            medias: [
              { bvid: 'BV1GJ411x7h7', title: '收藏视频 1', duration: 120, attr: 0, upper: { name: 'UP1' } },
              { bvid: '', title: '已失效视频', duration: 0, attr: 9, upper: { name: '' } },
            ],
          },
        };
      } else if (/\/x\/web-interface\/nav/.test(url)) {
        body = {
          code: -101,
          data: {
            wbi_img: {
              img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
              sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
            },
          },
        };
      } else if (/\/x\/space\/wbi\/arc\/search/.test(url)) {
        const hasWRid = /[?&]w_rid=[0-9a-f]{32}/.test(url);
        body = hasWRid
          ? {
            code: 0,
            data: {
              list: {
                vlist: [{ bvid: 'BV1sp0000001', title: '端上投稿 1', author: '自检UP', pic: '//i0.hdslb.com/sp.jpg', length: '02:10' }],
              },
              page: { count: 1, pn: 1, ps: 20 },
            },
          }
          : { code: -352, message: 'missing w_rid' };
      } else if (/\/x\/v2\/history\/toview\/web/.test(url)) {
        body = {
          code: 0,
          data: {
            count: 2,
            list: [
              { bvid: 'BV1tv0000001', title: '端上稍看 1', owner: { name: 'UP甲' }, duration: 90, state: 0 },
              { bvid: 'BV1tv0000002', title: '已失效稍看', owner: { name: 'UP乙' }, duration: 0, state: -100 },
            ],
          },
        };
      } else if (/xiaohongshu\.com\/explore\/67521111000000001e000003/.test(url)) {
        const xhsLiveHtml = '<!doctype html><html><script>window.__INITIAL_STATE__=' + JSON.stringify({
          note: {
            noteDetailMap: {
              '67521111000000001e000003': {
                note: {
                  noteId: '67521111000000001e000003',
                  type: 'normal',
                  title: '端上小红书实况图自检',
                  desc: '实况图测试',
                  user: { nickname: '旅拍小王', userId: 'u001' },
                  imageList: [
                    {
                      fileId: 'xhs-lp-1', width: 1080, height: 1440, livePhoto: true,
                      infoList: [{ imageScene: 'WB_DFT', url: 'https://sns-webpic-qc.xhscdn.com/lp1.jpg' }],
                      stream: { h264: [{ masterUrl: 'https://sns-video-bd.xhscdn.com/lp1.mp4' }] },
                    },
                    {
                      fileId: 'xhs-lp-2', width: 1080, height: 1440,
                      infoList: [{ imageScene: 'WB_DFT', url: 'https://sns-webpic-qc.xhscdn.com/lp2.jpg' }],
                    },
                  ],
                },
              },
            },
          },
        }) + '</script></html>';
        return {
          ok: true,
          data: {
            status: 200,
            url,
            headers: { 'content-type': 'text/html; charset=utf-8' },
            setCookie: [],
            bodyBase64: Buffer.from(xhsLiveHtml, 'utf8').toString('base64'),
            bytes: Buffer.byteLength(xhsLiveHtml),
          },
        };
      } else if (/xhslink\.com\/a\/img1/.test(url)) {
        const xhsHtml = '<!doctype html><html><script>window.__INITIAL_STATE__=' + JSON.stringify({
          note: {
            noteDetailMap: {
              '67521111000000001e000001': {
                note: {
                  noteId: '67521111000000001e000001',
                  type: 'normal',
                  title: '端上小红书图文自检',
                  desc: '西湖秋日极简穿搭与胶片攻略',
                  user: { nickname: '旅拍小王', userId: 'u001' },
                  tagList: [{ name: '穿搭' }, { name: '杭州' }],
                  time: 1733443200000,
                  imageList: [
                    { fileId: 'xhs-f-1', width: 1080, height: 1440, infoList: [{ imageScene: 'WB_DFT', url: 'https://sns-webpic-qc.xhscdn.com/img1.jpg' }] },
                    { fileId: 'xhs-f-2', width: 1080, height: 1440, infoList: [{ imageScene: 'WB_DFT', url: 'https://sns-webpic-qc.xhscdn.com/img2.jpg' }] },
                  ],
                },
              },
            },
          },
        }) + '</script></html>';
        return {
          ok: true,
          data: {
            status: 200,
            url: 'https://www.xiaohongshu.com/explore/67521111000000001e000001?xsec_token=tok_img1',
            headers: { 'content-type': 'text/html; charset=utf-8' },
            setCookie: [],
            bodyBase64: Buffer.from(xhsHtml, 'utf8').toString('base64'),
            bytes: Buffer.byteLength(xhsHtml),
          },
        };
      } else if (/xiaohongshu\.com\/explore\/67521111000000001e000002/.test(url)) {
        const xhsVidHtml = '<!doctype html><html><script>window.__INITIAL_STATE__=' + JSON.stringify({
          note: {
            noteDetailMap: {
              '67521111000000001e000002': {
                note: {
                  noteId: '67521111000000001e000002',
                  type: 'video',
                  title: '端上小红书视频自检',
                  desc: '手冲咖啡视频记录',
                  user: { nickname: '咖啡师小李', userId: 'u002' },
                  imageList: [{ fileId: 'xhs-v-cover', width: 1080, height: 1920, urlDefault: 'https://sns-webpic-qc.xhscdn.com/cover.jpg' }],
                  video: {
                    capa: { duration: 15 },
                    media: {
                      stream: {
                        h264: [{ width: 1080, height: 1920, fps: 30, size: 4200000, masterUrl: 'https://sns-video-bd.xhscdn.com/v1.mp4' }],
                      },
                    },
                  },
                },
              },
            },
          },
        }) + '</script></html>';
        return {
          ok: true,
          data: {
            status: 200,
            url,
            headers: { 'content-type': 'text/html; charset=utf-8' },
            setCookie: [],
            bodyBase64: Buffer.from(xhsVidHtml, 'utf8').toString('base64'),
            bytes: Buffer.byteLength(xhsVidHtml),
          },
        };
      } else if (/\/ttwid\/register/.test(url)) {
        return {
          ok: true,
          data: {
            status: 200, url,
            headers: { 'content-type': 'application/json' },
            setCookie: ['ttwid=mock_mobile_ttwid; Path=/'],
            bodyBase64: Buffer.from('{}', 'utf8').toString('base64'),
            bytes: 2,
          },
        };
      } else if (url === 'https://www.douyin.com/') {
        return {
          ok: true,
          data: {
            status: 200, url,
            headers: { 'x-tt-trace-host': 'mock_mobile_uifid' },
            setCookie: [],
            bodyBase64: Buffer.from('<html></html>', 'utf8').toString('base64'),
            bytes: 13,
          },
        };
      } else if (/\/aweme\/v1\/web\/aweme\/detail\//.test(url)) {
        body = {
          aweme_detail: {
            aweme_id: '7601899463951770978',
            desc: '端上图文自检',
            author: { nickname: '作者乙' },
            images: [
              { uri: 'tos/mobile-1', width: 1080, height: 1440, url_list: ['https://p3.douyinpic.com/m1.jpg'] },
              { uri: 'tos/mobile-2', width: 1080, height: 1440, url_list: ['https://p3.douyinpic.com/m2.webp'] },
            ],
            music: { title: '自检配乐', duration: 12, play_url: { url_list: ['https://sf3.music.com/m.mp3'] } },
            video: { play_addr: { url_list: [] } },
          },
        };
      } else if (/musicu\.fcg/.test(url)) {
        // QQ 歌单：按 body 里的 song_begin 分页（与真实请求同一个字段）
        const rawBody = Buffer.from(payload.bodyBase64 || '', 'base64').toString('utf8');
        const begin = Number(/"song_begin":(\d+)/.exec(rawBody)?.[1] || 0);
        const all = Array.from({ length: 25 }, (_, i) => ({
          mid: `qqmid${String(i).padStart(9, '0')}`,
          name: `Q歌 ${i + 1}`,
          singer: [{ name: '甲' }],
        }));
        body = {
          req: {
            code: 0,
            data: {
              dirinfo: { title: 'QQ 自检歌单', songnum: 25, picurl: 'https://p1/cover.jpg' },
              songlist: all.slice(begin, begin + 100),
            },
          },
        };
      }
      const text = body ? JSON.stringify(body) : JSON.stringify({ code: -404 });
      return {
        ok: true,
        data: {
          status: body ? 200 : 404, url,
          headers: { 'content-type': 'application/json' },
          setCookie: [], bodyBase64: Buffer.from(text, 'utf8').toString('base64'),
          bytes: Buffer.byteLength(text),
        },
      };
    }
    case 'paths':
      return {
        ok: true,
        data: { out: 'Download/VDACC', outKind: 'mediastore', staging: '/fake/staging', cache: '/fake/cache' },
      };
    default:
      return { ok: false, error: { code: 'unsupported_method', message: `selftest 假桥没有实现 ${method}` } };
  }
}

engine.setBridgeTransport((reqId, method, payloadJson) => {
  const payload = JSON.parse(payloadJson || '{}');
  const envelope = fakeBridge(method, payload);
  // 真实桥是异步回投，这里也用微任务模拟，避免掩盖「忘了 await」这类错误
  queueMicrotask(() => globalThis.__VDACC_BRIDGE_RESOLVE__(reqId, JSON.stringify(envelope)));
});

/* ─────────────────────────── 1. 引擎自检 ─────────────────────────── */

const info = engine.engineInfo();
const report = await engine.selfTest();

console.log(`[selftest] engine ${info.version} builtAt=${info.builtAt}`);
console.log(`[selftest] ${report.passed}/${report.total} 通过（桥=${report.bridge ? '可用' : '不可用'}）`);
for (const c of report.checks) {
  const mark = c.ok ? 'PASS' : 'FAIL';
  console.log(`  ${mark}  ${c.name}${c.ok ? '' : `  期望=${c.expected} 实际=${c.actual}${c.note ? ` (${c.note})` : ''}`}`);
}

/* ──────────────────── 2. 落盘探针（假 fs，验字段形状） ──────────────────── */

const probeText = 'VDACC selftest 探针\n中文与符号：/\\ "quotes" <tag>\n';
const probe = await engine.writeProbe(probeText);
const expectBytes = new TextEncoder().encode(probeText).length;
const expectChunks = Math.ceil(expectBytes / 16384);
const expectMd5 = createHash('md5').update(probeText).digest('hex');

const probeChecks = [
  ['openWrite 返回的 handle 被正确解构', probe.chunks > 0 || expectBytes === 0, true],
  ['分块数与 16KB 一致', probe.chunks, expectChunks],
  ['字节数与 UTF-8 长度一致', probe.bytes, expectBytes],
  ['publish 后的路径正确', probe.path, 'Download/VDACC/m0-probe.txt'],
  ['落盘方式如实上报', probe.outKind, 'mediastore'],
  ['内容 md5 一致', probe.md5, expectMd5],
  ['publish 被调用且只调一次', publishCalls, 1],
  ['暂存文件名带 .part 后缀', String(probe.stagingPath || ''), '/fake/staging/m0-probe.txt.part'],
];

console.log('[selftest] 落盘探针（假 fs）');
for (const [name, actual, expected] of probeChecks) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  期望=${JSON.stringify(expected)} 实际=${JSON.stringify(actual)}`}`);
  if (!ok) report.ok = false;
}

/* ─────────────── 4. 标签写入探针（假 fs，验字段名与偏移） ─────────────── */

// 造一个「没有标签」的 mp3：写标签不需要解析音频帧，只要头部不是 ID3/fLaC 即可
const rawMp3 = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(4096, 0x11)]);
staging.set('tag-probe.mp3', rawMp3);
const tagged = await engine.tagProbe('tag-probe.mp3', {
  title: '花海 (DJ 阿若版)', artist: '周杰伦', album: '魔杰座', year: '2008',
});
const tagBytes = staging.get('tag-probe.mp3');

// 再造一个「已有旧 ID3v2.3 标签（body 64 字节）」的文件：必须跳过旧标签而不是叠加
const oldTag = Buffer.alloc(74);
oldTag.set([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 64]);
const withOld = Buffer.concat([oldTag, rawMp3]);
staging.set('tag-probe-old.mp3', withOld);
const retagged = await engine.tagProbe('tag-probe-old.mp3', { title: '只改标题' });
const retagBytes = staging.get('tag-probe-old.mp3');

const tagProbeChecks = [
  ['tagProbe 识别格式 mp3', tagged.format, 'mp3'],
  ['tagProbe 无旧标签时 skip=0', tagged.skip, 0],
  ['tagProbe 报告的新增字节与实际一致', tagBytes.length - rawMp3.length, tagged.bytes],
  ['tagProbe 音频字节原样保留', tagBytes.subarray(tagBytes.length - rawMp3.length).equals(rawMp3), true],
  ['tagProbe 前缀是 ID3v2.3', tagBytes.subarray(0, 5).toString('latin1'), 'ID3\u0003\u0000'],
  ['tagProbe 旧标签被跳过（skip=74）', retagged.skip, 74],
  ['tagProbe 跳过旧标签后音频仍完整', retagBytes.subarray(retagBytes.length - rawMp3.length).equals(rawMp3), true],
  ['tagProbe 旧标签内容没被保留（文件变短）', retagBytes.length < withOld.length, true],
];

console.log('[selftest] 标签写入探针（假 fs）');
for (const [name, actual, expected] of tagProbeChecks) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  期望=${JSON.stringify(expected)} 实际=${JSON.stringify(actual)}`}`);
  if (!ok) report.ok = false;
}

/* ─────────────── 5. 专辑分批（假 http，验 20 上限与翻批） ─────────────── */

// 25 首：第一批必须正好 20 首且 hasMore=true，第二批 5 首且 hasMore=false。
// 这条断言的意义在「口径」：端上若自己再写一个 20，或把 nextOffset 算成 0，
// 界面「加载下一批」会安静地重复第一批——用户在真机上只会看到重复曲目，不会看到报错。
const albumFirst = await engine.albumAny('https://music.163.com/#/album?id=8888');
const albumSecond = await engine.albumAny('https://music.163.com/#/album?id=8888', albumFirst.nextOffset);
const albumQQ = await engine.albumAny('https://y.qq.com/n/ryqq/albumDetail/002fRO0N4FftzY');
const albumUnsupported = await engine
  .albumAny('https://www.bilibili.com/video/BV1xx411c7mD')
  .then(() => 'resolved', (error) => String(error?.code || 'error'));

const albumChecks = [
  ['首批正好 20 首', albumFirst.tracks.length, 20],
  ['首批还有下一批', albumFirst.hasMore, true],
  ['首批 nextOffset=20', albumFirst.nextOffset, 20],
  ['专辑总曲目数如实上报', albumFirst.album.total, 25],
  ['首批剩余 5 首', albumFirst.dropped, 5],
  ['曲目 url 用桌面同款 /song?id=', albumFirst.tracks[0].url, 'https://music.163.com/song?id=1000'],
  ['曲目作者用 / 连接多歌手', albumFirst.tracks[0].author, '歌手A'],
  ['第二批 5 首', albumSecond.tracks.length, 5],
  ['第二批没有下一批', albumSecond.hasMore, false],
  ['第二批 nextOffset=25', albumSecond.nextOffset, 25],
  ['第二批从第 21 首开始', albumSecond.tracks[0].id, '1020'],
  ['QQ 专辑标题正确', albumQQ.album.title, 'QQ 自检专辑'],
  ['QQ 专辑曲目数正确', albumQQ.tracks.length, 3],
  ['QQ 曲目 url 指向 songDetail 页', albumQQ.tracks[0].url, 'https://y.qq.com/n/ryqq/songDetail/0039MnYb0qxYhV'],
  ['QQ 封面按 albummid 拼', albumQQ.album.cover,
    'https://y.qq.com/music/photo_new/T002R300x300M000002fRO0N4FftzY.jpg'],
  ['非音乐链接的专辑请求被如实拒绝', albumUnsupported, 'unsupported'],
];

console.log('[selftest] 专辑分批（假 http）');
for (const [name, actual, expected] of albumChecks) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  期望=${JSON.stringify(expected)} 实际=${JSON.stringify(actual)}`}`);
  if (!ok) report.ok = false;
}

/* ─────────────── 6. 歌单（假 http，验 trackIds 还原与 kind 透传） ─────────────── */

// 与桌面端同一套口径：网易云走 trackIds + 分批 song/detail，QQ 走 musicu 分页。
// 这里最关键的断言是「曲目按 trackIds 顺序还原」——假 http 故意倒序返回。
const plNetease = await engine.albumAny('https://music.163.com/playlist?id=7777');
const plNeteaseSecond = await engine.albumAny('https://music.163.com/playlist?id=7777', plNetease.nextOffset);
const plQQ = await engine.albumAny('https://y.qq.com/n/ryqq/playlist/8888');
const plByKind = await engine.albumAny('9999', 0, 'playlist');
// 酷狗：2026-11-20 补齐（端上以前只接 网易云/QQ）。歌单与专辑是两套 id，靠路径分派。
const plKugou = await engine.albumAny('https://www.kugou.com/yy/special/single/7280926.html');
const plKugouSecond = await engine.albumAny('https://www.kugou.com/yy/special/single/7280926.html', plKugou.nextOffset);
const alKugou = await engine.albumAny('https://www.kugou.com/yy/album/single/958909.html');

const playlistChecks = [
  ['网易云歌单 kind=playlist', plNetease.album.kind, 'playlist'],
  ['网易云歌单总数如实上报', plNetease.album.total, 25],
  ['网易云歌单首批 20 首', plNetease.tracks.length, 20],
  ['网易云歌单按 trackIds 顺序还原', plNetease.tracks[0].id, '2000'],
  ['网易云歌单第二批从第 21 首开始', plNeteaseSecond.tracks[0].id, '2020'],
  ['网易云歌单只剩 5 首', plNeteaseSecond.tracks.length, 5],
  ['QQ 歌单标题正确', plQQ.album.title, 'QQ 自检歌单'],
  ['QQ 歌单 kind=playlist', plQQ.album.kind, 'playlist'],
  ['QQ 歌单曲目数正确', plQQ.tracks.length, 20],
  ['QQ 歌单曲目 url 指向 songDetail 页', plQQ.tracks[0].url,
    'https://y.qq.com/n/ryqq/songDetail/qqmid000000000'],
  ['裸数字 + kind=playlist 走歌单', plByKind.album.kind, 'playlist'],
  ['酷狗歌单 kind=playlist', plKugou.album.kind, 'playlist'],
  ['酷狗歌单标题正确', plKugou.album.title, '酷狗自检歌单'],
  ['酷狗歌单首批 20 首', plKugou.tracks.length, 20],
  // filename「歌手 - 歌名」要被拆开，且 hash 统一小写、url 用 song 页
  ['酷狗歌单拆分歌手与歌名', [plKugou.tracks[0].author, plKugou.tracks[0].title], ['歌手1', '酷狗歌 1']],
  ['酷狗歌单余 5 首', plKugouSecond.tracks.length, 5],
  ['酷狗专辑 kind=album', alKugou.album.kind, 'album'],
  ['酷狗专辑标题带歌手', alKugou.album.title, '酷狗自检专辑（某歌手）'],
  ['酷狗专辑曲目数（songcount=0 时以曲目接口为准）', alKugou.album.total, 12],
];

console.log('[selftest] 歌单（假 http）');
for (const [name, actual, expected] of playlistChecks) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  期望=${JSON.stringify(expected)} 实际=${JSON.stringify(actual)}`}`);
  if (!ok) report.ok = false;
}

/* ─────────────── 7. 抖音图文探测与 SHA-256 摘要交叉校验 ─────────────── */

const dyGalleryProbe = await engine.probeAny('https://www.douyin.com/note/7601899463951770978');
const expectKey1 = createHash('sha256').update('tos/mobile-1').digest('hex');
const expectKey2 = createHash('sha256').update('tos/mobile-2').digest('hex');
const dyGalleryChecks = [
  ['抖音图文探测 ok=true', dyGalleryProbe.ok, true],
  ['抖音图文 source_url 指向 /note/', dyGalleryProbe.media?.source_url, 'https://www.douyin.com/note/7601899463951770978'],
  ['抖音图文图片数量=2', dyGalleryProbe.media?.images?.length, 2],
  ['抖音图文档位含 images + audio', dyGalleryProbe.formats?.map((f) => f.id), ['images', 'audio']],
  ['端上纯 JS SHA-256 与 node:crypto 一致 (#1)', dyGalleryProbe.media?.imageKeys?.['image:1'], expectKey1],
  ['端上纯 JS SHA-256 与 node:crypto 一致 (#2)', dyGalleryProbe.media?.imageKeys?.['image:2'], expectKey2],
];

console.log('[selftest] 抖音图文与 SHA-256（假 http）');
for (const [name, actual, expected] of dyGalleryChecks) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  期望=${JSON.stringify(expected)} 实际=${JSON.stringify(actual)}`}`);
  if (!ok) report.ok = false;
}

/* ─────────────── 8. 小红书图文/视频/正文、网易云纯歌词、音乐搜索、B站收藏夹 ─────────────── */

const xhsImgProbe = await engine.probeAny('分享小红书笔记 http://xhslink.com/a/img1 看看');
const xhsLiveUrl = 'https://www.xiaohongshu.com/explore/67521111000000001e000003?xsec_token=tok_live';
const xhsLiveProbe = await engine.probeAny(xhsLiveUrl);
const xhsLiveImagesDl = await engine.downloadAny(xhsLiveUrl, 'images');
const xhsLiveOnlyDl = await engine.downloadAny(xhsLiveUrl, 'live');
const xhsVidProbe = await engine.probeAny('https://www.xiaohongshu.com/explore/67521111000000001e000002?xsec_token=tok_v');
const xhsNoteDl = await engine.downloadAny('http://xhslink.com/a/img1', 'note');
const neteaseLyricDl = await engine.downloadAny('https://music.163.com/#/song?id=186016', null, {}, {
  lyricsOnly: true,
  lyricsTranslate: true,
});
const searchRes = await engine.searchAny({ query: '晴天', platform: 'netease', page: 1, pageSize: 5 });
const favRes = await engine.collectionAny('https://space.bilibili.com/1/favlist?fid=3473916881', 1);
const spaceRes = await engine.collectionAny('https://space.bilibili.com/12345/video', 1);
const toviewRes = await engine.collectionAny('https://www.bilibili.com/list/watchlater', 1);

const syncChecks = [
  ['小红书短链图文探测 ok=true', xhsImgProbe.ok, true],
  ['小红书重定向后保留最终 source_url', xhsImgProbe.media?.source_url, 'https://www.xiaohongshu.com/explore/67521111000000001e000001?xsec_token=tok_img1'],
  ['小红书图文图片数量=2', xhsImgProbe.media?.images?.length, 2],
  ['小红书图文档位含 images + note', xhsImgProbe.formats?.map((f) => f.id), ['images', 'note']],
  ['小红书实况图探测含 live 档与 livePhotoIndices', [xhsLiveProbe.formats?.map((f) => f.id), xhsLiveProbe.media?.livePhotoIndices], [['images', 'live', 'note'], [1]]],
  ['小红书实况图 images 模式同时输出 livePhotoFiles', [xhsLiveImagesDl.imageFiles?.length, xhsLiveImagesDl.livePhotoFiles?.length], [2, 1]],
  ['小红书实况图 live 模式仅输出实况视频', [xhsLiveOnlyDl.imageFiles?.length, xhsLiveOnlyDl.livePhotoFiles?.length], [0, 1]],
  ['小红书视频探测含视频流与 note 档位', xhsVidProbe.formats?.map((f) => f.id), ['xhs-h264-1080x1920', 'note']],
  ['小红书 note 模式落盘 note.txt', String(xhsNoteDl.noteFile || '').endsWith('.note.txt'), true],
  ['小红书 note 模式落盘 metadata.json', String(xhsNoteDl.metadataFile || '').endsWith('.metadata.json'), true],
  ['网易云纯歌词+翻译输出两份 lrc', neteaseLyricDl.lyricsFiles?.length, 2],
  ['网易云翻译歌词带 .zh.lrc 后缀', String(neteaseLyricDl.lyricsFiles?.[1] || '').endsWith('.zh.lrc'), true],
  ['端上音乐搜索返回命中曲目', searchRes.ok && searchRes.groups?.[0]?.tracks?.[0]?.title, '晴天'],
  ['端上 B站收藏夹翻页返回正确条数与失效状态', [favRes.title, favRes.items.length, favRes.items[1].state], ['端上收藏夹自检', 2, 'gone']],
  ['端上 B站 UP 主投稿（WBI）返回正确条目与时长', [spaceRes.kind, spaceRes.source, spaceRes.items[0].bvid, spaceRes.items[0].duration_ms], ['space', 'bilibili-space', 'BV1sp0000001', 130000]],
  ['端上 B站稍后再看返回正确条目与失效状态', [toviewRes.kind, toviewRes.source, toviewRes.items.length, toviewRes.items[1].state], ['toview', 'bilibili-toview', 2, 'gone']],
  ['platformOf 小宇宙播客', engine.platformOf('https://www.xiaoyuzhoufm.com/episode/6808f0ff7a449ae858480ea0'), 'podcast'],
  ['platformOf 微信公众号优先于 QQ', engine.platformOf('https://mp.weixin.qq.com/s/nQE3F1Z0oAyhWJjoqOM5LA'), 'wechat'],
];

console.log('[selftest] 4.1-4.3 纯 HTTP 端上同步能力（小红书 / 纯歌词 / 音乐搜索 / B站收藏夹）');
for (const [name, actual, expected] of syncChecks) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  期望=${JSON.stringify(expected)} 实际=${JSON.stringify(actual)}`}`);
  if (!ok) report.ok = false;
}

// 从 APK 使用的 local-api 入口提交，覆盖健康能力与重试队列的连接处。
const mobileApiCode = await Bun.file(path.resolve(here, '../app/src/main/assets/ui/app/local-api.js')).text();
const saved = new Map();
const downloaded = [];
let finishFirst;
const firstDownload = new Promise(resolve => { finishFirst = resolve; });
const host = { VDACC_ENGINE: { ...engine, paths: async () => ({}), notifyDone: async () => true,
  async downloadAny(url, format, hooks, options) {
    downloaded.push({ url, options });
    if (url === 'A') await firstDownload;
    return { path: url, bytes: 1 };
  },
} };
const storage = { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) };
new Function('window', 'globalThis', 'localStorage', mobileApiCode)(host, host, storage);
const api = async (route, method = 'GET', body = {}) =>
  (await host.VDACC_API.request('', route, { method, body })).data;
const create = async (url, options = {}) => (await api('/api/jobs', 'POST', { url, ...options })).job.id;
const health = await api('/api/health');
assert.deepEqual(health.capabilities.musicSearch, ['netease', 'qq', 'kuwo', 'kugou']);
const found = await api('/api/search', 'POST', { query: '晴天', platform: health.capabilities.musicSearch[0] });
assert.equal(found.groups[0].tracks[0].title, '晴天');
const firstId = await create('A');
const cancelledId = await create('B', { subs: true, subLangs: ['zh-CN'] });
await api('/api/jobs/' + cancelledId + '/cancel', 'POST');
const retriedId = (await api('/api/jobs/' + cancelledId + '/retry', 'POST')).job.id;
finishFirst();
await new Promise(resolve => setTimeout(resolve, 0));
const states = new Map((await api('/api/jobs')).jobs.map(job => [job.id, job.status]));
assert.deepEqual([states.get(firstId), states.get(cancelledId), states.get(retriedId)], ['done', 'cancelled', 'done']);
assert.deepEqual(downloaded.map(job => job.url), ['A', 'B']);
assert.deepEqual(downloaded[1].options.subLangs, ['zh-CN']);
console.log('[selftest] PASS  本地界面音乐搜索与排队取消后重试');

/* ─────────────────────────── 3. 汇总 ─────────────────────────── */

const failures = [];
if (!report.ok) failures.push(`引擎自检未全过：${report.passed}/${report.total}`);
if (!report.bridge) failures.push('桥交叉校验没有跑到（假桥应该能应答 crypto.md5Hex）');
if (report.total < 15) failures.push(`断言数变少了（${report.total}），是不是有人删了检查项`);
if (info.builtAt === 'unknown') failures.push('BUILD_STAMP 没有被 define 注入');
if (engine.pendingBridgeCalls() !== 0) failures.push(`还有 ${engine.pendingBridgeCalls()} 个调用挂着`);

if (failures.length) {
  console.error('[selftest] 失败：');
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log('[selftest] OK');
