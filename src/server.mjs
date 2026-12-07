import crypto from 'node:crypto'
import http from 'node:http'
import { extractClientIp, parseUserAgent } from './ip-utils.mjs'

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

function resolveLookupProvider(searchParams) {
  const enrichRaw = String(searchParams.get('enrich') || '').trim().toLowerCase()
  if (enrichRaw === '1' || enrichRaw === 'true' || enrichRaw === 'yes') {
    return 'ipsb'
  }
  const providerRaw = String(searchParams.get('provider') || '').trim().toLowerCase()
  return providerRaw || undefined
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

export function createIpRegionServer({ config, regionService, xdbUpdater = null, startedAt = Date.now() }) {
  const apiKeys = Array.isArray(config.apiKeys) ? config.apiKeys : []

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

  return http.createServer(async (req, res) => {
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
      res.writeHead(204, { ...corsHeaders, 'Access-Control-Max-Age': '86400' })
      res.end()
      return
    }

    let url
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
    } catch {
      sendJson(res, 400, { code: 400, success: false, message: 'Invalid URL' }, corsHeaders)
      return
    }

    const pathname = url.pathname.replace(/\/+$/, '') || '/'

    if (pathname === '/healthz' || pathname === '/ip/healthz') {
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
          uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
          ...st,
          updater: xdbUpdater ? xdbUpdater.getStatus() : null,
        },
        { ...corsHeaders, 'Cache-Control': 'no-store' }
      )
      return
    }

    if (pathname === '/ip/v1/admin/sync') {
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
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { code: 405, success: false, message: 'Method Not Allowed' }, corsHeaders)
        return
      }
      if (!requireApiKey(req, res, corsHeaders)) return
      const queryIp = url.searchParams.get('ip') || ''
      const provider = resolveLookupProvider(url.searchParams)
      let targetIp = queryIp.trim()
      if (!targetIp) {
        const client = extractClientIp(req, config.trustProxyHeaders)
        targetIp = client ? client.ip : ''
      }
      try {
        const data = await regionService.lookup(targetIp, { provider })
        sendJson(
          res,
          200,
          { code: 200, success: true, data },
          {
            ...corsHeaders,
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
          { ...corsHeaders, 'Cache-Control': 'no-store' }
        )
      }
      return
    }

    if (pathname === '/ip/v1/self') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { code: 405, success: false, message: 'Method Not Allowed' }, corsHeaders)
        return
      }
      if (!requireApiKey(req, res, corsHeaders)) return
      const client = extractClientIp(req, config.trustProxyHeaders)
      if (!client) {
        sendJson(
          res,
          400,
          { code: 400, success: false, errorCode: 'CLIENT_IP_UNKNOWN', message: 'Unable to detect client IP' },
          { ...corsHeaders, 'Cache-Control': 'no-store' }
        )
        return
      }
      const provider = resolveLookupProvider(url.searchParams)
      try {
        const geo = await regionService.lookup(client.ip, { provider })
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
          { ...corsHeaders, 'Cache-Control': 'no-store' }
        )
      } catch (err) {
        const status = Number(err?.status) || 500
        sendJson(
          res,
          status,
          { code: status, success: false, errorCode: err?.code || 'SELF_LOOKUP_FAILED', message: err?.message || 'Lookup failed' },
          { ...corsHeaders, 'Cache-Control': 'no-store' }
        )
      }
      return
    }

    if (pathname === '/ip/v1/batch') {
      if (!requireApiKey(req, res, corsHeaders)) return
      try {
        let ips = []
        if (method === 'GET') {
          const raw = url.searchParams.get('ips') || ''
          ips = raw
            .split(',')
            .map(s => s.trim())
            .filter(Boolean)
        } else if (method === 'POST') {
          const body = await readJsonBody(req)
          ips = Array.isArray(body?.ips) ? body.ips : []
        } else {
          sendJson(res, 405, { code: 405, success: false, message: 'Method Not Allowed' }, corsHeaders)
          return
        }

        const results = await regionService.lookupBatch(ips)
        sendJson(
          res,
          200,
          { code: 200, success: true, data: results },
          { ...corsHeaders, 'Cache-Control': 'no-store' }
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
          { ...corsHeaders, 'Cache-Control': 'no-store' }
        )
      }
      return
    }

    sendJson(res, 404, { code: 404, success: false, message: 'Not Found' }, corsHeaders)
  })
}
