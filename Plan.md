# Plan.md —— 近期开工计划

> **更新于 2026-12-06 · 当前基线 4.2.0**（远端待补打 `v4.2.0` tag）。
> 本文只维护**当前定位与近期开工排期**；历史版本记录见 [docs/CHANGELOG.md](docs/CHANGELOG.md)，平台实测事实见 [docs/verified-facts.md](docs/verified-facts.md)，工程红线见 [AGENTS.md](AGENTS.md)。

## 1. 定位与边界

- **主线定位**：面向 AI Agent 与创作者的**本地中文媒体采集与素材库底座**（桌面 CLI / Web / 通用 stdio MCP / Android）。
- **核心边界**：
  - 专注「可靠采集、结构化元数据与可读文本、可核验交付清单（`artifacts`）、可检索本地持久档案（`ts-archive.sqlite`）」；
  - **不做**内置 AI 内容解读与风格分析（解读交给外部 Agent）；
  - 路由保持「专用引擎优先 → L2 直链/m3u8 → 可选 yt-dlp 兜底」；契约兼容 `schema=2`；`legacy/python/` 冻结。

---

## 2. 近期开工排期

### 4.3 · 图集底座、抖音图文、小红书与命名预设

目标：补齐中文高频图文/笔记入口，并解决批量下载后的目录整理问题。

1. **4.3.1 通用图集落盘底座 + 抖音普通图文**（已完成）
   - 抽离 [douyin_shop.ts](ts/src/engines/douyin_shop.ts) 中已验证的按序号选图、逐张校验续传与目录落盘逻辑为共用模块 [core/gallery.ts](ts/src/core/gallery.ts)。
   - 补齐**抖音普通图文作品**（纯 HTTP，接管 [douyin_probe.ts](ts/src/engines/douyin_probe.ts) 的 `isImageOnly` 分支）：列出全部原图与可选配乐音轨，支持按序号选图、逐张续传与 `artifacts` 登记；桌面、CLI、MCP 与 Android 共用。
   - **验收**：离线单测 + 真实抖音图文样本完成全量/选图下载、中断补缺与音轨可选落盘。

2. **4.3.2 小红书图文 / 视频 / 笔记正文采集**（已完成）
   - **前置探测（必做）**：已实测 `xhslink.com` 短链跳转、`xiaohongshu.com/explore/<id>` 与 `/discovery/item/<id>`、`xsec_token` 边界与纯 HTTP SSR `window.__INITIAL_STATE__`，结论已写入 [docs/verified-facts.md](docs/verified-facts.md)。
   - **能力范围**：[xiaohongshu.ts](ts/src/engines/xiaohongshu.ts) 支持解析并下载无水印原图集、视频原流，以及**标题、正文、标签、作者等结构化文本**（`note.txt` + `metadata.json`，支持 `format_id=note` 零媒体流量单取正文，接入 MCP `read` 与 `ts-archive.sqlite`）。
   - **验收**：离线解析/错误分类单测 + 真实图文/视频笔记样本端到端验证（CLI / HTTP / MCP `probe` → `get` → `read`）。

3. **4.3.3 下载预设与目录命名模板**（已完成）
   - 扩展 [core/naming.ts](ts/src/core/naming.ts) 与 [core/output_path.ts](ts/src/core/output_path.ts) 支持安全命名与子目录模板（如 `{platform}/{author}`、`{date}_{title}`，带路径穿越、保留名与非法字符防护），并确保与 [core/archive.ts](ts/src/core/archive.ts) 兼容（变更模板不破坏按资源键去重与按件补缺）。
   - [core/presets.ts](ts/src/core/presets.ts) 提供 5 个内置预设（`bili-subs` / `bili-1080-full` / `music-lossless` / `note-archive` / `xhs-note-only`）与自定义预设持久 CRUD，跨 Web / CLI / HTTP / MCP 一致生效。
   - **验收**：模板安全与档案兼容性单测；Web / CLI / HTTP / MCP 复用同一预设落盘并命中档案补缺。

