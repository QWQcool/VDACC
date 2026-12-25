/**
 * MCP 适配层：协议帧与工具映射。
 *
 * 这里**不碰网络、不启后端**——`call` 由用例注入。真实链路由手工验证覆盖：
 * `printf '…' | bun ts/src/mcp.ts`（会自己拉起 server.ts，实测能解析出 B站 稿件）。
 * 之所以这么切：协议层错了是「整条连接废掉」，网络层错了只是「这次失败」，两者不该混在一起测。
 */
import { describe, expect, test } from 'bun:test';

import {
  SERVER_NAME, TOOLS, buildResourceUri, ensureBackend, handleLine, handleRpc, httpCaller, makeBatchWaiter, makeWaiter,
  parseResourceUri, silenceStdout, summarizeAlbum, summarizeBatch, summarizeJob, summarizeProbe, type RpcDeps,
} from '../src/mcp';

const okCall = (data: any) => async () => ({ status: 200, data });

describe('MCP 协议帧', () => {
  test('initialize 回协议版本与工具能力，serverInfo.name 固定为 vdacc', async () => {
    const res = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { call: okCall({}) });
    expect(res.result.protocolVersion).toBeTruthy();
    expect(res.result.capabilities.tools).toBeDefined();
    expect(res.result.serverInfo.name).toBe(SERVER_NAME);
    expect(res.result.serverInfo.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  test('通知（没有 id）不回包', async () => {
    const res = await handleRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, { call: okCall({}) });
    expect(res).toBeNull();
  });

  test('tools/list 给出工具清单与必填入参', () => {
    return handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { call: okCall({}) }).then((res) => {
      const names = res.result.tools.map((t: any) => t.name);
      expect(names).toEqual(['search', 'probe', 'get', 'album', 'jobs', 'batch', 'read', 'presets', 'library', 'clip', 'watchlist', 'bilingual', 'export_markdown']);
      for (const tool of res.result.tools) {
        expect(tool.description.length).toBeGreaterThan(10);
        expect(tool.inputSchema.type).toBe('object');
      }
      const probe = res.result.tools.find((t: any) => t.name === 'probe');
      expect(probe.inputSchema.required).toEqual(['url']);
      const get = res.result.tools.find((t: any) => t.name === 'get');
      expect(get.inputSchema.properties.sub_langs).toBeDefined();
      expect(get.inputSchema.properties.sub_formats).toBeDefined();
    });
  });

  test('未知方法回 -32601；坏 JSON 回 -32700', async () => {
    const res = await handleRpc({ jsonrpc: '2.0', id: 3, method: 'no/such' }, { call: okCall({}) });
    expect(res.error.code).toBe(-32601);
    const bad = await handleLine('{not json', { call: okCall({}) });
    expect(bad.error.code).toBe(-32700);
  });

  test('空行忽略（宿主偶尔会送空行）', async () => {
    expect(await handleLine('   ', { call: okCall({}) })).toBeNull();
  });
});

