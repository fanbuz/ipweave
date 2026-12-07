# AGENTS.md — AI Agent Deployment & Maintenance Guide

This file helps coding agents (Claude Code, Codex, OpenClaw, Cursor, etc.) deploy, verify, and maintain **ipweave** cleanly on a target host.

## Deployment Playbook

1. **Inspect the host first** (OS arch, available runtime, Docker daemon config, and free port `18081`):
   - Check `docker --version`, `docker compose version`, and `/etc/docker/daemon.json` if present.
   - **Important**: If the host disables Docker bridge networking (for example `"bridge": "none"` or `"iptables": false` in `/etc/docker/daemon.json`), switch `docker-compose.yml` to `network_mode: host` and remove `ports:` instead of modifying global Docker daemon networking.
   - Check port availability (`ss -tulpn` or `lsof -i :18081`) before starting; never stop unrelated host services.

2. **Prepare configuration (`.env`)**:
   - Copy `.env.example` to `.env` (`chmod 600 .env`) and adjust only what the user asked for:
     - `PORT` (default `18081`)
     - `ONLINE_MODE` / `IPSB_MODE` (`auto` default; set `off` for strict zero-egress / air-gapped environments so non-CN lookups never hit external `api.ip.sb` / `ipwho.is`)
     - `XDB_AUTO_UPDATE` (`true` default) and optional fallback mirror URLs in `XDB_V4_URL` / `XDB_V6_URL` for hosts with restricted GitHub access
     - `API_KEY` / `ADMIN_TOKEN` / `METRICS_TOKEN` / `PLAYGROUND_ENABLED=false` when exposing beyond trusted private networks
     - `TRUST_PROXY_HEADERS` (`false` default) and `TRUSTED_PROXIES` (required non-empty CIDR list when `TRUST_PROXY_HEADERS=true`; leave `TRUST_CF_HEADER=false` unless fronted strictly by Cloudflare)

3. **Start the service**:
   - **Prebuilt GHCR image (fastest)**:
     `docker compose pull && docker compose up -d --no-build`
   - **Build locally or offline tarball import**:
     If the host cannot reach `ghcr.io` or `registry.npmjs.org`, build on the local workstation (`docker build --platform linux/amd64 -t ghcr.io/fanbuz/ipweave:latest .`), transfer via `docker save ... | gzip | ssh ... 'gunzip -c | docker load'`, and run `docker compose up -d --no-build`.
   - Keep the named volume `ipweave-data:/app/data` (or writable `uid=1000` directory) so `.xdb` auto-updates persist across restarts.

4. **Verify after deployment (mandatory)**:
   - Wait until container health is `healthy` (`docker inspect -f '{{.State.Health.Status}}' ipweave`, backed by `/readyz`).
   - Run live HTTP assertions against the deployed endpoint:
     - `GET /healthz` -> `200`, `status: "ok"`
     - `GET /readyz` -> `200`, `ipv4Loaded: true` (or `ipv6Loaded: true` / `mmdb.enabled: true`)
     - `GET /ip/v1/lookup?ip=223.5.5.5` -> `200`, CN region fields populated
     - `GET /ip/v1/lookup?ip=8.8.8.8` -> `200`, US fields (and `asn` if `ONLINE_MODE=auto` and outbound HTTPS works)
     - `GET /ip/v1/lookup?ip=2001:4860:4860::8888` -> `200`, `version: 6`
     - `GET /ip/v1/lookup?ip=10.0.0.1` -> `200`, `isPrivate: true`
     - `POST /ip/v1/batch` with `{"ips":["223.5.5.5","10.0.0.1"]}` -> `200`

5. **Security & cleanup**:
   - Do not leave temporary SSH sockets, password files, or unencrypted tokens on disk.
   - Do not commit `.env`, local `.mmdb` databases, or downloaded `data/*.xdb` binaries to Git.