---

### 4.4 · Agent 上下文补全与本地素材档案库

目标：让外部 Agent 不仅能「可靠下载」，还能「一条链接读全一手上下文」和「直接检索复用历史素材」。

1. **4.4.1 结构化元数据标准产物（`metadata.json`）**（已完成）
   - [core/metadata.ts](ts/src/core/metadata.ts) 统一全平台官方元数据落盘格式（`schema: 1`，含简介、分 P 目录、章节时间轴、字幕轨、发布时间、标签、商品概览、小红书笔记信息等），跨 CLI `--metadata` / HTTP / MCP / 预设生效并兼容模板切换归档复用。
   - 扩展 MCP `read` 与 [core/text_read.ts](ts/src/core/text_read.ts)，支持按 `job_id` / `batch_id` / `source_id` 读取 `metadata` 与 `note` 文本，首页未截断的 `metadata.json` 附带解析后的结构化 `data`。

2. **4.4.2 本地素材库检索（SQLite FTS5 + MCP `library`）**（已完成）
   - 基于 `ts-archive.sqlite` 新增 `asset_meta`、`text_docs` 与 `library_fts`（[core/library_text.ts](ts/src/core/library_text.ts) + [core/library.ts](ts/src/core/library.ts)，CJK 字符级分词 + `unicode61`，纯 SQLite 零模型依赖、写入时增量更新、旧库自动回填）。
   - 在 CLI（`library`）、HTTP（`GET/POST /api/library`、`POST /api/library/reindex`）与 MCP 新增 `library` 查询入口：支持按关键词、平台、作者、产物类型与时间窗口分页检索，返回干净摘要与可直接喂给 `read` 的 `readRef`。

3. **4.4.3 无字幕视频的可选外置转写钩子**（已完成）
   - [core/transcribe.ts](ts/src/core/transcribe.ts) 提供默认关闭、不内置模型的外部 CLI 转写挂钩（如本机 `whisper-cli` / `whisper.cpp` / `faster-whisper`）：仅允许在本机 `config.json` 配置 `transcribe`（HTTP `/api/settings` 拒绝远程改写，防 RCE），直传 argv 数组不经过 shell，支持 `ffmpeg` 16kHz 单声道抽音轨、超时与任务取消终止。
   - 转写结果统一落盘为 `srt/txt/json`（`actualFormat='transcribe'`）并登记进 `artifacts`、`ts-archive.sqlite` 与 FTS5 `library_fts`，支持档案复用、已有 SRT/JSON 本地衍生缺失格式，跨 CLI `--transcribe` / HTTP / MCP / 预设生效，`doctor` 只读诊断状态。

---

### 4.5 · 增量追更、移动端回归与发版收口

1. **4.5.1 列表增量同步**（已完成）
   - 基于 `ts-archive.sqlite` + `batch`（[core/archive.ts](ts/src/core/archive.ts) `findArchivedKeysForBatch` + [core/batch_plan.ts](ts/src/core/batch_plan.ts)），支持 CLI `--only-new`、HTTP `onlyNew` 与 MCP `batch(only_new=true)`：按目标产物种类与 B 站 CID 精确判重、逐条核验磁盘文件仍在（删文件自动补缺）、B 站收藏夹/合集跨页自动扫描，全部已落盘时返回干净的 `upToDate: true`。
2. **4.5.2 Android 能力同步与真机回归**：已完成纯 HTTP 能力同步（小红书图文/视频/正文、网易云纯歌词与翻译歌词、跨平台音乐搜索、B 站收藏夹/合集、多轨多格式字幕、抖音普通图文）及待测试版本 APK（`com.vdacc.app.testing`）打包；真机系统分享、后台恢复与 SAF 目录授权回归待实机检验。
3. **4.5.3 发版收口**：补打 `v4.2.0` 及后续版本标签与 GitHub Release 附件（`vdacc-mcp.zip` / `video-acquire-ts.zip`），持续完善跨宿主 MCP 零摩擦接入体验。
