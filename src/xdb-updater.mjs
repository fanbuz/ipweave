import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { verifyFromFile } from 'ip2region.js'

const DEFAULT_MAX_BYTES = 128 * 1024 * 1024

export function sanitizeUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl)
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return String(rawUrl || '')
      .replace(/\/\/[^/@]+@/, '//')
      .replace(/[?#].*$/, '')
  }
}

export function sanitizeErrorMessage(err) {
  const raw = String(err?.message || '').trim()
  if (!raw) return 'unknown error'
  return raw.replace(/https?:\/\/[^\s;)]+/gi, matched => sanitizeUrl(matched))
}

function metaFilePath(destPath) {
  return `${destPath}.meta.json`
}

function readMeta(destPath) {
  const file = metaFilePath(destPath)
  if (!fs.existsSync(file)) return {}
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) || {}
  } catch {
    return {}
  }
}

function writeMeta(destPath, meta) {
  fs.writeFileSync(metaFilePath(destPath), JSON.stringify(meta, null, 2))
}

async function readResponseWithLimit(res, maxBytes, urlLabel) {
  const declared = Number(res.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`Payload too large (${declared} > ${maxBytes} bytes) for ${urlLabel}`)
  }

  if (typeof res.body?.getReader === 'function') {
    const reader = res.body.getReader()
    const chunks = []
    let total = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error(`Payload too large (> ${maxBytes} bytes) for ${urlLabel}`)
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    }
    return Buffer.concat(chunks, total)
  }

  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.byteLength > maxBytes) {
    throw new Error(`Payload too large (${buf.byteLength} > ${maxBytes} bytes) for ${urlLabel}`)
  }
  return buf
}

async function downloadAndVerify(
  url,
  destPath,
  { force = false, timeoutMs = 120000, maxBytes = DEFAULT_MAX_BYTES, fetchImpl = fetch, verifyFn = verifyFromFile } = {}
) {
  const safeUrl = sanitizeUrl(url)
  const exists = fs.existsSync(destPath)
  const meta = exists ? readMeta(destPath) : {}
  const headers = { 'User-Agent': 'ipweave-xdb-updater/1.1.1 (+https://github.com/fanbuz/ipweave)' }

  if (!force && exists) {
    if (meta.etag) headers['If-None-Match'] = meta.etag
    if (meta.lastModified) headers['If-Modified-Since'] = meta.lastModified
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const tmpPath = `${destPath}.tmp`

  try {
    const res = await fetchImpl(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers,
    })

    if (res.status === 304 && exists) {
      writeMeta(destPath, {
        ...meta,
        checkedAt: new Date().toISOString(),
        sourceUrl: safeUrl,
      })
      return { status: 'not-modified', url: safeUrl, destPath, bytes: fs.statSync(destPath).size }
    }

    if (!res.ok) {
      throw new Error(`HTTP ${res.status} for ${safeUrl}`)
    }

    const buf = await readResponseWithLimit(res, maxBytes, safeUrl)
    if (buf.byteLength === 0) {
      throw new Error(`Empty xdb payload from ${safeUrl}`)
    }

    const sha256 = crypto.createHash('sha256').update(buf).digest('hex')
    if (!force && exists && meta.sha256 && meta.sha256 === sha256) {
      writeMeta(destPath, {
        ...meta,
        etag: res.headers.get('etag') || meta.etag || '',
        lastModified: res.headers.get('last-modified') || meta.lastModified || '',
        checkedAt: new Date().toISOString(),
        sourceUrl: safeUrl,
      })
      return { status: 'unchanged', url: safeUrl, destPath, bytes: buf.byteLength, sha256 }
    }

    fs.mkdirSync(path.dirname(destPath), { recursive: true })
    fs.writeFileSync(tmpPath, buf)
    await verifyFn(tmpPath)
    fs.renameSync(tmpPath, destPath)

    const nowIso = new Date().toISOString()
    writeMeta(destPath, {
      etag: res.headers.get('etag') || '',
      lastModified: res.headers.get('last-modified') || '',
      sha256,
      bytes: buf.byteLength,
      updatedAt: nowIso,
      checkedAt: nowIso,
      sourceUrl: safeUrl,
    })

    return { status: 'updated', url: safeUrl, destPath, bytes: buf.byteLength, sha256 }
  } finally {
    clearTimeout(timer)
    if (fs.existsSync(tmpPath)) {
      fs.rmSync(tmpPath, { force: true })
    }
  }
}

