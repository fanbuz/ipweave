import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { verifyFromFile } from 'ip2region.js'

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

async function downloadAndVerify(url, destPath, { force = false, timeoutMs = 120000, fetchImpl = fetch, verifyFn = verifyFromFile } = {}) {
  const exists = fs.existsSync(destPath)
  const meta = exists ? readMeta(destPath) : {}
  const headers = { 'User-Agent': 'ipweave-xdb-updater/1.0' }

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
        sourceUrl: url,
      })
      return { status: 'not-modified', url, destPath, bytes: fs.statSync(destPath).size }
    }

    if (!res.ok) {
      throw new Error(`HTTP ${res.status} for ${url}`)
    }

    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.byteLength === 0) {
      throw new Error(`Empty xdb payload from ${url}`)
    }

    const sha256 = crypto.createHash('sha256').update(buf).digest('hex')
    if (!force && exists && meta.sha256 && meta.sha256 === sha256) {
      writeMeta(destPath, {
        ...meta,
        etag: res.headers.get('etag') || meta.etag || '',
        lastModified: res.headers.get('last-modified') || meta.lastModified || '',
        checkedAt: new Date().toISOString(),
        sourceUrl: url,
      })
      return { status: 'unchanged', url, destPath, bytes: buf.byteLength, sha256 }
    }

    fs.mkdirSync(path.dirname(destPath), { recursive: true })
    fs.writeFileSync(tmpPath, buf)
    verifyFn(tmpPath)
    fs.renameSync(tmpPath, destPath)

    const nowIso = new Date().toISOString()
    writeMeta(destPath, {
      etag: res.headers.get('etag') || '',
      lastModified: res.headers.get('last-modified') || '',
      sha256,
      bytes: buf.byteLength,
      updatedAt: nowIso,
      checkedAt: nowIso,
      sourceUrl: url,
    })

    return { status: 'updated', url, destPath, bytes: buf.byteLength, sha256 }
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
  fetchImpl = fetch,
  verifyFn = verifyFromFile,
}) {
  const errors = []
  for (const url of urls) {
    try {
      const result = await downloadAndVerify(url, destPath, { force, timeoutMs, fetchImpl, verifyFn })
      return { label, ...result }
    } catch (err) {
      errors.push(`${url}: ${err?.message || 'unknown error'}`)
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
    results.push(
      await syncTargetWithMirrors({
        ...target,
        force: Boolean(options.force),
        timeoutMs: config.xdbUpdateTimeoutMs,
        fetchImpl: options.fetchImpl,
        verifyFn: options.verifyFn,
      })
    )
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
      return this.runningPromise
    }

    this.runningPromise = (async () => {
      const startedAt = new Date().toISOString()
      try {
        const results = await syncXdbFiles(this.config, {
          force,
          fetchImpl: this.fetchImpl,
          verifyFn: this.verifyFn,
        })
        const anyUpdated = results.some(r => r.status === 'updated')
        let reloaded = false
        if (reload && anyUpdated && this.regionService) {
          reloaded = this.regionService.reloadXdb()
        }
        this.lastRun = {
          startedAt,
          finishedAt: new Date().toISOString(),
          success: true,
          anyUpdated,
          reloaded,
          error: null,
          results: results.map(({ label, status, bytes }) => ({ label, status, bytes })),
        }
        return this.lastRun
      } catch (err) {
        this.lastRun = {
          startedAt,
          finishedAt: new Date().toISOString(),
          success: false,
          anyUpdated: false,
          reloaded: false,
          error: err?.message || 'xdb sync failed',
          results: [],
        }
        throw err
      } finally {
        this.runningPromise = null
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
          this.logger.error(JSON.stringify({ level: 'warn', event: 'xdb_auto_update_failed', message: err?.message }))
        })
      }
    }, 5000)
    this.bootCheckTimer.unref()

    this.timer = setInterval(() => {
      if (this.isDatabaseStale()) {
        this.syncNow().catch(err => {
          this.logger.error(JSON.stringify({ level: 'warn', event: 'xdb_auto_update_failed', message: err?.message }))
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
