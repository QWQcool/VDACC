# VDACC

多平台媒体采集与下载内核，提供 **命令行（CLI）**、**本地 Web 界面**、**stdio / Streamable HTTP MCP** 与 **Android 独立端**。主线使用 TypeScript（Bun 1.4.4+），为人和 AI Agent 提供可核验的 `artifacts` 交付清单、SQLite 持久下载档案与本地知识素材库（FTS5 检索 / Markdown Bundle 导出）。

![Web 界面](docs/design/screenshots/vdl-web-v2.png)

## 支持能力

| 类型 | 支持范围 |
|---|---|
| **短视频 / 图文 / 电商** | 抖音短视频与普通图文（纯 HTTP，支持选图、续传与可选配乐）；小红书图文 / 实况图（Live Photo，`format_id=live` 可单取实况视频）/ 视频 / 笔记正文与元数据（支持 `format_id=note` 零媒体流量单取正文）；抖音商城（主图视频 + 商品图 + 详情长图，支持选图与逐张续传） |
| **长视频** | B 站视频 / 分 P / 番剧（最高 4K、Hi-Res FLAC / 杜比音轨、同 P 多轨多格式字幕 `srt/txt/json`、XML/ASS 弹幕、章节封装、收藏夹/合集/UP 主投稿/稍后再看列表） |
| **音乐** | 网易云 / QQ 音乐 / 酷我 / 酷狗（跨平台关键词搜索、专辑与歌单分页、歌词与翻译歌词单独下载、严格音质核对） |
| **知识与长文** | 播客（小宇宙单集/节目主页 + 通用 RSS 2.0 / Atom，自动落盘 Shownotes 与 `metadata.json`，打通 Watchlist、外置转写与 FTS5）；微信公众号文章归档（正文、配图、`metadata.json` 与可选内嵌音视频，支持 `format_id=note` 单取文本） |
| **直链与通用兜底** | L2 直链与 m3u8 嗅探；其余站点由可选组件 `yt-dlp` 兜底（默认关闭，安装时校验 SHA256） |
| **交付与调度** | `artifacts` 统一交付清单、`metadata.json` 统一元数据、`ts-archive.sqlite` 持久档案与 FTS5 本地素材库检索、按时间段/章节切片与关键帧提取（`clip`）、双语字幕合并（SRT/ASS）、Markdown Bundle 知识库导出（适配 Obsidian / Notion）、Watchlist 关注清单与增量同步、可选外置转写 CLI 钩子（默认关闭）、下载预设与安全子目录/文件名模板、统一批量与 `--only-new` 增量同步、断点续传、限速与 1–4 并发 |

## 快速开始

### 1. 环境准备（Windows）

仓库仅包含源码，运行前在根目录执行一次环境准备脚本（自动安装用户目录版 Bun 1.4.4、ffmpeg、Python 3.12，不依赖 winget，并执行 `bun install` 与 `doctor`）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup.ps1
```

安装完成后**重新打开终端**（旧窗口不会刷新 PATH）。只检查不安装可加 `-SkipInstall`；需要运行归档 Python 版加 `-WithLegacy`。

### 1b. 环境准备（macOS / Linux）

```bash
bash scripts/setup.sh
```

脚本会检测或安装 Bun 1.4.4、检查 `ffmpeg`（macOS 有 Homebrew 时自动安装，Linux 打印对应包管理器命令）、安装 `ts/` 依赖并运行 `doctor`。只检查不安装可加 `--skip-install`。

### 2. 登录凭据（可选）

游客档免登录即可使用；获取 B 站 1080P+/4K/字幕/弹幕、网易云无损或 QQ 音乐会员档时按需登录（凭据仅存 Windows `%LOCALAPPDATA%\vdl\auth\` 或 macOS/Linux `~/.local/share/vdl/auth/`，不读取日常浏览器 cookie）：

```bash
bun ts/src/cli.ts auth bilibili --qr          # B 站免浏览器扫码登录
bun ts/src/cli.ts auth <bilibili|netease|qq>  # 独立 Edge 登录
bun ts/src/cli.ts auth <site> --status        # 在线校验登录态
```

### 3. 启动 Web 界面

双击根目录 `VDACC.bat` 启动共享桌面服务并自动打开浏览器，或手动运行：

```bash
bun ts/src/server.ts --port 8765 --token <token>
bun ts/src/server.ts --port 8765 --token <token> --lan  # 局域网模式（公网勿开）
```

> 服务默认只监听 `127.0.0.1` 并校验 token 与同源 `Origin`，请使用启动时打印的带 `?token=` 地址访问。
> 桌面端内置「素材库」（FTS5 全文检索、原文/时间轴阅读器、一键 `±5s` 切片与关键帧、双语字幕合并、导出 Markdown）、「关注清单」（Watchlist 增量同步）与批量链接入口。

## 命令行（CLI）

```bash
# 解析与下载
bun ts/src/cli.ts probe "<url>" --json
bun ts/src/cli.ts get "<url>" -o 下载 --limit 2M --cover --subs --danmaku --chapters

