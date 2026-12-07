# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in **ipweave** (such as an authentication bypass, header spoofing issue, SSRF vector, or dependency vulnerability), please **do not** open a public issue.

Instead, please report it privately via [GitHub Security Advisories](https://github.com/fanbuz/ipweave/security/advisories/new).

## Deployment Hardening Notes

- Set `API_KEY` when exposing `ipweave` to untrusted networks.
- Keep `ADMIN_TOKEN` unset unless you explicitly need remote `POST /ip/v1/admin/sync` triggers, and never reuse `API_KEY` as `ADMIN_TOKEN`.
- Set `TRUST_PROXY_HEADERS=false` if `ipweave` is reachable directly without a trusted reverse proxy stripping spoofed `CF-Connecting-IP` / `X-Forwarded-For` / `X-Real-IP` headers.
