# keypool · 密钥池网关

把一组 API Key 变成**一个** OpenAI 兼容端点。多 Key 加权轮询、429 自动换号、熔断冷却、流式透传、模型聚合、网页管理台——零依赖 Node 服务，一个容器跑在 NAS 上。

> 为绿联 DXP4300 Plus（Intel N100 / x86_64，ARM 机型同样支持）这类家用 NAS 重写：镜像 ~60 MB、常驻内存 ~50 MB、启动 <300 ms。

```
               ┌──────────────── keypool-gateway ────────────────┐
客户端 ──/v1──▶│  路由解析 → KeyPool 轮询 → 上游 http 直连        │──▶ 上游 A (key1,key2,key3)
               │      ↑ 429 冷却 / 5xx 换号 / 熔断                │──▶ 上游 B (key1)
管理台 ──/api─▶│  Metrics + Admin API + 静态页面                  │──▶ 本地 Ollama
               └────────────────────────────────────────────────┘
```

## 功能

**调度**
- 多 Key 加权轮询（`weight` 越大分到越多），同 Key 并发有惩罚，天然避开慢 Key
- `429` 立刻换 Key，并按 `Retry-After` 或指数退避冷却（默认 2s → 上限 60s）
- `401/402/403` 视为 Key 级故障，换 Key；`5xx/超时/连接错误` 视为上游级故障
- 连续失败熔断（默认 6 次）→ 冷却 15s 后自动恢复
- 单请求最多尝试 12 枪（可调），全部失败返回 `503 keypool_exhausted`
- 可选 `race` 竞速模式：同一请求同时打多个 Key，谁先回 2xx 用谁

**协议**
- `POST /v1/chat/completions`（流式 / 非流式，SSE 原样透传）
- `POST /v1/responses`（自动桥接成 chat/completions，含 reasoning 与 tool_calls）
- `GET /v1/models`（聚合所有上游模型，按 `提供商/模型` 去重）
- `GET /healthz`、`GET /`
- 访问令牌：`Authorization: Bearer`、`x-api-key`、`?key=` 三种任一
- 响应头回传调度信息：`x-keypool-key` / `x-keypool-attempts` / `x-keypool-wait429`

**延迟**
- 上游走原生 `http/https`，不用 fetch 的流包装，SSE 首字节直通
- `socket.setNoDelay(true)`，关闭 Nagle，小包不攒
- 自建 DNS 缓存（60s，优先 IPv4），避免每次请求重解析
- Keep-Alive 复用连接（网关侧 65s）
- 重试延迟默认 0ms：换号不等待

**思考程度改写**
- 三档级联：单模型规则 > 提供商规则 > 全局规则；`inherit` 表示不碰客户端传的值
- 适配三种协议：OpenAI（`reasoning_effort`）、Anthropic（`thinking.budget_tokens`）、通义/千问（`enable_thinking` + 预算）
- 可强制低/中/高：客户端传 `low` 也会被改成 `high`（档位越高越费 token）
- 自动清理冲突字段（走 `reasoning_effort` 时删掉 `thinking` / `budget_tokens`）
- 响应头 `x-keypool-reasoning: force:high`，一眼看出这单被改写成了什么

**模型列表**
- 提供商详情里「从上游拉取」：调 `/v1/models`，与本地合并（覆盖开关 = 完全以上游为准）
- 「自动同步」：设置里填间隔（0 关闭），后台定时拉一遍，失败只记日志不影响服务
- 模型可改名（`modelOverrides`）、可禁用（`disabledModels`），也可手动粘贴一行一个
- 记录每模型最近一次探测到的思考上限，界面上直接标 `实测≤xhigh`

**最大思考程度探测**
- 在提供商详情「思考」页选模型 → 开始探测：从最低档逐级升，明确拒绝即停
- `5xx / 429 / 超时` 不算拒绝，继续下一档；每档只发最小请求，消耗极小
- 结果写进模型元数据，并生成该模型的 `force` 规则；探测期间按钮显示当前档位

