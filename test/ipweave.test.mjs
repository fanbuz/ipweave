import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../src/config.mjs'
import { RegionCache } from '../src/cache.mjs'
import { localizeGeoResult } from '../src/i18n.mjs'
import { IpSbClient } from '../src/ipsb-client.mjs'
import { MmdbProvider } from '../src/mmdb-provider.mjs'
import { NetworkClassifier } from '../src/network-classifier.mjs'
import { OnlineEnricher, UpstreamGeoClient } from '../src/online-providers.mjs'
import { InboundRateLimiter } from '../src/rate-limiter.mjs'
import { RegionService } from '../src/region-service.mjs'
import { createIpRegionServer } from '../src/server.mjs'
import { XdbUpdater } from '../src/xdb-updater.mjs'
import {
  extractClientIp,
  isPrivateOrReservedIp,
  normalizeIp,
  parseCidrList,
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

test('extractClientIp enforces TRUSTED_PROXIES CIDRs and right-to-left XFF anti-spoofing', () => {
  const trustedCidrs = parseCidrList('127.0.0.1,10.0.0.0/8,::1')

  // Direct socket is NOT trusted -> ignore forged headers completely
  const spoofedReq = {
    headers: {
      'cf-connecting-ip': '8.8.8.8',
      'x-forwarded-for': '8.8.8.8',
    },
    socket: { remoteAddress: '203.0.113.5' },
  }
  assert.deepEqual(extractClientIp(spoofedReq, true, trustedCidrs), { ip: '203.0.113.5', version: 4 })

  // Direct socket IS trusted -> skip right-most trusted proxy hops to pick real caller
  const proxiedReq = {
    headers: {
      'x-forwarded-for': '1.2.3.4, 223.5.5.5, 10.0.0.10',
    },
    socket: { remoteAddress: '127.0.0.1' },
  }
  assert.deepEqual(extractClientIp(proxiedReq, true, trustedCidrs), { ip: '223.5.5.5', version: 4 })

  // Backward compatible when trustedProxies is empty
  assert.deepEqual(extractClientIp(spoofedReq, true, []), { ip: '8.8.8.8', version: 4 })
})

test('parseUserAgent detects common browsers and platforms', () => {
  const macChrome = parseUserAgent(
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  )
  assert.deepEqual(macChrome, { device: '桌面设备', browser: 'Chrome', os: 'macOS' })
})

test('NetworkClassifier & localizeGeoResult classify hosting/anycast/isp/tor and translate zh/en', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipweave-risk-'))
  try {
    const riskFile = path.join(tmpDir, 'risk-cidrs.json')
    fs.writeFileSync(riskFile, JSON.stringify({ tor: ['198.51.100.77/32'] }))
    const classifier = new NetworkClassifier({ riskCidrPath: riskFile })

    assert.deepEqual(classifier.classify({ ip: '8.8.8.8', version: 4, isPrivate: false, asn: 15169, isp: 'Google LLC' }), {
      usageType: 'hosting',
      isHosting: true,
      isAnycast: true,
      isTor: false,
      isCrawler: false,
    })

    assert.deepEqual(classifier.classify({ ip: '198.51.100.77', version: 4, isPrivate: false, isp: 'Exit' }), {
      usageType: 'tor',
      isHosting: false,
      isAnycast: false,
      isTor: true,
      isCrawler: false,
    })

    assert.equal(classifier.classify({ ip: '223.5.5.5', version: 4, isPrivate: false, isp: '阿里' }).usageType, 'hosting')
    assert.equal(classifier.classify({ ip: '114.114.114.114', version: 4, isPrivate: false, isp: '电信' }).usageType, 'isp')
    assert.equal(classifier.classify({ ip: '10.0.0.1', version: 4, isPrivate: true }).usageType, 'reserved')

    const zhOut = localizeGeoResult(
      { countryCode: 'US', country: 'United States', province: 'California', city: 'Mountain View', isp: 'Google LLC', isPrivate: false },
      'zh'
    )
    assert.equal(zhOut.country, '美国')
    assert.equal(zhOut.province, '加利福尼亚州')
    assert.equal(zhOut.city, '山景城')

    const enOut = localizeGeoResult(
      { countryCode: 'CN', country: '中国', province: '浙江省', city: '杭州市', isp: '阿里', isPrivate: false },
      'en'
    )
    assert.equal(enOut.country, 'China')
    assert.equal(enOut.province, 'Zhejiang')
    assert.equal(enOut.isp, 'Alibaba Cloud')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('RegionService + HTTP server offline endpoints, playground, OpenAPI, Prometheus /metrics, and batch dedup', async t => {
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

  const pgRes = await fetch(`${baseUrl}/`)
  assert.equal(pgRes.status, 200)
  assert.match(pgRes.headers.get('content-type') || '', /text\/html/)
  assert.match(await pgRes.text(), /ipweave/)

  const specRes = await fetch(`${baseUrl}/openapi.json`)
  assert.equal(specRes.status, 200)
  const spec = await specRes.json()
  assert.equal(spec.openapi, '3.1.0')
  assert.equal(Boolean(spec.paths['/ip/v1/lookup']), true)

  const healthRes = await fetch(`${baseUrl}/healthz`)
  assert.equal(healthRes.status, 200)
  const health = await healthRes.json()
  assert.equal(health.status, 'ok')
  assert.equal(health.service, 'ipweave')
  assert.equal(health.ipv4Loaded, true)
  assert.equal(health.ipv6Loaded, true)

  const v4Res = await fetch(`${baseUrl}/ip/v1/lookup?ip=223.5.5.5&lang=en&fields=ip,countryCode,country,usageType,isAnycast`)
  assert.equal(v4Res.status, 200)
  const v4Json = await v4Res.json()
  assert.deepEqual(v4Json.data, {
    ip: '223.5.5.5',
    countryCode: 'CN',
    country: 'China',
    usageType: 'hosting',
    isAnycast: true,
  })

  // Duplicate IPs inside batch are deduplicated before calling lookup
  const beforeTotal = regionService.getStatus().metrics.totalLookups
  const batchRes = await fetch(`${baseUrl}/ip/v1/batch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ips: ['119.29.29.29', '119.29.29.29', '2001:4860:4860::8888', '192.168.1.10', 'bad-ip'],
    }),
  })
  assert.equal(batchRes.status, 200)
  const batchJson = await batchRes.json()
  assert.equal(batchJson.data.length, 5)
  assert.equal(batchJson.data[0].data.countryCode, 'CN')
  assert.equal(batchJson.data[1].data.countryCode, 'CN')
  assert.equal(batchJson.data[2].data.countryCode, 'US')
  assert.equal(batchJson.data[3].data.isPrivate, true)
  assert.equal(batchJson.data[4].success, false)
  // 3 unique valid IPs -> totalLookups increments by 3, not 4
  assert.equal(regionService.getStatus().metrics.totalLookups - beforeTotal, 3)

  const metricsRes = await fetch(`${baseUrl}/metrics`)
  assert.equal(metricsRes.status, 200)
  const metricsText = await metricsRes.text()
  assert.match(metricsText, /ipweave_lookups_total\{kind="all"\}/)
  assert.match(metricsText, /ipweave_http_request_duration_seconds_bucket/)
})

test('Multi-provider online chain: ipsb + ipwhois failover, provider=cached zero-I/O, anycast correction', async t => {
  const calls = []
  const ipsbClient = new UpstreamGeoClient({
    id: 'ipsb',
    cooldownMs: 30000,
    fetchImpl: async url => {
      calls.push(`ipsb:${url}`)
      const ip = decodeURIComponent(url.split('/').pop())
      if (ip === '8.8.4.4') {
        return new Response('rate limit', { status: 429 })
      }
      if (ip === '1.1.1.1') {
        return new Response(
          JSON.stringify({
            ip: '1.1.1.1',
            country_code: 'SG',
            country: 'Singapore',
            region: 'Central Singapore',
            city: 'Singapore',
            isp: 'Cloudflare',
            organization: 'Cloudflare',
            asn: 13335,
            asn_organization: 'Cloudflare, Inc.',
            timezone: 'Asia/Singapore',
          }),
          { status: 200 }
        )
      }
      return new Response(
        JSON.stringify({
          ip,
          country_code: 'US',
          country: 'United States',
          region: 'California',
          city: 'Mountain View',
          isp: 'Google',
          organization: 'Google',
          asn: 15169,
          asn_organization: 'Google LLC',
          timezone: 'America/Chicago',
        }),
        { status: 200 }
      )
    },
  })

  const ipwhoisClient = new UpstreamGeoClient({
    id: 'ipwhois',
    fetchImpl: async url => {
      calls.push(`ipwhois:${url}`)
      return new Response(
        JSON.stringify({
          ip: '8.8.4.4',
          success: true,
          country_code: 'US',
          country: 'United States',
          region: 'California',
          city: 'Mountain View',
          connection: { asn: 15169, org: 'Google LLC', isp: 'Google LLC' },
          timezone: { id: 'America/Los_Angeles' },
          latitude: 37.386,
          longitude: -122.083,
        }),
        { status: 200 }
      )
    },
  })

  const config = loadConfig(ROOT_DIR, {
    PORT: '0',
    ONLINE_MODE: 'auto',
    XDB_AUTO_UPDATE: 'false',
  })
  const enricher = new OnlineEnricher([ipsbClient, ipwhoisClient])
  const regionService = new RegionService({ config, cache: new RegionCache(), onlineEnricher: enricher })
  const server = createIpRegionServer({ config, regionService })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.close()
    regionService.close()
  })

  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`

  // 1. 1.1.1.1 enriched by ip.sb (fixes AU -> SG anycast)
  const sgRes = await (await fetch(`${baseUrl}/ip/v1/lookup?ip=1.1.1.1`)).json()
  assert.equal(sgRes.data.countryCode, 'SG')
  assert.equal(sgRes.data.source, 'ip2region-v4+ip.sb')
  assert.equal(sgRes.data.asn, 13335)

  // 2. 8.8.4.4 hits 429 on ip.sb -> automatically fails over to ipwho.is
  const failoverRes = await (await fetch(`${baseUrl}/ip/v1/lookup?ip=8.8.4.4`)).json()
  assert.equal(failoverRes.data.source, 'ip2region-v4+ipwho.is')
  assert.equal(failoverRes.data.asn, 15169)

  // 3. Batch with provider=cached merges cached ASN with ZERO new upstream calls
  const callsBefore = calls.length
  const cachedBatch = await (
    await fetch(`${baseUrl}/ip/v1/batch?provider=cached`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ips: ['1.1.1.1', '8.8.4.4', '8.8.8.8'] }),
    })
  ).json()
  assert.equal(calls.length, callsBefore)
  assert.equal(cachedBatch.data[0].data.asn, 13335)
  assert.equal(cachedBatch.data[1].data.asn, 15169)
  assert.equal(cachedBatch.data[2].data.source, 'ip2region-v4')

  // 4. Explicit provider=ip2region stays offline
  const offRes = await (await fetch(`${baseUrl}/ip/v1/lookup?ip=1.1.1.1&provider=ip2region`)).json()
  assert.equal(offRes.data.source, 'ip2region-v4')
  assert.equal(offRes.data.asn, undefined)
})

test('Inbound rate limiter, API_KEY/ADMIN_TOKEN auth, MmdbProvider disabled fallback, and XdbUpdater hot reload', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipweave-gw-'))
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }))

  const v4Dest = path.join(tmpDir, 'ip2region_v4.xdb')
  const v6Dest = path.join(tmpDir, 'ip2region_v6.xdb')
  fs.copyFileSync(path.join(ROOT_DIR, 'data', 'ip2region_v4.xdb'), v4Dest)
  fs.copyFileSync(path.join(ROOT_DIR, 'data', 'ip2region_v6.xdb'), v6Dest)

  const mmdb = new MmdbProvider({
    cityPath: path.join(tmpDir, 'missing-city.mmdb'),
    asnPath: path.join(tmpDir, 'missing-asn.mmdb'),
  })
  assert.equal(mmdb.enabled, false)

  const v4Bytes = fs.readFileSync(v4Dest)
  const v6Bytes = fs.readFileSync(v6Dest)

  const config = loadConfig(ROOT_DIR, {
    PORT: '0',
    XDB_V4_PATH: v4Dest,
    XDB_V6_PATH: v6Dest,
    XDB_V4_URL: 'https://mirror-down.invalid/v4.xdb,https://mirror-ok.invalid/v4.xdb',
    XDB_V6_URL: 'https://mirror-ok.invalid/v6.xdb',
    XDB_AUTO_UPDATE: 'false',
    ONLINE_MODE: 'off',
    API_KEY: 'client-secret-1',
    ADMIN_TOKEN: 'admin-secret-2',
    RATE_LIMIT_RPM: '2',
  })

  const cache = new RegionCache({ maxEntries: 100, ttlMs: 60000 })
  const regionService = new RegionService({ config, cache, mmdbProvider: mmdb })
  const xdbUpdater = new XdbUpdater({
    config,
    regionService,
    fetchImpl: async (url, init) => {
      if (url.includes('mirror-down')) throw new Error('simulated timeout')
      if (init?.headers?.['If-None-Match'] === '"v4-etag-1"' && url.endsWith('v4.xdb')) {
        return new Response(null, { status: 304 })
      }
      if (init?.headers?.['If-None-Match'] === '"v6-etag-1"' && url.endsWith('v6.xdb')) {
        return new Response(null, { status: 304 })
      }
      const body = url.endsWith('v4.xdb') ? v4Bytes : v6Bytes
      const etag = url.endsWith('v4.xdb') ? '"v4-etag-1"' : '"v6-etag-1"'
      return new Response(body, { status: 200, headers: { etag } })
    },
  })

  const server = createIpRegionServer({
    config,
    regionService,
    xdbUpdater,
    rateLimiter: new InboundRateLimiter({ rpm: 2 }),
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    xdbUpdater.stop()
    server.close()
    regionService.close()
  })

  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`

  // Unauthorized without API_KEY
  assert.equal((await fetch(`${baseUrl}/ip/v1/lookup?ip=223.5.5.5`)).status, 401)

  // First 2 authed requests succeed, 3rd triggers 429 inbound rate limit
  const r1 = await fetch(`${baseUrl}/ip/v1/lookup?ip=223.5.5.5`, { headers: { 'X-API-Key': 'client-secret-1' } })
  const r2 = await fetch(`${baseUrl}/ip/v1/lookup?ip=119.29.29.29`, { headers: { Authorization: 'Bearer client-secret-1' } })
  const r3 = await fetch(`${baseUrl}/ip/v1/lookup?ip=8.8.8.8`, { headers: { 'X-API-Key': 'client-secret-1' } })
  assert.equal(r1.status, 200)
  assert.equal(r2.status, 200)
  assert.equal(r3.status, 429)
  assert.equal(Number(r3.headers.get('retry-after')) >= 1, true)

  // /metrics and /healthz stay exempt from API_KEY and count rate limit rejections
  const metricsText = await (await fetch(`${baseUrl}/metrics`)).text()
  assert.match(metricsText, /ipweave_rate_limited_total 1/)

  // Admin sync falls back on mirror-down, reloads searchers, clears cache, then 304 on repeat
  const sync1 = await (await fetch(`${baseUrl}/ip/v1/admin/sync`, { method: 'POST', headers: { 'X-Admin-Token': 'admin-secret-2' } })).json()
  assert.equal(sync1.data.anyUpdated, true)
  assert.equal(sync1.data.reloaded, true)
  assert.equal(cache.snapshotStats().size, 0)

  const sync2 = await (await fetch(`${baseUrl}/ip/v1/admin/sync`, { method: 'POST', headers: { 'X-Admin-Token': 'admin-secret-2' } })).json()
  assert.equal(sync2.data.anyUpdated, false)
  assert.equal(sync2.data.results[0].status, 'not-modified')
})

test('IpSbClient wrapper retains cooldown circuit-breaker behavior', async () => {
  let calls = 0
  const client = new IpSbClient({
    cooldownMs: 30000,
    nowFn: () => 100000,
    fetchImpl: async () => {
      calls += 1
      return new Response('blocked', { status: 403 })
    },
  })
  const [a, b] = await Promise.all([client.lookup('1.1.1.1'), client.lookup('1.1.1.1')])
  assert.equal(a, null)
  assert.equal(b, null)
  assert.equal(calls, 1)
  assert.equal(await client.lookup('8.8.8.8'), null)
  assert.equal(calls, 1)
})
