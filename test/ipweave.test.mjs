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
import { DEFAULT_USER_AGENT, OnlineEnricher, UpstreamGeoClient } from '../src/online-providers.mjs'
import { InboundRateLimiter } from '../src/rate-limiter.mjs'
import { RegionService } from '../src/region-service.mjs'
import { createIpRegionServer } from '../src/server.mjs'
import { XdbUpdater } from '../src/xdb-updater.mjs'
import {
  extractClientIp,
  isPrivateOrReservedIp,
  normalizeIp,
  parseCidrList,
  parseProxyHop,
  parseRegionString,
  parseUserAgent,
} from '../src/ip-utils.mjs'

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function offlineEnv(overrides = {}) {
  return {
    PORT: '0',
    MMDB_CITY_PATH: '/nonexistent/city.mmdb',
    MMDB_ASN_PATH: '/nonexistent/asn.mmdb',
    RISK_CIDR_PATH: '/nonexistent/risk-cidrs.json',
    ONLINE_MODE: 'off',
    XDB_AUTO_UPDATE: 'false',
    ...overrides,
  }
}

function encodeMmdbCtrl(type, len) {
  if (len < 29) {
    return Buffer.from([(type << 5) | len])
  }
  if (len < 285) {
    return Buffer.from([(type << 5) | 29, len - 29])
  }
  throw new Error(`Test MMDB encoder only supports length < 285 (got ${len})`)
}

function encodeMmdbValue(val) {
  if (typeof val === 'string') {
    const strBuf = Buffer.from(val, 'utf8')
    return Buffer.concat([encodeMmdbCtrl(2, strBuf.length), strBuf])
  }
  if (typeof val === 'number' && Number.isInteger(val) && val >= 0) {
    const bytes = []
    let n = val
    while (n > 0) {
      bytes.unshift(n & 0xff)
      n = Math.floor(n / 256)
    }
    const payload = Buffer.from(bytes)
    return Buffer.concat([encodeMmdbCtrl(6, payload.length), payload])
  }
  if (typeof val === 'number' && Number.isFinite(val)) {
    const payload = Buffer.allocUnsafe(8)
    payload.writeDoubleBE(val, 0)
    return Buffer.concat([encodeMmdbCtrl(3, 8), payload])
  }
  if (Array.isArray(val)) {
    return Buffer.concat([encodeMmdbCtrl(11, val.length), ...val.map(item => encodeMmdbValue(item))])
  }
  if (val && typeof val === 'object') {
    const entries = Object.entries(val)
    const parts = [encodeMmdbCtrl(7, entries.length)]
    for (const [k, v] of entries) {
      parts.push(encodeMmdbValue(k), encodeMmdbValue(v))
    }
    return Buffer.concat(parts)
  }
  throw new Error(`Unsupported test MMDB value: ${typeof val}`)
}

function buildMinimalMmdbBuffer({ databaseType, record }) {
  // Single-node IPv4 tree (nodeCount = 1, 24-bit records): left=right=nodeCount+16 (data start at byte 0 of data section)
  const tree = Buffer.from([0x00, 0x00, 0x11, 0x00, 0x00, 0x11])
  const separator = Buffer.alloc(16, 0)
  const dataSection = encodeMmdbValue(record)
  const marker = Buffer.from('ABCDEF4D61784D696E642E636F6D', 'hex')
  const metadata = encodeMmdbValue({
    node_count: 1,
    record_size: 24,
    ip_version: 4,
    database_type: databaseType,
    binary_format_major_version: 2,
    binary_format_minor_version: 0,
    build_epoch: 1700000000,
    languages: ['en', 'zh-CN'],
  })
  return Buffer.concat([tree, separator, dataSection, marker, metadata])
}

test('normalizeIp handles IPv4, IPv6, dotted/hex mapped IPv4, brackets, and zone IDs', () => {
  assert.deepEqual(normalizeIp(' 223.5.5.5 '), { ip: '223.5.5.5', version: 4 })
  assert.deepEqual(normalizeIp('::ffff:223.5.5.5'), { ip: '223.5.5.5', version: 4 })
  assert.deepEqual(normalizeIp('::ffff:df05:0505'), { ip: '223.5.5.5', version: 4 })
  assert.deepEqual(normalizeIp('0:0:0:0:0:ffff:7f00:1'), { ip: '127.0.0.1', version: 4 })
  assert.deepEqual(normalizeIp('fe80::1%en0'), { ip: 'fe80::1', version: 6 })
  assert.deepEqual(normalizeIp('[2400:3200::1]'), { ip: '2400:3200::1', version: 6 })
  assert.equal(normalizeIp('not-an-ip'), null)
  assert.equal(normalizeIp(''), null)
})

