/**
 * 抖音商城商品（`haohuo.jinritemai.com`）：主图视频 + 商品图。
 *
 * 与 `douyin.ts` 的两点根本区别：
 * 1. 数据源不是 aweme 接口，而是 `ecommerce/trade/detail` 页拉取的
 *    `aweme/v2/shop/promotion/pack/h5/`——该请求带 `a_bogus` + `verifyFp`，**必须过浏览器**；
 * 2. 一条商品可能**只有图没有视频**（实测两款：一款 1 视频 + 4 图，一款 5 图无视频）。
 *
 * 视频保持平台原格式（实测 HEVC/mp4），**不转码**——转码会掉画质、还要多花几十秒。
 */
import { Database } from 'bun:sqlite';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { throwIfCancelled } from '../core/cancel';
import { VdlError } from '../core/errors';
import { scopedOperation } from '../core/operation';
import { UA } from '../core/http';
import { safeName } from '../core/naming';
import { report } from '../core/progress';
import { format, type Format, type Media, type ProbeResult, type ArtifactSource, type ShopImageFiles } from '../core/types';

const SHOP_HOST = /(^|\.)haohuo\.jinritemai\.com$/i;
const SHORT_HOST = /(^|\.)v\.douyin\.com$/i;
const PACK_SCRIPT = join(import.meta.dir, '..', 'shop', 'crawl.cjs');
const REFERER = 'https://haohuo.jinritemai.com/';

export interface ShopVideo {
  url: string;
  cover: string;
  width: number;
  height: number;
}

export interface ShopInfo {
  productId: string;
  title: string;
  /** 店铺名（pack 里的 `shop_info.basic_info.shop_name`）；拿不到就是空串 */
  shopName: string;
  video: ShopVideo | null;
  images: string[];
  /**
   * 详情长图。**来自页面 DOM**（`.product-big-img-list img`），不是接口——
   * `pack/detail` 恒返回空 body。拿不到就是空数组，不当错误。
   */
  detailImages: string[];
  sourceUrl: string;
}

function hostOf(raw: string): string {
  try { return new URL(raw).hostname.toLowerCase(); } catch { return ''; }
}

/** 商品页地址（不含短链——短链要看重定向落点）。 */
export function isShopUrl(input: string): boolean {
  return SHOP_HOST.test(hostOf(String(input || '').trim()));
}

/** 从商品页 URL 里取 product id（`id=` / `product_id=`），取不到返回空串。 */
export function shopProductId(input: string): string {
  try {
    const u = new URL(String(input || '').trim());
    const id = u.searchParams.get('id') || u.searchParams.get('product_id') || '';
    return /^\d{6,}$/.test(id) ? id : '';
  } catch {
    return '';
  }
}

/**
 * 把「可能是商城」的输入解析成商品页地址；不是商城就返回 null。
 *
 * 只有 `v.douyin.com` 短链需要发一次请求（视频与商城共用同一套短链域名）；
 * 其它输入一律本地判断，不多打一次网络。
 */
export async function resolveShopTarget(input: string): Promise<string | null> {
  const raw = String(input || '').trim();
  if (isShopUrl(raw)) return raw;
  if (!SHORT_HOST.test(hostOf(raw))) return null;
  const res = await fetch(raw, {
    redirect: 'follow',
    headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
  }).catch(() => null);
  if (!res) return null;
  return isShopUrl(res.url) ? res.url : null;
}

