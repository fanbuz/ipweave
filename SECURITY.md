# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in **ipweave** (such as an authentication bypass, header spoofing issue, SSRF vector, or dependency vulnerability), please **do not** open a public issue.

Instead, please report it privately via [GitHub Security Advisories](https://github.com/fanbuz/ipweave/security/advisories/new).

## Deployment Hardening Notes

- Set `API_KEY` when exposing `ipweave` to untrusted networks.
- Keep `ADMIN_TOKEN` unset unless you explicitly need remote `POST /ip/v1/admin/sync` triggers, and never reuse `API_KEY` as `ADMIN_TOKEN`.
- Keep `TRUST_PROXY_HEADERS=false` (the default) when reachable directly without a reverse proxy; when enabling `TRUST_PROXY_HEADERS=true`, always configure `TRUSTED_PROXIES` with exact proxy IPs/CIDRs (empty `TRUSTED_PROXIES` fails closed).
- Leave `TRUST_CF_HEADER=false` unless traffic enters strictly through Cloudflare from a trusted proxy CIDR.
- Set `METRICS_TOKEN` and `PLAYGROUND_ENABLED=false` in hardened public or semi-trusted deployments.
