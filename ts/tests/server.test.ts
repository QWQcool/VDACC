import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 18000 + Math.floor(Math.random() * 2000);
const TOKEN = 'test-token';
const TMP = mkdtempSync(join(tmpdir(), 'vdl-ts-test-'));
const BASE = `http://127.0.0.1:${PORT}`;
let proc: ReturnType<typeof Bun.spawn> | null = null;

async function waitUp() {
  for (let i = 0; i < 100; i += 1) {
    try {
      const res = await fetch(`${BASE}/api/health`, { headers: { 'X-VDL-Token': TOKEN } });
      if (res.ok) return;
    } catch {
      // 还没起来
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server 未在 10s 内启动');
}

beforeAll(async () => {
  mkdirSync(join(TMP, 'out'));
  mkdirSync(join(TMP, 'out-neighbor'));
  writeFileSync(join(TMP, 'out', 'inside.txt'), 'inside');
  writeFileSync(join(TMP, 'out-neighbor', 'outside.txt'), 'outside');
  writeFileSync(join(TMP, 'jobs.json'), JSON.stringify({ jobs: [
    { id: 'aabb', status: 'done', path: join(TMP, 'out', 'inside.txt'), createdAt: 1 },
    { id: 'ccdd', status: 'done', path: join(TMP, 'out-neighbor', 'outside.txt'), createdAt: 2 },
  ] }));
  proc = Bun.spawn([
    process.execPath,
    join(import.meta.dir, '..', 'src', 'server.ts'),
    '--port', String(PORT), '--token', TOKEN,
    '-o', join(TMP, 'out'),
  ], {
    cwd: join(import.meta.dir, '..'),
    env: {
      ...process.env, LOCALAPPDATA: join(TMP, 'user'), VDL_AUTH_DIR: join(TMP, 'auth'),
      VDL_STORE: join(TMP, 'jobs.json'), VDL_ALLOW_ORIGIN: '',
    },
    stdout: 'ignore', stderr: 'ignore',
  });
  await waitUp();
});

afterAll(async () => {
  try { proc?.kill(); } catch { /* ignore */ }
  await proc?.exited;
  rmSync(TMP, { recursive: true, force: true });
});

const authed = (path: string, init: RequestInit = {}) =>
  fetch(BASE + path, {
    ...init,
    headers: { 'X-VDL-Token': TOKEN, ...(init.headers || {}) },
  });

describe('服务端安全边界', () => {
  test('无 token 401', async () => {
    const res = await fetch(`${BASE}/api/health`);
    expect(res.status).toBe(401);
  });

  test('带 token 200', async () => {
    const res = await authed('/api/health');
    expect(res.status).toBe(200);
    const data = await res.json() as any;
    expect(data.ok).toBe(true);
    expect(data.version).toBe('4.7.0');
  });

  test('音乐搜索按能力开放，拒绝未授权请求和非法页码', async () => {
    const health = await (await authed('/api/health')).json() as any;
    expect(health.capabilities.musicSearch).toEqual(['netease', 'qq', 'kuwo', 'kugou']);
    expect(health.capabilities.library).toBe(true);
    expect(health.capabilities.watchlist).toBe(true);
    expect(health.capabilities.clip).toBe(true);
    expect(health.capabilities.bilingualSubtitles).toBe(true);
    expect(health.capabilities.markdownExport).toBe(true);
    expect(health.capabilities.mcpHttp).toBe(true);
    expect(health.capabilities.transcribe).toBe(false);
    const options = { method: 'POST', body: JSON.stringify({ query: '歌名', page: 0 }) };
    expect((await fetch(BASE + '/api/search', options)).status).toBe(401);
    const response = await authed('/api/search', options);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ ok: false, error: { code: 'bad_input' } });
  });

  test('伪造 Origin 403', async () => {
    const res = await authed('/api/probe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://evil.com' },
      body: JSON.stringify({ url: 'BV1j5nj68E48' }),
    });
    expect(res.status).toBe(403);
  });

  test('本机名前缀和错误端口也拒绝，同源正常放行', async () => {
    for (const origin of ['http://localhost.evil.invalid', 'http://127.0.0.1.evil.invalid',
      `http://127.0.0.1:${PORT + 1}`]) {
      expect((await authed('/api/health', { headers: { Origin: origin } })).status).toBe(403);
    }
    expect((await authed('/api/health', { headers: { Origin: BASE } })).status).toBe(200);
  });

  test('preview / files / reveal 均拒绝相邻前缀目录，正常文件可读', async () => {
    const outside = join(TMP, 'out-neighbor', 'outside.txt');
    expect((await authed('/api/preview?path=' + encodeURIComponent(outside))).status).toBe(403);
    expect((await authed('/api/files/ccdd')).status).toBe(403);
    expect((await authed('/api/reveal', { method: 'POST', body: JSON.stringify({ path: outside }) })).status).toBe(400);
    expect(await (await authed('/api/files/aabb')).text()).toBe('inside');
    expect(await (await authed('/api/preview?path=' + encodeURIComponent(join(TMP, 'out', 'inside.txt')))).text()).toBe('inside');
  });

  // 静态页/脚本/样式必须每次回源校验。缺了 no-cache 时浏览器按「Last-Modified 至今的 10%」
  // 做启发式缓存，症状是「代码已改好、服务也重启了，页面还是几天前的旧 JS」。
  test('页面与脚本声明 no-cache，图片等二进制资源保持默认', async () => {
    for (const path of ['/', '/vue/app.js', '/vue/style.css', '/vue/i18n.js']) {
      const res = await fetch(BASE + path);
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-cache');
    }
    const icon = await fetch(BASE + '/assets/icon-192.png');
    expect(icon.status).toBe(200);
    expect(icon.headers.get('cache-control')).toBeNull();
  });

  // 成品预览地址：界面不再自己拼 URL（手机壳里会拼成 file:///api/preview…）
  test('preview-url 给出可直接播放的地址，越界路径拒绝', async () => {
    const inside = join(TMP, 'out', 'inside.txt');
    const res = await authed('/api/preview-url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: inside }),
    });
    expect(res.status).toBe(200);
    const data = await res.json() as any;
    expect(data.ok).toBe(true);
    expect(String(data.url)).toStartWith('/api/preview?token=');
    // 地址里必须带 token，否则播放器拿不到字节
    expect(await (await fetch(BASE + data.url)).text()).toBe('inside');

    const outside = join(TMP, 'out-neighbor', 'outside.txt');
    const bad = await authed('/api/preview-url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: outside }),
    });
    expect(bad.status).toBe(400);
  });

  test('未知接口 404', async () => {
    const res = await authed('/api/nope');
    expect(res.status).toBe(404);
  });

  test('文件回传只认已完成任务', async () => {
    const res = await authed('/api/files/deadbeef');
    expect(res.status).toBe(404);
  });

  test('静态页无需 token', async () => {
    const res = await fetch(`${BASE}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type') || '').toContain('text/html');
  });

  test('Vue 页面可访问（目录自动补 index.html）', async () => {
    const res = await fetch(`${BASE}/vue/`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('vue.global.prod.js');
  });

  test('Vue 运行时本地托管', async () => {
    const res = await fetch(`${BASE}/vendor/vue.global.prod.js`);
    expect(res.status).toBe(200);
    expect(Number(res.headers.get('content-length') || 0)).toBeGreaterThan(100000);
  });
});

describe('设置', () => {
  test('GET 返回对象', async () => {
    const res = await authed('/api/settings');
    expect(res.status).toBe(200);
    const data = await res.json() as any;
    expect(typeof data.settings).toBe('object');
  });

  test('首次保存持久化，非法配置不改变运行中的值', async () => {
    const patch = (body: unknown) => authed('/api/settings', { method: 'PATCH', body: JSON.stringify(body) });
    const res = await patch({ theme: 'dark', limitRate: 4096 });
    expect(res.status).toBe(200);
    expect(JSON.parse(readFileSync(join(TMP, 'user', 'vdl', 'config.json'), 'utf8')))
      .toEqual({ theme: 'dark', limitRate: 4096 });
    expect((await patch({ limitRate: -1 })).status).toBe(400);
    expect((await patch(null)).status).toBe(400);
    expect((await (await authed('/api/health')).json() as any).limitRate).toBe(4096);
  });
});

describe('队列持久化与事件重连', () => {
  test('历史写盘失败时整批回滚，API 不假报成功或启动下载', async () => {
    const file = join(TMP, 'jobs.json');
    renameSync(file, file + '.backup'); mkdirSync(file);
    const before = (await (await authed('/api/jobs')).json() as any).jobs.length;
    try {
      const res = await authed('/api/jobs', { method: 'POST', body: JSON.stringify({
        url: 'https://example.invalid/unsupported', formatIds: ['a', 'b'],
      }) });
      expect(res.status).toBe(500);
      expect((await res.json() as any).error.code).toBe('storage_write_failed');
      expect((await (await authed('/api/jobs')).json() as any).jobs.length).toBe(before);
    } finally { rmdirSync(file); renameSync(file + '.backup', file); }
  });

  test('单条及批量重试保留原选项；同批有互斥任务时整批拒绝', async () => {
    // 用不支持的链接稳定地产生失败任务，不依赖外站、账号或下载速度。
    const submit = (body: unknown) => authed('/api/jobs', { method: 'POST', body: JSON.stringify(body) });
    const retryAll = () => authed('/api/jobs/retry-failed', { method: 'POST' });
    const list = async () => (await (await authed('/api/jobs')).json() as any).jobs;
    const waitFailed = async (id: string) => {
      for (let i = 0; i < 100; i++) {
        const { job } = await (await authed('/api/jobs/' + id)).json() as any;
        if (job.status === 'failed') return;
        await Bun.sleep(10);
      }
      throw new Error('测试任务未如期失败');
    };
    const request = {
      url: 'https://example.invalid/retry', formatId: 'test', name: '歌词',
      lyricsOnly: true, lyricsTranslate: true, cover: true, subs: true, danmaku: true,
    };
    const original = (await (await submit(request)).json() as any).job;
    await waitFailed(original.id);
    const single = await authed('/api/jobs/' + original.id + '/retry', { method: 'POST' });
    expect(single.status).toBe(202);
    const next = (await single.json() as any).job;
    expect(next.id).not.toBe(original.id);
    expect(next).toMatchObject(request);
    await waitFailed(next.id);

    const batch = await retryAll();
    expect(batch.status).toBe(200);
    expect((await batch.json() as any).created).toBe(1);
    const retried = (await list()).at(-1);
    expect(retried).toMatchObject(request);
    await waitFailed(retried.id);

    const other = (await (await submit({ ...request, lyricsOnly: false })).json() as any).job;
    await waitFailed(other.id);
    const before = await list();
    const conflict = await retryAll();
    expect(conflict.status).toBe(409);
    expect((await conflict.json() as any).error.code).toBe('job_conflict');
    expect(await list()).toEqual(before);
    expect(JSON.parse(readFileSync(join(TMP, 'jobs.json'), 'utf8')).jobs).toEqual(before);
  });

  test('运行中取消等下载确认，排队取消只结束一次，重复重试复用新任务', async () => {
    // 暂停本地媒体响应，让第一个任务稳定占住唯一的 worker。
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const media = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(request) {
        if (request.method === 'GET') await gate;
        return new Response(new Uint8Array(12_288), { headers: { 'Content-Type': 'video/mp4' } });
      },
    });
    const submit = (url: string) => authed('/api/jobs', { method: 'POST', body: JSON.stringify({ url }) });
    const action = (id: string, name: string) => authed(`/api/jobs/${id}/${name}`, { method: 'POST' });
    const read = async (id: string) => (await (await authed('/api/jobs/' + id)).json() as any).job;
    try {
      const url = `http://127.0.0.1:${media.port}/hold.mp4`;
      const first = (await (await submit(url)).json() as any).job;
      const queued = (await (await submit('https://example.invalid/queued')).json() as any).job;
      expect(queued.status).toBe('queued');
      const cancelled = (await (await action(queued.id, 'cancel')).json() as any).job;
      expect(cancelled).toMatchObject({ status: 'cancelled', error: { code: 'cancelled' } });
      expect((await action(queued.id, 'cancel')).status).toBe(400);
      const retry = await (await action(queued.id, 'retry')).json() as any;
      expect(retry).toMatchObject({ reused: false, job: { status: 'queued' } });
      expect(retry.job.id).not.toBe(queued.id);
      expect(await (await action(queued.id, 'retry')).json()).toMatchObject({ reused: true, job: { id: retry.job.id } });
      expect((await action(first.id, 'retry')).status).toBe(400);
      expect(await (await action(first.id, 'cancel')).json()).toMatchObject({
        job: { status: 'running', cancelRequested: true },
      });
      expect((await submit(url)).status).toBe(409);
      release();
      for (let i = 0; i < 100 && (await read(retry.job.id)).status !== 'failed'; i++) await Bun.sleep(20);
      expect(await read(first.id)).toMatchObject({ status: 'cancelled', error: { code: 'cancelled' } });
      expect(await read(queued.id)).toEqual(cancelled);
      expect(await read(retry.job.id)).toMatchObject({ status: 'failed', error: { code: 'engine_unavailable' } });
    } finally {
      release();
      media.stop(true);
    }
  });

  test('无效批量请求不创建任务；失败任务写盘且 SSE 新连接得到终态', async () => {
    const invalid = await authed('/api/jobs', { method: 'POST', body: JSON.stringify({
      url: 'https://example.invalid/unsupported', formatIds: Array.from({ length: 21 }, (_, i) => String(i)),
    }) });
    expect(invalid.status).toBe(400);
    const res = await authed('/api/jobs', { method: 'POST', body: JSON.stringify({
      url: 'https://example.invalid/unsupported', formatId: '', cover: true,
    }) });
    expect(res.status).toBe(202);
    const data = await res.json() as any;
    const id = data.job?.id || data.jobs?.[0]?.id;
    expect(id).toBeTruthy();
    for (let i = 0; i < 30; i++) {
      const stored = JSON.parse(readFileSync(join(TMP, 'jobs.json'), 'utf8')).jobs.find((j: any) => j.id === id);
      if (stored?.status === 'failed') break;
      await Bun.sleep(20);
    }
    const stored = JSON.parse(readFileSync(join(TMP, 'jobs.json'), 'utf8')).jobs.find((j: any) => j.id === id);
    expect(stored.status).toBe('failed'); expect(stored.cover).toBe(true);
    expect(stored.error.code).toBe('engine_unavailable');
    const abort = new AbortController();
    const events = await authed('/api/events', { signal: abort.signal });
    const reader = events.body!.getReader();
    let snapshot = '';
    while (!snapshot.includes(': connected')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      snapshot += new TextDecoder().decode(chunk.value);
    }
    abort.abort();
    expect(snapshot).toContain(`"id":"${id}"`);
    expect(snapshot).toContain('engine_unavailable');
  });

  // 放在这里而不是「存储回滚」用例前面：这两条会留下异步失败的任务，
  // 它们写盘时正好撞上那条用例「把 jobs.json 换成目录」的窗口，CI 上就会 EEXIST。
  test('提交时可带显示名：任务卡不再是一串内部 id', async () => {
    const res = await authed('/api/jobs', { method: 'POST', body: JSON.stringify({
      url: 'https://example.invalid/unsupported', formatId: '',
      // 批量入口会给「歌手 - 歌名」；多行/超长要收敛
      name: '  G.E.M.邓紫棋 - 于是\n(超长) ' + 'x'.repeat(200),
    }) });
    expect(res.status).toBe(202);
    const job = (await res.json() as any).job;
    expect(job.name.startsWith('G.E.M.邓紫棋 - 于是 (超长)')).toBe(true);
    expect(job.name).not.toContain('\n');
    expect(job.name.length).toBeLessThanOrEqual(120);

    // 不带 name 时不伪造：保持 undefined，界面自己退回档位 id / 任务 id
    const plain = await authed('/api/jobs', { method: 'POST', body: JSON.stringify({
      url: 'https://example.invalid/unsupported', formatId: 'x',
    }) });
    expect((await plain.json() as any).job.name).toBeUndefined();
  });

  test('歌词开关只认显式 true，不会被字符串 "false" 之类带偏', async () => {
    const on = await authed('/api/jobs', { method: 'POST', body: JSON.stringify({
      url: 'https://example.invalid/unsupported', formatId: '',
      lyricsOnly: true, lyricsTranslate: true,
    }) });
    const job = (await on.json() as any).job;
    expect(job.lyricsOnly).toBe(true);
    expect(job.lyricsTranslate).toBe(true);

    // 非 true 一律不落字段（避免任务 JSON 里出现 `lyricsOnly: "yes"`）
    const off = await authed('/api/jobs', { method: 'POST', body: JSON.stringify({
      url: 'https://example.invalid/unsupported', formatId: '', lyricsOnly: 'yes', lyricsTranslate: 1,
    }) });
    const offJob = (await off.json() as any).job;
    expect(offJob.lyricsOnly).toBeUndefined();
    expect(offJob.lyricsTranslate).toBeUndefined();
  });

  test('删除与清空历史：只删已结束，删除后列表与磁盘一致', async () => {
    const del = await authed('/api/jobs/aabb', { method: 'DELETE' });
    expect(del.status).toBe(200);
    const afterDelete = (await (await authed('/api/jobs')).json() as any).jobs;
    expect(afterDelete.some((j: any) => j.id === 'aabb')).toBe(false);

    const again = await authed('/api/jobs/aabb', { method: 'DELETE' });
    expect(again.status).toBe(404);

    const cleared = await (await authed('/api/jobs/clear-finished', { method: 'POST' })).json() as any;
    expect(cleared.ok).toBe(true);
    expect(cleared.count).toBeGreaterThan(0);

    const list = (await (await authed('/api/jobs')).json() as any).jobs;
    expect(list.length).toBe(0);
    const stored = JSON.parse(readFileSync(join(TMP, 'jobs.json'), 'utf8')).jobs;
    expect(stored.length).toBe(0);
  });

  test('首页暴露素材库、批量链接与元数据入口标记', async () => {
    const html = await (await fetch(`${BASE}/`)).text();
    expect(html).toContain('data-testid="nav-library"');
    expect(html).toContain('data-testid="nav-watchlist"');
    expect(html).toContain('data-testid="toggle-batch-urls"');
    expect(html).toContain('data-testid="metadata-switch"');
    expect(html).toContain('data-testid="reader-dialog"');
  });

  test('本机配置开启外置转写时 health 如实报告，且 PATCH /api/settings 仍拒绝远程改写', async () => {
    const cfgDir = join(TMP, 'user', 'vdl');
    mkdirSync(cfgDir, { recursive: true });
    const cfgFile = join(cfgDir, 'config.json');
    const prev = (() => { try { return readFileSync(cfgFile, 'utf8'); } catch { return null; } })();
    try {
      writeFileSync(cfgFile, JSON.stringify({
        transcribe: { enabled: true, command: 'whisper-cli' },
      }));
      const health = await (await authed('/api/health')).json() as any;
      expect(health.capabilities.transcribe).toBe(true);

      const patch = await authed('/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ transcribe: { enabled: false, command: 'evil' } }),
      });
      expect(patch.status).toBe(400);
      expect(await patch.json()).toMatchObject({ ok: false, error: { code: 'bad_input' } });
    } finally {
      if (prev === null) rmSync(cfgFile, { force: true });
      else writeFileSync(cfgFile, prev);
    }
  });

  test('/api/clip 拒绝直接传入文件路径', async () => {
    const res = await authed('/api/clip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'C:\\Windows\\win.ini', from_ms: 0, to_ms: 1000 }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'bad_input' } });
  });

  test('/api/subtitles/bilingual 拒绝直接传入文件路径', async () => {
    const res = await authed('/api/subtitles/bilingual', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'C:\\Windows\\win.ini' }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'bad_input' } });
  });

  test('/api/export/markdown 拒绝直接传入路径或任意导出目录', async () => {
    const resPath = await authed('/api/export/markdown', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'C:\\Windows\\win.ini' }),
    });
    expect(resPath.status).toBe(400);
    expect(await resPath.json()).toMatchObject({ ok: false, error: { code: 'bad_input' } });

    const resDir = await authed('/api/export/markdown', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source_id: 'BV1x', export_dir: 'C:\\temp' }),
    });
    expect(resDir.status).toBe(400);
    expect(await resDir.json()).toMatchObject({ ok: false, error: { code: 'bad_input' } });
  });
});
