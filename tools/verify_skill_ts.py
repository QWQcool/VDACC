#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""校验发布目录或 ZIP。只有显式 --smoke 才会运行包内程序。"""

import argparse
import http.client
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import zipfile

from build_skill_ts import PACKAGES, sha256_of


EXECUTABLES = {name: exe for name, _, exe, _ in PACKAGES.values()}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def members(name):
    require(name in EXECUTABLES, f'未知包名 {name}')
    return {EXECUTABLES[name], 'README.txt', 'manifest.json', 'SHA256SUMS'}


def unpack(archive, temp):
    checksum = archive.with_suffix('.zip.sha256').read_text(encoding='ascii').splitlines()
    require(checksum == [f'{sha256_of(archive)}  {archive.name}'], 'ZIP 校验和不匹配')
    name = archive.stem
    expected = {f'{name}/{item}' for item in members(name)}
    with zipfile.ZipFile(archive) as zf:
        # 先比对完整名单，拒绝额外路径和重名项，再解压可执行文件。
        require(sorted(zf.namelist()) == sorted(expected), 'ZIP 文件列表不匹配')
        zf.extractall(temp)
    return temp / name


def verify(directory):
    manifest = json.loads((directory / 'manifest.json').read_text(encoding='utf-8'))
    name = manifest['name']
    expected = members(name)
    require(all((directory / item).is_file() for item in expected), '缺少包内文件')
    hashes = {item: sha256_of(directory / item) for item in expected - {'SHA256SUMS'}}
    sums = (directory / 'SHA256SUMS').read_text(encoding='utf-8').splitlines()
    # 旧 CLI 目录只记录两个有效文件的摘要。
    if name == 'video-acquire-ts' and int(manifest['version'].split('.')[0]) < 4:
        del hashes['manifest.json']
    require(sorted(sums) == sorted(f'{digest}  {item}' for item, digest in hashes.items()),
            'SHA256SUMS 与文件不匹配')
    files = [
        {'path': item, 'bytes': (directory / item).stat().st_size, 'sha256': hashes[item]}
        for item in sorted(expected - {'manifest.json', 'SHA256SUMS'})
    ]
    require(sorted(manifest['files'], key=lambda f: f['path']) == files, '清单文件信息不匹配')
    require(manifest['total_bytes'] == sum(f['bytes'] for f in files), '清单总字节数不匹配')
    return directory / EXECUTABLES[name], manifest['version']


def check_web(temp):
    # 仅读取本轮临时后台的端口。直接走本机，不转发代理，也不把页面或令牌写进日志。
    records = list((temp / 'vdl' / 'run').glob('*.json'))
    require(len(records) == 1, '未发现唯一的临时共享后台')
    port = json.loads(records[0].read_text(encoding='utf-8'))['port']
    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=5)
    try:
        for path, mime in [('/', 'text/html'), ('/vue/app.js', 'javascript'), ('/vue/style.css', 'text/css')]:
            conn.request('GET', path)
            response = conn.getresponse()
            require(response.status == 200 and mime in response.getheader('Content-Type', '')
                    and response.read(), f'内嵌网页资源不可用 {path}')
    finally:
        conn.close()


def smoke(exe, version, temp):
    # 不继承宿主服务地址、令牌或开发工具搜索路径，强制使用新的任务库和凭据目录。
    env = {k: v for k, v in os.environ.items()
           if k.upper() in {'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT'}}
    env.update(LOCALAPPDATA=str(temp), APPDATA=str(temp), USERPROFILE=str(temp), HOME=str(temp),
               TEMP=str(temp), TMP=str(temp), VDL_AUTH_DIR=str(temp / 'auth'),
               VDL_STORE=str(temp / 'jobs.json'),
               PATH=str(Path(env.get('SYSTEMROOT', '')) / 'System32'))
    options = dict(cwd=temp, env=env, capture_output=True, encoding='utf-8', timeout=35)
    if exe.name == 'vdl.exe':
        proc = subprocess.run([exe, 'probe', 'https://example.invalid/'], input='', **options)
        result = json.loads(proc.stdout)
        require(proc.returncode == 1 and result['ok'] is False
                and result['error']['code'] == 'unsupported_url', 'CLI 错误契约不匹配')
        return

    try:
        jobs = call_tool(exe, version, options, 'jobs', {})
        require(jobs['count'] == 0, 'MCP jobs 未返回隔离的空队列')
        check_web(temp)
        check_download(exe, version, options, temp)
    finally:
        subprocess.run([exe, '--stop'], input='', check=True, **options)