describe('工具映射', () => {
  const probeData = {
    ok: true, platform: 'bilibili', engine: 'bilibili-api',
    media: { title: '标题', author: 'UP', duration_ms: 1000, parts: [{ index: 1, title: 'P1', url: 'u' }] },
    formats: [
      { id: 'bili-1920', label: '1080P', ext: 'mp4', width: 1920, height: 1080, bytes: 100, recommended: true },
      { id: 'audio', label: '仅音频', ext: 'm4a', available: false, reason: 'x' },
    ],
    warnings: [],
  };

  test('仅查当前 P 和按语言单取字幕保留 CID、人工轨与 AI 轨的区别', async () => {
    const url = 'BV1234567890?p=2';
    const tracks = [{ lang: 'zh-CN', ai: false }, { lang: 'ai-zh', ai: true }];
    const inspect = await handleRpc({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'probe', arguments: { url, inspect_only: true } },
    }, { call: async (path, init) => {
      expect(path).toBe('/api/probe');
      expect(init?.body).toEqual({ url, inspectOnly: true });
      return { status: 200, data: { ...probeData, media: { cid: 222, subtitleTracks: tracks } } };
    } });
    expect(JSON.parse(inspect.result.content[0].text)).toMatchObject({ cid: 222, subtitleTracks: tracks });
    const get = await handleRpc({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'get', arguments: { url, format_id: 'subtitle', sub_lang: 'ai-zh' } },
    }, { call: async (path, init) => {
      expect(path).toBe('/api/jobs');
      expect(init?.body).toMatchObject({ url, formatIds: ['subtitle'], subs: true, subLang: 'ai-zh' });
      return { status: 202, data: { ok: true, job: { id: 'ab', status: 'queued' } } };
    } });
    expect(JSON.parse(get.result.content[0].text).job_id).toBe('ab');
  });

  test('get 透传多语言与多格式字幕参数，拒绝非 B 站或非法格式，jobs 摘要保留逐轨状态', async () => {
    const url = 'https://www.bilibili.com/video/BV15E411p7Da/?p=1';
    const multi = await handleRpc({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'get', arguments: { url, format_id: 'subtitle', sub_langs: ['zh-CN', 'en-US'], sub_formats: ['srt', 'txt', 'json'] } },
    }, { call: async (path, init) => {
      expect(path).toBe('/api/jobs');
      expect(init?.body).toMatchObject({
        url, formatIds: ['subtitle'], subs: true, subLangs: ['zh-CN', 'en-US'], subFormats: ['srt', 'txt', 'json'],
      });
      return { status: 202, data: { ok: true, job: { id: 'cd', status: 'queued' } } };
    } });
    expect(JSON.parse(multi.result.content[0].text).job_id).toBe('cd');

    const single = await handleRpc({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'get', arguments: { url, format_id: 'subtitle', sub_langs: ['zh-CN'], sub_formats: ['srt'] } },
    }, { call: async (_path, init) => {
      expect((init?.body as any).subLang).toBe('zh-CN');
      expect((init?.body as any).subLangs).toBeUndefined();
      expect((init?.body as any).subFormats).toBeUndefined();
      return { status: 202, data: { ok: true, job: { id: 'ef', status: 'queued' } } };
    } });
    expect(JSON.parse(single.result.content[0].text).job_id).toBe('ef');

    const nonBili = await handleRpc({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'get', arguments: { url: 'https://www.douyin.com/video/123456789012345', sub_langs: ['zh-CN'] } },
    }, { call: okCall({}) });
    expect(nonBili.result.isError).toBe(true);
    expect(nonBili.result.content[0].text).toContain('bad_input');

    const badFmt = await handleRpc({
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'get', arguments: { url, format_id: 'subtitle', sub_formats: ['vtt'] } },
    }, { call: okCall({}) });
    expect(badFmt.result.isError).toBe(true);

    const job = {
      id: 'ab', status: 'done', formatId: 'subtitle', subLangs: ['zh-CN', 'en-US'], subFormats: ['srt', 'json'],
      subtitles: [{ cid: 111, lang: 'zh-CN', format: 'srt', status: 'saved', path: 'a.srt', count: 1, reason: null }],
    };
    const jobRes = await handleRpc(
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'jobs', arguments: { id: 'ab' } } },
      { call: okCall({ ok: true, job }) },
    );
    expect(JSON.parse(jobRes.result.content[0].text)).toMatchObject({
      subLangs: ['zh-CN', 'en-US'], subFormats: ['srt', 'json'], subtitles: job.subtitles,
    });
  });

  test('probe 只留有用字段（整份结果几 KB，塞进上下文就浪费）', async () => {
    const res = await handleRpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'probe', arguments: { url: 'u' } } },
      { call: okCall(probeData) },
    );
    const payload = JSON.parse(res.result.content[0].text);
    expect(payload.title).toBe('标题');
    expect(payload.formats.map((f: any) => f.id)).toEqual(['bili-1920', 'audio']);
    expect(payload.formats[1].available).toBe(false);
    // 不该把整份 ProbeResult 原样丢出去
    expect(payload.schema).toBeUndefined();
    expect(res.result.isError).toBeUndefined();
  });

  test('接口报错时 isError=true，并保留 code 与下一步', async () => {
    const res = await handleRpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'probe', arguments: { url: 'u' } } },
      { call: async () => ({ status: 400, data: { ok: false, error: { code: 'bad_input', message: '认不出', next_action: '给完整链接' } } }) },
    );
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toContain('bad_input');
    expect(res.result.content[0].text).toContain('给完整链接');
  });

  test('get 不等待时返回实际复用的任务 ID，并提示用 jobs 查', async () => {
    const res = await handleRpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get', arguments: { url: 'u' } } },
      { call: okCall({ ok: true, job: { id: 'abc', status: 'queued' }, reused: ['abc'] }) },
    );
    const payload = JSON.parse(res.result.content[0].text);
    expect(payload).toMatchObject({ id: 'abc', job_id: 'abc', reused: true });
    expect(payload.hint).toContain('jobs');
  });

  test('get + wait_ms：完成回路径，失败回 isError，超时不假装成功', async () => {
    const done = await handleRpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get', arguments: { url: 'u', wait_ms: 1000 } } },
      {
        call: okCall({ ok: true, job: { id: 'j1', status: 'queued' } }),
        waitForJob: async () => ({ id: 'j1', status: 'done', percent: 100, bytes: 9, path: 'C:/x.mp4' }),
      },
    );
    const donePayload = JSON.parse(done.result.content[0].text);
    expect(donePayload.path).toBe('C:/x.mp4');
    expect(donePayload.job_id).toBe('j1');
    expect(done.result.isError).toBeUndefined();

    const failed = await handleRpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get', arguments: { url: 'u', wait_ms: 1000 } } },
      {
        call: okCall({ ok: true, job: { id: 'j2', status: 'queued' } }),
        waitForJob: async () => ({ id: 'j2', status: 'failed', error: { code: 'filtered', message: '需要付费' } }),
      },
    );
    expect(failed.result.isError).toBe(true);
    expect(JSON.parse(failed.result.content[0].text)).toMatchObject({
      job_id: 'j2', status: 'failed', error: { code: 'filtered', message: '需要付费' },
    });

    const timeout = await handleRpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get', arguments: { url: 'u', wait_ms: 10 } } },
      {
        call: okCall({ ok: true, job: { id: 'j3', status: 'running' } }),
        waitForJob: async () => ({ id: 'j3', status: 'running', percent: 42 }),
      },
    );
    const timeoutPayload = JSON.parse(timeout.result.content[0].text);
    expect(timeout.result.isError).toBeUndefined();
    expect(timeoutPayload.job_id).toBe('j3');
    expect(timeoutPayload.hint).toContain('jobs');
  });

  test('album 与 jobs 的摘要只留模型要用的字段', async () => {
    const album = await handleRpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'album', arguments: { url: 'u' } } },
      { call: okCall({ ok: true, album: { title: '专辑', kind: 'album', total: 12 }, offset: 0, hasMore: true, nextOffset: 20, tracks: [{ id: 'h', title: 't', author: 'a', url: 'u' }] }) },
    );
    const albumPayload = JSON.parse(album.result.content[0].text);
    expect(albumPayload.nextOffset).toBe(20);
    expect(albumPayload.tracks[0]).toEqual({ id: 'h', title: 't', author: 'a', url: 'u' });

    const jobs = await handleRpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'jobs', arguments: {} } },
      { call: okCall({ ok: true, jobs: [{ id: 'a', status: 'done', percent: 100, bytes: 1, path: 'p', extra: 'x' }] }) },
    );
    const jobsPayload = JSON.parse(jobs.result.content[0].text);
    expect(jobsPayload.count).toBe(1);
    expect(jobsPayload.recent[0].extra).toBeUndefined();
  });

  test('B站合集按页查询，页中偏移不重复条目，末页保留失效状态', async () => {
    const url = 'https://space.bilibili.com/123/channel/collectiondetail?sid=456';
    const result = await handleRpc(
      { id: 1, method: 'tools/call', params: { name: 'album', arguments: { url, offset: 21 } } },
      { call: async (path, init) => {
        expect(path).toBe('/api/collection');
        expect(init?.body).toEqual({ url, page: 2 });
        return { status: 200, data: {
          ok: true, kind: 'season', title: '合集', total: 22, page: 2, pageSize: 20, hasMore: false,
          items: [{ bvid: 'already-seen' }, { bvid: '', state: 'gone', title: '已失效', url: '' }],
        } };
      } },
    );
    expect(JSON.parse(result.result.content[0].text)).toMatchObject({
      kind: 'season', offset: 21, nextOffset: null, tracks: [{ state: 'gone', title: '已失效' }],
    });
  });

  test('推荐音质的请求档位可为空，等待和查询都返回实际选档，旧记录保留未知', async () => {
    const actualFormat = { id: 'standard', label: '标准 128K', ext: 'mp3', bitrate: 128000 };
    const artifacts = [{ kind: 'audio', status: 'saved', path: 'song.mp3', actualFormat: 'standard' }];
    const job = { id: 'song', status: 'done', formatId: '', actualFormat, artifacts };
    const get = await handleRpc(
      { id: 1, method: 'tools/call', params: { name: 'get', arguments: { url: 'u', wait_ms: 500 } } },
      { call: okCall({ ok: true, job }), waitForJob: async () => job },
    );
    expect(JSON.parse(get.result.content[0].text)).toMatchObject({ formatId: '', actualFormat, artifacts });
    const jobs = await handleRpc(
      { id: 2, method: 'tools/call', params: { name: 'jobs', arguments: {} } },
      { call: okCall({ ok: true, jobs: [job, { id: 'old', status: 'done', formatId: 'lossless' }] }) },
    );
    expect(JSON.parse(jobs.result.content[0].text).recent).toMatchObject([
      { actualFormat, artifacts }, { actualFormat: null, artifacts: null },
    ]);
  });

  test('主文件成功但字幕缺失，等待和稍后查询都能看到原因', async () => {
    const job = { id: 'abc', status: 'done', skipped: false, path: 'video.mp4',
      srt: null, srtCount: 0, srtStatus: 'no_tracks', srtCid: 111,
      srtReason: '没有字幕轨', warnings: ['没有可用字幕'] };
    for (const [name, args] of [['get', { url: 'u', subs: true, wait_ms: 500 }], ['jobs', { id: job.id }]]) {
      const res = await handleRpc(
        { id: 1, method: 'tools/call', params: { name, arguments: args } },
        { call: okCall({ ok: true, job }), waitForJob: async () => job },
      );
      expect(JSON.parse(res.result.content[0].text)).toMatchObject(job);
    }
  });

  test('商城任务主路径为视频时仍能逐张取图；旧记录的图片数量保持未知', async () => {
    const files = { imageFiles: ['images/01.webp'], detailImageFiles: ['detail/01.jpg'], imageBytes: 1234 };
    const query = async (extra: object) => {
      const response = await handleRpc(
        { id: 1, method: 'tools/call', params: { name: 'jobs', arguments: { id: 'abc' } } },
        { call: okCall({ ok: true, job: { id: 'abc', status: 'done', path: 'video.mp4', bytes: 2345, ...extra } }) },
      );
      return JSON.parse(response.result.content[0].text);
    };
    expect(await query(files)).toMatchObject({ ...files, bytes: 2345 });
    expect((await query({})).imageFiles).toBeUndefined();
  });

  test('只取网易云歌词时传递翻译选项并返回两个实际文件', async () => {
    const lyricsFiles = ['song.lrc', 'song.zh.lrc'];
    const res = await handleRpc(
      { id: 1, method: 'tools/call', params: { name: 'get', arguments: {
        url: 'https://music.163.com/song?id=42', lyrics_only: true, lyrics_translate: true, wait_ms: 500,
      } } },
      {
        call: async (_, init) => {
          expect(init?.body).toMatchObject({ lyricsOnly: true, lyricsTranslate: true });
          return { status: 202, data: { ok: true, job: { id: 'abc' } } };
        },
        waitForJob: async () => ({ id: 'abc', status: 'done', path: lyricsFiles[0], lyricsFiles }),
      },
    );
    expect(JSON.parse(res.result.content[0].text).lyricsFiles).toEqual(lyricsFiles);
  });

  test('取消是终态，不能提示继续等', async () => {
    const res = await handleRpc(
      { id: 1, method: 'tools/call', params: { name: 'get', arguments: { url: 'u', wait_ms: 100 } } },
      { call: okCall({ ok: true, job: { id: 'abc' } }), waitForJob: async () => ({ status: 'cancelled' }) },
    );
    expect(res.result.isError).toBe(true);
    expect(JSON.parse(res.result.content[0].text)).toMatchObject({
      job_id: 'abc', status: 'cancelled', error: { code: 'cancelled' },
    });
  });

  test('未知工具名明确报错，而不是静默回空', async () => {
    const res = await handleRpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'nope', arguments: {} } },
      { call: okCall({ ok: true }) },
    );
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toContain('unknown_tool');
  });

  test('调用抛异常时包成 isError，不炸掉整条连接', async () => {
    const res = await handleRpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'probe', arguments: { url: 'u' } } },
      { call: async () => { throw new Error('连接被拒绝'); } },
    );
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toContain('连接被拒绝');
  });
});

