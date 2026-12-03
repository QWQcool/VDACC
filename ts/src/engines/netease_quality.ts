import { VdlError } from '../core/errors';
import { format, type Format } from '../core/types';

// 请求码率只用于询价。桌面和 Android 必须按同一规则认领返回的音频。
export const LEVELS = [
  [999000, 'lossless', '无损 FLAC'],
  [320000, 'exhigh', '极高 320K'],
  [128000, 'standard', '标准 128K'],
  [96000, 'low', '较低 96K'],
] as const;

export type NeteaseOffer = {
  code?: number; url?: string; type?: string; br?: number; size?: number;
};
export type UrlEntry = { url: string; declared: number; format: Format };

/** FLAC 的实际码率随歌曲变化。其它档按返回码率归类，未知码率也不能沿用请求档。 */
function identify(ext: string, bitrate: number | null) {
  if (ext === 'flac') return { id: 'lossless', label: '无损 FLAC' };
  const level = LEVELS.find(([br, id]) =>
    id !== 'lossless' && bitrate !== null && Math.abs(bitrate - br) <= br * 0.05);
  if (level) return { id: level[1], label: level[2] };
  return {
    id: `${ext}-${bitrate || 'unknown'}`,
    label: bitrate ? `${Math.round(bitrate / 1000)}K ${ext.toUpperCase()}` : `${ext.toUpperCase()} 码率未标注`,
  };
}

/** 同一个真实档可能从多个请求拿到。优先用本档响应，拒绝占位不能遮掉别处拿到的可用地址。 */
export function collectNeteaseFormats(
  replies: Array<{ item?: NeteaseOffer; real: number }>, urls: Map<string, UrlEntry>,
) {
  const denied = new Map<string, Format>();
  const deniedCodes: number[] = [];
  const warnings: string[] = [];
  for (const [index, [br, requested, label]] of LEVELS.entries()) {
    const { item, real } = replies[index];
    const code = Number(item?.code || 0);
    const url = String(item?.url || '');
    let reason = '';
    if (!item || code !== 200 || !url) {
      reason = !item ? '接口没有返回这个档位'
        : code !== 200 ? `接口未放行（code=${item.code}）` : '接口没有给出地址（url 为空）';
      if (code && code !== 200) deniedCodes.push(code);
    } else {
      const type = String(item.type || 'mp3').trim().toLowerCase();
      const ext = /^[a-z0-9]+$/.test(type) ? type : 'mp3';
      const bitrate = Number(item.br) > 0 ? Number(item.br) : null;
      const actual = identify(ext, bitrate);
      const declared = Number(item.size || 0);
      if (actual.id !== requested) {
        const rate = bitrate ? `${Math.round(bitrate / 1000)}K` : '码率未标注';
        reason = `接口实际返回 ${rate}（type=${ext}），请按实际档位选择`;
        warnings.push(`请求${label}档，${reason}`);
      }
      if (!urls.has(actual.id) || actual.id === requested) {
        const selected = format({ ...actual, ext, acodec: ext, bitrate, bytes: real || declared || null });
        urls.set(actual.id, { url, declared, format: selected });
      }
      if (real > 0 && declared > 0 && real < declared * 0.6) {
        const mb = (n: number) => `${(n / 1048576).toFixed(2)} MB`;
        warnings.push(`${actual.label} 实际可下载 ${mb(real)}，明显小于接口声明 ${mb(declared)}（可能是试听片段）`);
      }
    }
    if (reason) {
      const ext = requested === 'lossless' ? 'flac' : 'mp3';
      denied.set(requested, format({
        id: requested, label, ext, acodec: ext, bitrate: requested === 'lossless' ? null : br,
        available: false, reason,
      }));
    }
  }

  const ordered = [...urls.values()].map(entry => entry.format).sort((a, b) =>
    Number(b.ext === 'flac') - Number(a.ext === 'flac') || (b.bitrate || 0) - (a.bitrate || 0));
  // 同一地址、同一大小却声称不同码率时，只展示首档；保留原始档位的合法旧任务入口。
  const visible = ordered.filter((f, index) => !ordered.slice(0, index).some(other =>
    f.ext === other.ext && f.bytes === other.bytes && urls.get(f.id)?.url === urls.get(other.id)?.url));
  if (visible.length) visible[0].recommended = true;
  const formats = LEVELS.flatMap(([, id]) => {
    const entry = urls.get(id)?.format || denied.get(id);
    return entry && (!entry.available || visible.includes(entry)) ? [entry] : [];
  });
  for (const entry of visible) if (!formats.includes(entry)) formats.push(entry);
  const unavailable = formats.filter(f => !f.available);
  if (unavailable.length) warnings.push(`本次未放行：${unavailable.map(f => f.label).join('、')}`);
  return { formats, deniedCodes, warnings };
}

export function selectNeteaseFormat(formats: Format[], urls: Map<string, UrlEntry>, requested: string | null) {
  const id = (requested || '').trim();
  const selected = urls.get(id || formats.find(f => f.recommended && f.available)?.id || '');
  if (selected) return selected;
  const reason = formats.find(f => f.id === id)?.reason || '该曲没有这个档位';
  const usable = formats.filter(f => f.available).map(f => f.id).join('、') || '无';
  throw new VdlError('no_stream', `档位不可用：${id}（${reason}）`, `可用档位：${usable}，请重新选择`);
}