def call_tool(exe, version, options, name, arguments):
    requests = [
        {'id': 1, 'method': 'initialize', 'params': {
            'protocolVersion': '2024-11-05', 'capabilities': {},
            'clientInfo': {'name': 'release-check', 'version': version}}},
        {'method': 'notifications/initialized'},
        {'id': 2, 'method': 'tools/list'},
        {'id': 3, 'method': 'tools/call', 'params': {'name': name, 'arguments': arguments}},
    ]
    lines = ''.join(json.dumps({'jsonrpc': '2.0', **r}) + '\n' for r in requests)
    proc = subprocess.run([exe], input=lines, check=True, **options)
    replies = [json.loads(line) for line in proc.stdout.splitlines()]
    require(len(replies) == 3 and all(r['jsonrpc'] == '2.0' for r in replies), 'MCP 协议输出异常')
    results = {r['id']: r['result'] for r in replies}
    require(results[1]['serverInfo']['version'] == version, 'MCP 版本与清单不符')
    names = {t['name'] for t in results[2]['tools']}
    require({'search', 'probe', 'get', 'album', 'jobs', 'batch', 'read', 'presets', 'library', 'clip', 'watchlist', 'bilingual', 'export_markdown'} <= names, '缺少 MCP 工具')
    require(not results[3].get('isError'), f'MCP {name} 调用失败')
    return json.loads(results[3]['content'][0]['text'])


def check_download(exe, version, options, temp):
    # 只测本机直链到文件清单的字节传递，避免打包检查依赖第三方站点或编解码器。
    payload = bytes(range(256)) * 128

    class Sample(BaseHTTPRequestHandler):
        def do_HEAD(self):
            self.send_response(200)
            self.send_header('Content-Type', 'video/mp4')
            self.send_header('Content-Length', str(len(payload)))
            self.end_headers()

        def do_GET(self):
            self.do_HEAD()
            self.wfile.write(payload)

        def log_message(self, *args):
            pass

    with HTTPServer(('127.0.0.1', 0), Sample) as server:
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            url = f'http://127.0.0.1:{server.server_port}/sample.mp4'
            job = call_tool(exe, version, options, 'get', {'url': url, 'wait_ms': 15000})
        finally:
            server.shutdown()
            worker.join()
    require(job['status'] == 'done', '直链任务未完成')
    item = job['artifacts'][0]
    require(item['status'] == 'saved' and item['bytes'] == len(payload), '直链文件清单不匹配')
    path = Path(item['path'])
    require(path.is_absolute() and path.resolve().is_relative_to(temp.resolve())
            and path.read_bytes() == payload, '直链文件路径或内容不匹配')


def smoke_copy(exe, version, temp):
    # Windows 进程退出后仍可能短暂锁住文件。只执行临时副本，等待它可删除再清理目录。
    if not exe.is_relative_to(temp):
        exe = shutil.copy2(exe, temp / exe.name)
    try:
        smoke(exe, version, temp)
    finally:
        deadline = time.monotonic() + 15
        while True:
            try:
                exe.unlink()
                break
            except PermissionError:
                if time.monotonic() >= deadline:
                    raise
                time.sleep(0.1)


def main():
    ap = argparse.ArgumentParser(description='校验独立包目录或 ZIP（ZIP 旁需配套 .zip.sha256）')
    ap.add_argument('paths', nargs='*', type=Path, default=[Path('dist/video-acquire-ts')])
    ap.add_argument('--smoke', action='store_true', help='运行可信包的离线功能检查')
    args = ap.parse_args()
    for path in args.paths:
        try:
            with tempfile.TemporaryDirectory(prefix='vdacc-release-') as tmp:
                temp = Path(tmp)
                directory = path.resolve() if path.is_dir() else unpack(path, temp)
                exe, version = verify(directory)
                if args.smoke:
                    smoke_copy(exe, version, temp)
            print(f'OK  {path}  {version}' + ('  离线冒烟通过' if args.smoke else ''))
        except (OSError, ValueError, KeyError, IndexError, TypeError, AttributeError,
                zipfile.BadZipFile, subprocess.SubprocessError, http.client.HTTPException) as exc:
            print(f'FAIL  {path}  {exc}', file=sys.stderr)
            return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
