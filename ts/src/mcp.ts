/**
 * MCP server（stdio）：提供 VDACC 工具，给 Claude / Codex / DSH 这类宿主用。
 *
 * 为什么是「薄壳 + 本地 HTTP」而不是把引擎搬进来：
 * 引擎跑在 Bun 上、依赖 ffmpeg 与磁盘，宿主可能是 Node 也可能是别的进程——
 * 一旦搬进去就要为每宿主写一遍。这里只做协议适配，真正的活在 `server.ts` 里。
 *
 * 传输：stdio + **行分隔 JSON-RPC 2.0**（MCP 的 stdio 就是一行一条消息）。
 * 纪律：**stdout 只许写协议消息**，任何日志走 stderr——写错一句就整条连接废掉。
 *
 * 指定 VDACC_TOKEN 时连接指定服务。默认按任务历史发现本机服务，首次调用时启动独立后台。
 * 源码和编译后的 exe 都能以 --vdacc-worker 运行，stdio 客户端断开不影响下载。
 *
 * 测试：`import.meta.main` 之外全部可注入（`call` 由调用方给），所以用例不需要网络。
 */
import { spawn } from 'node:child_process';
import { discoverBackend, waitForBackend, waitForShutdown, type Endpoint } from './core/backend';
import { createInterface } from 'node:readline';
import { firstUrl, platformOf } from './core/platform';
import { normalizeSubtitleOptions, requireBili, requiresBiliOptions, transcribeLanguage, wantsSubtitles } from './core/bili_options';
import { fail as failBody, VdlError } from './core/errors';
import { MUSIC_SITES, shopImageFields, SUBTITLE_FORMATS, type CollectionPage, type Job } from './core/types';
import { shopSelection } from './core/shop_selection';
import { COLLECTION_PAGE_SIZE } from './engines/bilibili_collection';

export const SERVER_NAME = 'vdacc';
// 版本号直接读仓库根 package.json：多一处硬编码就多一个忘改的地方（版本一致性用例只钉了四处）
import pkg from '../../package.json';
export const SERVER_VERSION = String((pkg as { version?: string }).version || '0.0.0');
const PROTOCOL_VERSION = '2024-11-05';
const SUPPORTED_PROTOCOLS = new Set(['2024-11-05', '2025-03-26']);

export function buildResourceUri(ref: {
  platform: string;
  sourceId: string;
  cid?: number | null;
  kind: string;
  ext: string;
  language?: string | null;
}): string {
  const enc = encodeURIComponent;
  const cid = ref.cid && Number.isSafeInteger(ref.cid) && ref.cid > 0 ? ref.cid : 0;
  const base = `vdacc://artifact/${enc(ref.platform)}/${enc(ref.sourceId)}/${cid}/${enc(ref.kind)}/${enc(ref.ext)}`;
  return ref.language ? `${base}?lang=${enc(ref.language)}` : base;
}

export function parseResourceUri(uri: string): {
  platform: string;
  sourceId: string;
  cid: number;
  kind: string;
  ext: string;
  language?: string;
} | null {
  let u: URL;
  try { u = new URL(String(uri || '').trim()); } catch { return null; }
  if (u.protocol !== 'vdacc:' || u.hostname !== 'artifact') return null;
  if (u.username || u.password || u.port || u.hash) return null;
  const rawParts = u.pathname.replace(/^\/+/, '').split('/');
  if (rawParts.length !== 5) return null;
  const parts: string[] = [];
  for (const raw of rawParts) {
    let dec: string;
    try { dec = decodeURIComponent(raw); } catch { return null; }
    if (!dec || dec === '.' || dec === '..' || /[\\/\0]/.test(dec)) return null;
    parts.push(dec);
  }
  if (!/^\d+$/.test(parts[2])) return null;
  const cid = Number(parts[2]);
  if (!Number.isSafeInteger(cid) || cid < 0) return null;
  const langParam = u.searchParams.get('lang');
  if (langParam !== null && (!langParam || /\0/.test(langParam) || langParam.includes('..'))) return null;
  return {
    platform: parts[0],
    sourceId: parts[1],
    cid,
    kind: parts[3],
    ext: parts[4].toLowerCase(),
    ...(langParam ? { language: langParam } : {}),
  };
}

function resourceMimeType(ext: string): string {
  const e = String(ext || '').toLowerCase();
  if (e === 'json') return 'application/json';
  if (e === 'xml') return 'application/xml';
  return 'text/plain';
}

