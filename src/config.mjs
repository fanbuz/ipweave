import fs from 'node:fs'
import path from 'node:path'
import { parseCidrList } from './ip-utils.mjs'

export const DEFAULT_XDB_V4_URL =
  'https://raw.githubusercontent.com/lionsoul2014/ip2region/master/data/ip2region_v4.xdb'
export const DEFAULT_XDB_V6_URL =
  'https://raw.githubusercontent.com/lionsoul2014/ip2region/master/data/ip2region_v6.xdb'

/** Lightweight .env loader that never overwrites existing process.env variables. */
export function loadDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return
  const content = fs.readFileSync(filePath, 'utf8')
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const idx = line.indexOf('=')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim()
    let value = line.slice(idx + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    if (process.env[key] === undefined) {
      process.env[key] = value
    }
  }
}

function positiveInt(value, fallback) {
  const n = Number.parseInt(String(value ?? ''), 10)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

function nonNegativeInt(value, fallback) {
  if (value === undefined || value === '') return fallback
  const n = Number.parseInt(String(value), 10)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

function parseBool(value, fallback) {
  if (value === undefined || value === '') return fallback
  return !['0', 'false', 'no', 'off'].includes(String(value).trim().toLowerCase())
}

function parseCsvList(value) {
  return String(value || '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)
}

function normalizeCachePolicy(value) {
  const policy = String(value || 'content').trim()
  if (policy === 'content' || policy === 'vectorIndex' || policy === 'file') {
    return policy
  }
  return 'content'
}

function normalizeOnlineMode(value, enabled) {
  if (!enabled) return 'off'
  const mode = String(value || 'auto').trim().toLowerCase()
  if (mode === 'auto' || mode === 'enrich' || mode === 'fallback' || mode === 'off') {
    return mode
  }
  return 'auto'
}

function normalizeLang(value) {
  const lang = String(value || 'auto').trim().toLowerCase()
  if (lang === 'zh' || lang === 'zh-cn') return 'zh'
  if (lang === 'en' || lang === 'en-us') return 'en'
  return 'auto'
}

export function loadConfig(rootDir = process.cwd(), env = process.env) {
  loadDotEnv(path.join(rootDir, '.env'))

  const originsRaw = String(env.ALLOWED_ORIGINS ?? '*').trim()
  const allowedOrigins = originsRaw === '*' ? '*' : parseCsvList(originsRaw)

  const resolveDataPath = (rawPath, defaultFile) => {
    const p = String(rawPath || '').trim()
    if (!p) return path.join(rootDir, 'data', defaultFile)
    return path.isAbsolute(p) ? p : path.resolve(rootDir, p)
  }

  const warnings = []
  const ipsbEnabled = parseBool(env.IPSB_ENABLED, true)
  const hasOnlineMode = env.ONLINE_MODE !== undefined && env.ONLINE_MODE !== ''
  const hasIpsbMode = env.IPSB_MODE !== undefined && env.IPSB_MODE !== ''
  if (
    hasOnlineMode &&
    hasIpsbMode &&
    String(env.ONLINE_MODE).trim().toLowerCase() !== String(env.IPSB_MODE).trim().toLowerCase()
  ) {
    warnings.push(
      `Both ONLINE_MODE (${env.ONLINE_MODE}) and IPSB_MODE (${env.IPSB_MODE}) are set; using ONLINE_MODE.`
    )
  }

  const rawMode = hasOnlineMode ? env.ONLINE_MODE : env.IPSB_MODE
  const onlineMode = normalizeOnlineMode(rawMode, ipsbEnabled)
  const rawProviders = parseCsvList(env.ONLINE_PROVIDERS).map(s => s.toLowerCase())
  const onlineProviders =
    onlineMode === 'off'
      ? []
      : rawProviders.length > 0
        ? rawProviders
        : ['ipsb', 'ipwhois']

  const xdbV4Urls = parseCsvList(env.XDB_V4_URL)
  const xdbV6Urls = parseCsvList(env.XDB_V6_URL)
  const trustedProxiesRaw = parseCsvList(env.TRUSTED_PROXIES)
  const trustProxyHeaders = parseBool(env.TRUST_PROXY_HEADERS, false)
  if (trustProxyHeaders && trustedProxiesRaw.length === 0) {
    warnings.push(
      'TRUST_PROXY_HEADERS=true has no effect until TRUSTED_PROXIES CIDRs are configured.'
    )
  }

  return {
    host: String(env.HOST || '0.0.0.0').trim(),
    port: positiveInt(env.PORT, 18081),
    defaultLang: normalizeLang(env.DEFAULT_LANG),
    xdbV4Path: resolveDataPath(env.XDB_V4_PATH, 'ip2region_v4.xdb'),
    xdbV6Path: resolveDataPath(env.XDB_V6_PATH, 'ip2region_v6.xdb'),
    mmdbCityPath: resolveDataPath(env.MMDB_CITY_PATH, 'GeoLite2-City.mmdb'),
    mmdbAsnPath: resolveDataPath(env.MMDB_ASN_PATH, 'GeoLite2-ASN.mmdb'),
    riskCidrPath: resolveDataPath(env.RISK_CIDR_PATH, 'risk-cidrs.json'),
    xdbV4Urls: xdbV4Urls.length > 0 ? xdbV4Urls : [DEFAULT_XDB_V4_URL],
    xdbV6Urls: xdbV6Urls.length > 0 ? xdbV6Urls : [DEFAULT_XDB_V6_URL],
    xdbAutoUpdate: parseBool(env.XDB_AUTO_UPDATE, true),
    xdbUpdateIntervalMs: positiveInt(env.XDB_UPDATE_INTERVAL_HOURS, 168) * 3600 * 1000,
    xdbUpdateOnStartIfMissing: parseBool(env.XDB_UPDATE_ON_START_IF_MISSING, true),
    xdbUpdateTimeoutMs: positiveInt(env.XDB_UPDATE_TIMEOUT_MS, 120000),
    xdbMaxBytes: positiveInt(env.XDB_MAX_MB, 128) * 1024 * 1024,
    cachePolicy: normalizeCachePolicy(env.XDB_CACHE_POLICY),
    verifyXdb: parseBool(env.VERIFY_XDB, true),
    cacheMaxEntries: positiveInt(env.CACHE_MAX_ENTRIES, 10000),
    cacheTtlMs: positiveInt(env.CACHE_TTL_SECONDS, 3600) * 1000,
    batchMaxSize: positiveInt(env.BATCH_MAX_SIZE, 100),
    trustProxyHeaders,
    trustedProxies: parseCidrList(trustedProxiesRaw),
    trustedProxiesRaw,
    trustCfHeader: parseBool(env.TRUST_CF_HEADER, false),
    rateLimitRpm: nonNegativeInt(env.RATE_LIMIT_RPM, 0),
    rateLimitMaxBuckets: positiveInt(env.RATE_LIMIT_MAX_BUCKETS, 10000),
    allowedOrigins,
    apiKeys: parseCsvList(env.API_KEY),
    adminToken: String(env.ADMIN_TOKEN || '').trim(),
    metricsToken: String(env.METRICS_TOKEN || '').trim(),
    playgroundEnabled: parseBool(env.PLAYGROUND_ENABLED, true),
    ipsbEnabled,
    ipsbMode: onlineMode,
    onlineProviders,
    ipsbBaseUrl: String(env.IPSB_BASE_URL || 'https://api.ip.sb/geoip').trim(),
    ipwhoisBaseUrl: String(env.IPWHOIS_BASE_URL || 'https://ipwho.is').trim(),
    ipsbTimeoutMs: positiveInt(env.IPSB_TIMEOUT_MS, 2500),
    ipsbCacheMaxEntries: positiveInt(env.IPSB_CACHE_MAX_ENTRIES, 5000),
    ipsbCacheTtlMs: positiveInt(env.IPSB_CACHE_TTL_SECONDS, 86400) * 1000,
    ipsbCooldownMs: positiveInt(env.IPSB_COOLDOWN_SECONDS, 60) * 1000,
    ipsbUserAgent: String(env.IPSB_USER_AGENT || '').trim(),
    warnings,
  }
}
