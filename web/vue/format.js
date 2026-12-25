/* 纯展示函数：不依赖 Vue 状态，也不读全局，方便单测或复用。 */
window.VDACC_FORMAT = {
  size(bytes) {
    if (!bytes) return '—';
    if (bytes < 1024) return `${bytes} B`;
    return bytes >= 1048576
      ? `${(bytes / 1048576).toFixed(2)} MB`
      : `${(bytes / 1024).toFixed(0)} KB`;
  },

  dur(ms) {
    if (!ms) return '';
    const total = Math.round(ms / 1000);
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
  },

  /** 平台标签的语义色：B站粉、抖音蓝、音乐紫、嗅探/其它中性 */
  platformClass(p) {
    return {
      bilibili: 'accent', xiaohongshu: 'accent', podcast: 'accent', douyin: 'sky', 'douyin-shop': 'sky', wechat: 'sky',
      netease: 'purple', qq: 'purple', kuwo: 'purple', kugou: 'purple',
      sniff: 'sky',
    }[p] || 'neutral';
  },

  /** 任务标题：优先用落盘文件名（去掉目录与扩展名），没有就退回清晰度/ID */
  jobName(job) {
    // 队列里/失败的任务还没有 path：优先用提交时带的显示名（专辑/歌单/分P 都有），
    // 都没有才退回档位 id / 任务 id —— 否则任务卡只会写 `mmwt04ayr20` 这种内部 id。
    const path = job && job.path ? String(job.path) : '';
    if (!path) return (job && (job.name || job.formatId || job.id)) || '';
    const parts = path.split(/[\\/]/).filter(Boolean);
    const base = parts.pop() || path;
    // 商品图落盘是 `<商品标题>/images/`：末段是目录名，用上一级（商品标题）才看得懂
    if (!/\.[a-z0-9]{2,5}$/i.test(base) && parts.length) return parts.pop() || base;
    return base.replace(/\.[a-z0-9]{2,5}$/i, '');
  },
};