/** 单个工具的结果：直接进模型上下文的文本，**只放有用的字段**。 */
type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const TOOLS: ToolDef[] = [
  {
    name: 'search',
    description: '按曲名、歌手或版本搜索公开音乐目录。groups 按平台返回 tracks、nextPage 和单站 error。'
      + '用 title、artist、album、version、duration_ms 核对录音，取 url 交给 probe 或 get。'
      + 'previewHint=clip_listed 表示目录列有试听片段，rightsHint 是付费标记，null 表示未知。实际档位以 probe 为准。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 120 },
        platform: { type: 'string', enum: ['all', ...MUSIC_SITES], default: 'all' },
        page: { type: 'integer', minimum: 1, maximum: 1000, default: 1 },
        pageSize: { type: 'integer', minimum: 1, maximum: 20, default: 5, description: '每个平台的条数' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'probe',
    description:
      '解析一个媒体链接并列出可选档位（只读，不下载）。支持抖音及商城、小红书、微信公众号文章、播客（小宇宙/RSS）、B站（含分P/番剧）、'
      + '网易云、QQ音乐、酷我、酷狗、m3u8 与直链；可粘贴整段分享文案。'
      + '按 label、ext、bitrate、available 和 warnings 核对实际档位，再把 id 交给 get。分P用所选 parts[].url。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '链接或整段分享文案' },
        inspect_only: { type: 'boolean', description: 'B站只查当前 P 的字幕轨和章节，换 P 时用 parts[].url 重新查询' },
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'get',
    description:
      '按档位下载到本机输出目录。B站 会本地合并音视频（需要 ffmpeg）；'
      + 'B站字幕支持 sub_langs 多语言和 sub_formats 多格式（srt/txt/json）；'
      + '图集与商城图片按 imageFiles、detailImageFiles 查实际路径，图片合计 imageBytes 字节；'
      + '小红书支持图文/实况图/视频及正文元数据（实况视频同时落盘于 livePhotoFiles 并登记为 live_photo artifact，format_id=live 可仅下实况视频，format_id=note 可零媒体流量单取正文与元数据并用 read 读取）。'
      + '播客（小宇宙/RSS）默认保存音频 + Shownotes（note.txt）+ metadata.json 并支持外置转写；微信公众号文章默认归档正文、配图、metadata.json 与可选内嵌音视频（两者均可传 format_id=note 零媒体流量单取文本）。'
      + '完成后逐项核对 artifacts 的来源、请求和实际档位、路径、字节数。status=missing 时读 reason，旧记录清单可能为 null。done 只表示主任务完成，要求字幕时核对 artifacts、srt、srtCount 和 srtReason。wait_ms>0 时最多等这么久拿结果，'
      + '否则立刻返回 job_id，用 jobs 查进度。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '与 probe 相同的链接' },
        format_id: { type: 'string', description: 'probe 返回的 formats[].id；留空用推荐档' },
        subs: { type: 'boolean', description: 'B站随视频或音轨下载字幕。只取 SRT 时设置 format_id 为 subtitle' },
        sub_lang: { type: 'string', description: '精确选择当前 P 的 subtitleTracks[].lang，如 zh-CN、en-US 或 ai-zh。指定即取字幕，缺轨时报告原因' },
        sub_langs: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string' }, description: 'B站同一 P 多选字幕语言码，如 ["zh-CN", "en-US"]。逐轨保存，缺失轨不静默改用 AI' },
        sub_formats: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'string', enum: ['srt', 'txt', 'json'] }, description: '字幕导出格式（B站 CC 字幕或外置转写），默认 ["srt"]，可选 srt、txt、json' },
        chapters: { type: 'boolean', description: '将平台提供的当前 P 章节封装进视频，结果见 chapterStatus' },
        danmaku: { type: 'boolean', description: 'B站：同时下载弹幕（.xml + .ass）' },
        cover: { type: 'boolean', description: '抖音/B站：同时下载封面' },
        lyrics_only: { type: 'boolean', description: '网易云：直接取歌词，无需先探测音频档位；完成后读 lyricsFiles' },
        lyrics_translate: { type: 'boolean', description: '网易云：有翻译时同时保存翻译歌词' },
        metadata: { type: 'boolean', description: '同时落盘统一标准 metadata.json（简介/分P/章节/标签/发布时间），可供 read 读取并索引进 library' },
        transcribe: { type: 'boolean', description: '无官方字幕时调用本机 config.json 配置的可选外置转写 CLI（如 whisper-cli / faster-whisper）生成 srt/txt/json，默认关闭' },
        transcribe_lang: { type: 'string', description: '外置转写语言提示（如 zh、en、ja、auto）' },
        image_indices: { type: 'array', minItems: 1, items: { type: 'integer', minimum: 1 },
          description: '图集或商城主图序号，从 1 开始。选图只取所选项；商城同时取视频可指定 format_id=shop-video，抖音图文同时取配乐可指定 format_id=audio' },
        detail_indices: { type: 'array', minItems: 1, items: { type: 'integer', minimum: 1 }, description: '商城详情图序号，从 1 开始' },
        image_keys: { type: 'object', additionalProperties: { type: 'string' }, description: '可传 probe 的 imageKeys，核对选图后素材是否换序' },
        preset: { type: 'string', description: '下载预设 ID（内置或自定义，可用 presets 工具查看）' },
        dir_template: { type: 'string', description: '可选子目录命名模板，如 {platform}/{author} 或 {date}/{platform}' },
        file_template: { type: 'string', description: '可选文件名模板（不含扩展名与斜杠），如 {id}_{title}_{format}' },
        force: { type: 'boolean', description: '跳过已完成历史的复用，重新检查下载；仍按引擎规则续传' },
        wait_ms: { type: 'number', description: '最多阻塞等待毫秒数（0 = 立刻返回 job_id）' },
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'album',
    description:
      '列出专辑 / 歌单 / 播客（小宇宙节目/RSS）/ 收藏夹 / 合集 / B 站 UP 主投稿 / 稍后再看的一批条目（默认 20 首，带 hasMore 与 nextOffset）。'
      + '用户要「自己挑」时用这个，不要一次性全下。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '专辑/歌单/收藏夹/合集/UP 主投稿（space.bilibili.com/<uid>/video）/稍后再看（bilibili.com/list/watchlater）链接' },
        offset: { type: 'integer', minimum: 0, description: '从 0 开始，续页传上次返回的 nextOffset' },
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'jobs',
    description: 'list 列最近 20 项，get 查单项。省略 action 时按有无 id 自动查询。'
      + 'cancel 请求取消，运行中可能仍在收尾，请按 status 确认终态。'
      + 'retry 沿用已结束任务的选项，跟踪返回的 job_id，reused 表示复用已有任务。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'get', 'cancel', 'retry'] },
        id: { type: 'string', description: 'get、cancel、retry 必填，传下载时返回的 job_id' },
        image_kind: { type: 'string', enum: ['image', 'detail_image', 'live_photo'], description: 'retry 单张失败图片或实况视频时与 image_index 一起传' },
        image_index: { type: 'integer', minimum: 1, description: '原任务 artifacts 里失败图片的 index' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'batch',
    description:
      '统一批量任务工具：支持多链接、B 站分 P 范围（part_range/parts）、收藏夹/合集/UP 主投稿/稍后再看、专辑/歌单的预览（preview）与分段入队提交（submit）。'
      + '支持 only_new=true 增量同步（仅预览/提交 ts-archive.sqlite 中尚未完好落盘的新增条目）；'
      + '服务侧按 window_size 滚动入队并独立持久化，list/get 查状态，cancel 取消，retry 按 mode=incomplete/failed/missing/all 重试。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['preview', 'submit', 'list', 'get', 'cancel', 'retry'] },
        id: { type: 'string', description: 'get/cancel/retry 必填，传 submit 返回的 batch_id（b_ 开头）' },
        url: { type: 'string', description: '单个入口链接（B 站分 P/番剧/收藏夹/合集或音乐专辑/歌单）' },
        urls: { type: 'array', minItems: 1, maxItems: 200, items: { type: 'string' }, description: '多链接数组（最多 200 条）' },
        kind: { type: 'string', enum: ['urls', 'parts', 'collection', 'album', 'playlist', 'podcast'] },
        part_range: { type: 'string', description: '1-based 序号范围，如 "1-10,15"' },
        parts: { type: 'array', minItems: 1, maxItems: 200, items: { type: 'integer', minimum: 1 } },
        offset: { type: 'integer', minimum: 0, description: '分页起点（默认 0）' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: '预览默认 20（上限 100），提交默认 200' },
        only_new: { type: 'boolean', description: '增量同步：仅预览或入队本地 ts-archive.sqlite 中尚未完好落盘的新增条目（适合收藏夹/合集/歌单追更）' },
        title: { type: 'string', description: '自定义批次显示名' },
        window_size: { type: 'integer', minimum: 1, maximum: 20, description: '滚动入队窗口大小（默认 8，上限 20）' },
        format_id: { type: 'string', description: '统一下载档位；纯字幕传 subtitle' },
        subs: { type: 'boolean' },
        sub_lang: { type: 'string' },
        sub_langs: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string' } },
        sub_formats: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'string', enum: [...SUBTITLE_FORMATS] } },
        chapters: { type: 'boolean' },
        danmaku: { type: 'boolean' },
        cover: { type: 'boolean' },
        lyrics_only: { type: 'boolean' },
        lyrics_translate: { type: 'boolean' },
        metadata: { type: 'boolean', description: '同时落盘统一标准 metadata.json' },
        transcribe: { type: 'boolean', description: '无官方字幕时调用本机可选外置转写 CLI 生成 srt/txt/json' },
        transcribe_lang: { type: 'string', description: '外置转写语言提示（如 zh、en、auto）' },
        preset: { type: 'string', description: '下载预设 ID（内置或自定义）' },
        dir_template: { type: 'string', description: '可选子目录命名模板，如 {platform}/{author}' },
        file_template: { type: 'string', description: '可选文件名模板（不含扩展名与斜杠）' },
        force: { type: 'boolean' },
        status: { type: 'string', enum: ['all', 'pending', 'queued', 'running', 'done', 'failed', 'cancelled'], description: 'get 时按成员状态过滤' },
        mode: { type: 'string', enum: ['incomplete', 'failed', 'missing', 'all'], description: 'retry 模式，默认 incomplete；missing 会一并补齐缺件' },
        wait_ms: { type: 'number', minimum: 0, maximum: 600000, description: 'submit/get/retry 最多等待毫秒数' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'read',
    description:
      '受限文本读取：仅按 job_id、batch_id+item_index 或 source_id（+cid）读取授权输出目录内已登记的字幕、歌词、弹幕、笔记正文或元数据文本产物。'
      + '禁止传任意文件路径；SRT/字幕 JSON 自动按带毫秒时间轴分页返回。',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: '按单个任务 ID 定位产物' },
        batch_id: { type: 'string', description: '按批次 ID 定位（需同时传 item_index）' },
        item_index: { type: 'integer', minimum: 1, description: '配合 batch_id 的 1-based 条目序号' },
        source_id: { type: 'string', description: '按平台资源 ID 从持久档案定位（如 BV 号/曲目 ID）' },
        platform: { type: 'string', description: '可选平台过滤（配合 source_id）' },
        cid: { type: 'integer', minimum: 1, description: 'B 站分 P CID（配合 source_id）' },
        kind: { type: 'string', enum: ['subtitle', 'lyrics', 'lyrics_translation', 'danmaku_xml', 'danmaku_ass', 'note', 'metadata'] },
        language: { type: 'string', description: '字幕语言筛选，如 zh-CN、en-US' },
        subtitle_format: { type: 'string', enum: [...SUBTITLE_FORMATS], description: '字幕格式筛选' },
        artifact_index: { type: 'integer', minimum: 0, description: '按产物下标精确读取' },
        cursor: { type: 'integer', minimum: 0, description: '分页起点（cue 或行下标，默认 0）' },
        limit: { type: 'integer', minimum: 1, maximum: 500, description: '每次最多返回条数或行数（默认 100）' },
        max_chars: { type: 'integer', minimum: 200, maximum: 40000, description: '字符预算上限（默认 12000）' },
        raw: { type: 'boolean', description: 'true 时关闭 SRT/JSON 结构化解析，直接按原始文本行分页' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'presets',
    description: '管理可复用的下载预设（内置 + 自定义）：list 列出预设，get 查看单项，save 保存自定义预设，delete 删除自定义预设。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'get', 'save', 'delete'], description: '默认 list' },
        id: { type: 'string', description: '预设短 ID（小写字母/数字/-/_）' },
        name: { type: 'string', description: 'save 时的可读名称' },
        description: { type: 'string', description: 'save 时的说明' },
        format_id: { type: 'string' },
        cover: { type: 'boolean' },
        subs: { type: 'boolean' },
        sub_lang: { type: 'string' },
        sub_langs: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string' } },
        sub_formats: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'string', enum: [...SUBTITLE_FORMATS] } },
        chapters: { type: 'boolean' },
        danmaku: { type: 'boolean' },
        lyrics_only: { type: 'boolean' },
        lyrics_translate: { type: 'boolean' },
        metadata: { type: 'boolean' },
        transcribe: { type: 'boolean' },
        transcribe_lang: { type: 'string' },
        dir_template: { type: 'string', description: '相对子目录模板，如 {platform}/{author}' },
        file_template: { type: 'string', description: '文件名模板（不含扩展名与斜杠）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'library',
    description:
      '本地持久素材库全文检索（基于 ts-archive.sqlite + SQLite FTS5，纯本地零模型）。'
      + '支持按中文/英文关键词、平台、作者、产物类型与时间窗口检索已落盘的字幕、歌词、笔记正文、元数据与媒体，'
      + '每条命中返回摘要 snippet 与可直接传给 read 工具的 readRef。',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: '全文搜索关键词（空格分隔多词同时命中，省略则按时间列出近期素材）' },
        platform: { type: 'string', description: '按平台过滤，如 bilibili、douyin、xiaohongshu、netease' },
        author: { type: 'string', description: '按作者名子串过滤' },
        kind: { type: 'string', description: '按产物类型过滤，如 subtitle、note、metadata、lyrics、video、audio' },
        since: { type: 'string', description: '起始时间（ISO 日期如 2026-12-01 或时间戳）' },
        until: { type: 'string', description: '截止时间（ISO 日期如 2026-12-31 或时间戳）' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: '返回条数（默认 20，上限 100）' },
        offset: { type: 'integer', minimum: 0, description: '分页偏移（默认 0）' },
        reindex: { type: 'boolean', description: 'true 时先扫描授权输出目录重建 FTS5 索引再检索' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'clip',
    description:
      '基于授权输出目录内已登记的音视频产物（通过 job_id / batch_id+item_index / source_id 引用，禁止传任意文件路径）'
      + '按时间段或章节切片（mode=clip）、抽取关键帧（mode=frames）或生成关键帧拼图（mode=contact_sheet），'
      + '产物写入输出目录 _clips/ 并返回 schema=2 的 artifacts 清单。',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: '按任务 ID 定位' },
        batch_id: { type: 'string', description: '按批次 ID 定位（需配合 item_index）' },
        item_index: { type: 'integer', minimum: 1, description: '配合 batch_id 的 1-based 条目序号' },
        source_id: { type: 'string', description: '按平台资源 ID 从持久档案定位（如 BV 号/曲目 ID）' },
        platform: { type: 'string', description: '可选平台过滤（配合 source_id）' },
        cid: { type: 'integer', minimum: 1, description: 'B 站分 P CID（配合 source_id）' },
        mode: { type: 'string', enum: ['clip', 'frames', 'contact_sheet'], default: 'clip' },
        from_ms: { type: 'number', minimum: 0, description: '起始毫秒数' },
        to_ms: { type: 'number', minimum: 0, description: '结束毫秒数' },
        start: { type: 'string', description: '起始时间字符串（秒数、MM:SS 或 HH:MM:SS(.mmm)）' },
        end: { type: 'string', description: '结束时间字符串（秒数、MM:SS 或 HH:MM:SS(.mmm)）' },
        pad_ms: { type: 'integer', minimum: 0, maximum: 120000, description: '前后额外扩展毫秒数（默认 0，起始钳制 >= 0）' },
        chapter_index: { type: 'integer', minimum: 1, description: '按 1-based 章节序号切片（与起止时间互斥）' },
        count: { type: 'integer', minimum: 1, maximum: 24, description: '抽帧/拼图张数（默认 6）' },
        cols: { type: 'integer', minimum: 1, maximum: 8, description: '拼图列数（默认 min(3, count)）' },
        width: { type: 'integer', minimum: 120, maximum: 1920, description: '帧/拼图单格宽度像素（默认 480）' },
        reencode: { type: 'boolean', description: 'true 时精确重编码（H.264/AAC）；默认 stream copy' },
        format: { type: 'string', enum: ['jpg', 'png'], default: 'jpg', description: 'frames / contact_sheet 输出格式' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'watchlist',
    description:
      '管理 Watchlist 关注清单（B 站收藏夹/合集/UP 主投稿/稍后再看/多 P、播客节目/RSS、网易云/QQ/酷狗歌单或专辑）并执行增量检查或同步。'
      + 'action=list/add/update/remove 管理条目，preview 只检查新增（跳过档案已落盘与失效条目），sync 提交增量批次。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'update', 'remove', 'preview', 'sync'], default: 'list' },
        id: { type: 'string', description: '关注项 ID（update/remove 必填，preview/sync 可选指定单项）' },
        ids: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'string' }, description: 'preview/sync 可选指定多项 ID' },
        url: { type: 'string', description: '关注列表链接（add 必填）' },
        name: { type: 'string', description: '显示名称（不超过 80 字）' },
        kind: { type: 'string', enum: ['collection', 'playlist', 'album', 'parts', 'podcast'], description: '列表类型（可自动识别）' },
        preset: { type: 'string', description: '绑定的下载预设 ID' },
        format_id: { type: 'string', description: '绑定默认档位 ID' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: '每次最多展开新增条数（默认 20）' },
        enabled: { type: 'boolean', description: '是否启用' },
        interval_min: { type: 'integer', minimum: 0, maximum: 10080, description: '定时检查间隔分钟数（0=仅手动，或 5–10080）' },
        due_only: { type: 'boolean', description: 'preview/sync 时仅处理已到期条目' },
        window_size: { type: 'integer', minimum: 1, maximum: 20, description: '同步批次滚动入队窗口（默认 8）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'bilingual',
    description:
      '将同一条目下已登记的两轨不同语言字幕（SRT/JSON）按时间轴对齐合并为双语 SRT / ASS（禁止直接传任意文件路径）。'
      + '通过 job_id / batch_id+item_index / source_id 引用，输出写回主轨同目录并返回 schema=2 artifacts。',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: '按任务 ID 定位' },
        batch_id: { type: 'string', description: '按批次 ID 定位（需配合 item_index）' },
        item_index: { type: 'integer', minimum: 1, description: '配合 batch_id 的 1-based 条目序号' },
        source_id: { type: 'string', description: '按平台资源 ID 从持久档案定位（如 BV 号）' },
        platform: { type: 'string', description: '可选平台过滤（配合 source_id）' },
        cid: { type: 'integer', minimum: 1, description: 'B 站分 P CID（配合 source_id）' },
        primary_lang: { type: 'string', description: '主轨语言码（默认优先中文）' },
        secondary_lang: { type: 'string', description: '副轨语言码（默认优先英文）' },
        formats: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'string', enum: ['srt', 'ass'] }, description: '输出格式，默认 ["srt", "ass"]' },
        tolerance_ms: { type: 'integer', minimum: 0, maximum: 10000, description: '无重叠时的起点容差毫秒（默认 600）' },
        order: { type: 'string', enum: ['primary-top', 'secondary-top'], default: 'primary-top', description: '上下行顺序' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'export_markdown',
    description:
      '将已登记的小红书/公众号图文、播客或 B 站字幕+章节导出为相对路径干净、离线可读的 Markdown Bundle（适配 Obsidian / Notion；禁止直接传入路径或任意导出目录）。',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: '按任务 ID 定位' },
        batch_id: { type: 'string', description: '按批次 ID 定位（需配合 item_index）' },
        item_index: { type: 'integer', minimum: 1, description: '配合 batch_id 的 1-based 条目序号' },
        source_id: { type: 'string', description: '按平台资源 ID 从持久档案定位' },
        platform: { type: 'string', description: '可选平台过滤（配合 source_id）' },
        cid: { type: 'integer', minimum: 1, description: 'B 站分 P CID（配合 source_id）' },
        style: { type: 'string', enum: ['standard', 'obsidian'], default: 'standard', description: 'Markdown 链接与 callout 样式' },
        subtitle_lang: { type: 'string', description: '指定导出字幕语言码（省略时优先双语与中文）' },
        include_timestamps: { type: 'boolean', default: true, description: '字幕行是否保留时间戳' },
        include_assets: { type: 'boolean', default: true, description: '是否复制封面、配图与关键帧' },
        include_media: { type: 'boolean', default: true, description: '是否复制实况视频与内嵌音视频' },
        include_main_media: { type: 'boolean', default: false, description: '是否复制主音视频文件' },
        overwrite: { type: 'boolean', default: true, description: '同名导出目录已存在时是否覆盖' },
      },
      additionalProperties: false,
    },
  },
];