test('isPrivateOrReservedIp identifies RFC1918, RFC5737, loopback, NAT64, and IPv6 local blocks', () => {
  assert.equal(isPrivateOrReservedIp('127.0.0.1', 4), true)
  assert.equal(isPrivateOrReservedIp('10.0.0.1', 4), true)
  assert.equal(isPrivateOrReservedIp('172.20.0.2', 4), true)
  assert.equal(isPrivateOrReservedIp('192.168.1.1', 4), true)
  assert.equal(isPrivateOrReservedIp('100.64.0.1', 4), true)
  assert.equal(isPrivateOrReservedIp('198.51.100.77', 4), true)
  assert.equal(isPrivateOrReservedIp('203.0.113.9', 4), true)
  assert.equal(isPrivateOrReservedIp('223.5.5.5', 4), false)

  assert.equal(isPrivateOrReservedIp('::1', 6), true)
  assert.equal(isPrivateOrReservedIp('fe80::1', 6), true)
  assert.equal(isPrivateOrReservedIp('fd12:3456::1', 6), true)
  assert.equal(isPrivateOrReservedIp('100::1', 6), true)
  assert.equal(isPrivateOrReservedIp('64:ff9b::10.0.0.1', 6), true)
  assert.equal(isPrivateOrReservedIp('64:ff9b::0808:0808', 6), false)
  assert.equal(isPrivateOrReservedIp('2400:3200::1', 6), false)
})

test('parseRegionString handles v3 5-field, leading zero placeholder, and legacy formats', () => {
  const cn = parseRegionString('中国|浙江省|杭州市|阿里|CN')
  assert.equal(cn.countryCode, 'CN')
  assert.equal(cn.country, '中国')
  assert.equal(cn.province, '浙江省')
  assert.equal(cn.city, '杭州市')
  assert.equal(cn.isp, '阿里')
  assert.equal(cn.location, '中国 · 浙江省 · 杭州市')
  assert.equal(cn.summary, '中国 浙江省 杭州市 (阿里)')

  const zeroCodeV3 = parseRegionString('中国|北京市|北京市|联通|0')
  assert.equal(zeroCodeV3.country, '中国')
  assert.equal(zeroCodeV3.province, '北京市')
  assert.equal(zeroCodeV3.isp, '联通')
  assert.equal(zeroCodeV3.countryCode, '')

  const zeroProvCodeV3 = parseRegionString('美国|0|0|Google|0')
  assert.equal(zeroProvCodeV3.country, '美国')
  assert.equal(zeroProvCodeV3.isp, 'Google')
  assert.equal(zeroProvCodeV3.countryCode, '')

  const au = parseRegionString('Australia|Queensland|Brisbane|0|AU')
  assert.equal(au.countryCode, 'AU')
  assert.equal(au.isp, '')
  assert.equal(au.summary, 'Australia Queensland Brisbane')

  const legacy = parseRegionString('中国|0|北京市|北京市|腾讯')
  assert.equal(legacy.province, '北京市')
  assert.equal(legacy.city, '北京市')
  assert.equal(legacy.isp, '腾讯')
})

