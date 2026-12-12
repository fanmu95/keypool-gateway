#!/bin/sh
set -e

DATA_DIR="${DATA_DIR:-/app/data}"
mkdir -p "$DATA_DIR"

PUID="${PUID:-0}"
PGID="${PGID:-0}"

# 挂载进来的目录可能是 root 所有；先对齐属主，避免配置/日志写不进去
if [ "$PUID" != "0" ] || [ "$PGID" != "0" ]; then
  chown -R "$PUID:$PGID" "$DATA_DIR" 2>/dev/null || true
fi

# 先等配置目录可写，再决定是否降权（NAS 上常见的是 1000:1000 或 1026:100）
if [ "$PUID" != "0" ] || [ "$PGID" != "0" ]; then
  exec su-exec "$PUID:$PGID" node src/index.js
fi

exec node src/index.js
