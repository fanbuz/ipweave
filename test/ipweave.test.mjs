import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../src/config.mjs'
import { RegionCache } from '../src/cache.mjs'
import { IpSbClient } from '../src/ipsb-client.mjs'
import { RegionService } from '../src/region-service.mjs'
import { createIpRegionServer } from '../src/server.mjs'
import { XdbUpdater } from '../src/xdb-updater.mjs'
import {
  extractClientIp,
  isPrivateOrReservedIp,
  normalizeIp,
  parseRegionString,
  parseUserAgent,
} from '../src/ip-utils.mjs'

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('normalizeIp handles IPv4, IPv6, mapped IPv4, brackets, and zone IDs', () => {
  assert.deepEqual(normalizeIp(' 223.5.5.5 '), { ip: '223.5.5.5', version: 4 })
  assert.deepEqual(normalizeIp('::ffff:223.5.5.5'), { ip: '223.5.5.5', version: 4 })
  assert.deepEqual(normalizeIp('fe80::1%en0'), { ip: 'fe80::1', version: 6 })
  assert.deepEqual(normalizeIp('[2400:3200::1]'), { ip: '2400:3200::1', version: 6 })
  assert.equal(normalizeIp('not-an-ip'), null)
  assert.equal(normalizeIp(''), null)
})

test('isPrivateOrReservedIp identifies RFC1918, loopback, CGNAT, and IPv6 local blocks', () => {
  assert.equal(isPrivateOrReservedIp('127.0.0.1', 4), true)
  assert.equal(isPrivateOrReservedIp('10.0.0.1', 4), true)
  assert.equal(isPrivateOrReservedIp('172.20.0.2', 4), true)
  assert.equal(isPrivateOrReservedIp('192.168.1.1', 4), true)
  assert.equal(isPrivateOrReservedIp('100.64.0.1', 4), true)
  assert.equal(isPrivateOrReservedIp('223.5.5.5', 4), false)

  assert.equal(isPrivateOrReservedIp('::1', 6), true)
  assert.equal(isPrivateOrReservedIp('fe80::1', 6), true)
  assert.equal(isPrivateOrReservedIp('fd12:3456::1', 6), true)
  assert.equal(isPrivateOrReservedIp('2400:3200::1', 6), false)
})

test('parseRegionString parses v3 5-field and legacy formats while dropping zero placeholders', () => {
  const cn = parseRegionString('中国|浙江省|杭州市|阿里|CN')
  assert.equal(cn.countryCode, 'CN')
  assert.equal(cn.country, '中国')
  assert.equal(cn.province, '浙江省')
  assert.equal(cn.city, '杭州市')
  assert.equal(cn.isp, '阿里')
  assert.equal(cn.location, '中国 · 浙江省 · 杭州市')
  assert.equal(cn.summary, '中国 浙江省 杭州市 (阿里)')

  const au = parseRegionString('Australia|Queensland|Brisbane|0|AU')
  assert.equal(au.countryCode, 'AU')
  assert.equal(au.isp, '')
  assert.equal(au.summary, 'Australia Queensland Brisbane')

  const legacy = parseRegionString('中国|0|北京市|北京市|腾讯')
  assert.equal(legacy.province, '北京市')
  assert.equal(legacy.city, '北京市')
  assert.equal(legacy.isp, '腾讯')
})

test('extractClientIp obeys CF -> XFF -> X-Real-IP -> socket precedence', () => {
  const req = {
    headers: {
      'cf-connecting-ip': '223.5.5.5',
      'x-forwarded-for': '8.8.8.8, 10.0.0.1',
      'x-real-ip': '1.1.1.1',
    },
    socket: { remoteAddress: '127.0.0.1' },
  }
  assert.deepEqual(extractClientIp(req, true), { ip: '223.5.5.5', version: 4 })
  assert.deepEqual(extractClientIp(req, false), { ip: '127.0.0.1', version: 4 })

  const reqXff = {
    headers: { 'x-forwarded-for': 'unknown, 2400:3200::1, 10.0.0.1' },
    socket: { remoteAddress: '127.0.0.1' },
  }
  assert.deepEqual(extractClientIp(reqXff, true), { ip: '2400:3200::1', version: 6 })
})

