# 已验证的事实（从 AGENTS.md 下沉）

> 2026-11-23 从 `AGENTS.md` §二 整体平移过来（**内容未改写**）。
> 为什么拆：这张表已经有 40 多行、十几 KB，和「红线」混在一起时，
> 每次读上下文都要先把整张表吞一遍；而红线只需要一眼看完。
>
> **这是唯一的事实来源**：表中写着「未验证」的，就是没验过，不要当成结论用。
> 新增事实请加在这里（红线级别的才回写 `AGENTS.md` §二）。

## 2026-12-03 · 4.2 第三、四阶段在线实测

复用同一临时隔离环境中的 B 站登录态与真实本地 HTTP 服务（`concurrency=2`），通过两个独立 `stdio` MCP 客户端接入实测 [TED 语言学习合集](https://www.bilibili.com/video/BV15E411p7Da/)（45 个分 P）及编译产物握手：

- **MCP 编译版握手**：`bun build ts/src/mcp.ts --compile` 产出的独立可执行文件完成 `initialize` 与 `tools/list`，退出码 0，暴露全部 7 个工具（`search`、`probe`、`get`、`album`、`jobs`、`batch`、`read`）。
- **统一批量预览与分段提交（客户端 1）**：`batch(action="preview", offset=0, limit=20)` 返回 `total=45`、`hasMore=true`、`nextOffset=20`（P1 CID `370690024`、P2 CID `364757093`）；`batch(action="submit", part_range="1-3", format_id="subtitle", sub_langs=["zh-CN", "en-US"], sub_formats=["srt", "json"], window_size=2, wait_ms=60000)` 完成后 `counts.done=3/3`，输出目录仅生成 12 份字幕文件（0 个音视频文件）。
- **跨端续查与受限文本读取（客户端 2）**：第二个独立客户端 `batch(action="get")` 读回一致进度；`read(batch_id, item_index=1)` 未指定语言/格式时返回 `ambiguous_artifact` 与 4 条候选；指定 `zh-CN`/`json` 分页读取前 5 条返回 `total=74`、`hasMore=true`、`nextCursor=5`（首条 `6660-10830` ms、`cid=370690024`）；指定 `en-US`/`srt` 分页读取前 3 条返回 `total=74`（首条 `from_ms=6910`）；直接传任意 `path` 被 `bad_input` 拒绝。
- **跨端缺件回补**：删除 P1 的 `en-US.srt` 后由客户端 2 触发 `batch(action="retry", mode="missing", wait_ms=30000)`，返回 `retried=1`、`status=done`，`en-US.srt` 重新落盘，P1 其余 3 份文件的 `mtimeMs` 保持不变。

## 2026-12-03 · 4.2 第二阶段在线实测

复用同一临时隔离环境中的 B 站登录态与 `BV15E411p7Da/?p=1`（CID `370690024`），开启独立持久档案库后连续四次执行 `--format subtitle --sub-lang zh-CN,en-US --sub-format srt,json --json`：

- **首次全量**：`ok=true`、`skipped=false`，4 份文件落盘且 `artifacts` 均为 `status=saved`、`skipped` 未置位（`zh-CN` 分别 6,851 / 16,115 字节，`en-US` 分别 6,792 / 16,049 字节，输出目录 0 个音视频文件）。
- **单件缺损补齐**：删除 `en-US.srt` 后重复执行，返回 `ok=true`、`skipped=false`，仅重新生成 `en-US.srt`（74 条、6,792 字节，与 `en-US.json` 的 `count=74` 一致）；其余 3 份文件的 `artifacts` 均标记 `skipped=true` 且文件修改时间戳与首次逐 tick 一致。
- **全齐复用**：完整保留全部文件再次执行，返回 `ok=true`、`skipped=true`，4 项 `artifacts` 均为 `skipped=true`，4 份文件时间戳全部保持不变。
- **`--force` 强制重拉**：追加 `--force` 执行，返回 `ok=true`、`skipped=false`，4 项 `artifacts` 均重新落盘（无 `skipped=true`）且 4 份文件时间戳全部更新。

## 2026-12-03 · 4.2 第一阶段在线实测

在临时隔离环境扫码登录 B 站后，复核 [TED 语言学习合集](https://www.bilibili.com/video/BV15E411p7Da/)（本次仍为 45 个分 P）：P1（CID `370690024`）与 P2（CID `364757093`）均列出 `zh-CN`、`en-US`、`ai-zh` 三条轨道。

- **CLI P1 多选语言与多格式**：指定 `--format subtitle --sub-lang zh-CN,en-US --sub-format srt,txt,json`，返回 `ok=true`，`artifacts` 共 6 项均 `status=saved`（无警告，输出目录 0 个音视频文件）。`zh-CN` 与 `en-US` 均验证 SRT 条数、TXT 行数与 JSON `count` 一致（各 74 条，`schema=1`、`cid=370690024`、`ai=false`，首条毫秒起止分别为 `6660-10830` 与 `6910-10830`；`zh-CN` 分别 6,851 / 4,345 / 16,115 字节，`en-US` 分别 6,792 / 4,286 / 16,049 字节）。
- **CLI P2 方案 A 部分缺轨**：指定 `--format subtitle --sub-lang zh-CN,en-US,fr-FR --sub-format srt,json`，返回 `ok=true`，`artifacts` 为 4 项 `saved`（`zh-CN`、`en-US` 各 374 条，CID `364757093`，首条毫秒 `12910-14110`；`zh-CN` 28,069 / 74,211 字节，`en-US` 27,864 / 74,043 字节）加 2 项 `missing`（`fr-FR` 的 `srt`/`json`，`code=language_unavailable`），`warnings` 明确列出缺失轨 `fr-FR` 及可用轨道列表且未静默退回 `ai-zh`（全目录合计 10 份字幕文件、0 个音视频文件）。
- **HTTP 队列与多轨历史复用**：向常驻共享服务 `POST /api/jobs` 提交 P1 的 `zh-CN`/`en-US` × `srt`/`txt`/`json` 纯字幕任务，完成态 `done`（`subtitles=6`、`artifacts=6` 全 `saved`、`srtCid=370690024`、`srtLang=zh-CN`）；同参数再次提交 `created=0` 并命中 `reused` 复用原任务。

## 2026-12-03 · 4.1 实测

[TED 语言学习合集](https://www.bilibili.com/video/BV15E411p7Da/) 本次返回 45 个分 P。匿名播放器提示登录，扫码后前两集均有三条轨道。逐份核对 CID、语言、条数、每条正文及毫秒起止时间，六份 SRT 共 1354 条与平台返回一致。仅取字幕期间未请求播放流。Web 实测从 P2 进入，批量选英文、单独把 P1 改为中文，最终取得 P1 中文和 P2 英文。

| 分 P | CID | 人工中文 zh-CN | 人工英文 en-US | AI 中文 ai-zh |
|---|---:|---:|---:|---:|
| [谁决定词典的内容](https://www.bilibili.com/video/BV15E411p7Da/?p=1) | 370690024 | 74 | 74 | 78 |
| [如何赢得辩论](https://www.bilibili.com/video/BV15E411p7Da/?p=2) | 364757093 | 374 | 374 | 380 |

从 Windows 独立包解压 CLI 和 MCP，在 PATH 中没有 ffmpeg 的环境下分别取 P1 英文、P2 中文，文件与上表对应 SRT 逐字节一致。指定缺失的 `fr-FR` 返回 `language_unavailable`。另测 P1 音频附带中文字幕，ffprobe 确认音频文件仅含 AAC，字幕与单独下载一致。

[分段章节操作指南](https://www.bilibili.com/video/BV1d8411e7LV/) 首次封装和重复封装后，ffprobe 均读回 H.264、AAC 和七个章节，每段标题及起止时间与平台一致。

四个音乐目录均实测匿名搜索和第二页。候选链接可以交给对应引擎，登录和权益仍影响可用档位。网易云样本 3396657990 在 Edge 中可预览。

## 2026-12-03 · 4.0 交付复核

- 两个独立 Windows MCP 进程同时启动。传输期间强制结束提交端，另一端和 Edge 仍能查询同一任务。另一端取消、重试后，落盘文件与本机 HTTP 样本逐字节一致。停止空闲后台后，原客户端下一次调用能重新启动后台并读回清单。
- 从两个 ZIP 解压，在临时用户目录、PATH 仅含系统目录的环境下，CLI 和 MCP 均取回网易云 451703096 的原词和译词，分别为 5890 和 4083 字节。使用可用的 ffmpeg 再取 B 站 P2，清单记录视频、封面和缺失字幕。此验证使用同一台 Windows 机器。

## 2026-12-03 · 3.9 匿名下载复核

- B 站分享短链 `b23.tv/8l02K1k` 指向 `BV1jcXxBAECe`。另一个稿件 `BV1SknF6KE5g` 的 P1、P2 分别对应 CID 42888006782、42888069708。两份文件均含 H.264 和 AAC，时长分别约 228 秒和 224 秒。此次两 P 的字幕列表均为空，记为 `no_tracks`。真人字幕语言和正文仍需可返回轨道的样本复核。
- 网易云曲目 28606052 在本次匿名请求中明确指定 `lossless` 返回 `no_stream`。默认下载返回 `exhigh`，ffprobe 读到 MP3、320000 bit/s。档位随曲目和账号变化。

**2026-12-03 · 通用 MCP 联调**（开发分支，临时用户目录，匿名）

- 两个客户端显式连接同一个常驻服务。源码客户端提交网易云 `451703096` 的纯歌词任务后退出，编译版客户端按 ID 读到两份非空歌词文件。同一首歌的音频探测返回 `need_login`，因此只取歌词时直接查询曲目信息和歌词。
- B 站合集 `4137556` 经 `album` 取到两页不同条目，每页 20 条。单稿 `BV1DSnK6REdy` 经 `get` 保存 5,571,472 字节视频，字幕列表为空。结果含零条计数、原因和警告。
- 默认内嵌模式已验证编译版握手、工具枚举和空任务查询。跨进程续查验证使用上面的常驻服务配置。

---


| 项 | 值 |
|---|---|
| 抖音截流方案 | 可用，能拿 `normal_1080_0` 最高档，不依赖用户关闭浏览器 |
| yt-dlp 版本 | 2026.08.19（本机加载 1744 个提取器） |
| yt-dlp 的 B站支持 | 完整（BiliBili / Bangumi / Playlist / Live / Intl） |
| yt-dlp 的抖音支持 | 官方版仍 403 + 误导性 `Fresh cookies needed`；PR #17826（+56/-1）实测可修 |
| 抖音签名 | `x-secsdk-web-signature` = `md5(uifid_timestamp_SALT_query)`，纯 HTTP 可算；需 ttwid + uifid（**不需要登录 cookie**）。Argus 会概率性 403 或回 200+空 body，已加重试 |
| 网易云播放地址 | `GET /api/song/enhance/player/url?ids=[id]&br=999000` + `MUSIC_U` 直接返回 `level=lossless` 的 FLAC；**不需要 eapi/weapi 加密** |
| 网易云歌单 | `GET /api/v6/playlist/detail?id=X&n=N` 的 `n` 只截**内联曲目**（0/3/1000/5000 实测都到 `trackCount`），`trackIds` 恒为**全量**；`GET /api/playlist/track/all` 匿名已回 `code=404`，**不能用**。全量曲目 = `trackIds` + 每批 **100 条** `GET /api/song/detail/?ids=[...]`（100 实测正常），返回顺序不保证，必须按 id 还原。热度榜 `3778678` 实测 200 首 / 419–610ms / 0 缺失。`163cn.tv` 短链要跟一次跳转；落点是 `st.music.163.com`（活动页）不是内容页，无效码回 403 |
| QQ 音乐 档位（2026-11-20 实测） | 匿名/无绿钻都只放行 **`m500` 128K + `c400` 96K**；**320K / FLAC 一律 `result=104003`**（12 首样本 0 次放行），VIP-only 曲目连 128K 也全拒。**`104003` = 当前账号对该曲没有该档位权益**，不是网络错误、也不是「没登录」——判据是同一账号在别的曲目上能拿到 128K/96K（说明 `qm_keyst` 确实生效）。已把它翻成可读文案（`RESULT_HINTS`，含「需绿钻」下一步）。绿钻账号是否真能拿 320K：**未验证，不写猜测** |
| QQ 歌单 | `POST https://u.y.qq.com/cgi-bin/musicu.fcg`，`req.module='music.srfDissInfo.aiDissInfo'`、`method='uniform_get_Dissinfo'`、`param={disstid,song_begin,song_num}`，匿名可用：`req.data.dirinfo.songnum` 是总数、`title/picurl` 是标题封面，`songlist[]` 每项 `mid`（**不是 `songmid`**）/`name`/`singer[].name`。`song_num=100` 一次给整单。**旧 `fcg_ucc_getcdinfo_byids_cp` 回 `{"code":0,"subcode":4000,"msg":"check privacy error!"}`，不能用**；`getSongListDetail` 回 `500003` |
| 抖音合集 / 主页 | `aweme/v1/web/mix/aweme` 与 `aweme/post` 无签名一律 403 `Blocked by ArgusSecurityPlugin`；带现有 `x-secsdk-web-signature` 后 200，但对不存在的 `mix_id` 回 `status_code=4` + `aweme_list:null`，而 `aweme/detail` 对不存在的视频是 `status_code=0` + 无 detail —— **无法区分「合集不存在」与「还缺 a_bogus」**。`www.douyin.com/collection/<id>` 返回 JS 挑战页（`jsvmprt`），无 SSR 数据。没有真实 mix_id 前不做列表功能 |
| B站 音频单独下 | `dash.audio` 本来就是独立轨（`playurl` 同一次返回），只下音频 = 只请求 audio 轨 + `ffmpeg -c copy` 转封装 m4a。没有 ffmpeg 也能落盘（改名保留），但必须说明「未转封装」。实测 228s 视频：4,981,362 字节 / aac 48kHz 立体声 / 173kbps |
| 酷狗歌单 | `mobiles.kugou.com/api/v3/special/info?specialid=<id>&format=json` 给 `specialname`/`nickname`/`songcount`/`imgurl`（`{size}` 占位）；`…/special/song?specialid=&page=&pagesize=` 给 `data.total` + `data.info[]`。曲目字段 `hash`（32 hex）/`filename`（「歌手 - 歌名」，**没有** songname/singername）/`duration`（**秒**）。`pagesize=100` 一次给整单；不存在的 id 是 `total:0 + info:[]`（不是报错）。**专辑批量已做（2026-11-16 实测 `albumid=958909` 12 首 / 124ms）**：`album/info?albumid=` 给 `albumname`/`singername`/`imgurl`，但**它的 `songcount` 恒为 0，总数只能取 `album/song` 的 `total`**；曲目项字段与歌单项完全一致。**匿名只放行 `privilege=8 / pay_type=0` 的曲子**，付费曲 `getSongInfo` 回 `error:"需要付费"` + `url` 空 + `timeLength:0`（错误文案要带这句原话）。**CLI 批量的每条必须按平台分派引擎**——2026-11-16 修过一个 bug：酷狗批量全被交给 QQ 引擎，逐条报「识别不出 QQ 音乐 songmid」 |
| B站 Hi-Res / 杜比音轨 | `dash.flac = {display:true, audio:{id:30251, codecs:'fLaC', bandwidth}}` —— **audio 是对象**；`dash.dolby = {type:2, audio:[{id:30250, codecs:'ec-3'}]}` —— **audio 是数组**。匿名态 `flac.display` 仍为 true 但 `audio` 为空、`dolby.type=0`，**必须看有没有 audio**。取舍 FLAC > 杜比 > AAC；容器 flac/eac3 → mkv（flac-in-mp4 播放器支持差）。实测 `BV1nutz6mEgY` 415s：flac 1,434,259bps（约 71MB）、dolby 1,665,173bps |
| B站 弹幕 → ASS | `--danmaku` 同时落 `.danmaku.xml`（原文）与 `.danmaku.ass`（可直接挂播放器）。解析 `<d p="时间,模式,字号,颜色,...">文本</d>`；模式 1/2/3 滚动（`\an7\move`）、5 顶部（`\an8\pos`）、4 底部（`\an2\pos`）；**7 高级 / 8 代码弹幕跳过并计入 `danmakuSkipped`**（要执行脚本才能定位）。颜色是十进制 RGB，ASS 要写 `&HBBGGRR&`（红 0xFF0000 → `&H0000FF&`）。文本里的 `{` `}` 必须转义，换行必须压平（否则一条事件被拆成多条）。实测 1200 条 → 1190 进 ASS / 10 跳过 |
| B站 长传输健壮性 | **416** 会在「`.part` 已到文件末尾、最后一块响应被掐断」时出现，且 B站 的 416 **不带 content-range** —— 只能用探测到的总字节判断「其实已下完」，否则删 part 重下。**ECONNRESET/terminated** 在几百兆的传输里常见，续传（`.part` + Range）能接上，重试 2 次即可 |
| B站 预览 / 代理端口 | DASH 双轨：`<video>` 只有画面，音轨要单独挂一个 `<audio>` 跟随（`/api/preview` 回 `audioUrl`）。**B站 mcdn 节点是 `xxx.mcdn.bilivideo.cn:8082`**，`streamUrlAllowed` 原先拒绝所有非默认端口 → 这类地址预览恒 403；现在只额外放行 8082，其它端口仍拒。双轨**并行下载**只在未设限速时启用（限速按每条流算，并行 = 2 倍总带宽） |
| 抖音图文 | 判据是「有 `images` **且** `video.play_addr.url_list` 为空」——只看 `images` 会把带背景视频的图文误杀。4.3.1 已接管该分支：提取 `images[].url_list`（优先标准 `jpg/png/webp` 胜过 `heic`，以 `uri` 算稳定 `imageKey`）与可选 `music.play_url` 配乐，走 `core/gallery.ts` 逐张校验续传（离线单测与 Android 自检通过，待真实抖音图文样本在线复核） |
| 小红书图文 / 视频 / 正文（2026-12-06 实测） | `xiaohongshu.com/explore/<24hex>?xsec_token=...` 与 `/discovery/item/<24hex>?xsec_token=...` 纯 HTTP GET 直接返回 SSR HTML，内置 `window.__INITIAL_STATE__`（JS 字面量含裸 `undefined`，需字符级状态机替换而非全局正则，避免破坏正文）。**必须带 `xsec_token`**——裸链接无 token 会被重定向到 `/404?source=/404/sec_...`；App 分享短链（`xhslink.com`）重定向后会自带 `xsec_token`。图文 `imageList[].infoList` 中 `WB_DFT` 直链返回标准 `image/jpeg`（路径前两段 `/YYYYMMDDHHMM/<32hex>/` 会随请求轮换，`imageKey` 需基于 `fileId`/`traceId` 或去掉前缀后的素材路径）；视频 `video.media.stream.h264[].masterUrl` 支持 HTTP 206 Range 断点续传。实测图文笔记 `6ae80e1e0000000026026c70`（3 张图，选图 2 张 237,421 字节 + `note.txt` 724 字节 + `metadata.json` 1,167 字节，二次调用 `skipped=true`）与视频笔记 `6aa4db3e000000000b03471a`（`format_id=note` 零视频流量单取正文 + 720P MP4 754,746 字节逐字节一致）均端到端通过 |
| 抖音商城商品（2026-11-25 实测） | 短链 `v.douyin.com` 与短视频**共用域名**，必须跟一次 302 才知道落点是 `haohuo.jinritemai.com`。数据在 `aweme/v2/shop/promotion/pack/h5/`（带 `a_bogus` + `verifyFp`，**只能过浏览器**）；直连 `product/detail?id=` 回 `{"code":10002,"message":"用户未登录"}`；PC 版 `views/product/item2` 已下线、`ecommerce/trade/detail` 桌面 UA 回「安全风险」、`douyin.com/product` 与 `/shop/goods` 均 404。`promotion_h5.head_figure_data.media_list[]` 里：`type=video` 的 `content_list[0].url` 是 mp4 直链（实测 1,355,841 字节 / **HEVC 576×768 / 45.1s**，带 Referer 可 Range 下载），`type=image` 是主图集（4–5 张；把 `~tplv-….webp` 换成 `resize_q:1440:1440:q100` 可拿 1440 原尺寸，45KB→121KB）。**详情长图来自 DOM（2026-11-29 / 12-01 实测；旧结论「拿不到、已放弃」作废）**：`pack/detail` 恒回 200 + 空 body，但页面 `.product-big-img-list img` 里有真图——先滚到详情容器触发懒加载再收 `currentSrc`，实测 31 个 img 中约一半是 `_www750-19` 分隔条，按尺寸/材质名去重过滤。**Edge 必须带 `--disable-blink-features=AutomationControlled`**，否则只渲染骨架（容器在、图 0 张）。详情图 URL **不能套主图的 `maxImageUrl()`**：`resize:750:1194` 已是原尺寸，替换反而取不到。松果照明 `YmVNBAD1jS8` 实测主图 5 张 + 详情 15 张（2026-12-01 一次抓全，20 张均有效、无重复）。详情图**不依赖登录态**，扫码登录会触发风控，别再为详情图试登录。抓取必须 `node + playwright-core + 系统 Edge`（Bun 下 playwright 的 CDP 会超时），单次约 15–20s |
| B站 收藏夹 / 合集 | **两种入口的分页语义不同，不能用一个假设**：收藏夹（`x/v3/fav/resource/list`，`media_id=`）是服务端分页，`pn/ps` 生效、带 `has_more`、翻过末页回 `medias: null`；合集（`x/space/fav/season/list`，`season_id=`）**忽略 pn/ps**——实测 `season_id=4137556`（163 条）在 pn=1/2 × ps=5/20 下都回全量、**没有 `has_more`**，所以合集改由本地切片保证「每批 20 / 加载下一页」（一次全量响应 55 KB，可接受）。标题/UP主名在 `data.info`（`title` / `upper.name` / `media_count`）。实测：收藏夹 `3473916881`=6 条、合集 `4137556`=163 条、p9 回 3 条、p10 回空页。**「系列」(`seriesdetail?sid=`) 一律不认**——系列与合集是两套 id（都是纯数字、会撞车），把系列 id 当 `season_id` 查可能返回**另一个合集**，所以 `/api/collection` 直接回 `unsupported` |
| 酷我歌单 | **不可用**（2026-11-11 实测）：`api/www/playlist/playListInfo` 要 `csrf` 头 + `kw_token` cookie，而首页/搜索页/H5 页都**不下发 kw_token**（只有 `Hm_Iuvt_…`）；桌面 `/playlist_detail/<id>` 直接 **430**；移动 UA 的 `/h5app/playlist/<id>` 是压缩成单字母变量的 NUXT 表达式（**不 eval**）。`search.kuwo.cn/r.s?ft=playlist` 能给 `playlistid`/`name`/`songnum`（单引号 dict），但**没有曲目** |
| B站清晰度归档 | 必须按**宽度**（3840/2560/1920/1280/854）；宽银幕（1920×816、4096×1740）按高度会整体下移一档 |
| B站格式结构 | 全部是 video-only + audio-only，必须成对合并；带 cookie 才看得到 4K/1080P |
| B站扫码登录（`vdl auth bilibili --qr`，**只有 B站**） | 只需两个 GET、**不需要 cookie 也不需要浏览器**：`passport-login/web/qrcode/generate` → `{url, qrcode_key}`（32 位 hex）；`/qrcode/poll?qrcode_key=` 的**外层 `code` 恒 0，状态在内层 `data.code`**（86101 未扫码 / 86090 已扫码待确认 / 86038 已过期 / 0 成功）。**扫码是可选快路径，默认 `vdl auth <site>` 仍走 Edge**（见下一行）。**网易云扫码已试过并撤掉**：`unikey` 流程连续 `801` 后直接 `8821`（无 `802`），平台侧不放行，适配器已删除；QQ 音乐没做扫码（需 ptqrtoken）。落盘必须**同时写 `storage_state` 与 Netscape 两份**——引擎的 `cookieHeader()` 优先读 txt，只写 json 会让旧 txt 盖住新 cookie（表面「登录成功、档位没变」）；落盘后仍用 `nav` 判真，验不通标 `unverified` 而不是绿 |
| 路由顺序 | 专用引擎（抖音/网易云/QQ/酷我/酷狗/B站）→ L2 直链/m3u8（`sniff`）→ `ytdlp-generic` 兜底。抖音裸 ID 规则最宽，必须排最前；QQ/酷我/酷狗 只认域名（裸串不路由）；L2 只认媒体扩展名，不跑页面 JS |
| ffmpeg | 本机 **9.0.2-full_build**（`winget install Gyan.FFmpeg`，shim 在 `%LOCALAPPDATA%\Microsoft\WinGet\Links`，在用户 PATH）。TS 主线用 `VDL_FFMPEG` 或 PATH；legacy 的查找顺序 `venv\Scripts` → `PATH`（`legacy/python/vdl/core/env.py`）。缺失会让 B站/YouTube 变无声视频 |
| Bun | 本机 **1.4.4**。2026-11-16 复原后 winget（App Installer）整机缺失，现由 `scripts/setup.ps1` 从官方 zip 装到 **`%USERPROFILE%\.bun\bin\bun.exe`** 并写入用户 PATH（不再依赖 `%LOCALAPPDATA%\Microsoft\WinGet\Links`）。**已开着的终端不会刷新**，装完 `where bun` 报找不到属正常，新开窗口或直接探上述绝对路径即可 |
| ffmpeg（2026-11-16） | 同样由 `scripts/setup.ps1` 装到 **`%LOCALAPPDATA%\Programs\ffmpeg\bin`**（gyan.dev essentials，实测 **9.0.2**）。PATH 里没有时 `doctor` 会 fail；脚本会把它补进当前进程 PATH 再跑 doctor |
| Playwright | `playwright-core`（`package.json` 写 `^1.64.1`，`bun.lock` 实装 **1.64.1**）。**绝对不能用 Bun 跑**：它的 WebSocket 在 Bun 下握手永远不返回（同机同版本 Edge，node 正常、bun 30s 超时），而 Playwright 官方只支持 Node。所以 Edge 登录路径由 `ts/src/auth-node.mjs` 用 **node 子进程**执行（`auth.ts` 只负责 spawn + 收 JSON）。该脚本自己拉系统 Edge：`--remote-debugging-port=0` + **`--remote-allow-origins=*`**（Chromium 111+ 硬要求），读 `DevToolsActivePort`（**每次先删旧文件**，否则连到死端口 ECONNREFUSED）再 `connectOverCDP`；profile 必须用**一次性目录**（复用 `%LOCALAPPDATA%\vdl\profile` 会 `browser has been closed`）。不下载 chromium |
| venv | 2026-11-17 复原后重建：`venv\Scripts\python.exe` = **3.12.10**（`scripts/setup.ps1 -WithLegacy` 建的），已装 **playwright 1.65.2 + yt-dlp 2026.10.26**，legacy `vdl doctor` 全绿（8/8）。旧记录是 3.13.4 + 1.64.0 + 2026.8.19，版本差异由 `requirements.txt` 的 `>=` 决定 |
| Android 端架构要点 | M0 实测引擎 bundle 8.5KB（gzip 4.6KB）、minSdk 26；JS 侧 md5 必须纯 JS（`node:crypto` 是同步 API，桥是异步）；专辑/歌单批量可用（20 首/批 + `nextOffset`，已补酷狗）；QQ 登录通道仅通过 `auth.uin` 暴露账号数字（`qm_keyst` 不出原生），绿钻档位未实测；打开/预览走 `content://`。 |
| Android 构建链（2026-11-20 恢复） | JDK 17 `C:\tools\jdk-17.0.21+9`、Gradle 8.7 `C:\tools\gradle-8.7`、SDK `C:\tools\android-sdk`（platform-34 / build-tools 34 / platform-tools）。`mobile/android/local.properties` 必须写 **`sdk.dir=C:/tools/android-sdk`（正斜杠）**——反斜杠在 properties 里是转义，会变成 `C\:\\\\tools...`。**Maven Central 在本机 DNS 解析不了**（`repo.maven.apache.org` 主机不存在），Gradle 会直接 BUILD FAILED，所以要用 `-I` 挂一个把仓库 `clear()` 后换成 `maven.aliyun.com/repository/{google,public,gradle-plugin}` 的 init 脚本；`GRADLE_USER_HOME` 建议指到工作区 `.tmp`（默认 `~/.gradle` 里有过坏的 POM 缓存）。产出 `app-debug.apk` **1,054,831 字节**（minSdk 26 / target 34 / label VDACC）。 |
| 雷电模拟器（LDPlayer 14） | 装在 `D:\LDPlayer\LDPlayer14`。`ldconsole.exe launch / installapp / runapp` 可用——APK 装上并启动成功（界面正常）；但 **adb 通道打不开**：`adb devices` 为空、`ldconsole adb` 报 `device 'emulator-5554' not found`、`adb connect 127.0.0.1:2222` 回 `offline`（该端口不是 adbd）。所以端上只能靠「安装 + 启动 + 截图」验外观，解析/下载流程要等真机。 |
| CI | 2026-11-20 恢复 `push` / `pull_request` → `main` 自动触发，跑 `bun test` 与独立包基线校验（发行标签与附件仍由维护者发布）。 |
| B站 番剧 4K | API（含 wbi 签名、fnval/qn 共 20+ 组合实测）最高只给 `id=120`（4K 5978k）；`id=122`（8554k）**只在页面 SSR `playurlSSRData` 里**，yt-dlp 也是先读 SSR。我们从页面补这一档后 4K = 1.52 GB / 8731k（地址 `…-100198.m4s`） |
| B站 字幕 | 必须走 **wbi 签名的 `/x/player/wbi/v2`**（`aid`+`cid`，番剧 `ep_id`）。未签名的 `/x/player/v2` 会**概率性返回别的稿件的字幕**（实测 207s 的 MV 拿到跨度 746/1606/1337s 的无关内容；3018 行跨 10109s 也见过），这就是「下载下来的字幕全是错的」。落盘前必须校验时间轴跨度 ≈ 片长（容许 max(8s, 2%)、且不能只盖前一半），并**人工轨优先于 `ai-*`** |
| yt-dlp 的真实职责（2026-11-26 复核） | TS 主线里 **只服务「其它站点」**：`platformOf` 返回 `unsupported` 且开了 `allowGeneric` 才走 `engines/generic`。六个平台（抖音/B站/网易云/QQ/酷我/酷狗）全部原生，直链与 m3u8 走 `sniff`——**它们的代码路径里没有 yt-dlp**。组件是可选下载（`%LOCALAPPDATA%\vdl\components\yt-dlp.exe`，约 18 MB，SHA256 校验），不打进 exe；删组件只影响「其它站点」与 legacy Python，`doctor` 会从 ok 变 warn 而不是 fail。旧的 `VDL_BILI_ENGINE=ytdlp` 备选路径**已于 2026-11-26 删除**：它找的是 `%TEMP%\vdacc-ts\yt-dlp.exe`（与组件目录不是一个路径）、无用例无文档，实际一跑就报「找不到 yt-dlp」，属于假兜底 |
| 网易云歌曲链接 | 手机分享形式是 `https://music.163.com/#/song?id=…`，**id 在 hash 里**；只读 `searchParams` 会报「识别不出歌曲 ID」。专辑/歌单链接的 id 不能当歌曲 id |
| 小红书实况图 / B站 UP 主投稿与稍后再看（2026-12-25 离线验证） | 已补齐小红书 `livePhoto`/`liveUrls` 落盘与 `live_photo` artifact 登记（含 `live` 档与 `retryPicture`），以及共享 WBI 模块 `engines/bilibili_wbi.ts` 驱动的 B站 UP 主投稿（`/x/space/wbi/arc/search`）与稍后再看（`/x/v2/history/toview/web`）；**当前仅通过桌面离线契约单测与 Android `selftest.mjs`，真实登录态与线上实况图样本待复核** |
| 播客：小宇宙 + 通用 RSS（2026-12-25 实测） | 小宇宙单集 `xiaoyuzhoufm.com/episode/6808f0ff7a449ae858480ea0` 纯 HTTP 200 SSR，内置 `<script id="__NEXT_DATA__">`（`props.pageProps.episode`）与 `meta[property="og:audio"]`，音频直链 `media.xyzcdn.net/...m4a` 支持 HTTP 206 Range（实测 92,249,886 字节，`audio/mp4`，魔数 `ftypM4A `）。小宇宙节目主页 `xiaoyuzhoufm.com/podcast/66dfdc9dbfd7110df48f5b9a` 纯 HTTP 200 SSR，但实测 `episodeCount=40` 时 SSR `episodes` 仅内置最近 15 期（需通过 `warnings` 如实告知）。通用 RSS `feeds.fireside.fm/stovol/rss` 返回 HTTP 200 `application/xml`（标准 RSS 2.0，音频跳转 `cdn.fireside.fm` 支持 206 Range MP3）。另实测 `feed.xyzfm.space/byhkljlbep9j` 跳转至 `other-qiniu.jellow.site` 返回 **HTTP 200 HTML「403 · 无法访问」**，故解析器必须校验 XML 根节点并拒绝 HTML 200 假包 |
| 微信公众号文章（2026-12-25 实测） | 3 篇公开样本（`mp.weixin.qq.com/s/nQE3F1Z0oAyhWJjoqOM5LA`、`mdwrXbzPV-zYTdex1eCfgQ`、`74T4lKb3PQAKsVC8Ls7L9Q`）纯 HTTP 200 SSR（约 4.3 MB HTML），含 `var msg_title = '...'.html(false)`、`var nickname = htmlDecode("...")`、`var user_name`、`var ct`（秒级时间戳）、`var biz/mid/idx`、`var msg_desc`、`var msg_cdn_url` 及正文容器 `<div id="js_content">`；配图在 `data-src`（`https://` 或 `http://mmbiz.qpic.cn/...`，实测 JPEG/GIF HTTP 200 有效）。另有迁移样本 `bDKW_-NkIy_MDghxvBt6XA` 返回 **HTTP 200** + `weui-msg__title`（「该公众号已迁移」、无 `js_content`），需检测迁移/删除/违规/验证码页并如实报错。**`<mpvoice>` 音频（`res.wx.qq.com/voice/getvoice`）与 `mpvideo.qpic.cn` 内嵌视频分支目前仅通过离线契约单测验证，待含内嵌音视频的真实样本线上复核** |
| 公开样本契约巡检（`tools/contract_smoke.ts`，2026-12-25 实测） | 在隔离临时目录（`isolated=true`、`credentialFiles=0`）运行 12 个公开免登录只读样本，**12/12 通过**：B 站 `BV1d8411e7LV`（`formats=2, chapters=7`）、`BV15E411p7Da`（`parts=45`）、合集 `4137556`（本次 `total=177`）、收藏夹 `3473916881`（`6` 条）；小宇宙单集与节目主页（`15/40`）；通用 RSS `feeds.fireside.fm/stovol/rss`（`302` 期）；微信公众号公开文章与迁移页负向校验（抛 `not_found`）；网易云歌单 `3778678`（`200` 首）；酷狗专辑 `958909`（`12` 首）；四站匿名搜索本次命中 `netease/kuwo/kugou`（QQ 本次未返回曲目，仅记录现象待观察） |
| Android 真机回归（realme RMX5200 / Android 17 / API 37，2026-12-25 实测） | 使用隔离测试包 `com.vdacc.app.testing`（未动正式版 `com.vdacc.app`）：**6/6** instrumentation 用例逐个通过（`PublishTest#testFailedCopyPreservesExistingFile` 0.121s 实测 MediaStore 两段式发布与回滚、`LocalUiTest#testSelfTestAndDesktopOnlyCapabilitiesHidden` 0.773s、`testSystemShareIntentPopulatesUrl` 0.663s、`testSearchFromProductPage` 0.670s、`testRetryCancelledQueuedJob` 0.666s、`testRemoteModeDisablesFileAccess`；注：在 ColorOS 上单次 `am instrument` 连跑时 `testRemoteModeDisablesFileAccess` 结束 Activity 回到桌面会导致后续 `startActivitySync` 挂起，逐项运行均通过）。`m0` 实测：`net` 探针 `79/79` + 原生桥 `200` + `ttwid`（`175 ms`）；`bilibili` 探针正常解析 4 分 P 与档位；USB `adb reverse`「连电脑」模式正常连接隔离桌面服务（`navLibrary`/`navWatchlist` 可见，`allowFileAccess=false`），远端 3 参数 `VDACC_BRIDGE.post` 返回 `untrusted_page` 拦截。**真机捕获并修复 `Transfer.kt` Bug**：`cancel()` 调用 `disconnect()` 打断阻塞读时，Android 抛出的中断异常原先未判 `job.cancelled` 直接误报 `EIO`；修复并重装 `app-preview.apk` 后复测本地慢流 `cancelProbe` 返回 `cancelled:true, outcome:"cancelled", bytes:2629632, ms:614`，随后同文件续传命中 `resumeFrom:3088384` 且服务端收到 `RANGE_SEEN bytes=1572864-` / `3088384-`。**待人工操作项**：SAF 目录选择器交互、锁屏长时下载与正式签名 `assembleRelease` 安装 |

ffmpeg 为什么是硬前提：B站/YouTube 全是 DASH 音视频分离，yt-dlp 下完会得到
`.fXXX.mp4` + `.fXXX.m4a` 两个文件然后警告 ffmpeg 不存在，结果是**无声视频**。
抖音那套能跑通，纯粹因为抖音返回单文件 mp4。
