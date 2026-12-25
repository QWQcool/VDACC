/**
 * 抖音商城商品页抓取（node + playwright-core + 系统 Edge）。
 *
 * 为什么必须过浏览器：商品数据来自 `aweme/v2/shop/promotion/pack/h5/`，URL 上挂着
 * `a_bogus` + `verifyFp`，是页面 JS 现算的；直接请求 `product/detail?id=` 只回 44 字节错误。
 *
 * **必须加 `--disable-blink-features=AutomationControlled`**（2026-11-29 实测）：
 * 不加时抖音识别出自动化，页面只给骨架 —— 详情容器在、但一张图都不渲染
 * （`detailBoxFound:true` / `imgCount:0`）。加上后同一页面渲染出 31 个 img。
 *
 * 详情长图**不在接口里**：`pack/detail` 恒返回 200 + 空 body（连页面自己重放都拿不到），
 * 详情在 DOM 的 `.product-big-img-list img`（选择器来自 Greasy Fork 脚本 467585），
 * 需要先滚到详情区触发懒加载。
 *
 * 登录态：读 `%LOCALAPPDATA%\vdl\auth\douyin.json`（`vdl auth douyin` 落下），没有也照跑。
 *
 * 输出：stdout 一行 JSON
 *   `{ ok, finalUrl, loggedIn, pack, packUrl, detailImages[], detailBoxFound, detailStatus, detailLen }`
 *   失败时 `{ ok:false, error, ... }`。
 *
 * 参数：node crawl.cjs <url> [timeoutMs]
 */
const { chromium } = require('playwright-core');
const { existsSync } = require('node:fs');
const { homedir } = require('node:os');
const { delimiter, join } = require('node:path');

const URL_ARG = process.argv[2];
const TIMEOUT = Number(process.argv[3] || 45000);
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const PACK_RE = /\/aweme\/v2\/shop\/promotion\/pack\/h5\//;
const DETAIL_RE = /\/aweme\/v2\/shop\/promotion\/pack\/detail\//;
const DETAIL_IMG_SEL = '.product-big-img-list img';
const DETAIL_BOX_SEL = '.detail-container__components, .partial-detail-wrapper, .product-big-img-list';

// storage_state 路径与 auth.ts / auth-node.mjs 保持一致
const DATA_ROOT = process.env.LOCALAPPDATA || process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
const AUTH_DIR = process.env.VDL_AUTH_DIR || join(DATA_ROOT, 'vdl', 'auth');
const STATE = join(AUTH_DIR, 'douyin.json');
const hasState = existsSync(STATE);