/** 把日志引到 stderr：stdout 只许跑协议（写错一句整条连接就废）。返回还原函数。 */
export function silenceStdout(): () => void {
  const original = console.log;
  console.log = (...args: unknown[]) => process.stderr.write(`${args.map(String).join(' ')}\n`);
  return () => { console.log = original; };
}

/** 只留对模型有用的字段：整份 ProbeResult 有几 KB，塞进上下文就是浪费。 */
export function summarizeProbe(data: any) {
  const media = data?.media || {};
  const formats = Array.isArray(data?.formats) ? data.formats : [];
  return {
    ok: !!data?.ok,
    platform: data?.platform || null,
    engine: data?.engine || null,
    title: media.title || '',
    author: media.author || '',
    ...(['xiaohongshu', 'podcast', 'wechat'].includes(data?.platform) && media.desc ? { desc: String(media.desc).slice(0, 300) } : {}),
    ...(media.album ? { album: media.album } : {}),
    ...(data?.platform === 'douyin-shop' || media.images?.length || media.detailImages?.length ? {
      imageCount: media.images?.length || 0,
      ...(media.livePhotoIndices?.length ? { livePhotoCount: media.livePhotoIndices.length, livePhotoIndices: media.livePhotoIndices } : {}),
      ...(data?.platform === 'douyin-shop' || media.detailImages?.length ? { detailCount: media.detailImages?.length || 0 } : {}),
      imageKeys: media.imageKeys,
    } : {}),
    duration_ms: media.duration_ms ?? null,
    ...(data?.platform === 'bilibili' ? {
      cid: media.cid ?? null, subtitleTracks: media.subtitleTracks ?? null,
      subtitleStatus: media.subtitleStatus ?? null, subtitleReason: media.subtitleReason ?? null,
      chapters: media.chapters ?? null, chapterReason: media.chapterReason ?? null,
    } : {}),
    parts: (media.parts || []).map((p: any) => ({
      index: p.index, title: p.title, url: p.url, cid: p.cid, selected: p.selected,
    })),
    formats: formats.map((f: any) => ({
      id: f.id, label: f.label, ext: f.ext,
      width: f.width ?? null, height: f.height ?? null,
      bytes: f.bytes ?? null, bitrate: f.bitrate ?? null,
      available: f.available !== false,
      reason: f.reason || null,
      recommended: !!f.recommended,
    })),
    warnings: (data?.warnings || []).slice(0, 5),
  };
}

