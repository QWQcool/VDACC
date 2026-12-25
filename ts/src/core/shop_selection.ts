import { VdlError } from './errors';
import type { Job, ShopSelection } from './types';

/** 序号从 1 开始。拒绝空数组，避免误把用户的空选择当成全选。 */
export function imageIndices(value: unknown): number[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || !value.length || value.some(n => !Number.isSafeInteger(n) || n < 1)) {
    throw new VdlError('bad_input', '图片序号必须是从 1 开始的非空整数列表');
  }
  return [...new Set<number>(value)].sort((a, b) => a - b);
}

export function shopSelection(input: { imageIndices?: unknown; detailIndices?: unknown; imageKeys?: unknown }): ShopSelection {
  const images = imageIndices(input.imageIndices);
  const detail = imageIndices(input.detailIndices);
  const selection: ShopSelection = {};
  if (images) selection.imageIndices = images;
  if (detail) selection.detailIndices = detail;
  if (input.imageKeys !== undefined) {
    const keys = input.imageKeys;
    if (!keys || typeof keys !== 'object' || Array.isArray(keys) || (!images && !detail)) {
      throw new VdlError('bad_input', '图片来源标识必须与所选序号一起提供');
    }
    selection.imageKeys = {};
    for (const [kind, indices] of [['image', images], ['detail_image', detail]] as const) {
      for (const i of indices || []) {
        const slot = kind + ':' + i;
        const key = (keys as Record<string, string>)[slot];
        if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) throw new VdlError('bad_input', '图片来源标识缺失或无效');
        selection.imageKeys[slot] = key;
      }
    }
  }
  return selection;
}

/** 单张重试只接受原任务确认过的失败项。重新抓取时还要核对同一序号的来源。 */
export function retryPicture(job: Job, kind: unknown, index: unknown) {
  const file = job.artifacts?.find(a => a.kind === kind && a.index === index);
  if ((kind !== 'image' && kind !== 'detail_image' && kind !== 'live_photo') || !file?.index || !file.imageKey || file.status !== 'missing') {
    throw new VdlError('bad_input', '请选择该任务中失败的图片和序号');
  }
  if (kind === 'live_photo') {
    return {
      url: job.url, name: job.name,
      formatId: job.formatId === 'live' ? 'live' : 'images',
      imageIndices: [file.index],
      imageKeys: { ['image:' + file.index]: file.imageKey },
    };
  }
  const detail = kind === 'detail_image';
  const formatId = file.actualFormat || (detail ? 'shop-detail' : 'shop-images');
  return {
    url: job.url, name: job.name, formatId,
    ...(detail ? { detailIndices: [file.index] } : { imageIndices: [file.index] }),
    imageKeys: { [kind + ':' + file.index]: file.imageKey },
  };
}
