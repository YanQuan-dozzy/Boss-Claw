#!/usr/bin/env bash
# ============================================================
#  BossClaw Desktop Launcher (macOS / Linux)
#
#  默认            : 直接启动 dist/ 里最近一次构建（不起 Vite）。
#                    源码有新改动时先重建一次再启动。
#  --dev           : 起 Vite 开发服务器（HMR）+ Electron
#  --visible       : 保留当前终端窗口并输出日志
#  --no-agent      : 不开启本地 agent 桥（MCP / 控制桥默认开启）
#
#  用法：./start-bossclaw.command --dev --visible
#  首次使用：chmod +x start-bossclaw.command
# ============================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

MODE="dist"
VISIBLE=""
AGENT_FLAG="--control-bridge"
for arg in "$@"; do
  case "$arg" in
    --dev) MODE="dev" ;;
    --visible) VISIBLE="1"; export BOSSCLAW_DEBUG=1 ;;
    --no-agent) AGENT_FLAG="" ;;
    --hidden) : ;; # 兼容 Windows 脚本的参数，这里无意义
  esac
done

APP_DIR="$SCRIPT_DIR/desktop-app"
if [ ! -d "$APP_DIR" ]; then
  echo "[ERROR] 找不到 desktop-app 目录（脚本必须放在仓库根目录）" >&2
  exit 1
fi
cd "$APP_DIR"

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] 未找到 Node.js（请先安装并确保在 PATH 里）" >&2
  exit 1
fi
if [ ! -f "node_modules/vite/bin/vite.js" ]; then
  echo "[ERROR] 缺少依赖：请先在 desktop-app 里执行 npm install" >&2
  exit 1
fi

# Electron 二进制在 macOS / Linux 的落点不同，逐个探测（不猜）
ELECTRON_BIN=""
for candidate in \
  "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron" \
  "node_modules/electron/dist/electron"; do
  if [ -x "$candidate" ]; then ELECTRON_BIN="$candidate"; break; fi
done
if [ -z "$ELECTRON_BIN" ]; then
  echo "[ERROR] 未找到 Electron 二进制：请在 desktop-app 里执行 npm install（或 npm rebuild electron）" >&2
  exit 1
fi

# 沙箱 / CI 里 Chromium 需要 --no-sandbox；普通机器不加
NO_SANDBOX=""
if [ "${BOSCLAW_NO_SANDBOX:-}" = "1" ]; then NO_SANDBOX="--no-sandbox"; fi

if [ "$AGENT_FLAG" = "--control-bridge" ]; then
  echo "[INFO] Agent 桥已开启（MCP 可控制本实例）；关闭请加 --no-agent"
fi

wait_port() {
  # 最多等 12s，避免「Vite 还没起来 Electron 已经打开」导致白屏
  local port="$1" deadline=$(( $(date +%s) + 12 ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if command -v curl >/dev/null 2>&1 && curl -fsS "http://127.0.0.1:${port}" >/dev/null 2>&1; then return 0; fi
    sleep 0.6
  done
  return 1
}

if [ "$MODE" = "dev" ]; then
  # 清掉上次残留的 dev server（只动 5173-5179，不误杀别的 node 进程）
  for port in 5173 5174 5175 5176 5177 5178 5179; do
    if command -v lsof >/dev/null 2>&1; then
      lsof -ti "tcp:${port}" 2>/dev/null | while read -r pid; do kill -9 "$pid" 2>/dev/null || true; done
    fi
  done
  echo "[INFO] 启动 Vite 开发服务器（127.0.0.1:5173）…"
  node node_modules/vite/bin/vite.js --port 5173 --host 127.0.0.1 --strictPort &
  VITE_PID=$!
  # 退出时一并收掉 Vite，避免留下孤儿进程
  trap 'kill "$VITE_PID" 2>/dev/null || true' EXIT
  if ! wait_port 5173; then
    echo "[WARN] Vite 未在 12s 内就绪，Electron 会回退到上一次构建产物"
  fi
  echo "[INFO] 启动 Electron（dev 模式）…"
  "$ELECTRON_BIN" . --dev ${NO_SANDBOX} ${AGENT_FLAG}
  exit $?
fi

# ===== 默认：直接用 dist 构建 =====
if [ ! -f "dist/index.html" ]; then
  echo "[INFO] 未找到构建产物，先构建一次（约 15s）…"
  node node_modules/vite/bin/vite.js build
  node scripts/check-fresh.mjs --write >/dev/null 2>&1 || true
elif ! node scripts/check-fresh.mjs >/dev/null 2>&1; then
  echo "[INFO] 源码有改动，重新构建（约 15s）…"
  node node_modules/vite/bin/vite.js build
  node scripts/check-fresh.mjs --write >/dev/null 2>&1 || true
fi

echo "[INFO] 启动 BossClaw…"
"$ELECTRON_BIN" . ${NO_SANDBOX} ${AGENT_FLAG}
exit $?
