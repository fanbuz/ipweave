# ipweave

[English](README.md) | [简体中文](README.zh-CN.md)

[![CI](https://github.com/fanbuz/ipweave/actions/workflows/ci.yml/badge.svg)](https://github.com/fanbuz/ipweave/actions/workflows/ci.yml)
[![Docker](https://github.com/fanbuz/ipweave/actions/workflows/docker.yml/badge.svg)](https://github.com/fanbuz/ipweave/actions/workflows/docker.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

融合离线 [`ip2region`](https://github.com/lionsoul2014/ip2region)（`IPv4 + IPv6` 双库）与实时 [`ip.sb`](https://ip.sb/api/) ASN / 时区情报的微秒级 IP 聚合网关——支持无感热更新、自动熔断与单容器开箱运行。

## 核心特性

- **双擎混合架构**：国内 IP 与批量查询优先走全内存 `ip2region` v3（微秒级响应、零外网配额消耗）；海外/泛播 IP 或缺失字段自动通过 `api.ip.sb/geoip` 补充 `asn`、`asnOrganization`、`timezone` 与经纬度。
- **跨区广播防错位**：中国区（含 `CN/HK/MO/TW`）严格保留中文省市区层级不被英文覆盖；非中国区或 BGP 广播与老旧 WHOIS 不一致时，整体采用 `ip.sb` 一致的地理层级，避免“跨国拼接地名”。
- **限流与熔断护城河**：自带 24 小时 LRU 缓存、同 IP 并发请求合并（single-flight）、本地滑动窗口限频（`<4 req/s`、`<80 req/min`）与 `429/403` 自动冷却，外网异常时无缝降级回纯离线结果。
- **零停机 `.xdb` 自动热更新**：支持多镜像源回退、条件请求（`ETag` / `Last-Modified`）、`SHA-256` + `verifyFromFile()` 完整性校验、原子替换以及内存 searcher 无感切换与缓存刷新。
- **生产开箱能力**：内置 RFC1918/保留地址识别、可选 `API_KEY` 常量时间鉴权、`ADMIN_TOKEN` 保护的手动刷新接口与轻量 Alpine 镜像。

---

## 快速启动

### AI Agent 一句话部署

直接把本仓库交给你的 AI Agent（Claude Code / Codex 等），发送下面这句话即可：

> 请读取 `https://github.com/fanbuz/ipweave` 和仓库中的 `AGENTS.md`，帮我在目标服务器上用 Docker 部署好 `ipweave`（端口 `18081`、开启持久化卷并按环境配置 `.env`），完成后实测 `/healthz` 与国内外 IPv4/IPv6/批量接口并把状态汇报给我。

### Docker Compose（推荐）

```sh
docker compose up -d
curl http://127.0.0.1:18081/healthz
curl 'http://127.0.0.1:18081/ip/v1/lookup?ip=223.5.5.5'
```

或直接运行官方多架构镜像（`linux/amd64` / `linux/arm64`）：

```sh
docker run -d \
  --name ipweave \
  --restart unless-stopped \
  -p 18081:18081 \
  -v ipweave-data:/app/data \
  ghcr.io/fanbuz/ipweave:latest
```

### 本地 Node.js（`>= 18`）

```sh
npm install
npm run sync-xdb
npm test
npm start
```

> **提示**：约 46 MB 的 `.xdb` 二进制库默认不提交进 Git；Docker 构建阶段会自动内置初始库，若以空目录启动且开启 `XDB_UPDATE_ON_START_IF_MISSING=true` 也会自动拉取就绪。

---

## 接口文档

### 1. 单个 IP 查询

```http
GET /ip/v1/lookup?ip=223.5.5.5
# 强制合并 ip.sb（国内 IP 也带 ASN / 时区 / 经纬度）：
GET /ip/v1/lookup?ip=223.5.5.5&enrich=1
# 强制纯离线不外联：
GET /ip/v1/lookup?ip=8.8.8.8&provider=ip2region
# 兼容别名：GET /ip/v1/region?ip=223.5.5.5
```

- 省略 `ip` 时按 `CF-Connecting-IP` → `X-Forwarded-For` → `X-Real-IP` → Socket 地址提取调用方 IP。
- 支持 `provider=auto|ip2region|ipsb` 与 `enrich=1`。

### 2. 批量查询（纯离线极速路径）

```http
POST /ip/v1/batch
Content-Type: application/json

{"ips": ["223.5.5.5", "2001:4860:4860::8888", "10.0.0.1"]}
```

同时支持 `GET /ip/v1/batch?ips=223.5.5.5,10.0.0.1`，单次默认上限 `100`（`BATCH_MAX_SIZE`）。

### 3. 自检访客信息

```http
GET /ip/v1/self
```

返回访问方 IP 归属地以及基于 `User-Agent` 解析的 `device`、`browser`、`os` 和 `timestamp`。

### 4. 健康检查与手动热更新

```http
GET /healthz
# 别名：GET /ip/healthz
```

需显式配置 `ADMIN_TOKEN` 后方可触发手动同步并热重载内存库：

```http
POST /ip/v1/admin/sync
Authorization: Bearer <ADMIN_TOKEN>
```

---

## 环境变量说明

完整配置见 [`.env.example`](.env.example)：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `18081` | 监听端口 |
| `XDB_CACHE_POLICY` | `content` | `content`（全内存约 48 MB，性能最优）/ `vectorIndex` / `file` |
| `XDB_AUTO_UPDATE` | `true` | 是否开启定时检查更新与内存热重载 |
| `XDB_UPDATE_INTERVAL_HOURS` | `168` | 更新周期（小时，默认 7 天） |
| `XDB_V4_URL` / `XDB_V6_URL` | 官方 GitHub Raw | 支持逗号分隔多镜像地址按顺序回退 |
| `IPSB_ENABLED` | `true` | 是否启用 `api.ip.sb/geoip` 增强 |
| `IPSB_MODE` | `auto` | `auto`（境外/缺字段）\| `enrich`（全量）\| `fallback`（未命中兜底）\| `off` |
| `IPSB_CACHE_TTL_SECONDS` | `86400` | `ip.sb` 结果缓存时长（24 小时） |
| `API_KEY` | 空 | 可选访问密钥（逗号分隔），支持 `Bearer` 或 `X-API-Key` |
| `ADMIN_TOKEN` | 空 | 可选管理密钥，用于开启 `POST /ip/v1/admin/sync` |
| `TRUST_PROXY_HEADERS` | `true` | 是否信任反代头中的客户端 IP |

## 致谢与许可

- 离线核心库与绑定基于 [`lionsoul2014/ip2region`](https://github.com/lionsoul2014/ip2region)（`ip2region.js`，ISC 协议）。
- 在线 ASN / 泛播补全可选对接 [`api.ip.sb`](https://ip.sb/api/)（公共接口单 IP 限频 100 次/分、5 次/秒，自部署建议保持缓存开启）。
- 本项目基于 [MIT License](LICENSE) 开源。
