# ipweave

[English](README.md) | [简体中文](README.zh-CN.md)

[![CI](https://github.com/fanbuz/ipweave/actions/workflows/ci.yml/badge.svg)](https://github.com/fanbuz/ipweave/actions/workflows/ci.yml)
[![Docker](https://github.com/fanbuz/ipweave/actions/workflows/docker.yml/badge.svg)](https://github.com/fanbuz/ipweave/actions/workflows/docker.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

融合离线 [`ip2region`](https://github.com/lionsoul2014/ip2region)（`IPv4 + IPv6` 双库）、可选离线 [`GeoLite2 / DB-IP`](https://dev.maxmind.com/geoip/geolite2-free-geolocation-data) `.mmdb` 与多在线源（[`ip.sb`](https://ip.sb/api/) → [`ipwho.is`](https://ipwho.is/) 容灾）的微秒级 IP 情报网关——内置网络用途/风险识别、可信代理校验、限流、Prometheus `/metrics` 与零停机热更新。

## 核心特性

- **可插拔多源聚合链**：国内与批量查询优先走全内存 `ip2region` v3（微秒级响应、零外网配额消耗）；支持叠加本地 `.mmdb`（`GeoLite2-City` / `GeoLite2-ASN`）以及有序在线补全容灾链（`api.ip.sb` → `ipwho.is`）。
- **跨区广播防错位**：中国区（含 `CN/HK/MO/TW`）严格保留中文省市区层级不被英文覆盖；非中国区或 BGP 泛播与老旧 WHOIS 不一致时，整体采用更准确的上游地理层级，避免“跨国拼接地名”。
- **网络用途与风险标签**：纯离线分类器输出 `usageType`（`hosting` / `isp` / `business` / `crawler` / `tor` / `reserved` / `unknown`）、`isHosting`、`isAnycast`、`isTor`、`isCrawler`（支持 `RISK_CIDR_PATH` 自定义 CIDR 规则热重载）。
- **网关级安全与流量治理**：支持 `TRUSTED_PROXIES` CIDR 白名单（从右向左剥离可信代理跳数防头伪造）、入站 `RATE_LIMIT_RPM` 限流、常量时间 `API_KEY` 鉴权与 `ADMIN_TOKEN` 保护的热重载入口。
- **零停机 `.xdb` 自动热更新**：支持多镜像回退、`ETag` / `Last-Modified` 条件请求、`SHA-256` + `verifyFromFile()` 校验、原子替换以及搜索器/缓存无缝切换。
- **可观测性与开发者体验**：内置 Prometheus `/metrics`、OpenAPI 3.1.0 `/openapi.json`、`/` 单页 Web 调试台、批内 IP 去重 + `fields` 裁剪以及 `lang=zh|en|auto` 中英文统一输出。

---

## 快速启动

### AI Agent 一句话部署

直接把本仓库交给你的 AI Agent（Claude Code / Codex 等），发送下面这句话即可：

> 请读取 `https://github.com/fanbuz/ipweave` 和仓库中的 `AGENTS.md`，帮我在目标服务器上用 Docker 部署好 `ipweave`（端口 `18081`、开启持久化卷并按环境配置 `.env`），完成后实测 `/healthz`、`/metrics` 与国内外 IPv4/IPv6/批量接口并把状态汇报给我。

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

> **提示**：`.xdb`（约 46 MB）与可选 `.mmdb` 二进制库不提交进 Git；Docker 构建会自动拉取 `.xdb` 打进镜像，以空目录启动且开启 `XDB_UPDATE_ON_START_IF_MISSING=true` 时也会自动拉取就绪。默认 `ONLINE_MODE=auto` 下非中国区或字段缺失的公网 IP 会请求外部 `api.ip.sb` / `ipwho.is` 补全 ASN 与城市；零外网/严格隐私环境请设置 `ONLINE_MODE=off`（或 `IPSB_MODE=off`）。

---

## 接口文档

### 1. 单个 IP 查询

```http
GET /ip/v1/lookup?ip=8.8.8.8
# 兼容别名：GET /ip/v1/region?ip=8.8.8.8
```

常用查询参数：
- `ip`（可选）：IPv4、IPv6 或 `::ffff:x.x.x.x`。省略或为空白时仅在 `TRUST_PROXY_HEADERS=true` 且直连代理匹配 `TRUSTED_PROXIES` 时解析代理头（`CF-Connecting-IP` 另需显式开启 `TRUST_CF_HEADER=true`），否则回退 Socket 地址。
- `provider`（可选）：`auto`（默认）| `ip2region` | `mmdb` | `cached`（零外网复用缓存）| `ipsb` | `ipwhois` | `enrich`。
- `enrich`（可选）：`1` / `true` 等价于强制线上补全。
- `lang`（可选）：`auto`（默认）| `zh`（统一中文国家/省市）| `en`（统一英文）。
- `fields`（可选）：按需裁剪字段，如 `fields=ip,countryCode,location,asn,usageType`。

### 2. 批量查询（支持批内去重）

```http
POST /ip/v1/batch?lang=zh&fields=ip,countryCode,location,asn
Content-Type: application/json

{"ips": ["223.5.5.5", "223.5.5.5", "2001:4860:4860::8888", "10.0.0.1"]}
```

同一批次内重复 IP 会先去重再查询并按原顺序回填。同时支持 `GET /ip/v1/batch?ips=...` 与 `provider=cached`（直接复用已缓存 ASN 而不发新请求）。

### 3. Web 调试台、监控与管理接口

- `GET /` — 零依赖内置单页 GeoIP 调试台（可通过 `PLAYGROUND_ENABLED=false` 关闭）
- `GET /ip/v1/self` — 返回访客自身 IP 归属地及 `device` / `browser` / `os` / `timestamp`
- `GET /openapi.json` — OpenAPI 3.1.0 接口描述文档
- `GET /healthz`（`GET /ip/healthz`）— 进程存活与子系统状态 JSON
- `GET /readyz`（`GET /ip/readyz`）— 就绪检查（加载 `.xdb` 或 `.mmdb` 返回 `200`，否则 `503`；Docker `HEALTHCHECK` 使用）
- `GET /metrics` — Prometheus / OpenMetrics 监控指标（支持可选 `METRICS_TOKEN` 鉴权）
- `POST /ip/v1/admin/sync` — 需显式配置 `ADMIN_TOKEN` 方可触发手动库更新与热重载

---

## 环境变量说明

完整配置见 [`.env.example`](.env.example)：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `18081` | 监听端口 |
| `PLAYGROUND_ENABLED` | `true` | 是否开放 `/` 内置 Web 调试台（`false` 返回 `404`） |
| `DEFAULT_LANG` | `auto` | 默认输出语言规范（`auto` \| `zh` \| `en`） |
| `XDB_CACHE_POLICY` | `content` | `content`（全内存约 48 MB，性能最优）/ `vectorIndex` / `file` |
| `XDB_AUTO_UPDATE` | `true` | 是否开启定时检查更新与内存热重载 |
| `XDB_UPDATE_INTERVAL_HOURS` | `168` | 更新周期（小时，默认 7 天） |
| `XDB_MAX_MB` | `128` | 单次 `.xdb` 下载允许的最大体积（MiB） |
| `XDB_V4_URL` / `XDB_V6_URL` | 官方 GitHub Raw | 支持逗号分隔多镜像地址按顺序回退 |
| `MMDB_CITY_PATH` / `MMDB_ASN_PATH` | `./data/GeoLite2-*.mmdb` | 可选挂载离线 `.mmdb` 数据库 |
| `RISK_CIDR_PATH` | `./data/risk-cidrs.json` | 可选自定义 `{ tor, hosting, crawler, anycast }` CIDR JSON |
| `ONLINE_MODE`（`IPSB_MODE`） | `auto` | `auto` \| `enrich` \| `fallback` \| `off` |
| `ONLINE_PROVIDERS` | `ipsb,ipwhois` | 在线补全容灾顺序链 |
| `TRUST_PROXY_HEADERS` | `false` | 是否启用代理头提取（未配 `TRUSTED_PROXIES` 时默认 fail-closed 忽略） |
| `TRUSTED_PROXIES` | 空 | 可信代理 CIDR 白名单（启用 `TRUST_PROXY_HEADERS=true` 时必填） |
| `TRUST_CF_HEADER` | `false` | 是否信任 `CF-Connecting-IP`（仅 Cloudflare 前置代理场景开启） |
| `RATE_LIMIT_RPM` | `0` | 入站每客户端每分钟请求上限（`0` 不限制；批量接口按去重有效 IP 数扣减配额） |
| `RATE_LIMIT_MAX_BUCKETS` | `10000` | 限流器客户端桶 LRU 最大容量 |
| `API_KEY` | 空 | 可选访问密钥（逗号分隔），支持 `Bearer` 或 `X-API-Key` |
| `ADMIN_TOKEN` | 空 | 可选管理密钥，用于开启 `POST /ip/v1/admin/sync` |
| `METRICS_TOKEN` | 空 | 可选监控密钥，保护 `/metrics`（支持 `Bearer` 或 `X-Metrics-Token`） |

## 致谢与许可

- 离线核心库与绑定基于 [`lionsoul2014/ip2region`](https://github.com/lionsoul2014/ip2region)（`ip2region.js`，ISC 协议），可选 MMDB 读取基于 [`maxmind`](https://www.npmjs.com/package/maxmind)（MIT 协议）。
- 若自行挂载 MaxMind GeoLite2（[CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/)）或 DB-IP Lite（[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)）等第三方 MMDB 库，请遵循对应数据署名与授权要求。
- 在线 ASN / 泛播补全可选对接 [`api.ip.sb`](https://ip.sb/api/) 与 [`ipwho.is`](https://ipwho.is/)。
- 本项目基于 [MIT License](LICENSE) 开源。
