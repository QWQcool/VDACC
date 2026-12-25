#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""构建 Windows 精简 CLI 和 MCP 独立包，默认保留原 CLI 入口。

    python tools/build_skill_ts.py --target all --zip
"""

import argparse
import datetime
import hashlib
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import zipfile

# Windows runner 的重定向标准输出可能是 cp1252，中文日志会在编译前直接崩溃。
for stream in (sys.stdout, sys.stderr):
    if hasattr(stream, 'reconfigure'):
        stream.reconfigure(encoding='utf-8')

ROOT = pathlib.Path(__file__).resolve().parents[1]
DIST = ROOT / 'dist'

CLI_README = """VDACC 精简命令行版

在 PowerShell 中切到解压目录运行。支持抖音视频、B站、网易云音乐。
  .\\vdl.exe probe "<链接>"
  .\\vdl.exe get "<链接>" -o "<目录>"
  .\\vdl.exe get "<链接>" --format <probe 返回的档位 id>

get 可选参数
  抖音视频、B站   --cover --force
  B站             --subs --sub-lang 语言码[,语言码] --sub-format srt,txt,json --danmaku --chapters
  网易云音乐      --lyrics（只取歌词），可加 --lyrics-translate（译文）

只取 B站字幕时先用 probe "<链接>" --inspect-only 查看当前分 P 的 subtitleTracks，
再用 get "<链接>" --format subtitle --sub-lang zh-CN,en-US --sub-format srt,txt,json。需要登录时可在同一用户的 VDACC 网页扫码。
默认下载到当前目录下的「下载」。结果为 JSON，artifacts 中 status 为 saved 的条目是已保存文件。
附属文件缺失时查看 reason 和 warnings。
B站音视频合并需要 PATH 中的 ffmpeg。需要登录或更多站点时请使用 VDACC 网页服务。
接入 Agent 请下载同版本 vdacc-mcp.zip。
"""

MCP_README = """VDACC MCP（Windows）

解压到固定目录。将 Agent 的 MCP 服务器类型设为 stdio，command 填解压后
vdacc-mcp.exe 的完整路径，args 设为 []。默认启动后等待宿主通过标准输入发送请求。
连接后用 tools/list 查看参数，search 搜索音乐，probe 查看可用素材，get 下载，album 翻页，jobs 查询或重试，
batch 预览并分段提交多链接/分P范围/收藏夹合集/歌单任务，read 分页读取授权输出目录内已登记的字幕、歌词、弹幕或小红书笔记正文与元数据文本，presets 管理共享下载预设，library 基于 SQLite FTS5 检索本地已落盘素材并返回可直接传给 read 的定位标识，clip 对已登记音视频按时间段或章节切片、抽帧或生成关键帧拼图，watchlist 管理关注清单并执行增量检查或同步，bilingual 将同一条目两轨不同语言字幕合并导出双语 SRT/ASS，export_markdown 将图文/播客/字幕章节导出为离线可读的 Markdown Bundle。同时支持 MCP Resources（vdacc://artifact/...）以及本地 HTTP 服务上的 Streamable HTTP MCP 端点（/mcp，复用 token 与同源校验）。
B站单取多轨多格式字幕可用 get/batch 的 format_id=subtitle 与 sub_langs、sub_formats，语言码来自当前分 P 的 probe 结果。

在解压目录的 PowerShell 中运行
  .\\vdacc-mcp.exe --open   打开本地网页，查看共享任务、设置和扫码登录入口
  .\\vdacc-mcp.exe --stop   停止空闲的自动后台

