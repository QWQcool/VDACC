/** 离线报告本机工具链版本，便于排查下载与合并问题。 */
import { describe, expect, test } from 'bun:test';

import { FFMPEG_MISSING, FFMPEG_PATH, HAS_FFMPEG, ffmpegVersion } from './env';

describe('测试环境能力', () => {
  test(`ffmpeg：${HAS_FFMPEG ? ffmpegVersion() || FFMPEG_PATH : FFMPEG_MISSING}`, () => {
    expect(typeof HAS_FFMPEG).toBe('boolean');
    if (HAS_FFMPEG) expect(FFMPEG_PATH).toBeTruthy();
  });

  test(`运行时：Bun ${Bun.version} · ${process.platform} ${process.arch}`, () => {
    expect(Bun.version.length).toBeGreaterThan(0);
  });
});