describe('MCP 任务控制', () => {
  const invoke = async (args: object, call: RpcDeps['call']) => {
    const response = await handleRpc({ id: 1, method: 'tools/call', params: { name: 'jobs', arguments: args } }, { call });
    return { isError: response.result.isError, payload: JSON.parse(response.result.content[0].text) };
  };

  test('查询兼容旧参数，取消保留真实状态，重试跟踪实际返回的 ID', async () => {
    const requests: string[] = [];
    const call: RpcDeps['call'] = async (path, init) => {
      requests.push(`${init?.method || 'GET'} ${path}`);
      const job = { id: 'ab', status: 'failed' };
      if (path.endsWith('/retry')) return { status: 202, data: { ok: true, reused: true, job: { id: 'cd', status: 'queued' } } };
      if (path.endsWith('/cancel')) return { status: 200, data: { ok: true, job: { id: 'ab', status: 'running', cancelRequested: true } } };
      return { status: 200, data: { ok: true, job, jobs: [job] } };
    };
    expect(await invoke({}, call)).toEqual(await invoke({ action: 'list' }, call));
    const lookup = await invoke({ action: 'get', id: 'ab' }, call);
    expect(lookup).toEqual(await invoke({ id: 'ab' }, call));
    expect(lookup.isError).toBeUndefined();
    expect(lookup.payload).toMatchObject({ job_id: 'ab', status: 'failed' });
    expect((await invoke({ action: 'cancel', id: 'ab' }, call)).payload).toMatchObject({
      job_id: 'ab', status: 'running', cancelRequested: true,
    });
    expect((await invoke({ action: 'retry', id: 'ab' }, call)).payload).toMatchObject({
      id: 'cd', job_id: 'cd', previous_job_id: 'ab', reused: true, status: 'queued',
    });
    expect(requests).toEqual([
      'GET /api/jobs', 'GET /api/jobs', 'GET /api/jobs/ab', 'GET /api/jobs/ab',
      'POST /api/jobs/ab/cancel', 'POST /api/jobs/ab/retry',
    ]);
  });

  test('无效动作和缺失 ID 在发请求前拒绝，服务端错误带回任务 ID', async () => {
    let calls = 0;
    const error = { code: 'bad_input', message: '任务尚未结束', next_action: '稍后重试' };
    const call = async () => { calls++; return { status: 400, data: { ok: false, error } }; };
    for (const args of [{ action: 'get' }, { action: 'cancel' }, { action: 'retry', id: ' ' },
      { action: 'list', id: 'ab' }, { action: 'delete', id: 'ab' }, { id: 1 }]) {
      expect(await invoke(args, call)).toMatchObject({ isError: true, payload: { error: { code: 'bad_input' } } });
    }
    expect(calls).toBe(0);
    expect(await invoke({ action: 'retry', id: 'ab' }, call)).toMatchObject({
      isError: true, payload: { job_id: 'ab', error },
    });
  });

  test('受理后的轮询失败仍可用原任务 ID 继续查', async () => {
    const error = { code: 'not_found', message: '任务不存在', next_action: '检查任务历史' };
    const response = await handleRpc({
      id: 1, method: 'tools/call', params: { name: 'get', arguments: { url: 'u', wait_ms: 500 } },
    }, {
      call: async (path) => path === '/api/jobs'
        ? { status: 202, data: { ok: true, job: { id: 'ab', status: 'queued' } } }
        : { status: 404, data: { ok: false, error } },
    });
    expect(response.result.isError).toBe(true);
    expect(JSON.parse(response.result.content[0].text)).toMatchObject({ job_id: 'ab', error });
  });
});

