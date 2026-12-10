import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { sniffSourceId } from '../src/engines/sniff';

const entry = join(import.meta.dir, '../src/mcp.ts');

function client(cwd: string, env: NodeJS.ProcessEnv) {
  const proc = spawn(process.execPath, [entry], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  const exited = new Promise<void>(resolve => proc.once('exit', () => resolve()));
  let id = 0;
  return {
    async call(name: string, args: object = {}) {
      proc.stdin.write(JSON.stringify({
        jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args },
      }) + '\n');
      const line = await lines.next();
      if (line.done) throw new Error('MCP 意外退出');
      const reply = JSON.parse(line.value);
      expect(reply.id).toBe(id);
      if (reply.result.isError) throw new Error(reply.result.content[0].text);
      return JSON.parse(reply.result.content[0].text);
    },
    close() { proc.stdin.end(); return exited; },
  };
}

// 同时冷启动两个真实 stdio 进程。用本地响应屏障确保提交方退出时任务仍在运行。
test('共享队列支持断开接手、拒绝忙时关闭、重启后重连并保留历史', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vdacc-shared-'));
  const env = {
    ...process.env, LOCALAPPDATA: dir, VDL_AUTH_DIR: join(dir, 'auth'), VDL_STORE: join(dir, 'jobs.json'),
    VDACC_TOKEN: '', VDACC_BASE_URL: '', VDL_ALLOW_ORIGIN: '',
  };
  const stop = async () => {
    const child = Bun.spawn([process.execPath, entry, '--stop'], { cwd: dir, env, stdout: 'ignore', stderr: 'ignore' });
    return child.exited;
  };
  const gate = Promise.withResolvers<void>();
  const payload = new Uint8Array(32 * 1024).fill(7);
  const media = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      const headers = { 'Content-Type': 'video/mp4', 'Content-Length': String(payload.length) };
      if (req.method === 'HEAD') return new Response(null, { headers });
      await gate.promise;
      return new Response(payload, { headers });
    },
  });
  const a = client(dir, env);
  const b = client(dir, env);
  try {
    await Promise.all([a.call('jobs'), b.call('jobs')]);
    const url = new URL('/sample.mp4', media.url).href;
    const { job_id: id } = await a.call('get', { url });
    await a.close();
    expect((await b.call('jobs', { id })).status).toBe('running');
    const pending = await b.call('get', { url: new URL('/queued.mp4', media.url).href });
    const cancelled = await b.call('jobs', { action: 'cancel', id: pending.job_id });
    expect(cancelled.status).toBe('cancelled');
    const retry = await b.call('jobs', { action: 'retry', id: pending.job_id });
    expect(retry.job_id).not.toBe(pending.job_id);
    expect(await stop()).toBe(1);
    const run = join(dir, 'vdl', 'run');
    const record = JSON.parse(readFileSync(join(run, readdirSync(run)[0]), 'utf8'));
    const base = 'http://127.0.0.1:' + record.port;
    expect((await fetch(base + '/')).status).toBe(200);
    expect((await fetch(base + '/api/jobs')).status).toBe(401);
    const response = await fetch(base + '/api/jobs/' + id, { headers: { 'X-VDL-Token': record.token } });
    expect((await response.json() as any).job.id).toBe(id);
    gate.resolve();
    let job;
    for (let i = 0; i < 100; i++) {
      job = await b.call('jobs', { id });
      const next = await b.call('jobs', { id: retry.job_id });
      if (job.status === 'done' && next.status === 'done') break;
      await Bun.sleep(30);
    }
    expect(job.status).toBe('done');
    expect((await b.call('jobs', { id: retry.job_id })).status).toBe('done');
    expect(readFileSync(job.path).equals(Buffer.from(payload))).toBe(true);
    expect(job.artifacts).toEqual([{
      kind: 'video', platform: 'sniff', sourceId: sniffSourceId(url), requestedFormat: null, actualFormat: 'file',
      path: job.path, bytes: payload.length, ext: 'mp4', status: 'saved', reason: null,
    }]);
    const saved = await fetch(base + '/api/jobs/' + id, { headers: { 'X-VDL-Token': record.token } });
    expect((await saved.json() as any).job.artifacts).toEqual(job.artifacts);
    const cli = Bun.spawn([process.execPath, join(import.meta.dir, '../src/cli.ts'), 'get',
      url, '-o', dirname(job.path), '--json'], { cwd: dir, env, stdout: 'pipe' });
    expect((await new Response(cli.stdout).json() as any).artifacts).toEqual(job.artifacts);
    expect(await cli.exited).toBe(0);
    expect(await stop()).toBe(0);
    expect(await b.call('jobs', { id })).toMatchObject({ path: job.path, artifacts: job.artifacts });
    expect(await b.call('get', { url })).toMatchObject({ job_id: id, status: 'done', reused: true });
    const forced = await b.call('get', { url, force: true, wait_ms: 3000 });
    expect(forced).toMatchObject({ status: 'done', reused: false });
    expect(forced.job_id).not.toBe(id);
    rmSync(job.path);
    const restored = await b.call('get', { url, wait_ms: 3000 });
    expect(restored).toMatchObject({ status: 'done', reused: false });
    expect(readFileSync(job.path).equals(Buffer.from(payload))).toBe(true);

    // 恢复旧备份可能连 mtime 一并恢复，大小和时间都相同仍需核对已登记的摘要。
    const damage = () => {
      writeFileSync(job.path, Buffer.alloc(payload.length, 8));
      utimesSync(job.path, 1, 1);
    };
    damage();
    expect(await b.call('get', { url, wait_ms: 3000 })).toMatchObject({ status: 'done', reused: false });
    expect(readFileSync(job.path).equals(Buffer.from(payload))).toBe(true);
    const batch = await b.call('batch', { action: 'submit', urls: [url], wait_ms: 3000 });
    damage();
    expect(await b.call('batch', { action: 'retry', id: batch.id, mode: 'missing', wait_ms: 3000 }))
      .toMatchObject({ status: 'done', retried: 1 });
    expect(readFileSync(job.path).equals(Buffer.from(payload))).toBe(true);
  } finally {
    gate.resolve();
    await Promise.all([a.close(), b.close()]);
    await media.stop(true);
    await stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 35_000);

