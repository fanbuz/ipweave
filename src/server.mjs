import crypto from 'node:crypto'
import http from 'node:http'
import { normalizeLangOption } from './i18n.mjs'
import { extractClientIp, normalizeIp, parseUserAgent } from './ip-utils.mjs'
import { MetricsRegistry } from './metrics.mjs'
import { buildOpenApiSpec } from './openapi.mjs'
import { PLAYGROUND_HTML } from './playground.mjs'
import { InboundRateLimiter } from './rate-limiter.mjs'

function buildCorsHeaders(requestOrigin, allowedOrigins) {
  if (allowedOrigins === '*') {
    return {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization, X-API-Key, X-Admin-Token, X-Metrics-Token',
    }
  }
  const base = { Vary: 'Origin' }
  if (requestOrigin && Array.isArray(allowedOrigins) && allowedOrigins.includes(requestOrigin)) {
    return {
      ...base,
      'Access-Control-Allow-Origin': requestOrigin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization, X-API-Key, X-Admin-Token, X-Metrics-Token',
    }
  }
  return base
}

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'X-Content-Type-Options': 'nosniff',
    ...(status === 413 ? { Connection: 'close' } : {}),
    ...extraHeaders,
  })
  res.end(payload)
}

function sendText(res, status, contentType, text, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(text),
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  })
  res.end(text)
}

function readJsonBody(req, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers['content-length'])
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      // Drain incoming body gracefully so HTTP 413 writes cleanly without ECONNRESET
      req.resume()
      reject(Object.assign(new Error('Request payload too large'), { status: 413, code: 'PAYLOAD_TOO_LARGE' }))
      return
    }

    const chunks = []
    let total = 0
    let settled = false

    req.on('data', chunk => {
      if (settled) return
      total += chunk.length
      if (total > maxBytes) {
        settled = true
        req.resume()
        reject(Object.assign(new Error('Request payload too large'), { status: 413, code: 'PAYLOAD_TOO_LARGE' }))
        return
      }
      chunks.push(chunk)
    })

    req.on('end', () => {
      if (settled) return
      settled = true
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (!text) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(text))
      } catch {
        reject(Object.assign(new Error('Malformed JSON payload'), { status: 400, code: 'INVALID_JSON' }))
      }
    })

    req.on('error', err => {
      if (settled) return
      settled = true
      reject(err)
    })
  })
}

function resolveLookupOptions(searchParams) {
  const enrichRaw = String(searchParams.get('enrich') || '').trim().toLowerCase()
  const providerRaw = String(searchParams.get('provider') || '').trim().toLowerCase()
  const provider =
    enrichRaw === '1' || enrichRaw === 'true' || enrichRaw === 'yes'
      ? 'ipsb'
      : providerRaw || undefined
  const lang = String(searchParams.get('lang') || '').trim() || undefined
  const fieldsRaw = String(searchParams.get('fields') || '').trim()
  const fields = fieldsRaw
    ? fieldsRaw
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
    : undefined
  return { provider, lang, fields }
}

function extractToken(req, headerName, { preferHeader = false } = {}) {
  const headerVal = String(req.headers[headerName] || '').trim()
  const auth = String(req.headers.authorization || '').trim()
  const bearerVal = /^bearer\s+/i.test(auth) ? auth.replace(/^bearer\s+/i, '').trim() : ''
  if (preferHeader) {
    return headerVal || bearerVal
  }
  return headerVal || bearerVal
}

function constantTimeMatchesAny(candidate, expectedList) {
  if (!candidate || expectedList.length === 0) return false
  const candidateDigest = crypto.createHash('sha256').update(candidate).digest()
  let matched = false
  for (const expected of expectedList) {
    const expectedDigest = crypto.createHash('sha256').update(expected).digest()
    if (crypto.timingSafeEqual(candidateDigest, expectedDigest)) {
      matched = true
    }
  }
  return matched
}

function countUniqueValidBatchIps(rawIps) {
  if (!Array.isArray(rawIps) || rawIps.length === 0) return 0
  const unique = new Set()
  for (const item of rawIps) {
    const norm = normalizeIp(String(item ?? '').trim())
    if (norm) unique.add(norm.ip)
  }
  return unique.size
}

