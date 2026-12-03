/**
 * MCP server（stdio）：把 VDACC 的四件事暴露成工具，给 Claude / Codex / DSH 这类宿主用。
 *
 * 为什么是「薄壳 + 本地 HTTP」而不是把引擎搬进来：
 * 引擎跑在 Bun 上、依赖 ffmpeg 与磁盘，宿主可能是 Node 也可能是别的进程——
 * 一旦搬进去就要为每宿主写一遍。这里只做协议适配，真正的活在 `server.ts` 里。
 *
 * 传输：stdio + **行分隔 JSON-RPC 2.0**（MCP 的 stdio 就是一行一条消息）。
 * 纪律：**stdout 只许写协议消息**，任何日志走 stderr——写错一句就整条连接废掉。
 *
 * 后端从哪来：
 * 1. 设了 `VDACC_TOKEN` → 连 `VDACC_BASE_URL`（默认 http://127.0.0.1:8780）上的实例；
 * 2. 没设 → **在本进程内** `startServer({port:0})`（导入 `server.ts` 的导出函数）。
 *    早先是 spawn 一个 `server.ts`：开发时能跑，但 `bun build --compile` 之后既没有源码
 *    也不保证有 bun，等于「单文件」是假的。内嵌后一个 exe 就是一个进程。
 *    代价：服务器的 console.log 会写 stdout，而 stdout 是协议通道——所以先把 console.log
 *    改道到 stderr（见 `ensureBackend`）。
 *
 * 测试：`import.meta.main` 之外全部可注入（`call` 由调用方给），所以用例不需要网络。
 */
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { firstUrl, platformOf } from './core/platform';
import { shopImageFields, type CollectionPage, type Job } from './core/types';
import { COLLECTION_PAGE_SIZE } from './engines/bilibili_collection';

export const SERVER_NAME = 'vdacc';
// 版本号直接读仓库根 package.json：多一处硬编码就多一个忘改的地方（版本一致性用例只钉了四处）
import pkg from '../../package.json';
export const SERVER_VERSION = String((pkg as { version?: string }).version || '0.0.0');
const PROTOCOL_VERSION = '2024-11-05';

/** 单个工具的结果：直接进模型上下文的文本，**只放有用的字段**。 */
type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const TOOLS: ToolDef[] = [
  {
    name: 'probe',
    description:
      '解析一个媒体链接并列出可选档位（只读，不下载）。支持抖音及商城、B站（含分P/番剧）、'
      + '网易云、QQ音乐、酷我、酷狗、m3u8 与直链；可粘贴整段分享文案。'
      + '按 label、ext、bitrate、available 和 warnings 核对实际档位，再把 id 交给 get。分P用所选 parts[].url。',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', description: '链接或整段分享文案' } },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'get',
    description:
      '按档位下载到本机输出目录。B站 会本地合并音视频（需要 ffmpeg）；'
      + '商城图片按 imageFiles、detailImageFiles 查实际路径，两组图片合计 imageBytes 字节。'
      + '完成后核对 path、skipped、warnings 和附属文件路径，音乐实际档位看 actualFormat。done 只表示主任务完成，要求字幕时核对 srt、srtCount 和 srtReason。wait_ms>0 时最多等这么久拿结果，'
      + '否则立刻返回 job_id，用 jobs 查进度。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '与 probe 相同的链接' },
        format_id: { type: 'string', description: 'probe 返回的 formats[].id；留空用推荐档' },
        subs: { type: 'boolean', description: 'B站：同时下载字幕（.srt）' },
        danmaku: { type: 'boolean', description: 'B站：同时下载弹幕（.xml + .ass）' },
        cover: { type: 'boolean', description: '抖音/B站：同时下载封面' },
        lyrics_only: { type: 'boolean', description: '网易云：直接取歌词，无需先探测音频档位；完成后读 lyricsFiles' },
        lyrics_translate: { type: 'boolean', description: '网易云：有翻译时同时保存翻译歌词' },
        wait_ms: { type: 'number', description: '最多阻塞等待毫秒数（0 = 立刻返回 job_id）' },
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'album',
    description:
      '列出专辑 / 歌单 / 收藏夹 / 合集的一批条目（默认 20 首，带 hasMore 与 nextOffset）。'
      + '用户要「自己挑」时用这个，不要一次性全下。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '专辑/歌单/收藏夹/合集链接' },
        offset: { type: 'integer', minimum: 0, description: '从 0 开始，续页传上次返回的 nextOffset' },
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'jobs',
    description: '查任务：不给 id 时列最近的任务，给 id 时查单个（进度、产物路径、错误）。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: '任务 id（可省略）' } },
      additionalProperties: false,
    },
  },
];

