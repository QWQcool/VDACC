/* Vue 3 迁移切片：无构建，直接由服务端托管。与旧版共用 /api 契约。 */
const I18N = window.VDACC_I18N;

const { createApp, ref, computed, watch, nextTick, onMounted, onBeforeUnmount } = Vue;

createApp({
  setup() {
    const token = new URLSearchParams(location.search).get('token') ||
      localStorage.getItem('vdl-token') || '';
    if (token) localStorage.setItem('vdl-token', token);

    const lang = ref(localStorage.getItem('vdl-lang') || 'zh');
    const t = (key) => (I18N[lang.value] && I18N[lang.value][key]) || key;

    const url = ref(new URLSearchParams(location.search).get('url') || '');
    const musicSites = ref([]);
    const activeTab = ref('probe');
    const librarySupported = ref(false);
    const watchlistSupported = ref(false);
    const clipSupported = ref(false);
    const bilingualSupported = ref(false);
    const markdownExportSupported = ref(false);
    const exportingKey = ref('');
    const transcribeSupported = ref(false);
    const batchMode = ref(false);
    const batchUrlsText = ref('');
    const batchUrlsOnlyNew = ref(true);
    const batchUrlsPreview = ref(null);
    const batchPreviewBusy = ref(false);
    const batchOnlyNew = ref(false);
    const listOnlyNewPreview = ref(null);
    const listOnlyNewBusy = ref(false);
    const withMetadata = ref(false);
    const withTranscribe = ref(false);
    const libraryQuery = ref('');
    const libraryPlatform = ref('');
    const libraryKind = ref('');
    const libraryAuthor = ref('');
    const libraryItems = ref([]);
    const libraryTotal = ref(0);
    const libraryOffset = ref(0);
    const libraryLimit = 20;
    const libraryHasMore = ref(false);
    const libraryBusy = ref(false);
    const libraryLoaded = ref(false);
    const libraryError = ref('');
    const watchlistItems = ref([]);
    const watchlistLoaded = ref(false);
    const watchlistBusy = ref(false);
    const watchlistError = ref('');
    const watchlistSummary = ref(null);
    const watchPreviews = ref({});
    const watchNewUrl = ref('');
    const watchNewName = ref('');
    const watchNewPreset = ref('');
    const watchNewInterval = ref(0);
    const readerOpen = ref(false);
    const readerItem = ref(null);
    const readerArtifacts = ref([]);
    const readerActiveIndex = ref(0);
    const readerMode = ref('lines');
    const readerCues = ref([]);
    const readerText = ref('');
    const readerTotal = ref(0);
    const readerLoadedLines = ref(0);
    const readerHasMore = ref(false);
    const readerNextCursor = ref(null);
    const readerBusy = ref(false);
    const readerError = ref('');
    const readerCopied = ref(false);
    const readerClipBusy = ref(false);
    const readerClipError = ref('');
    const readerClipResult = ref(null);
    const parsedBatchUrls = computed(() => String(batchUrlsText.value || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 200));
    const searchOpen = ref(false);
    const searchQuery = ref('');
    const searchPlatform = ref('all');
    const searchBusy = ref(false);
    const searchError = ref('');
    const searchResult = ref(null);
    watch([searchQuery, searchPlatform], () => {
      searchResult.value = null;
      searchError.value = '';
    });
    const partUrl = ref('');
    const result = ref(null);
    const selected = ref([]);
    const jobs = ref([]);
    const batches = ref([]);
    const batchesSupported = ref(false);
    const partRangeInput = ref('');
    const busy = ref(false);
    const submitting = ref(false);
    const reconnecting = ref(false);
    const settingsError = ref('');
    const message = ref('');
    const version = ref('');
    const connected = ref(false);
    // 右栏「运行状态」用：/api/health 里已经带了 outDir 与 limitRate
    const outDir = ref('');
    const limitRate = ref(0);
    const withCover = ref(true);
    // 附属产物开关：只对 B站 生效，持久化免得每次重开都要勾
    const withSubs = ref(localStorage.getItem('vdl-subs') === '1');
    const withDanmaku = ref(localStorage.getItem('vdl-danmaku') === '1');
    // 网易云：翻译歌词开关（持久化）。「只下歌词」是每次点按钮的动作，不记忆
    const withLyricsTranslate = ref(localStorage.getItem('vdl-lyrics-tr') === '1');
    // 专辑 / 歌单：与单条结果互斥，独立走 /api/album；默认一首都不勾（防误点整张专辑）
    const album = ref(null);
    const albumTracks = ref([]);
    const checkedTracks = ref([]);
    const loadingMore = ref(false);
    const allTracks = computed(() =>
      albumTracks.value.length > 0 && checkedTracks.value.length === albumTracks.value.length);
    const settingsOpen = ref(false);
    const sOutDir = ref('');
    const sDirTemplate = ref('');
    const sFileTemplate = ref('');
    const sTheme = ref('light');
    // 下载预设：与 CLI / MCP 共用后端 `/api/presets`（端上无此端点时保持空数组）
    const presets = ref([]);
    const selectedPreset = ref('');
    const pId = ref('');
    const pName = ref('');
    const pFormat = ref('');
    const pDirTemplate = ref('');
    const pFileTemplate = ref('');
    const presetBusy = ref(false);
    // 限速用 MB/s 呈现（后端是字节/秒）；空串 = 不限速
    const sLimitRateMB = ref('');
    const sConcurrency = ref(1);
    const sGeneric = ref(false);
    const compStatus = ref('');
    const compBusy = ref(false);
    const previewUrl = ref('');
    // B站 是 DASH 双轨：<video> 只有画面，音轨单独给一个隐藏 <audio>（成品预览没有这一项）
    const previewAudioUrl = ref('');
    const videoEl = ref(null);
    const audioEl = ref(null);
    // 账号状态（/api/auth）：本地凭据 + 在线校验结果
    const authRows = ref([]);
    const authBusy = ref(false);
    // B站 扫码登录：二维码与轮询状态都在前端，关掉弹层就停轮询（服务端不挂后台任务）
    const qrOpen = ref(false);
    // 哪些站点支持扫码由 /api/health 的能力位给（前端不写死，后端加站点这里自动跟上）
    const qrSites = ref([]);
    const qrSite = ref('bilibili');
    // 续期状态（只读）：平台说要不要刷新凭据
    const renewInfo = ref(null);
    const qrKey = ref('');
    const qrImage = ref('');
    const qrState = ref('idle');
    const qrMessage = ref('');
    let qrTimer = null;
    const diagRows = ref([]);
    const diagBusy = ref(false);
    const checkedParts = ref([]);
    // 每 P 的附属产物选择：{ [index]: { cover, subs, danmaku } }
    const partOpts = ref({});
    const partTracks = ref({});
    const batchLanguages = ref([]);
    const subFormats = ref(['srt']);
    const withChapters = ref(false);
    const canInspectBili = computed(() => /bilibili\.com|b23\.tv|^BV[0-9A-Za-z]{10}/i.test(url.value.trim()));
    const canEmbedChapters = !window.VDACC_ENGINE;
    const isBatch = computed(() =>
      !!(result.value && result.value.media.parts.length > 1));
    const allChecked = computed(() =>
      isBatch.value && checkedParts.value.length === result.value.media.parts.length);
    const someChecked = computed(() =>
      checkedParts.value.length > 0 && !allChecked.value);
    const estimated = computed(() => {
      const fmt = result.value && result.value.formats.find((f) => f.id === selected.value[0]);
      return fmt && fmt.bytes ? fmt.bytes * checkedParts.value.length : 0;
    });
    // 任务按状态分组：进行中置顶，已结束在后；组内保持原有先后
    const activeJobs = computed(() =>
      jobs.value.filter((j) => j.status === 'running' || j.status === 'queued'));
    const finishedJobs = computed(() =>
      jobs.value.filter((j) => j.status !== 'running' && j.status !== 'queued'));
    const failedJobs = computed(() => jobs.value.filter((j) => j.status === 'failed'));
    const orderedJobs = computed(() => [...activeJobs.value, ...finishedJobs.value]);

    const { size, dur, platformClass, jobName } = window.VDACC_FORMAT;

    const rateText = computed(() => {
      if (!limitRate.value) return t('unlimited');
      const mb = limitRate.value / 1048576;
      return mb >= 1 ? `${mb.toFixed(1)} MB/s` : `${Math.round(limitRate.value / 1024)} KB/s`;
    });

    function toggleAll() {
      if (!result.value) return;
      const parts = result.value.media.parts;
      const max = batchesSupported.value ? 200 : 20;
      checkedParts.value = allChecked.value ? [] : parts.slice(0, max).map((p) => p.index);
    }

    function togglePart(index) {
      const at = checkedParts.value.indexOf(index);
      if (at >= 0) { checkedParts.value.splice(at, 1); return; }
      const max = batchesSupported.value ? 200 : 20;
      if (checkedParts.value.length >= max) { message.value = t('limitHint'); return; }
      checkedParts.value.push(index);
    }

    function applyPartRange() {
      if (!result.value?.media?.parts?.length) return;
      const parts = result.value.media.parts;
      const raw = String(partRangeInput.value || '').replace(/，/g, ',').trim();
      if (!raw) { message.value = t('partRange'); return; }
      const byIndex = new Map(parts.map((p, i) => [Number(p.index || i + 1), p.index]));
      const picks = [];
      const seen = new Set();
      for (const seg of raw.split(',')) {
        const tok = seg.trim();
        const m = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(tok);
        if (!m) { message.value = `${t('partRange')}: ${tok}`; return; }
        const start = Number(m[1]);
        const end = m[2] !== undefined ? Number(m[2]) : start;
        if (start < 1 || end < start || end > parts.length) {
          message.value = `${t('partRange')}: 1-${parts.length}`;
          return;
        }
        for (let k = start; k <= end; k++) {
          const idx = byIndex.get(k);
          if (idx !== undefined && !seen.has(idx)) {
            seen.add(idx);
            picks.push(idx);
          }
        }
      }
      const max = batchesSupported.value ? 200 : 20;
      checkedParts.value = picks.slice(0, max);
      if (picks.length > max) message.value = t('limitHint');
    }

    // ── 每 P 的附属产物（弹幕 / 字幕 / 封面）──
    // 全局开关的作用是「一键设置所有 P」，单 P 还能再改；只让全局说了算会把
    // 「这一 P 不要弹幕」这种需求逼回命令行。
    const enabledSidecars = (platform) => ({
      cover: withCover.value && ['douyin', 'bilibili'].includes(platform),
      subs: withSubs.value && platform === 'bilibili',
      danmaku: withDanmaku.value && platform === 'bilibili',
      // 只有网易云有歌词；其它平台不带这个键，免得后端多一个无意义字段
      ...(platform === 'netease' ? { lyricsTranslate: withLyricsTranslate.value } : {}),
    });

    // 每次解析重新绑定稿件，避免上一份稿件的 P1 语言被套到下一份。
    function initPartOpts(parts, platform) {
      partOpts.value = Object.fromEntries(parts.map(p => [p.index, { ...enabledSidecars(platform), subLangs: [] }]));
      partRangeInput.value = '';
      batchLanguages.value = [];
      subFormats.value = ['srt'];
      partTracks.value = {};
      withChapters.value = false;
      const current = parts.find(p => p.selected) || parts[0];
      if (platform === 'bilibili' && current) partTracks.value[current.index] = result.value.media;
    }

    // 字幕逐 P 查询，避免打开大合集就为每一集请求播放器。
    async function inspectPart(part) {
      const tracks = partTracks.value;
      if (tracks[part.index]?.loading) return;
      tracks[part.index] = { loading: true };
      const data = await api('/api/probe', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: { url: part.url, inspectOnly: true },
      });
      tracks[part.index] = data.ok ? data.media : { subtitleReason: errorText(data) };
    }

    function toggleSubFormat(fmt) {
      const next = [...subFormats.value];
      const at = next.indexOf(fmt);
      if (at >= 0) {
        if (next.length === 1) return;
        next.splice(at, 1);
      } else {
        next.push(fmt);
      }
      subFormats.value = next;
    }

    function togglePartLanguage(index, lang) {
      const opts = optOf(index);
      const next = [...(opts.subLangs || [])];
      const at = next.indexOf(lang);
      if (at >= 0) next.splice(at, 1);
      else next.push(lang);
      partOpts.value = {
        ...partOpts.value,
        [index]: { ...opts, subLangs: next, subs: next.length > 0 || opts.subs },
      };
    }

    function clearPartLanguages(index) {
      const opts = optOf(index);
      partOpts.value = { ...partOpts.value, [index]: { ...opts, subLangs: [] } };
    }

    function toggleBatchLanguage(lang) {
      const next = [...batchLanguages.value];
      const at = next.indexOf(lang);
      if (at >= 0) next.splice(at, 1);
      else next.push(lang);
      batchLanguages.value = next;
      for (const p of result.value?.media?.parts || []) {
        const opts = optOf(p.index);
        partOpts.value[p.index] = { ...opts, subLangs: [...next], subs: next.length > 0 || opts.subs };
      }
      if (next.length) withSubs.value = true;
    }

    function clearBatchLanguages() {
      batchLanguages.value = [];
      for (const p of result.value?.media?.parts || []) clearPartLanguages(p.index);
    }

    const optOf = (index) => partOpts.value[index] || { ...enabledSidecars(result.value?.platform), subLangs: [] };

    function togglePartOpt(index, kind) {
      const current = { ...optOf(index) };
      current[kind] = !current[kind];
      partOpts.value = { ...partOpts.value, [index]: current };
    }

    /** 修改一个全局开关时，保留逐 P 选择的其他选项和语言。 */
    function applySidecarsToAll(key) {
      const base = enabledSidecars(result.value?.platform);
      for (const p of result.value?.media.parts || []) {
        partOpts.value[p.index] = { ...optOf(p.index), [key]: base[key] };
      }
    }

    const chosenFormat = computed(() => (result.value?.formats || [])
      .find((f) => f.id === (selected.value[0] || '')));

    // ── 图集素材（抖音商城 + 抖音普通图文等画廊与下载口径）──
    // 图集是一批图片（可选附带视频或配乐），不与普通视频的多画质单选混在一起。
    const isShop = computed(() => result.value?.platform === 'douyin-shop');
    const hasGallery = computed(() => {
      const m = result.value?.media;
      return !!(m && ((m.images && m.images.length) || (m.detailImages && m.detailImages.length)));
    });
    const shopGroups = computed(() => {
      if (!hasGallery.value || !result.value?.media) return [];
      const m = result.value.media;
      if (isShop.value) {
        return [
          { id: 'shop-images', label: t('shopImages'), urls: m.images || [] },
          { id: 'shop-detail', label: t('shopDetail'), urls: m.detailImages || [] },
        ].filter((g) => g.urls.length);
      }
      return [
        { id: 'images', label: t('galleryImages'), urls: m.images || [] },
        { id: 'detail', label: t('shopDetail'), urls: m.detailImages || [] },
      ].filter((g) => g.urls.length);
    });
    // 图片档位由画廊自己的 chip 勾选，画质行只留视频/配乐等其它素材，避免两处重复开关
    const qualityFormats = computed(() => {
      const all = result.value?.formats || [];
      if (!hasGallery.value) return all.filter(f => f.id !== 'subtitle');
      const inGallery = new Set(shopGroups.value.map((g) => g.id));
      return all.filter((f) => !inGallery.has(f.id));
    });
    // 图片没有 bytes，显示格式后缀比一个「—」有用
    const formatSub = (f) => (hasGallery.value && !f.bytes ? f.ext.toUpperCase() : size(f.bytes));
    const shopPicks = ref({});
    function selectPictures(group, index) {
      const current = shopPicks.value[group.id] || [];
      const all = group.urls.map((_, i) => i + 1);
      const next = index === undefined
        ? (current.length === all.length ? [] : all)
        : (current.includes(index) ? current.filter(i => i !== index) : [...current, index]);
      shopPicks.value[group.id] = next;
      if (selected.value.includes(group.id) !== !!next.length) toggleFormat(group.id);
    }
    const downloadButtonText = computed(() => {
      if (isBatch.value) return `${t('download')} (${checkedParts.value.length})`;
      if (hasGallery.value) {
        const count = shopGroups.value.reduce((sum, g) => sum + (shopPicks.value[g.id]?.length || 0), 0);
        const extra = qualityFormats.value.filter((f) => selected.value.includes(f.id)).length;
        return `${t('download')} (${count + extra})`;
      }
      return `${t('download')} (${selected.value.length})`;
    });
    /** 一次提交处理图集选图与可选媒体轨。带上预览时的图片标识，顺序变化时让用户重新选择。 */
    function shopRequest() {
      if (isShop.value) {
        const images = shopPicks.value['shop-images'] || [];
        const detail = shopPicks.value['shop-detail'] || [];
        return {
          formatIds: [selected.value.includes('shop-video') ? 'shop-video' : ''],
          ...(images.length ? { imageIndices: images } : {}),
          ...(detail.length ? { detailIndices: detail } : {}),
          ...(images.length || detail.length ? { imageKeys: result.value.media.imageKeys } : {}),
        };
      }
      const images = shopPicks.value['images'] || [];
      const wantAudio = selected.value.includes('audio');
      const wantLive = !images.length && selected.value.includes('live');
      const wantNote = !images.length && !wantLive && selected.value.includes('note');
      const isWechat = result.value?.platform === 'wechat';
      const defaultGalleryFmt = isWechat ? 'article' : 'images';
      return {
        formatIds: [wantAudio ? 'audio' : (wantLive ? 'live' : (wantNote ? 'note' : (images.length ? defaultGalleryFmt : (isWechat ? 'article' : ''))))],
        ...(images.length ? { imageIndices: images, imageKeys: result.value.media.imageKeys } : {}),
      };
    }

    const forceCheck = ref(false);
    const historyReuse = ref(false);
    const pictureResults = job => (job.artifacts || []).filter(a => a.index && ['image', 'detail_image', 'live_photo'].includes(a.kind));
    const subtitleResults = (job) => {
      const items = (job.artifacts || []).filter((a) => a.kind === 'subtitle');
      if (items.length) return items;
      return (job.subtitles || []).map((s) => ({
        kind: 'subtitle', status: s.status, language: s.lang ?? s.requestedLang ?? null,
        subtitleFormat: s.format, ext: s.format, path: s.path, reason: s.reason,
      }));
    };

    // ── 收藏夹 / 合集：列表入口，逐条勾选后下载 ──
    const collection = ref(null);
    const collectionChecked = ref([]);
    const collectionBusy = ref(false);
    const collectionMore = ref(false);

    // 只认明确是"列表页"的链接；纯数字不当收藏夹（用户更可能贴裸编号）
    const isCollectionUrl = (v) => {
      const s = String(v || '');
      return /favlist|collectiondetail|seriesdetail|media_id=|\/channel\/collection/i.test(s)
        || /bilibili\.com\/(?:list\/)?watchlater(?:[/?#]|$)/i.test(s)
        || /space\.bilibili\.com\/\d+(?:\/(?:upload\/)?video)?\/?(?:[?#]|$)/i.test(s)
        || /m\.bilibili\.com\/space\/\d+(?:\/video)?\/?(?:[?#]|$)/i.test(s);
    };
    const collectionKindBadge = (kind) => ({
      fav: 'FAVORITES',
      season: 'COLLECTION',
      space: 'UPLOADS',
      toview: 'WATCH LATER',
    }[kind] || 'COLLECTION');

    const collableItems = computed(() => (collection.value?.items || []).filter((i) => i.state === 'ok'));
    const allCollChecked = computed(() => collableItems.value.length > 0
      && collectionChecked.value.length === collableItems.value.length);
    const someCollChecked = computed(() => collectionChecked.value.length > 0 && !allCollChecked.value);

    async function loadCollection(value, page = 1) {
      if (page === 1) collectionBusy.value = true; else collectionMore.value = true;
      const data = await api('/api/collection', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { url: value, page },
      });
      collectionBusy.value = false;
      collectionMore.value = false;
      if (!data.ok) { message.value = errorText(data); return; }
      if (page === 1) {
        listOnlyNewPreview.value = null;
        collection.value = { ...data };
        collectionChecked.value = [];
        result.value = null;
        album.value = null;
        url.value = value;
      } else {
        // 第 2 页起后端给不出 media_count（B站 只在第一页的 info 里带），不能让 total 被 0 覆盖，
        // 否则界面会显示「已列 20 / 0」。按 bvid 去重，翻页边界重复的条目不重复追加。
        const known = collection.value?.items || [];
        const ids = new Set(known.map((i) => i.bvid).filter(Boolean));
        const added = (data.items || []).filter((i) => !i.bvid || !ids.has(i.bvid));
        collection.value = {
          ...collection.value,
          ...data,
          total: data.total || collection.value?.total || known.length + added.length,
          items: [...known, ...added],
        };
      }
    }

    function toggleColl(bvid) {
      const at = collectionChecked.value.indexOf(bvid);
      if (at >= 0) { collectionChecked.value.splice(at, 1); return; }
      collectionChecked.value.push(bvid);
    }

    function toggleAllColl() {
      collectionChecked.value = allCollChecked.value ? [] : collableItems.value.map((i) => i.bvid);
    }

    const loadMoreCollection = () => {
      if (!collection.value) return;
      loadCollection(url.value, (collection.value.page || 1) + 1);
    };

    async function downloadCollection() {
      if (submitting.value || !collection.value) return;
      const picked = collableItems.value.filter((i) => collectionChecked.value.includes(i.bvid));
      if (!picked.length) return;
      return submitDownloads(picked.map((item) => ({
        url: item.url, formatIds: [''], name: item.title, ...enabledSidecars('bilibili'),
        ...(withMetadata.value ? { metadata: true } : {}),
        ...(withTranscribe.value ? { transcribe: true } : {}),
        ...(selectedPreset.value ? { preset: selectedPreset.value } : {}),
      })));
    }
    const statusLabel = (status) => ({
      queued: t('queued_s'), running: t('running'),
      done: t('done'), failed: t('failed'), cancelled: t('cancelled'),
    }[status] || status);

    async function api(path, opts = {}) {
      try {
        if (path === '/api/jobs' && opts.method === 'POST' && forceCheck.value) {
          opts = { ...opts, body: { ...opts.body, force: true } };
        }
        const { status, data } = await window.VDACC_API.request(token, path, opts);
        if (status === 401) connected.value = false;
        return data;
      } catch {
        // 单次接口失败不等于 SSE 已断开；在线状态以持有的连接为准。
        if (!events || events.readyState !== EventSource.OPEN) connected.value = false;
        return { ok: false, error: { code: 'network_error', message: t('networkError') } };
      }
    }

    const errorText = (data) => [data?.error?.message, data?.error?.next_action].filter(Boolean).join(' · ') || t('failed');

    function toggleLang() {
      lang.value = lang.value === 'zh' ? 'en' : 'zh';
      localStorage.setItem('vdl-lang', lang.value);
    }

    function toggleTheme() {
      const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      localStorage.setItem('vdl-theme', next);
    }

    function toggleFormat(id) {
      const at = selected.value.indexOf(id);
      if (at >= 0) selected.value.splice(at, 1);
      else selected.value.push(id);
    }

    // 歌单与专辑走同一个端点（/api/album）：两者都是「列一批曲目让用户勾选」，
    // 后端按路径里的 playlist 分派，界面复用同一张列表卡。
    const isAlbumUrl = (value) =>
      /music\.163\.com\/(?:#\/)?(?:m\/)?(?:album|playlist)/i.test(value)
      || /y\.qq\.com\/.*albumDetail/i.test(value)
      // QQ 歌单：`/n/ryqq/playlist/<数字>` 与分享页 `taoge.html?id=<数字>`
      || /y\.qq\.com\/.*\/(?:playlist\/\d+|taoge\.html)/i.test(value)
      // 酷狗歌单：`/yy/special/single/<id>.html`、`/plist/list/<id>`
      // 酷狗歌单 `/special/single/<id>`、`/plist/list/<id>`；专辑 `/yy/album/single/<id>.html`
      || /kugou\.com\/.*\/(?:special\/single|plist\/list)\/\d+/i.test(value)
      || /kugou\.com\/(?:.*\/)?album\/(?:single\/)?\d+/i.test(value)
      // 播客节目（小宇宙 /podcast/<id> 与通用 RSS；排除单集 #vdacc-ep=）
      || /xiaoyuzhoufm\.com\/podcast\/[0-9a-f]{24}/i.test(value)
      || (!/#vdacc-ep=/i.test(value) && (
        /^https?:\/\/(?:feed\.xyzfm\.space|feeds\.(?:fireside|transistor|megaphone|buzzsprout|captivate|acast|soundcloud|podbean)\.fm|feeds\.simplecast\.com|feeds\.npr\.org|rss\.art19\.com)\//i.test(value)
        || /^https?:\/\/justpodmedia\.com\/rss\//i.test(value)
        || /\.(?:rss|xml)(?:[?#]|$)/i.test(value)
      ));

    async function probeUrl(target, inspectOnly = false) {
      const value = (target || url.value).trim();
      if (!value || busy.value || submitting.value) return;
      busy.value = true;
      message.value = '';

      // 专辑 / 歌单链接：先列曲目（上限 20），再按勾选逐首建任务
      if (isAlbumUrl(value)) {
        listOnlyNewPreview.value = null;
        const data = await api('/api/album', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: { url: value },
        });
        busy.value = false;
        if (!data.ok) {
          message.value = errorText(data);
          return;
        }
        // dropped / hasMore 在响应顶层，挂到 album 上给模板用（分批必须让用户看到）
        album.value = {
          ...data.album,
          dropped: data.dropped || 0,
          hasMore: !!data.hasMore,
          nextOffset: data.nextOffset || 0,
          warnings: data.warnings || [],
        };
        albumTracks.value = data.tracks || [];
        checkedTracks.value = [];
        result.value = null;
        // 列表卡互斥：先粘收藏夹再粘专辑/歌单时，不能两张卡同时挂着
        collection.value = null;
        collectionChecked.value = [];
        selected.value = [];
        url.value = value;
        return;
      }
      album.value = null;
      albumTracks.value = [];
      checkedTracks.value = [];

      // 收藏夹 / 合集：这不是"一个视频"，走列表入口；由用户勾选后逐条建任务
      if (isCollectionUrl(value)) {
        busy.value = false;
        await loadCollection(value);
        return;
      }
      collection.value = null;
      collectionChecked.value = [];

      const data = await api('/api/probe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { url: value, inspectOnly },
      });
      busy.value = false;
      if (!data.ok) {
        message.value = errorText(data);
        return;
      }
      result.value = data;
      url.value = value;
      partUrl.value = data.media.source_url || value;
      selected.value = data.formats.filter((f) => f.available && f.recommended).map((f) => f.id);
      if (!selected.value.length) {
        selected.value = data.formats.filter((f) => f.available && f.id !== 'subtitle').slice(0, 1).map((f) => f.id);
      }
      // 图集/商城默认全选图片（商城同时选视频与详情图），避免漏下
      if (data.platform === 'douyin-shop') {
        selected.value = data.formats.filter((f) => f.available).map((f) => f.id);
        shopPicks.value = Object.fromEntries(shopGroups.value.map(g => [g.id, g.urls.map((_, i) => i + 1)]));
      } else if (hasGallery.value) {
        selected.value = shopGroups.value.map((g) => g.id);
        shopPicks.value = Object.fromEntries(shopGroups.value.map(g => [g.id, g.urls.map((_, i) => i + 1)]));
      }
      checkedParts.value = data.media.parts.length > 1
        ? (data.media.parts.length <= 20 ? data.media.parts.map((p) => p.index) : [])
        : [];
      if (data.platform === 'bilibili' && data.media.parts.length > 1) {
        const current = data.media.parts.find(p => p.selected) || data.media.parts[0];
        checkedParts.value = [current.index];
      }
      initPartOpts(data.media.parts, data.platform);
    }

    async function searchMusic(page = 1) {
      const query = searchQuery.value.trim();
      if (!query || searchBusy.value || busy.value) return;
      searchBusy.value = true;
      searchError.value = '';
      const data = await api('/api/search', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: { query, platform: searchPlatform.value, page },
      });
      searchBusy.value = false;
      // 部分平台失败仍展示能用的候选，网络失败时保留上一页供重试。
      if (data.groups?.length) searchResult.value = data;
      else searchError.value = errorText(data);
    }

    async function selectSong(track) {
      if (busy.value || submitting.value || searchBusy.value) return;
      // 新候选解析失败时也要清掉旧档位，避免用旧档位提交新链接。
      result.value = null;
      selected.value = [];
      url.value = track.url;
      searchError.value = '';
      await probeUrl(track.url);
      if (result.value) searchOpen.value = false;
      else searchError.value = message.value;
    }

    const probe = () => probeUrl(url.value);
    const inspectBili = () => probeUrl(url.value, true);
    const probePart = () => probeUrl(partUrl.value);

    function toggleTrack(id) {
      const at = checkedTracks.value.indexOf(id);
      if (at >= 0) { checkedTracks.value.splice(at, 1); return; }
      checkedTracks.value.push(id);
    }

    function toggleAllTracks() {
      checkedTracks.value = allTracks.value ? [] : albumTracks.value.map((x) => x.id);
    }

    /** 专辑超过 20 首时按批追加；已勾选的曲目保留，不清空用户的选择。 */
    async function loadMoreTracks() {
      if (!album.value || !album.value.hasMore || loadingMore.value) return;
      loadingMore.value = true;
      const data = await api('/api/album', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { url: url.value, offset: album.value.nextOffset },
      });
      loadingMore.value = false;
      if (!data.ok) {
        message.value = (data.error && data.error.message) || 'failed';
        return;
      }
      const known = new Set(albumTracks.value.map((t) => t.id));
      const added = (data.tracks || []).filter((t) => !known.has(t.id));
      albumTracks.value = [...albumTracks.value, ...added];
      album.value = {
        ...album.value,
        dropped: data.dropped || 0,
        hasMore: !!data.hasMore,
        nextOffset: data.nextOffset || albumTracks.value.length,
      };
    }

    // 仅音频档位由 probe 的 formats 提供（B站 DASH 音频轨是独立文件）。
    // 无音轨的稿件禁用行内按钮。
    const audioFormat = computed(() => (result.value?.formats || [])
      .find((f) => f.id === 'audio' && f.available));

    // 行内按钮只作用于所在 P。批量按钮按勾选范围提交，选项一致且支持批次数时合并走服务端批量队列。
    function downloadBili(formatIds, singlePart) {
      const media = result.value.media;
      const parts = singlePart ? [singlePart] : media.parts.filter(p => !isBatch.value || checkedParts.value.includes(p.index));
      const formats = subFormats.value.length ? [...subFormats.value] : ['srt'];
      const hasCustomFormats = !(formats.length === 1 && formats[0] === 'srt');
      const buildOpts = (part) => {
        const opts = optOf(part.index);
        const langs = Array.isArray(opts.subLangs) ? opts.subLangs : [];
        const onlySubs = formatIds[0] === 'subtitle';
        const includeSubs = onlySubs || opts.subs;
        const langOpts = includeSubs
          ? (langs.length === 1 ? { subLang: langs[0] } : langs.length > 1 ? { subLangs: langs } : {})
          : {};
        const formatOpts = includeSubs && hasCustomFormats ? { subFormats: formats } : {};
        return onlySubs
          ? { subs: true, ...langOpts, ...formatOpts, ...(withMetadata.value ? { metadata: true } : {}) }
          : {
              cover: opts.cover, subs: opts.subs, danmaku: opts.danmaku, ...langOpts, ...formatOpts, chapters: withChapters.value,
              ...(withMetadata.value ? { metadata: true } : {}),
              ...(withTranscribe.value ? { transcribe: true } : {}),
            };
      };
      if (!singlePart && batchesSupported.value && parts.length > 1 && formatIds.length === 1) {
        const optionRows = parts.map(buildOpts);
        const firstSig = JSON.stringify(optionRows[0]);
        if (optionRows.every((o) => JSON.stringify(o) === firstSig)) {
          return submitBatchRequest({
            url: media.source_url,
            kind: 'parts',
            parts: parts.map((p) => p.index),
            formatId: formatIds[0],
            ...optionRows[0],
            ...(batchOnlyNew.value ? { onlyNew: true } : {}),
            ...(selectedPreset.value ? { preset: selectedPreset.value } : {}),
            ...(forceCheck.value ? { force: true } : {}),
          });
        }
      }
      const requests = parts.map(part => ({
        url: part.url || media.source_url, name: part.title, formatIds, ...buildOpts(part),
        ...(selectedPreset.value ? { preset: selectedPreset.value } : {}),
      }));
      return submitDownloads(requests);
    }

    async function download() {
      if (submitting.value || busy.value) return;
      const requests = [];
      const platform = result.value?.platform;
      const presetOpt = selectedPreset.value ? { preset: selectedPreset.value } : {};
      const sidecars = {
        cover: withCover.value && ['douyin', 'bilibili', 'xiaohongshu', 'podcast'].includes(platform),
        subs: withSubs.value && platform === 'bilibili',
        danmaku: withDanmaku.value && platform === 'bilibili',
        ...(withMetadata.value ? { metadata: true } : {}),
        ...(withTranscribe.value && !hasGallery.value ? { transcribe: true } : {}),
        ...(platform === 'netease' ? { lyricsTranslate: withLyricsTranslate.value } : {}),
      };
      if (album.value) {
        const isPodcastList = album.value.kind === 'podcast';
        // 音乐封面由引擎内嵌；独立视频封面开关不冒充音乐 sidecar 能力。
        for (const track of albumTracks.value.filter((x) => checkedTracks.value.includes(x.id))) {
          // name 只是显示用（不参与落盘命名）：队列里与失败的任务卡靠它认出是哪首歌
          requests.push({
            url: track.url,
            formatIds: [''],
            name: track.author ? `${track.author} - ${track.title}` : track.title,
            ...(isPodcastList && withMetadata.value ? { metadata: true } : {}),
            ...(isPodcastList && withTranscribe.value ? { transcribe: true } : {}),
            ...presetOpt,
          });
        }
      } else if (result.value && selected.value.length) {
        if (platform === 'bilibili' && result.value.media.parts.length) {
          return downloadBili([...selected.value]);
        } else {
          requests.push({
            url: result.value.media.source_url || url.value,
            ...(hasGallery.value ? shopRequest() : { formatIds: [...selected.value] }),
            ...sidecars,
            ...presetOpt,
          });
        }
      }
      return submitDownloads(requests);
    }

    async function submitDownloads(requests) {
      if (!requests.length || busy.value || submitting.value) return;
      submitting.value = true;
      let ok = 0;
      let deduped = 0;
      const errors = [];
      try {
        for (const body of requests) {
          const data = await api('/api/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
          if (data.ok) {
            for (const job of data.jobs || []) upsert(job);
            // 复用可能来自进行中的任务，也可能来自已核对的历史。
            deduped += (data.reused || []).length;
            ok += 1;
          } else errors.push(errorText(data));
        }
        message.value = `${t('queued')} ${ok}/${requests.length}`
          + (deduped ? ` · ${t('deduped')} ${deduped}` : '')
          + (errors.length ? ` · ${[...new Set(errors)].join('；')}` : '');
      } finally {
        submitting.value = false;
      }
    }

    /**
     * 只下载歌词（网易云）：建一个 `lyricsOnly` 任务，不碰音频。
     * 文件名由引擎拼成「歌手 - 歌名.lrc」，任务卡显示的是产物名。
     */
    async function downloadLyricsOnly() {
      if (!result.value || submitting.value || busy.value) return;
      submitting.value = true;
      try {
        const media = result.value.media;
        const name = [media.author, media.title].filter(Boolean).join(' - ');
        const data = await api('/api/jobs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: {
            url: media.source_url || url.value,
            formatIds: [''],
            name: name ? `${name} 歌词` : '歌词',
            lyricsOnly: true,
            lyricsTranslate: withLyricsTranslate.value,
          },
        });
        if (data.ok) {
          for (const job of data.jobs || []) upsert(job);
          message.value = data.reused?.length ? t('deduped') : `${t('queued')} 1/1`;
        } else {
          message.value = errorText(data);
        }
      } finally {
        submitting.value = false;
      }
    }

    function persistSidecars(key) {
      localStorage.setItem('vdl-subs', withSubs.value ? '1' : '0');
      localStorage.setItem('vdl-danmaku', withDanmaku.value ? '1' : '0');
      localStorage.setItem('vdl-lyrics-tr', withLyricsTranslate.value ? '1' : '0');
      // 全局开关同时是「套用到所有 P」，界面上写了这句，行为就得对上
      if (typeof key === 'string') applySidecarsToAll(key);
    }

    function upsert(job) {
      window.VDACC_JOBS.upsert(jobs.value, job);
    }

    function upsertBatch(batch) {
      const at = batches.value.findIndex((b) => b.id === batch.id);
      if (at >= 0) batches.value[at] = batch;
      else batches.value.unshift(batch);
    }

    const batchStatusLabel = (status) => ({
      running: t('batchRunning'), done: t('batchDone'), partial: t('batchPartial'),
      failed: t('failed'), cancelled: t('cancelled'),
    }[status] || status);

    async function submitBatchRequest(body) {
      if (busy.value || submitting.value) return null;
      submitting.value = true;
      try {
        const data = await api('/api/batches', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
        });
        if (data.ok && data.upToDate) {
          message.value = t('batchUpToDate');
        } else if (data.ok && data.batch) {
          upsertBatch(data.batch);
          message.value = `${t('batchSubmit')} (${data.batch.counts?.total || 0})`;
        } else {
          message.value = errorText(data);
        }
        return data;
      } finally {
        submitting.value = false;
      }
    }

    function toggleSearchMode() {
      batchMode.value = false;
      searchOpen.value = !searchOpen.value;
    }

    function toggleBatchMode() {
      searchOpen.value = false;
      batchMode.value = !batchMode.value;
      if (batchMode.value) batchUrlsPreview.value = null;
    }

    async function previewBatchUrls() {
      if (!parsedBatchUrls.value.length || batchPreviewBusy.value) return;
      batchPreviewBusy.value = true;
      message.value = '';
      try {
        const data = await api('/api/batches/preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: {
            urls: parsedBatchUrls.value,
            kind: 'urls',
            ...(batchUrlsOnlyNew.value ? { onlyNew: true } : {}),
            ...(selectedPreset.value ? { preset: selectedPreset.value } : {}),
            ...(withMetadata.value ? { metadata: true } : {}),
          },
        });
        if (data.ok) batchUrlsPreview.value = data;
        else message.value = errorText(data);
      } finally {
        batchPreviewBusy.value = false;
      }
    }

    async function submitBatchUrls() {
      if (!parsedBatchUrls.value.length) { message.value = t('batchNoUrls'); return; }
      const data = await submitBatchRequest({
        urls: parsedBatchUrls.value,
        kind: 'urls',
        ...(batchUrlsOnlyNew.value ? { onlyNew: true } : {}),
        ...(selectedPreset.value ? { preset: selectedPreset.value } : {}),
        ...(withMetadata.value ? { metadata: true } : {}),
        ...(withTranscribe.value ? { transcribe: true } : {}),
        ...(forceCheck.value ? { force: true } : {}),
      });
      if (data?.ok) batchUrlsPreview.value = null;
    }

    async function previewListOnlyNew(kind) {
      if (!url.value.trim() || listOnlyNewBusy.value) return;
      listOnlyNewBusy.value = true;
      message.value = '';
      try {
        const data = await api('/api/batches/preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: {
            url: url.value.trim(),
            kind,
            onlyNew: true,
            ...(selectedPreset.value ? { preset: selectedPreset.value } : {}),
            ...(withMetadata.value ? { metadata: true } : {}),
          },
        });
        if (data.ok) {
          listOnlyNewPreview.value = { ...data, scope: kind === 'collection' ? 'collection' : 'album', kind };
        } else {
          message.value = errorText(data);
        }
      } finally {
        listOnlyNewBusy.value = false;
      }
    }

    async function submitListOnlyNew(kind) {
      if (!url.value.trim()) return;
      const data = await submitBatchRequest({
        url: url.value.trim(),
        kind,
        onlyNew: true,
        ...(selectedPreset.value ? { preset: selectedPreset.value } : {}),
        ...(withMetadata.value ? { metadata: true } : {}),
        ...(withTranscribe.value ? { transcribe: true } : {}),
      });
      if (data?.ok) listOnlyNewPreview.value = null;
    }

    function switchTab(tab) {
      if (tab === 'library' && !librarySupported.value) return;
      if (tab === 'watchlist' && !watchlistSupported.value) return;
      activeTab.value = tab;
      if (tab === 'library' && !libraryLoaded.value) searchLocalLibrary(0);
      if (tab === 'watchlist' && !watchlistLoaded.value) loadWatchlist();
    }

    function watchStatusLabel(status) {
      if (status === 'up_to_date') return t('watchUpToDate');
      if (status === 'updates_available') return t('watchUpdatesFound');
      if (status === 'synced') return t('watchSynced');
      if (status === 'error') return t('watchError');
      return t('watchIdle');
    }

    async function loadWatchlist() {
      if (!watchlistSupported.value) return;
      watchlistError.value = '';
      const data = await api('/api/watchlist');
      if (data.ok && Array.isArray(data.items)) {
        watchlistItems.value = data.items;
        watchlistLoaded.value = true;
      } else {
        watchlistError.value = errorText(data);
      }
    }

    async function submitAddWatch() {
      if (!watchlistSupported.value || !watchNewUrl.value.trim() || watchlistBusy.value) return;
      watchlistBusy.value = true;
      watchlistError.value = '';
      try {
        const data = await api('/api/watchlist', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: {
            url: watchNewUrl.value.trim(),
            ...(watchNewName.value.trim() ? { name: watchNewName.value.trim() } : {}),
            ...(watchNewPreset.value ? { preset: watchNewPreset.value } : {}),
            intervalMin: Number(watchNewInterval.value) || 0,
          },
        });
        if (!data.ok) {
          watchlistError.value = errorText(data);
          return;
        }
        watchlistItems.value = Array.isArray(data.items) ? data.items : watchlistItems.value;
        watchNewUrl.value = '';
        watchNewName.value = '';
        message.value = t('watchAdded');
      } finally {
        watchlistBusy.value = false;
      }
    }

    async function addCurrentListToWatch(title, kind) {
      const target = url.value.trim();
      if (!watchlistSupported.value || !target || watchlistBusy.value) return;
      watchlistBusy.value = true;
      try {
        const data = await api('/api/watchlist', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: {
            url: target,
            ...(title ? { name: title } : {}),
            ...(kind ? { kind } : {}),
            ...(selectedPreset.value ? { preset: selectedPreset.value } : {}),
          },
        });
        if (!data.ok) {
          message.value = errorText(data);
          return;
        }
        watchlistItems.value = Array.isArray(data.items) ? data.items : watchlistItems.value;
        watchlistLoaded.value = true;
        message.value = t('watchAdded');
      } finally {
        watchlistBusy.value = false;
      }
    }

    async function toggleWatchEnabled(item) {
      if (!item || watchlistBusy.value) return;
      watchlistBusy.value = true;
      watchlistError.value = '';
      try {
        const data = await api(`/api/watchlist/${encodeURIComponent(item.id)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: { enabled: !item.enabled },
        });
        if (!data.ok) {
          watchlistError.value = errorText(data);
          return;
        }
        if (Array.isArray(data.items)) watchlistItems.value = data.items;
      } finally {
        watchlistBusy.value = false;
      }
    }

    async function removeWatch(item) {
      if (!item || watchlistBusy.value) return;
      watchlistBusy.value = true;
      watchlistError.value = '';
      try {
        const data = await api(`/api/watchlist/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
        if (!data.ok) {
          watchlistError.value = errorText(data);
          return;
        }
        if (Array.isArray(data.items)) watchlistItems.value = data.items;
        const nextPreviews = { ...watchPreviews.value };
        delete nextPreviews[item.id];
        watchPreviews.value = nextPreviews;
      } finally {
        watchlistBusy.value = false;
      }
    }

    async function syncWatchItems(opts = {}) {
      if (!watchlistSupported.value || watchlistBusy.value) return;
      watchlistBusy.value = true;
      watchlistError.value = '';
      try {
        const data = await api('/api/watchlist/sync', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: {
            preview: opts.preview === true,
            ...(opts.id ? { id: opts.id } : {}),
          },
        });
        if (!data || (!data.ok && !Array.isArray(data.items))) {
          watchlistError.value = errorText(data);
          return;
        }
        watchlistSummary.value = data;
        if (Array.isArray(data.watchlist)) watchlistItems.value = data.watchlist;
        const nextPreviews = { ...watchPreviews.value };
        for (const it of data.items || []) {
          if (opts.preview && it.items?.length) nextPreviews[it.id] = it;
          else delete nextPreviews[it.id];
        }
        watchPreviews.value = nextPreviews;
      } finally {
        watchlistBusy.value = false;
      }
    }

    function jumpToJobs() {
      activeTab.value = 'probe';
      nextTick(() => {
        document.getElementById('jobs')?.scrollIntoView({ behavior: 'auto' });
      });
    }

    const kindLabel = (kind) => t('kind_' + kind) !== 'kind_' + kind ? t('kind_' + kind) : (kind || 'text');
    const readableArtifactsOf = (item) => (item?.artifacts || []).filter((a) => a.readable);
    const formatLibraryDate = (value) => {
      if (!value) return '';
      const d = new Date(value);
      if (!Number.isFinite(d.getTime())) return String(value).slice(0, 10);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };

    async function searchLocalLibrary(offset = 0) {
      if (!librarySupported.value || libraryBusy.value) return;
      libraryBusy.value = true;
      libraryError.value = '';
      try {
        const data = await api('/api/library', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: {
            ...(libraryQuery.value.trim() ? { q: libraryQuery.value.trim() } : {}),
            ...(libraryPlatform.value ? { platform: libraryPlatform.value } : {}),
            ...(libraryKind.value ? { kind: libraryKind.value } : {}),
            ...(libraryAuthor.value.trim() ? { author: libraryAuthor.value.trim() } : {}),
            limit: libraryLimit,
            offset,
          },
        });
        libraryLoaded.value = true;
        if (!data.ok) {
          libraryError.value = errorText(data);
          return;
        }
        libraryItems.value = Array.isArray(data.items) ? data.items : [];
        libraryTotal.value = Number(data.total || 0);
        libraryOffset.value = Number(data.offset || 0);
        libraryHasMore.value = !!data.hasMore;
      } finally {
        libraryBusy.value = false;
      }
    }

    async function reindexLocalLibrary() {
      if (!librarySupported.value || libraryBusy.value) return;
      libraryBusy.value = true;
      libraryError.value = '';
      try {
        const data = await api('/api/library/reindex', { method: 'POST' });
        if (!data.ok) {
          libraryError.value = errorText(data);
          return;
        }
        message.value = `${t('libraryReindexed')} (${data.indexedAssets || 0} / ${data.indexedDocs || 0})`;
      } finally {
        libraryBusy.value = false;
      }
      await searchLocalLibrary(0);
    }

    async function revealLibraryItem(item) {
      const targetPath = item?.artifacts?.[0]?.path;
      if (!targetPath) return;
      const data = await api('/api/reveal', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: { path: targetPath },
      });
      if (!data.ok) message.value = errorText(data);
    }

    function artifactRequestBody(item, art, cursor = 0) {
      return {
        platform: item.platform,
        source_id: item.sourceId,
        ...(item.cid ? { cid: item.cid } : {}),
        kind: art.kind,
        ...(art.language ? { language: art.language } : {}),
        ...(art.kind === 'subtitle' && art.ext ? { subtitle_format: art.ext } : {}),
        cursor,
        limit: 80,
      };
    }

    async function loadReaderPage(cursor = 0, append = false) {
      const item = readerItem.value;
      const art = readerArtifacts.value[readerActiveIndex.value];
      if (!item || !art || readerBusy.value) return;
      readerBusy.value = true;
      readerError.value = '';
      try {
        const data = await api('/api/artifacts/read', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: artifactRequestBody(item, art, cursor),
        });
        if (!data.ok) {
          readerError.value = errorText(data);
          return;
        }
        readerMode.value = data.mode || 'lines';
        readerTotal.value = Number(data.total || 0);
        readerHasMore.value = !!data.hasMore;
        readerNextCursor.value = data.nextCursor ?? null;
        if (data.mode === 'cues') {
          const cues = Array.isArray(data.cues) ? data.cues : [];
          readerCues.value = append ? [...readerCues.value, ...cues] : cues;
          readerText.value = '';
          readerLoadedLines.value = 0;
        } else {
          const pageText = data.data !== undefined ? JSON.stringify(data.data, null, 2) : String(data.text || '');
          readerText.value = append && readerText.value ? `${readerText.value}\n${pageText}` : pageText;
          readerLoadedLines.value = append ? readerLoadedLines.value + Number(data.count || 0) : Number(data.count || 0);
          readerCues.value = [];
        }
      } finally {
        readerBusy.value = false;
      }
    }

    async function openReader(item) {
      const list = readableArtifactsOf(item);
      if (!list.length) return;
      readerItem.value = item;
      readerArtifacts.value = list;
      const preferred = list.findIndex((a) => a.kind === item.matchedKind);
      readerActiveIndex.value = preferred >= 0 ? preferred : 0;
      readerCues.value = [];
      readerText.value = '';
      readerTotal.value = 0;
      readerLoadedLines.value = 0;
      readerHasMore.value = false;
      readerNextCursor.value = null;
      readerError.value = '';
      readerCopied.value = false;
      readerClipBusy.value = false;
      readerClipError.value = '';
      readerClipResult.value = null;
      readerOpen.value = true;
      await loadReaderPage(0, false);
    }

    async function selectReaderArtifact(idx) {
      if (idx === readerActiveIndex.value) return;
      readerActiveIndex.value = idx;
      readerCues.value = [];
      readerText.value = '';
      readerTotal.value = 0;
      readerLoadedLines.value = 0;
      readerHasMore.value = false;
      readerNextCursor.value = null;
      readerCopied.value = false;
      await loadReaderPage(0, false);
    }

    async function loadMoreReader() {
      if (!readerHasMore.value || readerNextCursor.value === null) return;
      await loadReaderPage(readerNextCursor.value, true);
    }

    function closeReader() {
      readerOpen.value = false;
      readerCopied.value = false;
      readerClipBusy.value = false;
      readerClipError.value = '';
      readerClipResult.value = null;
    }

    const readerHasMedia = computed(() => (readerItem.value?.artifacts || []).some((a) => ['video', 'media', 'audio'].includes(a.kind)));
    const readerHasVideo = computed(() => (readerItem.value?.artifacts || []).some((a) => ['video', 'media'].includes(a.kind)));
    const readerCanBilingual = computed(() => {
      if (!bilingualSupported.value) return false;
      const langs = new Set();
      for (const a of (readerItem.value?.artifacts || [])) {
        if (a?.kind !== 'subtitle') continue;
        const ext = String(a.ext || '').toLowerCase();
        if (ext !== 'srt' && ext !== 'json') continue;
        const lang = String(a.language || '').trim();
        if (!lang || lang.includes('+')) continue;
        langs.add(lang.toLowerCase());
      }
      return langs.size >= 2;
    });

    async function mergeReaderBilingual() {
      const item = readerItem.value;
      if (!item || !readerCanBilingual.value || readerClipBusy.value) return;
      readerClipBusy.value = true;
      readerClipError.value = '';
      readerClipResult.value = null;
      try {
        const data = await api('/api/subtitles/bilingual', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: {
            platform: item.platform,
            source_id: item.sourceId,
            ...(item.cid ? { cid: item.cid } : {}),
            formats: ['srt', 'ass'],
          },
        });
        if (!data.ok) {
          readerClipError.value = errorText(data);
          return;
        }
        readerClipResult.value = data;
      } finally {
        readerClipBusy.value = false;
      }
    }

    async function exportLibraryMarkdown(item) {
      if (!item || !markdownExportSupported.value) return;
      const key = `${item.platform}:${item.sourceId}:${item.cid || 0}`;
      if (exportingKey.value) return;
      exportingKey.value = key;
      libraryError.value = '';
      try {
        const data = await api('/api/export/markdown', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: {
            platform: item.platform,
            source_id: item.sourceId,
            ...(item.cid ? { cid: item.cid } : {}),
          },
        });
        if (!data.ok) {
          libraryError.value = errorText(data);
          return;
        }
        message.value = `${t('exportMarkdownDone')}: ${data.markdownPath}`;
      } finally {
        exportingKey.value = '';
      }
    }

    async function exportReaderMarkdown() {
      const item = readerItem.value;
      if (!item || !markdownExportSupported.value || readerClipBusy.value) return;
      readerClipBusy.value = true;
      readerClipError.value = '';
      readerClipResult.value = null;
      try {
        const data = await api('/api/export/markdown', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: {
            platform: item.platform,
            source_id: item.sourceId,
            ...(item.cid ? { cid: item.cid } : {}),
          },
        });
        if (!data.ok) {
          readerClipError.value = errorText(data);
          return;
        }
        readerClipResult.value = data;
      } finally {
        readerClipBusy.value = false;
      }
    }

    async function clipFromCue(cue, mode = 'clip') {
      const item = readerItem.value;
      if (!item || !clipSupported.value || readerClipBusy.value) return;
      readerClipBusy.value = true;
      readerClipError.value = '';
      readerClipResult.value = null;
      try {
        const data = await api('/api/clip', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: {
            platform: item.platform,
            source_id: item.sourceId,
            ...(item.cid ? { cid: item.cid } : {}),
            mode,
            from_ms: Math.max(0, Math.round(Number(cue?.from_ms || 0))),
            to_ms: Math.max(0, Math.round(Number(cue?.to_ms || cue?.from_ms || 0))),
            pad_ms: 5000,
            ...(mode === 'contact_sheet' ? { count: 6, cols: 3, width: 480 } : {}),
          },
        });
        if (!data.ok) {
          readerClipError.value = errorText(data);
          return;
        }
        readerClipResult.value = data;
      } finally {
        readerClipBusy.value = false;
      }
    }

    async function revealClipResult() {
      const targetPath = readerClipResult.value?.path;
      if (!targetPath) return;
      const data = await api('/api/reveal', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: { path: targetPath },
      });
      if (!data.ok) readerClipError.value = errorText(data);
    }

    async function previewClipResult() {
      const targetPath = readerClipResult.value?.path;
      if (!targetPath) return;
      const data = await api('/api/preview-url', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: { path: targetPath },
      });
      if (data.ok && data.url) {
        if (readerClipResult.value?.mode === 'contact_sheet') {
          window.open(data.url, '_blank', 'noopener,noreferrer');
        } else {
          previewUrl.value = data.url;
          previewAudioUrl.value = '';
        }
      } else {
        readerClipError.value = errorText(data);
      }
    }

    function readerCueUrl(cue) {
      const item = readerItem.value;
      if (!item || item.platform !== 'bilibili' || !item.sourceUrl) return '';
      const sec = Math.max(0, Math.floor(Number(cue?.from_ms || 0) / 1000));
      try {
        const u = new URL(item.sourceUrl);
        u.searchParams.set('t', String(sec));
        return u.toString();
      } catch {
        return '';
      }
    }

    const readerCopyText = computed(() => {
      if (readerMode.value === 'cues' && readerCues.value.length) {
        return readerCues.value.map((c) => `[${c.from}] ${c.content}`).join('\n');
      }
      return readerText.value;
    });

    async function copyReaderText() {
      if (!readerCopyText.value) return;
      try {
        await navigator.clipboard.writeText(readerCopyText.value);
        readerCopied.value = true;
        setTimeout(() => { readerCopied.value = false; }, 1600);
      } catch {
        message.value = t('clipDenied');
      }
    }

    async function cancelBatch(id) {
      const data = await api(`/api/batches/${id}/cancel`, { method: 'POST' });
      if (data.ok && data.batch) upsertBatch(data.batch);
      else message.value = errorText(data);
    }

    async function retryBatch(id) {
      const data = await api(`/api/batches/${id}/retry`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: { mode: 'incomplete' },
      });
      if (data.ok && data.batch) upsertBatch(data.batch);
      else message.value = errorText(data);
    }

    async function removeJob(job) {
      const data = await api(`/api/jobs/${job.id}`, { method: 'DELETE' });
      if (data.ok) jobs.value = jobs.value.filter((j) => j.id !== job.id);
      else message.value = (data.error && data.error.message) || 'failed';
    }

    async function clearFinished() {
      const data = await api('/api/jobs/clear-finished', { method: 'POST' });
      if (data.ok) {
        const gone = new Set(data.removed || []);
        jobs.value = jobs.value.filter((j) => !gone.has(j.id));
        message.value = `${t('clearFinished')} ${data.count || 0}`;
      } else message.value = (data.error && data.error.message) || 'failed';
    }

    async function retryFailed() {
      const data = await api('/api/jobs/retry-failed', { method: 'POST' });
      message.value = data.ok
        ? `${t('retryFailed')} ${data.created || 0}/${data.failed || 0}`
        : (data.error && data.error.message) || 'failed';
    }

    async function revealJob(job) {
      if (!job.path) return;
      const data = await api('/api/reveal', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: { path: job.path },
      });
      if (!data.ok) message.value = (data.error && data.error.message) || 'failed';
    }

    async function cancel(id) {
      const data = await api(`/api/jobs/${id}/cancel`, { method: 'POST' });
      if (data.ok) upsert(data.job);
      else message.value = errorText(data);
    }
    async function retry(id, picture) {
      const body = picture ? { imageKind: picture.kind, imageIndex: picture.index } : {};
      const data = await api(`/api/jobs/${id}/retry`, { method: 'POST', body });
      if (data.ok) upsert(data.job);
      else message.value = errorText(data);
    }

    async function refreshComponents() {
      const data = await api('/api/components');
      if (!data.ok) { compStatus.value = t('notSupported'); return; }
      const y = data.components.ytdlp;
      compStatus.value = y.installed
        ? `${t('installed')}（${(y.bytes / 1048576).toFixed(1)} MB）`
        : t('notInstalled');
    }

    async function loadPresets() {
      const data = await api('/api/presets');
      if (data.ok && Array.isArray(data.presets)) presets.value = data.presets;
    }

    // 切换预设时立即同步可见开关与档位，避免页面上勾着旧开关把预设静默覆盖掉
    function onPresetChange() {
      const p = presets.value.find((x) => x.id === selectedPreset.value);
      if (!p) return;
      if (p.cover !== undefined) {
        withCover.value = !!p.cover;
        applySidecarsToAll('cover');
      }
      if (p.subs !== undefined) {
        withSubs.value = !!p.subs;
        applySidecarsToAll('subs');
      }
      if (p.danmaku !== undefined) {
        withDanmaku.value = !!p.danmaku;
        applySidecarsToAll('danmaku');
      }
      if (p.chapters !== undefined) withChapters.value = !!p.chapters;
      if (p.lyricsTranslate !== undefined) withLyricsTranslate.value = !!p.lyricsTranslate;
      if (p.metadata !== undefined) withMetadata.value = !!p.metadata;
      if (p.transcribe !== undefined) withTranscribe.value = !!p.transcribe;
      if (Array.isArray(p.subFormats) && p.subFormats.length) subFormats.value = [...p.subFormats];
      const langs = Array.isArray(p.subLangs) && p.subLangs.length
        ? [...p.subLangs]
        : (p.subLang ? [p.subLang] : []);
      if (langs.length) {
        batchLanguages.value = langs;
        for (const part of result.value?.media?.parts || []) {
          const opts = optOf(part.index);
          partOpts.value[part.index] = { ...opts, subLangs: [...langs], subs: true };
        }
      }
      if (p.formatId && result.value) {
        const hit = (result.value.formats || []).find((f) => f.id === p.formatId && f.available);
        if (hit) {
          if (hasGallery.value && p.formatId === 'note') {
            shopPicks.value = {};
            selected.value = ['note'];
          } else {
            selected.value = [hit.id];
          }
        }
      }
    }

    async function createPreset() {
      if (presetBusy.value) return;
      presetBusy.value = true;
      settingsError.value = '';
      try {
        const body = {
          id: pId.value.trim(),
          name: pName.value.trim(),
          ...(pFormat.value.trim() ? { formatId: pFormat.value.trim() } : {}),
          ...(pDirTemplate.value.trim() ? { dirTemplate: pDirTemplate.value.trim() } : {}),
          ...(pFileTemplate.value.trim() ? { fileTemplate: pFileTemplate.value.trim() } : {}),
          ...(withCover.value ? { cover: true } : {}),
          ...(withSubs.value ? { subs: true } : {}),
          ...(withDanmaku.value ? { danmaku: true } : {}),
          ...(withChapters.value ? { chapters: true } : {}),
          ...(withLyricsTranslate.value ? { lyricsTranslate: true } : {}),
          ...(withMetadata.value ? { metadata: true } : {}),
          ...(withTranscribe.value ? { transcribe: true } : {}),
        };
        const data = await api('/api/presets', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
        });
        if (!data.ok) { settingsError.value = errorText(data); return; }
        if (Array.isArray(data.presets)) presets.value = data.presets;
        pId.value = '';
        pName.value = '';
        pFormat.value = '';
        pDirTemplate.value = '';
        pFileTemplate.value = '';
        message.value = t('presetSaved');
      } finally {
        presetBusy.value = false;
      }
    }

    async function removePreset(id) {
      if (presetBusy.value) return;
      presetBusy.value = true;
      settingsError.value = '';
      try {
        const data = await api(`/api/presets/${encodeURIComponent(id)}`, { method: 'DELETE' });
        if (!data.ok) { settingsError.value = errorText(data); return; }
        if (Array.isArray(data.presets)) presets.value = data.presets;
        if (selectedPreset.value === id) selectedPreset.value = '';
        message.value = t('presetDeleted');
      } finally {
        presetBusy.value = false;
      }
    }

    async function openSettings() {
      const data = await api('/api/settings');
      if (!data.ok) { message.value = t('notSupported'); return; }
      settingsError.value = '';
      const s = data.settings || {};
      sOutDir.value = s.outDir || '';
      sDirTemplate.value = s.dirTemplate || '';
      sFileTemplate.value = s.fileTemplate || '';
      sTheme.value = s.theme || 'light';
      sLimitRateMB.value = s.limitRate
        ? String(Number((s.limitRate / 1048576).toFixed(2)))
        : '';
      sConcurrency.value = s.concurrency || 1;
      sGeneric.value = !!s.allowGeneric;
      await refreshComponents();
      // 在线校验要打三个站点，别阻塞面板打开
      loadAuth();
      loadPresets();
      settingsOpen.value = true;

    }

    async function saveSettings() {
      // 空/0 = 不限速；后端存字节/秒
      const mb = Number(sLimitRateMB.value);
      if (!Number.isFinite(mb) || mb < 0 || !Number.isSafeInteger(Math.round(mb * 1048576))) {
        settingsError.value = t('invalidLimit'); return;
      }
      settingsError.value = '';
      // 别叫 limitRate：会遮蔽外面的 ref，赋值静默失效（这里踩过）
      const limitBytes = Number.isFinite(mb) && mb > 0 ? Math.round(mb * 1048576) : 0;
      const data = await api('/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: {
          outDir: sOutDir.value.trim(),
          dirTemplate: sDirTemplate.value.trim(),
          fileTemplate: sFileTemplate.value.trim(),
          theme: sTheme.value,
          concurrency: sConcurrency.value, allowGeneric: sGeneric.value,
          limitRate: limitBytes,
        },
      });
      if (!data.ok) { settingsError.value = errorText(data); return; }
      document.documentElement.dataset.theme = sTheme.value;
      localStorage.setItem('vdl-theme', sTheme.value);
      limitRate.value = (data.settings && data.settings.limitRate) || limitBytes;
      settingsOpen.value = false;
      message.value = t('saved');
    }

    async function installComponent() {
      compBusy.value = true;
      const data = await api('/api/components/ytdlp/install', { method: 'POST' });
      compBusy.value = false;
      if (data.ok) sGeneric.value = true;
      message.value = data.ok ? t('installed') : ((data.error && data.error.message) || 'failed');
      await refreshComponents();
    }

    async function previewSelected() {
      if (!result.value || !selected.value.length) return;
      // 音频档没有视频轨，服务端预览地址为空：说清楚，而不是让按钮转一圈再报 failed
      if (selected.value[0] === 'audio') { message.value = t('audioNoPreview'); return; }
      const data = await api('/api/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          url: result.value.media.source_url || url.value,
          formatId: selected.value[0],
        },
      });
      if (data.ok) {
        previewUrl.value = data.url;
        previewAudioUrl.value = data.audioUrl || '';
      } else message.value = errorText(data);
    }

    /**
     * 让隐藏的 `<audio>` 跟着 `<video>` 走：播放 / 暂停 / 跳转 / 倍速。
     *
     * 为什么只纠偏不硬同步：`timeupdate` 约 4Hz，每帧都写 `currentTime` 会让音频打嗝；
     * 偏差超过 250ms 才拉回一次，正常播放时两边各播各的（同源、同一时间轴）。
     */
    function syncPreviewAudio() {
      const video = videoEl.value;
      const audio = audioEl.value;
      if (!video || !audio) return;
      if (Math.abs(audio.currentTime - video.currentTime) > 0.25) {
        audio.currentTime = video.currentTime;
      }
      audio.playbackRate = video.playbackRate;
      audio.volume = video.volume;
      audio.muted = video.muted;
      if (video.paused) {
        if (!audio.paused) audio.pause();
      } else if (audio.paused) {
        audio.play().catch(() => { /* 自动播放被拒时保持静音，不弹错 */ });
      }
    }

    async function loadAuth() {
      authBusy.value = true;
      const data = await api('/api/auth');
      authBusy.value = false;
      if (data.ok) authRows.value = data.sites || [];
      else message.value = (data.error && data.error.message) || 'failed';
      loadRenew();
    }

    /** 续期状态是单独一次只读查询（平台会真的算一次，不跟着 20s 的账号缓存走）。 */
    async function loadRenew() {
      const data = await api('/api/auth/bilibili/renew');
      renewInfo.value = data.ok ? data : null;
    }

    async function runDiagnostics() {
      diagBusy.value = true;
      const data = await api('/api/doctor');
      diagBusy.value = false;
      if (data.ok) diagRows.value = data.checks || [];
      else message.value = (data.error && data.error.message) || 'failed';
    }

    async function loginSite(site) {
      const data = await api(`/api/auth/${site}/login`, { method: 'POST' });
      message.value = data.message || (data.ok ? t('login') : 'failed');
      if (data.ok && data.started) {
        // 扫码在电脑上完成，这里过几秒自动刷新一次，用户也可以手动点刷新
        setTimeout(() => { loadAuth(); }, 6000);
      }
    }

    // ---- B站 扫码登录 ----
    // 为什么轮询放在前端：服务端一旦持有循环，页面关掉/切 tab 都还在打接口；
    // 放前端则生命周期跟着弹层走，散架也不留后台请求。
    function stopQrTimer() {
      if (qrTimer) { clearTimeout(qrTimer); qrTimer = null; }
    }

    async function startQr() {
      stopQrTimer();
      qrState.value = 'loading';
      qrMessage.value = '';
      const data = await api(`/api/auth/${qrSite.value}/qrcode`, { method: 'POST' });
      if (!data.ok) {
        qrState.value = 'error';
        qrMessage.value = errorText(data);
        return;
      }
      qrKey.value = data.key;
      qrImage.value = data.qrDataUrl;
      qrState.value = 'pending';
      qrMessage.value = t('qrPending');
      qrTimer = setTimeout(pollQr, 1500);
    }

    async function openQr(site = 'bilibili') {
      qrSite.value = site;
      qrOpen.value = true;
      await startQr();
    }

    function closeQr() {
      stopQrTimer();
      qrOpen.value = false;
      qrKey.value = '';
      qrImage.value = '';
    }

    async function pollQr() {
      qrTimer = null;
      if (!qrOpen.value || !qrKey.value) return;
      const data = await api(`/api/auth/${qrSite.value}/qrcode?key=${encodeURIComponent(qrKey.value)}`);
      if (!data.ok) {
        qrState.value = 'error';
        qrMessage.value = errorText(data);
        return;
      }
      qrState.value = data.state;
      qrMessage.value = data.message || '';
      if (data.state === 'ok' || data.state === 'unverified') {
        // unverified 也要刷新账号面板：凭据已经落盘，只是没验通
        loadAuth();
        if (data.state === 'ok') {
          // 登录后能力自检：有现成链接就重解析一次，用真实档位证明"登录有用"（N19b）
          refreshTierAfterLogin();
          setTimeout(closeQr, 1200);
        }
        return;
      }
      if (data.state === 'expired') {
        // 过期不打扰用户，直接换一张
        startQr();
        return;
      }
      if (data.state === 'error') return;
      qrTimer = setTimeout(pollQr, 1500);
    }

    async function logoutSite(site) {
      const data = await api(`/api/auth/${site}/logout`, { method: 'POST' });
      if (!data.ok) { message.value = errorText(data); return; }
      message.value = data.removed ? t('loggedOut') : t('authNone');
      loadAuth();
    }

    /** 该站点的登录按钮是走扫码弹层，还是走电脑上的 Edge。 */
    const usesQr = (a) => qrSites.value.includes(a.site);


    /**
     * 登录后能力自检：拿输入框里的链接重新解析一次，把"实际最高档"说出来。
     * 为什么要这一步：nav 说已登录、playurl 却只给 480P 是真实存在过的状态（cookie 不全）。
     * 没有现成链接就跳过——不能凭空造一个视频去探测。
     */
    async function refreshTierAfterLogin() {
      const target = url.value.trim();
      if (!target) return;
      await probeUrl(target);
      const fmt = chosenFormat.value;
      if (!fmt) return;
      message.value = `${t('loginTierOk')}：${fmt.label}${fmt.fps > 30 ? fmt.fps : ''}`;
    }

    /** 扫码这条路平台不给面子时，退回电脑上的 Edge——不留在死路上。 */
    async function fallbackToEdge() {
      const site = qrSite.value;
      closeQr();
      await loginSite(site);
    }

    // ── 剪贴板 →「立即解析」（N21）──
    // 唧唧Down 是桌面壳，可以直接读 Win32 剪贴板；我们是浏览器页面，只有两条路：
    // ① navigator.clipboard.readText()（需要用户授权，可能被拒）② paste 事件（零权限）。
    // 所以默认关闭，打开时当场请求一次授权：授权失败就明确说"没权限"，不假装在工作。
    const clipWatch = ref(false);
    const clipHit = ref(null);
    let clipTimer = null;
    let clipLast = '';
    let clipReading = false;

    const URL_RE = /https?:\/\/[^\s"'<>，。；、）)]+/;
    /** 从一段分享文案里抽链接；没有链接就退而找裸 BV 号。抽不到返回空串。 */
    function extractLink(text) {
      const raw = String(text || '');
      const m = URL_RE.exec(raw);
      if (m) return m[0];
      const bv = /\bBV[0-9A-Za-z]{10}\b/.exec(raw);
      return bv ? bv[0] : '';
    }
    /** 只对"像下载目标"的链接弹卡片；否则复制一句普通网址也弹，纯噪音。 */
    const isMediaLink = (link) => /bilibili\.com|b23\.tv|douyin\.com|iesdouyin|music\.163\.com|y\.qq\.com|kugou|kuwo/i.test(link);

    function handleClipText(text) {
      const raw = String(text || '');
      if (!raw || raw === clipLast) return;
      clipLast = raw;
      const link = extractLink(raw);
      if (!link || !isMediaLink(link)) return;
      if (link === url.value.trim()) return;
      clipHit.value = { link };
    }

    function stopClipWatch() {
      if (clipTimer) { clearInterval(clipTimer); clipTimer = null; }
    }

    function startClipWatch() {
      stopClipWatch();
      clipTimer = setInterval(async () => {
        // 只在可见且聚焦时读：后台标签页读剪贴板既没意义，也更容易被浏览器拒
        if (clipReading || document.visibilityState !== 'visible' || !document.hasFocus()) return;
        clipReading = true;
        try {
          handleClipText(await navigator.clipboard.readText());
        } catch {
          // 授权被收回/浏览器策略变化：停掉轮询，但保留已开的开关状态说明
          stopClipWatch();
        } finally {
          clipReading = false;
        }
      }, 1500);
    }

    async function toggleClipWatch() {
      if (clipWatch.value) {
        clipWatch.value = false;
        localStorage.setItem('vdl-clipwatch', '0');
        stopClipWatch();
        return;
      }
      try {
        // 必须在用户手势里读一次，浏览器才弹授权；失败就不算打开
        const text = await navigator.clipboard.readText();
        clipWatch.value = true;
        localStorage.setItem('vdl-clipwatch', '1');
        handleClipText(text);
        startClipWatch();
      } catch {
        clipWatch.value = false;
        localStorage.setItem('vdl-clipwatch', '0');
        message.value = t('clipDenied');
      }
    }

    /** 挂载时恢复上次的开关；授权已被收回就如实关掉，不留一个假的「已开启」。 */
    async function initClipWatch() {
      clipWatch.value = localStorage.getItem('vdl-clipwatch') === '1';
      if (!clipWatch.value) return;
      try {
        await navigator.clipboard.readText();
        startClipWatch();
      } catch {
        clipWatch.value = false;
        localStorage.setItem('vdl-clipwatch', '0');
        message.value = t('clipDenied');
      }
    }

    function acceptClip() {
      if (!clipHit.value) return;
      url.value = clipHit.value.link;
      clipHit.value = null;
      probeUrl();
    }

    const dismissClip = () => { clipHit.value = null; };

    // paste 兜底：任何地方 Ctrl+V 都会触发，不需要任何权限
    window.addEventListener('paste', (e) => {
      const el = e.target;
      const tag = el && el.tagName ? el.tagName : '';
      if (tag === 'INPUT' || tag === 'TEXTAREA') return; // 输入框里粘贴本来就会解析，别重复弹
      handleClipText(e.clipboardData ? e.clipboardData.getData('text') : '');
    });

    const authBadge = (a) => (a.online && a.online.ok ? 'ok'
      : a.online && a.online.ok === false ? 'fail' : 'neutral');
    const authText = (a) => {
      if (a.online && a.online.ok) {
        return `${t('authOk')}${a.online.message ? ` · ${a.online.message}` : ''}`;
      }
      if (a.online && a.online.ok === false) return t('authBad');
      return a.loggedIn ? t('authUnchecked') : t('authNone');
    };

    /** 只有 B站 的成品任务才有附属可重取。 */
    // 手机本地引擎尚无补取接口，连接电脑时仍由桌面服务处理。
    const isBiliJob = (j) => j.formatId !== 'subtitle' && !window.VDACC_ENGINE
      && /bilibili\.com|b23\.tv|^BV[0-9A-Za-z]{10}(?:\?[^\s]*)?$/i.test(String(j.url || ''));

    async function refetchJobSidecars(job) {
      const data = await api(`/api/jobs/${job.id}/sidecar`, { method: 'POST' });
      if (data.ok) {
        upsert(data.job);
        // 字幕拿不到时要说原因：是「平台没有」还是「平台给的是别的稿件的字幕，已丢弃」
        const parts = [];
        const list = Array.isArray(data.subtitles) ? data.subtitles : [];
        if (list.length > 1) {
          const saved = list.filter((s) => s.status === 'saved').length;
          const missing = list.length - saved;
          parts.push(`字幕已保存 ${saved} 份${missing ? `，缺失 ${missing} 份` : ''}`);
        } else if (data.srt) parts.push(`${data.srtCount || 0} 行（${data.srtLang || '未知轨'}）`);
        else if (data.srtReason) parts.push(`字幕未写入：${data.srtReason}`);
        if (data.danmaku) parts.push(`弹幕 ${data.danmakuCount || 0} 条`);
        message.value = `${t('sidecarDone')}：${parts.join(' · ') || '无变化'}`;
      } else {
        message.value = (data.error && data.error.message) || 'failed';
      }
    }

    /**
     * 成品预览地址由 API 给，不在界面里拼 URL。
     *
     * 原来这里硬编码 `/api/preview?token=…&path=…`，在手机壳里会解析成
     * `file:///api/preview…`（本地引擎模式没有 HTTP 服务），必然播不出来；
     * 现在桌面回本地代理地址、手机回 `content://`，界面只负责把 url 塞进 `<video>`。
     */
    async function previewJob(job) {
      if (!job.path) return;
      // mkv / flac 浏览器放不了（Chromium 不支持 matroska 与原生 flac 文件）：
      // 直接说清楚并引导用「打开」，而不是让用户对着黑屏猜
      if (/\.(mkv|flac|eac3)$/i.test(job.path)) {
        message.value = t('previewUnsupported');
        return;
      }
      const data = await api('/api/preview-url', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: { path: job.path },
      });
      if (data.ok && data.url) {
        previewUrl.value = data.url;
        previewAudioUrl.value = ''; // 本地成品自带音轨，不要再叠一条
      } else message.value = (data.error && data.error.message) || 'failed';
    }
    function closePreview() {
      previewUrl.value = '';
      previewAudioUrl.value = '';
    }

    // Esc / 焦点循环 / 背景 inert / 滚动锁都交给 overlays.js
    const teardownOverlays = window.VDACC_OVERLAYS.install({
      settingsOpen, previewUrl, readerOpen, watch, nextTick,
    });

    let events = null;
    onMounted(async () => {
      document.documentElement.dataset.theme =
        localStorage.getItem('vdl-theme') || 'light';
      if (!token) {
        message.value = t('needToken');
        return;
      }
      const health = await api('/api/health');
      if (health.ok) {
        version.value = health.version;
        connected.value = true;
        outDir.value = health.outDir || '';
        limitRate.value = health.limitRate || 0;
        // 支持扫码的站点由后端给：前端不写死，加站点时这里自动跟上
        qrSites.value = Array.isArray(health.capabilities?.qrSites) ? health.capabilities.qrSites : [];
        musicSites.value = Array.isArray(health.capabilities?.musicSearch) ? health.capabilities.musicSearch : [];
        historyReuse.value = health.capabilities?.historyReuse === true;
        batchesSupported.value = health.capabilities?.batches === true;
        librarySupported.value = health.capabilities?.library === true;
        watchlistSupported.value = health.capabilities?.watchlist === true;
        clipSupported.value = health.capabilities?.clip === true;
        bilingualSupported.value = health.capabilities?.bilingualSubtitles === true;
        markdownExportSupported.value = health.capabilities?.markdownExport === true;
        transcribeSupported.value = health.capabilities?.transcribe === true;
        document.documentElement.dataset.theme =
          localStorage.getItem('vdl-theme') || health.theme || 'light';
      } else {
        // 带了 token 却被拒，不能说成「缺少 token」——通常是服务重启换了新 token
        message.value = t(token ? 'badToken' : 'needToken');
        return;
      }
      // 右栏要显示组件状态，挂载时就查一次（不必等用户打开设置）
      refreshComponents();
      loadPresets();
      if (watchlistSupported.value) loadWatchlist();
      // 剪贴板监听：只在用户上次明确打开过时才恢复
      initClipWatch();
      if (batchesSupported.value) {
        const batchList = await api('/api/batches');
        if (batchList.ok) batches.value = (batchList.batches || []).slice().reverse();
      }
      const list = await api('/api/jobs');
      if (list.ok) {
        jobs.value = (list.jobs || []).slice().reverse();
        if (list.warnings?.length) message.value = list.warnings.join('；');
      }
      events = new EventSource(`/api/events?token=${encodeURIComponent(token)}`);
      events.onopen = () => { connected.value = true; reconnecting.value = false; };
      events.onerror = () => { connected.value = false; reconnecting.value = true; };
      events.onmessage = (ev) => {
        try {
          const data = JSON.parse(ev.data);
          if (data.type === 'batch' && data.batch) {
            upsertBatch(data.batch);
            return;
          }
          if (data.type === 'job-removed') {
            const gone = new Set(data.ids || []);
            jobs.value = jobs.value.filter((j) => !gone.has(j.id));
            return;
          }
          if (data.job) upsert(data.job);
        } catch { /* ignore */ }
      };
      if (url.value.trim()) await probe();
    });

    onBeforeUnmount(() => {
      stopClipWatch();
      if (events) events.close();
      teardownOverlays();
    });

    return {
      t, lang, url, partUrl, result, selected, jobs, busy, submitting, message, version, reconnecting, settingsError,
      musicSites, searchOpen, searchQuery, searchPlatform, searchBusy, searchError, searchResult, searchMusic, selectSong,
      withCover, withSubs, withDanmaku, withLyricsTranslate, size, statusLabel, dur,
      connected, outDir, limitRate, rateText, platformClass, jobName,
      settingsOpen, sOutDir, sDirTemplate, sFileTemplate, sTheme, sLimitRateMB, sConcurrency, sGeneric,
      presets, selectedPreset, onPresetChange, pId, pName, pFormat, pDirTemplate, pFileTemplate, presetBusy, createPreset, removePreset,
      compStatus, compBusy, previewUrl, previewAudioUrl, videoEl, audioEl, syncPreviewAudio,
      authRows, authBusy, loadAuth, loginSite, authBadge, authText, renewInfo, loadRenew,
      qrOpen, qrSites, qrSite, qrImage, qrState, qrMessage,
      clipWatch, clipHit, toggleClipWatch, acceptClip, dismissClip,
      openQr, closeQr, startQr, logoutSite, usesQr, fallbackToEdge,
      diagRows, diagBusy, runDiagnostics,
      isBiliJob, refetchJobSidecars,
      checkedParts, isBatch, allChecked, someChecked, estimated, toggleAll, togglePart,
      batches, batchesSupported, partRangeInput, applyPartRange, cancelBatch, retryBatch, batchStatusLabel,
      activeTab, switchTab, jumpToJobs, librarySupported, watchlistSupported, clipSupported, bilingualSupported, markdownExportSupported, exportingKey, transcribeSupported,
      watchlistItems, watchlistBusy, watchlistError, watchlistSummary, watchPreviews,
      watchNewUrl, watchNewName, watchNewPreset, watchNewInterval,
      watchStatusLabel, loadWatchlist, submitAddWatch, addCurrentListToWatch,
      toggleWatchEnabled, removeWatch, syncWatchItems,
      batchMode, toggleBatchMode, toggleSearchMode, batchUrlsText, batchUrlsOnlyNew, parsedBatchUrls,
      batchUrlsPreview, batchPreviewBusy, previewBatchUrls, submitBatchUrls,
      batchOnlyNew, listOnlyNewPreview, listOnlyNewBusy, previewListOnlyNew, submitListOnlyNew,
      withMetadata, withTranscribe,
      libraryQuery, libraryPlatform, libraryKind, libraryAuthor, libraryItems, libraryTotal,
      libraryOffset, libraryLimit, libraryHasMore, libraryBusy, libraryLoaded, libraryError,
      searchLocalLibrary, reindexLocalLibrary, revealLibraryItem, kindLabel, readableArtifactsOf, formatLibraryDate,
      readerOpen, readerItem, readerArtifacts, readerActiveIndex, readerMode, readerCues, readerText,
      readerTotal, readerLoadedLines, readerHasMore, readerBusy, readerError, readerCopied, readerCopyText,
      openReader, selectReaderArtifact, loadMoreReader, closeReader, readerCueUrl, copyReaderText,
      readerHasMedia, readerHasVideo, readerCanBilingual, readerClipBusy, readerClipError, readerClipResult,
      clipFromCue, mergeReaderBilingual, exportLibraryMarkdown, exportReaderMarkdown, revealClipResult, previewClipResult,
      partOpts, optOf, togglePartOpt, applySidecarsToAll, chosenFormat,
      collection, collectionChecked, collectionBusy, collectionMore, collectionKindBadge,
      allCollChecked, someCollChecked, collableItems, toggleColl, toggleAllColl,
      loadMoreCollection, downloadCollection, loadCollection,
      activeJobs, finishedJobs, failedJobs, orderedJobs,
      removeJob, clearFinished, retryFailed, revealJob,
      album, albumTracks, checkedTracks, allTracks, toggleTrack, toggleAllTracks,
      loadingMore, loadMoreTracks,
      toggleLang, toggleTheme, toggleFormat, persistSidecars, probe, probePart, download, downloadBili,
      canInspectBili, inspectBili, inspectPart, partTracks, subFormats, toggleSubFormat,
      togglePartLanguage, clearPartLanguages, batchLanguages, toggleBatchLanguage, clearBatchLanguages,
      withChapters, canEmbedChapters, subtitleResults,
      downloadLyricsOnly,
      isShop, hasGallery, shopGroups, shopPicks, selectPictures, qualityFormats, downloadButtonText, formatSub, pictureResults, forceCheck, historyReuse,
      audioFormat, cancel, retry,
      openSettings, saveSettings, installComponent, previewSelected, previewJob, closePreview,
    };
  },
}).mount('#app');
