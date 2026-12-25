# AGENTS.md —— 协作者与 AI 红线

多平台中文媒体采集与本地素材库内核（抖音 / 小红书 / B 站 / 网易云 / QQ / 酷我 / 酷狗原生实现；其余站点由默认关闭的 `yt-dlp` 兜底），提供 CLI、Vue 3 Web、stdio/HTTP MCP（`ts/src/mcp.ts` + `/mcp`，13 工具 + Resources）与 Android 独立端。

> 动手改平台逻辑前先读 [docs/verified-facts.md](docs/verified-facts.md)（实测事实表）；使用、构建与发版见 [README.md](README.md)、[mobile/android/README.md](mobile/android/README.md)、[docs/RELEASE.md](docs/RELEASE.md)。

## 一、不可违背的红线

1. **边界与定位**：只做「可靠采集、结构化元数据、可核验 `artifacts` 与本地持久档案/FTS5 检索」，**不做**内置 AI 内容解读；不提议第三方 GUI；只按用户合法登录态访问平台放行档位，不宣称破解 Widevine 等 DRM。
2. **抖音签名与风控**：`aweme/detail` 门是 `x-secsdk-web-signature = md5(uifid_timestamp_SALT_query)`，**免登录但 `ttwid + uifid` 缺一不可**且需带 `aid=6383`。Argus 会概率性返回 403 或 200+空 body，单次失败先重试再定性；不删原生抖音引擎换官方 yt-dlp。
3. **抖音商城抓包**：固定由 `node` 子进程运行 `ts/src/shop/crawl.cjs`（Bun 下 Playwright `connectOverCDP` 超时），必须带 `--disable-blink-features=AutomationControlled`；详情长图取自 DOM（过滤分隔条），不依赖登录态。
4. **凭据隔离与测试隔离**：严禁读取用户日常浏览器 cookie（文件锁 + App-Bound Encryption 无解）；只通过本工具独立 `profile` 写 `%LOCALAPPDATA%\vdl\auth\`，永不入库或打印值。**运行测试/冒烟必须将 `LOCALAPPDATA`、`VDL_AUTH_DIR`、`VDL_STORE`、`VDL_BATCH_STORE`、`VDL_PRESETS_FILE` 重定向到临时目录，且不要固定全局 `VDL_ARCHIVE`**（防止跨用例污染及误删真实凭据）。
5. **不做视觉/手感测试**：禁止将截图像素对比、暗色巡览、首屏耗时、帧率等作为用例或发布门槛；只写能证明「功能是否损坏」的功能测试。
6. **本地服务与 MCP 安全**：
   - `ts/src/server.ts` 默认仅绑 `127.0.0.1`（`--lan` 仅限内网），`/api/*` 与 `/mcp` 校验 token 与同源 `Origin`，文件访问必须经 `jailedPath` 锁死输出目录，`/api/stream` 仅代理白名单域名，`PATCH /api/settings` 禁止远程改写外置转写命令；
   - `ts/src/mcp.ts` 的 `stdout` 只能输出行分隔 JSON-RPC，所有日志走 `stderr`；工具级失败返回 `result.isError`，不用 JSON-RPC protocol error。

## 二、核心工程约定

- **路由与契约**：路由顺序固定「专用引擎（抖音裸 ID 最前）→ L2 直链/m3u8（`sniff`）→ 可选 `yt-dlp`」；对外契约统一定义在 `ts/src/core/types.ts`（`schema=2`）与 `ts/src/core/errors.ts`，业务逻辑只放 `ts/src/engines/` 与 `ts/src/core/`，各入口不私拼字段名。
- **状态隔离与路径**：代码不写绝对路径；请求/任务状态走 `core/operation.ts` 与 `core/dest.ts` 预留，不引入全局可变状态；B 站 Cookie 必须按域名且未过期过滤；未实测的行为不要写成结论。
- **桌面 / Android 共用约束**：被 `mobile/android/engine/` 引用的共享模块（`core/naming.ts`、`core/bili_options.ts`、`core/types.ts`、`engines/*_probe.ts`、`engines/bilibili_collection_core.ts`、`engines/music_search.ts` 等）严禁引入 `node:fs` 或 `bun:sqlite`；改动共享模块或 `web/vue/` 后必须重跑 `bun mobile/android/engine/build.mjs`、`build-ui.mjs` 与 `selftest.mjs`。
- **冻结与构建**：`legacy/python/` 已冻结只作参考，新能力一律加在 `ts/`；独立包只能由 `tools/build_skill_ts.py` 或 `bun run build:mcp` 组装；网页新增静态资源同步 `ts/src/web_assets.ts`；`scripts/setup.ps1` 须保持 UTF-8 with BOM；中文注释写清「为什么」；提交前确认 diff 无凭据、密钥或本机绝对路径。

## 三、环境与验收

```powershell
# 新机/恢复快照一键准备环境（Bun / ffmpeg / 依赖 / doctor）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup.ps1

# 验收（缺一不可）
bun test ts/tests
bun mobile/android/engine/selftest.mjs
```
