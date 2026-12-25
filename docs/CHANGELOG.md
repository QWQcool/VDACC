# CHANGELOG

> 只记用户可感知的变化与关键验证结论；平台实测细节见 [verified-facts.md](verified-facts.md)。

## 4.5.0（2026-12-25）

- **Web 本地素材库、批量链接与增量同步入口（A1）**：桌面侧栏与窄屏顶栏新增「素材库」视图，直连 `/api/library`、`/api/library/reindex`、`/api/artifacts/read` 与 `/api/reveal`（含时间轴字幕跳原片 `?t=` 与多产物阅读器浮层）；补齐多链接批量输入、专辑/收藏夹/多 P `onlyNew` 增量预览与同步、`metadata.json` 开关及本机启用外置转写时的只读勾选开关；修复设置页预设卡片 `内置` 徽章拉伸截断与 5 个新建输入框缺标签问题；`/api/health` 新增 `capabilities.library` 与 `capabilities.transcribe`。
- **macOS / Linux 一键支持与跨平台适配（A2）**：新增 `scripts/setup.sh`（UTF-8 无 BOM + LF，检测/安装 Bun 1.4.4、引导 `ffmpeg`、运行 `doctor`）；抽离 `ts/src/core/paths.ts` 统一 `LOCALAPPDATA` → `XDG_DATA_HOME` → `~/.local/share/vdl` 路径优先级、Edge/Chrome/Chromium 探测与跨平台文件定位命令，覆盖 `auth-node.mjs` 与 `shop/crawl.cjs`（保留 `--disable-blink-features=AutomationControlled`）；`yt-dlp` 组件下载按平台/架构校验对应资产名并在 POSIX 赋予 `+x`；CI 新增 `ubuntu-latest`（无 `LOCALAPPDATA`）单测与共享引擎自检 Job。
- **通用图集落盘底座与抖音普通图文**：抽离 `core/gallery.ts` 统一按序号选图、逐张校验续传与目录落盘；抖音原生支持普通图文作品全量/选图下载与可选配乐音轨（桌面、CLI、MCP、Android 共用）。
- **小红书图文 / 视频 / 笔记正文采集**：纯 HTTP SSR 解析 `window.__INITIAL_STATE__`（支持 `xhslink.com` 短链、`explore` / `discovery/item`），支持无水印原图集、视频原流、结构化正文（`note.txt`）与元数据（`metadata.json`），支持 `format_id=note` 零媒体流量单取正文并接入 MCP `read`。
- **下载预设与安全目录/文件名模板**：`core/naming.ts` + `core/output_path.ts` 支持安全子目录与文件名模板（兼容 `ts-archive.sqlite` 跨模板去重）；新增 5 个内置预设与自定义预设持久 CRUD，跨 Web / CLI / HTTP / MCP（第 8 工具 `presets`）一致生效。
- **全平台统一 `metadata.json` 与本地素材库检索（SQLite FTS5）**：统一全平台官方元数据落盘格式（`--metadata` / `metadata: true`）并扩展 `read` 返回结构化 `data`；基于 `ts-archive.sqlite` 新增 CJK 字符级分词 FTS5 索引及 CLI `library` / HTTP `/api/library` / MCP `library`（第 9 工具），返回摘要与可直喂 `read` 的 `readRef`。
- **可选外置转写钩子**：新增默认关闭、不内置模型的外部 CLI 转写挂钩（本机 `config.json` 配置 `whisper-cli` / `faster-whisper`，HTTP `/api/settings` 禁止远程改写、直传 argv 不走 shell），产物统一落盘为 `srt/txt/json` 并入库 `artifacts` 与 FTS5，支持归档复用、取消终止与 `doctor` 诊断。
- **列表增量同步**：基于 `ts-archive.sqlite` + `batch` 新增 CLI `--only-new`、HTTP `onlyNew` 与 MCP `batch(only_new=true)`，按目标产物种类与 B 站 CID 精确判重、核验磁盘文件完好、支持收藏夹/合集跨页扫描，全部最新时返回干净的 `upToDate: true`。
- **Android 能力同步与待测试版本包**：端上本地引擎补齐小红书图文/视频/正文、网易云纯歌词与翻译歌词、跨平台音乐搜索与 B 站收藏夹/合集（147 项离线自检通过）；新增 `preview` 变体发布待测试包 `v4.2.0-testing`（独立包名 `com.vdacc.app.testing` / `VDACC 待测试版本`，可与正式版并存）。

## 4.2.0（2026-12-03）

