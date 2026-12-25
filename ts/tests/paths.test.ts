import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  appDataDir, authDir, browserCandidates, componentsDir, findChromiumBrowser, revealCommand,
} from '../src/core/paths';
import { ytdlpAssetName } from '../src/engines/generic';

const ROOT = join(import.meta.dir, '..', '..');

describe('跨平台用户目录与组件路径', () => {
  test('优先级：LOCALAPPDATA -> XDG_DATA_HOME -> ~/.local/share，绝不产出相对路径', () => {
    expect(appDataDir({ LOCALAPPDATA: '/win/local', XDG_DATA_HOME: '/xdg' }, '/home/u'))
      .toBe(join('/win/local', 'vdl'));
    expect(appDataDir({ XDG_DATA_HOME: '/xdg' }, '/home/u'))
      .toBe(join('/xdg', 'vdl'));
    expect(appDataDir({}, '/home/u'))
      .toBe(join('/home/u', '.local', 'share', 'vdl'));
    expect(componentsDir({}, '/home/u'))
      .toBe(join('/home/u', '.local', 'share', 'vdl', 'components'));
  });

  test('authDir 尊重 VDL_AUTH_DIR，未设置时落在 appDataDir/auth', () => {
    expect(authDir({ VDL_AUTH_DIR: '/custom/auth', LOCALAPPDATA: '/win/local' }, '/home/u'))
      .toBe('/custom/auth');
    expect(authDir({}, '/home/u'))
      .toBe(join('/home/u', '.local', 'share', 'vdl', 'auth'));
  });

  test('ytdlpAssetName 覆盖 win32 / darwin / linux(x64 & arm64)', () => {
    expect(ytdlpAssetName('win32', 'x64')).toBe('yt-dlp.exe');
    expect(ytdlpAssetName('darwin', 'arm64')).toBe('yt-dlp_macos');
    expect(ytdlpAssetName('linux', 'arm64')).toBe('yt-dlp_linux_aarch64');
    expect(ytdlpAssetName('linux', 'x64')).toBe('yt-dlp_linux');
  });
});

describe('跨平台浏览器探测与文件管理器定位', () => {
  test('browserCandidates 在 win32 / darwin / linux 返回各自平台候选', () => {
    const win = browserCandidates('win32', {
      'ProgramFiles(x86)': 'C:\\PF86',
      ProgramFiles: 'C:\\PF',
      LOCALAPPDATA: 'C:\\Local',
    }, 'C:\\Users\\u');
    expect(win[0]).toContain('msedge.exe');
    expect(win.some((p) => p.includes('chrome.exe'))).toBe(true);

    const mac = browserCandidates('darwin', {}, '/Users/demo');
    expect(mac).toContain(join('/Applications', 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge'));
    expect(mac).toContain(join('/Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'));
    expect(mac).toContain(join('/Users/demo', 'Applications', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'));

    const linux = browserCandidates('linux', { PATH: '/opt/bin:/usr/local/bin' }, '/home/demo');
    expect(linux).toContain('/usr/bin/microsoft-edge');
    expect(linux).toContain('/usr/bin/google-chrome');
    expect(linux).toContain('/usr/bin/chromium');
    expect(linux).toContain(join('/opt/bin', 'google-chrome'));
  });

  test('findChromiumBrowser 优先尊重非 default 的 VDL_BROWSER', () => {
    const picked = findChromiumBrowser({
      platform: 'linux',
      env: { VDL_BROWSER: '/custom/browser' },
      exists: (p) => p === '/custom/browser' || p === '/usr/bin/google-chrome',
    });
    expect(picked).toBe('/custom/browser');

    const fallback = findChromiumBrowser({
      platform: 'linux',
      env: { VDL_BROWSER: 'default' },
      exists: (p) => p === '/usr/bin/chromium',
    });
    expect(fallback).toBe('/usr/bin/chromium');
  });

  test('revealCommand 按平台区分文件与目录', () => {
    expect(revealCommand('C:\\out\\a.mp4', false, 'win32'))
      .toEqual({ command: 'explorer.exe', args: ['/select,', 'C:\\out\\a.mp4'] });
    expect(revealCommand('/Users/u/out/a.mp4', false, 'darwin'))
      .toEqual({ command: 'open', args: ['-R', '/Users/u/out/a.mp4'] });
    expect(revealCommand('/home/u/out/a.mp4', false, 'linux'))
      .toEqual({ command: 'xdg-open', args: ['/home/u/out'] });
    expect(revealCommand('/home/u/out', true, 'linux'))
      .toEqual({ command: 'xdg-open', args: ['/home/u/out'] });
  });
});

describe('独立 Node 子进程脚本跨平台守卫', () => {
  test('auth-node.mjs 与 shop/crawl.cjs 不含裸 LOCALAPPDATA 空回退，且保留反自动化参数', () => {
    const authNode = readFileSync(join(ROOT, 'ts', 'src', 'auth-node.mjs'), 'utf8');
    const crawl = readFileSync(join(ROOT, 'ts', 'src', 'shop', 'crawl.cjs'), 'utf8');
    for (const [name, text] of [['auth-node.mjs', authNode], ['crawl.cjs', crawl]] as const) {
      expect(text.includes("join(process.env.LOCALAPPDATA || '', 'vdl'"), `${name} 不应裸回退空串`).toBe(false);
      expect(text).toContain('XDG_DATA_HOME');
      expect(text).toContain('VDL_AUTH_DIR');
      expect(text).toContain('findBrowser');
    }
    expect(crawl).toContain('--disable-blink-features=AutomationControlled');
  });
});
