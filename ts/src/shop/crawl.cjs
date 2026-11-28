/**
 * 抖音商城商品页抓取（node + playwright-core + 系统 Edge）。
 *
 * 为什么必须过浏览器：商品数据来自 `aweme/v2/shop/promotion/pack/h5/`，URL 上挂着
 * `a_bogus` + `verifyFp`，是页面 JS 现算的；直接请求 `product/detail?id=` 只回 44 字节错误。
 *
 * 登录态：读 `%LOCALAPPDATA%\vdl\auth\douyin.json`（`vdl auth douyin` 落下）。
 * **主图不需要登录**；详情长图需要 —— 未登录时 `pack/detail` 回 200 + 空 body，
 * `product/detail` 直接回 `{"code":10002,"message":"用户未登录"}`。
 * 没有登录文件也照跑，只是 `detail` 会是 null。
 *
 * 输出：stdout 一行 JSON
 *   `{ ok, finalUrl, loggedIn, pack, packUrl, detail, detailUrl, detailStatus }`
 *   失败时 `{ ok:false, error, ... }`。`detail` 是**原始文本**，解析留给父进程
 *   （未登录时是空串，不是合法 JSON）。
 *
 * 参数：node crawl.cjs <url> [timeoutMs]
 */
const { chromium } = require('playwright-core');
const { existsSync } = require('node:fs');
const { join } = require('node:path');

const URL_ARG = process.argv[2];
const TIMEOUT = Number(process.argv[3] || 45000);
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const PACK_RE = /\/aweme\/v2\/shop\/promotion\/pack\/h5\//;
const DETAIL_RE = /\/aweme\/v2\/shop\/promotion\/pack\/detail\//;

// storage_state 路径与 auth.ts / auth-node.mjs 保持一致
const STATE = join(process.env.LOCALAPPDATA || '', 'vdl', 'auth', 'douyin.json');
const hasState = existsSync(STATE);

const out = (obj) => { process.stdout.write(JSON.stringify(obj) + '\n'); };

(async () => {
  if (!URL_ARG) { out({ ok: false, error: 'missing url' }); return; }

  let browser;
  try {
    browser = await chromium.launch({ channel: 'msedge', headless: true });
  } catch (err) {
    out({ ok: false, error: `启动 Edge 失败：${err.message}` });
    return;
  }

  try {
    const opts = {
      userAgent: UA,
      viewport: { width: 414, height: 896 },
      isMobile: true,
      hasTouch: true,
    };
    // 有登录态就带上（详情长图要用）；没有也照跑，主图不依赖登录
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
        // 未登录时这里是 0 字节，res.json() 必失败，所以按文本收，解析交给父进程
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

    // 详情接口是懒加载的，不等满 TIMEOUT，最多再给 6 秒
    const detailHit = await Promise.race([
      detailPromise,
      new Promise((resolve) => setTimeout(() => resolve(null), 6000)),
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

    out({
      ok: true,
      finalUrl: page.url(),
      loggedIn: hasState,
      pack: hit.pack,
      packUrl: hit.url,
      detail: detailHit ? detailHit.text : null,
      detailUrl: detailHit ? detailHit.url : null,
      detailStatus: detailHit ? detailHit.status : null,
    });
  } catch (err) {
    out({ ok: false, error: err.message || String(err), loggedIn: hasState });
  } finally {
    await browser.close().catch(() => {});
  }
})();
