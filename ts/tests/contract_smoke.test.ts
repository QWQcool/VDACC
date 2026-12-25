import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  applySmokeSandboxEnv,
  createSmokeSandbox,
  parseSmokeArgs,
  runContractSmoke,
  SMOKE_SAMPLES,
  verifySmokeIsolation,
  type SmokeSample,
} from '../../tools/contract_smoke';

describe('tools/contract_smoke.ts 隔离与编排', () => {
  test('createSmokeSandbox 与 verifySmokeIsolation 严格隔离并可清理', async () => {
    const sandbox = createSmokeSandbox();
    const restore = applySmokeSandboxEnv(sandbox);
    try {
      const pathsMod = await import('../src/core/paths');
      const backendMod = await import('../src/core/backend');
      const archiveMod = await import('../src/core/archive');
      const iso = verifySmokeIsolation(sandbox, pathsMod, backendMod, archiveMod);
      expect(iso.isolated).toBe(true);
      expect(iso.credentialFiles).toBe(0);
      expect(process.env.VDL_ARCHIVE).toBeUndefined();
      expect(process.env.VDACC_BASE_URL).toBeUndefined();
      expect(process.env.VDACC_TOKEN).toBeUndefined();
    } finally {
      restore();
      sandbox.cleanup();
    }
    expect(existsSync(sandbox.root)).toBe(false);
  });

  test('verifySmokeIsolation 在凭据目录非空或 VDL_ARCHIVE 未清空时立即阻断', async () => {
    const sandbox = createSmokeSandbox();
    const restore = applySmokeSandboxEnv(sandbox);
    try {
      const pathsMod = await import('../src/core/paths');
      const backendMod = await import('../src/core/backend');
      const archiveMod = await import('../src/core/archive');
      writeFileSync(join(sandbox.authDir, 'decoy.json'), '{}', 'utf8');
      expect(() => verifySmokeIsolation(sandbox, pathsMod, backendMod, archiveMod)).toThrow('隔离校验失败');
    } finally {
      restore();
      sandbox.cleanup();
    }

    const sandbox2 = createSmokeSandbox();
    const restore2 = applySmokeSandboxEnv(sandbox2);
    try {
      process.env.VDL_ARCHIVE = 'C:\\decoy.sqlite';
      const pathsMod = await import('../src/core/paths');
      const backendMod = await import('../src/core/backend');
      const archiveMod = await import('../src/core/archive');
      expect(() => verifySmokeIsolation(sandbox2, pathsMod, backendMod, archiveMod)).toThrow('VDL_ARCHIVE');
    } finally {
      restore2();
      sandbox2.cleanup();
    }
  });

  test('runContractSmoke 支持过滤、失败统计、fail-fast 与超时', async () => {
    const mockSamples: SmokeSample[] = [
      { id: 'a-ok', platform: 'bilibili', description: 'ok', target: 'a', check: async () => ({ detail: 'ok' }) },
      { id: 'b-fail', platform: 'wechat', description: 'fail', target: 'b', negative: true, check: async () => { throw new Error('boom'); } },
      { id: 'c-after', platform: 'wechat', description: 'after', target: 'c', check: async () => ({ detail: 'later' }) },
    ];

    const filtered = await runContractSmoke(
      { platforms: ['bilibili'] },
      { samples: mockSamples, runner: async () => ({ detail: 'mock-ok' }) },
    );
    expect(filtered.summary).toEqual({ total: 1, passed: 1, failed: 0, skipped: 0 });

    const failFast = await runContractSmoke(
      { failFast: true },
      {
        samples: mockSamples,
        runner: async (s) => {
          if (s.id === 'b-fail') throw new Error('boom');
          return { detail: 'ok' };
        },
      },
    );
    expect(failFast.summary).toEqual({ total: 3, passed: 1, failed: 1, skipped: 1 });
    expect(failFast.results[2].detail).toBe('fail-fast');

    const timedOut = await runContractSmoke(
      { only: ['a-ok'], timeoutMs: 50 },
      {
        samples: mockSamples,
        runner: async () => {
          await new Promise((r) => setTimeout(r, 200));
          return { detail: 'late' };
        },
      },
    );
    expect(timedOut.summary.failed).toBe(1);
    expect(timedOut.results[0].error).toContain('timeout after 50ms');
  });

  test('parseSmokeArgs 解析参数与默认样本矩阵完备', () => {
    const opts = parseSmokeArgs(['--only', 'a,b', '--platform', 'Bilibili,WeChat', '--timeout', '15000', '--fail-fast', '--json']);
    expect(opts.only).toEqual(['a', 'b']);
    expect(opts.platforms).toEqual(['bilibili', 'wechat']);
    expect(opts.timeoutMs).toBe(15000);
    expect(opts.failFast).toBe(true);
    expect(opts.json).toBe(true);
    expect(SMOKE_SAMPLES.length).toBe(12);
  });

  test('子进程 --dry-run --json 无视诱饵凭据环境并完成严格隔离', async () => {
    const decoyRoot = join(tmpdir(), `vdacc-smoke-decoy-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const decoyAuth = join(decoyRoot, 'auth');
    mkdirSync(decoyAuth, { recursive: true });
    writeFileSync(join(decoyAuth, 'bilibili.json'), '{"cookies":[{"name":"SESSDATA","value":"secret"}]}', 'utf8');
    const script = resolve(import.meta.dir, '../../tools/contract_smoke.ts');

    try {
      const proc = Bun.spawn([process.execPath, script, '--dry-run', '--json'], {
        stdout: 'pipe',
        stderr: 'pipe',
        env: {
          ...process.env,
          LOCALAPPDATA: join(decoyRoot, 'local'),
          VDL_AUTH_DIR: decoyAuth,
          VDL_ARCHIVE: join(decoyRoot, 'real-archive.sqlite'),
          VDACC_BASE_URL: 'http://127.0.0.1:9999',
          VDACC_TOKEN: 'decoy-token',
        },
      });
      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();
      const code = await proc.exited;
      expect(code, stderr).toBe(0);
      const report = JSON.parse(stdout);
      expect(report.isolated).toBe(true);
      expect(report.dryRun).toBe(true);
      expect(report.credentialFiles).toBe(0);
      expect(report.authDir.toLowerCase()).not.toContain(decoyRoot.toLowerCase().replace(/\\/g, '/').split('/').pop()!);
      expect(report.summary.total).toBe(SMOKE_SAMPLES.length);
      expect(report.summary.skipped).toBe(SMOKE_SAMPLES.length);
      expect(report.summary.failed).toBe(0);
    } finally {
      rmSync(decoyRoot, { recursive: true, force: true });
    }
  });
});
