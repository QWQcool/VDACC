/** 与引擎共用查找规则，让测试输出能直接反映本机实际可用的 ffmpeg。 */
import { ffmpegBin } from '../src/core/ffmpeg';

/** 与引擎同一条查找规则（`VDL_FFMPEG` 优先，其次 PATH）。 */
export const FFMPEG_PATH = Bun.which(ffmpegBin());
export const HAS_FFMPEG = Boolean(FFMPEG_PATH);

/** ffmpeg 版本号（`9.0.2-essentials_build-...`）；拿不到就空串，绝不抛。 */
export function ffmpegVersion(): string {
  if (!FFMPEG_PATH) return '';
  try {
    const run = Bun.spawnSync([FFMPEG_PATH, '-version'], { stdout: 'pipe', stderr: 'pipe' });
    const text = new TextDecoder().decode(run.stdout);
    return /ffmpeg version (\S+)/i.exec(text)?.[1] || '';
  } catch {
    return '';
  }
}

export const FFMPEG_MISSING = '本机没有 ffmpeg（scripts/setup.ps1 可安装，或用 VDL_FFMPEG 指定）';
