# Changelog

All notable changes to this project will be documented in this file.

## [1.1.1] - 2026-12-07

### Security
- **Fail-Closed Proxy & Rate-Limit Hardening**: Changed `TRUST_PROXY_HEADERS` default to `false`; required non-empty `TRUSTED_PROXIES` CIDR match before honoring proxy headers; gated `CF-Connecting-IP` behind explicit `TRUST_CF_HEADER=true`; stopped leftwards `X-Forwarded-For` traversal on malformed hops and parsed `ip:port` / `[ipv6]:port` proxy hops cleanly.
- **Rate Limiter Partition & Memory Bounds**: Prevented unauthenticated `X-API-Key` headers from partitioning rate-limit buckets when `API_KEY` is unset; bounded bucket map growth via `RATE_LIMIT_MAX_BUCKETS`; validated HTTP methods before rate-limiting and weighted `/ip/v1/batch` rate-limit consumption by unique valid IP count.
- **Caching & CORS Hardening**: Used trimmed `ip` query parameter before assigning `Cache-Control`, switched authenticated lookup responses (`API_KEY` configured) to `Cache-Control: private, max-age=3600`, and always emitted `Vary: Origin` when `ALLOWED_ORIGINS` is restricted.
- **Admin & Surface Controls**: Prioritized `X-Admin-Token` over `Authorization: Bearer` on `POST /ip/v1/admin/sync`, added optional `METRICS_TOKEN` protection for `/metrics` and `PLAYGROUND_ENABLED` toggle for `/`, redacted URL query/credentials in sync/upstream error telemetry, and replaced browser UA spoofing with an honest `ipweave/1.1.1` user-agent.

### Fixed
- **Lookup Semantics & IPv6 Normalization**: Returned `404 REGION_NOT_FOUND` (instead of `503 XDB_NOT_LOADED`) when offline databases are loaded with no record for a valid IP; added hex `::ffff:xxxx:yyyy` IPv4-mapped decoding, RFC 5737 / `100::/64` / NAT64 `64:ff9b::/96` private/reserved IP checks, and `0` country-code handling in `parseRegionString`.
- **Atomic Reload & Resilient XDB Sync**: Made `RegionService.reloadXdb()` and `MmdbProvider` prepare-before-swap atomic and added `cacheEpoch` protection against stale in-flight cache writes; continued per-target `.xdb` syncing (and reloading updated targets) on partial failure, supported `XDB_MAX_MB` streaming size limits, and queued forced `/admin/sync` over background runs.
- **HTTP Body Limits & Observability**: Fixed `readJsonBody` to return clean `413 PAYLOAD_TOO_LARGE` and `400 INVALID_JSON` responses without premature socket resets; added `/readyz` (& `/ip/readyz`) readiness probe used by Docker `HEALTHCHECK`; split Prometheus `ipweave_lookups_total` vs `ipweave_lookup_sources_total` and exposed upstream hit/cooldown/rate-limit counters; brought `/openapi.json`, `.env.example`, Playground providers, localized `i18n`, CI workflows, and Dependabot config up to parity.

## [1.1.0] - 2026-12-07

### Added
- **Pluggable Multi-Upstream Pipeline**: Added `ipwho.is` automatic failover alongside `api.ip.sb` (`ONLINE_PROVIDERS`), optional offline MaxMind/DB-IP `.mmdb` reader (`MmdbProvider`), and zero-network `provider=cached` lookup mode.
- **Gateway Security & Rate Limiting**: Added `TRUSTED_PROXIES` CIDR verification with right-to-left `X-Forwarded-For` parsing to resist header spoofing, plus sliding-window `RATE_LIMIT_RPM` inbound protection.
- **Network Type & Risk Intelligence**: Added offline `NetworkClassifier` returning `usageType` (`hosting` / `isp` / `business` / `crawler` / `tor` / `reserved` / `unknown`), `isHosting`, `isAnycast`, `isTor`, and `isCrawler` (with optional `RISK_CIDR_PATH` reload support).
- **Enhanced Batch Endpoint**: Added request-level IP deduplication, optional `provider` / `lang` / `fields` projection support on `/ip/v1/batch`.
- **Observability, Localization & DX**: Added Prometheus `/metrics`, OpenAPI 3.1.0 `/openapi.json`, embedded `/` Web Playground, `lang=zh|en|auto` normalization, and `AGENTS.md`.

## [1.0.0] - 2026-12-07

### Added
- Hybrid GeoIP lookup combining offline `ip2region` v3 (`IPv4` + `IPv6`) with conditional `api.ip.sb/geoip` live ASN/timezone/coordinate enrichment (`auto`, `enrich`, `fallback`, `off` modes).
- Automatic `.xdb` database updater (`XdbUpdater`) with multi-mirror fallback, conditional `ETag`/`Last-Modified` checks, SHA-256 verification, atomic file replacement, and zero-downtime in-memory searcher hot reload.
- Optional constant-time `API_KEY` protection for query endpoints and `ADMIN_TOKEN`-gated `POST /ip/v1/admin/sync` endpoint.
- Multi-arch (`linux/amd64`, `linux/arm64`) Dockerfile, Docker Compose setup with persistent volume, and GitHub Actions CI/GHCR workflows.
