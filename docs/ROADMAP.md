# VDACC 后续开发路线图

本文记录 VDACC 按 **A → B → C** 三期推进的演进规划与边界约定（遵循 [AGENTS.md](../AGENTS.md) 中的所有红线：不做内置 AI 内容解读、不破解 DRM、不读取日常浏览器 cookie、核心共享模块不引入 `node:fs` 或 `bun:sqlite`）。

> 平台实测细节与未验证项以 [verified-facts.md](verified-facts.md) 为唯一事实来源；发版流程见 [RELEASE.md](RELEASE.md)。

---

## 第一期 · Phase A（`v4.5.0`）：把已有内核「显形」，正式发版

目标：承接开源文章与新用户流量，让桌面 Web、CLI、MCP 与最新正式 Release 对齐当前主分支内核能力。

| 切片 | 状态 | 核心范围与涉及模块 | 验收标准 |
| --- | --- | --- | --- |
| **A1：Web「素材库」Tab 与缺失能力补齐** | 已完成 | 1. 侧栏与窄屏顶栏新增「素材库」视图，直连 `/api/library`、`/api/library/reindex`、`/api/artifacts/read` 与 `/api/reveal`（含时间轴字幕跳原片与多产物阅读器浮层）；<br>2. 补齐已有后端入口：多链接批量粘贴、专辑/收藏夹/多 P 的 `onlyNew` 增量预览与提交、`metadata.json` 开关、本机启用外置转写时的只读勾选开关；<br>3. 修复设置页预设卡片 `内置` 标签拉伸截断与 5 个新建输入框缺标签问题；<br>4. `/api/health` 增加 `capabilities.library` 与 `capabilities.transcribe`，Android 端无该字段时自动隐藏。 | 隔离全测通过；Android `build-ui.mjs` / `selftest.mjs` 通过；无头 Edge 功能回归通过。 |
| **A2：macOS / Linux 一键支持** | 已完成 | 1. 新增 `scripts/setup.sh`（检查/准备 Bun、FFmpeg、依赖与 `doctor`）；<br>2. 消除 `auth-node.mjs`、`shop/crawl.cjs`、`auth_renew.ts` 等处对 `LOCALAPPDATA` 的硬编码，统一回退到 `~/.local/share/vdl`；<br>3. 补全 macOS / Linux 系统 Edge 与 Chrome 探测路径；<br>4. `.github/workflows/ci.yml` 增加 Ubuntu 离线单测 Job。 | Windows + Ubuntu CI 双绿，无平台硬编码路径。 |
| **A3：验证清债 & 正式发版 `v4.5.0`** | 构建就绪（待线上抖音图文复核与真机验收） | 1. 实测线上抖音普通图文样本并写入 `verified-facts.md`；<br>2. 完成 Android 真机闭环验收（系统分享、SAF 写盘、后台续传恢复）并构建正式签名 APK；<br>3. 同步版本、刷新 `release-baseline.json`，发布 Windows 独立包 + Android 正式包。 | `bun test ts/tests`、基线检查、Android 自检与发布包 SHA256 校验全部通过。 |

---

## 第二期 · Phase B（`v4.6.0`）：多模态 AI Agent 媒体底座 + 自动化追踪

目标：把「全文检索 → 读带时间戳原文 → 精准切片/抽帧 → 定时追更」串成闭环，打造面向外部 Agent 与创作者的本地媒体内核。

| 切片 | 状态 | 核心范围 | 验收标准 |
| --- | --- | --- | --- |
| **B1：按时间段 / 章节切片与关键帧提取（`clip`）** | 待开工 | 基于异步可取消的 `core/ffmpeg.ts` 新增 `core/clip.ts`，支持按 `from_ms`/`to_ms` 或章节切短片、抽取关键帧拼图（contact sheet），统一走 `schema=2` `artifacts` + `jailedPath`；新增 MCP 第 10 工具 `clip`，并在 Web 素材库字幕阅读器支持一键切前后 ±5 秒片段。 | 仅允许引用已登记视频 ID，禁止任意路径；产出物可核验且支持取消。 |
| **B2：Watchlist 关注清单与一键/定时增量同步** | 待开工 | 记录常追的 B 站收藏夹/合集/歌单 URL、绑定预设与上次检查状态；CLI 新增 `watch add/list/remove` 与 `sync [--preview]`，Web 提供「全部检查更新」，MCP 支持查询与触发同步。 | 可安全重复运行、跳过已完好落盘条目，全部最新时返回 `upToDate: true`。 |
| **B3：双语字幕合并 + Streamable HTTP MCP** | 待开工 | 同一 P 已落盘双语字幕时按时间轴合并导出双语 SRT/ASS；在 `server.ts` 复用 `127.0.0.1` + token 防线暴露 Streamable HTTP MCP 端点及文本 Resources（保留现有 stdio MCP）。 | 双语时间轴对齐测试通过；HTTP MCP 复用既有安全鉴权与目录边界。 |

---

## 第三期 · Phase C（`v4.7.0`）：中文全形态个人知识素材库 + 防腐化基建

目标：在保持轻内核的前提下补齐高价值知识型来源与长期可维护性。

| 切片 | 状态 | 核心范围 | 验收标准 |
| --- | --- | --- | --- |
| **C1：现有平台高价值缺口补全** | 待开工 | 1. 小红书实况图（Live Photo）落盘与 `artifacts` 登记（`xiaohongshu_probe.ts` 已解析 `livePhoto` / `liveUrls`）；<br>2. B 站 UP 主投稿列表与稍后再看（`toview`），复用现有认证与 `batch` 增量机制。 | 桌面与 Android 端（如适用）回归通过，缺轨/风控如实报错。 |
| **C2：知识型新源（先实测再实现）** | 待开工 | 1. 播客引擎（小宇宙 + 通用 RSS），原生打通 Watchlist、外置转写、FTS5 与 MCP `read`；<br>2. 微信公众号文章归档（正文、配图、内嵌音视频入库 `metadata.json` 与 FTS5）。 | 实测结论先写入 `verified-facts.md`，不依赖破解 DRM。 |
| **C3：Markdown 知识库导出 + 公开样本契约巡检** | 待开工 | 支持将小红书/公众号图文或 B 站字幕+章节导出为相对路径干净的 Markdown Bundle（适配 Obsidian / Notion）；新增隔离环境公开免登录样本巡检脚本 `tools/contract_smoke.ts`。 | 导出目录离线可读无死链；巡检脚本不读用户凭据。 |

---

## 明确不做

- 不内置大模型内容总结、不打包 Whisper 模型、不引入重型向量数据库；
- 不破解 Widevine 等 DRM，不读取日常浏览器 cookie；
- 不强磕高风控低收益入口（如抖音合集/主页、微信视频号、已实测封死的酷我歌单）；
- 不引入 Electron / AndroidX / OkHttp / Capacitor 等重型运行时依赖。
