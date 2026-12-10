import { createHash, randomUUID } from 'node:crypto';

/** 强制重下从空文件开始；模板重名时按来源和档位区分未完成的下载。 */
export function mediaPartPath(dest: string, sourceId: string, actualFormat: string, uniqueName: boolean, force = false): string {
  if (force) return dest + '.' + randomUUID() + '.part';
  if (uniqueName) return dest + '.part';
  const key = createHash('sha256').update(JSON.stringify([sourceId, actualFormat])).digest('hex').slice(0, 16);
  return dest + '.' + key + '.part';
}