export function summarizeAlbum(data: any) {
  const album = data?.album || {};
  return {
    ok: !!data?.ok,
    title: album.title || '',
    kind: album.kind || null,
    total: album.total ?? null,
    offset: data?.offset ?? 0,
    hasMore: !!data?.hasMore,
    nextOffset: data?.nextOffset ?? null,
    tracks: (data?.tracks || []).map((t: any) => ({
      id: t.id, title: t.title, author: t.author, url: t.url,
    })),
    warnings: (data?.warnings || []).slice(0, 5),
  };
}

/** 音乐按条目偏移，B站按页取。页中开始时只返回本页剩余条目，让 nextOffset 正好落在下一页。 */
function summarizeCollection(data: CollectionPage, offset: number) {
  const start = (data.page - 1) * data.pageSize;
  return {
    ok: true, title: data.title, kind: data.kind, total: data.total, offset,
    hasMore: data.hasMore, nextOffset: data.hasMore ? start + data.pageSize : null,
    tracks: data.items.slice(offset - start).map(item => ({
      id: item.bvid, title: item.title, author: item.author, url: item.url, state: item.state,
    })),
    warnings: [],
  };
}

export function summarizeJob(job: Job | null | undefined) {
  if (!job) return null;
  return {
    id: job.id,
    job_id: job.id,
    cancelRequested: !!job.cancelRequested,
    name: job.name || null,
    status: job.status,
    percent: job.percent,
    bytes: job.bytes,
    path: job.path || null,
    formatId: job.formatId,
    actualFormat: job.actualFormat ?? null,
    artifacts: job.artifacts ?? null,
    imageIndices: job.imageIndices, detailIndices: job.detailIndices,
    skipped: job.skipped ?? null,
    srt: job.srt ?? null,
    srtStatus: job.srtStatus ?? null,
    subLang: job.subLang ?? null,
    subLangs: job.subLangs ?? null,
    subFormats: job.subFormats ?? null,
    subtitles: job.subtitles ?? null,
    chapterStatus: job.chapterStatus ?? null, chapterCount: job.chapterCount ?? null,
    chapterReason: job.chapterReason ?? null,
    srtCid: job.srtCid ?? null,
    srtCount: job.srtCount ?? null,
    srtLang: job.srtLang ?? null,
    srtReason: job.srtReason ?? null,
    coverPath: job.coverPath ?? null,
    lyricsFiles: job.lyricsFiles ?? null,
    ...(job.noteFile ? { noteFile: job.noteFile } : {}),
    ...(job.metadataFile ? { metadataFile: job.metadataFile } : {}),
    ...shopImageFields(job),
    danmakuXml: job.danmakuXml ?? null,
    danmakuAss: job.danmakuAss ?? null,
    danmakuCount: job.danmakuCount ?? null,
    warnings: job.warnings || [],
    error: job.error || null,
  };
}

export function summarizeBatch(batch: any) {
  if (!batch) return null;
  return {
    id: batch.id,
    batch_id: batch.id,
    kind: batch.kind ?? null,
    title: batch.title || '',
    sourceUrl: batch.sourceUrl ?? null,
    status: batch.status,
    windowSize: batch.windowSize ?? null,
    counts: batch.counts ?? null,
    warnings: batch.warnings || [],
    createdAt: batch.createdAt ?? null,
    finishedAt: batch.finishedAt ?? null,
    ...(batch.itemsTotal !== undefined ? {
      itemsTotal: batch.itemsTotal,
      offset: batch.offset ?? 0,
      limit: batch.limit ?? null,
      hasMore: !!batch.hasMore,
      nextOffset: batch.nextOffset ?? null,
    } : {}),
    ...(Array.isArray(batch.items) ? {
      items: batch.items.map((item: any) => ({
        index: item.index,
        name: item.name || '',
        url: item.url,
        cid: item.cid ?? null,
        partIndex: item.partIndex ?? null,
        status: item.status,
        job_id: item.jobId ?? null,
        reused: !!item.reused,
        skipped: item.skipped ?? null,
        path: item.path ?? null,
        artifacts: item.artifacts ?? null,
        warnings: item.warnings || [],
        error: item.error ?? null,
      })),
    } : {}),
  };
}

const okText = (value: unknown): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const errText = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

/** 把 HTTP 层的错误翻成模型能照做的一句话，保留原 code 与 next_action。 */
function errorText(data: any, status: number): string {
  const e = data?.error || {};
  const code = e.code || `http_${status}`;
  const msg = e.message || `接口返回 HTTP ${status}`;
  const next = e.next_action ? `；下一步：${e.next_action}` : '';
  return `${code}: ${msg}${next}`;
}

export interface RpcDeps {
  /** 调本地 HTTP 接口；测试里换成桩。`path` 形如 `/api/probe`。 */
  call: (path: string, init?: { method?: string; body?: unknown }) => Promise<{ status: number; data: any }>;
  /** 等任务到终态（`get` 的 wait_ms 用）；测试里可立即返回。 */
  waitForJob?: (id: string, timeoutMs: number) => Promise<any>;
  /** 等批次到终态（`batch` 的 wait_ms 用）；测试里可立即返回。 */
  waitForBatch?: (id: string, timeoutMs: number, query?: string) => Promise<any>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 保留服务端错误码和下一步，轮询中断后调用方仍能用已受理的任务 ID 继续查。 */
function checkJobResponse(status: number, data: any) {
  if (data?.ok) return;
  const error = data?.error;
  throw new VdlError(error?.code || `http_${status}`, error?.message || `接口返回 HTTP ${status}`, error?.next_action);
}

async function pollUntil<T extends { status?: string }>(
  timeoutMs: number,
  fetchOne: () => Promise<T | undefined>,
  isDone: (item: T) => boolean,
  missingMessage: string,
): Promise<T> {
  const until = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    const item = await fetchOne();
    if (!item?.status) throw new VdlError('unexpected', missingMessage);
    const remaining = until - Date.now();
    if (isDone(item) || remaining <= 0) return item;
    await sleep(Math.min(500, remaining));
  }
}

/** 默认的「等任务到终态」：每 500ms 查一次，超时就把当前快照还回去（不假装成功）。 */
export function makeWaiter(deps: Pick<RpcDeps, 'call'>) {
  return (id: string, timeoutMs: number) => pollUntil<any>(
    timeoutMs,
    async () => {
      const { status, data } = await deps.call(`/api/jobs/${id}`);
      checkJobResponse(status, data);
      return data?.job;
    },
    (job) => ['done', 'failed', 'cancelled'].includes(job.status!),
    '查询没有返回任务状态',
  );
}

/** 默认的「等批次到终态」：每 500ms 查一次，超时返回当前批次快照。 */
export function makeBatchWaiter(deps: Pick<RpcDeps, 'call'>) {
  return (id: string, timeoutMs: number, query = '') => pollUntil<any>(
    timeoutMs,
    async () => {
      const { status, data } = await deps.call(`/api/batches/${id}${query}`);
      checkJobResponse(status, data);
      return data?.batch;
    },
    (batch) => batch.status !== 'running',
    '查询没有返回批次状态',
  );
}

