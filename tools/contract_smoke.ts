/**
 * 公开免登录样本契约巡检脚本（隔离环境）。
 *
 * 目标：在完全隔离的临时目录中对 docs/verified-facts.md 记录的公开免登录样本执行只读探测/列表核验，
 * 及时发现上游站点页面结构或接口契约漂移。
 *
 * 安全红线：
 * - 不静态导入任何 `ts/src/*` 模块；仅在重定向环境变量并校验隔离边界后动态 `import(...)`；
 * - 严禁读取用户真实凭据目录、浏览器 cookie、`jobs.json` 或 `ts-archive.sqlite`；
 * - 只做只读 `probe` / 列表查询，不落盘媒体文件。
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export interface SmokeSandbox {
  root: string;
  localAppData: string;
  xdgDataHome: string;
  authDir: string;
  storePath: string;
  batchStorePath: string;
  presetsPath: string;
  watchlistPath: string;
  env: Record<string, string | undefined>;
  cleanup: () => void;
}

export interface SmokeSample {
  id: string;
  platform: string;
  description: string;
  target: string;
  negative?: boolean;
  check: () => Promise<{ detail: string }>;
}

export interface SmokeSampleResult {
  id: string;
  platform: string;
  description: string;
  status: 'passed' | 'failed' | 'skipped';
  durationMs: number;
  detail?: string;
  error?: string;
}

export interface SmokeOptions {
  list?: boolean;
  dryRun?: boolean;
  only?: string[];
  platforms?: string[];
  timeoutMs?: number;
  failFast?: boolean;
  json?: boolean;
}

export interface SmokeReport {
  schema: 1;
  isolated: boolean;
  authDir: string;
  credentialFiles: number;
  dryRun: boolean;
  summary: { total: number; passed: number; failed: number; skipped: number };
  results: SmokeSampleResult[];
}

const SANDBOX_ENV_KEYS = [
  'LOCALAPPDATA',
  'XDG_DATA_HOME',
  'VDL_AUTH_DIR',
  'VDL_STORE',
  'VDL_BATCH_STORE',
  'VDL_PRESETS_FILE',
  'VDL_WATCHLIST_FILE',
  'VDL_ARCHIVE',
  'VDACC_BASE_URL',
  'VDACC_TOKEN',
] as const;

export function createSmokeSandbox(): SmokeSandbox {
  const root = resolve(join(tmpdir(), `vdacc-contract-smoke-${randomUUID().slice(0, 8)}`));
  const localAppData = join(root, 'local');
  const xdgDataHome = join(root, 'xdg');
  const authDir = join(root, 'auth');
  mkdirSync(localAppData, { recursive: true });
  mkdirSync(xdgDataHome, { recursive: true });
  mkdirSync(authDir, { recursive: true });

  const storePath = join(root, 'jobs.json');
  const batchStorePath = join(root, 'batches.json');
  const presetsPath = join(root, 'presets.json');
  const watchlistPath = join(root, 'watchlist.json');

  const env: Record<string, string | undefined> = {
    LOCALAPPDATA: localAppData,
    XDG_DATA_HOME: xdgDataHome,
    VDL_AUTH_DIR: authDir,
    VDL_STORE: storePath,
    VDL_BATCH_STORE: batchStorePath,
    VDL_PRESETS_FILE: presetsPath,
    VDL_WATCHLIST_FILE: watchlistPath,
    VDL_ARCHIVE: undefined,
    VDACC_BASE_URL: undefined,
    VDACC_TOKEN: undefined,
  };

  return {
    root,
    localAppData,
    xdgDataHome,
    authDir,
    storePath,
    batchStorePath,
    presetsPath,
    watchlistPath,
    env,
    cleanup: () => {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        // 清理临时目录失败不掩盖主流程退出码
      }
    },
  };
}

/** 将当前进程环境变量切换至隔离沙箱，返回还原函数。 */
export function applySmokeSandboxEnv(sandbox: SmokeSandbox): () => void {
  const prev = new Map<string, string | undefined>();
  for (const key of SANDBOX_ENV_KEYS) {
    prev.set(key, process.env[key]);
    const val = sandbox.env[key];
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  return () => {
    for (const [key, val] of prev) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  };
}

function isInsideRoot(rootDir: string, candidatePath: string): boolean {
  const normRoot = resolve(rootDir).replace(/\\/g, '/').replace(/\/+$/, '');
  const normCand = resolve(candidatePath).replace(/\\/g, '/');
  if (process.platform === 'win32') {
    const r = normRoot.toLowerCase();
    const c = normCand.toLowerCase();
    return c === r || c.startsWith(`${r}/`);
  }
  return normCand === normRoot || normCand.startsWith(`${normRoot}/`);
}

/** 发起任何网络请求前强制校验所有状态目录都在隔离沙箱内且凭据目录为空。 */
export function verifySmokeIsolation(
  sandbox: SmokeSandbox,
  pathsMod: { authDir: () => string },
  backendMod: { jobStorePath: () => string },
  archiveMod: { archivePath: () => string },
): { isolated: true; authDir: string; credentialFiles: number } {
  if (process.env.VDL_ARCHIVE !== undefined) {
    throw new Error('隔离校验失败：VDL_ARCHIVE 未清空');
  }
  if (process.env.VDACC_BASE_URL !== undefined || process.env.VDACC_TOKEN !== undefined) {
    throw new Error('隔离校验失败：VDACC_BASE_URL 或 VDACC_TOKEN 未清空');
  }
  const actualAuth = resolve(pathsMod.authDir());
  const actualStore = resolve(backendMod.jobStorePath());
  const actualArchive = resolve(archiveMod.archivePath());
  if (!isInsideRoot(sandbox.root, actualAuth)) {
    throw new Error(`隔离校验失败：authDir 指向沙箱外 (${actualAuth})`);
  }
  if (!isInsideRoot(sandbox.root, actualStore)) {
    throw new Error(`隔离校验失败：jobStorePath 指向沙箱外 (${actualStore})`);
  }
  if (!isInsideRoot(sandbox.root, actualArchive)) {
    throw new Error(`隔离校验失败：archivePath 指向沙箱外 (${actualArchive})`);
  }
  const entries = existsSync(actualAuth) ? readdirSync(actualAuth) : [];
  if (entries.length > 0) {
    throw new Error(`隔离校验失败：隔离凭据目录不为空 (${entries.length} 个文件)`);
  }
  return { isolated: true, authDir: actualAuth, credentialFiles: 0 };
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

export const SMOKE_SAMPLES: SmokeSample[] = [
  {
    id: 'bilibili-video-chapters',
    platform: 'bilibili',
    description: 'B站带章节公开视频 probe（BV1d8411e7LV）',
    target: 'https://www.bilibili.com/video/BV1d8411e7LV/',
    check: async () => {
      const { probeBilibiliApi } = await import('../ts/src/engines/bilibili_api');
      const res = await probeBilibiliApi('https://www.bilibili.com/video/BV1d8411e7LV/');
      assert(res.ok, `probe 失败：${res.error?.code || 'unknown'} ${res.error?.message || ''}`);
      assert(res.media?.id === 'BV1d8411e7LV', `id 不符：${res.media?.id}`);
      assert((res.formats?.length || 0) > 0, 'formats 为空');
      assert((res.media?.chapters?.length || 0) >= 1, `期望 >=1 个章节，实际 ${res.media?.chapters?.length || 0}`);
      return { detail: `formats=${res.formats.length}, chapters=${res.media!.chapters!.length}` };
    },
  },
  {
    id: 'bilibili-multip',
    platform: 'bilibili',
    description: 'B站多 P 合集公开视频 probe（BV15E411p7Da）',
    target: 'https://www.bilibili.com/video/BV15E411p7Da/',
    check: async () => {
      const { probeBilibiliApi } = await import('../ts/src/engines/bilibili_api');
      const res = await probeBilibiliApi('https://www.bilibili.com/video/BV15E411p7Da/');
      assert(res.ok, `probe 失败：${res.error?.code || 'unknown'} ${res.error?.message || ''}`);
      assert((res.media?.parts?.length || 0) >= 2, `期望 >=2 个分 P，实际 ${res.media?.parts?.length || 0}`);
      return { detail: `parts=${res.media!.parts.length}, formats=${res.formats.length}` };
    },
  },
  {
    id: 'bilibili-season',
    platform: 'bilibili',
    description: 'B站合集匿名列表（season_id=4137556）',
    target: 'season:4137556',
    check: async () => {
      const { fetchCollection } = await import('../ts/src/engines/bilibili_collection');
      const page = await fetchCollection({ kind: 'season', id: '4137556' }, 1);
      assert(page.items.length > 0 && page.total > 0, `合集为空：items=${page.items.length}, total=${page.total}`);
      return { detail: `items=${page.items.length}, total=${page.total}` };
    },
  },
  {
    id: 'bilibili-fav',
    platform: 'bilibili',
    description: 'B站公开收藏夹匿名列表（fid=3473916881）',
    target: 'fav:3473916881',
    check: async () => {
      const { fetchCollection } = await import('../ts/src/engines/bilibili_collection');
      const page = await fetchCollection({ kind: 'fav', id: '3473916881' }, 1);
      assert(page.items.length > 0, `收藏夹为空：items=${page.items.length}`);
      return { detail: `items=${page.items.length}, total=${page.total}` };
    },
  },
  {
    id: 'podcast-xyz-episode',
    platform: 'podcast',
    description: '小宇宙单集 SSR 探测（6808f0ff7a449ae858480ea0）',
    target: 'https://www.xiaoyuzhoufm.com/episode/6808f0ff7a449ae858480ea0',
    check: async () => {
      const { probePodcast } = await import('../ts/src/engines/podcast');
      const res = await probePodcast('https://www.xiaoyuzhoufm.com/episode/6808f0ff7a449ae858480ea0');
      assert(res.ok, `probe 失败：${res.error?.code || 'unknown'} ${res.error?.message || ''}`);
      assert(res.platform === 'podcast', `platform 不符：${res.platform}`);
      assert((res.formats?.length || 0) > 0, 'formats 为空');
      assert(Boolean(res.media?.title?.trim()), 'title 为空');
      return { detail: `title=${res.media!.title.slice(0, 24)}, formats=${res.formats.length}` };
    },
  },
  {
    id: 'podcast-xyz-show',
    platform: 'podcast',
    description: '小宇宙节目主页 SSR 列表（66dfdc9dbfd7110df48f5b9a）',
    target: 'https://www.xiaoyuzhoufm.com/podcast/66dfdc9dbfd7110df48f5b9a',
    check: async () => {
      const { fetchPodcastFeed } = await import('../ts/src/engines/podcast');
      const feed = await fetchPodcastFeed('https://www.xiaoyuzhoufm.com/podcast/66dfdc9dbfd7110df48f5b9a');
      assert(feed.episodes.length > 0, 'episodes 为空');
      return { detail: `episodes=${feed.episodes.length}, declared=${feed.declaredTotal}` };
    },
  },
  {
    id: 'podcast-rss-fireside',
    platform: 'podcast',
    description: '通用 RSS 2.0 订阅解析（feeds.fireside.fm/stovol/rss）',
    target: 'https://feeds.fireside.fm/stovol/rss',
    check: async () => {
      const { fetchPodcastFeed } = await import('../ts/src/engines/podcast');
      const feed = await fetchPodcastFeed('https://feeds.fireside.fm/stovol/rss');
      assert(feed.episodes.length > 0, 'episodes 为空');
      return { detail: `episodes=${feed.episodes.length}` };
    },
  },
  {
    id: 'wechat-article',
    platform: 'wechat',
    description: '微信公众号公开文章 SSR 解析（nQE3F1Z0oAyhWJjoqOM5LA）',
    target: 'https://mp.weixin.qq.com/s/nQE3F1Z0oAyhWJjoqOM5LA',
    check: async () => {
      const { probeWechat } = await import('../ts/src/engines/wechat');
      const res = await probeWechat('https://mp.weixin.qq.com/s/nQE3F1Z0oAyhWJjoqOM5LA');
      assert(res.ok, `probe 失败：${res.error?.code || 'unknown'} ${res.error?.message || ''}`);
      assert(res.platform === 'wechat', `platform 不符：${res.platform}`);
      assert(Boolean(res.media?.title?.trim()), 'title 为空');
      assert((res.formats?.length || 0) >= 2, `期望 >=2 档位，实际 ${res.formats?.length || 0}`);
      return { detail: `title=${res.media!.title.slice(0, 24)}, formats=${res.formats.length}` };
    },
  },
  {
    id: 'wechat-migrated-negative',
    platform: 'wechat',
    description: '微信公众号已迁移页面负向校验（bDKW_-NkIy_MDghxvBt6XA）',
    target: 'https://mp.weixin.qq.com/s/bDKW_-NkIy_MDghxvBt6XA',
    negative: true,
    check: async () => {
      const { probeWechat } = await import('../ts/src/engines/wechat');
      try {
        const res = await probeWechat('https://mp.weixin.qq.com/s/bDKW_-NkIy_MDghxvBt6XA');
        assert(!res.ok && res.error?.code === 'not_found', `期望 not_found，实际 ok=${res.ok}, code=${res.error?.code}`);
        return { detail: `rejected as ${res.error!.code}` };
      } catch (err: any) {
        assert(err?.code === 'not_found', `期望 not_found，实际 code=${err?.code || 'unknown'} msg=${err?.message || err}`);
        return { detail: `threw ${err.code}: ${err.message}` };
      }
    },
  },
  {
    id: 'netease-playlist',
    platform: 'netease',
    description: '网易云公开歌单匿名拉取（id=3778678）',
    target: 'https://music.163.com/playlist?id=3778678',
    check: async () => {
      const { playlistTracks } = await import('../ts/src/engines/netease');
      const info = await playlistTracks('https://music.163.com/playlist?id=3778678');
      assert(info.tracks.length > 0, 'tracks 为空');
      return { detail: `tracks=${info.tracks.length}` };
    },
  },
  {
    id: 'kugou-album',
    platform: 'kugou',
    description: '酷狗公开专辑匿名拉取（albumid=958909）',
    target: 'https://www.kugou.com/yy/album/single/958909.html',
    check: async () => {
      const { albumTracks } = await import('../ts/src/engines/kugou');
      const info = await albumTracks('https://www.kugou.com/yy/album/single/958909.html');
      assert(info.tracks.length > 0, 'tracks 为空');
      return { detail: `tracks=${info.tracks.length}` };
    },
  },
  {
    id: 'music-search-anon',
    platform: 'music',
    description: '四站匿名音乐搜索（晴天）',
    target: 'query:晴天',
    check: async () => {
      const { searchMusic } = await import('../ts/src/engines/music_search');
      const res = await searchMusic({ query: '晴天', page: 1, pageSize: 3 });
      assert(res.groups.length === 4, `期望 4 个平台组，实际 ${res.groups.length}`);
      const okGroups = res.groups.filter((g) => g.tracks.length > 0).map((g) => g.platform);
      assert(okGroups.length >= 2, `期望至少 2 个平台返回曲目，实际 ${okGroups.join(',') || 'none'}`);
      return { detail: `hit=${okGroups.join('/')}` };
    },
  },
];

function splitCsv(raw: string): string[] {
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

export function parseSmokeArgs(argv: string[]): SmokeOptions {
  const opts: SmokeOptions = { timeoutMs: 20000 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--list') opts.list = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--fail-fast') opts.failFast = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--only') {
      const val = argv[++i];
      if (!val) throw new Error('--only 缺少参数');
      opts.only = splitCsv(val);
    } else if (arg === '--platform') {
      const val = argv[++i];
      if (!val) throw new Error('--platform 缺少参数');
      opts.platforms = splitCsv(val).map((p) => p.toLowerCase());
    } else if (arg === '--timeout') {
      const raw = Number(argv[++i]);
      if (!Number.isFinite(raw) || raw <= 0) throw new Error('--timeout 必须是正整数毫秒');
      opts.timeoutMs = Math.max(1000, Math.min(120000, Math.trunc(raw)));
    } else if (arg === '-h' || arg === '--help') {
      console.log('用法: bun tools/contract_smoke.ts [--list] [--dry-run] [--only id1,id2] [--platform p1,p2] [--timeout ms] [--fail-fast] [--json]');
      process.exit(0);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return opts;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function runContractSmoke(
  opts: SmokeOptions = {},
  deps?: {
    samples?: SmokeSample[];
    runner?: (sample: SmokeSample) => Promise<{ detail: string }>;
    sandbox?: SmokeSandbox;
  },
): Promise<SmokeReport> {
  const ownSandbox = !deps?.sandbox;
  const sandbox = deps?.sandbox || createSmokeSandbox();
  const restoreEnv = applySmokeSandboxEnv(sandbox);

  try {
    const pathsMod = await import('../ts/src/core/paths');
    const backendMod = await import('../ts/src/core/backend');
    const archiveMod = await import('../ts/src/core/archive');
    const iso = verifySmokeIsolation(sandbox, pathsMod, backendMod, archiveMod);

    const allSamples = deps?.samples || SMOKE_SAMPLES;
    const onlySet = opts.only?.length ? new Set(opts.only) : null;
    const platSet = opts.platforms?.length ? new Set(opts.platforms.map((p) => p.toLowerCase())) : null;
    const selected = allSamples.filter((s) => {
      if (onlySet && !onlySet.has(s.id)) return false;
      if (platSet && !platSet.has(s.platform.toLowerCase())) return false;
      return true;
    });

    const timeoutMs = opts.timeoutMs ?? 20000;
    const results: SmokeSampleResult[] = [];
    let failed = false;

    for (const sample of selected) {
      if (opts.dryRun) {
        results.push({
          id: sample.id,
          platform: sample.platform,
          description: sample.description,
          status: 'skipped',
          durationMs: 0,
          detail: 'dry-run',
        });
        continue;
      }
      if (failed && opts.failFast) {
        results.push({
          id: sample.id,
          platform: sample.platform,
          description: sample.description,
          status: 'skipped',
          durationMs: 0,
          detail: 'fail-fast',
        });
        continue;
      }
      const start = Date.now();
      try {
        const exec = deps?.runner ? () => deps.runner!(sample) : sample.check;
        const out = await withTimeout(exec(), timeoutMs);
        results.push({
          id: sample.id,
          platform: sample.platform,
          description: sample.description,
          status: 'passed',
          durationMs: Date.now() - start,
          detail: out.detail,
        });
      } catch (err) {
        failed = true;
        results.push({
          id: sample.id,
          platform: sample.platform,
          description: sample.description,
          status: 'failed',
          durationMs: Date.now() - start,
          error: (err as Error)?.message || String(err),
        });
      }
    }

    const summary = {
      total: results.length,
      passed: results.filter((r) => r.status === 'passed').length,
      failed: results.filter((r) => r.status === 'failed').length,
      skipped: results.filter((r) => r.status === 'skipped').length,
    };

    return {
      schema: 1,
      isolated: iso.isolated,
      authDir: iso.authDir,
      credentialFiles: iso.credentialFiles,
      dryRun: Boolean(opts.dryRun),
      summary,
      results,
    };
  } finally {
    restoreEnv();
    if (ownSandbox) sandbox.cleanup();
  }
}

async function main() {
  let opts: SmokeOptions;
  try {
    opts = parseSmokeArgs(Bun.argv.slice(2));
  } catch (err) {
    console.error((err as Error).message);
    process.exit(2);
  }

  if (opts.list) {
    if (opts.json) {
      console.log(JSON.stringify(SMOKE_SAMPLES.map((s) => ({
        id: s.id, platform: s.platform, description: s.description, target: s.target, negative: Boolean(s.negative),
      })), null, 2));
    } else {
      for (const s of SMOKE_SAMPLES) {
        console.log(`${s.id.padEnd(28)} [${s.platform}] ${s.description}`);
      }
    }
    process.exit(0);
  }

  let report: SmokeReport;
  try {
    report = await runContractSmoke(opts);
  } catch (err) {
    console.error((err as Error).message || String(err));
    process.exit(2);
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`隔离目录: ${report.authDir}（凭据文件数: ${report.credentialFiles}）`);
    for (const r of report.results) {
      const tag = r.status === 'passed' ? 'PASS' : r.status === 'failed' ? 'FAIL' : 'SKIP';
      const extra = r.error ? ` — ${r.error}` : (r.detail ? ` — ${r.detail}` : '');
      console.log(`[${tag}] ${r.id.padEnd(28)} (${r.durationMs}ms)${extra}`);
    }
    console.log(`汇总: total=${report.summary.total} passed=${report.summary.passed} failed=${report.summary.failed} skipped=${report.summary.skipped}`);
  }
  process.exit(report.summary.failed > 0 ? 1 : 0);
}

if (import.meta.main) {
  void main();
}
