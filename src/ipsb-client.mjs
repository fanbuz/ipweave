import { RegionCache } from './cache.mjs'

export const DEFAULT_IPSB_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

function cleanText(val) {
  const s = String(val ?? '').trim()
  return !s || s === '0' ? '' : s
}

function normalizeIpSbPayload(ip, data) {
  if (!data || typeof data !== 'object') return null
  const countryCode = cleanText(data.country_code).toUpperCase()
  const country = cleanText(data.country)
  const province = cleanText(data.region)
  const city = cleanText(data.city)
  const isp = cleanText(data.isp)
  const organization = cleanText(data.organization)
  const asnNum = Number(data.asn)
  const asn = Number.isFinite(asnNum) && asnNum > 0 ? asnNum : null
  const asnOrganization = cleanText(data.asn_organization)
  const timezone = cleanText(data.timezone)
  const latitude = typeof data.latitude === 'number' && Number.isFinite(data.latitude) ? data.latitude : null
  const longitude = typeof data.longitude === 'number' && Number.isFinite(data.longitude) ? data.longitude : null

  if (!countryCode && !country && !isp && !asn) {
    return null
  }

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

/**
 * api.ip.sb enrichment client with browser-like UA, 24h LRU cache,
 * single-flight coalescing, local rate limiting, and circuit-breaker cooldown.
 */
export class IpSbClient {
  constructor({
    enabled = true,
    baseUrl = 'https://api.ip.sb/geoip',
    timeoutMs = 2500,
    userAgent = DEFAULT_IPSB_UA,
    cacheMaxEntries = 5000,
    cacheTtlMs = 24 * 3600 * 1000,
    cooldownMs = 60 * 1000,
    maxPerSecond = 4,
    maxPerMinute = 80,
    fetchImpl = fetch,
    nowFn = () => Date.now(),
  } = {}) {
    this.enabled = Boolean(enabled)
    this.baseUrl = String(baseUrl || 'https://api.ip.sb/geoip').replace(/\/+$/, '')
    this.timeoutMs = timeoutMs
    this.userAgent = userAgent || DEFAULT_IPSB_UA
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
      const res = await this.fetchImpl(`${this.baseUrl}/${encodeURIComponent(ip)}`, {
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          'User-Agent': this.userAgent,
        },
      })

      if (!res.ok) {
        const err = new Error(`ip.sb HTTP ${res.status}`)
        err.status = res.status
        throw err
      }

      const payload = await res.json()
      const normalized = normalizeIpSbPayload(ip, payload)
      if (!normalized) {
        throw new Error('ip.sb returned empty payload')
      }

      this.consecutiveErrors = 0
      this.metrics.lastError = null
      this.cache.set(ip, normalized, this.nowFn())
      return normalized
    } catch (err) {
      this.metrics.errors += 1
      this.consecutiveErrors += 1
      this.metrics.lastError = err?.message || 'ip.sb request failed'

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
      enabled: this.enabled,
      cooldownRemainingSeconds,
      inflight: this.inflight.size,
      metrics: { ...this.metrics },
      cache: this.cache.snapshotStats(),
    }
  }
}
