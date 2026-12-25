/**
 * 通用图集落盘底座：目录独占锁、图片完整性校验、原子发布与逐张断点续传。
 *
 * 供抖音商城（主图 + 详情长图）、抖音普通图文及后续小红书图文等引擎共用，
 * 避免每新增一个图集站点都重写一套 SQLite 槽位清单与完整性核对逻辑。
 */
import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { DownloadCancelled, throwIfCancelled } from './cancel';
import { VdlError } from './errors';
import { UA } from './http';
import { safeName } from './naming';
import { report } from './progress';
import type { ArchiveItemMeta, ArtifactSource, ShopImageFiles, ShopImageKind, ShopPicture } from './types';

export const digest = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');

export interface GalleryPicturePlan {
  kind: ShopImageKind;
  group: 'images' | 'detail' | 'live';
  index: number;
  imageKey: string;
  urls: string[];
  label: string;
  referer?: string;
}

export interface GalleryGetResult extends ShopImageFiles {
  source: ArtifactSource;
  pictures: ShopPicture[];
  path: string;
  bytes: number;
  skipped: boolean;
  warnings: string[];
  noteFile?: string | null;
  metadataFile?: string | null;
  itemMeta?: ArchiveItemMeta;
}

/** 部分失败仍保持原有失败语义，同时把可交付文件与可重试序号带回各入口。 */
export class GalleryImageError extends VdlError {
  constructor(public result: GalleryGetResult, failures: ShopPicture[]) {
    const allLive = failures.every((f) => f.kind === 'live_photo');
    const mixed = !allLive && failures.some((f) => f.kind === 'live_photo');
    const prefix = allLive
      ? `${failures.length} 段实况视频未保存。`
      : mixed
        ? `${failures.length} 项图集素材未保存。`
        : `${failures.length} 张图片未保存。`;
    super(
      failures[0].code || 'download_failed',
      prefix + failures[0].reason,
      '按失败序号重试，或重试整组以补齐素材',
    );
  }
}

function isSqliteBusy(err: unknown): boolean {
  const e = err as { code?: string; errno?: number } | null;
  return e?.code === 'SQLITE_BUSY' || e?.errno === 5;
}

/**
 * 图集与独立 CLI 可能同时写同一作品目录。SQLite 独占模式在逐张提交之间仍保留目录写锁，
 * 进程退出则由系统释放。等待期间让出事件循环，否则正在下载的同进程任务无法前进。
 *
 * 注意：`PRAGMA`、`BEGIN EXCLUSIVE` 与 `COMMIT` 必须拆开执行。bun:sqlite 在单句合并执行时，
 * `BEGIN EXCLUSIVE` 撞锁会被后续 `COMMIT` 掩盖成 `cannot commit - no transaction is active`。
 */
export async function openGalleryDb(dir: string, dbName = '.vdacc-gallery.sqlite'): Promise<Database> {
  mkdirSync(dir, { recursive: true });
  for (;;) {
    throwIfCancelled();
    const db = new Database(join(dir, dbName), { create: true });
    try {
      db.exec('PRAGMA busy_timeout=0');
      db.exec('PRAGMA locking_mode=EXCLUSIVE');
      db.exec('BEGIN EXCLUSIVE');
      db.exec('COMMIT');
      db.exec('CREATE TABLE IF NOT EXISTS product (identity TEXT PRIMARY KEY)');
      db.exec('CREATE TABLE IF NOT EXISTS pictures (slot TEXT PRIMARY KEY, source TEXT, filename TEXT, digest TEXT)');
      return db;
    } catch (err) {
      db.close();
      if (!isSqliteBusy(err)) throw err;
      await Bun.sleep(75);
    }
  }
}

export interface OpenGalleryDirOptions {
  outDir: string;
  title: string;
  fallbackTitle: string;
  identity: string;
  suffix: string;
  dbName?: string;
  conflictMessage?: string;
}