# B 站单取多轨多格式字幕（无需 ffmpeg）
bun ts/src/cli.ts probe "BV15E411p7Da?p=2" --inspect-only --json
bun ts/src/cli.ts get "BV15E411p7Da?p=2" --format subtitle --sub-lang zh-CN,en-US --sub-format srt,txt,json --json

# 统一批量与增量同步（--only-new 仅预览/下载档案中尚未落盘的新增条目；--force 忽略档案复用）
bun ts/src/cli.ts batch "https://www.bilibili.com/video/BV15E411p7Da/" --parts 1-3 --format subtitle --sub-lang zh-CN,en-US --sub-format srt,json --json
bun ts/src/cli.ts batch "<B站收藏夹/合集/UP主投稿/稍后再看或歌单链接>" --only-new --preview --json

# 音乐搜索与单独取歌词
bun ts/src/cli.ts search "晴天 live" --page 1 --page-size 5 --json
bun ts/src/cli.ts get "<网易云歌曲链接>" --lyrics --lyrics-translate

# 下载预设、统一 metadata.json、外置转写（需在本机 config.json 开启 transcribe）与本地素材库检索
bun ts/src/cli.ts presets list --json
bun ts/src/cli.ts get "<url>" --preset bili-subs --metadata --dir-template "{year}/{platform}/{author}"
bun ts/src/cli.ts get "<无字幕视频链接>" --transcribe --transcribe-lang zh --sub-format srt,txt,json
bun ts/src/cli.ts library "关键词" --platform bilibili --kind subtitle --json
bun ts/src/cli.ts clip "<source_id>" --mode clip --start 00:05 --end 00:15 --pad-ms 5000 -o 下载 --json
bun ts/src/cli.ts watch add "<收藏夹或歌单链接>" --name "常追清单" --preset bili-subs --interval 60
bun ts/src/cli.ts sync --preview --json
bun ts/src/cli.ts bilingual "<source_id>" --platform bilibili --formats srt,ass -o 下载 --json
bun ts/src/cli.ts export "<source_id>" --platform xiaohongshu --style obsidian -o 下载 --json
bun tools/contract_smoke.ts --dry-run --json

# 抖音商城选图与环境自检
bun ts/src/cli.ts get "<商城分享链>" --images 1,3 --detail-images 2
bun ts/src/cli.ts doctor
```

## 给 Agent 用（stdio / Streamable HTTP MCP）

`ts/src/mcp.ts` 通过行分隔 JSON-RPC 提供 **13 个工具**（并支持 MCP Resources `vdacc://artifact/...` 与本地服务 Streamable HTTP `/mcp` 端点，复用 `Authorization: Bearer <token>` / `X-VDL-Token` 与同源 `Origin` 校验）：

| 工具 | 作用 |
|---|---|
| `search` | 并行搜索网易云 / QQ / 酷我 / 酷狗，返回可解析链接 |
| `probe` | 只读解析链接、分 P、画质/音质档位与字幕轨 |
| `get` | 执行下载（支持 `preset` / `dir_template` / `file_template` / `metadata` / `transcribe`），`wait_ms` 内完成直接返回 `artifacts` 路径，否则返回 `job_id` |
| `album` | 分页列出专辑、歌单、播客（小宇宙节目主页 / RSS）、B 站收藏夹 / 合集 / UP 主投稿 / 稍后再看（含 `hasMore` / `nextOffset`） |
| `jobs` | 查询最近任务或单项状态、取消任务、按原选项或单张失败图片重试 |
| `batch` | 多链接、分 P 范围与列表的预览、分段入队、`only_new` 增量同步、续查、取消及按缺件重试 |
| `read` | 分页读取授权输出目录内已登记的字幕、歌词、弹幕、笔记正文与结构化 `metadata.json`（禁止任意路径） |
| `presets` | 列出、查看、保存或删除内置与自定义下载预设（与 CLI / Web 共用） |
| `library` | 基于 `ts-archive.sqlite` + SQLite FTS5 检索本地已落盘素材（关键词/平台/作者/类型/时间），返回摘要与可直接传给 `read` 的 `readRef` |
| `clip` | 对授权输出目录内已登记的音视频按时间段或章节切片、抽帧或生成关键帧拼图（禁止任意路径） |
| `watchlist` | 管理 Watchlist 关注清单（收藏夹/合集/UP 主投稿/播客/歌单/专辑/多 P）并执行增量检查或同步（全部最新时返回 `upToDate: true`） |
| `bilingual` | 将同一条目两轨不同语言字幕（SRT/JSON）按时间轴对齐合并导出双语 SRT / ASS（禁止任意路径） |
| `export_markdown` | 将已登记图文、播客或 B 站字幕+章节导出为相对路径干净的 Markdown Bundle（适配 Obsidian / Notion，禁止任意路径） |

