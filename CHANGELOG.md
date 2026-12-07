# Changelog

All notable changes to this project will be documented in this file.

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