describe('摘要函数', () => {
  test('summarizeProbe 保住推荐档与失败原因的距离', () => {
    const s = summarizeProbe({
      ok: true, platform: 'qq', media: { title: 't' },
      formats: [{ id: 'a', recommended: true, available: true }, { id: 'b', available: false, reason: 'result=104003' }],
    });
    expect(s.formats[0].recommended).toBe(true);
    expect(s.formats[1].available).toBe(false);
    expect(s.formats[1].reason).toBe('result=104003');
  });

  test('summarizeJob / summarizeAlbum 对缺字段不炸', () => {
    expect(summarizeJob(null)).toBeNull();
    expect(summarizeAlbum({})).toMatchObject({ ok: false, tracks: [] });
  });

  test('search 透传关键词、页码、平台分组，全部失败保留每站错误', async () => {
    expect(TOOLS.find(t => t.name === 'search')?.inputSchema.required).toEqual(['query']);
    const args = { query: '歌手 live', page: 2, pageSize: 3, platform: 'qq' };
    const msg = { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'search', arguments: args } };
    for (const ok of [true, false]) {
      const data = { ok, groups: [{ platform: 'qq', error: ok ? null : { code: 'network' } }] };
      const reply = await handleRpc(msg, { call: async (path, init) => {
        expect(path).toBe('/api/search');
        expect(init).toEqual({ method: 'POST', body: args });
        return { status: ok ? 200 : 502, data };
      } });
      expect(!!reply.result.isError).toBe(!ok);
      expect(JSON.parse(reply.result.content[0].text)).toEqual(data);
    }
  });
});