桌面 Web 与 MCP 默认自动共享同一份本地后台与任务历史：提交任务的 Agent 退出后，后台继续执行，其他客户端可凭 `job_id` / `batch_id` 接手；空闲约 10 分钟自动退出，也可运行 `bun ts/src/mcp.ts --stop` 立即停止。如需显式指定后台，设置 `VDACC_BASE_URL` 与 `VDACC_TOKEN`。

MCP 宿主配置示例（Claude Desktop / Claude Code / Codex 等）：

```json
{
  "mcpServers": {
    "vdacc": { "command": "bun", "args": ["C:/path/to/VDACC/ts/src/mcp.ts"] }
  }
}
```

Streamable HTTP MCP 与 Resources：桌面服务启动后同时暴露 `http://127.0.0.1:<port>/mcp`（需携带 `Authorization: Bearer <token>` 或 `X-VDL-Token` 并通过同源 `Origin` 校验），可通过 `vdacc://artifact/{platform}/{sourceId}/{cid}/{kind}/{ext}{?lang}` 安全读取授权输出目录内的已登记文本产物。

## 独立包、Android 与扩展

- **Windows 独立包**：可在 GitHub Releases 下载预构建的 `vdacc-mcp.zip`（含内置 Web，`vdacc-mcp.exe`）与 `video-acquire-ts.zip`（精简 CLI，`vdl.exe`），或本地执行 `python tools/build_skill_ts.py --target all --zip` 生成（附 `manifest.json` 与 `SHA256SUMS`）。抖音商城抓取依赖 Node + `playwright-core` + 系统 Edge，请通过源码服务使用。
- **Android 端**：支持「本地引擎」与「连电脑」双模式（同步支持小红书实况图、B 站 UP 主投稿与稍后再看，并通过 Android 17 真机回归），可在 GitHub Releases 下载正式签名 `vdacc-android-4.7.0.apk`，构建与签名见 [mobile/android/README.md](mobile/android/README.md)。
- **浏览器右键扩展**：将当前页面链接一键发往本机服务，见 [integrations/chrome-extension/README.md](integrations/chrome-extension/README.md)。

## 开发与验证

```bash
bun test ts/tests                                       # 全量离线单测
bun mobile/android/engine/selftest.mjs                  # Android 共享引擎离线自检
bun run smoke:contract --dry-run --json                 # 公开免登录样本契约巡检（隔离环境，去掉 --dry-run 执行实时探测）
node tools/accept_regression_ui.cjs                     # Web 界面回归（隔离目录 + Edge）
python tools/verify_skill_ts.py dist/vdacc-mcp.zip      # 核验独立包 SHA256
```

## 文档导航

- 协作红线与工程约定：[AGENTS.md](AGENTS.md)
- 后续开发路线：[docs/ROADMAP.md](docs/ROADMAP.md)
- 平台实测事实表：[docs/verified-facts.md](docs/verified-facts.md)
- 版本变更记录：[docs/CHANGELOG.md](docs/CHANGELOG.md)
- 独立包发布流程：[docs/RELEASE.md](docs/RELEASE.md)
- Python 归档版：`legacy/python/`（已冻结，不再演进，仅作参考）

## 许可证

代码以 **Apache-2.0** 发布，见 [LICENSE](LICENSE)。角色美术（`web/assets/`）与第三方组件说明见 [NOTICE](NOTICE) 与 [THIRD_PARTY.md](THIRD_PARTY.md)。
