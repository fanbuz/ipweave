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
import { localizeGeoResult, normalizeLangOption } from './i18n.mjs'
import { formatRegionSummary, isPrivateOrReservedIp, normalizeIp, parseRegionString } from './ip-utils.mjs'
import { MmdbProvider } from './mmdb-provider.mjs'
import { NetworkClassifier } from './network-classifier.mjs'
import { OnlineEnricher } from './online-providers.mjs'

export class IpRegionError extends Error {
  constructor(message, { status = 400, code = 'INVALID_IP' } = {}) {
    super(message)
    this.name = 'IpRegionError'
    this.status = status
    this.code = code
  }
}

const CHINA_REGION_CODES = new Set(['CN', 'HK', 'MO', 'TW'])
const INTERNAL_LOCALE_KEYS = ['countryZh', 'countryEn', 'provinceZh', 'provinceEn', 'cityZh', 'cityEn']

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
  if (p === 'ip2region' || p === 'local' || p === 'offline') return { mode: 'off', targetId: null }
  if (p === 'mmdb') return { mode: 'mmdb', targetId: null }
  if (p === 'cached') return { mode: 'cached', targetId: null }
  if (p === 'enrich') return { mode: 'enrich', targetId: null }
  if (p === 'fallback') return { mode: 'fallback', targetId: null }
  if (p === 'ipsb' || p === 'ipwhois') return { mode: 'enrich', targetId: p }
  return { mode: defaultMode || 'off', targetId: null }
}

function shouldQueryOnline(base, mode) {
  if (mode === 'off' || mode === 'mmdb') return false
  if (mode === 'enrich' || mode === 'cached') return true
  if (mode === 'fallback') return !base.country
  return !base.country || base.countryCode !== 'CN' || !base.city || !base.isp
}

function mergeExternalGeo(base, ext, sourceLabel, { preserveEnglishNames = false } = {}) {
  const sameChinaScope =
    base.countryCode === 'CN' && (!ext.countryCode || CHINA_REGION_CODES.has(ext.countryCode))

  const localeExtras = preserveEnglishNames
    ? {
        countryZh: ext.countryZh || base.countryZh || '',
        countryEn: ext.country || base.countryEn || '',
        provinceZh: ext.provinceZh || base.provinceZh || '',
        provinceEn: ext.province || base.provinceEn || '',
        cityZh: ext.cityZh || base.cityZh || '',
        cityEn: ext.city || base.cityEn || '',
      }
    : {}

  if (sameChinaScope) {
    const isp = base.isp || ext.asnOrganization || ext.isp || ext.organization
    const { location, summary } = formatRegionSummary({
      country: base.country,
      province: base.province,
      city: base.city,
      isp,
    })
    return {
      ...base,
      ...localeExtras,
      isp,
      location,
      summary,
      asn: ext.asn ?? base.asn ?? null,
      asnOrganization: ext.asnOrganization || base.asnOrganization || '',
      organization: ext.organization || base.organization || '',
      timezone: ext.timezone || base.timezone || '',
      latitude: ext.latitude ?? base.latitude ?? null,
      longitude: ext.longitude ?? base.longitude ?? null,
      source: base.country ? `${base.source}+${sourceLabel}` : sourceLabel,
    }
  }

  // Outside China or on cross-region BGP mismatch, adopt ext's cohesive geo tuple
  const useExtGeo = Boolean(ext.country)
  const sameCountry = Boolean(base.countryCode && ext.countryCode && base.countryCode === ext.countryCode)
  const countryCode = useExtGeo ? ext.countryCode || base.countryCode : base.countryCode
  const country = useExtGeo ? ext.country : base.country
  const province = useExtGeo ? ext.province : base.province
  const city = useExtGeo ? ext.city : base.city
  const isp = sameCountry
    ? base.isp || ext.asnOrganization || ext.isp || ext.organization
    : ext.asnOrganization || ext.isp || ext.organization || base.isp
  const { location, summary } = formatRegionSummary({ country, province, city, isp })

  return {
    ...base,
    ...localeExtras,
    countryCode,
    country,
    province,
    city,
    isp,
    location,
    summary,
    asn: ext.asn ?? base.asn ?? null,
    asnOrganization: ext.asnOrganization || base.asnOrganization || '',
    organization: ext.organization || base.organization || '',
    timezone: ext.timezone || base.timezone || '',
    latitude: ext.latitude ?? base.latitude ?? null,
    longitude: ext.longitude ?? base.longitude ?? null,
    source: base.country ? `${base.source}+${sourceLabel}` : sourceLabel,
  }
}

function finalizePublicResult(result) {
  const clean = { ...result }
  for (const k of INTERNAL_LOCALE_KEYS) {
    delete clean[k]
  }
  return clean
}

