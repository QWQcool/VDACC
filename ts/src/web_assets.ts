// 显式列出网页依赖，Bun 编译单文件时会把这些资源一同嵌入，源码服务仍直接读 web/。
import index from '../../web/vue/index.html' with { type: 'file' };
import style from '../../web/vue/style.css' with { type: 'file' };
import app from '../../web/vue/app.js' with { type: 'file' };
import jobs from '../../web/vue/jobs.js' with { type: 'file' };
import overlays from '../../web/vue/overlays.js' with { type: 'file' };
import api from '../../web/vue/api.js' with { type: 'file' };
import i18n from '../../web/vue/i18n.js' with { type: 'file' };
import format from '../../web/vue/format.js' with { type: 'file' };
import vue from '../../web/vendor/vue.global.prod.js' with { type: 'file' };
import styles from '../../web/styles.css' with { type: 'file' };
import stand from '../../web/assets/pero-stand.png' with { type: 'file' };
import done from '../../web/assets/pero-done.png' with { type: 'file' };
import icon512 from '../../web/assets/icon-512.png' with { type: 'file' };
import icon192 from '../../web/assets/icon-192.png' with { type: 'file' };

const files = new Map<string, string>([
  ['/vue/index.html', index],
  ['/vue/style.css', style],
  ['/vue/app.js', app],
  ['/vue/jobs.js', jobs],
  ['/vue/overlays.js', overlays],
  ['/vue/api.js', api],
  ['/vue/i18n.js', i18n],
  ['/vue/format.js', format],
  ['/vendor/vue.global.prod.js', vue],
  ['/styles.css', styles],
  ['/assets/pero-stand.png', stand],
  ['/assets/pero-done.png', done],
  ['/assets/icon-512.png', icon512],
  ['/assets/icon-192.png', icon192],
]);

export function bundledPage(path: string): Response {
  const asset = files.get(path);
  return asset ? new Response(Bun.file(asset)) : new Response('not found', { status: 404 });
}
