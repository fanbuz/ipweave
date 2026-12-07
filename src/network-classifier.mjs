import fs from 'node:fs'
import { isIpInCidrs, parseCidrList } from './ip-utils.mjs'

const DEFAULT_ANYCAST_CIDRS = parseCidrList([
  '1.1.1.0/24',
  '1.0.0.0/24',
  '8.8.8.0/24',
  '8.8.4.0/24',
  '9.9.9.9/32',
  '223.5.5.0/24',
  '223.6.6.0/24',
  '119.29.29.29/32',
  '104.16.0.0/12',
  '172.64.0.0/13',
  '2001:4860:4860::/48',
  '2606:4700:4700::/48',
  '2400:3200::/32',
])

const HOSTING_ASNS = new Set([
  13335, // Cloudflare
  14061, // DigitalOcean
  14618, // AWS
  15169, // Google Cloud
  16276, // OVH
  16509, // AWS
  20473, // Vultr / Choopa
  24940, // Hetzner
  31898, // Oracle Cloud
  37963, // Alibaba Cloud (Hangzhou)
  45090, // Tencent Cloud
  45102, // Alibaba Cloud
  54113, // Fastly
  63949, // Akamai / Linode
  8075, // Microsoft Azure
  132203, // Tencent Cloud Global
  396982, // Google Cloud
  401701, // Cogent Cloud / Anycast
])

const CRAWLER_PATTERN = /\b(googlebot|bingbot|baiduspider|bytespider|gptbot|claudebot|yandexbot|applebot|duckduckbot|crawler|spider)\b/i
const HOSTING_PATTERN = /\b(cloud|aliyun|alibaba|tencent|huawei|ucloud|aws|amazon|azure|digitalocean|linode|vultr|hetzner|ovh|rackspace|oracle|datacenter|hosting|vps|server|colocation|colo|cogent|akamai|fastly|cloudflare|zenlayer|bgp|google\s*llc)\b|阿里云?|腾讯云?|华为云?|百度云|金山云|京东云|青云|优刻得|机房|数据中心|云计算/i
const ISP_PATTERN = /电信|移动|联通|广电|铁通|\b(chinanet|cmcc|china\s*(?:telecom|mobile|unicom)|comcast|at&t|verizon|charter|spectrum|telefonica|orange|vodafone|deutsche\s*telekom|ntt|kddi|softbank|telstra|singtel|starhub|hkt|cht|broadband|fiber|residential|telecom)\b/i

function emptyRules() {
  return { tor: [], hosting: [], crawler: [], anycast: [] }
}

function loadCustomCidrRules(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return emptyRules()
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Risk CIDR configuration must be a JSON object')
  }
  return {
    tor: parseCidrList(raw.tor || []),
    hosting: parseCidrList(raw.hosting || []),
    crawler: parseCidrList(raw.crawler || []),
    anycast: parseCidrList(raw.anycast || []),
  }
}

/**
 * Pure offline network & risk classifier identifying hosting/cloud providers,
 * anycast infrastructure, residential ISPs, crawlers, and optional Tor exit lists.
 */
export class NetworkClassifier {
  constructor({ riskCidrPath = '' } = {}) {
    this.riskCidrPath = riskCidrPath
    this.custom = emptyRules()
    this.lastError = null
    this.reload()
  }

  prepareReload() {
    return loadCustomCidrRules(this.riskCidrPath)
  }

  commitReload(nextRules) {
    if (!nextRules) return false
    this.custom = nextRules
    this.lastError = null
    return true
  }

  reload() {
    try {
      const next = this.prepareReload()
      return this.commitReload(next)
    } catch (err) {
      this.lastError = err?.message || 'Failed to load custom risk CIDRs'
      return false
    }
  }

  classify({ ip, version, isPrivate, isp = '', organization = '', asnOrganization = '', asn = null }) {
    if (isPrivate) {
      return {
        usageType: 'reserved',
        isHosting: false,
        isAnycast: false,
        isTor: false,
        isCrawler: false,
      }
    }

    const corpus = `${isp} ${organization} ${asnOrganization}`.trim()
    const isAnycast =
      isIpInCidrs(ip, version, DEFAULT_ANYCAST_CIDRS) ||
      isIpInCidrs(ip, version, this.custom.anycast)
    const isTor = isIpInCidrs(ip, version, this.custom.tor)
    const isCrawler =
      isIpInCidrs(ip, version, this.custom.crawler) || CRAWLER_PATTERN.test(corpus)
    const isHosting =
      isIpInCidrs(ip, version, this.custom.hosting) ||
      (asn !== null && HOSTING_ASNS.has(Number(asn))) ||
      HOSTING_PATTERN.test(corpus)

    let usageType = 'unknown'
    if (isTor) {
      usageType = 'tor'
    } else if (isCrawler) {
      usageType = 'crawler'
    } else if (isHosting) {
      usageType = 'hosting'
    } else if (ISP_PATTERN.test(corpus)) {
      usageType = 'isp'
    } else if (corpus) {
      usageType = 'business'
    }

    return {
      usageType,
      isHosting,
      isAnycast,
      isTor,
      isCrawler,
    }
  }

  getStatus() {
    return {
      riskCidrPath: Boolean(this.riskCidrPath),
      lastError: this.lastError,
      customCounts: {
        tor: this.custom.tor.length,
        hosting: this.custom.hosting.length,
        crawler: this.custom.crawler.length,
        anycast: this.custom.anycast.length,
      },
    }
  }
}
