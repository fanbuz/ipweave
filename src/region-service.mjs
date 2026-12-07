import fs from 'node:fs'
import {
  IPv4,
  IPv6,
  loadContentFromFile,
  loadVectorIndexFromFile,
  newWithBuffer,
  newWithFileOnly,
  newWithVectorIndex,
  verifyFromFile,
} from 'ip2region.js'
import { formatRegionSummary, isPrivateOrReservedIp, normalizeIp, parseRegionString } from './ip-utils.mjs'

export class IpRegionError extends Error {
  constructor(message, { status = 400, code = 'INVALID_IP' } = {}) {
    super(message)
    this.name = 'IpRegionError'
    this.status = status
    this.code = code
  }
}

const CHINA_REGION_CODES = new Set(['CN', 'HK', 'MO', 'TW'])

function createSearcher(version, dbPath, policy, shouldVerify) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return null
  }
  if (shouldVerify) {
    verifyFromFile(dbPath)
  }
  if (policy === 'content') {
    const buffer = loadContentFromFile(dbPath)
    return newWithBuffer(version, buffer)
  }
  if (policy === 'vectorIndex') {
    const vIndex = loadVectorIndexFromFile(dbPath)
    return newWithVectorIndex(version, dbPath, vIndex)
  }
  return newWithFileOnly(version, dbPath)
}

function closeSearcherSafely(searcher) {
  if (searcher && typeof searcher.close === 'function') {
    try {
      searcher.close()
    } catch {
      // Ignore close errors for file-backed searchers
    }
  }
}

function normalizeProvider(provider, defaultMode) {
  const p = String(provider || '').trim().toLowerCase()
  if (p === 'ip2region' || p === 'local' || p === 'offline') return 'off'
  if (p === 'ipsb' || p === 'enrich') return 'enrich'
  if (p === 'fallback') return 'fallback'
  return defaultMode || 'off'
}

function shouldQueryIpSb(base, mode) {
  if (mode === 'off') return false
  if (mode === 'enrich') return true
  if (mode === 'fallback') return !base.country
  return !base.country || base.countryCode !== 'CN' || !base.city || !base.isp
}

function mergeIpSbResult(base, ipsb) {
  const sameChinaScope =
    base.countryCode === 'CN' && (!ipsb.countryCode || CHINA_REGION_CODES.has(ipsb.countryCode))

  if (sameChinaScope) {
    const isp = base.isp || ipsb.asnOrganization || ipsb.isp || ipsb.organization
    const { location, summary } = formatRegionSummary({
      country: base.country,
      province: base.province,
      city: base.city,
      isp,
    })
    return {
      ...base,
      isp,
      location,
      summary,
      asn: ipsb.asn,
      asnOrganization: ipsb.asnOrganization,
      organization: ipsb.organization,
      timezone: ipsb.timezone,
      latitude: ipsb.latitude,
      longitude: ipsb.longitude,
      source: base.country ? `${base.source}+ip.sb` : 'ip.sb',
    }
  }

  // Prefer ip.sb cohesive geo hierarchy outside CN or on cross-region BGP announcements
  const useIpsbGeo = Boolean(ipsb.country)
  const sameCountry = Boolean(base.countryCode && ipsb.countryCode && base.countryCode === ipsb.countryCode)
  const countryCode = useIpsbGeo ? (ipsb.countryCode || base.countryCode) : base.countryCode
  const country = useIpsbGeo ? ipsb.country : base.country
  const province = useIpsbGeo ? ipsb.province : base.province
  const city = useIpsbGeo ? ipsb.city : base.city
  const isp = sameCountry
    ? base.isp || ipsb.asnOrganization || ipsb.isp || ipsb.organization
    : ipsb.asnOrganization || ipsb.isp || ipsb.organization || base.isp
  const { location, summary } = formatRegionSummary({ country, province, city, isp })

  return {
    ...base,
    countryCode,
    country,
    province,
    city,
    isp,
    location,
    summary,
    asn: ipsb.asn,
    asnOrganization: ipsb.asnOrganization,
    organization: ipsb.organization,
    timezone: ipsb.timezone,
    latitude: ipsb.latitude,
    longitude: ipsb.longitude,
    source: base.country ? `${base.source}+ip.sb` : 'ip.sb',
  }
}

export class RegionService {
  constructor({ config, cache, ipSbClient = null }) {
    this.config = config
    this.cache = cache
    this.ipSbClient = ipSbClient
    this.v4Searcher = createSearcher(IPv4, config.xdbV4Path, config.cachePolicy, config.verifyXdb)
    this.v6Searcher = createSearcher(IPv6, config.xdbV6Path, config.cachePolicy, config.verifyXdb)
    if (!this.v4Searcher && !this.v6Searcher && !this.ipSbClient?.enabled) {
      throw new Error(`No valid xdb database found at ${config.xdbV4Path} or ${config.xdbV6Path}`)
    }
    this.metrics = {
      totalLookups: 0,
      ipv4Hits: 0,
      ipv6Hits: 0,
      privateHits: 0,
      ipsbEnriched: 0,
      xdbReloads: 0,
    }
  }

