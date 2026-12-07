import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from './config.mjs'
import { RegionCache } from './cache.mjs'
import { IpSbClient } from './ipsb-client.mjs'
import { RegionService } from './region-service.mjs'
import { createIpRegionServer } from './server.mjs'
import { XdbUpdater } from './xdb-updater.mjs'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const config = loadConfig(rootDir)

const xdbUpdater = new XdbUpdater({ config })
try {
  await xdbUpdater.ensureReady()
} catch (err) {
  console.error(JSON.stringify({ level: 'warn', event: 'xdb_initial_sync_failed', message: err?.message }))
}

const cache = new RegionCache({
  maxEntries: config.cacheMaxEntries,
  ttlMs: config.cacheTtlMs,
})
const ipSbClient = new IpSbClient({
  enabled: config.ipsbEnabled,
  baseUrl: config.ipsbBaseUrl,
  timeoutMs: config.ipsbTimeoutMs,
  userAgent: config.ipsbUserAgent,
  cacheMaxEntries: config.ipsbCacheMaxEntries,
  cacheTtlMs: config.ipsbCacheTtlMs,
  cooldownMs: config.ipsbCooldownMs,
})
const regionService = new RegionService({ config, cache, ipSbClient })
xdbUpdater.attachRegionService(regionService)

const server = createIpRegionServer({ config, regionService, xdbUpdater })

server.listen(config.port, config.host, () => {
  const status = regionService.getStatus()
  console.log(
    JSON.stringify({
      level: 'info',
      event: 'server_started',
      host: config.host,
      port: config.port,
      cachePolicy: status.cachePolicy,
      ipv4Loaded: status.ipv4Loaded,
      ipv6Loaded: status.ipv6Loaded,
      ipsbMode: status.ipsbMode,
      xdbAutoUpdate: config.xdbAutoUpdate,
    })
  )
  xdbUpdater.start()
})

function shutdown(signal) {
  console.log(JSON.stringify({ level: 'info', event: 'server_stopping', signal }))
  xdbUpdater.stop()
  server.close(() => {
    regionService.close()
    process.exit(0)
  })
  setTimeout(() => process.exit(1), 5000).unref()
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