/** 把日志引到 stderr：stdout 只许跑协议（写错一句整条连接就废）。返回还原函数。 */
export function silenceStdout(): () => void {
  const original = console.log;
  console.log = (...args: unknown[]) => process.stderr.write(`${args.map(String).join(' ')}\n`);
  return () => { console.log = original; };
}

/** 只留对模型有用的字段：整份 ProbeResult 有几 KB，塞进上下文就是浪费。 */
export function summarizeProbe(data: any) {
  const media = data?.media || {};
  const formats = Array.isArray(data?.formats) ? data.formats : [];
  return {
    ok: !!data?.ok,
    platform: data?.platform || null,
    engine: data?.engine || null,
    title: media.title || '',
    author: media.author || '',
    duration_ms: media.duration_ms ?? null,
    parts: (media.parts || []).map((p: any) => ({
      index: p.index, title: p.title, url: p.url, cid: p.cid, selected: p.selected,
    })),
    formats: formats.map((f: any) => ({
      id: f.id, label: f.label, ext: f.ext,
      width: f.width ?? null, height: f.height ?? null,
      bytes: f.bytes ?? null, bitrate: f.bitrate ?? null,
      available: f.available !== false,
      reason: f.reason || null,
      recommended: !!f.recommended,
    })),
    warnings: (data?.warnings || []).slice(0, 5),
  };
}

export function summarizeAlbum(data: any) {
  const album = data?.album || {};
  return {
    ok: !!data?.ok,
    title: album.title || '',
    kind: album.kind || null,
    total: album.total ?? null,
    offset: data?.offset ?? 0,
    hasMore: !!data?.hasMore,
    nextOffset: data?.nextOffset ?? null,
    tracks: (data?.tracks || []).map((t: any) => ({
      id: t.id, title: t.title, author: t.author, url: t.url,
    })),
    warnings: (data?.warnings || []).slice(0, 5),
  };
}

/** 音乐按条目偏移，B站按页取。页中开始时只返回本页剩余条目，让 nextOffset 正好落在下一页。 */
function summarizeCollection(data: CollectionPage, offset: number) {
  const start = (data.page - 1) * data.pageSize;
  return {
    ok: true, title: data.title, kind: data.kind, total: data.total, offset,
    hasMore: data.hasMore, nextOffset: data.hasMore ? start + data.pageSize : null,
    tracks: data.items.slice(offset - start).map(item => ({
      id: item.bvid, title: item.title, author: item.author, url: item.url, state: item.state,
    })),
    warnings: [],
  };
}

export function summarizeJob(job: Job | null | undefined) {
  if (!job) return null;
  return {
    id: job.id,
    name: job.name || null,
    status: job.status,
    percent: job.percent,
    bytes: job.bytes,
    path: job.path || null,
    formatId: job.formatId,
    actualFormat: job.actualFormat ?? null,
    skipped: job.skipped ?? null,
    srt: job.srt ?? null,
    srtStatus: job.srtStatus ?? null,
    srtCid: job.srtCid ?? null,
    srtCount: job.srtCount ?? null,
    srtLang: job.srtLang ?? null,
    srtReason: job.srtReason ?? null,
    coverPath: job.coverPath ?? null,
    lyricsFiles: job.lyricsFiles ?? null,
    ...shopImageFields(job),
    danmakuXml: job.danmakuXml ?? null,
    danmakuAss: job.danmakuAss ?? null,
    danmakuCount: job.danmakuCount ?? null,
    warnings: job.warnings || [],
    error: job.error || null,
  };
}

const okText = (value: unknown): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const errText = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

/** 把 HTTP 层的错误翻成模型能照做的一句话，保留原 code 与 next_action。 */
function errorText(data: any, status: number): string {
  const e = data?.error || {};
  const code = e.code || `http_${status}`;
  const msg = e.message || `接口返回 HTTP ${status}`;
  const next = e.next_action ? `；下一步：${e.next_action}` : '';
  return `${code}: ${msg}${next}`;
}