export async function syncTargetWithMirrors({
  label,
  destPath,
  urls,
  force = false,
  timeoutMs = 120000,
  maxBytes = DEFAULT_MAX_BYTES,
  fetchImpl = fetch,
  verifyFn = verifyFromFile,
}) {
  const errors = []
  for (const url of urls) {
    const safeUrl = sanitizeUrl(url)
    try {
      const result = await downloadAndVerify(url, destPath, {
        force,
        timeoutMs,
        maxBytes,
        fetchImpl,
        verifyFn,
      })
      return { label, ...result }
    } catch (err) {
      errors.push(`${safeUrl}: ${sanitizeErrorMessage(err)}`)
    }
  }
  throw new Error(`Failed to sync ${label}: ${errors.join('; ')}`)
}

export async function syncXdbFiles(config, options = {}) {
  const targets = [
    { label: 'ipv4', destPath: config.xdbV4Path, urls: config.xdbV4Urls },
    { label: 'ipv6', destPath: config.xdbV6Path, urls: config.xdbV6Urls },
  ]
  const results = []
  for (const target of targets) {
    try {
      results.push(
        await syncTargetWithMirrors({
          ...target,
          force: Boolean(options.force),
          timeoutMs: config.xdbUpdateTimeoutMs,
          maxBytes: config.xdbMaxBytes || DEFAULT_MAX_BYTES,
          fetchImpl: options.fetchImpl,
          verifyFn: options.verifyFn,
        })
      )
    } catch (err) {
      results.push({
        label: target.label,
        status: 'failed',
        destPath: target.destPath,
        bytes: 0,
        error: sanitizeErrorMessage(err),
      })
    }
  }
  return results
}

/**
 * Coordinates startup recovery (when xdb files are missing) and periodic
 * zero-downtime hot reloads without blocking HTTP request traffic.
 */
export class XdbUpdater {
  constructor({ config, regionService = null, fetchImpl = fetch, verifyFn = verifyFromFile, logger = console } = {}) {
    this.config = config
    this.regionService = regionService
    this.fetchImpl = fetchImpl
    this.verifyFn = verifyFn
    this.logger = logger
    this.timer = null
    this.bootCheckTimer = null
    this.runningPromise = null
    this.runningForce = false
    this.pendingForcePromise = null
    this.lastRun = null
  }

  attachRegionService(regionService) {
    this.regionService = regionService
  }

  hasAnyMissingXdb() {
    return !fs.existsSync(this.config.xdbV4Path) || !fs.existsSync(this.config.xdbV6Path)
  }

  isDatabaseStale(now = Date.now()) {
    for (const filePath of [this.config.xdbV4Path, this.config.xdbV6Path]) {
      if (!fs.existsSync(filePath)) return true
      const meta = readMeta(filePath)
      const refTime = meta.checkedAt || meta.updatedAt
      const ts = refTime ? Date.parse(refTime) : fs.statSync(filePath).mtimeMs
      if (!Number.isFinite(ts) || now - ts >= this.config.xdbUpdateIntervalMs) {
        return true
      }
    }
    return false
  }

  async ensureReady() {
    if (!this.config.xdbUpdateOnStartIfMissing || !this.hasAnyMissingXdb()) {
      return { skipped: true, reason: 'present' }
    }
    this.logger.log(JSON.stringify({ level: 'info', event: 'xdb_initial_sync_start' }))
    const res = await this.syncNow({ force: false, reload: false })
    this.logger.log(JSON.stringify({ level: 'info', event: 'xdb_initial_sync_done', results: res.results }))
    return res
  }