test('extractClientIp fails closed by default, enforces TRUSTED_PROXIES/CF gating, and halts on malformed XFF hops', () => {
  const trustedCidrs = parseCidrList('127.0.0.1,10.0.0.0/8,::1')

  // Port-suffixed hop helpers
  assert.deepEqual(parseProxyHop('10.0.0.2:443'), { ip: '10.0.0.2', version: 4 })
  assert.deepEqual(parseProxyHop('[::1]:8443'), { ip: '::1', version: 6 })
  assert.equal(parseProxyHop('bad-hop'), null)

  // Direct socket not trusted -> ignore headers
  const spoofedReq = {
    headers: { 'cf-connecting-ip': '8.8.8.8', 'x-forwarded-for': '8.8.8.8' },
    socket: { remoteAddress: '198.18.0.5' },
  }
  assert.deepEqual(extractClientIp(spoofedReq, { trustProxyHeaders: true, trustedProxies: trustedCidrs }), {
    ip: '198.18.0.5',
    version: 4,
  })

  // Fail closed when trustedProxies is empty even if trustProxyHeaders=true
  const emptyTrustReq = {
    headers: { 'cf-connecting-ip': '8.8.8.8', 'x-forwarded-for': '8.8.8.8' },
    socket: { remoteAddress: '127.0.0.1' },
  }
  assert.deepEqual(extractClientIp(emptyTrustReq, true, []), { ip: '127.0.0.1', version: 4 })

  // Direct socket IS trusted -> skip right-most trusted hops (including ip:port)
  const proxiedReq = {
    headers: { 'x-forwarded-for': '1.2.3.4, 223.5.5.5:51234, [::1]:443, 10.0.0.10' },
    socket: { remoteAddress: '127.0.0.1' },
  }
  assert.deepEqual(extractClientIp(proxiedReq, { trustProxyHeaders: true, trustedProxies: trustedCidrs }), {
    ip: '223.5.5.5',
    version: 4,
  })

  // Malformed hop in XFF stops traversal immediately instead of skipping to attacker-supplied entry further left
  const malformedXffReq = {
    headers: { 'x-forwarded-for': '8.8.8.8, garbage-hop, 10.0.0.10' },
    socket: { remoteAddress: '127.0.0.1' },
  }
  assert.deepEqual(extractClientIp(malformedXffReq, { trustProxyHeaders: true, trustedProxies: trustedCidrs }), {
    ip: '127.0.0.1',
    version: 4,
  })

  // CF-Connecting-IP requires explicit trustCfHeader=true even from trusted proxy
  const cfReq = {
    headers: { 'cf-connecting-ip': '1.1.1.1' },
    socket: { remoteAddress: '10.0.0.5' },
  }
  assert.deepEqual(extractClientIp(cfReq, { trustProxyHeaders: true, trustedProxies: trustedCidrs, trustCfHeader: false }), {
    ip: '10.0.0.5',
    version: 4,
  })
  assert.deepEqual(extractClientIp(cfReq, { trustProxyHeaders: true, trustedProxies: trustedCidrs, trustCfHeader: true }), {
    ip: '1.1.1.1',
    version: 4,
  })
})

test('parseUserAgent detects common browsers/platforms and supports zh/en output', () => {
  const ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  assert.deepEqual(parseUserAgent(ua), { device: '桌面设备', browser: 'Chrome', os: 'macOS' })
  assert.deepEqual(parseUserAgent(ua, 'en'), { device: 'Desktop', browser: 'Chrome', os: 'macOS' })
})

