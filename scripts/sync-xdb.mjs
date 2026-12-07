import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../src/config.mjs'
import { syncXdbFiles } from '../src/xdb-updater.mjs'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const force = process.argv.includes('--force')
const config = loadConfig(rootDir)

async function main() {
  const results = await syncXdbFiles(config, { force })
  for (const item of results) {
    const mb = (item.bytes / 1024 / 1024).toFixed(2)
    console.log(`[${item.label}] ${item.status} -> ${item.destPath} (${mb} MB)`)
  }
}

main().catch(err => {
  console.error(err?.message || err)
  process.exit(1)
})
