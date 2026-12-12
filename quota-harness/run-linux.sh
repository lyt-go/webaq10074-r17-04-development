#!/usr/bin/env bash
# 读者资源计划 · 同一期简报跨站预载额度交接 —— Linux 独立复跑入口。
# 在临时运行目录准备 48 KiB 资源预算夹具（安装依赖已在 /workspace/frontend 完成时直接构建），
# 启动带正文闸门与字节计数的夹具服务器，再用 Playwright 两台独立接班设备跑完整验收。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FRONTEND_DIR="${FRONTEND_DIR:-/workspace/frontend}"
QUOTA_RUNTIME="${QUOTA_RUNTIME:-/tmp/quota-runtime}"
QUOTA_PORT="${QUOTA_PORT:-5821}"

export FRONTEND_DIR QUOTA_RUNTIME QUOTA_PORT
export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-/opt/s11-playwright-browsers}"

mkdir -p "$QUOTA_RUNTIME/downloads"

echo "==> 准备资源预算夹具（构建 + 48KiB 说明 + 清单）"
node "$HERE/prepare-fixture.mjs"

echo "==> 运行跨站额度交接验收"
node "$HERE/run-acceptance.mjs"

echo "==> 报告：$HERE/acceptance-report.json"
