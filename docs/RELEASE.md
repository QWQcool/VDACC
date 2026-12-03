# Windows 独立包发布

从仓库根目录执行。构建机需要 Bun、Python 和 Node.js。CI 在 Windows 上使用 Bun 1.4.4、Python 3.12。使用中的旧版 exe 可能被 Windows 锁定，更新前请先断开宿主，等任务完成后用该版 `vdacc-mcp.exe --stop` 停止空闲后台。

## 1. 同步版本并验证

同步根 `package.json`、`ts/package.json`、`ts/src/server.ts` 的 health 版本和 `ts/tests/server.test.ts` 的断言。更新日志写入 `docs/CHANGELOG.md`。升版时先复核体积变化，再刷新并提交 `docs/release-baseline.json`，版本一致性用例会检查它。

在单独的 PowerShell 窗口运行。测试会操作临时登录状态和任务库。

```powershell
Push-Location ts
bun install --frozen-lockfile
Pop-Location

$testRoot = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ([guid]::NewGuid().ToString()))
$env:LOCALAPPDATA = $testRoot.FullName
$env:VDL_AUTH_DIR = Join-Path $testRoot.FullName 'auth'
$env:VDL_STORE = Join-Path $testRoot.FullName 'jobs.json'
Remove-Item Env:VDACC_BASE_URL, Env:VDACC_TOKEN -ErrorAction SilentlyContinue

# 仅升版或有意调整基线时执行，并检查 git diff
node tools/release_baseline.cjs --update

bun test ts/tests
node tools/release_baseline.cjs
```

基线命令会重新编译、打包、核验两个 ZIP 并做离线功能检查。正常检查按包比较 ZIP 与有效文件总大小，两者各自漂移 ≥10% 提示，≥25% 失败。单文件漂移 ≥20% 提示，缺文件失败。`--update` 通过完整性与功能检查后写入新基线，复核变动原因时对照上次提交。

推送到 main、面向 main 的 PR 和手动触发都会在 Windows CI 上执行单测和正常基线检查。发布前查看对应提交的 Actions 结果，记录跳过的用例及原因。

## 2. 单独构建或复查

```powershell
# 精简 CLI，保留旧命令与包名
python tools/build_skill_ts.py --zip

# MCP，等价于 python tools/build_skill_ts.py --target mcp --zip
bun run build:mcp

# 同时生成两包
python tools/build_skill_ts.py --target all --zip

# 核验 ZIP 和同目录的 .zip.sha256，也可传解压目录
python tools/verify_skill_ts.py dist/video-acquire-ts.zip dist/vdacc-mcp.zip

# 仅对可信产物执行包内程序
python tools/verify_skill_ts.py --smoke dist/video-acquire-ts.zip dist/vdacc-mcp.zip
```

每个 ZIP 包含同名目录、exe、`README.txt`、记录版本与文件摘要的 `manifest.json` 和覆盖清单及有效文件的 `SHA256SUMS`。外部 `.zip.sha256` 供下载后比对，可用 `Get-FileHash -Algorithm SHA256` 计算。构建 MCP 时也会同步 `dist/vdacc-mcp.exe`，兼容原有本地宿主配置。

| 发布附件 | 入口与依赖 |
|---|---|
| `video-acquire-ts.zip` 与 `video-acquire-ts.zip.sha256` | `vdl.exe` 支持抖音视频、B站和网易云的 `probe`、`get`，参数见包内说明 |
| `vdacc-mcp.zip` 与 `vdacc-mcp.zip.sha256` | 宿主用 stdio 启动 `vdacc-mcp.exe`，参数留空。另开终端加 `--open` 进入共享网页，`--stop` 停止空闲自动后台 |

两包内含运行时。B站音视频合并等功能依赖 PATH 中的 ffmpeg。MCP 的通用站点需要另装并启用 yt-dlp。网页提供支持站点的 HTTP 扫码登录。商城和依赖浏览器外置脚本的登录请通过源码服务使用，准备 Node.js、playwright-core 与 Edge。

## 3. 确认验证范围并发布

离线检查解压 ZIP，在临时用户目录、独立凭据和任务库下运行，Windows 的 PATH 仅指向 System32。CLI 检查未知网址的退出码和结构化错误。MCP 检查握手版本、工具枚举、`jobs` 空队列和内嵌首页与 JS/CSS 响应。随后从本机 HTTP 服务获取 32 KiB 测试数据，对照 `artifacts` 验证状态、字节数、路径和落盘内容，最后调用 `--stop` 清理。干净机器、跨宿主共享、真实站点下载、会员档位与 Android 真机需分别记录实际验证范围。Android 打包见 [Android 说明](../mobile/android/README.md)。

在确认发布的提交上创建 `vX.Y.Z` 标签。Release 摘录该版本更新日志，附上同一次构建的两个 ZIP 和两个对应摘要。CI 负责校验，标签和附件由维护者发布。已发布版本出现问题时保留旧标签，另发补丁版本并注明影响范围与升级方法。