export function projectFields(data, fields) {
  if (!fields || fields.length === 0) return data
  const out = {}
  for (const field of fields) {
    if (Object.hasOwn(data, field)) {
      out[field] = data[field]
    }
  }
  return out
}

export class RegionService {
  constructor({ config, cache, ipSbClient = null, onlineEnricher = null, mmdbProvider = null, classifier = null }) {
    this.config = config
    this.cache = cache
    this.onlineEnricher = onlineEnricher || (ipSbClient ? new OnlineEnricher([ipSbClient]) : null)
    this.mmdbProvider =
      mmdbProvider || new MmdbProvider({ cityPath: config.mmdbCityPath, asnPath: config.mmdbAsnPath })
    this.classifier = classifier || new NetworkClassifier({ riskCidrPath: config.riskCidrPath })
    this.cacheEpoch = 0

    this.v4Searcher = createSearcher(IPv4, config.xdbV4Path, config.cachePolicy, config.verifyXdb)
    this.v6Searcher = createSearcher(IPv6, config.xdbV6Path, config.cachePolicy, config.verifyXdb)
    if (!this.v4Searcher && !this.v6Searcher && !this.mmdbProvider.enabled && !this.onlineEnricher?.enabled) {
      throw new Error(`No valid xdb or mmdb database found at ${config.xdbV4Path} or ${config.xdbV6Path}`)
    }
    this.metrics = {
      totalLookups: 0,
      ipv4Hits: 0,
      ipv6Hits: 0,
      privateHits: 0,
      mmdbHits: 0,
      onlineEnriched: 0,
      xdbReloads: 0,
    }
  }

  hasOfflineDatabase(version = null) {
    if (this.mmdbProvider?.enabled) return true
    if (version === 4) return Boolean(this.v4Searcher)
    if (version === 6) return Boolean(this.v6Searcher)
    return Boolean(this.v4Searcher || this.v6Searcher)
  }

  /**
   * Atomically swap in-memory searchers, optional MMDB readers, and risk rules;
   * keeps existing instances untouched if loading replacement fails.
   */
  reloadXdb() {
    let nextV4 = null
    let nextV6 = null
    let nextMmdb = null

    try {
      nextV4 = createSearcher(IPv4, this.config.xdbV4Path, this.config.cachePolicy, this.config.verifyXdb)
      nextV6 = createSearcher(IPv6, this.config.xdbV6Path, this.config.cachePolicy, this.config.verifyXdb)
      nextMmdb = this.mmdbProvider ? this.mmdbProvider.prepareReload() : null

      const nextMmdbEnabled = Boolean(nextMmdb?.cityReader || nextMmdb?.asnReader)
      if (!nextV4 && !nextV6 && !nextMmdbEnabled) {
        throw new Error('Reload aborted: neither v4 nor v6 xdb could be loaded')
      }

      const prevV4 = this.v4Searcher
      const prevV6 = this.v6Searcher
      this.v4Searcher = nextV4
      this.v6Searcher = nextV6
      this.mmdbProvider?.commitReload(nextMmdb)
      this.classifier?.reload()

      this.cacheEpoch += 1
      this.cache?.clear()
      this.metrics.xdbReloads += 1

      closeSearcherSafely(prevV4)
      closeSearcherSafely(prevV6)
      return true
    } catch (err) {
      closeSearcherSafely(nextV4)
      closeSearcherSafely(nextV6)
      throw err
    }
  }

  getStatus() {
    const onlineStatus = this.onlineEnricher ? this.onlineEnricher.getStatus() : null
    return {
      cachePolicy: this.config.cachePolicy,
      ipv4Loaded: Boolean(this.v4Searcher),
      ipv6Loaded: Boolean(this.v6Searcher),
      ready: this.hasOfflineDatabase(),
      mmdb: this.mmdbProvider ? this.mmdbProvider.getStatus() : null,
      classifier: this.classifier?.getStatus ? this.classifier.getStatus() : null,
      ipsbMode: this.config.ipsbMode || 'off',
      onlineProviders: this.config.onlineProviders || [],
      metrics: {
        ...this.metrics,
        ipsbEnriched: this.metrics.onlineEnriched,
      },
      cache: this.cache ? this.cache.snapshotStats() : null,
      ipsb: onlineStatus?.providers?.ipsb || null,
      online: onlineStatus,
    }
  }

