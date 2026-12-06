/**
 * 登录站点配置（**唯一来源**）。
 *
 * 为什么单独抽一个 .mjs：登录实际由 `auth-node.mjs` 用 node 执行（playwright-core 在 Bun 下
 * WebSocket 握手不返回），而 `auth.ts` 跑在 Bun 里。两边都要这份表，之前各存一份副本，
 * 新增站点要改两处——现在统一到这里，`.ts` 与 `.mjs` 都能直接 import。
 *
 * keys 是「判定登录成功」的 cookie 名（只看存在，不校验值）。
 * domain 用于登录后只落该站点的 cookie（避免把 B站 与抖音的混在一个文件里）。
 */
export const SITES = {
  bilibili: {
    url: 'https://www.bilibili.com/',
    keys: ['SESSDATA', 'DedeUserID'],
    label: 'B站',
    domain: 'bilibili.com',
  },
  netease: {
    url: 'https://music.163.com/',
    keys: ['MUSIC_U'],
    label: '网易云',
    domain: '163.com',
  },
  qq: {
    // 扫码入口在首页右上角「登录」；login() 里会尝试点一下，点不到就手点
    url: 'https://y.qq.com/',
    keys: ['qm_keyst'],
    label: 'QQ音乐',
    domain: 'qq.com',
  },
  douyin: {
    // 2026-11-28 加：商城详情长图需要登录态（`promotion/pack/detail` 未登录返回 200 + 空 body，
    // `product/detail` 直接回 {"code":10002,"message":"用户未登录"}）。
    // 登录页用首页，右上角「登录」→ 扫码/手机号；`sessionid` 是 web 登录后的核心会话 cookie。
    url: 'https://www.douyin.com/',
    keys: ['sessionid'],
    label: '抖音',
    domain: 'douyin.com',
  },
  xiaohongshu: {
    // 小红书匿名带 xsec_token 即可解析公开笔记；可选登录用于风控放宽或账号可见内容。
    url: 'https://www.xiaohongshu.com/explore',
    keys: ['web_session'],
    label: '小红书',
    domain: 'xiaohongshu.com',
  },
};