- **B 站同 P 多轨多格式字幕**：支持 `subLangs` 同 P 多语言选轨与 `srt` / `txt` / `json` 导出，逐轨报告状态、缺轨不静默改用 AI。
- **独立持久下载档案**：新增 `ts-archive.sqlite` 按资源 ID、CID、类型、语言与格式核验落盘文件，缺件单补、支持 `--force` 与分 P 换序 CID 避让。
- **统一批量任务与分段入队**：支持多链接、B 站分 P 范围、收藏夹/合集、专辑/歌单预览与 `window_size` 滚动入队；重启标 `interrupted`，支持 `cancel` 与按 `incomplete` / `missing` / `all` 重试。
- **MCP `batch` 与受限 `read`**：新增统一批量工具 `batch` 与受限文本分页读取工具 `read`（禁止任意路径）。

## 4.1.0（2026-12-03）

- **B 站字幕与章节**：按分 P 查询轨道、单取 SRT、精确指定语言；桌面支持平台章节封装。
- **跨平台音乐搜索**：Web / CLI / HTTP / MCP 支持网易云、QQ、酷我、酷狗关键词搜索与分页。
- **商城选图与队列优化**：支持主图/详情图序号筛选与单张重试；完整历史复用与异步可取消 `yt-dlp` 兜底。

## 4.0.0（2026-12-03）

- **多客户端共享后台**：桌面 Web 与 MCP 自动发现并共享本机服务与任务队列，`jobs` 支持 `list` / `get` / `cancel` / `retry`。
- **统一 `artifacts` 交付清单**：CLI、HTTP、MCP 共用可核验的交付清单字段（`schema=2`）。
- **Windows 独立包**：新增含内置 Web 的 `vdacc-mcp.zip` 与精简 CLI `video-acquire-ts.zip`（附 `manifest.json` 与 `SHA256SUMS`）。

## 3.9.0（2026-12-03）

- **移除内置内容分析**：下线分析面板、CLI `analyze` 与 `/api/analyze`，聚焦采集与元数据内核。
- **通用 MCP 与画质/字幕核对**：B 站字幕增加 CID 标识与时间轴校验；音乐区分请求档位与实际档位并严格校验无损文件头；支持网易云单独取歌词与翻译歌词。

## 3.8.0（2026-11-23）

- **MCP 单文件可执行打包**：`server.ts` 抽离可内嵌启动函数，`mcp.ts` 编译为单文件自包含进程内后端。
- **L2 嗅探与 MCP 覆盖率补齐**：补全 `sniff.ts`（直链 / m3u8）与 `mcp.ts` 协议与轮询测试。

## 3.7.0 ~ 3.7.1（2026-11-20 ~ 11-23）

- **Agent 入口切换为通用 stdio MCP**：移除易腐化的旧版 `SKILL.md`，统一走 `ts/src/mcp.ts`。
- **Android 正式签名构建与平台补齐**：支持 `keystore.properties` 正式签名、酷狗歌单/专辑、任务卡显示名与错误原话透传。
- **B 站合集本地分页与错误码表**：修正合集接口忽略 `pn/ps` 问题、拦截 B 站「系列」误查，收敛跨平台错误码解释到 `core/hints.ts`。

## 3.6.0（2026-11-16）

- **Windows 一键环境脚本**：新增 `scripts/setup.ps1`（自动安装用户目录版 Bun / ffmpeg / Python 并执行 `doctor`），不依赖 winget。
- **统一桌面下载器映射与酷狗专辑支持**：收敛单条与批量引擎路由，补齐酷狗专辑批量与受限曲目提示。

## 3.5.0（2026-11-02）

- **Android 独立端（M0–M6）**：本地引擎（抖音 / B 站 DASH 原生封装合并 / 音乐四站 + 纯 JS 标签写入）、独立 WebView 原生登录、系统分享直达、后台前台服务与断网/416 自动续传、SAF 自选目录。
- **网易云真无损判据修正**：无损档改为校验 `type=flac` 与 FLAC 头部魔数，避免误判降级。

## 3.0.0 ~ 3.4.2（2026-10-22 ~ 10-27）

- **TypeScript（Bun）主线重构**：完成抖音（`x-secsdk-web-signature` + `ttwid/uifid` 纯 HTTP）、B 站、网易云、QQ、酷我、酷狗、L2 嗅探与可选 `yt-dlp` 引擎，推出 Vue 3 Web 界面、局域网模式、限速、1–4 并发、队列持久化与只读 `doctor`。
- **Python 旧版归档**：移入 `legacy/python/` 并冻结。

## 1.0.0 ~ 2.1.0（2026-10-21 ~ 10-22）

- **初始版本（Python 原型）**：验证抖音纯 HTTP 签名与浏览器兜底、基础 B 站/音乐解析与桌面图形界面。
