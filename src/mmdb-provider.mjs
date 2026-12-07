import fs from 'node:fs'
import { Reader } from 'maxmind'

function pickLocalizedName(names) {
  if (!names || typeof names !== 'object') return { en: '', zh: '' }
  return {
    en: String(names.en || '').trim(),
    zh: String(names['zh-CN'] || names['zh-TW'] || '').trim(),
  }
}

function loadMmdbReader(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null
  return new Reader(fs.readFileSync(filePath))
}

/**
 * Optional offline GeoLite2 / DB-IP MMDB reader. Silently disabled when no .mmdb
 * files are mounted, and supports atomic transactional hot reloading.
 */
export class MmdbProvider {
  constructor({ cityPath, asnPath } = {}) {
    this.cityPath = cityPath || ''
    this.asnPath = asnPath || ''
    this.cityReader = null
    this.asnReader = null
    this.lastError = null
    try {
      this.reload()
    } catch (err) {
      this.lastError = err?.message || 'Failed to load MMDB database'
    }
  }

  get enabled() {
    return Boolean(this.cityReader || this.asnReader)
  }

  prepareReload() {
    const cityReader = loadMmdbReader(this.cityPath)
    const asnReader = loadMmdbReader(this.asnPath)
    return { cityReader, asnReader }
  }

  commitReload(prepared) {
    if (!prepared) return this.enabled
    this.cityReader = prepared.cityReader
    this.asnReader = prepared.asnReader
    this.lastError = null
    return this.enabled
  }

  reload() {
    try {
      const next = this.prepareReload()
      return this.commitReload(next)
    } catch (err) {
      this.lastError = err?.message || 'Failed to reload MMDB database'
      throw err
    }
  }

  lookup(ip) {
    if (!this.enabled || !ip) return null

    const cityData = this.cityReader ? this.cityReader.get(ip) : null
    const asnData = this.asnReader ? this.asnReader.get(ip) : null
    if (!cityData && !asnData) return null

    const countryNames = pickLocalizedName(cityData?.country?.names || cityData?.registered_country?.names)
    const subNames = pickLocalizedName(cityData?.subdivisions?.[0]?.names)
    const cityNames = pickLocalizedName(cityData?.city?.names)

    const countryCode = String(
      cityData?.country?.iso_code || cityData?.registered_country?.iso_code || ''
    )
      .trim()
      .toUpperCase()
    const asnRaw = Number(asnData?.autonomous_system_number)
    const asn = Number.isFinite(asnRaw) && asnRaw > 0 ? asnRaw : null
    const asnOrganization = String(asnData?.autonomous_system_organization || '').trim()

    return {
      countryCode,
      country: countryNames.en,
      countryZh: countryNames.zh,
      province: subNames.en,
      provinceZh: subNames.zh,
      city: cityNames.en,
      cityZh: cityNames.zh,
      timezone: String(cityData?.location?.time_zone || '').trim(),
      latitude: typeof cityData?.location?.latitude === 'number' ? cityData.location.latitude : null,
      longitude: typeof cityData?.location?.longitude === 'number' ? cityData.location.longitude : null,
      asn,
      asnOrganization,
      organization: asnOrganization,
      isp: asnOrganization,
    }
  }

  getStatus() {
    return {
      enabled: this.enabled,
      cityLoaded: Boolean(this.cityReader),
      asnLoaded: Boolean(this.asnReader),
      cityDatabaseType: this.cityReader?.metadata?.databaseType || null,
      asnDatabaseType: this.asnReader?.metadata?.databaseType || null,
      lastError: this.lastError,
    }
  }
}