async function callTool(name: string, args: any, deps: RpcDeps): Promise<ToolResult> {
  let jobId: string | undefined;
  let batchId: string | undefined;
  try {
    if (name === 'search') {
      const { status, data } = await deps.call('/api/search', { method: 'POST', body: args });
      if (!data?.ok && !data?.groups) return errText(errorText(data, status));
      return data.ok ? okText(data) : { ...okText(data), isError: true };
    }

    if (name === 'probe') {
      const url = String(args?.url || '').trim();
      if (!url) return errText('bad_input: url 不能为空');
      if (args.inspect_only === true) requireBili(url);
      const { status, data } = await deps.call('/api/probe', {
        method: 'POST', body: { url, ...(args.inspect_only === true ? { inspectOnly: true } : {}) },
      });
      if (!data?.ok) return errText(errorText(data, status));
      return okText(summarizeProbe(data));
    }

    if (name === 'get') {
      const url = String(args?.url || '').trim();
      if (!url) throw new VdlError('bad_input', 'url 不能为空');
      if ((args?.lyrics_only || args?.lyrics_translate) && platformOf(url) !== 'netease') {
        throw new VdlError('bad_input', '歌词选项仅支持网易云');
      }
      const subOpts = normalizeSubtitleOptions(args?.sub_lang, args?.sub_langs, args?.sub_formats);
      const tLang = transcribeLanguage(args?.transcribe_lang);
      const wantsTranscribe = args?.transcribe === true || !!tLang;
      if (requiresBiliOptions({ ...subOpts, chapters: args?.chapters === true, transcribe: wantsTranscribe }, args?.format_id)) requireBili(url);
      const body: Record<string, unknown> = {
        url,
        formatIds: [String(args?.format_id || '')],
        ...subOpts,
        ...(args?.subs !== undefined
          ? { subs: args.subs === true }
          : (wantsSubtitles({ ...subOpts, subFormats: wantsTranscribe ? undefined : subOpts.subFormats }, args?.format_id) ? { subs: true } : {})),
        ...(args?.chapters !== undefined ? { chapters: args.chapters === true } : {}),
        ...(args?.danmaku !== undefined ? { danmaku: args.danmaku === true } : {}),
        ...(args?.cover !== undefined ? { cover: args.cover === true } : {}),
        ...(args?.lyrics_only !== undefined ? { lyricsOnly: args.lyrics_only === true } : {}),
        ...(args?.lyrics_translate !== undefined ? { lyricsTranslate: args.lyrics_translate === true } : {}),
        ...(args?.metadata !== undefined ? { metadata: args.metadata === true } : {}),
        ...(args?.transcribe !== undefined || tLang ? { transcribe: wantsTranscribe } : {}),
        ...(tLang ? { transcribeLang: tLang } : {}),
        ...(typeof args?.preset === 'string' && args.preset.trim() ? { preset: args.preset.trim() } : {}),
        ...(args?.dir_template !== undefined ? { dirTemplate: args.dir_template } : {}),
        ...(args?.file_template !== undefined ? { fileTemplate: args.file_template } : {}),
        ...shopSelection({ imageIndices: args?.image_indices, detailIndices: args?.detail_indices, imageKeys: args?.image_keys }),
        ...(args?.force === true ? { force: true } : {}),
      };
      const { status, data } = await deps.call('/api/jobs', { method: 'POST', body });
      checkJobResponse(status, data);
      const job = data.job || (data.jobs || [])[0];
      if (!job?.id) throw new VdlError('unexpected', '建任务没有返回 id');
      jobId = job.id;
      const reused = Array.isArray(data.reused) ? data.reused.includes(job.id) : null;
      const waitMs = Math.min(600_000, Math.max(0, Number(args?.wait_ms) || 0));
      if (!waitMs) return okText({ id: job.id, job_id: job.id, status: job.status, reused, hint: '用 jobs 工具查进度' });
      const waiter = deps.waitForJob || makeWaiter(deps);
      const done = await waiter(job.id, waitMs);
      if (!done?.status) throw new VdlError('unexpected', '查询没有返回任务状态');
      const summary = { ...summarizeJob({ ...done, id: job.id }), reused };
      if (done.status === 'cancelled' || done.status === 'failed') {
        const error = done.error || { code: done.status, message: done.status === 'cancelled' ? '任务已取消' : '下载失败' };
        return { ...okText({ ...summary, error }), isError: true };
      }
      if (done.status !== 'done') {
        return okText({ ...summary, hint: `等满 ${waitMs}ms 仍未结束，用 jobs 继续查` });
      }
      return okText(summary);
    }

    if (name === 'album') {
      const url = String(args?.url || '').trim();
      if (!url) return errText('bad_input: url 不能为空');
      const offset = Number(args?.offset ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0) return errText('bad_input: offset 必须是非负整数');
      if (platformOf(url) === 'bilibili' || /^(?:toview|watchlater)$/i.test(url)) {
        const page = Math.floor(offset / COLLECTION_PAGE_SIZE) + 1;
        const { status, data } = await deps.call('/api/collection', {
          method: 'POST', body: { url: firstUrl(url) || url, page },
        });
        if (!data?.ok) return errText(errorText(data, status));
        return okText(summarizeCollection(data, offset));
      }
      const body = { url, offset };
      const { status, data } = await deps.call('/api/album', { method: 'POST', body });
      if (!data?.ok) return errText(errorText(data, status));
      return okText(summarizeAlbum(data));
    }

    if (name === 'jobs') {
      if (args?.id !== undefined && typeof args.id !== 'string') throw new VdlError('bad_input', '任务 id 必须是字符串');
      const id = args?.id?.trim() || '';
      const action = args?.action === undefined ? (id ? 'get' : 'list') : args.action;
      const single = args?.image_kind !== undefined || args?.image_index !== undefined;
      if (single && (action !== 'retry' || !['image', 'detail_image', 'live_photo'].includes(args?.image_kind)
        || !Number.isSafeInteger(args?.image_index) || args.image_index < 1)) {
        throw new VdlError('bad_input', '单张重试需同时指定 action=retry、image_kind 和 image_index');
      }
      if (action === 'list') {
        if (id) throw new VdlError('bad_input', 'list 不接受任务 id，请用 get 查询单项');
        const { status, data } = await deps.call('/api/jobs');
        checkJobResponse(status, data);
        const list = (data.jobs || []).slice(-20).map(summarizeJob);
        return okText({ count: (data.jobs || []).length, recent: list, warnings: data.warnings || [] });
      }
      if (!['get', 'cancel', 'retry'].includes(action)) throw new VdlError('bad_input', 'action 必须是 list、get、cancel 或 retry');
      if (!/^[0-9a-f]+$/.test(id)) throw new VdlError('bad_input', `${action} 需要有效的任务 id`);
      jobId = id;
      const path = `/api/jobs/${id}`;
      const { status, data } = action === 'get'
        ? await deps.call(path)
        : await deps.call(`${path}/${action}`, {
          method: 'POST', ...(single ? { body: { imageKind: args.image_kind, imageIndex: args.image_index } } : {}),
        });
      checkJobResponse(status, data);
      if (!data.job?.id || !data.job.status) throw new VdlError('unexpected', '接口没有返回任务 id 和状态');
      const summary = summarizeJob(data.job);
      if (action === 'retry') return okText({ ...summary, previous_job_id: id, reused: data.reused ?? null });
      return okText(summary);
    }

    if (name === 'batch') {
      if (args?.id !== undefined && typeof args.id !== 'string') throw new VdlError('bad_input', '批次 id 必须是字符串');
      const id = args?.id?.trim() || '';
      const action = args?.action === undefined ? (id ? 'get' : 'list') : args.action;
      if (!['preview', 'submit', 'list', 'get', 'cancel', 'retry'].includes(action)) {
        throw new VdlError('bad_input', 'action 必须是 preview、submit、list、get、cancel 或 retry');
      }
      const waitMs = Math.min(600_000, Math.max(0, Number(args?.wait_ms) || 0));

      if (action === 'preview' || action === 'submit') {
        if (args?.url !== undefined && args?.urls !== undefined) {
          throw new VdlError('bad_input', 'url 与 urls 不能同时指定');
        }
        const sourceBody: Record<string, unknown> = {
          ...(args?.url !== undefined ? { url: String(args.url).trim() } : {}),
          ...(args?.urls !== undefined ? { urls: args.urls } : {}),
          ...(args?.kind !== undefined ? { kind: args.kind } : {}),
          ...(args?.part_range !== undefined ? { partRange: args.part_range } : {}),
          ...(args?.parts !== undefined ? { parts: args.parts } : {}),
          ...(args?.offset !== undefined ? { offset: args.offset } : {}),
          ...(args?.limit !== undefined ? { limit: args.limit } : {}),
          ...(args?.only_new === true ? { onlyNew: true } : {}),
          ...(args?.title !== undefined ? { title: args.title } : {}),
        };
        if (action === 'preview') {
          const previewBody: Record<string, unknown> = {
            ...sourceBody,
            ...(args?.only_new === true && typeof args?.format_id === 'string' && args.format_id.trim() ? { formatId: args.format_id.trim() } : {}),
            ...(args?.only_new === true && args?.lyrics_only === true ? { lyricsOnly: true } : {}),
            ...(args?.only_new === true && typeof args?.preset === 'string' && args.preset.trim() ? { preset: args.preset.trim() } : {}),
          };
          const { status, data } = await deps.call('/api/batches/preview', { method: 'POST', body: previewBody });
          checkJobResponse(status, data);
          return okText(data);
        }
        const subOpts = normalizeSubtitleOptions(args?.sub_lang, args?.sub_langs, args?.sub_formats);
        const tLang = transcribeLanguage(args?.transcribe_lang);
        const wantsTranscribe = args?.transcribe === true || !!tLang;
        if (typeof args?.url === 'string' && args.url.trim() && args?.urls === undefined) {
          if ((args?.lyrics_only || args?.lyrics_translate) && platformOf(args.url) !== 'netease') {
            throw new VdlError('bad_input', '歌词选项仅支持网易云');
          }
          if (requiresBiliOptions({ ...subOpts, chapters: args?.chapters === true, transcribe: wantsTranscribe }, args?.format_id)) {
            requireBili(args.url);
          }
        }
        const submitBody: Record<string, unknown> = {
          ...sourceBody,
          ...(args?.window_size !== undefined ? { windowSize: args.window_size } : {}),
          formatId: String(args?.format_id || ''),
          ...subOpts,
          ...(args?.subs !== undefined
            ? { subs: args.subs === true }
            : (wantsSubtitles({ ...subOpts, subFormats: wantsTranscribe ? undefined : subOpts.subFormats }, args?.format_id) ? { subs: true } : {})),
          ...(args?.chapters !== undefined ? { chapters: args.chapters === true } : {}),
          ...(args?.danmaku !== undefined ? { danmaku: args.danmaku === true } : {}),
          ...(args?.cover !== undefined ? { cover: args.cover === true } : {}),
          ...(args?.lyrics_only !== undefined ? { lyricsOnly: args.lyrics_only === true } : {}),
          ...(args?.lyrics_translate !== undefined ? { lyricsTranslate: args.lyrics_translate === true } : {}),
          ...(args?.metadata !== undefined ? { metadata: args.metadata === true } : {}),
          ...(args?.transcribe !== undefined || tLang ? { transcribe: wantsTranscribe } : {}),
          ...(tLang ? { transcribeLang: tLang } : {}),
          ...(typeof args?.preset === 'string' && args.preset.trim() ? { preset: args.preset.trim() } : {}),
          ...(args?.dir_template !== undefined ? { dirTemplate: args.dir_template } : {}),
          ...(args?.file_template !== undefined ? { fileTemplate: args.file_template } : {}),
          ...(args?.force === true ? { force: true } : {}),
        };
        const { status, data } = await deps.call('/api/batches', { method: 'POST', body: submitBody });
        checkJobResponse(status, data);
        if (data.upToDate === true) {
          return okText({
            upToDate: true,
            archivedSkipped: data.archivedSkipped ?? 0,
            title: data.preview?.title || '',
            warnings: data.preview?.warnings || [],
            message: '已是最新，本地档案中所有条目均已完好落盘，无新增任务',
          });
        }
        if (!data.batch?.id) throw new VdlError('unexpected', '创建批次没有返回 id');
        batchId = data.batch.id;
        if (!waitMs) {
          if (data.batch.status === 'failed' || data.batch.status === 'cancelled') {
            return { ...okText(summarizeBatch(data.batch)), isError: true };
          }
          return okText({
            id: data.batch.id,
            batch_id: data.batch.id,
            status: data.batch.status,
            counts: data.batch.counts,
            ...(data.archivedSkipped !== undefined ? { archivedSkipped: data.archivedSkipped } : {}),
            hint: '用 batch(action="get", id=...) 查进度',
          });
        }
        const waiter = deps.waitForBatch || makeBatchWaiter(deps);
        const done = await waiter(data.batch.id, waitMs);
        const summary = summarizeBatch(done);
        if (done.status === 'failed' || done.status === 'cancelled') {
          return { ...okText(summary), isError: true };
        }
        if (done.status === 'running') {
          return okText({ ...summary, hint: `等满 ${waitMs}ms 仍在进行中，用 batch(action="get", id="${data.batch.id}") 继续查` });
        }
        return okText(summary);
      }

      if (action === 'list') {
        if (id) throw new VdlError('bad_input', 'list 不接受 id，请用 get 查询单项');
        const { status, data } = await deps.call('/api/batches');
        checkJobResponse(status, data);
        const all = Array.isArray(data.batches) ? data.batches : [];
        return okText({ count: all.length, recent: all.slice(-20).map(summarizeBatch) });
      }

      if (!/^b_[0-9a-f]+$/.test(id)) throw new VdlError('bad_input', `${action} 需要有效的 batch_id`);
      batchId = id;

      if (action === 'get') {
        const qp = new URLSearchParams();
        if (args?.offset !== undefined) qp.set('offset', String(args.offset));
        if (args?.limit !== undefined) qp.set('limit', String(args.limit));
        if (args?.status !== undefined) qp.set('status', String(args.status));
        const query = qp.size ? `?${qp}` : '';
        if (waitMs > 0) {
          const waiter = deps.waitForBatch || makeBatchWaiter(deps);
          const done = await waiter(id, waitMs, query);
          const summary = summarizeBatch(done);
          if (done.status === 'running') {
            return okText({ ...summary, hint: `等满 ${waitMs}ms 仍在进行中，用 batch(action="get", id="${id}") 继续查` });
          }
          return okText(summary);
        }
        const { status, data } = await deps.call(`/api/batches/${id}${query}`);
        checkJobResponse(status, data);
        if (!data.batch?.id) throw new VdlError('unexpected', '查询没有返回批次详情');
        return okText(summarizeBatch(data.batch));
      }

      if (action === 'cancel') {
        const { status, data } = await deps.call(`/api/batches/${id}/cancel`, { method: 'POST' });
        checkJobResponse(status, data);
        if (!data.batch?.id) throw new VdlError('unexpected', '取消没有返回批次状态');
        return okText(summarizeBatch(data.batch));
      }

      const retryBody: Record<string, unknown> = {
        ...(args?.mode !== undefined ? { mode: args.mode } : {}),
        ...(args?.force !== undefined ? { force: args.force } : {}),
      };
      const { status, data } = await deps.call(`/api/batches/${id}/retry`, { method: 'POST', body: retryBody });
      checkJobResponse(status, data);
      if (!data.batch?.id) throw new VdlError('unexpected', '重试没有返回批次状态');
      if (waitMs > 0 && Number(data.retried || 0) > 0) {
        const waiter = deps.waitForBatch || makeBatchWaiter(deps);
        const done = await waiter(id, waitMs);
        const summary = { ...summarizeBatch(done), retried: data.retried ?? 0 };
        if (done.status === 'failed' || done.status === 'cancelled') return { ...okText(summary), isError: true };
        if (done.status === 'running') {
          return okText({ ...summary, hint: `等满 ${waitMs}ms 仍在进行中，用 batch(action="get", id="${id}") 继续查` });
        }
        return okText(summary);
      }
      return okText({ ...summarizeBatch(data.batch), retried: data.retried ?? 0 });
    }

    if (name === 'read') {
      if (args && typeof args === 'object' && 'path' in args) {
        throw new VdlError('bad_input', '安全边界：禁止直接传入文件路径，请用 job_id / batch_id / source_id 引用已登记产物');
      }
      const body: Record<string, unknown> = {};
      const mapField = (from: string, to = from) => {
        if (args?.[from] !== undefined) body[to] = args[from];
      };
      mapField('job_id', 'jobId');
      mapField('batch_id', 'batchId');
      mapField('item_index', 'itemIndex');
      mapField('source_id', 'sourceId');
      mapField('platform');
      mapField('cid');
      mapField('kind');
      mapField('language');
      mapField('subtitle_format', 'subtitleFormat');
      mapField('artifact_index', 'artifactIndex');
      mapField('cursor');
      mapField('limit');
      mapField('max_chars', 'maxChars');
      mapField('raw');
      const { status, data } = await deps.call('/api/artifacts/read', { method: 'POST', body });
      if (!data?.ok) {
        const error = data?.error || { code: `http_${status}`, message: `接口返回 HTTP ${status}`, next_action: '' };
        return {
          ...okText({ error, ...(data?.available ? { available: data.available } : {}) }),
          isError: true,
        };
      }
      return okText(data);
    }

    if (name === 'presets') {
      const action = String(args?.action || (args?.id ? 'get' : 'list')).trim();
      if (!['list', 'get', 'save', 'delete'].includes(action)) {
        throw new VdlError('bad_input', 'action 必须是 list、get、save 或 delete');
      }
      if (action === 'list' || action === 'get') {
        const { status, data } = await deps.call('/api/presets');
        checkJobResponse(status, data);
        const list = Array.isArray(data.presets) ? data.presets : [];
        if (action === 'list') return okText({ count: list.length, presets: list });
        const id = String(args?.id || '').trim();
        if (!id) throw new VdlError('bad_input', 'get 需要提供预设 id');
        const found = list.find((p: any) => p.id === id);
        if (!found) throw new VdlError('not_found', `未找到预设：${id}`);
        return okText({ preset: found });
      }
      if (action === 'save') {
        const subOpts = normalizeSubtitleOptions(args?.sub_lang, args?.sub_langs, args?.sub_formats);
        const tLang = transcribeLanguage(args?.transcribe_lang);
        const wantsTranscribe = args?.transcribe === true || !!tLang;
        const body = {
          id: args?.id,
          name: args?.name || args?.id,
          description: args?.description,
          formatId: args?.format_id,
          cover: args?.cover === true,
          subs: wantsSubtitles({
            subs: args?.subs === true,
            subLang: subOpts.subLang,
            subLangs: subOpts.subLangs,
            subFormats: wantsTranscribe ? undefined : subOpts.subFormats,
          }, args?.format_id),
          ...subOpts,
          chapters: args?.chapters === true,
          danmaku: args?.danmaku === true,
          lyricsOnly: args?.lyrics_only === true,
          lyricsTranslate: args?.lyrics_translate === true,
          metadata: args?.metadata === true,
          transcribe: wantsTranscribe,
          ...(tLang ? { transcribeLang: tLang } : {}),
          dirTemplate: args?.dir_template,
          fileTemplate: args?.file_template,
        };
        const { status, data } = await deps.call('/api/presets', { method: 'POST', body });
        checkJobResponse(status, data);
        return okText({ preset: data.preset, count: (data.presets || []).length });
      }
      const id = String(args?.id || '').trim();
      if (!id) throw new VdlError('bad_input', 'delete 需要提供预设 id');
      const { status, data } = await deps.call(`/api/presets/${encodeURIComponent(id)}`, { method: 'DELETE' });
      checkJobResponse(status, data);
      return okText({ id, removed: true, count: (data.presets || []).length });
    }

    if (name === 'library') {
      const body: Record<string, unknown> = {};
      for (const k of ['q', 'platform', 'author', 'kind', 'since', 'until', 'limit', 'offset', 'reindex']) {
        if (args?.[k] !== undefined) body[k] = args[k];
      }
      const { status, data } = await deps.call('/api/library', { method: 'POST', body });
      checkJobResponse(status, data);
      return okText(data);
    }

    if (name === 'clip') {
      if (args && typeof args === 'object' && 'path' in args) {
        throw new VdlError('bad_input', '安全边界：clip 禁止直接传入文件路径，请用 job_id / batch_id / source_id 引用已登记产物');
      }
      const body: Record<string, unknown> = {};
      const keys = [
        'job_id', 'batch_id', 'item_index', 'source_id', 'platform', 'cid',
        'mode', 'from_ms', 'to_ms', 'start', 'end', 'pad_ms', 'chapter_index',
        'count', 'cols', 'width', 'reencode', 'format',
      ];
      for (const k of keys) {
        if (args?.[k] !== undefined) body[k] = args[k];
      }
      const { status, data } = await deps.call('/api/clip', { method: 'POST', body });
      if (!data?.ok) {
        const error = data?.error || { code: `http_${status}`, message: `接口返回 HTTP ${status}`, next_action: '' };
        return { ...okText({ error }), isError: true };
      }
      return okText(data);
    }

    if (name === 'watchlist') {
      const action = String(args?.action || 'list').trim();
      if (!['list', 'add', 'update', 'remove', 'preview', 'sync'].includes(action)) {
        throw new VdlError('bad_input', 'action 必须是 list、add、update、remove、preview 或 sync');
      }
      if (action === 'list') {
        const { status, data } = await deps.call('/api/watchlist');
        checkJobResponse(status, data);
        const items = Array.isArray(data.items) ? data.items : [];
        return okText({ count: items.length, items });
      }
      if (action === 'add' || action === 'update') {
        const body: Record<string, unknown> = {};
        if (action === 'add' && args?.id !== undefined) body.id = args.id;
        for (const [src, dst] of [
          ['url', 'url'], ['name', 'name'], ['kind', 'kind'], ['preset', 'preset'],
          ['format_id', 'formatId'], ['limit', 'limit'], ['enabled', 'enabled'], ['interval_min', 'intervalMin'],
        ] as const) {
          if (args?.[src] !== undefined) body[dst] = args[src];
        }
        if (action === 'add') {
          const { status, data } = await deps.call('/api/watchlist', { method: 'POST', body });
          checkJobResponse(status, data);
          return okText({ item: data.item, count: (data.items || []).length });
        }
        const id = String(args?.id || '').trim();
        if (!id) throw new VdlError('bad_input', 'update 需要提供关注项 id');
        const { status, data } = await deps.call(`/api/watchlist/${encodeURIComponent(id)}`, { method: 'PATCH', body });
        checkJobResponse(status, data);
        return okText({ item: data.item, count: (data.items || []).length });
      }
      if (action === 'remove') {
        const id = String(args?.id || '').trim();
        if (!id) throw new VdlError('bad_input', 'remove 需要提供关注项 id');
        const { status, data } = await deps.call(`/api/watchlist/${encodeURIComponent(id)}`, { method: 'DELETE' });
        checkJobResponse(status, data);
        return okText({ id, removed: true, count: (data.items || []).length });
      }
      const body: Record<string, unknown> = { preview: action === 'preview' };
      for (const [src, dst] of [
        ['id', 'id'], ['ids', 'ids'], ['due_only', 'dueOnly'], ['limit', 'limit'], ['window_size', 'windowSize'],
      ] as const) {
        if (args?.[src] !== undefined) body[dst] = args[src];
      }
      const { status, data } = await deps.call('/api/watchlist/sync', { method: 'POST', body });
      if (data && Array.isArray(data.items) && !data.ok) {
        return { ...okText(data), isError: true };
      }
      checkJobResponse(status, data);
      return okText(data);
    }

    if (name === 'bilingual') {
      if (args && typeof args === 'object' && 'path' in args) {
        throw new VdlError('bad_input', '安全边界：bilingual 禁止直接传入文件路径，请用 job_id / batch_id / source_id 引用已登记字幕');
      }
      const body: Record<string, unknown> = {};
      for (const k of [
        'job_id', 'batch_id', 'item_index', 'source_id', 'platform', 'cid',
        'primary_lang', 'secondary_lang', 'formats', 'tolerance_ms', 'order',
      ]) {
        if (args?.[k] !== undefined) body[k] = args[k];
      }
      const { status, data } = await deps.call('/api/subtitles/bilingual', { method: 'POST', body });
      if (!data?.ok) {
        const error = data?.error || { code: `http_${status}`, message: `接口返回 HTTP ${status}`, next_action: '' };
        return { ...okText({ error }), isError: true };
      }
      return okText(data);
    }

    if (name === 'export_markdown') {
      if (args && typeof args === 'object' && ('path' in args || 'export_dir' in args || 'exportDir' in args)) {
        throw new VdlError('bad_input', '安全边界：export_markdown 禁止直接传入路径或任意导出目录，请用 job_id / batch_id / source_id 引用已登记产物');
      }
      const body: Record<string, unknown> = {};
      for (const k of [
        'job_id', 'batch_id', 'item_index', 'source_id', 'platform', 'cid',
        'style', 'subtitle_lang', 'include_timestamps', 'include_assets', 'include_media', 'include_main_media', 'overwrite',
      ]) {
        if (args?.[k] !== undefined) body[k] = args[k];
      }
      const { status, data } = await deps.call('/api/export/markdown', { method: 'POST', body });
      if (!data?.ok) {
        const error = data?.error || { code: `http_${status}`, message: `接口返回 HTTP ${status}`, next_action: '' };
        return { ...okText({ error }), isError: true };
      }
      return okText(data);
    }

    return errText(`unknown_tool: ${name}`);
  } catch (err) {
    if (name === 'jobs' || name === 'get') {
      const { error } = failBody('ts', 'mcp', err);
      return { ...okText({ id: jobId, job_id: jobId, error }), isError: true };
    }
    if (name === 'batch' || name === 'read' || name === 'presets' || name === 'library' || name === 'clip' || name === 'watchlist' || name === 'bilingual' || name === 'export_markdown') {
      const { error } = failBody('ts', 'mcp', err);
      return { ...okText({ ...(batchId ? { id: batchId, batch_id: batchId } : {}), error }), isError: true };
    }
    return errText(`error: ${(err as Error).message || String(err)}`);
  }
}

