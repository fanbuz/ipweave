import { RegionCache } from './cache.mjs'

export const DEFAULT_USER_AGENT = 'ipweave/1.1.1 (+https://github.com/fanbuz/ipweave)'
// Backward-compatible alias for downstream callers importing DEFAULT_BROWSER_UA
export const DEFAULT_BROWSER_UA = DEFAULT_USER_AGENT

function sanitizeErrorMessage(err) {
  const raw = String(err?.message || '').trim()
  if (!raw) return 'upstream request failed'
  return raw.replace(/https?:\/\/[^\s)]+/gi, matched => {
    try {
      const parsed = new URL(matched)
      return `${parsed.origin}${parsed.pathname}`
    } catch {
      return matched.replace(/[?#].*$/, '')
    }
  })
}

function cleanText(val) {
  const s = String(val ?? '').trim()
  return !s || s === '0' ? '' : s
}

function positiveAsn(val) {
  const n = Number(val)
  return Number.isFinite(n) && n > 0 ? n : null
}

function finiteNumberOrNull(val) {
  return typeof val === 'number' && Number.isFinite(val) ? val : null
}

export function normalizeIpSbPayload(ip, data) {
  if (!data || typeof data !== 'object') return null
  const countryCode = cleanText(data.country_code).toUpperCase()
  const country = cleanText(data.country)
  const province = cleanText(data.region)
  const city = cleanText(data.city)
  const isp = cleanText(data.isp)
  const organization = cleanText(data.organization)
  const asn = positiveAsn(data.asn)
  const asnOrganization = cleanText(data.asn_organization)
  const timezone = cleanText(data.timezone)
  const latitude = finiteNumberOrNull(data.latitude)
  const longitude = finiteNumberOrNull(data.longitude)

  if (!countryCode && !country && !isp && !asn) return null
  return {
    ip: cleanText(data.ip) || ip,
    countryCode,
    country,
    province,
    city,
    isp,
    organization,
    asn,
    asnOrganization,
    timezone,
    latitude,
    longitude,
  }
}

export function normalizeIpWhoIsPayload(ip, data) {
  if (!data || typeof data !== 'object' || data.success === false) return null
  const countryCode = cleanText(data.country_code).toUpperCase()
  const country = cleanText(data.country)
  const province = cleanText(data.region)
  const city = cleanText(data.city)
  const conn = data.connection && typeof data.connection === 'object' ? data.connection : {}
  const isp = cleanText(conn.isp)
  const organization = cleanText(conn.org || conn.isp)
  const asn = positiveAsn(conn.asn)
  const asnOrganization = cleanText(conn.org || conn.isp)
  const timezone = cleanText(data.timezone?.id)
  const latitude = finiteNumberOrNull(data.latitude)
  const longitude = finiteNumberOrNull(data.longitude)

  if (!countryCode && !country && !isp && !asn) return null
  return {
    ip: cleanText(data.ip) || ip,
    countryCode,
    country,
    province,
    city,
    isp,
    organization,
    asn,
    asnOrganization,
    timezone,
    latitude,
    longitude,
  }
}

const BUILTIN_PROVIDERS = {
  ipsb: {
    name: 'ip.sb',
    defaultBaseUrl: 'https://api.ip.sb/geoip',
    buildUrl: (baseUrl, ip) => `${baseUrl}/${encodeURIComponent(ip)}`,
    parsePayload: normalizeIpSbPayload,
  },
  ipwhois: {
    name: 'ipwho.is',
    defaultBaseUrl: 'https://ipwho.is',
    buildUrl: (baseUrl, ip) => `${baseUrl}/${encodeURIComponent(ip)}`,
    parsePayload: normalizeIpWhoIsPayload,
  },
}

/**
 * Generic resilient upstream GeoIP client supporting LRU caching, single-flight
 * coalescing, sliding-window pacing, and 429/403 circuit-breaker cooldown.
 */
export class UpstreamGeoClient {
  constructor({
    id = 'ipsb',
    name,
    enabled = true,
    baseUrl,
    buildUrl,
    parsePayload,
    timeoutMs = 2500,
    userAgent = DEFAULT_USER_AGENT,
    cacheMaxEntries = 5000,
    cacheTtlMs = 24 * 3600 * 1000,
    cooldownMs = 60 * 1000,
    maxPerSecond = 4,
    maxPerMinute = 80,
    fetchImpl = fetch,
    nowFn = () => Date.now(),
  } = {}) {
    const builtin = BUILTIN_PROVIDERS[id] || BUILTIN_PROVIDERS.ipsb
    this.id = id
    this.name = name || builtin.name
    this.enabled = Boolean(enabled)
    this.baseUrl = String(baseUrl || builtin.defaultBaseUrl).replace(/\/+$/, '')
    this.buildUrl = buildUrl || builtin.buildUrl
    this.parsePayload = parsePayload || builtin.parsePayload
    this.timeoutMs = timeoutMs
    this.userAgent = userAgent || DEFAULT_USER_AGENT
    this.cooldownMs = cooldownMs
    this.maxPerSecond = maxPerSecond
    this.maxPerMinute = maxPerMinute
    this.fetchImpl = fetchImpl
    this.nowFn = nowFn

    this.cache = new RegionCache({ maxEntries: cacheMaxEntries, ttlMs: cacheTtlMs })
    this.inflight = new Map()
    this.requestTimestamps = []
    this.consecutiveErrors = 0
    this.cooldownUntil = 0
    this.metrics = {
      requests: 0,
      hits: 0,
      errors: 0,
      cooldownSkips: 0,
      localRateLimited: 0,
      lastError: null,
    }
  }

  _consumeRateToken(now) {
    const oneMinuteAgo = now - 60000
    while (this.requestTimestamps.length > 0 && this.requestTimestamps[0] <= oneMinuteAgo) {
      this.requestTimestamps.shift()
    }
    if (this.requestTimestamps.length >= this.maxPerMinute) {
      return false
    }
    const oneSecondAgo = now - 1000
    let recentSecondCount = 0
    for (let i = this.requestTimestamps.length - 1; i >= 0; i -= 1) {
      if (this.requestTimestamps[i] > oneSecondAgo) {
        recentSecondCount += 1
      } else {
        break
      }
    }
    if (recentSecondCount >= this.maxPerSecond) {
      return false
    }
    this.requestTimestamps.push(now)
    return true
  }

  getCached(ip) {
    if (!this.enabled || !ip) return null
    const cached = this.cache.get(ip, this.nowFn())
    if (cached) {
      this.metrics.hits += 1
    }
    return cached
  }

  async lookup(ip) {
    if (!this.enabled || !ip) return null

    const now = this.nowFn()
    const cached = this.cache.get(ip, now)
    if (cached) {
      this.metrics.hits += 1
      return cached
    }

    if (this.inflight.has(ip)) {
      return this.inflight.get(ip)
    }

    if (now < this.cooldownUntil) {
      this.metrics.cooldownSkips += 1
      return null
    }

    if (!this._consumeRateToken(now)) {
      this.metrics.localRateLimited += 1
      return null
    }

    const promise = this._fetchIp(ip).finally(() => {
      this.inflight.delete(ip)
    })
    this.inflight.set(ip, promise)
    return promise
  }

  async _fetchIp(ip) {
    this.metrics.requests += 1
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)

    try {
      const url = this.buildUrl(this.baseUrl, ip)
      const res = await this.fetchImpl(url, {
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          'User-Agent': this.userAgent,
        },
      })

      if (!res.ok) {
        const err = new Error(`${this.name} HTTP ${res.status}`)
        err.status = res.status
        throw err
      }

      const payload = await res.json()
      const normalized = this.parsePayload(ip, payload)
      if (!normalized) {
        throw new Error(`${this.name} returned empty payload`)
      }

      this.consecutiveErrors = 0
      this.metrics.lastError = null
      this.cache.set(ip, normalized, this.nowFn())
      return normalized
    } catch (err) {
      this.metrics.errors += 1
      this.consecutiveErrors += 1
      this.metrics.lastError = sanitizeErrorMessage(err) || `${this.name} request failed`

      const status = Number(err?.status)
      if (status === 429 || status === 403 || this.consecutiveErrors >= 3) {
        this.cooldownUntil = this.nowFn() + this.cooldownMs
      }
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  getStatus() {
    const now = this.nowFn()
    const cooldownRemainingSeconds =
      now < this.cooldownUntil ? Math.ceil((this.cooldownUntil - now) / 1000) : 0
    return {
      id: this.id,
      name: this.name,
      enabled: this.enabled,
      cooldownRemainingSeconds,
      inflight: this.inflight.size,
      metrics: { ...this.metrics },
      cache: this.cache.snapshotStats(),
    }
  }
}

/**
 * Coordinates an ordered chain of online providers (`ipsb`, `ipwhois`, etc.)
 * with automatic failover and zero-network cached-only queries.
 */
export class OnlineEnricher {
  constructor(clients = []) {
    this.clients = clients.filter(Boolean)
    this.byId = new Map(this.clients.map(c => [c.id, c]))
  }

  get enabled() {
    return this.clients.some(c => c.enabled)
  }

  lookupCachedOnly(ip, preferredId = null) {
    const list = preferredId && this.byId.has(preferredId)
      ? [this.byId.get(preferredId)]
      : this.clients
    for (const client of list) {
      const hit = client.getCached(ip)
      if (hit) return { data: hit, providerName: client.name }
    }
    return null
  }

  async lookup(ip, preferredId = null) {
    if (!this.enabled || !ip) return null

    if (preferredId) {
      const target = this.byId.get(preferredId)
      if (!target || !target.enabled) return null
      const data = await target.lookup(ip)
      return data ? { data, providerName: target.name } : null
    }

    const cachedHit = this.lookupCachedOnly(ip)
    if (cachedHit) return cachedHit

    for (const client of this.clients) {
      if (!client.enabled) continue
      const data = await client.lookup(ip)
      if (data) {
        return { data, providerName: client.name }
      }
    }
    return null
  }

  getStatus() {
    const providers = {}
    for (const client of this.clients) {
      providers[client.id] = client.getStatus()
    }
    return {
      enabled: this.enabled,
      order: this.clients.filter(c => c.enabled).map(c => c.id),
      providers,
    }
  }
}

export function createDefaultOnlineEnricher(config, fetchImpl = fetch) {
  const clients = []
  for (const id of config.onlineProviders || []) {
    if (!BUILTIN_PROVIDERS[id]) continue
    clients.push(
      new UpstreamGeoClient({
        id,
        enabled: true,
        baseUrl: id === 'ipsb' ? config.ipsbBaseUrl : config.ipwhoisBaseUrl,
        timeoutMs: config.ipsbTimeoutMs,
        userAgent: config.ipsbUserAgent,
        cacheMaxEntries: config.ipsbCacheMaxEntries,
        cacheTtlMs: config.ipsbCacheTtlMs,
        cooldownMs: config.ipsbCooldownMs,
        fetchImpl,
      })
    )
  }
  return new OnlineEnricher(clients)
}