export function createIpRegionServer({
  config,
  regionService,
  xdbUpdater = null,
  rateLimiter = null,
  metricsRegistry = null,
  version = '1.1.1',
  startedAt = Date.now(),
}) {
  const apiKeys = Array.isArray(config.apiKeys) ? config.apiKeys : []
  const limiter =
    rateLimiter ||
    new InboundRateLimiter({
      rpm: config.rateLimitRpm || 0,
      maxKeys: config.rateLimitMaxBuckets || 10000,
    })
  const metrics = metricsRegistry || new MetricsRegistry()
  const openApiDoc = buildOpenApiSpec({ version })

  const getClientIp = req =>
    extractClientIp(req, {
      trustProxyHeaders: Boolean(config.trustProxyHeaders),
      trustedProxies: config.trustedProxies,
      trustCfHeader: Boolean(config.trustCfHeader),
    })

  const requireApiKey = (req, res, corsHeaders) => {
    if (apiKeys.length === 0) {
      return { ok: true, authenticatedKey: null }
    }
    const token = extractToken(req, 'x-api-key')
    if (constantTimeMatchesAny(token, apiKeys)) {
      return { ok: true, authenticatedKey: token }
    }
    sendJson(
      res,
      401,
      { code: 401, success: false, errorCode: 'UNAUTHORIZED', message: 'Invalid or missing API key' },
      { ...corsHeaders, 'Cache-Control': 'no-store' }
    )
    return null
  }

  const enforceRateLimit = (req, res, corsHeaders, authenticatedKey = null, weight = 1) => {
    if (!limiter.enabled) return {}
    const client = getClientIp(req)
    // Only authenticated API keys may partition rate-limit buckets by key
    const bucketKey = authenticatedKey
      ? `key:${crypto.createHash('sha256').update(authenticatedKey).digest('hex').slice(0, 16)}`
      : `ip:${client?.ip || 'unknown'}`
    const verdict = limiter.consume(bucketKey, weight)
    const rateHeaders = {
      'X-RateLimit-Limit': String(verdict.limit),
      'X-RateLimit-Remaining': String(verdict.remaining),
      'X-RateLimit-Reset': String(verdict.resetSeconds),
    }
    if (!verdict.allowed) {
      metrics.incRateLimited()
      sendJson(
        res,
        429,
        { code: 429, success: false, errorCode: 'RATE_LIMIT_EXCEEDED', message: 'Too many requests' },
        { ...corsHeaders, ...rateHeaders, 'Retry-After': String(verdict.resetSeconds), 'Cache-Control': 'no-store' }
      )
      return null
    }
    return rateHeaders
  }

  return http.createServer(async (req, res) => {
    const startNs = process.hrtime.bigint()
    let metricRoute = 'other'
    let metricsRecorded = false
    const recordMetrics = () => {
      if (metricsRecorded) return
      metricsRecorded = true
      const durationMs = Number(process.hrtime.bigint() - startNs) / 1e6
      metrics.observeHttpRequest(metricRoute, res.statusCode || 0, durationMs)
    }
    res.once('finish', recordMetrics)
    res.once('close', recordMetrics)

    const method = req.method || 'GET'
    const origin = req.headers.origin || ''
    const corsHeaders = buildCorsHeaders(origin, config.allowedOrigins)

    if (method === 'OPTIONS') {
      metricRoute = 'options'
      res.writeHead(204, { ...corsHeaders, 'Access-Control-Max-Age': '86400' })
      res.end()
      return
    }

    let url
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
    } catch {
      metricRoute = 'bad_url'
      sendJson(res, 400, { code: 400, success: false, message: 'Invalid URL' }, corsHeaders)
      return
    }

    const pathname = url.pathname.replace(/\/+$/, '') || '/'

    if (pathname === '/') {
      metricRoute = '/'
      if (config.playgroundEnabled === false) {
        sendJson(res, 404, { code: 404, success: false, message: 'Playground is disabled' }, corsHeaders)
        return
      }
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { code: 405, success: false, message: 'Method Not Allowed' }, corsHeaders)
        return
      }
      sendText(res, 200, 'text/html; charset=utf-8', PLAYGROUND_HTML, {
        ...corsHeaders,
        'Cache-Control': 'no-store',
      })
      return
    }

    if (pathname === '/openapi.json') {
      metricRoute = '/openapi.json'
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { code: 405, success: false, message: 'Method Not Allowed' }, corsHeaders)
        return
      }
      sendJson(res, 200, openApiDoc, { ...corsHeaders, 'Cache-Control': 'public, max-age=3600' })
      return
    }

    if (pathname === '/metrics') {
      metricRoute = '/metrics'
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { code: 405, success: false, message: 'Method Not Allowed' }, corsHeaders)
        return
      }
      if (config.metricsToken) {
        const metricsCandidate = extractToken(req, 'x-metrics-token', { preferHeader: true })
        if (!constantTimeMatchesAny(metricsCandidate, [config.metricsToken])) {
          sendJson(
            res,
            401,
            { code: 401, success: false, errorCode: 'UNAUTHORIZED', message: 'Invalid or missing metrics token' },
            { ...corsHeaders, 'Cache-Control': 'no-store' }
          )
          return
        }
      }
      const text = metrics.renderPrometheus({
        status: regionService.getStatus(),
        uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      })
      sendText(res, 200, 'text/plain; version=0.0.4; charset=utf-8', text, {
        ...corsHeaders,
        'Cache-Control': 'no-store',
      })
      return
    }

    if (pathname === '/healthz' || pathname === '/ip/healthz') {
      metricRoute = '/healthz'
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { code: 405, success: false, message: 'Method Not Allowed' }, corsHeaders)
        return
      }
      const st = regionService.getStatus()
      sendJson(
        res,
        200,
        {
          status: 'ok',
          service: 'ipweave',
          version,
          uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
          ...st,
          updater: xdbUpdater ? xdbUpdater.getStatus() : null,
        },
        { ...corsHeaders, 'Cache-Control': 'no-store' }
      )
      return
    }

    if (pathname === '/readyz' || pathname === '/ip/readyz') {
      metricRoute = '/readyz'
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { code: 405, success: false, message: 'Method Not Allowed' }, corsHeaders)
        return
      }
      const st = regionService.getStatus()
      const isReady = Boolean(st.ready ?? (st.ipv4Loaded || st.ipv6Loaded || st.mmdb?.enabled))
      sendJson(
        res,
        isReady ? 200 : 503,
        {
          status: isReady ? 'ok' : 'not_ready',
          ready: isReady,
          service: 'ipweave',
          version,
          uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
          ...st,
          updater: xdbUpdater ? xdbUpdater.getStatus() : null,
        },
        { ...corsHeaders, 'Cache-Control': 'no-store' }
      )
      return
    }

    if (pathname === '/ip/v1/admin/sync') {
      metricRoute = '/ip/v1/admin/sync'
      if (method !== 'POST') {
        sendJson(res, 405, { code: 405, success: false, message: 'Method Not Allowed' }, corsHeaders)
        return
      }
      if (!config.adminToken) {
        sendJson(
          res,
          403,
          { code: 403, success: false, errorCode: 'ADMIN_DISABLED', message: 'Admin sync is disabled' },
          { ...corsHeaders, 'Cache-Control': 'no-store' }
        )
        return
      }
      const token = extractToken(req, 'x-admin-token', { preferHeader: true })
      if (!constantTimeMatchesAny(token, [config.adminToken])) {
        sendJson(
          res,
          401,
          { code: 401, success: false, errorCode: 'UNAUTHORIZED', message: 'Invalid admin token' },
          { ...corsHeaders, 'Cache-Control': 'no-store' }
        )
        return
      }
      if (!xdbUpdater) {
        sendJson(
          res,
          503,
          { code: 503, success: false, errorCode: 'UPDATER_UNAVAILABLE', message: 'XDB updater not initialized' },
          { ...corsHeaders, 'Cache-Control': 'no-store' }
        )
        return
      }

      let body
      try {
        body = await readJsonBody(req)
      } catch (err) {
        const status = Number(err?.status) || 400
        sendJson(
          res,
          status,
          { code: status, success: false, errorCode: err?.code || 'INVALID_JSON', message: err?.message || 'Malformed request body' },
          { ...corsHeaders, 'Cache-Control': 'no-store' }
        )
        return
      }

      try {
        const summary = await xdbUpdater.syncNow({ force: Boolean(body?.force), reload: true })
        sendJson(res, 200, { code: 200, success: true, data: summary }, { ...corsHeaders, 'Cache-Control': 'no-store' })
      } catch (err) {
        sendJson(
          res,
          502,
          {
            code: 502,
            success: false,
            errorCode: 'SYNC_FAILED',
            message: err?.message || 'XDB sync failed',
            ...(err?.lastRun ? { data: err.lastRun } : {}),
          },
          { ...corsHeaders, 'Cache-Control': 'no-store' }
        )
      }
      return
    }

    if (pathname === '/ip/v1/lookup' || pathname === '/ip/v1/region') {
      metricRoute = '/ip/v1/lookup'
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { code: 405, success: false, message: 'Method Not Allowed' }, corsHeaders)
        return
      }
      const auth = requireApiKey(req, res, corsHeaders)
      if (!auth) return
      const rateHeaders = enforceRateLimit(req, res, corsHeaders, auth.authenticatedKey, 1)
      if (!rateHeaders) return

      const rawQueryIp = (url.searchParams.get('ip') || '').trim()
      const hasExplicitIp = Boolean(rawQueryIp)
      const opts = resolveLookupOptions(url.searchParams)
      let targetIp = rawQueryIp
      if (!targetIp) {
        const client = getClientIp(req)
        targetIp = client ? client.ip : ''
      }
      const cacheControl = hasExplicitIp
        ? apiKeys.length > 0
          ? 'private, max-age=3600'
          : 'public, max-age=3600'
        : 'no-store'

      try {
        const data = await regionService.lookup(targetIp, opts)
        sendJson(
          res,
          200,
          { code: 200, success: true, data },
          {
            ...corsHeaders,
            ...rateHeaders,
            'Cache-Control': cacheControl,
          }
        )
      } catch (err) {
        const status = Number(err?.status) || 400
        sendJson(
          res,
          status,
          {
            code: status,
            success: false,
            errorCode: err?.code || 'LOOKUP_FAILED',
            message: err?.message || 'IP lookup failed',
          },
          { ...corsHeaders, ...rateHeaders, 'Cache-Control': 'no-store' }
        )
      }
      return
    }

    if (pathname === '/ip/v1/self') {
      metricRoute = '/ip/v1/self'
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { code: 405, success: false, message: 'Method Not Allowed' }, corsHeaders)
        return
      }
      const auth = requireApiKey(req, res, corsHeaders)
      if (!auth) return
      const rateHeaders = enforceRateLimit(req, res, corsHeaders, auth.authenticatedKey, 1)
      if (!rateHeaders) return

      const client = getClientIp(req)
      if (!client) {
        sendJson(
          res,
          400,
          { code: 400, success: false, errorCode: 'CLIENT_IP_UNKNOWN', message: 'Unable to detect client IP' },
          { ...corsHeaders, ...rateHeaders, 'Cache-Control': 'no-store' }
        )
        return
      }
      const opts = resolveLookupOptions(url.searchParams)
      const effectiveLang = normalizeLangOption(opts.lang) || config.defaultLang || 'auto'
      try {
        const geo = await regionService.lookup(client.ip, opts)
        const uaInfo = parseUserAgent(req.headers['user-agent'], effectiveLang)
        sendJson(
          res,
          200,
          {
            code: 200,
            success: true,
            data: {
              ...geo,
              ...uaInfo,
              timestamp: new Date().toISOString(),
            },
          },
          { ...corsHeaders, ...rateHeaders, 'Cache-Control': 'no-store' }
        )
      } catch (err) {
        const status = Number(err?.status) || 500
        sendJson(
          res,
          status,
          { code: status, success: false, errorCode: err?.code || 'SELF_LOOKUP_FAILED', message: err?.message || 'Lookup failed' },
          { ...corsHeaders, ...rateHeaders, 'Cache-Control': 'no-store' }
        )
      }
      return
    }

    if (pathname === '/ip/v1/batch') {
      metricRoute = '/ip/v1/batch'
      if (method !== 'GET' && method !== 'POST') {
        sendJson(res, 405, { code: 405, success: false, message: 'Method Not Allowed' }, corsHeaders)
        return
      }
      const auth = requireApiKey(req, res, corsHeaders)
      if (!auth) return

      const opts = resolveLookupOptions(url.searchParams)
      let ips = []
      let bodyProvider
      let bodyLang
      let bodyFields

      try {
        if (method === 'GET') {
          const raw = url.searchParams.get('ips') || ''
          ips = raw
            .split(',')
            .map(s => s.trim())
            .filter(Boolean)
        } else {
          const body = await readJsonBody(req)
          ips = Array.isArray(body?.ips) ? body.ips : []
          bodyProvider = body?.provider
          bodyLang = body?.lang
          bodyFields = Array.isArray(body?.fields) ? body.fields : undefined
        }
      } catch (err) {
        const status = Number(err?.status) || 400
        sendJson(
          res,
          status,
          {
            code: status,
            success: false,
            errorCode: err?.code || 'INVALID_JSON',
            message: err?.message || 'Malformed request body',
          },
          { ...corsHeaders, 'Cache-Control': 'no-store' }
        )
        return
      }

      const uniqueCount = countUniqueValidBatchIps(ips)
      const weight = Math.max(1, Math.min(config.batchMaxSize || 100, uniqueCount || 1))
      const rateHeaders = enforceRateLimit(req, res, corsHeaders, auth.authenticatedKey, weight)
      if (!rateHeaders) return

      try {
        const results = await regionService.lookupBatch(ips, {
          provider: opts.provider || bodyProvider || 'ip2region',
          lang: opts.lang || bodyLang,
          fields: opts.fields || bodyFields,
        })
        sendJson(
          res,
          200,
          { code: 200, success: true, data: results },
          { ...corsHeaders, ...rateHeaders, 'Cache-Control': 'no-store' }
        )
      } catch (err) {
        const status = Number(err?.status) || 400
        sendJson(
          res,
          status,
          {
            code: status,
            success: false,
            errorCode: err?.code || 'BATCH_FAILED',
            message: err?.message || 'Batch lookup failed',
          },
          { ...corsHeaders, ...rateHeaders, 'Cache-Control': 'no-store' }
        )
      }
      return
    }

    metricRoute = 'not_found'
    sendJson(res, 404, { code: 404, success: false, message: 'Not Found' }, corsHeaders)
  })
}