  async _lookupOffline(ip, version) {
    const cacheKey = `${version}:${ip}`
    const cached = this.cache?.get(cacheKey)
    if (cached) {
      return cached
    }

    const epochAtStart = this.cacheEpoch
    const searcher = version === 4 ? this.v4Searcher : this.v6Searcher
    const mmdb = this.mmdbProvider
    let base = {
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
      source: '',
    }

    if (searcher) {
      if (version === 4) {
        this.metrics.ipv4Hits += 1
      } else {
        this.metrics.ipv6Hits += 1
      }
      const raw = await searcher.search(ip)
      base = {
        ...base,
        ...parseRegionString(raw),
        source: `ip2region-v${version}`,
      }
    }

    if (mmdb?.enabled && epochAtStart === this.cacheEpoch) {
      const mmdbData = mmdb.lookup(ip)
      if (mmdbData) {
        this.metrics.mmdbHits += 1
        base = mergeExternalGeo(base, mmdbData, 'mmdb', { preserveEnglishNames: true })
      }
    }

    // Only write back to cache if no reload happened during this in-flight lookup
    if (epochAtStart === this.cacheEpoch) {
      this.cache?.set(cacheKey, base)
    }
    return base
  }

  async lookup(rawIp, { provider, lang, fields } = {}) {
    const normalized = normalizeIp(rawIp)
    if (!normalized) {
      throw new IpRegionError('Invalid IPv4 or IPv6 address', { status: 400, code: 'INVALID_IP' })
    }

    const { ip, version } = normalized
    const effectiveLang = normalizeLangOption(lang) || this.config.defaultLang || 'auto'
    this.metrics.totalLookups += 1

    let resolved
    if (isPrivateOrReservedIp(ip, version)) {
      this.metrics.privateHits += 1
      resolved = {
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
    } else {
      const base = await this._lookupOffline(ip, version)
      const hasOfflineForVersion = this.hasOfflineDatabase(version)
      const { mode, targetId } = normalizeProvider(provider, this.config.ipsbMode || 'off')

      if (!this.onlineEnricher?.enabled || !shouldQueryOnline(base, mode)) {
        if (!base.country) {
          if (hasOfflineForVersion) {
            throw new IpRegionError(`No geolocation record found for IPv${version} address`, {
              status: 404,
              code: 'REGION_NOT_FOUND',
            })
          }
          throw new IpRegionError(`IPv${version} database not loaded`, {
            status: 503,
            code: 'XDB_NOT_LOADED',
          })
        }
        resolved = base
      } else {
        const hit =
          mode === 'cached'
            ? this.onlineEnricher.lookupCachedOnly(ip, targetId)
            : await this.onlineEnricher.lookup(ip, targetId)

        if (!hit) {
          if (!base.country) {
            if (mode === 'cached' && hasOfflineForVersion) {
              throw new IpRegionError(`No geolocation record found for IPv${version} address`, {
                status: 404,
                code: 'REGION_NOT_FOUND',
              })
            }
            throw new IpRegionError(
              hasOfflineForVersion
                ? 'IP geolocation upstream unavailable'
                : `IPv${version} database not loaded and upstream unavailable`,
              {
                status: 503,
                code: 'LOOKUP_UNAVAILABLE',
              }
            )
          }
          resolved = base
        } else {
          this.metrics.onlineEnriched += 1
          resolved = mergeExternalGeo(base, hit.data, hit.providerName)
        }
      }
    }

    const withRisk = {
      ...resolved,
      ...this.classifier.classify(resolved),
    }
    const localized = finalizePublicResult(localizeGeoResult(withRisk, effectiveLang))
    return projectFields(localized, fields)
  }

  async lookupBatch(rawIps, { provider = 'ip2region', lang, fields } = {}) {
    if (!Array.isArray(rawIps) || rawIps.length === 0) {
      throw new IpRegionError('ips must be a non-empty array', { status: 400, code: 'INVALID_BATCH' })
    }
    if (rawIps.length > this.config.batchMaxSize) {
      throw new IpRegionError(`Batch size exceeds limit (${this.config.batchMaxSize})`, {
        status: 400,
        code: 'BATCH_LIMIT_EXCEEDED',
      })
    }

    // Deduplicate normalized IPs within a batch before hitting searchers/upstreams
    const dedupPromises = new Map()
    const entries = rawIps.map(raw => {
      const key = String(raw ?? '').trim()
      const norm = normalizeIp(key)
      if (!norm) {
        return { key, norm: null }
      }
      if (!dedupPromises.has(norm.ip)) {
        dedupPromises.set(
          norm.ip,
          this.lookup(norm.ip, { provider, lang, fields })
            .then(data => ({ ok: true, data }))
            .catch(err => ({ ok: false, err }))
        )
      }
      return { key, norm }
    })

    const results = []
    for (const item of entries) {
      if (!item.norm) {
        results.push({
          ip: item.key,
          success: false,
          errorCode: 'INVALID_IP',
          message: 'Invalid IPv4 or IPv6 address',
        })
        continue
      }
      const outcome = await dedupPromises.get(item.norm.ip)
      if (outcome.ok) {
        results.push({ ip: item.norm.ip, success: true, data: outcome.data })
      } else {
        results.push({
          ip: item.key,
          success: false,
          errorCode: outcome.err?.code || 'INVALID_IP',
          message: outcome.err?.message || 'Lookup failed',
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
