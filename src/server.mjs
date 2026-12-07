import crypto from 'node:crypto'
import http from 'node:http'
import { extractClientIp, parseUserAgent } from './ip-utils.mjs'
import { MetricsRegistry } from './metrics.mjs'
import { buildOpenApiSpec } from './openapi.mjs'
import { PLAYGROUND_HTML } from './playground.mjs'
import { InboundRateLimiter } from './rate-limiter.mjs'

function resolveCorsOrigin(requestOrigin, allowedOrigins) {
  if (allowedOrigins === '*') return '*'
  if (!requestOrigin) return ''
  return allowedOrigins.includes(requestOrigin) ? requestOrigin : ''
}

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'X-Content-Type-Options': 'nosniff',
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
    const chunks = []
    let total = 0
    req.on('data', chunk => {
      total += chunk.length
      if (total > maxBytes) {
        reject(Object.assign(new Error('Request payload too large'), { status: 413, code: 'PAYLOAD_TOO_LARGE' }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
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
    req.on('error', err => reject(err))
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

function extractBearerOrHeaderToken(req, headerName) {
  const auth = String(req.headers.authorization || '').trim()
  if (/^bearer\s+/i.test(auth)) {
    return auth.replace(/^bearer\s+/i, '').trim()
  }
  return String(req.headers[headerName] || '').trim()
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

export function createIpRegionServer({
  config,
  regionService,
  xdbUpdater = null,
  rateLimiter = null,
  metricsRegistry = null,
  version = '1.1.0',
  startedAt = Date.now(),
}) {
  const apiKeys = Array.isArray(config.apiKeys) ? config.apiKeys : []
  const limiter = rateLimiter || new InboundRateLimiter({ rpm: config.rateLimitRpm || 0 })
  const metrics = metricsRegistry || new MetricsRegistry()
  const openApiDoc = buildOpenApiSpec({ version })

  const getClientIp = req => extractClientIp(req, config.trustProxyHeaders, config.trustedProxies)

  const requireApiKey = (req, res, corsHeaders) => {
    if (apiKeys.length === 0) return true
    const token = extractBearerOrHeaderToken(req, 'x-api-key')
    if (constantTimeMatchesAny(token, apiKeys)) return true
    sendJson(
      res,
      401,
      { code: 401, success: false, errorCode: 'UNAUTHORIZED', message: 'Invalid or missing API key' },
      { ...corsHeaders, 'Cache-Control': 'no-store' }
    )
    return false
  }

  const enforceRateLimit = (req, res, corsHeaders) => {
    if (!limiter.enabled) return {}
    const token = extractBearerOrHeaderToken(req, 'x-api-key')
    const client = getClientIp(req)
    const bucketKey = token ? `key:${crypto.createHash('sha256').update(token).digest('hex').slice(0, 16)}` : `ip:${client?.ip || 'unknown'}`
    const verdict = limiter.consume(bucketKey)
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

    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - startNs) / 1e6
      metrics.observeHttpRequest(metricRoute, res.statusCode || 0, durationMs)
    })

    const method = req.method || 'GET'
    const origin = req.headers.origin || ''
    const corsOrigin = resolveCorsOrigin(origin, config.allowedOrigins)
    const corsHeaders = corsOrigin
      ? {
          'Access-Control-Allow-Origin': corsOrigin,
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization, X-API-Key, X-Admin-Token',
          ...(corsOrigin !== '*' ? { Vary: 'Origin' } : {}),
        }
      : {}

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
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { code: 405, success: false, message: 'Method Not Allowed' }, corsHeaders)
        return
      }
      sendText(res, 200, 'text/html; charset=utf-8', PLAYGROUND_HTML, { 'Cache-Control': 'no-store' })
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
      const text = metrics.renderPrometheus({
        status: regionService.getStatus(),
        uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      })
      sendText(res, 200, 'text/plain; version=0.0.4; charset=utf-8', text, { 'Cache-Control': 'no-store' })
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
      const token = extractBearerOrHeaderToken(req, 'x-admin-token')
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
      try {
        const body = await readJsonBody(req)
        const summary = await xdbUpdater.syncNow({ force: Boolean(body?.force), reload: true })
        sendJson(res, 200, { code: 200, success: true, data: summary }, { ...corsHeaders, 'Cache-Control': 'no-store' })
      } catch (err) {
        sendJson(
          res,
          500,
          { code: 500, success: false, errorCode: 'SYNC_FAILED', message: err?.message || 'XDB sync failed' },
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
      if (!requireApiKey(req, res, corsHeaders)) return
      const rateHeaders = enforceRateLimit(req, res, corsHeaders)
      if (!rateHeaders) return

      const queryIp = url.searchParams.get('ip') || ''
      const opts = resolveLookupOptions(url.searchParams)
      let targetIp = queryIp.trim()
      if (!targetIp) {
        const client = getClientIp(req)
        targetIp = client ? client.ip : ''
      }
      try {
        const data = await regionService.lookup(targetIp, opts)
        sendJson(
          res,
          200,
          { code: 200, success: true, data },
          {
            ...corsHeaders,
            ...rateHeaders,
            'Cache-Control': queryIp ? 'public, max-age=3600' : 'no-store',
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
      if (!requireApiKey(req, res, corsHeaders)) return
      const rateHeaders = enforceRateLimit(req, res, corsHeaders)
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
      try {
        const geo = await regionService.lookup(client.ip, opts)
        const uaInfo = parseUserAgent(req.headers['user-agent'])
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
      if (!requireApiKey(req, res, corsHeaders)) return
      const rateHeaders = enforceRateLimit(req, res, corsHeaders)
      if (!rateHeaders) return

      const opts = resolveLookupOptions(url.searchParams)
      try {
        let ips = []
        let bodyProvider
        let bodyLang
        let bodyFields
        if (method === 'GET') {
          const raw = url.searchParams.get('ips') || ''
          ips = raw
            .split(',')
            .map(s => s.trim())
            .filter(Boolean)
        } else if (method === 'POST') {
          const body = await readJsonBody(req)
          ips = Array.isArray(body?.ips) ? body.ips : []
          bodyProvider = body?.provider
          bodyLang = body?.lang
          bodyFields = Array.isArray(body?.fields) ? body.fields : undefined
        } else {
          sendJson(res, 405, { code: 405, success: false, message: 'Method Not Allowed' }, corsHeaders)
          return
        }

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