function findBrowser() {
  const pref = (process.env.VDL_BROWSER || '').trim();
  if (pref && pref !== 'default' && existsSync(pref)) return pref;

  const candidates = [];
  if (process.platform === 'win32') {
    const edgeRoots = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
    const chromeRoots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean);
    for (const root of edgeRoots) candidates.push(join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    for (const root of chromeRoots) candidates.push(join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  } else if (process.platform === 'darwin') {
    const appRoots = ['/Applications', join(homedir(), 'Applications')];
    for (const root of appRoots) candidates.push(join(root, 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge'));
    for (const root of appRoots) candidates.push(join(root, 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'));
    for (const root of appRoots) candidates.push(join(root, 'Chromium.app', 'Contents', 'MacOS', 'Chromium'));
  } else {
    candidates.push(
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-stable',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
    );
    const pathDirs = (process.env.PATH || '').split(delimiter).filter(Boolean);
    for (const name of ['microsoft-edge', 'microsoft-edge-stable', 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
      for (const dir of pathDirs) candidates.push(join(dir, name));
    }
  }
  return candidates.find((p) => p && existsSync(p));
}

const out = (obj) => { process.stdout.write(JSON.stringify(obj) + '\n'); };

/**
 * 滚到详情区并等图片渲染；拿不到就返回空数组。
 * 详情图是加分项，不该让它把整个抓取搞失败。
 */
async function grabDetailImages(page) {
  let boxFound = false;
  for (let i = 0; i < 12; i += 1) {
    boxFound = await page.evaluate((sel) => !!document.querySelector(sel), DETAIL_BOX_SEL).catch(() => false);
    if (boxFound) break;
    await page.waitForTimeout(800);
  }
  if (!boxFound) return { images: [], boxFound: false };

  // 滚到详情容器（不是 body 底部），触发懒加载
  await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (el) el.scrollIntoView({ block: 'start' });
  }, DETAIL_BOX_SEL).catch(() => {});
  await page.waitForTimeout(1500);

  let urls = [];
  for (let i = 0; i < 10; i += 1) {
    await page.evaluate(() => window.scrollBy(0, 900)).catch(() => {});
    await page.waitForTimeout(700);
    urls = await page.evaluate((sel) => [...document.querySelectorAll(sel)]
      .map((i) => i.currentSrc || i.src || '')
      .filter(Boolean), DETAIL_IMG_SEL).catch(() => []);
    if (urls.length) break;
  }
  return { images: [...new Set(urls)], boxFound: true };
}

(async () => {
  if (!URL_ARG) { out({ ok: false, error: 'missing url' }); return; }

  let browser;
  try {
    const exe = findBrowser();
    browser = await chromium.launch({
      ...(exe ? { executablePath: exe } : { channel: 'msedge' }),
      headless: true,
      // 关键：不加这个，抖音识别自动化后只给骨架页（详情区一张图都没有）
      args: ['--disable-blink-features=AutomationControlled'],
    });
  } catch (err) {
    out({ ok: false, error: `启动浏览器失败（需系统 Edge / Chrome / Chromium 或设置 VDL_BROWSER）：${err.message}` });
    return;
  }

  try {
    const opts = {
      userAgent: UA,
      viewport: { width: 414, height: 896 },
      isMobile: true,
      hasTouch: true,
    };
    // 有登录态就带上；没有也照跑，主图不依赖登录
    if (hasState) opts.storageState = STATE;
    const ctx = await browser.newContext(opts);
    const page = await ctx.newPage();

    let resolvePack;
    const packPromise = new Promise((resolve) => { resolvePack = resolve; });
    let resolveDetail;
    const detailPromise = new Promise((resolve) => { resolveDetail = resolve; });

    page.on('response', (res) => {
      const u = res.url();
      if (PACK_RE.test(u)) {
        res.json().then((json) => resolvePack({ pack: json, url: u })).catch(() => {});
        return;
      }
      if (DETAIL_RE.test(u)) {
        // 被降级/未登录时这里是 0 字节，res.json() 必失败，所以按文本收
        res.text()
          .then((t) => resolveDetail({ text: t, url: u, status: res.status() }))
          .catch(() => {});
      }
    });

    const navigated = page.goto(URL_ARG, { waitUntil: 'domcontentloaded', timeout: TIMEOUT })
      .then(() => page.url())
      .catch((err) => { throw new Error(`打开页面失败：${err.message.split('\n')[0]}`); });

    await navigated;

    const hit = await Promise.race([
      packPromise,
      new Promise((resolve) => setTimeout(() => resolve(null), TIMEOUT)),
    ]);

    const detailHit = await Promise.race([
      detailPromise,
      new Promise((resolve) => setTimeout(() => resolve(null), 3000)),
    ]);

    if (!hit || !hit.pack) {
      // 兜底：有的场景 pack 被缓存、不再走网络，从 DOM 里捞标题与图片
      const dom = await page.evaluate(() => ({
        title: (document.title || '').trim(),
        images: [...new Set([...document.images].map((i) => i.currentSrc || i.src).filter((u) => /ecom-shop-material|item\.ecombdimg/.test(u)))],
      })).catch(() => ({ title: '', images: [] }));
      out({
        ok: false,
        error: '没有抓到商品数据包（可能是登录墙/风控页）',
        finalUrl: page.url(),
        loggedIn: hasState,
        dom,
      });
      return;
    }

    const detail = await grabDetailImages(page);

    out({
      ok: true,
      finalUrl: page.url(),
      loggedIn: hasState,
      pack: hit.pack,
      packUrl: hit.url,
      detailImages: detail.images,
      detailBoxFound: detail.boxFound,
      detailStatus: detailHit ? detailHit.status : null,
      detailLen: detailHit ? (detailHit.text || '').length : 0,
    });
  } catch (err) {
    out({ ok: false, error: err.message || String(err), loggedIn: hasState });
  } finally {
    await browser.close().catch(() => {});
  }
})();
