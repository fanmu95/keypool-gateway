# syntax=docker/dockerfile:1
FROM node:22-alpine

# tini 处理信号、tzdata 让日志时间正确、su-exec 用于可选降权（PUID/PGID）
RUN apk add --no-cache tini tzdata su-exec

WORKDIR /app
ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    DATA_DIR=/app/data \
    PORT=9119 \
    MANAGE_PORT=9120 \
    HOST=0.0.0.0

COPY package.json ./
COPY src ./src
COPY public ./public
COPY keys.example.json ./
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

RUN chmod +x /usr/local/bin/docker-entrypoint.sh \
 && mkdir -p /app/data

EXPOSE 9119 9120
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${MANAGE_PORT:-9120}/api/status" >/dev/null 2>&1 || exit 1

ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/docker-entrypoint.sh"]