/** 图片统一取最大尺寸：页面给的是 1080 缩略，换成 1440/q100 实测更大（45KB→121KB）。 */
export function maxImageUrl(url: string): string {
  return String(url || '').replace(/~tplv-[^"']*$/, '~tplv-5mmsx3fupr-resize_q:1440:1440:q100.webp');
}

/**
 * 从详情区 DOM 抓到的 img src 里挑出真正的详情长图。
 *
 * 实测详情区里约一半是 `_www750-19~` 这种**细长分隔条**（几百字节，高 19px），
 * 真正的详情图是 `www750-1194` 这类竖图。宁可少抓，也不要塞一堆占位图给用户。
 */
export function pickDetailImages(urls: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of urls) {
    const url = String(raw || '').trim();
    if (!url) continue;
    // 分隔条/占位：原始尺寸高度只有个位数或两位数（`_www750-19`、`resize:750:19`）
    if (/_www\d+-\d{1,2}~/.test(url)) continue;
    if (/~tplv-[^~]*resize:\d+:\d{1,2}\./.test(url)) continue;
    // 同一张图会在多个 CDN 域名下重复，按 material 文件名去重
    const key = (/([a-z0-9_]+_m_[0-9a-f]+)/i.exec(url) || [])[1] || url;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(url);
  }
  return out;
}

/**
 * 解析 `promotion/pack/h5` 的响应体（纯函数，用例直接喂 fixture）。
 *
 * 结构：`promotion_h5.head_figure_data.media_list[]`，每项 `{ type: 'video'|'image', content_list[] }`；
 * 视频在 `content_list[0].url`，封面在 `.cover_url`；图片按 `url` 去重（同一张图会出现多次）。
 */
export function parseShopPack(pack: any, sourceUrl = ''): ShopInfo {
  const h5 = pack?.promotion_h5 || {};
  const title = String(h5.basic_info_data?.title_info?.title || '').trim();
  const groups: any[] = Array.isArray(h5.head_figure_data?.media_list) ? h5.head_figure_data.media_list : [];

  let video: ShopVideo | null = null;
  const images: string[] = [];
  const seen = new Set<string>();

  for (const group of groups) {
    const list: any[] = Array.isArray(group?.content_list) ? group.content_list : [];
    if (group?.type === 'video' && !video) {
      const first = list.find((c) => String(c?.url || '').trim());
      if (first) {
        video = {
          url: String(first.url).trim(),
          cover: String(first.cover_url || '').trim(),
          width: Number(first.width) || 0,
          height: Number(first.height) || 0,
        };
      }
    }
    if (group?.type === 'image') {
      for (const c of list) {
        const url = String(c?.url || '').trim();
        if (!url) continue;
        // 同一张图有多个 CDN 域名，按 material 文件名去重
        const key = (/([a-z0-9_]+_m_[0-9a-f]+)/i.exec(url) || [])[1] || url;
        if (seen.has(key)) continue;
        seen.add(key);
        images.push(url);
      }
    }
  }

  return {
    productId: shopProductId(sourceUrl),
    title: title || '抖音商品',
    shopName: String(h5.shop_info?.basic_info?.shop_name || '').trim(),
    video,
    images,
    // 详情图不在 pack 里，由 fetchShopInfo 用 DOM 结果补
    detailImages: [],
    sourceUrl,
  };
}

/**
 * 把商品素材整理成对外 `Media`（纯函数，用例直接喂 fixture）。
 *
 * `images / detailImages` 只给界面画廊做缩略图：以前界面只看得到两个写着张数的
 * 「画质」chip，用户既看不到图，也不知道详情长图能下。字段统一在这里加，
 * 壳层（CLI / server / MCP）原样透传，不许自己拼字段名。
 */
export function shopMedia(info: ShopInfo): Media {
  return {
    id: info.productId || 'shop',
    title: info.title,
    author: info.shopName,
    duration_ms: null,
    // 没视频封面时退回主图，连主图都没有再退回详情图，别留个空封面
    thumbnail: info.video?.cover || info.images[0] || info.detailImages[0] || '',
    source_url: info.sourceUrl,
    platform: 'douyin-shop',
    parts: [],
    images: info.images,
    detailImages: info.detailImages,
  };
}

interface CrawlResult {
  ok: boolean;
  error?: string;
  finalUrl?: string;
  pack?: any;
  /** 详情区 DOM 里抓到的 img src（未过滤，含分隔条） */
  detailImages?: string[];
  detailBoxFound?: boolean;
}

/** 起 node 子进程跑浏览器抓取。Bun 下 playwright 的 CDP 会超时，所以固定用 node。 */
function crawl(target: string, timeoutMs: number): Promise<CrawlResult> {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn('node', [PACK_SCRIPT, target, String(timeoutMs)], {
        windowsHide: true,
        env: { ...process.env },
      });
    } catch (err) {
      reject(new VdlError('shop_no_node',
        `起不来 node（${(err as Error).message}）`,
        '商城页需要 Node + playwright-core + Edge：装 Node 后 cd ts && bun install'));
      return;
    }

    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
    child.stderr?.on('data', (c: Buffer) => { stderr = (stderr + c.toString('utf8')).slice(-800); });

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') {
        reject(new VdlError('shop_no_node', '找不到 node', '商城页需要 Node（装好 Node 后重开终端）'));
        return;
      }
      reject(new VdlError('shop_crawl_failed', err.message));
    });

    child.on('close', (code) => {
      const line = stdout.trim().split('\n').filter(Boolean).pop() || '';
      let parsed: CrawlResult | null = null;
      try { parsed = JSON.parse(line); } catch { /* 落下面 */ }
      if (!parsed) {
        reject(new VdlError('shop_crawl_failed',
          `抓取进程异常退出（code ${code}）：${stderr.trim().slice(-200) || line.slice(0, 200) || '无输出'}`,
          '确认已安装 Edge 与依赖（cd ts && bun install）'));
        return;
      }
      if (!parsed.ok) {
        reject(new VdlError('shop_crawl_failed',
          parsed.error || '抓取失败',
          '商城页可能有风控/登录墙；稍后重试，或用「复制链接」重新拿一条'));
        return;
      }
      resolve(parsed);
    });
  });
}

