import { VdlError } from './errors';

/** 文件名和 CDN 的 type 都可能沿用请求档位。发布前再核对 FLAC 标记及必需的首个 STREAMINFO 块。 */
export function assertFlacHeader(head: Uint8Array): void {
  if (head.length >= 8 && head[0] === 0x66 && head[1] === 0x4c && head[2] === 0x61 && head[3] === 0x43
      && (head[4] & 0x7f) === 0 && head[5] === 0 && head[6] === 0 && head[7] === 34) return;
  throw new VdlError('bad_payload', '文件头与 FLAC 不符，无法确认无损音频', '检查同名旧文件，或重新解析并选择可用档位');
}