/** 处理一条 JSON-RPC 消息；通知（无 id）返回 null。 */
export async function handleRpc(msg: any, deps: RpcDeps): Promise<any | null> {
  const id = msg?.id;
  const isNotification = id === undefined || id === null;
  const reply = (result: unknown) => (isNotification ? null : { jsonrpc: '2.0', id, result });
  const fail = (code: number, message: string) => (isNotification
    ? null
    : { jsonrpc: '2.0', id, error: { code, message } });

  const method = String(msg?.method || '');

  if (method === 'initialize') {
    const reqProto = String(msg?.params?.protocolVersion || '');
    const protocolVersion = SUPPORTED_PROTOCOLS.has(reqProto) ? reqProto : PROTOCOL_VERSION;
    return reply({
      protocolVersion,
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false },
      },
      serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
    });
  }
  if (method === 'notifications/initialized' || method.startsWith('notifications/')) return null;
  if (method === 'ping') return reply({});
  if (method === 'tools/list') return reply({ tools: TOOLS });
  if (method === 'tools/call') {
    const name = String(msg?.params?.name || '');
    const args = msg?.params?.arguments || {};
    const result = await callTool(name, args, deps);
    // MCP：工具级失败放在 result.isError，而不是 JSON-RPC error——否则宿主会当成协议故障
    return reply(result);
  }
  if (method === 'resources/templates/list') {
    return reply({
      resourceTemplates: [{
        uriTemplate: 'vdacc://artifact/{platform}/{sourceId}/{cid}/{kind}/{ext}{?lang}',
        name: 'VDACC 已登记文本产物',
        description: '通过平台、资源 ID、CID、产物类型与扩展名安全读取授权输出目录内的字幕、歌词、笔记与元数据文本',
        mimeType: 'text/plain',
      }],
    });
  }
  if (method === 'resources/list') {
    const { data } = await deps.call('/api/library', { method: 'POST', body: { limit: 50, offset: 0 } });
    const resources: Array<{ uri: string; name: string; description: string; mimeType: string }> = [];
    const items = Array.isArray(data?.items) ? data.items : [];
    for (const item of items) {
      const arts = Array.isArray(item?.artifacts) ? item.artifacts : [];
      for (const art of arts) {
        if (!art?.readable || !art?.ext) continue;
        if (resources.length >= 100) break;
        const uri = buildResourceUri({
          platform: String(item.platform || ''),
          sourceId: String(item.sourceId || ''),
          cid: item.cid ?? null,
          kind: String(art.kind || ''),
          ext: String(art.ext || ''),
          language: art.language || null,
        });
        const label = [item.title || item.sourceId, art.kind, art.language, art.ext].filter(Boolean).join(' · ');
        resources.push({
          uri,
          name: label,
          description: `${item.platform} ${item.sourceId}${item.cid ? ` (cid ${item.cid})` : ''}`,
          mimeType: resourceMimeType(art.ext),
        });
      }
      if (resources.length >= 100) break;
    }
    return reply({ resources });
  }
  if (method === 'resources/read') {
    const rawUri = String(msg?.params?.uri || '');
    const parsed = parseResourceUri(rawUri);
    if (!parsed) {
      return fail(-32602, `Invalid VDACC resource URI: ${rawUri}`);
    }
    const { status, data } = await deps.call('/api/artifacts/read', {
      method: 'POST',
      body: {
        platform: parsed.platform,
        sourceId: parsed.sourceId,
        ...(parsed.cid > 0 ? { cid: parsed.cid } : {}),
        kind: parsed.kind,
        ...(parsed.language ? { language: parsed.language } : {}),
        ...(parsed.kind === 'subtitle' && parsed.ext ? { subtitleFormat: parsed.ext } : {}),
        raw: true,
        limit: 500,
        maxChars: 40000,
      },
    });
    if (!data?.ok) {
      const code = data?.error?.code;
      const rpcCode = (status === 404 || status === 403 || code === 'not_found' || code === 'forbidden') ? -32002 : -32602;
      return fail(rpcCode, data?.error?.message || `Resource read failed (${status})`);
    }
    return reply({
      contents: [{
        uri: rawUri,
        mimeType: resourceMimeType(parsed.ext),
        text: String(data.text ?? ''),
      }],
    });
  }
  return fail(-32601, `Method not found: ${method}`);
}