/** 抓取并解析（probe/get 共用）。 */
export async function fetchShopInfo(input: string, timeoutMs = 45_000): Promise<ShopInfo> {
  const target = (await resolveShopTarget(input)) || String(input || '').trim();
  if (!isShopUrl(target)) {
    throw new VdlError('bad_input', `不是抖音商城商品页：${input}`, '粘贴商品详情页链接或商城分享短链');
  }
  const res = await crawl(target, timeoutMs);
  const info = parseShopPack(res.pack, res.finalUrl || target);
  // 详情长图来自 DOM（接口那条路恒空），由 crawl 一并带回来
  info.detailImages = pickDetailImages(res.detailImages || []);
  if (!info.productId) info.productId = shopProductId(target);
  if (!info.video && !info.images.length && !info.detailImages.length) {
    throw new VdlError('no_stream', '这个商品页没有可下载的视频或图片', '确认商品是否已下架');
  }
  return info;
}

/** 商品视频一个档位、图集一个档位：这样 `--format shop-images` 能只下图。 */
export function shopFormats(info: ShopInfo): Format[] {
  const out: Format[] = [];
  if (info.video) {
    out.push(format({
      id: 'shop-video',
      label: '商品视频',
      ext: 'mp4',
      width: info.video.width || 0,
      height: info.video.height || 0,
      // 时长要下载后才知道，这里不猜
      bytes: null,
      recommended: true,
    }));
  }
  if (info.images.length) {
    out.push(format({
      id: 'shop-images',
      label: `商品图 ${info.images.length} 张`,
      ext: 'webp',
      bytes: null,
      recommended: !info.video && !info.detailImages.length,
    }));
  }
  if (info.detailImages.length) {
    out.push(format({
      id: 'shop-detail',
      label: `详情长图 ${info.detailImages.length} 张`,
      ext: 'jpg',
      bytes: null,
      // 详情图是补充素材，不抢「推荐」
      recommended: false,
    }));
  }
  return out;
}

