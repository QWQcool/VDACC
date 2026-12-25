# VDACC 移动端（Android）

同一个 APK 内置两种模式，右下角按钮切换：

| 模式 | 说明 | 文件位置 |
|---|---|---|
| **本地引擎**（默认） | `web/vue` 产物 + `local-api.js` + TS 引擎 bundle 跑在 WebView，下载与合并都在手机上完成 | 手机 `Download/VDACC`（或自选 SAF 目录） |
| **连电脑** | 加载电脑局域网服务 `http://<IP>:8765/?token=...`，解析、队列与下载都在电脑上执行 | 电脑输出目录 |

本地引擎已支持抖音短视频与普通图文、小红书图文/实况图/视频/笔记正文、B 站（分 P / 收藏夹/合集/UP 主投稿与稍后再看 / 弹幕 / 多轨多格式字幕 / DASH 本地封装合并）、网易云 / QQ / 酷我 / 酷狗（含跨平台搜索、专辑与歌单分页、网易云纯歌词与翻译歌词）、系统分享直达解析、完成通知、自选目录与端上登录。

## 构建与自检

构建分两步：**先重新打包引擎和前端资源，再构建 APK**。改了 `ts/src/core/*`、`mobile/android/engine/*` 或 `web/vue/*` 后，必须重新运行打包脚本同步 `app/src/main/assets/`。

```powershell
# 1) 打包引擎与 UI 资源并跑离线自检
cd mobile/android/engine
bun build.mjs
bun build-ui.mjs
bun selftest.mjs

# 2) 构建 APK（需 JDK 17、Gradle 8.7、Android SDK 34）
# mobile/android/local.properties 写正斜杠：sdk.dir=C:/tools/android-sdk
gradle -p mobile/android assembleDebug
gradle -p mobile/android assemblePreview   # 待测试版本（独立包名 com.vdacc.app.testing，可与正式版并存）
gradle -p mobile/android assembleRelease   # 需要 keystore.properties，模板见 keystore.properties.example
```

> 若网络环境无法直连 Maven Central，可通过 `-I <mirror-init>.gradle` 切换镜像仓库；`keystore/` 与 `keystore.properties` 均已加入 `.gitignore`，请自行妥善备份。

## 连电脑与 USB 联调

```bash
# 电脑端启动局域网服务（公共网络勿开）
bun ts/src/server.ts --port 8765 --token <token> --lan
```

USB 反向代理调试（无需同一 Wi-Fi）：

```bash
adb reverse tcp:8765 tcp:8765
adb shell am start -n com.vdacc.app/.MainActivity -e url "http://127.0.0.1:8765/?token=<token>"
```

## 桥接架构与硬约束

```
app/src/main/java/com/vdacc/app/
├─ MainActivity.java       双模式壳（本地引擎 / 连电脑）
├─ LoginActivity.kt        端上独立 WebView 登录
├─ service/                前台下载服务（DownloadService）与通知（Notify）
└─ bridge/                 @JavascriptInterface：Bridge / Fs / Http / Transfer / Media / Auth / Open / OutDir / Paths
```

两条开发红线：

1. **两段式写盘**：下载先写私有目录 `files/staging/<name>.part`，完成后再通过 `fs.publish` 发布到 MediaStore `Download/VDACC` 或 SAF 目录（MediaStore 不支持按偏移续写）。
2. **桥接来源与凭据隔离**：`Bridge` 只接受 `file:///android_asset/` 本地页面调用，远程连电脑页面一律拒绝；登录 Cookie 只保存在原生层按域名白名单注入，不暴露给 JS（`auth.uin` 仅返回数字账号）。

## 明确不做

- 不在手机端内置 ffmpeg 或 yt-dlp（HLS 与长尾站点归桌面端处理）；
- 不引入 Capacitor / AndroidX 重壳；
- HarmonyOS NEXT（HAP）待具备开发者账号与签名条件后再评估。