test('先开桌面时 MCP 复用该队列，桌面退出后同一客户端可接管旧历史', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vdacc-desktop-'));
  const store = join(dir, 'jobs.json');
  const env = {
    ...process.env, LOCALAPPDATA: dir, VDL_AUTH_DIR: join(dir, 'auth'), VDL_STORE: store,
    VDACC_TOKEN: '', VDACC_BASE_URL: '', VDL_ALLOW_ORIGIN: '',
  };
  writeFileSync(store, JSON.stringify({ jobs: [{ id: 'abcd', status: 'running', createdAt: 1 }] }));
  const desktop = Bun.spawn([process.execPath, join(import.meta.dir, '../src/server.ts'), '--port', '0'], {
    cwd: dir, env, stdout: 'ignore', stderr: 'ignore',
  });
  let agent: ReturnType<typeof client> | undefined;
  try {
    const run = join(dir, 'vdl', 'run');
    for (let i = 0; i < 100; i++) {
      if (existsSync(run) && readdirSync(run).some(name => name.endsWith('.json'))) break;
      await Bun.sleep(50);
    }
    const descriptor = join(run, readdirSync(run)[0]);
    const initial = JSON.parse(readFileSync(descriptor, 'utf8')).instance;
    agent = client(dir, env);
    const old = await agent.call('jobs', { id: 'abcd' });
    expect(old.error.code).toBe('interrupted');
    expect(old.artifacts).toBeNull();
    expect(JSON.parse(readFileSync(descriptor, 'utf8')).instance).toBe(initial);
    const stop = () => Bun.spawn([process.execPath, entry, '--stop'], {
      cwd: dir, env, stdout: 'ignore', stderr: 'ignore',
    }).exited;
    expect(await stop()).toBe(1);
    desktop.kill();
    await desktop.exited;
    const saved = readFileSync(store, 'utf8');
    expect(JSON.parse(saved).jobs[0].status).toBe('failed');
    expect((await agent.call('jobs', { id: 'abcd' })).error.code).toBe('interrupted');
    expect(JSON.parse(readFileSync(descriptor, 'utf8')).instance).not.toBe(initial);
    expect(readFileSync(store, 'utf8')).toBe(saved);
  } finally {
    if (desktop.exitCode === null) desktop.kill();
    await desktop.exited;
    await agent?.close();
    await Bun.spawn([process.execPath, entry, '--stop'], { cwd: dir, env, stdout: 'ignore', stderr: 'ignore' }).exited;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 35_000);
