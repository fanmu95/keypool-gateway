# syntax=docker/dockerfile:1
FROM node:22-alpine

# tini 处理信号（NAS 上 docker stop 不会留僵尸）、tzdata 让日志时间正确
RUN apk add --no-cache tini tzdata \
 && addgroup -S app && adduser -S -G app -h /app app

WORKDIR /app
ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    DATA_DIR=/data

COPY package.json ./
COPY src ./src
COPY public ./public
COPY keys.example.json ./

RUN mkdir -p /data && chown -R app:app /app /data
USER app

EXPOSE 9119 9120
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${MANAGE_PORT:-9120}/api/status" >/dev/null 2>&1 || exit 1

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "src/index.js"]