  async syncNow({ force = false, reload = true } = {}) {
    if (this.runningPromise) {
      if (!force || this.runningForce) {
        return this.runningPromise
      }
      if (!this.pendingForcePromise) {
        this.pendingForcePromise = this.runningPromise
          .catch(() => {})
          .then(() => {
            this.pendingForcePromise = null
            return this.syncNow({ force: true, reload })
          })
      }
      return this.pendingForcePromise
    }

    this.runningForce = Boolean(force)
    this.runningPromise = (async () => {
      const startedAt = new Date().toISOString()
      let rawResults = []
      try {
        rawResults = await syncXdbFiles(this.config, {
          force,
          fetchImpl: this.fetchImpl,
          verifyFn: this.verifyFn,
        })
        const anyUpdated = rawResults.some(r => r.status === 'updated')
        let reloaded = false
        let reloadError = null
        if (reload && anyUpdated && this.regionService) {
          try {
            reloaded = this.regionService.reloadXdb()
          } catch (err) {
            reloadError = sanitizeErrorMessage(err)
          }
        }

        const failed = rawResults.filter(r => r.status === 'failed')
        const errors = failed.map(f => f.error)
        if (reloadError) errors.push(`reload: ${reloadError}`)

        this.lastRun = {
          startedAt,
          finishedAt: new Date().toISOString(),
          success: errors.length === 0,
          partialSuccess: anyUpdated && errors.length > 0,
          anyUpdated,
          reloaded,
          error: errors.length > 0 ? errors.join('; ') : null,
          results: rawResults.map(({ label, status, bytes, error }) =>
            error ? { label, status, bytes, error } : { label, status, bytes }
          ),
        }

        if (errors.length > 0) {
          const err = new Error(this.lastRun.error)
          err.lastRun = this.lastRun
          throw err
        }

        return this.lastRun
      } catch (err) {
        if (!this.lastRun || this.lastRun.startedAt !== startedAt) {
          this.lastRun = {
            startedAt,
            finishedAt: new Date().toISOString(),
            success: false,
            partialSuccess: false,
            anyUpdated: false,
            reloaded: false,
            error: sanitizeErrorMessage(err) || 'xdb sync failed',
            results: [],
          }
        }
        throw err
      } finally {
        this.runningPromise = null
        this.runningForce = false
      }
    })()

    return this.runningPromise
  }

  start() {
    if (!this.config.xdbAutoUpdate || this.timer) return
    const checkPeriodMs = Math.min(this.config.xdbUpdateIntervalMs, 6 * 3600 * 1000)

    this.bootCheckTimer = setTimeout(() => {
      if (this.isDatabaseStale()) {
        this.syncNow().catch(err => {
          this.logger.error(
            JSON.stringify({ level: 'warn', event: 'xdb_auto_update_failed', message: sanitizeErrorMessage(err) })
          )
        })
      }
    }, 5000)
    this.bootCheckTimer.unref()

    this.timer = setInterval(() => {
      if (this.isDatabaseStale()) {
        this.syncNow().catch(err => {
          this.logger.error(
            JSON.stringify({ level: 'warn', event: 'xdb_auto_update_failed', message: sanitizeErrorMessage(err) })
          )
        })
      }
    }, checkPeriodMs)
    this.timer.unref()
  }

  stop() {
    if (this.bootCheckTimer) {
      clearTimeout(this.bootCheckTimer)
      this.bootCheckTimer = null
    }
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  getStatus() {
    return {
      autoUpdate: this.config.xdbAutoUpdate,
      updateIntervalHours: Math.round(this.config.xdbUpdateIntervalMs / 3600000),
      running: Boolean(this.runningPromise),
      lastRun: this.lastRun,
    }
  }
}
