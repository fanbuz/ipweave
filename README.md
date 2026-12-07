# ipweave

[English](README.md) | [简体中文](README.zh-CN.md)

[![CI](https://github.com/fanbuz/ipweave/actions/workflows/ci.yml/badge.svg)](https://github.com/fanbuz/ipweave/actions/workflows/ci.yml)
[![Docker](https://github.com/fanbuz/ipweave/actions/workflows/docker.yml/badge.svg)](https://github.com/fanbuz/ipweave/actions/workflows/docker.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

Microsecond GeoIP gateway weaving offline [`ip2region`](https://github.com/lionsoul2014/ip2region) (`IPv4 + IPv6`) and optional [`GeoLite2 / DB-IP`](https://dev.maxmind.com/geoip/geolite2-free-geolocation-data) `.mmdb` databases with live multi-provider ASN enrichment ([`ip.sb`](https://ip.sb/api/) → [`ipwho.is`](https://ipwho.is/)), risk/network classification, Prometheus metrics, and zero-downtime hot reload.

## Why ipweave?

- **Pluggable Multi-Upstream Pipeline**: Offline `ip2region` v3 (`content` full in-memory mode) handles domestic lookups in microseconds with zero external quota usage, optionally enriched by local `.mmdb` (`GeoLite2-City` / `GeoLite2-ASN`) and an ordered online failover chain (`api.ip.sb` → `ipwho.is`).
- **Anycast & Cross-Region Consistency**: Preserves authoritative Chinese province/city hierarchy inside CN without English overwrites, and adopts cohesive upstream geo tuples outside CN or when BGP anycast differs from stale WHOIS entries.
- **Network Type & Risk Intelligence**: Built-in offline classifier exposes `usageType` (`hosting` / `isp` / `business` / `crawler` / `tor` / `reserved` / `unknown`), `isHosting`, `isAnycast`, `isTor`, and `isCrawler` (extensible via `RISK_CIDR_PATH`).
- **Gateway Security & Traffic Control**: Supports `TRUSTED_PROXIES` CIDR verification with right-to-left `X-Forwarded-For` parsing, inbound per-client `RATE_LIMIT_RPM`, constant-time `API_KEY` auth, and `ADMIN_TOKEN`-gated hot reload.
- **Zero-Downtime `.xdb` Hot Reload**: Conditional HTTP checks (`ETag` / `Last-Modified`), multi-mirror URLs, SHA-256 + `verifyFromFile()`, atomic rename, and live searcher + MMDB + risk-rule reload.
- **Observability & Developer UX**: Prometheus `/metrics`, OpenAPI 3.1.0 `/openapi.json`, embedded `/` Web Playground, batch IP deduplication + `fields` projection, and `lang=zh|en|auto` output localization.

---

## Quick Start

### Deploy with an AI Agent (One Prompt)

Hand this repository to your coding agent (Claude Code, Codex, etc.) and paste:

> Read `https://github.com/fanbuz/ipweave` and `AGENTS.md`, deploy `ipweave` on my server via Docker (port `18081`, persistent `ipweave-data` volume), verify `/healthz`, `/metrics`, and IPv4/IPv6/batch endpoints, and send back the access URL and test output.

### Docker Compose (Recommended)

```sh
docker compose up -d
curl http://127.0.0.1:18081/healthz
curl 'http://127.0.0.1:18081/ip/v1/lookup?ip=223.5.5.5'
```

Or run the published multi-arch image directly (`linux/amd64`, `linux/arm64`):

```sh
docker run -d \
  --name ipweave \
  --restart unless-stopped \
  -p 18081:18081 \
  -v ipweave-data:/app/data \
  ghcr.io/fanbuz/ipweave:latest
```

### Local Node.js (`>= 18`)

```sh
npm install
npm run sync-xdb
npm test
npm start
```

> **Note**: `.xdb` (~46 MB combined) and optional `.mmdb` binaries are excluded from Git. `Dockerfile` automatically downloads `.xdb` databases into the image, and startup downloads missing `.xdb` files when `XDB_UPDATE_ON_START_IF_MISSING=true`. In default `ONLINE_MODE=auto`, non-CN or incomplete public IP lookups query external `api.ip.sb` / `ipwho.is` endpoints for ASN/city enrichment; set `ONLINE_MODE=off` (or `IPSB_MODE=off`) for strict zero-egress offline deployments.

---

## API Reference

### 1. Single IP Lookup

```http
GET /ip/v1/lookup?ip=8.8.8.8
# Compatibility alias: GET /ip/v1/region?ip=8.8.8.8
```

Query parameters:
- `ip` (optional): IPv4, IPv6, or `::ffff:x.x.x.x`. When omitted (or whitespace), extracts caller IP via configured proxy headers (only when `TRUST_PROXY_HEADERS=true` and socket IP matches `TRUSTED_PROXIES`; `CF-Connecting-IP` also requires `TRUST_CF_HEADER=true`) → socket address.
- `provider` (optional): `auto` (default) | `ip2region` (offline `.xdb`) | `mmdb` | `cached` (reuse already-cached ASN/geo with zero external I/O) | `ipsb` | `ipwhois` | `enrich`.
- `enrich` (optional): `1` / `true` behaves like `provider=ipsb`.
- `lang` (optional): `auto` (default) | `zh` | `en`.
- `fields` (optional): comma-separated field filter, e.g. `fields=ip,countryCode,location,asn,usageType`.

Example response (`HTTP 200`):

```json
{
  "code": 200,
  "success": true,
  "data": {
    "ip": "8.8.8.8",
    "version": 4,
    "isPrivate": false,
    "countryCode": "US",
    "country": "United States",
    "province": "California",
    "city": "Mountain View",
    "isp": "Google LLC",
    "location": "United States · California · Mountain View",
    "summary": "United States California Mountain View (Google LLC)",
    "raw": "United States|California|Mountain View|Google LLC|US",
    "asn": 15169,
    "asnOrganization": "Google LLC",
    "organization": "Google",
    "timezone": "America/Chicago",
    "latitude": 37.751,
    "longitude": -97.822,
    "usageType": "hosting",
    "isHosting": true,
    "isAnycast": true,
    "isTor": false,
    "isCrawler": false,
    "source": "ip2region-v4+ip.sb"
  }
}
```

### 2. Batch Lookup (Deduplicated)

```http
POST /ip/v1/batch?lang=zh&fields=ip,countryCode,location,isp
Content-Type: application/json

{"ips": ["223.5.5.5", "223.5.5.5", "2001:4860:4860::8888", "10.0.0.1"]}
```

Duplicate IPs within a batch are deduplicated before hitting searchers/caches. Also accepts `GET /ip/v1/batch?ips=...` and optional `provider` (`ip2region` default, or `cached` to reuse cached ASN metadata with zero outbound calls).

### 3. Self Inspection, Playground & Spec

- `GET /` — Built-in zero-dependency interactive GeoIP Playground (disable with `PLAYGROUND_ENABLED=false`)
- `GET /ip/v1/self` — Caller GeoIP + parsed `User-Agent` (`device`, `browser`, `os`, `timestamp`)
- `GET /openapi.json` — OpenAPI 3.1.0 specification
- `GET /healthz` (`GET /ip/healthz`) — Process liveness & subsystem status JSON
- `GET /readyz` (`GET /ip/readyz`) — Readiness check (`200` when `.xdb` or `.mmdb` is loaded, `503` otherwise; used by Docker `HEALTHCHECK`)
- `GET /metrics` — Prometheus / OpenMetrics exposition endpoint (optionally gated by `METRICS_TOKEN`)
- `POST /ip/v1/admin/sync` — Manual `.xdb` sync + hot reload (active only when `ADMIN_TOKEN` is set)

---

## Configuration

See [`.env.example`](.env.example) for the complete list. Key environment variables:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `18081` | Listening port |
| `PLAYGROUND_ENABLED` | `true` | Serve built-in `/` Web Playground (`false` returns `404`) |
| `DEFAULT_LANG` | `auto` | Default output normalization (`auto` \| `zh` \| `en`) |
| `XDB_CACHE_POLICY` | `content` | `content` (~48 MB RAM, fastest) / `vectorIndex` / `file` |
| `XDB_AUTO_UPDATE` | `true` | Enable periodic background `.xdb` updates & hot reload |
| `XDB_UPDATE_INTERVAL_HOURS` | `168` | Update check interval in hours (default 7 days) |
| `XDB_MAX_MB` | `128` | Max allowed `.xdb` download payload size per target (MiB) |
| `XDB_V4_URL` / `XDB_V6_URL` | Official GitHub Raw | Comma-separated fallback mirror URLs supported |
| `MMDB_CITY_PATH` / `MMDB_ASN_PATH` | `./data/GeoLite2-*.mmdb` | Optional offline MMDB databases |
| `RISK_CIDR_PATH` | `./data/risk-cidrs.json` | Optional custom `{ tor, hosting, crawler, anycast }` CIDR JSON |
| `ONLINE_MODE` (`IPSB_MODE`) | `auto` | `auto` \| `enrich` \| `fallback` \| `off` |
| `ONLINE_PROVIDERS` | `ipsb,ipwhois` | Ordered online enrichment failover chain |
| `TRUST_PROXY_HEADERS` | `false` | Enable parsing proxy headers (fail-closed without `TRUSTED_PROXIES`) |
| `TRUSTED_PROXIES` | empty | Comma-separated trusted proxy CIDRs required when `TRUST_PROXY_HEADERS=true` |
| `TRUST_CF_HEADER` | `false` | Trust `CF-Connecting-IP` from trusted proxies (Cloudflare-fronted setups only) |
| `RATE_LIMIT_RPM` | `0` | Inbound per-client requests/minute limit (`0` disables; batch charged by unique valid IPs) |
| `RATE_LIMIT_MAX_BUCKETS` | `10000` | LRU cap for per-client rate-limit buckets |
| `API_KEY` | empty | Optional comma-separated keys (`Authorization: Bearer` or `X-API-Key`) |
| `ADMIN_TOKEN` | empty | Optional token enabling `POST /ip/v1/admin/sync` |
| `METRICS_TOKEN` | empty | Optional token protecting `/metrics` (`Authorization: Bearer` or `X-Metrics-Token`) |

---

## Acknowledgments & Data Sources

- Offline database & bindings powered by [`lionsoul2014/ip2region`](https://github.com/lionsoul2014/ip2region) (`ip2region.js`, ISC license) and optional MaxMind MMDB reading via [`maxmind`](https://www.npmjs.com/package/maxmind) (MIT).
- If mounting third-party MMDB datasets such as MaxMind GeoLite2 ([CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/)) or DB-IP Lite ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)), comply with their respective attribution and licensing terms.
- Live ASN, timezone, and anycast enrichment powered optionally by [`api.ip.sb`](https://ip.sb/api/) (100 req/min, 5 req/s per egress IP) and [`ipwho.is`](https://ipwho.is/) (10,000 req/month free tier).

## License

[MIT](LICENSE)