test('loadConfig defaults to fail-closed proxy settings and reports conflicting flags', () => {
  const defaults = loadConfig(ROOT_DIR, {})
  assert.equal(defaults.trustProxyHeaders, false)
  assert.equal(defaults.trustCfHeader, false)
  assert.equal(defaults.playgroundEnabled, true)
  assert.equal(defaults.xdbMaxBytes, 128 * 1024 * 1024)
  assert.equal(defaults.rateLimitMaxBuckets, 10000)

  const warnCfg = loadConfig(ROOT_DIR, {
    ONLINE_MODE: 'off',
    IPSB_MODE: 'auto',
    TRUST_PROXY_HEADERS: 'true',
  })
  assert.equal(warnCfg.ipsbMode, 'off')
  assert.equal(warnCfg.warnings.length, 2)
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

    // Corrupt reload retains prior rules and records lastError
    fs.writeFileSync(riskFile, '{broken-json')
    assert.equal(classifier.reload(), false)
    assert.ok(classifier.getStatus().lastError)
    assert.equal(classifier.classify({ ip: '198.51.100.77', version: 4, isPrivate: false }).isTor, true)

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
    assert.equal(enOut.city, 'Hangzhou')
    assert.equal(enOut.isp, 'Alibaba Cloud')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('RegionService + HTTP server offline endpoints, playground, OpenAPI, /readyz, Prometheus /metrics, and batch dedup', async t => {
  const config = loadConfig(ROOT_DIR, offlineEnv({ XDB_CACHE_POLICY: 'content', CACHE_MAX_ENTRIES: '100', CACHE_TTL_SECONDS: '60' }))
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
  assert.match(await pgRes.text(), /value="mmdb"/)

  const specRes = await fetch(`${baseUrl}/openapi.json`)
  assert.equal(specRes.status, 200)
  const spec = await specRes.json()
  assert.equal(spec.openapi, '3.1.0')
  assert.equal(Boolean(spec.paths['/ip/v1/lookup']), true)
  assert.equal(Boolean(spec.paths['/ip/v1/region']), true)
  assert.equal(Boolean(spec.paths['/readyz']), true)
  assert.equal(Boolean(spec.paths['/ip/readyz']), true)
  assert.equal(Boolean(spec.paths['/ip/v1/batch'].get), true)
  assert.equal(Boolean(spec.paths['/ip/v1/batch'].post), true)

  const healthRes = await fetch(`${baseUrl}/healthz`)
  assert.equal(healthRes.status, 200)
  const health = await healthRes.json()
  assert.equal(health.status, 'ok')
  assert.equal(health.service, 'ipweave')
  assert.equal(health.ipv4Loaded, true)
  assert.equal(health.ipv6Loaded, true)

  const readyRes = await fetch(`${baseUrl}/readyz`)
  assert.equal(readyRes.status, 200)
  assert.equal((await readyRes.json()).ready, true)

  // Whitespace ?ip=%20 falls back to caller IP and must return Cache-Control: no-store
  const spaceIpRes = await fetch(`${baseUrl}/ip/v1/lookup?ip=%20`)
  assert.equal(spaceIpRes.status, 200)
  assert.equal(spaceIpRes.headers.get('cache-control'), 'no-store')

  const v4Res = await fetch(`${baseUrl}/ip/v1/lookup?ip=223.5.5.5&lang=en&fields=ip,countryCode,country,usageType,isAnycast`)
  assert.equal(v4Res.status, 200)
  assert.equal(v4Res.headers.get('cache-control'), 'public, max-age=3600')
  const v4Json = await v4Res.json()
  assert.deepEqual(v4Json.data, {
    ip: '223.5.5.5',
    countryCode: 'CN',
    country: 'China',
    usageType: 'hosting',
    isAnycast: true,
  })

  // Unmapped/empty IP record with loaded DB must return 404 REGION_NOT_FOUND, not 503 XDB_NOT_LOADED
  const origSearch = regionService.v4Searcher.search.bind(regionService.v4Searcher)
  regionService.v4Searcher.search = async ip => (ip === '198.19.0.1' ? '0|0|0|0|0' : origSearch(ip))
  // Test valid public IP with empty record
  regionService.v4Searcher.search = async ip => (ip === '8.8.4.4' ? '0|0|0|0|0' : origSearch(ip))
  const emptyRes = await fetch(`${baseUrl}/ip/v1/lookup?ip=8.8.4.4&provider=ip2region`)
  assert.equal(emptyRes.status, 404)
  assert.equal((await emptyRes.json()).errorCode, 'REGION_NOT_FOUND')
  regionService.v4Searcher.search = origSearch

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
  assert.equal(regionService.getStatus().metrics.totalLookups - beforeTotal, 3)

  const metricsRes = await fetch(`${baseUrl}/metrics`)
  assert.equal(metricsRes.status, 200)
  const metricsText = await metricsRes.text()
  assert.match(metricsText, /^ipweave_lookups_total \d+/m)
  assert.match(metricsText, /ipweave_lookup_sources_total\{source="ipv4"\}/)
  assert.match(metricsText, /# HELP ipweave_cache_misses_total/)
  assert.match(metricsText, /ipweave_http_request_duration_seconds_bucket/)
})

test('Multi-provider online chain: ipsb + ipwhois failover, provider=cached zero-I/O, honest UA, /readyz 503 without offline DB', async t => {
  const calls = []
  let seenUserAgent = ''
  const ipsbClient = new UpstreamGeoClient({
    id: 'ipsb',
    cooldownMs: 30000,
    fetchImpl: async (url, init) => {
      seenUserAgent = init?.headers?.['User-Agent'] || ''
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

  const config = loadConfig(ROOT_DIR, offlineEnv({ ONLINE_MODE: 'auto' }))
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

  const sgRes = await (await fetch(`${baseUrl}/ip/v1/lookup?ip=1.1.1.1`)).json()
  assert.equal(sgRes.data.countryCode, 'SG')
  assert.equal(sgRes.data.source, 'ip2region-v4+ip.sb')
  assert.equal(sgRes.data.asn, 13335)
  assert.equal(seenUserAgent, DEFAULT_USER_AGENT)
  assert.match(seenUserAgent, /^ipweave\//)

  const failoverRes = await (await fetch(`${baseUrl}/ip/v1/lookup?ip=8.8.4.4`)).json()
  assert.equal(failoverRes.data.source, 'ip2region-v4+ipwho.is')
  assert.equal(failoverRes.data.asn, 15169)

  // Metrics include upstream telemetry counters
  const metricsText = await (await fetch(`${baseUrl}/metrics`)).text()
  assert.match(metricsText, /ipweave_upstream_cache_hits_total\{provider="ipsb"\}/)
  assert.match(metricsText, /ipweave_upstream_cooldown_skips_total\{provider="ipsb"\}/)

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

  const offRes = await (await fetch(`${baseUrl}/ip/v1/lookup?ip=1.1.1.1&provider=ip2region`)).json()
  assert.equal(offRes.data.source, 'ip2region-v4')
  assert.equal(offRes.data.asn, undefined)

  // Standalone online-only instance returns 503 on /readyz and 503 XDB_NOT_LOADED on offline lookup
  const onlineOnlyCfg = loadConfig(
    ROOT_DIR,
    offlineEnv({
      XDB_V4_PATH: '/nonexistent/v4.xdb',
      XDB_V6_PATH: '/nonexistent/v6.xdb',
      ONLINE_MODE: 'auto',
    })
  )
  const onlineOnlySvc = new RegionService({ config: onlineOnlyCfg, cache: new RegionCache(), onlineEnricher: enricher })
  const onlineOnlySrv = createIpRegionServer({ config: onlineOnlyCfg, regionService: onlineOnlySvc })
  await new Promise(resolve => onlineOnlySrv.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    onlineOnlySrv.close()
    onlineOnlySvc.close()
  })
  const ooPort = onlineOnlySrv.address().port
  assert.equal((await fetch(`http://127.0.0.1:${ooPort}/readyz`)).status, 503)
  assert.equal((await fetch(`http://127.0.0.1:${ooPort}/healthz`)).status, 200)
  const missingDbRes = await fetch(`http://127.0.0.1:${ooPort}/ip/v1/lookup?ip=8.8.8.8&provider=ip2region`)
  assert.equal(missingDbRes.status, 503)
  assert.equal((await missingDbRes.json()).errorCode, 'XDB_NOT_LOADED')
})

test('Rate-limit bucket cap, unauthenticated X-API-Key bypass defense, weighted batch, Vary/CORS, private cache, 413, metrics/playground auth, and admin token precedence', async t => {
  // Unit test bounded LRU rate limiter & weighted consumption
  let now = 1000
  const unitLimiter = new InboundRateLimiter({ rpm: 4, maxKeys: 2, nowFn: () => now })
  assert.equal(unitLimiter.consume('k1', 2).remaining, 2)
  assert.equal(unitLimiter.consume('k2', 1).remaining, 3)
  assert.equal(unitLimiter.consume('k3', 1).allowed, true)
  // k1 was LRU evicted by k3 -> fresh k1 sees 4 - 2 = 2
  assert.equal(unitLimiter.consume('k1', 2).remaining, 2)

  // 1. Public server (no API_KEY) with RATE_LIMIT_RPM=2 must ignore spoofed X-API-Key headers
  const pubCfg = loadConfig(
    ROOT_DIR,
    offlineEnv({
      RATE_LIMIT_RPM: '3',
      ALLOWED_ORIGINS: 'https://allowed.example',
      PLAYGROUND_ENABLED: 'false',
      METRICS_TOKEN: 'metrics-secret-9',
    })
  )
  const pubSvc = new RegionService({ config: pubCfg, cache: new RegionCache() })
  const pubSrv = createIpRegionServer({ config: pubCfg, regionService: pubSvc })
  await new Promise(resolve => pubSrv.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    pubSrv.close()
    pubSvc.close()
  })
  const pubBase = `http://127.0.0.1:${pubSrv.address().port}`

  // PLAYGROUND_ENABLED=false -> / returns 404 with Vary: Origin
  const pgOff = await fetch(`${pubBase}/`)
  assert.equal(pgOff.status, 404)
  assert.equal(pgOff.headers.get('vary'), 'Origin')
  assert.equal(pgOff.headers.get('access-control-allow-origin'), null)

  // METRICS_TOKEN enforcement
  assert.equal((await fetch(`${pubBase}/metrics`)).status, 401)
  assert.equal((await fetch(`${pubBase}/metrics`, { headers: { 'X-Metrics-Token': 'metrics-secret-9' } })).status, 200)

  // Unsupported method on /batch returns 405 WITHOUT consuming rate limit quota
  const badMethod = await fetch(`${pubBase}/ip/v1/batch`, { method: 'DELETE' })
  assert.equal(badMethod.status, 405)

  // Batch with 2 unique valid IPs charges weight=2 against rpm=3 -> 1 remaining
  const weighted1 = await fetch(`${pubBase}/ip/v1/batch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': 'spoof-1', Origin: 'https://allowed.example' },
    body: JSON.stringify({ ips: ['223.5.5.5', '223.5.5.5', '119.29.29.29'] }),
  })
  assert.equal(weighted1.status, 200)
  assert.equal(weighted1.headers.get('x-ratelimit-remaining'), '1')
  assert.equal(weighted1.headers.get('access-control-allow-origin'), 'https://allowed.example')
  assert.equal(weighted1.headers.get('vary'), 'Origin')

  // Even with a DIFFERENT spoofed X-API-Key, weight=2 exceeds remaining=1 -> 429!
  const weighted2 = await fetch(`${pubBase}/ip/v1/batch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': 'spoof-2' },
    body: JSON.stringify({ ips: ['8.8.8.8', '1.1.1.1'] }),
  })
  assert.equal(weighted2.status, 429)

  // 2. Authed server: Cache-Control: private on API_KEY responses, clean 413, X-Admin-Token overrides Bearer, malformed JSON 400
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipweave-gw-'))
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }))
  const v4Dest = path.join(tmpDir, 'ip2region_v4.xdb')
  const v6Dest = path.join(tmpDir, 'ip2region_v6.xdb')
  fs.copyFileSync(path.join(ROOT_DIR, 'data', 'ip2region_v4.xdb'), v4Dest)
  fs.copyFileSync(path.join(ROOT_DIR, 'data', 'ip2region_v6.xdb'), v6Dest)

  const v4Bytes = fs.readFileSync(v4Dest)
  const v6Bytes = fs.readFileSync(v6Dest)

  const config = loadConfig(
    ROOT_DIR,
    offlineEnv({
      XDB_V4_PATH: v4Dest,
      XDB_V6_PATH: v6Dest,
      XDB_V4_URL: 'https://mirror-down.invalid/v4.xdb?token=secret1,https://mirror-ok.invalid/v4.xdb?token=secret2',
      XDB_V6_URL: 'https://mirror-ok.invalid/v6.xdb?token=secret3',
      API_KEY: 'client-secret-1',
      ADMIN_TOKEN: 'admin-secret-2',
      RATE_LIMIT_RPM: '5',
    })
  )

  const cache = new RegionCache({ maxEntries: 100, ttlMs: 60000 })
  const regionService = new RegionService({ config, cache })
  const xdbUpdater = new XdbUpdater({
    config,
    regionService,
    fetchImpl: async (url, init) => {
      if (url.includes('mirror-down')) throw new Error('simulated timeout')
      if (init?.headers?.['If-None-Match'] === '"v4-etag-1"' && url.includes('v4.xdb')) {
        return new Response(null, { status: 304 })
      }
      if (init?.headers?.['If-None-Match'] === '"v6-etag-1"' && url.includes('v6.xdb')) {
        return new Response(null, { status: 304 })
      }
      const body = url.includes('v4.xdb') ? v4Bytes : v6Bytes
      const etag = url.includes('v4.xdb') ? '"v4-etag-1"' : '"v6-etag-1"'
      return new Response(body, { status: 200, headers: { etag } })
    },
  })

  const server = createIpRegionServer({ config, regionService, xdbUpdater })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    xdbUpdater.stop()
    server.close()
    regionService.close()
  })

  const baseUrl = `http://127.0.0.1:${server.address().port}`
  assert.equal((await fetch(`${baseUrl}/ip/v1/lookup?ip=223.5.5.5`)).status, 401)

  const authedLookup = await fetch(`${baseUrl}/ip/v1/lookup?ip=223.5.5.5`, { headers: { 'X-API-Key': 'client-secret-1' } })
  assert.equal(authedLookup.status, 200)
  assert.equal(authedLookup.headers.get('cache-control'), 'private, max-age=3600')

  // >64KB JSON body returns clean HTTP 413 without ECONNRESET
  const bigBody = JSON.stringify({ ips: [ '8.8.8.8' ], pad: 'x'.repeat(70000) })
  const res413 = await fetch(`${baseUrl}/ip/v1/batch`, {
    method: 'POST',
    headers: { Authorization: 'Bearer client-secret-1', 'Content-Type': 'application/json' },
    body: bigBody,
  })
  assert.equal(res413.status, 413)
  assert.equal((await res413.json()).errorCode, 'PAYLOAD_TOO_LARGE')

  // X-Admin-Token succeeds even when Authorization: Bearer carries API key; bad JSON -> 400
  const badSyncJson = await fetch(`${baseUrl}/ip/v1/admin/sync`, {
    method: 'POST',
    headers: { Authorization: 'Bearer client-secret-1', 'X-Admin-Token': 'admin-secret-2', 'Content-Type': 'application/json' },
    body: '{invalid-json',
  })
  assert.equal(badSyncJson.status, 400)
  assert.equal((await badSyncJson.json()).errorCode, 'INVALID_JSON')

  const sync1Res = await fetch(`${baseUrl}/ip/v1/admin/sync`, {
    method: 'POST',
    headers: { Authorization: 'Bearer client-secret-1', 'X-Admin-Token': 'admin-secret-2' },
  })
  assert.equal(sync1Res.status, 200)
  const sync1 = await sync1Res.json()
  assert.equal(sync1.data.anyUpdated, true)
  assert.equal(sync1.data.reloaded, true)
  assert.equal(cache.snapshotStats().size, 0)

  const sync2 = await (await fetch(`${baseUrl}/ip/v1/admin/sync`, { method: 'POST', headers: { 'X-Admin-Token': 'admin-secret-2' } })).json()
  assert.equal(sync2.data.anyUpdated, false)
  assert.equal(sync2.data.results[0].status, 'not-modified')
})

