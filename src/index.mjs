import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { RegionCache } from './cache.mjs'
import { loadConfig } from './config.mjs'
import { MmdbProvider } from './mmdb-provider.mjs'
import { NetworkClassifier } from './network-classifier.mjs'
import { createDefaultOnlineEnricher } from './online-providers.mjs'
import { RegionService } from './region-service.mjs'
import { createIpRegionServer } from './server.mjs'
import { XdbUpdater } from './xdb-updater.mjs'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'))
const config = loadConfig(rootDir)

for (const warning of config.warnings || []) {
  console.warn(JSON.stringify({ level: 'warn', event: 'config_warning', message: warning }))
}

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
const onlineEnricher = createDefaultOnlineEnricher(config)
const mmdbProvider = new MmdbProvider({ cityPath: config.mmdbCityPath, asnPath: config.mmdbAsnPath })
const classifier = new NetworkClassifier({ riskCidrPath: config.riskCidrPath })
const regionService = new RegionService({ config, cache, onlineEnricher, mmdbProvider, classifier })
xdbUpdater.attachRegionService(regionService)

const server = createIpRegionServer({
  config,
  regionService,
  xdbUpdater,
  version: pkg.version || '1.1.1',
})

server.listen(config.port, config.host, () => {
  const status = regionService.getStatus()
  console.log(
    JSON.stringify({
      level: 'info',
      event: 'server_started',
      version: pkg.version,
      host: config.host,
      port: config.port,
      cachePolicy: status.cachePolicy,
      ipv4Loaded: status.ipv4Loaded,
      ipv6Loaded: status.ipv6Loaded,
      mmdbLoaded: mmdbProvider.enabled,
      onlineProviders: status.onlineProviders,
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