test('parseUserAgent detects common browsers and platforms', () => {
  const macChrome = parseUserAgent(
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  )
  assert.deepEqual(macChrome, { device: '桌面设备', browser: 'Chrome', os: 'macOS' })
})

test('RegionService + HTTP server offline endpoints (IPv4 / IPv6 / private / batch / self / errors)', async t => {
  const config = loadConfig(ROOT_DIR, {
    PORT: '0',
    XDB_CACHE_POLICY: 'content',
    CACHE_MAX_ENTRIES: '100',
    CACHE_TTL_SECONDS: '60',
    IPSB_MODE: 'off',
    XDB_AUTO_UPDATE: 'false',
  })
  const cache = new RegionCache({ maxEntries: config.cacheMaxEntries, ttlMs: config.cacheTtlMs })
  const regionService = new RegionService({ config, cache })
  const server = createIpRegionServer({ config, regionService })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.close()
    regionService.close()
  })

  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`

  const healthRes = await fetch(`${baseUrl}/healthz`)
  assert.equal(healthRes.status, 200)
  const health = await healthRes.json()
  assert.equal(health.status, 'ok')
  assert.equal(health.service, 'ipweave')
  assert.equal(health.ipv4Loaded, true)
  assert.equal(health.ipv6Loaded, true)

  const v4Res = await fetch(`${baseUrl}/ip/v1/lookup?ip=223.5.5.5`)
  assert.equal(v4Res.status, 200)
  const v4Json = await v4Res.json()
  assert.equal(v4Json.data.countryCode, 'CN')
  assert.equal(v4Json.data.province, '浙江省')
  assert.equal(v4Json.data.city, '杭州市')
  assert.equal(v4Json.data.isp, '阿里')

  // Repeat lookup hits LRU cache
  await fetch(`${baseUrl}/ip/v1/lookup?ip=223.5.5.5`)
  assert.equal(cache.snapshotStats().hits >= 1, true)

  const v6Res = await fetch(`${baseUrl}/ip/v1/lookup?ip=2400:3200::1`)
  assert.equal(v6Res.status, 200)
  const v6Json = await v6Res.json()
  assert.equal(v6Json.data.version, 6)
  assert.equal(v6Json.data.countryCode, 'CN')
  assert.equal(v6Json.data.city, '杭州市')

  const privRes = await fetch(`${baseUrl}/ip/v1/lookup?ip=10.0.0.1`)
  assert.equal(privRes.status, 200)
  const privJson = await privRes.json()
  assert.equal(privJson.data.isPrivate, true)

  const badRes = await fetch(`${baseUrl}/ip/v1/lookup?ip=999.999.1.1`)
  assert.equal(badRes.status, 400)
  assert.equal((await badRes.json()).errorCode, 'INVALID_IP')

  const selfRes = await fetch(`${baseUrl}/ip/v1/self`, {
    headers: {
      'CF-Connecting-IP': '8.8.8.8',
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
    },
  })
  assert.equal(selfRes.status, 200)
  const selfJson = await selfRes.json()
  assert.equal(selfJson.data.ip, '8.8.8.8')
  assert.equal(selfJson.data.countryCode, 'US')
  assert.equal(selfJson.data.browser, 'Chrome')

  const batchRes = await fetch(`${baseUrl}/ip/v1/batch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ips: ['119.29.29.29', '2001:4860:4860::8888', '192.168.1.10', 'bad-ip'],
    }),
  })
  assert.equal(batchRes.status, 200)
  const batchJson = await batchRes.json()
  assert.equal(batchJson.data.length, 4)
  assert.equal(batchJson.data[0].data.countryCode, 'CN')
  assert.equal(batchJson.data[1].data.countryCode, 'US')
  assert.equal(batchJson.data[2].data.isPrivate, true)
  assert.equal(batchJson.data[3].success, false)

  const optRes = await fetch(`${baseUrl}/ip/v1/lookup`, { method: 'OPTIONS' })
  assert.equal(optRes.status, 204)
  assert.equal(optRes.headers.get('access-control-allow-origin'), '*')
})