/** 一条输入行 → 响应对象；空行/坏 JSON 也给出可诊断的答复。 */
export async function handleLine(line: string, deps: RpcDeps): Promise<any | null> {
  const text = String(line || '').trim();
  if (!text) return null;
  let msg: any;
  try {
    msg = JSON.parse(text);
  } catch {
    return { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } };
  }
  return handleRpc(msg, deps);
}

/** 后端句柄：要么连已有实例，要么自己拉起一个。 */
export interface Backend {
  base: string;
  token: string;
  call: (path: string, init?: { method?: string; body?: unknown }) => Promise<{ status: number; data: any }>;
  stop: () => void;
}

export function httpCaller(base: string, token: string) {
  return async (path: string, init?: { method?: string; body?: unknown }) => {
    const res = await fetch(`${base}${path}`, {
      method: init?.method || 'GET',
      headers: {
        'x-vdl-token': token,
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: init?.body ? JSON.stringify(init.body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(120_000),
    });
    const data = await res.json().catch(() => null);
    return { status: res.status, data };
  };
}

function configuredBackend(): Endpoint | null {
  const base = (process.env.VDACC_BASE_URL || '').trim().replace(/\/$/, '');
  const token = (process.env.VDACC_TOKEN || '').trim();
  if (base && !token) throw new Error('设置 VDACC_BASE_URL 时请同时提供 VDACC_TOKEN');
  return token ? { base: base || 'http://127.0.0.1:8780', token } : null;
}

let starting: Promise<Endpoint> | undefined;

/** 子进程脱离宿主的三条管道。编译版重新执行自身，源码版额外传入入口文件。 */
async function launchBackend(): Promise<Endpoint> {
  const args = Bun.embeddedFiles.length ? [] : [import.meta.path];
  const child = spawn(process.execPath, [...args, '--vdacc-worker'], {
    detached: true, windowsHide: true, stdio: 'ignore',
  });
  const failed = new Promise<never>((_, reject) => {
    child.once('error', reject);
    child.once('exit', code => {
      // 竞争写锁失败的候选会正常退出，胜出的进程随后才可能发布地址。
      if (code !== 0) reject(new Error('后台启动失败，请检查任务历史和用户目录权限'));
    });
  });
  child.unref();
  return Promise.race([waitForBackend(), failed]);
}

async function localBackend(): Promise<Endpoint> {
  const existing = await discoverBackend();
  if (existing) return existing;
  starting ??= launchBackend().finally(() => { starting = undefined; });
  return starting;
}

/** 每次调用重新发现，原后台退出后可以接上新实例。写请求若中途断联，不能自动重放。 */
export async function ensureBackend(): Promise<Backend> {
  const configured = configuredBackend();
  const endpoint = configured || await localBackend();
  const call: Backend['call'] = async (path, init) => {
    const current = configured || await localBackend();
    return httpCaller(current.base, current.token)(path, init);
  };
  return { ...endpoint, call, stop: () => {} };
}

async function command() {
  if (process.argv.includes('--vdacc-worker')) {
    const { serveShared } = await import('./server');
    return serveShared(true);
  }
  if (process.argv.includes('--stop')) {
    const endpoint = await discoverBackend();
    if (!endpoint) return;
    const { data } = await httpCaller(endpoint.base, endpoint.token)('/api/backend/stop', { method: 'POST' });
    if (!data?.ok) throw new Error(data?.error?.message || '无法停止后台');
    await waitForShutdown(endpoint);
    return;
  }
  if (process.argv.includes('--open')) {
    const { base, token } = await ensureBackend();
    const { openBrowser, webAddress } = await import('./server');
    openBrowser(webAddress(base, token));
    return;
  }
  return main();
}

async function main() {
  silenceStdout();
  const backend = await ensureBackend();
  const deps: RpcDeps = { call: backend.call };
  const rl = createInterface({ input: process.stdin });
  const write = (msg: unknown) => process.stdout.write(`${JSON.stringify(msg)}\n`);

  // stdin 关闭（`echo ... | mcp` 或宿主退出）时不能立刻 exit：
  // 还有在飞的请求会把结果写丢，实测就是这样丢了 tools/call 的响应。
  let inflight = 0;
  let closed = false;
  const shutdown = () => {
    backend.stop();
    // 让 stdout 把最后一条写完再退（直接 exit 可能截断管道）
    setTimeout(() => process.exit(0), 20);
  };

  rl.on('line', (line) => {
    inflight += 1;
    void handleLine(line, deps)
      .then((res) => { if (res) write(res); })
      .catch((err) => write({
        jsonrpc: '2.0', id: null,
        error: { code: -32603, message: `Internal error: ${(err as Error).message}` },
      }))
      .finally(() => {
        inflight -= 1;
        if (closed && inflight === 0) shutdown();
      });
  });
  rl.on('close', () => {
    closed = true;
    if (inflight === 0) shutdown();
  });
  process.on('SIGINT', shutdown);
}

if (import.meta.main) {
  command().catch((err) => {
    process.stderr.write(`vdacc mcp 启动失败：${(err as Error).message}\n`);
    process.exit(1);
  });
}
