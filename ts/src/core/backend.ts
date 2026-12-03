import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { configPath } from './config';
import { writeJsonAtomic } from './storage';

export function jobStorePath() {
  return resolve(process.env.VDL_STORE || join(dirname(configPath()), 'ts-jobs.json'));
}

// 令牌只保存在用户目录。自定义历史路径时也不能把令牌写到下载目录或仓库。
function descriptorPath() {
  const path = jobStorePath();
  const key = createHash('sha256').update(process.platform === 'win32' ? path.toLowerCase() : path).digest('hex');
  return join(dirname(configPath()), 'run', key + '.json');
}

export interface Endpoint {
  base: string;
  token: string;
}

/** SQLite 写锁由系统在退出时回收，两个冷启动进程和崩溃重启走同一条路径。 */
export function claimStore() {
  const store = jobStorePath();
  mkdirSync(dirname(store), { recursive: true });
  const lock = new Database(store + '.owner.sqlite', { create: true });
  try {
    lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
  } catch (err) {
    lock.close();
    if ((err as { code?: string }).code === 'SQLITE_BUSY') return null;
    throw err;
  }
  const file = descriptorPath();
  const instance = randomUUID();
  const release = () => {
    process.off('exit', release);
    try { rmSync(file, { force: true }); } finally { lock.close(); }
  };
  process.once('exit', release);
  return {
    instance, release,
    publish(port: number, token: string) {
      writeJsonAtomic(file, { port, token, instance });
    },
  };
}

function readDescriptor() {
  let record: { port: number; token: string; instance: string };
  try {
    record = JSON.parse(readFileSync(descriptorPath(), 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' || err instanceof SyntaxError) return null;
    throw err;
  }
  if (!record || !Number.isInteger(record.port) || record.port < 1 || record.port > 65535
      || typeof record.token !== 'string' || !record.token || typeof record.instance !== 'string' || !record.instance) return null;
  return record;
}

/** 停止后等原记录被清理，避免调用方紧接着重新启动却遇到尚未释放的写锁。 */
export async function waitForShutdown(endpoint: Endpoint) {
  const deadline = Date.now() + 5000;
  while (readDescriptor()?.token === endpoint.token) {
    if (Date.now() >= deadline) throw new Error('后台仍在关闭，请稍后重试');
    await Bun.sleep(50);
  }
}

/** 旧端口可能已被别的服务复用。先核对本次启动的公开标识，再把令牌交给本机服务。 */
export async function discoverBackend(): Promise<Endpoint | null> {
  const record = readDescriptor();
  if (!record) return null;
  const base = `http://127.0.0.1:${record.port}`;
  try {
    const response = await fetch(base + '/.well-known/vdacc-instance', {
      redirect: 'error', signal: AbortSignal.timeout(2000),
    });
    if (response.ok && await response.text() === record.instance) return { base, token: record.token };
  } catch { /* 进程刚退出或仍在启动 */ }
  return null;
}

/** 另一进程可能已拿到写锁，尚未发布监听地址。等待期间只读发现记录。 */
export async function waitForBackend(): Promise<Endpoint> {
  const deadline = Date.now() + 12_000;
  do {
    const endpoint = await discoverBackend();
    if (endpoint) return endpoint;
    await Bun.sleep(100);
  } while (Date.now() < deadline);
  throw new Error('共享后台未就绪。请运行 bun ts/src/server.ts 检查任务历史、用户目录权限和启动错误。');
}
