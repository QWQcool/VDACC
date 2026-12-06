/**
 * B站 收藏夹 / 合集的「列表入口」：只负责翻页取列表，不负责下载。
 *
 * 为什么是"列表入口"而不是"批量下载"：用户要的是**自己挑**，不是一键全下。
 * 唧唧Down 也是这个形态——它的 IPC 里只有 `get_favorite_detail` 与单条 `start_video_download`，
 * 列表接口自带 `pn/ps` 分页与 `has_more`。
 *
 * 接口（2026-11-10 记录，2026-11-17 补实测）：
 *   收藏夹  https://api.bilibili.com/x/v3/fav/resource/list?media_id=<id>&pn=&ps=20&order=mtime&type=0&tid=0&platform=web
 *   合集    https://api.bilibili.com/x/space/fav/season/list?season_id=<id>&pn=&ps=20
 *
 * **两种入口的分页语义不同，别写成一个假设**：
 * - 收藏夹是**服务端分页**：pn/ps 生效，data 里有 `has_more`，末页回 `medias: null`；
 * - 合集**忽略 pn/ps**：实测 season_id=4137556（163 条）在 pn=1/2 × ps=5/20 下都回全量，
 *   没有 `has_more` —— 所以合集的分页由本地切片完成，否则界面会一次列出几百条。
 *
 * 两者都已用真实数据验过（收藏夹 media_id=3473916881；合集 season_id=4137556），
 * 但结构仍做硬校验：不符就抛错，绝不把"解析不出来"当成"空收藏夹"。
 */
import {
  COLLECTION_PAGE_SIZE, fetchCollectionPure, parseCollectionTarget,
  type CollectionDeps, type CollectionTarget,
} from './bilibili_collection_core';
import type { CollectionPage } from '../core/types';
import { cookieHeader } from './bilibili_api';

export { COLLECTION_PAGE_SIZE, parseCollectionTarget, type CollectionDeps, type CollectionTarget };

export async function fetchCollection(
  target: CollectionTarget,
  page = 1,
  deps: CollectionDeps = {},
): Promise<CollectionPage> {
  const cookie = deps.cookie === undefined ? cookieHeader() : deps.cookie;
  return fetchCollectionPure(target, page, { ...deps, cookie });
}
