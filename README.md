# ipweave

[English](README.md) | [简体中文](README.zh-CN.md)

[![CI](https://github.com/fanbuz/ipweave/actions/workflows/ci.yml/badge.svg)](https://github.com/fanbuz/ipweave/actions/workflows/ci.yml)
[![Docker](https://github.com/fanbuz/ipweave/actions/workflows/docker.yml/badge.svg)](https://github.com/fanbuz/ipweave/actions/workflows/docker.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

Microsecond GeoIP gateway weaving offline [`ip2region`](https://github.com/lionsoul2014/ip2region) (`IPv4 + IPv6`) with live [`ip.sb`](https://ip.sb/api/) ASN & timezone enrichment and zero-downtime hot reload.

## Why ipweave?

- **Hybrid Dual-Engine Architecture**: Offline `ip2region` v3 (`content` full in-memory mode, microsecond latency) handles domestic lookups and high-volume batches with zero external quota usage, while `api.ip.sb/geoip` automatically enriches overseas/anycast IPs and missing fields with `asn`, `asnOrganization`, `timezone`, and coordinates.
- **Anycast & Cross-Region Consistency**: Keeps authoritative Chinese hierarchy for CN lookups without English overwrites, and adopts `ip.sb`'s cohesive geo tuple when outside CN or when BGP anycast differs from stale WHOIS records.
- **Self-Healing Rate & Circuit Protection**: Built-in 24h cache, single-flight request coalescing, sliding-window pacing (`<4 req/s`, `<80 req/min`), and `429/403` cooldown circuit breaker that silently degrades back to offline `ip2region`.
- **Zero-Downtime `.xdb` Hot Reload**: Conditional HTTP checks (`ETag` / `Last-Modified`), multi-mirror fallback URLs, SHA-256 + `verifyFromFile()` header verification, atomic rename, and live in-memory searcher swap without restarting the container.
- **Production Guardrails**: RFC1918/reserved-IP interception, optional constant-time `API_KEY` authentication, `ADMIN_TOKEN`-gated manual sync, and tiny Alpine container footprint.

---

## Quick Start

### Deploy with an AI Agent (One Prompt)

Hand this repository to your coding agent (Claude Code, Codex, etc.) and paste:

> Read `https://github.com/fanbuz/ipweave` and `AGENTS.md`, deploy `ipweave` on my server via Docker (port `18081`, persistent `ipweave-data` volume), verify `/healthz` and IPv4/IPv6/batch endpoints, and send back the access URL and test output.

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

> **Note**: `.xdb` binaries (~46 MB combined) are excluded from Git and automatically downloaded into Docker images or on first startup when `XDB_UPDATE_ON_START_IF_MISSING=true`.

---

## API Reference

### 1. Single IP Lookup

```http
GET /ip/v1/lookup?ip=223.5.5.5
# Compatibility alias: GET /ip/v1/region?ip=223.5.5.5
```

Query parameters:
- `ip` (optional): IPv4, IPv6, or `::ffff:x.x.x.x`. If omitted, extracts client IP from `CF-Connecting-IP` → `X-Forwarded-For` → `X-Real-IP` → socket address.
- `provider` (optional): `auto` (default) | `ip2region` (force offline only) | `ipsb` (force live enrichment).
- `enrich` (optional): `1` / `true` behaves like `provider=ipsb`.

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
    "source": "ip2region-v4+ip.sb"
  }
}
```

### 2. Batch Lookup (Offline Fast Path)

```http
POST /ip/v1/batch
Content-Type: application/json

{"ips": ["223.5.5.5", "2001:4860:4860::8888", "10.0.0.1"]}
```

Also accepts `GET /ip/v1/batch?ips=223.5.5.5,10.0.0.1`. Default limit: `100` IPs per request (`BATCH_MAX_SIZE`).

### 3. Self Inspection (Client GeoIP + User-Agent)

```http
GET /ip/v1/self
```

Returns GeoIP fields alongside parsed `device`, `browser`, `os`, and ISO `timestamp`.

### 4. Health & Admin Hot Sync

```http
GET /healthz
# Alias: GET /ip/healthz
```

Optional manual database sync & hot reload (only active when `ADMIN_TOKEN` is configured):

```http
POST /ip/v1/admin/sync
Authorization: Bearer <ADMIN_TOKEN>
```

---

## Configuration

See [`.env.example`](.env.example) for the complete list. Key environment variables:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `18081` | Listening port |
| `XDB_CACHE_POLICY` | `content` | `content` (~48 MB RAM, fastest) / `vectorIndex` / `file` |
| `XDB_AUTO_UPDATE` | `true` | Enable periodic background `.xdb` updates & hot reload |
| `XDB_UPDATE_INTERVAL_HOURS` | `168` | Update check interval in hours (default 7 days) |
| `XDB_V4_URL` / `XDB_V6_URL` | Official GitHub Raw | Comma-separated fallback mirror URLs supported |
| `IPSB_ENABLED` | `true` | Enable `api.ip.sb/geoip` integration |
| `IPSB_MODE` | `auto` | `auto` (overseas/incomplete) \| `enrich` \| `fallback` \| `off` |
| `IPSB_CACHE_TTL_SECONDS` | `86400` | Cache duration for `ip.sb` enrichment (24h) |
| `API_KEY` | empty | Optional comma-separated keys (`Authorization: Bearer` or `X-API-Key`) |
| `ADMIN_TOKEN` | empty | Optional token enabling `POST /ip/v1/admin/sync` |
| `TRUST_PROXY_HEADERS` | `true` | Trust `CF-Connecting-IP` / `X-Forwarded-For` / `X-Real-IP` |

> **Deploy behind HTTPS**: If called directly from browser JavaScript on HTTPS sites, proxy `/ip/` through your reverse proxy (e.g., Nginx/Caddy) to avoid mixed-content blocking and expose clean client headers.

---

## Acknowledgments & Data Sources

- Offline database & bindings powered by [`lionsoul2014/ip2region`](https://github.com/lionsoul2014/ip2region) (`ip2region.js`, ISC license).
- Live ASN, timezone, and anycast enrichment powered optionally by [`api.ip.sb`](https://ip.sb/api/) (public tier rate limit: 100 req/min, 5 req/s per egress IP; please keep caching enabled when self-hosting).

## License

[MIT](LICENSE)