**管理台**（默认 `:9120`）
- 总览：请求数 / 成功率 / 首字节 P50·P90 / 吞吐 / 分桶曲线 / 最近请求
- 密钥：权重 ±、启停、单 Key 探活、删除、隐藏掩码显示
- 提供商：卡片式可视化配置（名称 / 前缀 / targetUrl / 鉴权 / 附加头 / 模型改名 / 禁用模型 / 思考规则），一键拉模型、测思考上限、停用、删除
- 设置：模式、重试、超时、冷却、熔断、竞速、日志保留、访问令牌、统计流式 token、全局思考等级与强制改写、模型自动同步间隔
- 日志：实时跟随、按级别着色

前后端零构建：管理台是纯静态 `public/`（`index.html + app.css + app.js`），直接由网关进程托管。

## 快速开始

### Docker（推荐）

```bash
docker run -d --name keypool-gateway \
  -p 19119:9119 -p 19120:9120 \
  -e TZ=Asia/Shanghai \
  -e DATA_DIR=/app/data \
  -e PUBLIC_PORT=19119 \
  -v /volume1/Docker/keypool-gateway/data:/app/data \
  --restart unless-stopped \
  ghcr.io/fanmu95/keypool-gateway:latest
```

`/app/data/keys.json` 不存在时会自动生成模板，启动日志里会打印管理台地址。

### docker compose（NAS 上最省事）

仓库自带 [`compose.yaml`](compose.yaml)，拷到 `/volume1/Docker/keypool-gateway/` 后 `docker compose up -d`：

```yaml
services:
  keypool-gateway:
    image: ghcr.io/fanmu95/keypool-gateway:latest
    container_name: keypool-gateway
    ports:
      - "19119:9119"      # 网关：OpenAI 兼容端点 /v1
      - "19120:9120"      # 管理台
    environment:
      - TZ=Asia/Shanghai
      - HOST=0.0.0.0
      - PORT=9119
      - MANAGE_PORT=9120
      - DATA_DIR=/app/data
      - PUBLIC_PORT=19119
    volumes:
      - /volume1/Docker/keypool-gateway/data:/app/data
    restart: unless-stopped
```

容器默认以 root 运行，挂载目录不用改属主；想降权就加 `PUID` / `PGID`，入口脚本会先 `chown` 再切用户。

### 直接跑

```bash
node src/index.js          # 需要 Node ≥ 20，无第三方依赖
```

## 配置 `keys.json`

```json
{
  "mode": "normal",
  "accessKey": "",
  "includeUsage": true,
  "maxRetries": 12,
  "cooldown429Ms": 2000,
  "providers": {
    "sensenova": {
      "name": "商汤 SenseNova",
      "enabled": true,
      "targetUrl": "https://token.sensenova.cn",
      "prefix": "/sn",
      "authHeader": "authorization",
      "authPrefix": "Bearer ",
      "models": ["SenseChat-5"],
      "keys": [
        { "key": "sk-xxx", "weight": 2, "label": "主号" },
        { "key": "sk-yyy", "weight": 1, "label": "备号" }
      ]
    },
    "local": {
      "name": "本地 Ollama",
      "targetUrl": "http://192.168.1.8:11434",
      "prefix": "/local",
      "authHeader": "",
      "authPrefix": "",
      "keys": [{ "key": "ollama", "weight": 1 }]
    }
  }
}
```

| 字段 | 说明 |
| --- | --- |
| `targetUrl` | 上游根地址，不带 `/v1` |
| `prefix` | 路由前缀：`/sn/v1/chat/completions` 强制走这家 |
| `authHeader` / `authPrefix` | 上游鉴权头，默认 `authorization` + `Bearer `；Ollama 之类填空串 |
| `models` | 管理台展示用；实际以 `GET /v1/models` 为准 |
| `modelOverrides` / `disabledModels` | 单个模型的额外参数 / 不上架到聚合列表 |
| `weight` | 轮询权重，0 = 不接新请求 |
| `reasoning` | 思考程度规则（全局默认在顶层 `reasoning`，单模型在 `modelReasoning`） |

`reasoning` 结构（没写的档位走继承）：

```json
"reasoning": {
  "mode": "force",
  "format": "openai",
  "effort": "high",
  "map": { "high": "high", "low": "medium" },
  "budget": 8192,
  "levels": { "high": "high", "medium": "medium", "low": "low" }
}
```