  /**
   * Atomically swap in-memory searchers after an xdb update; keeps existing
   * searchers untouched if loading the replacement fails.
   */
  reloadXdb() {
    const nextV4 = createSearcher(IPv4, this.config.xdbV4Path, this.config.cachePolicy, this.config.verifyXdb)
    const nextV6 = createSearcher(IPv6, this.config.xdbV6Path, this.config.cachePolicy, this.config.verifyXdb)
    if (!nextV4 && !nextV6) {
      throw new Error('Reload aborted: neither v4 nor v6 xdb could be loaded')
    }

    const prevV4 = this.v4Searcher
    const prevV6 = this.v6Searcher
    this.v4Searcher = nextV4
    this.v6Searcher = nextV6
    this.cache?.clear()
    this.metrics.xdbReloads += 1

    closeSearcherSafely(prevV4)
    closeSearcherSafely(prevV6)
    return true
  }

  getStatus() {
    return {
      cachePolicy: this.config.cachePolicy,
      ipv4Loaded: Boolean(this.v4Searcher),
      ipv6Loaded: Boolean(this.v6Searcher),
      ipsbMode: this.config.ipsbMode || 'off',
      metrics: { ...this.metrics },
      cache: this.cache ? this.cache.snapshotStats() : null,
      ipsb: this.ipSbClient ? this.ipSbClient.getStatus() : null,
    }
  }

  async _lookupBase(ip, version) {
    const cacheKey = `${version}:${ip}`
    const cached = this.cache?.get(cacheKey)
    if (cached) {
      return cached
    }

    const searcher = version === 4 ? this.v4Searcher : this.v6Searcher
    if (!searcher) {
      if (this.ipSbClient?.enabled && (this.config.ipsbMode || 'off') !== 'off') {
        return {
          ip,
          version,
          isPrivate: false,
          countryCode: '',
          country: '',
          province: '',
          city: '',
          isp: '',
          location: '',
          summary: '',
          raw: '',
          source: `ip2region-v${version}`,
        }
      }
      throw new IpRegionError(`IPv${version} database not loaded`, {
        status: 503,
        code: 'XDB_NOT_LOADED',
      })
    }

    if (version === 4) {
      this.metrics.ipv4Hits += 1
    } else {
      this.metrics.ipv6Hits += 1
    }

    const raw = await searcher.search(ip)
    const parsed = parseRegionString(raw)
    const result = {
      ip,
      version,
      isPrivate: false,
      ...parsed,
      source: `ip2region-v${version}`,
    }

    this.cache?.set(cacheKey, result)
    return result
  }

  async lookup(rawIp, { provider } = {}) {
    const normalized = normalizeIp(rawIp)
    if (!normalized) {
      throw new IpRegionError('Invalid IPv4 or IPv6 address', { status: 400, code: 'INVALID_IP' })
    }

    const { ip, version } = normalized
    this.metrics.totalLookups += 1

    if (isPrivateOrReservedIp(ip, version)) {
      this.metrics.privateHits += 1
      return {
        ip,
        version,
        isPrivate: true,
        countryCode: '',
        country: '内网IP',
        province: '',
        city: '',
        isp: '局域网/保留地址',
        location: '内网IP',
        summary: '内网IP (局域网/保留地址)',
        raw: '0|0|内网IP|内网IP|',
        source: 'builtin-private',
      }
    }

    const base = await this._lookupBase(ip, version)
    const effectiveMode = normalizeProvider(provider, this.config.ipsbMode || 'off')
    if (!this.ipSbClient?.enabled || !shouldQueryIpSb(base, effectiveMode)) {
      if (!base.country) {
        throw new IpRegionError(`IPv${version} database not loaded`, {
          status: 503,
          code: 'XDB_NOT_LOADED',
        })
      }
      return base
    }

    const ipsb = await this.ipSbClient.lookup(ip)
    if (!ipsb) {
      if (!base.country) {
        throw new IpRegionError('IP geolocation upstream unavailable', {
          status: 503,
          code: 'LOOKUP_UNAVAILABLE',
        })
      }
      return base
    }

    this.metrics.ipsbEnriched += 1
    return mergeIpSbResult(base, ipsb)
  }

  async lookupBatch(rawIps, { provider = 'ip2region' } = {}) {
    if (!Array.isArray(rawIps) || rawIps.length === 0) {
      throw new IpRegionError('ips must be a non-empty array', { status: 400, code: 'INVALID_BATCH' })
    }
    if (rawIps.length > this.config.batchMaxSize) {
      throw new IpRegionError(`Batch size exceeds limit (${this.config.batchMaxSize})`, {
        status: 400,
        code: 'BATCH_LIMIT_EXCEEDED',
      })
    }

    const results = []
    for (const raw of rawIps) {
      const key = String(raw ?? '').trim()
      try {
        const data = await this.lookup(key, { provider })
        results.push({ ip: data.ip, success: true, data })
      } catch (err) {
        results.push({
          ip: key,
          success: false,
          errorCode: err?.code || 'INVALID_IP',
          message: err?.message || 'Lookup failed',
        })
      }
    }
    return results
  }

  close() {
    closeSearcherSafely(this.v4Searcher)
    closeSearcherSafely(this.v6Searcher)
  }
}