程序内含运行时和网页。B站音视频合并等功能需要 PATH 中的 ffmpeg。
通用站点需要另行安装并启用 yt-dlp。需要外置脚本的商城抓取和浏览器登录请使用
源码服务（Node.js、playwright-core、Edge）。复用已启动的服务时，在宿主中设置
VDACC_BASE_URL 和 VDACC_TOKEN。令牌仅保存在本机。
"""

# 包名同时用于 ZIP、顶层目录与清单，校验脚本也按此限定可解压的文件。
PACKAGES = {
    'cli': ('video-acquire-ts', 'skill_cli.ts', 'vdl.exe', CLI_README),
    'mcp': ('vdacc-mcp', 'mcp.ts', 'vdacc-mcp.exe', MCP_README),
}


def find_bun():
    """必须是真正的可执行文件。

    npm 的 `bun` 命令在 Windows 上是个无扩展名的 shell 脚本（还有一个 bun.cmd 包装），
    `shutil.which('bun')` 会先命中它，CreateProcess 直接报 WinError 193
    「不是有效的 Win32 应用程序」。所以按 .exe 优先级找，并显式跳过脚本。
    """
    env = os.environ.get('BUN')
    if env and pathlib.Path(env).exists() and pathlib.Path(env).suffix.lower() in ('.exe', ''):
        if pathlib.Path(env).suffix.lower() == '.exe':
            return env

    candidates = []
    if os.name == 'nt':
        found = shutil.which('bun.exe')
        if found:
            candidates.append(found)
        local = os.environ.get('LOCALAPPDATA')
        if local:
            candidates.append(str(pathlib.Path(local) / 'Microsoft' / 'WinGet' / 'Links' / 'bun.exe'))
        appdata = os.environ.get('APPDATA')
        if appdata:
            candidates.append(str(pathlib.Path(appdata) / 'npm' / 'node_modules' / '@oven' /
                                   'bun-windows-x64' / 'bin' / 'bun.exe'))
        candidates.append(str(pathlib.Path(os.environ.get('TEMP', '')) / 'vdacc-ts' / 'bun' /
                              'bun-windows-x64' / 'bun.exe'))
    else:
        found = shutil.which('bun')
        if found:
            return found

    for candidate in candidates:
        path = pathlib.Path(candidate)
        if path.is_file() and path.suffix.lower() == '.exe':
            return str(path)
    raise SystemExit('找不到可执行的 bun.exe：设置 BUN 环境变量，或安装 Bun 后重开终端')


def sha256_of(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def write_manifest(directory, version):
    files = [
        {'path': file.name, 'bytes': file.stat().st_size, 'sha256': sha256_of(file)}
        for file in sorted(directory.iterdir())
    ]
    manifest = {
        'name': directory.name,
        'version': version,
        'built_at': datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds'),
        'files': files,
        'total_bytes': sum(item['bytes'] for item in files),
    }
    path = directory / 'manifest.json'
    path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    with (directory / 'SHA256SUMS').open('w', encoding='utf-8', newline='\n') as sums:
        for item in files:
            sums.write(f"{item['sha256']}  {item['path']}\n")
        sums.write(f'{sha256_of(path)}  manifest.json\n')


def zip_up(directory):
    archive = directory.with_suffix('.zip')
    with zipfile.ZipFile(archive, 'w', zipfile.ZIP_DEFLATED) as zf:
        for file in sorted(directory.iterdir()):
            zf.write(file, f'{directory.name}/{file.name}')
    checksum = archive.with_suffix('.zip.sha256')
    checksum.write_text(f'{sha256_of(archive)}  {archive.name}\n', encoding='ascii', newline='\n')


def build(target, bun, version, compress):
    name, entry, executable, readme = PACKAGES[target]
    destination = DIST / name
    if destination.resolve() != destination:
        raise SystemExit('构建目录不在预期位置，停止写入')
    # 先完成编译和压缩，避免失败时清掉上一份可用包。
    with tempfile.TemporaryDirectory(dir=DIST) as staging:
        directory = pathlib.Path(staging) / name
        directory.mkdir()
        exe = directory / executable
        subprocess.run([bun, 'build', '--compile', '--minify', '--outfile', str(exe),
                        str(ROOT / 'ts' / 'src' / entry)], check=True, cwd=ROOT)
        (directory / 'README.txt').write_text(readme, encoding='utf-8', newline='\n')
        write_manifest(directory, version)
        if compress:
            zip_up(directory)
        if target == 'mcp':
            # 兼容已把原 build:mcp 输出路径写进宿主配置的用户。
            alias = DIST / executable
            shutil.copyfile(exe, directory.parent / executable)
            (directory.parent / executable).replace(alias)
            print(f'兼容入口: {alias}')

        # 下载文件也可能在旧包目录中。只替换本次生成的文件，ZIP 始终来自干净的暂存目录。
        destination.mkdir(exist_ok=True)
        for item in sorted(directory.iterdir()):
            item.replace(destination / item.name)
        print(f'产物: {destination}')
        if compress:
            for suffix in ('.zip', '.zip.sha256'):
                output = destination.with_suffix(suffix)
                directory.with_suffix(suffix).replace(output)
                print(f'产物: {output}')


def main(argv=None):
    ap = argparse.ArgumentParser(description='构建 Windows 独立包')
    ap.add_argument('--target', choices=[*PACKAGES, 'all'], default='cli')
    ap.add_argument('--zip', action='store_true', help='同时生成 ZIP 与对应的 .zip.sha256')
    args = ap.parse_args(argv)
    version = json.loads((ROOT / 'ts' / 'package.json').read_text(encoding='utf-8'))['version']
    bun = find_bun()
    DIST.mkdir(exist_ok=True)
    for target in (PACKAGES if args.target == 'all' else [args.target]):
        build(target, bun, version, args.zip)
    return 0


if __name__ == '__main__':
    sys.exit(main())
