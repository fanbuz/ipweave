# Contributing to ipweave

Thanks for considering a contribution!

## Local Setup

Requires Node.js >= 18:

```sh
npm install
npm run sync-xdb
npm test
```

`data/*.xdb` and optional `.mmdb` files are intentionally excluded from Git to keep repository history lightweight. `npm run sync-xdb` downloads and verifies the official `ip2region` v4/v6 databases locally.

## Guidelines

1. Keep runtime dependencies minimal (`ip2region.js`, `maxmind`, and Node.js built-ins).
2. Unit and integration tests must run cleanly offline (mock external `fetch` calls and isolate `MMDB_*` paths unless testing MMDB explicitly).
3. Follow the `.editorconfig` rules (2-space indent, LF line endings, UTF-8).
4. Never commit `.env` files, API tokens, or real internal infrastructure addresses.
