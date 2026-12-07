# Changelog

All notable changes to this project will be documented in this file.

## [1.0.0] - 2026-12-07

### Added
- Hybrid GeoIP lookup combining offline `ip2region` v3 (`IPv4` + `IPv6`) with conditional `api.ip.sb/geoip` live ASN/timezone/coordinate enrichment (`auto`, `enrich`, `fallback`, `off` modes).
- Automatic `.xdb` database updater (`XdbUpdater`) with multi-mirror fallback, conditional `ETag`/`Last-Modified` checks, SHA-256 verification, atomic file replacement, and zero-downtime in-memory searcher hot reload.
- Optional constant-time `API_KEY` protection for query endpoints and `ADMIN_TOKEN`-gated `POST /ip/v1/admin/sync` endpoint.
- Multi-arch (`linux/amd64`, `linux/arm64`) Dockerfile, Docker Compose setup with persistent volume, and GitHub Actions CI/GHCR workflows.