async function probeShopImpl(input: string): Promise<ProbeResult> {
  const info = await fetchShopInfo(input);
  const warnings: string[] = [];
  if (info.video) {
    warnings.push('商品视频保持平台原格式（可能是 HEVC），未转码');
  }
  return {
    schema: 2, ok: true, platform: 'douyin-shop', engine: 'douyin-shop',
    // 店铺名在 pack 的 shop_info 里；拿不到就空着，别编
    media: shopMedia(info),
    formats: shopFormats(info),
    warnings,
    error: null,
  };
}

async function downloadVideo(url: string, dest: string): Promise<number> {
  const part = `${dest}.part`;
  rmSync(part, { force: true });
  const res = await fetch(url, { headers: { 'User-Agent': UA, Referer: REFERER } });
  if (!res.ok || !res.body) throw new VdlError(`http_${res.status}`, `商品视频下载失败 HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length') || 0);
  const fh = await open(part, 'w');
  let written = 0;
  let last = 0;
  try {
    for await (const chunk of res.body as any) {
      throwIfCancelled();
      await fh.write(chunk);
      written += chunk.length;
      const now = Date.now();
      if (now - last > 200) { last = now; report(written, total || written); }
    }
  } finally {
    await fh.close();
  }
  if (written < 10 * 1024) {
    rmSync(part, { force: true });
    throw new VdlError('bad_payload', `商品视频只有 ${written} 字节，可能被风控截断`);
  }
  renameSync(part, dest);
  return statSync(dest).size;
}

const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

/**
 * 图集与独立 CLI 可能同时写同一商品。SQLite 独占模式在逐张提交之间仍保留目录写锁，
 * 进程退出则由系统释放。等待期间让出事件循环，否则正在下载的同进程任务无法前进。
 */
async function openAlbum(dir: string): Promise<Database> {
  mkdirSync(dir, { recursive: true });
  for (;;) {
    throwIfCancelled();
    const db = new Database(join(dir, '.vdacc-shop.sqlite'), { create: true });
    try {
      db.exec('PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT');
      db.exec('CREATE TABLE IF NOT EXISTS product (identity TEXT PRIMARY KEY)');
      db.exec('CREATE TABLE IF NOT EXISTS pictures (slot TEXT PRIMARY KEY, source TEXT, filename TEXT, digest TEXT)');
      return db;
    } catch (err) {
      db.close();
      if ((err as { code?: string }).code !== 'SQLITE_BUSY') throw err;
      await Bun.sleep(75);
    }
  }
}

/** 标题会被截断，同名商品不能复用彼此的图片或视频。旧目录首次使用时补记归属。 */
async function openProduct(info: ShopInfo, outDir: string) {
  const title = safeName(info.title, 60, '抖音商品');
  const identity = digest(info.productId || info.sourceUrl);
  const suffix = /^\d+$/.test(info.productId) ? info.productId : identity.slice(0, 12);
  for (const name of [title, title + ' (' + suffix + ')']) {
    const dir = join(outDir, name);
    const db = await openAlbum(dir);
    try {
      const owner = db.query('SELECT identity FROM product LIMIT 1').get() as { identity: string } | null;
      if (!owner) db.run('INSERT INTO product VALUES (?)', [identity]);
      if (!owner || owner.identity === identity) return { dir, db };
    } catch (err) {
      db.close();
      throw err;
    }
    db.close();
  }
  throw new VdlError('job_conflict', '同名商品目录已被占用，请更换输出目录');
}

/** CDN 偶尔用 HTTP 200 返回错误页。检查文件头和结束标志，拒绝明显截断的图片。 */
function imageExtension(data: Buffer): string | null {
  if (data.length >= 24 && data.toString('ascii', 0, 4) === 'RIFF'
    && data.toString('ascii', 8, 12) === 'WEBP' && data.readUInt32LE(4) + 8 === data.length
    && ['VP8 ', 'VP8L', 'VP8X'].includes(data.toString('ascii', 12, 16))
    && data.readUInt32LE(16) + 20 <= data.length) return 'webp';
  if (data.length >= 16 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff
    && data.at(-2) === 0xff && data.at(-1) === 0xd9 && data.includes(Buffer.from([0xff, 0xda]))) return 'jpg';
  if (data.length >= 57 && data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
    && data.toString('ascii', 12, 16) === 'IHDR' && data.includes(Buffer.from('IDAT'))
    && data.subarray(-12).toString('hex') === '0000000049454e44ae426082') return 'png';
  if (data.length >= 20 && /^GIF8[79]a$/.test(data.toString('ascii', 0, 6)) && data.at(-1) === 0x3b) return 'gif';
  return null;
}

interface PictureRecord { source: string; filename: string; digest: string }
interface SavedPicture { path: string; digest: string }

/** 只信任清单里当前序号和来源都匹配、内容摘要仍一致的普通文件。 */
function sameContents(path: string, expected: string): boolean {
  return !!lstatSync(path, { throwIfNoEntry: false })?.isFile() && digest(readFileSync(path)) === expected;
}

/** 写完整才发布。中途取消、断网或磁盘写满时保留原文件，未提交的记录下次会重新核对。 */
function publishImage(path: string, data: Buffer) {
  const part = path + '.' + randomUUID() + '.part';
  try {
    writeFileSync(part, data, { flag: 'wx' });
    renameSync(part, path);
  } finally {
    rmSync(part, { force: true });
  }
}

/** 只按成功响应的实际文件格式命名。部分响应即使碰巧带结束标志也不能充当完整图片。 */
async function fetchImage(url: string, detail: boolean, label: string) {
  const headers: Record<string, string> = { 'User-Agent': UA };
  if (detail) headers.Referer = REFERER;
  const res = await fetch(url, { headers });
  if (!res.ok) {
    throw new VdlError('http_' + res.status, label + '下载失败 HTTP ' + res.status);
  }
  const data = Buffer.from(await res.arrayBuffer());
  throwIfCancelled();
  const ext = imageExtension(data);
  const length = Number(res.headers.get('content-length') || 0);
  if (!ext || res.status === 206 || (!res.headers.get('content-encoding') && length && length !== data.length)) {
    throw new VdlError('bad_payload', label + '格式无效或内容不完整，请重试');
  }
  return { data, ext, hash: digest(data) };
}

/** 来源和摘要必须同时匹配。即使失败发生在最后一张，也只需重取尚未确认的文件。 */
async function downloadImages(db: Database, dir: string, group: 'images' | 'detail', urls: string[]) {
  const folder = join(dir, group);
  const detail = group === 'detail';
  const label = detail ? '详情长图' : '商品图';
  const files: SavedPicture[] = [];
  let skipped = true;
  mkdirSync(folder, { recursive: true });
  for (const [i, raw] of urls.entries()) {
    throwIfCancelled();
    const number = String(i + 1).padStart(2, '0');
    const slot = group + '/' + number;
    // 详情长图已是原尺寸。来源只记录摘要，避免把临时链接参数写到本地清单里。
    const url = detail ? raw : maxImageUrl(raw);
    const material = /([a-z0-9_]+_m_[0-9a-f]+)/i.exec(url)?.[1];
    const source = digest(material || url);
    const record = db.query<PictureRecord, [string]>('SELECT source, filename, digest FROM pictures WHERE slot=?').get(slot);
    const known = record?.source === source && record.filename.startsWith(number)
      && /^\d+(?:-[a-f0-9]+)?\.(webp|jpg|png|gif)$/.test(record.filename)
      ? join(folder, record.filename) : '';
    if (known && record && sameContents(known, record.digest)) {
      files.push({ path: known, digest: record.digest });
    } else {
      const { data, ext, hash } = await fetchImage(url, detail, '第 ' + (i + 1) + ' 张' + label);
      let path = known.endsWith('.' + ext) ? known : join(folder, number + '.' + ext);
      // 旧版本只有序号，无法确认来源。内容不同则保留旧文件，清单只指向这次核实的版本。
      if (path !== known && existsSync(path) && !sameContents(path, hash)) {
        path = join(folder, number + '-' + hash.slice(0, 12) + '.' + ext);
      }
      if (!sameContents(path, hash)) publishImage(path, data);
      db.run('INSERT OR REPLACE INTO pictures VALUES (?, ?, ?, ?)', [slot, source, basename(path), hash]);
      files.push({ path, digest: hash });
      skipped = false;
    }
    report(i + 1, urls.length);
  }
  return { files, skipped, summary: label + ' ' + files.length + ' 张：' + folder };
}

/** 后续长图还在下载时，先前的主图可能被移动或改写。以交付时的文件核算总数和大小。 */
function verifiedSize(file: SavedPicture) {
  if (!sameContents(file.path, file.digest)) {
    throw new VdlError('bad_payload', '图片在下载期间被移走或修改：' + file.path, '重新提交以补齐图片');
  }
  return statSync(file.path).size;
}

export interface ShopGetResult extends ShopImageFiles {
  source: ArtifactSource;
  path: string;
  bytes: number;
  skipped: boolean;
  warnings: string[];
}

/** 仅按本次抓取的清单确认产物，目录里的旧图、临时文件和手工文件都不参与计数。 */
export async function saveShopMedia(
  info: ShopInfo, formatId: string | null, outDir: string,
): Promise<ShopGetResult> {
  const wantVideo = (!formatId || formatId === 'shop-video') && !!info.video;
  const wantImages = (!formatId || formatId === 'shop-images') && info.images.length > 0;
  const wantDetail = (!formatId || formatId === 'shop-detail') && info.detailImages.length > 0;
  if (!wantVideo && !wantImages && !wantDetail) {
    throw new VdlError('bad_input', '这个商品没有该类型的素材（可选 shop-video / shop-images / shop-detail）');
  }

  const { dir, db } = await openProduct(info, outDir);
  try {
    const warnings: string[] = [];
    let videoBytes = 0;
    let skipped = true;
    let path = dir;
    if (wantVideo && info.video) {
      path = join(dir, 'video.mp4');
      if (existsSync(path)) videoBytes = statSync(path).size;
      else {
        videoBytes = await downloadVideo(info.video.url, path);
        skipped = false;
      }
      warnings.push('商品视频为平台原格式，未转码');
    }

    const images = wantImages ? await downloadImages(db, dir, 'images', info.images) : null;
    const detail = wantDetail ? await downloadImages(db, dir, 'detail', info.detailImages) : null;
    if (images) warnings.push(images.summary);
    if (detail) warnings.push(detail.summary);
    if (!wantVideo && wantImages !== wantDetail) path = join(dir, wantImages ? 'images' : 'detail');
    throwIfCancelled();
    const mainFiles = images?.files || [];
    const detailFiles = detail?.files || [];
    const imageBytes = [...mainFiles, ...detailFiles].reduce((total, file) => total + verifiedSize(file), 0);
    return {
      source: { platform: 'douyin-shop', sourceId: info.productId || null,
        primary: wantVideo ? 'video' : null, actualFormat: wantVideo ? 'shop-video' : null },
      path, bytes: wantVideo ? videoBytes : imageBytes, warnings,
      skipped: skipped && (images?.skipped ?? true) && (detail?.skipped ?? true),
      imageFiles: mainFiles.map(file => file.path),
      detailImageFiles: detailFiles.map(file => file.path),
      imageBytes,
    };
  } finally {
    db.close();
  }
}

export async function getShopImpl(
  input: string, formatId: string | null, outDir: string,
): Promise<ShopGetResult> {
  return saveShopMedia(await fetchShopInfo(input), formatId, outDir);
}

export const probeShop = scopedOperation(probeShopImpl);

export const getShop = scopedOperation(getShopImpl);