describe('HTTP 客户端与后端复用', () => {
  test('httpCaller 带 token 头、序列化 body、解析 JSON', async () => {
    const original = globalThis.fetch;
    const seen: any = {};
    globalThis.fetch = (async (url: any, init: any) => {
      seen.url = String(url);
      seen.init = init;
      return new Response(JSON.stringify({ ok: true }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    try {
      const call = httpCaller('http://127.0.0.1:1', 'tok');
      const res = await call('/api/probe', { method: 'POST', body: { url: 'u' } });
      expect(res.status).toBe(200);
      expect(res.data.ok).toBe(true);
      expect(seen.url).toBe('http://127.0.0.1:1/api/probe');
      expect(seen.init.headers['x-vdl-token']).toBe('tok');
      expect(seen.init.body).toBe('{"url":"u"}');
    } finally { globalThis.fetch = original; }
  });

  test('设了 VDACC_TOKEN 就复用已开实例，不再内嵌一个', async () => {
    const saved = { base: process.env.VDACC_BASE_URL, token: process.env.VDACC_TOKEN };
    process.env.VDACC_TOKEN = 't1';
    process.env.VDACC_BASE_URL = 'http://127.0.0.1:9999/';
    try {
      const backend = await ensureBackend();
      expect(backend.base).toBe('http://127.0.0.1:9999');   // 末尾斜杠被去掉
      expect(backend.token).toBe('t1');
      backend.stop();   // 不拥有进程，stop 应当是空操作
    } finally {
      if (saved.token === undefined) delete process.env.VDACC_TOKEN;
      else process.env.VDACC_TOKEN = saved.token;
      if (saved.base === undefined) delete process.env.VDACC_BASE_URL;
      else process.env.VDACC_BASE_URL = saved.base;
    }
  });

  test('silenceStdout 把日志改道到 stderr，且能还原', () => {
    const original = console.log;
    const writes: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (chunk: any) => { writes.push(String(chunk)); return true; };
    const restore = silenceStdout();
    try {
      console.log('不该进 stdout');
      expect(console.log).not.toBe(original);
      expect(writes.join('')).toContain('不该进 stdout');
    } finally {
      restore();
      (process.stderr as any).write = realWrite;
    }
    expect(console.log).toBe(original);
  });

  test('makeWaiter 轮询到终态就返回，超时则把当前快照交回去', async () => {
    let polled = 0;
    const done = makeWaiter({
      call: async () => {
        polled += 1;
        return { status: 200, data: { ok: true, job: { id: 'j', status: polled >= 2 ? 'done' : 'running' } } };
      },
    });
    expect((await done('j', 5000)).status).toBe('done');
    expect(polled).toBe(2);

    const timeout = makeWaiter({
      call: async () => ({ status: 200, data: { ok: true, job: { id: 'k', status: 'running' } } }),
    });
    const partial = await timeout('k', 0);
    expect(partial.status).toBe('running');   // 不假装完成

    let bPolled = 0;
    const bDone = makeBatchWaiter({
      call: async (path) => {
        expect(path).toBe('/api/batches/b_1?limit=2');
        bPolled += 1;
        return { status: 200, data: { ok: true, batch: { id: 'b_1', status: bPolled >= 2 ? 'done' : 'running' } } };
      },
    });
    expect((await bDone('b_1', 5000, '?limit=2')).status).toBe('done');
  });

  test('MCP batch 工具支持 preview/submit/list/get/cancel/retry 与错误隔离', async () => {
    const call = async (path: string, init?: { method?: string; body?: unknown }) => {
      if (path === '/api/batches/preview') {
        expect(init?.body).toMatchObject({ url: 'https://www.bilibili.com/video/BV1x', partRange: '1-3', offset: 0, limit: 20 });
        return { status: 200, data: { ok: true, kind: 'parts', total: 45, selectedTotal: 3, items: [] } };
      }
      if (path === '/api/batches' && init?.method === 'POST') {
        expect(init.body).toMatchObject({ formatId: 'subtitle', subLangs: ['zh-CN', 'en-US'], subFormats: ['srt', 'json'], windowSize: 4 });
        return { status: 202, data: { ok: true, batch: { id: 'b_abcd1234', status: 'running', counts: { total: 3, pending: 3, running: 0, done: 0, failed: 0, cancelled: 0 } } } };
      }
      if (path === '/api/batches') {
        return { status: 200, data: { ok: true, batches: [{ id: 'b_abcd1234', status: 'done', title: 'T', counts: { total: 3, done: 3 } }] } };
      }
      if (path.startsWith('/api/batches/b_abcd1234?')) {
        expect(path).toBe('/api/batches/b_abcd1234?offset=1&limit=1&status=failed');
        return { status: 200, data: { ok: true, batch: { id: 'b_abcd1234', status: 'partial', itemsTotal: 1, offset: 1, limit: 1, hasMore: false, nextOffset: null, items: [{ index: 2, name: 'P2', url: 'u', status: 'failed' }] } } };
      }
      if (path === '/api/batches/b_abcd1234/cancel') {
        return { status: 200, data: { ok: true, batch: { id: 'b_abcd1234', status: 'cancelled' } } };
      }
      if (path === '/api/batches/b_abcd1234/retry') {
        expect(init?.body).toEqual({ mode: 'missing' });
        return { status: 202, data: { ok: true, retried: 1, batch: { id: 'b_abcd1234', status: 'running' } } };
      }
      throw new Error(`unexpected path ${path}`);
    };

    const previewRes = await handleRpc({
      jsonrpc: '2.0', id: 10, method: 'tools/call',
      params: { name: 'batch', arguments: { action: 'preview', url: 'https://www.bilibili.com/video/BV1x', part_range: '1-3', offset: 0, limit: 20 } },
    }, { call });
    expect(previewRes.result.isError).toBeUndefined();
    expect(JSON.parse(previewRes.result.content[0].text).total).toBe(45);

    const submitWait = await handleRpc({
      jsonrpc: '2.0', id: 11, method: 'tools/call',
      params: {
        name: 'batch',
        arguments: {
          action: 'submit', url: 'https://www.bilibili.com/video/BV1x', part_range: '1-3',
          format_id: 'subtitle', sub_langs: ['zh-CN', 'en-US'], sub_formats: ['srt', 'json'], window_size: 4, wait_ms: 1000,
        },
      },
    }, { call, waitForBatch: async () => ({ id: 'b_abcd1234', status: 'done', title: 'T', counts: { total: 3, done: 3 }, items: [] }) });
    expect(submitWait.result.isError).toBeUndefined();
    expect(JSON.parse(submitWait.result.content[0].text)).toMatchObject({ batch_id: 'b_abcd1234', status: 'done' });

    const submitFail = await handleRpc({
      jsonrpc: '2.0', id: 12, method: 'tools/call',
      params: { name: 'batch', arguments: { action: 'submit', urls: ['https://a.com/1'], wait_ms: 1000 } },
    }, { call, waitForBatch: async () => ({ id: 'b_abcd1234', status: 'failed', counts: { total: 1, failed: 1 }, items: [] }) });
    expect(submitFail.result.isError).toBe(true);

    const listRes = await handleRpc({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'batch', arguments: {} } }, { call });
    expect(JSON.parse(listRes.result.content[0].text)).toMatchObject({ count: 1, recent: [{ batch_id: 'b_abcd1234' }] });

    const getRes = await handleRpc({
      jsonrpc: '2.0', id: 14, method: 'tools/call',
      params: { name: 'batch', arguments: { action: 'get', id: 'b_abcd1234', offset: 1, limit: 1, status: 'failed' } },
    }, { call });
    expect(JSON.parse(getRes.result.content[0].text).items[0].index).toBe(2);

    const cancelRes = await handleRpc({ jsonrpc: '2.0', id: 15, method: 'tools/call', params: { name: 'batch', arguments: { action: 'cancel', id: 'b_abcd1234' } } }, { call });
    expect(JSON.parse(cancelRes.result.content[0].text).status).toBe('cancelled');

    const retryRes = await handleRpc({ jsonrpc: '2.0', id: 16, method: 'tools/call', params: { name: 'batch', arguments: { action: 'retry', id: 'b_abcd1234', mode: 'missing' } } }, { call });
    expect(JSON.parse(retryRes.result.content[0].text)).toMatchObject({ batch_id: 'b_abcd1234', retried: 1 });

    const badId = await handleRpc({ jsonrpc: '2.0', id: 17, method: 'tools/call', params: { name: 'batch', arguments: { action: 'get', id: 'bad' } } }, { call });
    expect(badId.result.isError).toBe(true);
    expect(summarizeBatch(null)).toBeNull();
  });

  test('MCP read 工具拒绝直接路径并透传歧义列表与分页正文', async () => {
    const blocked = await handleRpc({
      jsonrpc: '2.0', id: 20, method: 'tools/call',
      params: { name: 'read', arguments: { path: 'C:\\Windows\\win.ini' } },
    }, { call: async () => { throw new Error('should not call'); } });
    expect(blocked.result.isError).toBe(true);
    expect(JSON.parse(blocked.result.content[0].text).error.code).toBe('bad_input');

    const ambig = await handleRpc({
      jsonrpc: '2.0', id: 21, method: 'tools/call',
      params: { name: 'read', arguments: { batch_id: 'b_11', item_index: 1 } },
    }, {
      call: async (path, init) => {
        expect(path).toBe('/api/artifacts/read');
        expect(init?.body).toEqual({ batchId: 'b_11', itemIndex: 1 });
        return { status: 409, data: { ok: false, error: { code: 'ambiguous_artifact', message: '多个' }, available: [{ artifactIndex: 0 }] } };
      },
    });
    expect(ambig.result.isError).toBe(true);
    expect(JSON.parse(ambig.result.content[0].text)).toMatchObject({ error: { code: 'ambiguous_artifact' }, available: [{ artifactIndex: 0 }] });

    const okRead = await handleRpc({
      jsonrpc: '2.0', id: 22, method: 'tools/call',
      params: { name: 'read', arguments: { source_id: 'BV1x', cid: 111, language: 'zh-CN', subtitle_format: 'json', cursor: 0, limit: 5 } },
    }, {
      call: async (path, init) => {
        expect(path).toBe('/api/artifacts/read');
        expect(init?.body).toEqual({ sourceId: 'BV1x', cid: 111, language: 'zh-CN', subtitleFormat: 'json', cursor: 0, limit: 5 });
        return { status: 200, data: { ok: true, mode: 'cues', total: 74, count: 5, cues: [] } };
      },
    });
    expect(okRead.result.isError).toBeUndefined();
    expect(JSON.parse(okRead.result.content[0].text)).toMatchObject({ ok: true, mode: 'cues', total: 74 });
  });

  test('MCP clip 工具拒绝直接路径，透传参数并将后端错误转为 isError', async () => {
    const blocked = await handleRpc({
      jsonrpc: '2.0', id: 30, method: 'tools/call',
      params: { name: 'clip', arguments: { path: 'C:\\Windows\\win.ini', from_ms: 0, to_ms: 1000 } },
    }, { call: async () => { throw new Error('should not call'); } });
    expect(blocked.result.isError).toBe(true);
    expect(JSON.parse(blocked.result.content[0].text).error.code).toBe('bad_input');

    const okClip = await handleRpc({
      jsonrpc: '2.0', id: 31, method: 'tools/call',
      params: { name: 'clip', arguments: { source_id: 'BV1x', mode: 'frames', start: '00:01', end: '00:04', count: 3, format: 'jpg' } },
    }, {
      call: async (path, init) => {
        expect(path).toBe('/api/clip');
        expect(init?.body).toEqual({ source_id: 'BV1x', mode: 'frames', start: '00:01', end: '00:04', count: 3, format: 'jpg' });
        return { status: 200, data: { schema: 2, ok: true, mode: 'frames', path: 'out/_clips/a_f01.jpg', artifacts: [{ kind: 'frame', index: 1 }] } };
      },
    });
    expect(okClip.result.isError).toBeUndefined();
    expect(JSON.parse(okClip.result.content[0].text)).toMatchObject({ ok: true, mode: 'frames' });

    const failClip = await handleRpc({
      jsonrpc: '2.0', id: 32, method: 'tools/call',
      params: { name: 'clip', arguments: { source_id: 'BV1missing', from_ms: 0, to_ms: 1000 } },
    }, {
      call: async () => ({ status: 404, data: { ok: false, error: { code: 'not_found', message: '未找到可切片的已保存音视频产物' } } }),
    });
    expect(failClip.result.isError).toBe(true);
    expect(JSON.parse(failClip.result.content[0].text).error.code).toBe('not_found');
  });

  test('MCP watchlist 工具支持 CRUD / preview / sync 并将失败转为 isError', async () => {
    const call = async (path: string, init?: { method?: string; body?: unknown }) => {
      if (path === '/api/watchlist' && !init?.method) return { status: 200, data: { ok: true, items: [{ id: 'w1' }] } };
      if (path === '/api/watchlist' && init?.method === 'POST') return { status: 201, data: { ok: true, item: { id: 'w2' }, items: [{ id: 'w1' }, { id: 'w2' }] } };
      if (path === '/api/watchlist/w2' && init?.method === 'PATCH') return { status: 200, data: { ok: true, item: { id: 'w2', enabled: false }, items: [{ id: 'w1' }, { id: 'w2' }] } };
      if (path === '/api/watchlist/w2' && init?.method === 'DELETE') return { status: 200, data: { ok: true, removed: true, items: [{ id: 'w1' }] } };
      if (path === '/api/watchlist/sync') {
        const body = init?.body as Record<string, unknown>;
        if (body.id === 'fail') return { status: 200, data: { ok: false, checked: 1, failed: 1, items: [{ id: 'fail', ok: false, error: { code: 'network', message: 'boom' } }] } };
        return { status: 200, data: { ok: true, preview: body.preview, upToDate: true, checked: 1, items: [] } };
      }
      return { status: 404, data: { ok: false, error: { code: 'not_found', message: 'nope' } } };
    };

    const listRes = await handleRpc({ jsonrpc: '2.0', id: 40, method: 'tools/call', params: { name: 'watchlist', arguments: {} } }, { call });
    expect(JSON.parse(listRes.result.content[0].text)).toMatchObject({ count: 1 });

    const addRes = await handleRpc({
      jsonrpc: '2.0', id: 41, method: 'tools/call',
      params: { name: 'watchlist', arguments: { action: 'add', url: 'https://music.163.com/#/playlist?id=1', interval_min: 60 } },
    }, { call });
    expect(JSON.parse(addRes.result.content[0].text)).toMatchObject({ item: { id: 'w2' }, count: 2 });

    const updRes = await handleRpc({
      jsonrpc: '2.0', id: 42, method: 'tools/call',
      params: { name: 'watchlist', arguments: { action: 'update', id: 'w2', enabled: false } },
    }, { call });
    expect(JSON.parse(updRes.result.content[0].text).item.enabled).toBe(false);

    const pvRes = await handleRpc({
      jsonrpc: '2.0', id: 43, method: 'tools/call',
      params: { name: 'watchlist', arguments: { action: 'preview', due_only: true } },
    }, { call });
    expect(JSON.parse(pvRes.result.content[0].text)).toMatchObject({ preview: true, upToDate: true });

    const errRes = await handleRpc({
      jsonrpc: '2.0', id: 44, method: 'tools/call',
      params: { name: 'watchlist', arguments: { action: 'sync', id: 'fail' } },
    }, { call });
    expect(errRes.result.isError).toBe(true);

    const rmRes = await handleRpc({
      jsonrpc: '2.0', id: 45, method: 'tools/call',
      params: { name: 'watchlist', arguments: { action: 'remove', id: 'w2' } },
    }, { call });
    expect(JSON.parse(rmRes.result.content[0].text)).toMatchObject({ removed: true, count: 1 });
  });

  test('MCP bilingual 工具与 Resources 模板/列表/读取及 URI 校验', async () => {
    const blocked = await handleRpc({
      jsonrpc: '2.0', id: 50, method: 'tools/call',
      params: { name: 'bilingual', arguments: { path: 'C:\\Windows\\win.ini' } },
    }, { call: async () => { throw new Error('should not call'); } });
    expect(blocked.result.isError).toBe(true);
    expect(JSON.parse(blocked.result.content[0].text).error.code).toBe('bad_input');

    const okBi = await handleRpc({
      jsonrpc: '2.0', id: 51, method: 'tools/call',
      params: { name: 'bilingual', arguments: { source_id: 'BV1x', primary_lang: 'zh-CN', secondary_lang: 'en-US', formats: ['srt', 'ass'] } },
    }, {
      call: async (path, init) => {
        expect(path).toBe('/api/subtitles/bilingual');
        expect(init?.body).toEqual({ source_id: 'BV1x', primary_lang: 'zh-CN', secondary_lang: 'en-US', formats: ['srt', 'ass'] });
        return { status: 200, data: { schema: 2, ok: true, primaryLang: 'zh-CN', secondaryLang: 'en-US', artifacts: [] } };
      },
    });
    expect(okBi.result.isError).toBeUndefined();

    const blockedMdPath = await handleRpc({
      jsonrpc: '2.0', id: 54, method: 'tools/call',
      params: { name: 'export_markdown', arguments: { path: 'C:\\Windows\\win.ini' } },
    }, { call: async () => { throw new Error('should not call'); } });
    expect(blockedMdPath.result.isError).toBe(true);
    expect(JSON.parse(blockedMdPath.result.content[0].text).error.code).toBe('bad_input');

    const blockedMdDir = await handleRpc({
      jsonrpc: '2.0', id: 55, method: 'tools/call',
      params: { name: 'export_markdown', arguments: { source_id: 'BV1x', export_dir: 'C:\\temp' } },
    }, { call: async () => { throw new Error('should not call'); } });
    expect(blockedMdDir.result.isError).toBe(true);
    expect(JSON.parse(blockedMdDir.result.content[0].text).error.code).toBe('bad_input');

    const okMd = await handleRpc({
      jsonrpc: '2.0', id: 56, method: 'tools/call',
      params: { name: 'export_markdown', arguments: { source_id: 'BV1x', style: 'obsidian', include_timestamps: false } },
    }, {
      call: async (path, init) => {
        expect(path).toBe('/api/export/markdown');
        expect(init?.body).toEqual({ source_id: 'BV1x', style: 'obsidian', include_timestamps: false });
        return { status: 200, data: { schema: 2, ok: true, style: 'obsidian', markdownPath: 'x/index.md', artifacts: [] } };
      },
    });
    expect(okMd.result.isError).toBeUndefined();

    const uri = buildResourceUri({ platform: 'bilibili', sourceId: 'BV1x', cid: 123, kind: 'subtitle', ext: 'srt', language: 'zh-CN' });
    expect(parseResourceUri(uri)).toEqual({ platform: 'bilibili', sourceId: 'BV1x', cid: 123, kind: 'subtitle', ext: 'srt', language: 'zh-CN' });
    expect(parseResourceUri('vdacc://artifact/bilibili/..%2Fevil/0/subtitle/srt')).toBeNull();
    expect(parseResourceUri('file:///etc/passwd')).toBeNull();

    const tpl = await handleRpc({ jsonrpc: '2.0', id: 52, method: 'resources/templates/list' }, { call: okCall({}) });
    expect(tpl.result.resourceTemplates.length).toBe(1);

    const listed = await handleRpc({ jsonrpc: '2.0', id: 53, method: 'resources/list' }, {
      call: async () => ({
        status: 200,
        data: {
          ok: true,
          items: [{
            platform: 'bilibili', sourceId: 'BV1x', cid: 123, title: '演示',
            artifacts: [{ kind: 'subtitle', language: 'zh-CN', ext: 'srt', readable: true }],
          }],
        },
      }),
    });
    expect(listed.result.resources[0].uri).toBe(uri);

    const readOk = await handleRpc({ jsonrpc: '2.0', id: 54, method: 'resources/read', params: { uri } }, {
      call: async (path, init) => {
        expect(path).toBe('/api/artifacts/read');
        expect(init?.body).toMatchObject({ platform: 'bilibili', sourceId: 'BV1x', cid: 123, kind: 'subtitle', language: 'zh-CN', subtitleFormat: 'srt', raw: true });
        return { status: 200, data: { ok: true, text: 'hello' } };
      },
    });
    expect(readOk.result.contents[0].text).toBe('hello');

    const bad = await handleRpc({ jsonrpc: '2.0', id: 55, method: 'resources/read', params: { uri: 'http://example.com/a' } }, { call: okCall({}) });
    expect(bad.error.code).toBe(-32602);
  });
});