/** 标题会被截断，同名不同作品不能复用彼此目录；旧目录首次使用时补记归属。 */
export async function openGalleryDir(opts: OpenGalleryDirOptions): Promise<{ dir: string; db: Database }> {
  const title = safeName(opts.title, 60, opts.fallbackTitle);
  const dbName = opts.dbName || '.vdacc-gallery.sqlite';
  for (const name of [title, title + ' (' + opts.suffix + ')']) {
    const dir = join(opts.outDir, name);
    const db = await openGalleryDb(dir, dbName);
    try {
      const owner = db.query('SELECT identity FROM product LIMIT 1').get() as { identity: string } | null;
      if (!owner) db.run('INSERT INTO product VALUES (?)', [opts.identity]);
      if (!owner || owner.identity === opts.identity) return { dir, db };
    } catch (err) {
      db.close();
      throw err;
    }
    db.close();
  }
  throw new VdlError('job_conflict', opts.conflictMessage || '同名图集目录已被占用，请更换输出目录');
}

/** CDN 偶尔用 HTTP 200 返回错误页。检查文件头和结束标志，拒绝明显截断的图片。 */
export function imageExtension(data: Buffer): string | null {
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

/** 检查实况视频容器魔数（MP4 / MOV / WebM），拒绝 CDN 返回的 HTML/JSON 200 假包。 */
export function videoExtension(data: Buffer): string | null {
  if (data.length >= 16 && data.toString('ascii', 4, 8) === 'ftyp') {
    return data.toString('ascii', 8, 12) === 'qt  ' ? 'mov' : 'mp4';
  }
  if (data.length >= 16 && data[0] === 0x1a && data[1] === 0x45 && data[2] === 0xdf && data[3] === 0xa3) {
    return 'webm';
  }
  return null;
}

/** 只信任清单里当前序号和来源都匹配、内容摘要仍一致的普通文件。 */
export function sameContents(path: string, expected: string): boolean {
  return !!lstatSync(path, { throwIfNoEntry: false })?.isFile() && digest(readFileSync(path)) === expected;
}

/** 写完整才发布。中途取消、断网或磁盘写满时保留原文件，未提交的记录下次会重新核对。 */
export function publishBuffer(path: string, data: Buffer) {
  const part = path + '.' + randomUUID() + '.part';
  try {
    writeFileSync(part, data, { flag: 'wx' });
    renameSync(part, path);
  } finally {
    rmSync(part, { force: true });
  }
}

async function fetchValidatedMedia(
  urls: string | string[],
  opts: { referer?: string; headers?: Record<string, string>; label: string },
  detectExt: (data: Buffer) => string | null,
  noun: string,
): Promise<{ data: Buffer; ext: string; hash: string }> {
  const list = (Array.isArray(urls) ? urls : [urls]).filter(Boolean);
  if (!list.length) throw new VdlError('no_stream', opts.label + '缺少可用地址');
  let lastErr: unknown = null;
  for (const url of list) {
    throwIfCancelled();
    const headers: Record<string, string> = { 'User-Agent': UA, ...(opts.headers || {}) };
    if (opts.referer) headers.Referer = opts.referer;
    try {
      const res = await fetch(url, { headers });
      if (!res.ok) {
        throw new VdlError('http_' + res.status, opts.label + '下载失败 HTTP ' + res.status);
      }
      const data = Buffer.from(await res.arrayBuffer());
      throwIfCancelled();
      const ext = detectExt(data);
      const length = Number(res.headers.get('content-length') || 0);
      if (!ext || res.status === 206 || (!res.headers.get('content-encoding') && length && length !== data.length)) {
        throw new VdlError('bad_payload', opts.label + `${noun}格式无效或内容不完整，请重试`);
      }
      return { data, ext, hash: digest(data) };
    } catch (err) {
      if (err instanceof DownloadCancelled) throw err;
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new VdlError('download_failed', opts.label + '请求失败');
}

/** 只按成功响应的实际文件格式命名；同一张图有多个候选 CDN 地址时顺序回退。 */
export async function fetchValidatedImage(
  urls: string | string[],
  opts: { referer?: string; headers?: Record<string, string>; label: string },
): Promise<{ data: Buffer; ext: string; hash: string }> {
  return fetchValidatedMedia(urls, opts, imageExtension, '');
}

/** 按实际容器魔数校验实况视频，支持多个候选 CDN 地址顺序回退。 */
export async function fetchValidatedVideo(
  urls: string | string[],
  opts: { referer?: string; headers?: Record<string, string>; label: string },
): Promise<{ data: Buffer; ext: string; hash: string }> {
  return fetchValidatedMedia(urls, opts, videoExtension, '视频');
}

interface PictureRecord { source: string; filename: string; digest: string }

/** 每个槽位独立写入，稀疏选择也保留原作品上的序号。 */
async function savePictureSlot(
  db: Database,
  dir: string,
  item: GalleryPicturePlan,
  force = false,
): Promise<{ path: string; digest: string; skipped: boolean }> {
  const folder = join(dir, item.group);
  mkdirSync(folder, { recursive: true });
  const number = String(item.index).padStart(2, '0');
  const slot = item.group + '/' + number;
  const record = db.query<PictureRecord, [string]>('SELECT source, filename, digest FROM pictures WHERE slot=?').get(slot);
  const isLive = item.kind === 'live_photo';
  const extRe = isLive
    ? /^\d+(?:-[a-f0-9]+)?\.(mp4|mov|webm)$/
    : /^\d+(?:-[a-f0-9]+)?\.(webp|jpg|png|gif)$/;
  const known = record?.source === item.imageKey && record.filename.startsWith(number)
    && extRe.test(record.filename)
    ? join(folder, record.filename) : '';
  if (!force && known && record && sameContents(known, record.digest)) {
    return { path: known, digest: record.digest, skipped: true };
  }
  const { data, ext, hash } = isLive
    ? await fetchValidatedVideo(item.urls, { referer: item.referer, label: item.label })
    : await fetchValidatedImage(item.urls, { referer: item.referer, label: item.label });
  let path = known.endsWith('.' + ext) ? known : join(folder, number + '.' + ext);
  if (path !== known && existsSync(path) && !sameContents(path, hash)) {
    path = join(folder, number + '-' + hash.slice(0, 12) + '.' + ext);
  }
  if (!sameContents(path, hash)) publishBuffer(path, data);
  db.run('INSERT OR REPLACE INTO pictures VALUES (?, ?, ?, ?)', [slot, item.imageKey, basename(path), hash]);
  return { path, digest: hash, skipped: false };
}

export function pictureFailure(picture: ShopPicture, err: unknown) {
  if (err instanceof DownloadCancelled) throw err;
  picture.path = null;
  picture.skipped = false;
  picture.code = err instanceof VdlError ? err.code : 'download_failed';
  picture.reason = err instanceof VdlError ? err.message : '图片请求或写入失败';
}

export async function saveGalleryPictures(
  db: Database,
  dir: string,
  items: GalleryPicturePlan[],
  opts: { force?: boolean } = {},
): Promise<{
  pictures: ShopPicture[];
  imageFiles: string[];
  detailImageFiles: string[];
  imageBytes: number;
  livePhotoFiles: string[];
  livePhotoBytes: number;
  failures: ShopPicture[];
}> {
  const pictures: ShopPicture[] = [];
  const saved = new Map<ShopPicture, string>();
  for (const item of items) {
    throwIfCancelled();
    const { kind, index, imageKey } = item;
    const picture: ShopPicture = { kind, index, imageKey, path: null, skipped: false };
    try {
      const file = await savePictureSlot(db, dir, item, opts.force === true);
      picture.path = file.path;
      picture.skipped = file.skipped;
      saved.set(picture, file.digest);
    } catch (err) {
      pictureFailure(picture, err);
    }
    pictures.push(picture);
    report(pictures.length, items.length);
  }
  throwIfCancelled();
  const imageFiles: string[] = [];
  const detailImageFiles: string[] = [];
  const livePhotoFiles: string[] = [];
  let imageBytes = 0;
  let livePhotoBytes = 0;
  // 最后一项下载期间，前面的文件可能被移动。交付前再核对内容并按实际文件计数。
  for (const [picture, hash] of saved) {
    try {
      const file = picture.path!;
      if (!sameContents(file, hash)) throw new VdlError('bad_payload', '素材在下载期间被移走或修改');
      const size = statSync(file).size;
      if (picture.kind === 'live_photo') {
        livePhotoBytes += size;
        livePhotoFiles.push(file);
      } else {
        imageBytes += size;
        (picture.kind === 'image' ? imageFiles : detailImageFiles).push(file);
      }
    } catch (err) {
      pictureFailure(picture, err);
    }
  }
  const failures = pictures.filter(file => !file.path);
  return { pictures, imageFiles, detailImageFiles, imageBytes, livePhotoFiles, livePhotoBytes, failures };
}
