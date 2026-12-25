/**
 * 桌面端跨平台用户目录、浏览器探测与「显示文件」命令构造。
 *
 * 注意：本模块依赖 `node:fs` / `node:os` / `node:path`，仅限桌面 Bun 入口使用，
 * 严禁被 `mobile/android/engine/` 共享模块引用。
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * 解析应用数据根目录（`.../vdl`）。
 *
 * 优先级：`LOCALAPPDATA`（Windows 与既有测试隔离）→ `XDG_DATA_HOME` → `~/.local/share`。
 * 杜绝在未设置 `LOCALAPPDATA` 的 macOS / Linux 上拼出相对路径 `vdl/...`。
 */
export function appDataDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const root = env.LOCALAPPDATA || env.XDG_DATA_HOME || join(home, '.local', 'share');
  return join(root, 'vdl');
}

/** 独立凭据目录：测试/冒烟可通过 `VDL_AUTH_DIR` 覆盖隔离。 */
export function authDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  return env.VDL_AUTH_DIR || join(appDataDir(env, home), 'auth');
}

/** 可选组件目录（如按需下载的 `yt-dlp`）。 */
export function componentsDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  return join(appDataDir(env, home), 'components');
}

const POSIX_BROWSER_NAMES = [
  'microsoft-edge',
  'microsoft-edge-stable',
  'google-chrome',
  'google-chrome-stable',
  'chromium',
  'chromium-browser',
];

/** 返回当前平台上常见 Chromium 系浏览器的候选可执行路径（Edge 优先，其次 Chrome / Chromium）。 */
export function browserCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string[] {
  const out: string[] = [];
  const push = (p: string | undefined) => {
    if (p && !out.includes(p)) out.push(p);
  };

  if (platform === 'win32') {
    const edgeRoots = [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA].filter(Boolean) as string[];
    const chromeRoots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean) as string[];
    for (const root of edgeRoots) push(join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    for (const root of chromeRoots) push(join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    return out;
  }

  if (platform === 'darwin') {
    const appRoots = ['/Applications', join(home, 'Applications')];
    for (const root of appRoots) push(join(root, 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge'));
    for (const root of appRoots) push(join(root, 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'));
    for (const root of appRoots) push(join(root, 'Chromium.app', 'Contents', 'MacOS', 'Chromium'));
    return out;
  }

  const fixed = [
    '/usr/bin/microsoft-edge',
    '/usr/bin/microsoft-edge-stable',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
  ];
  for (const p of fixed) push(p);

  const pathVar = env.PATH || '';
  if (pathVar) {
    const pathSep = platform === 'win32' ? ';' : ':';
    const dirs = pathVar.split(pathSep).filter(Boolean);
    for (const name of POSIX_BROWSER_NAMES) {
      for (const dir of dirs) push(join(dir, name));
    }
  }
  return out;
}

/** 查找可用的 Chromium 系浏览器；尊重非 `default` 的 `VDL_BROWSER` 显式路径。 */
export function findChromiumBrowser(opts: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  exists?: (path: string) => boolean;
} = {}): string | undefined {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const exists = opts.exists ?? existsSync;

  const pref = (env.VDL_BROWSER || '').trim();
  if (pref && pref !== 'default' && exists(pref)) return pref;

  for (const candidate of browserCandidates(platform, env, home)) {
    if (exists(candidate)) return candidate;
  }
  return undefined;
}

/** 构造跨平台「在文件管理器中定位/打开」命令。 */
export function revealCommand(
  target: string,
  isDir: boolean,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
  if (platform === 'win32') {
    return { command: 'explorer.exe', args: ['/select,', target] };
  }
  if (platform === 'darwin') {
    return { command: 'open', args: ['-R', target] };
  }
  return { command: 'xdg-open', args: [isDir ? target : dirname(target)] };
}