test('Hybrid ip2region + ip.sb skips CN in auto mode, fixes anycast mismatch, and honors query overrides', async t => {
  const fetchCalls = []
  const mockResponses = {
    '8.8.8.8': {
      ip: '8.8.8.8',
      country_code: 'US',
      country: 'United States',
      region: 'California',
      city: 'Mountain View',
      isp: 'Google',
      organization: 'Google',
      asn: 15169,
      asn_organization: 'Google LLC',
      timezone: 'America/Chicago',
      latitude: 37.751,
      longitude: -97.822,
    },
    '223.5.5.5': {
      ip: '223.5.5.5',
      country_code: 'CN',
      country: 'China',
      region: 'Zhejiang',
      city: 'Hangzhou',
      isp: 'Alibaba',
      organization: 'Alibaba Cloud',
      asn: 37963,
      asn_organization: 'Hangzhou Alibaba Advertising Co.,Ltd.',
      timezone: 'Asia/Shanghai',
      latitude: 30.2936,
      longitude: 120.1614,
    },
    '1.1.1.1': {
      ip: '1.1.1.1',
      country_code: 'SG',
      country: 'Singapore',
      region: 'Central Singapore',
      city: 'Singapore',
      isp: 'Cloudflare',
      organization: 'APNIC and Cloudflare DNS Resolver project',
      asn: 13335,
      asn_organization: 'Cloudflare, Inc.',
      timezone: 'Asia/Singapore',
      latitude: 1.3521,
      longitude: 103.8198,
    },
  }

  const ipSbClient = new IpSbClient({
    enabled: true,
    fetchImpl: async (url, init) => {
      fetchCalls.push({ url, ua: init?.headers?.['User-Agent'] })
      const ip = decodeURIComponent(url.split('/').pop())
      return new Response(JSON.stringify(mockResponses[ip]), { status: 200 })
    },
  })

  const config = loadConfig(ROOT_DIR, {
    PORT: '0',
    XDB_CACHE_POLICY: 'content',
    IPSB_ENABLED: 'true',
    IPSB_MODE: 'auto',
    XDB_AUTO_UPDATE: 'false',
  })
  const cache = new RegionCache({ maxEntries: 100, ttlMs: 60000 })
  const regionService = new RegionService({ config, cache, ipSbClient })
  const server = createIpRegionServer({ config, regionService })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.close()
    regionService.close()
  })

  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`

  // 1. Complete CN lookup stays offline in auto mode
  const cnAuto = await (await fetch(`${baseUrl}/ip/v1/lookup?ip=223.5.5.5`)).json()
  assert.equal(cnAuto.data.source, 'ip2region-v4')
  assert.equal(cnAuto.data.city, '杭州市')
  assert.equal(fetchCalls.length, 0)

  // 2. Overseas lookup enriches ASN & timezone with browser UA
  const usAuto = await (await fetch(`${baseUrl}/ip/v1/lookup?ip=8.8.8.8`)).json()
  assert.equal(usAuto.data.source, 'ip2region-v4+ip.sb')
  assert.equal(usAuto.data.asn, 15169)
  assert.equal(usAuto.data.asnOrganization, 'Google LLC')
  assert.equal(fetchCalls.length, 1)
  assert.match(fetchCalls[0].ua, /Mozilla\/5\.0/)

  // 3. Repeated lookup hits 24h ip.sb cache
  await fetch(`${baseUrl}/ip/v1/lookup?ip=8.8.8.8`)
  assert.equal(fetchCalls.length, 1)

  // 4. Explicit provider=ip2region forces offline only
  const usOffline = await (await fetch(`${baseUrl}/ip/v1/lookup?ip=8.8.8.8&provider=ip2region`)).json()
  assert.equal(usOffline.data.source, 'ip2region-v4')
  assert.equal(usOffline.data.asn, undefined)

  // 5. Explicit enrich=1 enriches CN IP while preserving Chinese geo labels
  const cnEnrich = await (await fetch(`${baseUrl}/ip/v1/lookup?ip=223.5.5.5&enrich=1`)).json()
  assert.equal(cnEnrich.data.source, 'ip2region-v4+ip.sb')
  assert.equal(cnEnrich.data.country, '中国')
  assert.equal(cnEnrich.data.province, '浙江省')
  assert.equal(cnEnrich.data.city, '杭州市')
  assert.equal(cnEnrich.data.isp, '阿里')
  assert.equal(cnEnrich.data.asn, 37963)
  assert.equal(fetchCalls.length, 2)

  // 6. Cross-region anycast (1.1.1.1: AU in ip2region vs SG in ip.sb) uses cohesive SG geo tuple
  const sgAnycast = await (await fetch(`${baseUrl}/ip/v1/lookup?ip=1.1.1.1`)).json()
  assert.equal(sgAnycast.data.countryCode, 'SG')
  assert.equal(sgAnycast.data.country, 'Singapore')
  assert.equal(sgAnycast.data.city, 'Singapore')
  assert.equal(sgAnycast.data.asn, 13335)
  assert.equal(sgAnycast.data.location, 'Singapore · Central Singapore')
})

test('IpSbClient coalesces concurrent calls and cools down gracefully on 429', async () => {
  let hits = 0
  let now = 100000
  const client = new IpSbClient({
    enabled: true,
    cooldownMs: 30000,
    nowFn: () => now,
    fetchImpl: async () => {
      hits += 1
      return new Response('rate limited', { status: 429 })
    },
  })

  const [a, b] = await Promise.all([client.lookup('1.1.1.1'), client.lookup('1.1.1.1')])
  assert.equal(a, null)
  assert.equal(b, null)
  assert.equal(hits, 1)

  const c = await client.lookup('8.8.8.8')
  assert.equal(c, null)
  assert.equal(hits, 1)
  assert.equal(client.getStatus().metrics.cooldownSkips, 1)

  const config = loadConfig(ROOT_DIR, { PORT: '0', IPSB_MODE: 'auto', XDB_AUTO_UPDATE: 'false' })
  const service = new RegionService({ config, cache: new RegionCache(), ipSbClient: client })
  try {
    const res = await service.lookup('8.8.8.8')
    assert.equal(res.countryCode, 'US')
    assert.equal(res.source, 'ip2region-v4')
  } finally {
    service.close()
  }
})

test('API_KEY & ADMIN_TOKEN auth plus XdbUpdater 304/mirror-fallback/hot-reload', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipweave-test-'))
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }))

  const v4Dest = path.join(tmpDir, 'ip2region_v4.xdb')
  const v6Dest = path.join(tmpDir, 'ip2region_v6.xdb')
  fs.copyFileSync(path.join(ROOT_DIR, 'data', 'ip2region_v4.xdb'), v4Dest)
  fs.copyFileSync(path.join(ROOT_DIR, 'data', 'ip2region_v6.xdb'), v6Dest)

  const v4Bytes = fs.readFileSync(v4Dest)
  const v6Bytes = fs.readFileSync(v6Dest)
  let syncCalls = 0

  const config = loadConfig(ROOT_DIR, {
    PORT: '0',
    XDB_V4_PATH: v4Dest,
    XDB_V6_PATH: v6Dest,
    XDB_V4_URL: 'https://mirror-down.invalid/v4.xdb,https://mirror-ok.invalid/v4.xdb',
    XDB_V6_URL: 'https://mirror-ok.invalid/v6.xdb',
    XDB_AUTO_UPDATE: 'false',
    IPSB_MODE: 'off',
    API_KEY: 'client-secret-1',
    ADMIN_TOKEN: 'admin-secret-2',
  })

  const cache = new RegionCache({ maxEntries: 100, ttlMs: 60000 })
  const regionService = new RegionService({ config, cache })
  const xdbUpdater = new XdbUpdater({
    config,
    regionService,
    fetchImpl: async (url, init) => {
      syncCalls += 1
      if (url.includes('mirror-down')) {
        throw new Error('simulated mirror timeout')
      }
      if (init?.headers?.['If-None-Match'] === '"v4-etag-1"' && url.endsWith('v4.xdb')) {
        return new Response(null, { status: 304 })
      }
      if (init?.headers?.['If-None-Match'] === '"v6-etag-1"' && url.endsWith('v6.xdb')) {
        return new Response(null, { status: 304 })
      }
      const body = url.endsWith('v4.xdb') ? v4Bytes : v6Bytes
      const etag = url.endsWith('v4.xdb') ? '"v4-etag-1"' : '"v6-etag-1"'
      return new Response(body, {
        status: 200,
        headers: { etag, 'last-modified': 'Mon, 07 Dec 2026 00:00:00 GMT' },
      })
    },
  })

  const server = createIpRegionServer({ config, regionService, xdbUpdater })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    xdbUpdater.stop()
    server.close()
    regionService.close()
  })

  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`

  // /healthz stays open without API_KEY
  assert.equal((await fetch(`${baseUrl}/healthz`)).status, 200)

  // Missing or wrong API_KEY -> 401
  assert.equal((await fetch(`${baseUrl}/ip/v1/lookup?ip=223.5.5.5`)).status, 401)
  assert.equal(
    (await fetch(`${baseUrl}/ip/v1/lookup?ip=223.5.5.5`, { headers: { 'X-API-Key': 'wrong' } })).status,
    401
  )

  // Valid API_KEY -> 200 and seeds cache
  const authed = await fetch(`${baseUrl}/ip/v1/lookup?ip=223.5.5.5`, {
    headers: { Authorization: 'Bearer client-secret-1' },
  })
  assert.equal(authed.status, 200)
  assert.equal(cache.snapshotStats().size, 1)

  // Admin sync without valid token -> 401
  assert.equal((await fetch(`${baseUrl}/ip/v1/admin/sync`, { method: 'POST' })).status, 401)

  // Valid admin sync falls back to working mirror, updates files, reloads searcher, clears cache
  const sync1 = await fetch(`${baseUrl}/ip/v1/admin/sync`, {
    method: 'POST',
    headers: { 'X-Admin-Token': 'admin-secret-2' },
  })
  assert.equal(sync1.status, 200)
  const sync1Json = await sync1.json()
  assert.equal(sync1Json.data.anyUpdated, true)
  assert.equal(sync1Json.data.reloaded, true)
  assert.equal(regionService.getStatus().metrics.xdbReloads, 1)
  assert.equal(cache.snapshotStats().size, 0)

  // Second sync receives 304 Not Modified and avoids redundant reload
  const sync2 = await fetch(`${baseUrl}/ip/v1/admin/sync`, {
    method: 'POST',
    headers: { 'X-Admin-Token': 'admin-secret-2' },
  })
  assert.equal(sync2.status, 200)
  const sync2Json = await sync2.json()
  assert.equal(sync2Json.data.anyUpdated, false)
  assert.equal(sync2Json.data.reloaded, false)
  assert.equal(sync2Json.data.results[0].status, 'not-modified')
  assert.equal(syncCalls >= 4, true)
})
