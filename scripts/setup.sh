#!/usr/bin/env bash
# VDACC macOS / Linux 环境准备脚本（UTF-8 无 BOM + LF）。
# 负责检查或安装 Bun、提示/安装 ffmpeg、检查可选 Node.js、安装 ts 依赖并运行 doctor 自检。
set -euo pipefail

BUN_VERSION="1.4.4"
SKIP_INSTALL=0
SKIP_DEPS=0
SKIP_DOCTOR=0

usage() {
  cat <<'EOF'
用法：bash scripts/setup.sh [选项]

选项：
  --bun-version <ver>  指定要安装的 Bun 版本（默认 1.4.4）
  --skip-install       只做检查与报告，不下载或安装任何组件
  --skip-deps          跳过 cd ts && bun install
  --skip-doctor        跳过最后的 doctor 环境诊断
  -h, --help           显示此帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bun-version)
      if [[ $# -lt 2 ]]; then
        echo "错误：--bun-version 需要一个版本号参数" >&2
        exit 1
      fi
      BUN_VERSION="$2"
      shift 2
      ;;
    --skip-install)
      SKIP_INSTALL=1
      shift
      ;;
    --skip-deps)
      SKIP_DEPS=1
      shift
      ;;
    --skip-doctor)
      SKIP_DOCTOR=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "未知参数：$1（使用 --help 查看用法）" >&2
      exit 1
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
OS_NAME="$(uname -s)"
ARCH_NAME="$(uname -m)"
FAILED=()
CODE=0

step() { printf '\n==> %s\n' "$1"; }
ok()   { printf '    OK  %s\n' "$1"; }
warn() { printf '    !   %s\n' "$1"; }
bad()  { printf '    X   %s\n' "$1"; }

echo "VDACC 环境检查（${OS_NAME} ${ARCH_NAME}）"

step "检查 Bun（项目主线运行时，版本 >= ${BUN_VERSION}）"
BUN_BIN=""
if command -v bun >/dev/null 2>&1; then
  BUN_BIN="$(command -v bun)"
elif [[ -x "${HOME}/.bun/bin/bun" ]]; then
  export PATH="${HOME}/.bun/bin:${PATH}"
  BUN_BIN="${HOME}/.bun/bin/bun"
fi

if [[ -n "${BUN_BIN}" ]]; then
  ok "Bun $("${BUN_BIN}" --version)（${BUN_BIN}）"
elif [[ "${SKIP_INSTALL}" -eq 1 ]]; then
  bad "未找到 Bun（--skip-install 模式下不安装）"
  FAILED+=("Bun")
else
  if ! command -v curl >/dev/null 2>&1; then
    bad "未找到 curl，无法自动安装 Bun，请先手动安装 curl 或 Bun"
    FAILED+=("Bun")
  else
    warn "未找到 Bun，正在从官方源安装 bun-v${BUN_VERSION} ..."
    curl -fsSL https://bun.sh/install | bash -s "bun-v${BUN_VERSION}"
    export PATH="${HOME}/.bun/bin:${PATH}"
    if [[ -x "${HOME}/.bun/bin/bun" ]]; then
      BUN_BIN="${HOME}/.bun/bin/bun"
      ok "已安装 Bun $("${BUN_BIN}" --version)（新终端请确认 ~/.bun/bin 在 PATH 中）"
    else
      bad "Bun 安装后未在 ~/.bun/bin/bun 找到可执行文件"
      FAILED+=("Bun")
    fi
  fi
fi

step "检查 ffmpeg（B站 DASH 合并、封面/标签封装与切片需要）"
if command -v ffmpeg >/dev/null 2>&1; then
  FF_VER="$(ffmpeg -version 2>&1 | head -n 1)"
  ok "${FF_VER}"
elif [[ "${SKIP_INSTALL}" -eq 1 ]]; then
  bad "未找到 ffmpeg（--skip-install 模式下不安装）"
  FAILED+=("ffmpeg")
elif [[ "${OS_NAME}" == "Darwin" ]] && command -v brew >/dev/null 2>&1; then
  warn "未找到 ffmpeg，尝试使用 Homebrew 安装 ..."
  brew install ffmpeg
  if command -v ffmpeg >/dev/null 2>&1; then
    ok "$(ffmpeg -version 2>&1 | head -n 1)"
  else
    bad "Homebrew 安装 ffmpeg 后仍未找到可执行文件"
    FAILED+=("ffmpeg")
  fi
else
  bad "未找到 ffmpeg（脚本不自动执行 sudo，请复制对应命令手动安装）"
  if [[ "${OS_NAME}" == "Darwin" ]]; then
    warn "macOS 建议：brew install ffmpeg"
  elif command -v apt-get >/dev/null 2>&1; then
    warn "Debian/Ubuntu 建议：sudo apt-get update && sudo apt-get install -y ffmpeg"
  elif command -v dnf >/dev/null 2>&1; then
    warn "Fedora/RHEL 建议：sudo dnf install -y ffmpeg"
  elif command -v pacman >/dev/null 2>&1; then
    warn "Arch 建议：sudo pacman -S --noconfirm ffmpeg"
  elif command -v zypper >/dev/null 2>&1; then
    warn "openSUSE 建议：sudo zypper install -y ffmpeg"
  else
    warn "请通过系统包管理器安装 ffmpeg，或通过 VDL_FFMPEG 环境变量指定完整路径"
  fi
  FAILED+=("ffmpeg")
fi

step "检查可选 Node.js（仅浏览器登录与抖音商城抓包需要）"
if command -v node >/dev/null 2>&1; then
  ok "Node.js $(node --version)（$(command -v node)）"
else
  warn "未找到 Node.js：不影响纯 HTTP 采集、B站扫码登录、Web 与 MCP；需要 Edge/Chrome 登录或抖音商城时请安装 Node.js"
fi

if [[ -n "${BUN_BIN}" && "${SKIP_DEPS}" -eq 0 ]]; then
  step "安装 ts 依赖（playwright-core / qrcode，不下载浏览器）"
  (cd "${ROOT_DIR}/ts" && "${BUN_BIN}" install)
  ok "ts/node_modules 就绪"
fi

if [[ -n "${BUN_BIN}" && "${SKIP_DOCTOR}" -eq 0 ]]; then
  step "doctor 自检"
  set +e
  (cd "${ROOT_DIR}" && "${BUN_BIN}" ts/src/cli.ts doctor)
  CODE=$?
  set -e
fi

echo ""
if [[ "${#FAILED[@]}" -gt 0 ]]; then
  bad "以下必需项未就绪：${FAILED[*]}"
  exit 1
fi

if [[ "${CODE}" -ne 0 ]]; then
  warn "doctor 返回非零退出码（${CODE}），请按上方提示检查"
  exit "${CODE}"
fi

ok "环境准备完成！常用启动命令："
echo "    Web 界面：bun ts/src/server.ts --open"
echo "    MCP 入口：bun ts/src/mcp.ts"