export interface RpcDeps {
  /** 调本地 HTTP 接口；测试里换成桩。`path` 形如 `/api/probe`。 */
  call: (path: string, init?: { method?: string; body?: unknown }) => Promise<{ status: number; data: any }>;
  /** 等任务到终态（`get` 的 wait_ms 用）；测试里可立即返回。 */
  waitForJob?: (id: string, timeoutMs: number) => Promise<any>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 默认的「等任务到终态」：每 500ms 查一次，超时就把当前快照还回去（不假装成功）。 */
export function makeWaiter(deps: Pick<RpcDeps, 'call'>) {
  return async (id: string, timeoutMs: number) => {
    const until = Date.now() + Math.max(0, timeoutMs);
    for (;;) {
      const { status, data } = await deps.call(`/api/jobs/${id}`);
      if (!data?.ok) throw new Error(errorText(data, status));
      const job = data?.job;
      if (job && ['done', 'failed', 'cancelled'].includes(job.status)) return job;
      if (Date.now() >= until) return job || null;
      await sleep(500);
    }
  };
}

async function callTool(name: string, args: any, deps: RpcDeps): Promise<ToolResult> {
  try {
    if (name === 'probe') {
      const url = String(args?.url || '').trim();
      if (!url) return errText('bad_input: url 不能为空');
      const { status, data } = await deps.call('/api/probe', { method: 'POST', body: { url } });
      if (!data?.ok) return errText(errorText(data, status));
      return okText(summarizeProbe(data));
    }

    if (name === 'get') {
      const url = String(args?.url || '').trim();
      if (!url) return errText('bad_input: url 不能为空');
      if ((args?.lyrics_only || args?.lyrics_translate) && platformOf(url) !== 'netease') {
        return errText('bad_input: 歌词选项仅支持网易云');
      }
      const body = {
        url,
        formatIds: [String(args?.format_id || '')],
        subs: args?.subs === true,
        danmaku: args?.danmaku === true,
        cover: args?.cover === true,
        lyricsOnly: args?.lyrics_only === true,
        lyricsTranslate: args?.lyrics_translate === true,
      };
      const { status, data } = await deps.call('/api/jobs', { method: 'POST', body });
      if (!data?.ok) return errText(errorText(data, status));
      const job = data.job || (data.jobs || [])[0];
      if (!job?.id) return errText('unexpected: 建任务没有返回 id');
      const waitMs = Math.min(600_000, Math.max(0, Number(args?.wait_ms) || 0));
      if (!waitMs) return okText({ job_id: job.id, status: job.status, hint: '用 jobs 工具查进度' });
      const waiter = deps.waitForJob || makeWaiter(deps);
      const done = await waiter(job.id, waitMs);
      const summary = summarizeJob(done);
      if (done?.status === 'cancelled') return errText(`cancelled: 任务 ${job.id} 已取消`);
      if (done?.status === 'failed') {
        return errText(done.error ? errorText(done, 500) : `failed: 任务 ${job.id} 下载失败`);
      }
      if (done?.status !== 'done') {
        return okText({ ...summary, job_id: job.id, hint: `等满 ${waitMs}ms 仍未结束，用 jobs 继续查` });
      }
      return okText(summary);
    }

    if (name === 'album') {
      const url = String(args?.url || '').trim();
      if (!url) return errText('bad_input: url 不能为空');
      const offset = Number(args?.offset ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0) return errText('bad_input: offset 必须是非负整数');
      if (platformOf(url) === 'bilibili') {
        const page = Math.floor(offset / COLLECTION_PAGE_SIZE) + 1;
        const { status, data } = await deps.call('/api/collection', {
          method: 'POST', body: { url: firstUrl(url) || url, page },
        });
        if (!data?.ok) return errText(errorText(data, status));
        return okText(summarizeCollection(data, offset));
      }
      const body = { url, offset };
      const { status, data } = await deps.call('/api/album', { method: 'POST', body });
      if (!data?.ok) return errText(errorText(data, status));
      return okText(summarizeAlbum(data));
    }

    if (name === 'jobs') {
      const id = String(args?.id || '').trim();
      const { status, data } = await deps.call(id ? `/api/jobs/${id}` : '/api/jobs');
      if (!data?.ok) return errText(errorText(data, status));
      if (id) return okText(summarizeJob(data.job));
      const list = (data.jobs || []).slice(-20).map(summarizeJob);
      return okText({ count: (data.jobs || []).length, recent: list, warnings: data.warnings || [] });
    }

    return errText(`unknown_tool: ${name}`);
  } catch (err) {
    return errText(`error: ${(err as Error).message || String(err)}`);
  }
}

/** 处理一条 JSON-RPC 消息；通知（无 id）返回 null。 */
export async function handleRpc(msg: any, deps: RpcDeps): Promise<any | null> {
  const id = msg?.id;
  const isNotification = id === undefined || id === null;
  const reply = (result: unknown) => (isNotification ? null : { jsonrpc: '2.0', id, result });
  const fail = (code: number, message: string) => (isNotification
    ? null
    : { jsonrpc: '2.0', id, error: { code, message } });

  const method = String(msg?.method || '');

  if (method === 'initialize') {
    return reply({
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
    });
  }
  if (method === 'notifications/initialized' || method.startsWith('notifications/')) return null;
  if (method === 'ping') return reply({});
  if (method === 'tools/list') return reply({ tools: TOOLS });
  if (method === 'tools/call') {
    const name = String(msg?.params?.name || '');
    const args = msg?.params?.arguments || {};
    const result = await callTool(name, args, deps);
    // MCP：工具级失败放在 result.isError，而不是 JSON-RPC error——否则宿主会当成协议故障
    return reply(result);
  }
  return fail(-32601, `Method not found: ${method}`);
}

/** 一条输入行 → 响应对象；空行/坏 JSON 也给出可诊断的答复。 */
export async function handleLine(line: string, deps: RpcDeps): Promise<any | null> {
  const text = String(line || '').trim();
  if (!text) return null;
  let msg: any;
  try {
    msg = JSON.parse(text);
  } catch {
    return { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } };
  }
  return handleRpc(msg, deps);
}

