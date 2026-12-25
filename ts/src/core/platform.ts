export type Platform =
  | 'douyin' | 'douyin-shop' | 'xiaohongshu' | 'wechat' | 'netease' | 'bilibili'
  | 'qq' | 'kuwo' | 'kugou' | 'podcast' | 'sniff' | 'unsupported';

const PODCAST_RSS_HOSTS = [
  'feed.xyzfm.space',
  'feeds.fireside.fm',
  'feeds.transistor.fm',
  'feeds.megaphone.fm',
  'feeds.simplecast.com',
  'feeds.buzzsprout.com',
  'feeds.captivate.fm',
  'feeds.acast.com',
  'feeds.soundcloud.com',
  'feeds.npr.org',
  'feeds.podbean.com',
  'rss.art19.com',
];
const MEDIA_EXT_RE = /\.(?:mp3|m4a|aac|flac|ogg|opus|wav|mp4|mkv|webm|mov|m3u8|flv|ts)$/i;

/** 严格识别播客 RSS/Atom 订阅或本内核生成的 `#vdacc-ep=` 单集规范链接，不误抢媒体直链。 */
export function isPodcastRssLikeUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (!['http:', 'https:'].includes(u.protocol)) return false;
  const host = u.hostname.toLowerCase();
  const pathname = u.pathname || '';
  if (MEDIA_EXT_RE.test(pathname)) return false;
  if (u.hash && /^#vdacc-ep=[0-9a-f]{8,64}$/i.test(u.hash)) return true;
  if (PODCAST_RSS_HOSTS.includes(host)) return true;
  if (host === 'justpodmedia.com' && /^\/rss\//i.test(pathname)) return true;
  if (host === 'anchor.fm' && /\/podcast\/rss\/?$/i.test(pathname)) return true;
  if (host === 'omnycontent.com' && /\/playlist\.rss$/i.test(pathname)) return true;
  if (/\.(?:rss|xml)$/i.test(pathname)) return true;
  if (/\/(?:rss|feed|atom)\/?$/i.test(pathname)) return true;
  return false;
}

/** 文本里的第一个 URL：分享文案常是「标题 + 链接 + 引导语」，不能整段当 URL 解析。 */
const URL_IN_TEXT = /https?:\/\/[^\s，。、；：！？）】"'<>]+/i;

export function firstUrl(input: string): string {
  const raw = (input || '').trim();
  if (/^https?:\/\//i.test(raw)) return raw;
  const m = URL_IN_TEXT.exec(raw);
  return m ? m[0] : '';
}

/** 纯函数，CLI / Skill / 服务端共用，避免三处正则漂移。 */
export function platformOf(input: string): Platform {
  const raw = (input || '').trim();
  if (!raw) return 'unsupported';
  if (/^\d{15,20}$/.test(raw)) return 'douyin';
  // 整段分享文案（抖音/小红书式）先抽链接再判域名，否则会掉进通用解析
  const target = firstUrl(raw) || raw;
  // 抖音商城（`haohuo.jinritemai.com`）与短视频是两套数据源：前者要过浏览器抓商品 pack，
  // 后者走 aweme 接口。短链 `v.douyin.com` 两者共用，归属在 `core/dispatch.ts` 里靠重定向判定。
  if (/(^|\.)haohuo\.jinritemai\.com$/i.test(hostOf(target))) return 'douyin-shop';
  if (/(^|\.)douyin\.com/i.test(hostOf(target))) return 'douyin';
  if (/(^|\.)(xiaohongshu\.com|xhslink\.com)$/i.test(hostOf(target))) return 'xiaohongshu';
  // 微信公众号必须排在 qq.com 之前，否则 mp.weixin.qq.com 会被误判为 QQ 音乐。
  if (/^mp\.weixin\.qq\.com$/i.test(hostOf(target))) return 'wechat';
  // QQ 音乐只认域名：songmid 是 14 位 base62，裸串识别会和任何 14 字符文本撞车，
  // 所以裸 mid 请用分享链接（引擎的 canHandle 仍支持裸 mid，供直接调用）
  if (/(^|\.)qq\.com$/i.test(hostOf(target))) return 'qq';
  if (/(^|\.)kuwo\.cn$/i.test(hostOf(target))) return 'kuwo';
  if (/(^|\.)kugou\.com$/i.test(hostOf(target))) return 'kugou';
  if (/^\d{1,12}$/.test(raw) ||
      /(^|\.)(music\.163\.com|163cn\.tv)$/i.test(hostOf(target))) return 'netease';
  if (/^BV[0-9A-Za-z]{10}(?:\?[^\s]*)?$/.test(raw) ||
      /(^|\.)(bilibili\.com|b23\.tv)$/i.test(hostOf(target))) return 'bilibili';
  if (/(^|\.)xiaoyuzhoufm\.com$/i.test(hostOf(target))) return 'podcast';
  if (isPodcastRssLikeUrl(target)) return 'podcast';
  return 'unsupported';
}

function hostOf(raw: string): string {
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return '';
  }
}