`mode`：`inherit` 原样透传 / `force` 一律用 `effort` / `map` 按 `map` 映射。
`format`：`openai` / `anthropic` / `qwen`。`levels` 是客户端档位到上游档位的三级映射。

不写前缀时按请求体里的 `model` 反查提供商，都匹配不上则走 `defaultProvider`。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `9119` | 网关端口 |
| `MANAGE_PORT` | `9120` | 管理台端口（与 `PORT` 相同则单端口） |
| `HOST` / `BIND` | `0.0.0.0` | 监听地址 |
| `DATA_DIR` | `/app/data` | 配置、日志、指标的落盘目录 |
| `CONFIG_FILE` | `$DATA_DIR/keys.json` | 指定 keys.json 绝对路径 |
| `PUBLIC_PORT` | `0` | 面板展示给客户端的端口；容器映射端口时填宿主端口 |
| `PUBLIC_HOST` | 空 | 面板展示用的主机名/IP，空 = 浏览器访问管理台时的 host |
| `PUID` / `PGID` | `0` | 需要降权时填宿主 UID/GID，会自动 chown 数据目录 |
| `ACCESS_KEY` | 空 | 客户端访问令牌，空 = 不校验 |
| `MODE` | `normal` | `normal` 轮询 / `race` 竞速 |
| `MAX_RETRIES` | `12` | 单请求最多尝试次数 |
| `UPSTREAM_TIMEOUT_MS` | `60000` | 单枪上游超时 |
| `OVERALL_TIMEOUT_MS` | `300000` | 整请求总预算 |
| `INCLUDE_USAGE` | `false` | 非流式响应是否补 usage |
| `PROVIDER_KEYS` | — | 无配置文件时快速起步：`sensenova=sk-1,sk-2;agnes=sk-3` |

## 客户端接入

任何 OpenAI 兼容客户端，把 Base URL 换掉即可：

```
Base URL : http://<nas-ip>:9119/v1
API Key  : <ACCESS_KEY，留空则随便填>
模型     : 管理台「提供商」页看到的名字
```

指定走某一家：`http://<nas-ip>:9119/sn/v1`。

## 绿联 NAS 部署要点

1. 机型 DXP4300 Plus 是 **Intel N100 / x86_64**（不是 ARM），CI 同时构建 `linux/amd64` 与 `linux/arm64`，两种机型都能拉；
2. 桥接网络 + 端口映射即可（示例 `19119:9119` / `19120:9120`）；个别固件上容器出网异常时，改 `network_mode: host` 也能跑；
3. 挂载 `/app/data`（建议 `/volume1/Docker/keypool-gateway/data`），`keys.json`、`gateway.log`、`metrics.jsonl` 都在里面；
4. 端口被旧服务占用时容器会打印 `[FATAL] 端口被占用` 并退出，改 `PORT`/`MANAGE_PORT`（或宿主侧映射端口）即可；
5. 想让局域网外访问，请自行套反向代理并设置 `ACCESS_KEY`；用域名反代时同时设 `PUBLIC_HOST`/`PUBLIC_PORT`，面板里的接入地址才会正确。

## 目录结构

```
src/
  index.js      入口：装配服务、优雅退出、日志初始化
  config.js     配置读写、归一化、脱敏、环境变量覆盖
  pool.js       KeyPool：加权轮询、冷却、熔断、状态快照
  gateway.js    OpenAI 兼容网关：路由、重试、SSE 透传、Responses 桥接
  upstream.js   上游 http 转发、DNS 缓存、探活
  bridge.js     /v1/responses ↔ /v1/chat/completions
  metrics.js    指标聚合、分桶序列、最近请求
  admin.js      管理 API + 静态页面
  log.js        控制台/内存/文件三路日志与轮转
public/         管理台（tokens.css + components.css + app.css + app.js）
test/           smoke.js 19 项端到端断言，mock-upstream.js 本地演示上游
```

## 自检

```bash
node --check src/*.js
npm test                   # 单元测试 8 项：加权轮询 / 429 冷却 / 熔断 / 打码 / 配置读写
npm run smoke              # 端到端 19 项：非流式 / 流式 / Responses 桥接 / 管理 API
npm run mock & npm start   # 无真实 key 时也能跑：演示上游 + 预置 4 个提供商
```

## 许可

MIT