test('Real binary MMDB enrichment, atomic reload rollback on corrupt MMDB, and XdbUpdater partial reload / redaction / size limits', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipweave-mmdb-'))
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }))

  const cityPath = path.join(tmpDir, 'GeoLite2-City.mmdb')
  const asnPath = path.join(tmpDir, 'GeoLite2-ASN.mmdb')
  fs.writeFileSync(
    cityPath,
    buildMinimalMmdbBuffer({
      databaseType: 'GeoLite2-City',
      record: {
        country: { iso_code: 'US', names: { en: 'United States', 'zh-CN': '美国' } },
        subdivisions: [{ names: { en: 'California', 'zh-CN': '加利福尼亚州' } }],
        city: { names: { en: 'Mountain View', 'zh-CN': '山景城' } },
        location: { time_zone: 'America/Los_Angeles', latitude: 37, longitude: -122 },
      },
    })
  )
  fs.writeFileSync(
    asnPath,
    buildMinimalMmdbBuffer({
      databaseType: 'GeoLite2-ASN',
      record: { autonomous_system_number: 15169, autonomous_system_organization: 'Google LLC' },
    })
  )

  const cfg = loadConfig(
    ROOT_DIR,
    offlineEnv({
      MMDB_CITY_PATH: cityPath,
      MMDB_ASN_PATH: asnPath,
    })
  )
  const svc = new RegionService({ config: cfg, cache: new RegionCache({ maxEntries: 50, ttlMs: 60000 }) })
  t.after(() => svc.close())

  const mmdbHit = await svc.lookup('8.8.8.8', { lang: 'zh' })
  assert.equal(mmdbHit.country, '美国')
  assert.equal(mmdbHit.asn, 15169)
  assert.equal(mmdbHit.asnOrganization, 'Google LLC')
  assert.match(mmdbHit.source, /mmdb/)

  // Corrupt ASN .mmdb -> reloadXdb() must throw cleanly AND preserve previous working readers & searchers
  fs.writeFileSync(asnPath, Buffer.from('corrupt-mmdb-bytes'))
  assert.throws(() => svc.reloadXdb())
  const stillWorking = await svc.lookup('8.8.8.8', { lang: 'en' })
  assert.equal(stillWorking.asn, 15169)
  assert.equal(stillWorking.country, 'United States')

  // Partial XDB failure (IPv4 succeeds, IPv6 fails) + query token redaction + size limit check
  const v4Dest = path.join(tmpDir, 'v4.xdb')
  const v6Dest = path.join(tmpDir, 'v6.xdb')
  const v4Bytes = fs.readFileSync(path.join(ROOT_DIR, 'data', 'ip2region_v4.xdb'))
  fs.copyFileSync(path.join(ROOT_DIR, 'data', 'ip2region_v6.xdb'), v6Dest)

  // Restore valid ASN mmdb so reloadXdb() succeeds during partial xdb sync
  fs.writeFileSync(
    asnPath,
    buildMinimalMmdbBuffer({
      databaseType: 'GeoLite2-ASN',
      record: { autonomous_system_number: 13335, autonomous_system_organization: 'Cloudflare' },
    })
  )

  const updaterCfg = loadConfig(
    ROOT_DIR,
    offlineEnv({
      XDB_V4_PATH: v4Dest,
      XDB_V6_PATH: v6Dest,
      XDB_V4_URL: 'https://user:pass@mirror.invalid/v4.xdb?token=topsecret',
      XDB_V6_URL: 'https://mirror.invalid/v6.xdb?token=v6secret',
      XDB_MAX_MB: '64',
      MMDB_CITY_PATH: cityPath,
      MMDB_ASN_PATH: asnPath,
    })
  )
  const partialUpdater = new XdbUpdater({
    config: updaterCfg,
    regionService: svc,
    fetchImpl: async url => {
      if (url.includes('v4.xdb')) {
        return new Response(v4Bytes, { status: 200 })
      }
      return new Response('server error', { status: 500 })
    },
  })

  await assert.rejects(() => partialUpdater.syncNow({ force: true, reload: true }))
  const last = partialUpdater.getStatus().lastRun
  assert.equal(last.partialSuccess, true)
  assert.equal(last.anyUpdated, true)
  assert.equal(last.reloaded, true)
  assert.equal(last.results[0].status, 'updated')
  assert.equal(last.results[1].status, 'failed')
  assert.equal(last.error.includes('topsecret'), false)
  assert.equal(last.error.includes('v6secret'), false)
  assert.equal(last.error.includes('user:pass'), false)

  // Size limit enforcement rejects oversized Content-Length before downloading body
  const tinyLimitCfg = { ...updaterCfg, xdbMaxBytes: 16 }
  const limitUpdater = new XdbUpdater({
    config: tinyLimitCfg,
    fetchImpl: async () => new Response('x'.repeat(32), { status: 200, headers: { 'content-length': '32' } }),
  })
  await assert.rejects(() => limitUpdater.syncNow({ force: true, reload: false }), /too large/i)

  // Queued force=true sync runs even when a non-force sync is already in flight
  let syncCalls = 0
  let releaseFirst
  const firstGate = new Promise(resolve => {
    releaseFirst = resolve
  })
  const forceQueueUpdater = new XdbUpdater({
    config: updaterCfg,
    fetchImpl: async url => {
      syncCalls += 1
      if (syncCalls === 1) await firstGate
      if (url.includes('v4.xdb')) return new Response(v4Bytes, { status: 200 })
      return new Response(fs.readFileSync(v6Dest), { status: 200 })
    },
  })
  const bgRun = forceQueueUpdater.syncNow({ force: false, reload: false })
  const queuedForceRun = forceQueueUpdater.syncNow({ force: true, reload: false })
  releaseFirst()
  await bgRun
  const forcedSummary = await queuedForceRun
  assert.equal(forcedSummary.success, true)
  assert.equal(syncCalls, 4)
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