/** 后端句柄：要么连已有实例，要么自己拉起一个。 */
export interface Backend {
  base: string;
  token: string;
  call: (path: string, init?: { method?: string; body?: unknown }) => Promise<{ status: number; data: any }>;
  stop: () => void;
}

export function httpCaller(base: string, token: string) {
  return async (path: string, init?: { method?: string; body?: unknown }) => {
    const res = await fetch(`${base}${path}`, {
      method: init?.method || 'GET',
      headers: {
        'x-vdl-token': token,
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: init?.body ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(120_000),
    });
    const data = await res.json().catch(() => null);
    return { status: res.status, data };
  };
}

/**
 * 拿一个可用后端。优先复用（`VDACC_TOKEN` 存在时），否则**在本进程内**起一个。
 *
 * 内嵌而不是 spawn：spawn 的写法编成 exe 就跑不了（既没有 `server.ts` 也不保证有 bun）。
 * 内嵌的代价是服务器的日志会写 stdout，所以这里先把 `console.log` 改道到 stderr。
 */
export async function ensureBackend(): Promise<Backend> {
  const envBase = (process.env.VDACC_BASE_URL || '').trim().replace(/\/$/, '');
  const envToken = (process.env.VDACC_TOKEN || '').trim();
  if (envToken) {
    const base = envBase || 'http://127.0.0.1:8780';
    return { base, token: envToken, call: httpCaller(base, envToken), stop: () => {} };
  }

  const token = randomBytes(8).toString('hex');
  const restoreStdout = silenceStdout();
  let server: { port: number; stop: (force?: boolean) => void } | null = null;
  try {
    const { startServer } = await import('./server');
    // port 0：让系统分配，避免和用户已经开着的 8780 撞车
    server = startServer({ port: 0, token, lan: false, open: false }) as unknown as typeof server;
  } catch (err) {
    restoreStdout();
    throw new Error(`内嵌后端启动失败：${(err as Error).message}`);
  }

  const base = `http://127.0.0.1:${server!.port}`;
  const stop = () => {
    try { server?.stop(true); } catch { /* 已经停了 */ }
    restoreStdout();
  };
  process.on('exit', stop);
  return { base, token, call: httpCaller(base, token), stop };
}

async function main() {
  const backend = await ensureBackend();
  const deps: RpcDeps = { call: backend.call };
  const rl = createInterface({ input: process.stdin });
  const write = (msg: unknown) => process.stdout.write(`${JSON.stringify(msg)}\n`);

  // stdin 关闭（`echo ... | mcp` 或宿主退出）时不能立刻 exit：
  // 还有在飞的请求会把结果写丢，实测就是这样丢了 tools/call 的响应。
  let inflight = 0;
  let closed = false;
  const shutdown = () => {
    backend.stop();
    // 让 stdout 把最后一条写完再退（直接 exit 可能截断管道）
    setTimeout(() => process.exit(0), 20);
  };

  rl.on('line', (line) => {
    inflight += 1;
    void handleLine(line, deps)
      .then((res) => { if (res) write(res); })
      .catch((err) => write({
        jsonrpc: '2.0', id: null,
        error: { code: -32603, message: `Internal error: ${(err as Error).message}` },
      }))
      .finally(() => {
        inflight -= 1;
        if (closed && inflight === 0) shutdown();
      });
  });
  rl.on('close', () => {
    closed = true;
    if (inflight === 0) shutdown();
  });
  process.on('SIGINT', shutdown);
}

if (import.meta.main) {
  main().catch((err) => {
    process.stderr.write(`vdacc mcp 启动失败：${(err as Error).message}\n`);
    process.exit(1);
  });
}
