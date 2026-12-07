import net from 'node:net'

function hexMappedIpv4ToDotted(s) {
  const segs = expandIpv6Segments(s)
  if (!segs) return null
  const isV4Mapped =
    segs[0] === 0 &&
    segs[1] === 0 &&
    segs[2] === 0 &&
    segs[3] === 0 &&
    segs[4] === 0 &&
    segs[5] === 0xffff
  if (!isV4Mapped) return null
  return `${(segs[6] >>> 8) & 0xff}.${segs[6] & 0xff}.${(segs[7] >>> 8) & 0xff}.${segs[7] & 0xff}`
}

/**
 * Normalize raw IPv4/IPv6 strings: strip whitespace, brackets, IPv6 zone IDs,
 * and IPv4-mapped IPv6 forms (both `::ffff:a.b.c.d` and hex `::ffff:7f00:1`).
 * Returns null if invalid.
 */
export function normalizeIp(raw) {
  if (typeof raw !== 'string') return null
  let s = raw.trim()
  if (!s) return null

  const zoneIdx = s.indexOf('%')
  if (zoneIdx !== -1) {
    s = s.slice(0, zoneIdx)
  }

  if (s.startsWith('[') && s.endsWith(']')) {
    s = s.slice(1, -1)
  }

  const dottedMapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(s)
  if (dottedMapped) {
    s = dottedMapped[1]
  } else if (net.isIPv6(s)) {
    const hexMapped = hexMappedIpv4ToDotted(s)
    if (hexMapped) {
      s = hexMapped
    }
  }

  const version = net.isIP(s)
  if (version !== 4 && version !== 6) return null
  return { ip: version === 6 ? s.toLowerCase() : s, version }
}

/**
 * Parse a single proxy header hop (`1.2.3.4`, `1.2.3.4:51234`, `[2001:db8::1]:443`, `::1`).
 * Returns normalized `{ ip, version }` or `null` if malformed.
 */
export function parseProxyHop(raw) {
  if (typeof raw !== 'string') return null
  let s = raw.trim()
  if (!s) return null

  // [ipv6]:port or [ipv6]
  const bracketed = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(s)
  if (bracketed) {
    if (bracketed[2]) {
      const port = Number.parseInt(bracketed[2], 10)
      if (port < 1 || port > 65535) return null
    }
    return normalizeIp(bracketed[1])
  }

  // ipv4:port (distinguish from IPv6 by having a single colon)
  const firstColon = s.indexOf(':')
  if (firstColon !== -1 && firstColon === s.lastIndexOf(':')) {
    const host = s.slice(0, firstColon)
    const portStr = s.slice(firstColon + 1)
    if (!/^\d{1,5}$/.test(portStr)) return null
    const port = Number.parseInt(portStr, 10)
    if (port < 1 || port > 65535) return null
    const norm = normalizeIp(host)
    return norm?.version === 4 ? norm : null
  }

  return normalizeIp(s)
}

export function ipv4ToUint32(ip) {
  const parts = ip.split('.').map(Number)
  return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0
}

export function expandIpv6Segments(ip) {
  if (net.isIPv6(ip) === false) return null
  let normalizedInput = ip
  const lastColon = ip.lastIndexOf(':')
  const tail = lastColon !== -1 ? ip.slice(lastColon + 1) : ''
  if (tail.includes('.') && net.isIPv4(tail)) {
    const octets = tail.split('.').map(Number)
    const hi = ((octets[0] << 8) | octets[1]).toString(16)
    const lo = ((octets[2] << 8) | octets[3]).toString(16)
    normalizedInput = `${ip.slice(0, lastColon)}:${hi}:${lo}`
  }

  const halves = normalizedInput.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length > 1 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - (left.length + right.length)
  if (missing < 0) return null
  const zeros = missing > 0 ? Array(missing).fill('0') : []
  const segs = [...left, ...zeros, ...right].map(h => Number.parseInt(h || '0', 16))
  if (segs.length !== 8 || segs.some(Number.isNaN)) return null
  return segs
}

export function ipv6ToBigInt(ip) {
  const segs = expandIpv6Segments(ip)
  if (!segs) return null
  let value = 0n
  for (const seg of segs) {
    value = (value << 16n) | BigInt(seg)
  }
  return value
}

export function parseCidr(raw) {
  const text = String(raw || '').trim()
  if (!text) return null
  const slashIdx = text.indexOf('/')
  const ipPart = slashIdx === -1 ? text : text.slice(0, slashIdx)
  const norm = normalizeIp(ipPart)
  if (!norm) return null

  const maxBits = norm.version === 4 ? 32 : 128
  const prefix = slashIdx === -1 ? maxBits : Number.parseInt(text.slice(slashIdx + 1), 10)
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxBits) return null

  if (norm.version === 4) {
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
    return {
      version: 4,
      network: (ipv4ToUint32(norm.ip) & mask) >>> 0,
      mask,
    }
  }

  const addr = ipv6ToBigInt(norm.ip)
  const shift = BigInt(128 - prefix)
  const allOnes = (1n << 128n) - 1n
  const mask = prefix === 0 ? 0n : (allOnes << shift) & allOnes
  return {
    version: 6,
    network: addr & mask,
    mask,
  }
}

export function parseCidrList(entries) {
  const list = Array.isArray(entries) ? entries : String(entries || '').split(',')
  const parsed = []
  for (const entry of list) {
    const cidr = parseCidr(entry)
    if (cidr) parsed.push(cidr)
  }
  return parsed
}

export function isIpInCidrs(ip, version, cidrs) {
  if (!cidrs || cidrs.length === 0) return false
  if (version === 4) {
    const num = ipv4ToUint32(ip)
    for (const c of cidrs) {
      if (c.version === 4 && ((num & c.mask) >>> 0) === c.network) return true
    }
    return false
  }
  const big = ipv6ToBigInt(ip)
  if (big === null) return false
  for (const c of cidrs) {
    if (c.version === 6 && (big & c.mask) === c.network) return true
  }
  return false
}

function isPrivateIpv4(ip) {
  const n = ipv4ToUint32(ip)
  const b0 = (n >>> 24) & 0xff
  const b1 = (n >>> 16) & 0xff
  const b2 = (n >>> 8) & 0xff

  if (b0 === 0 || b0 === 10 || b0 === 127) return true
  if (b0 === 100 && b1 >= 64 && b1 <= 127) return true
  if (b0 === 169 && b1 === 254) return true
  if (b0 === 172 && b1 >= 16 && b1 <= 31) return true
  if (b0 === 192 && b1 === 0 && (b2 === 0 || b2 === 2)) return true
  if (b0 === 192 && b1 === 168) return true
  if (b0 === 198 && (b1 === 18 || b1 === 19)) return true
  if (b0 === 198 && b1 === 51 && b2 === 100) return true
  if (b0 === 203 && b1 === 0 && b2 === 113) return true
  if (b0 >= 224) return true
  return false
}

function isPrivateIpv6(ip) {
  const segs = expandIpv6Segments(ip)
  if (!segs) return false
  const allZeroPrefix = segs.slice(0, 7).every(x => x === 0)
  if (allZeroPrefix && (segs[7] === 0 || segs[7] === 1)) return true
  // fc00::/7 (Unique Local Address)
  if ((segs[0] & 0xfe00) === 0xfc00) return true
  // fe80::/10 (Link-local)
  if ((segs[0] & 0xffc0) === 0xfe80) return true
  // ff00::/8 (Multicast)
  if ((segs[0] & 0xff00) === 0xff00) return true
  // 2001:db8::/32 (Documentation)
  if (segs[0] === 0x2001 && segs[1] === 0x0db8) return true
  // 100::/64 (Discard-Only)
  if (segs[0] === 0x0100 && segs[1] === 0 && segs[2] === 0 && segs[3] === 0) return true
  // 64:ff9b::/96 (NAT64) -> check if embedded IPv4 is private/reserved
  if (
    segs[0] === 0x0064 &&
    segs[1] === 0xff9b &&
    segs[2] === 0 &&
    segs[3] === 0 &&
    segs[4] === 0 &&
    segs[5] === 0
  ) {
    const embeddedV4 = `${(segs[6] >>> 8) & 0xff}.${segs[6] & 0xff}.${(segs[7] >>> 8) & 0xff}.${segs[7] & 0xff}`
    return isPrivateIpv4(embeddedV4)
  }
  return false
}

export function isPrivateOrReservedIp(ip, version) {
  if (version === 4) return isPrivateIpv4(ip)
  if (version === 6) return isPrivateIpv6(ip)
  return false
}

/**
 * Extract caller IP safely:
 * - Proxy headers are ONLY inspected when `trustProxyHeaders` is true, `trustedProxies`
 *   is non-empty, AND the direct socket address belongs to `trustedProxies`.
 * - `CF-Connecting-IP` is only honored when `trustCfHeader` is explicitly enabled.
 * - `X-Forwarded-For` is walked right-to-left skipping trusted hops and stops
 *   immediately on any malformed hop instead of skipping over it.
 */
export function extractClientIp(
  req,
  trustProxyHeadersOrOpts = false,
  trustedProxiesArg = [],
  trustCfHeaderArg = false
) {
  let trustProxyHeaders = false
  let trustedProxies = trustedProxiesArg
  let trustCfHeader = trustCfHeaderArg

  if (typeof trustProxyHeadersOrOpts === 'object' && trustProxyHeadersOrOpts !== null) {
    trustProxyHeaders = Boolean(trustProxyHeadersOrOpts.trustProxyHeaders)
    trustedProxies = trustProxyHeadersOrOpts.trustedProxies || []
    trustCfHeader = Boolean(trustProxyHeadersOrOpts.trustCfHeader)
  } else {
    trustProxyHeaders = Boolean(trustProxyHeadersOrOpts)
  }

  const socketIp = normalizeIp(String(req?.socket?.remoteAddress || ''))
  const cidrs = Array.isArray(trustedProxies) ? trustedProxies : parseCidrList(trustedProxies)
  const canTrustHeaders =
    trustProxyHeaders &&
    cidrs.length > 0 &&
    socketIp !== null &&
    isIpInCidrs(socketIp.ip, socketIp.version, cidrs)

  if (canTrustHeaders && req?.headers) {
    if (trustCfHeader) {
      const cfIp = parseProxyHop(String(req.headers['cf-connecting-ip'] || ''))
      if (cfIp) return cfIp
    }

    const xff = String(req.headers['x-forwarded-for'] || '')
    if (xff) {
      const rawHops = xff.split(',')
      let lastTrustedOrValid = null
      for (let i = rawHops.length - 1; i >= 0; i -= 1) {
        const parsed = parseProxyHop(rawHops[i])
        if (!parsed) {
          // Malformed hop detected: abort XFF traversal and use verified socket peer instead of untrusted left entries
          return socketIp
        }
        if (!isIpInCidrs(parsed.ip, parsed.version, cidrs)) {
          return parsed
        }
        lastTrustedOrValid = parsed
      }
      if (lastTrustedOrValid) return lastTrustedOrValid
    }

    const xReal = parseProxyHop(String(req.headers['x-real-ip'] || ''))
    if (xReal) return xReal
  }

  return socketIp
}

function cleanField(val) {
  const s = String(val ?? '').trim()
  return !s || s === '0' ? '' : s
}

export function formatRegionSummary({ country, province, city, isp, unknownLabel = '未知地区' }) {
  const locParts = []
  for (const item of [country, province, city]) {
    if (item && !locParts.includes(item)) {
      locParts.push(item)
    }
  }
  const location = locParts.join(' · ')
  const geoText = locParts.join(' ')
  const summary = isp ? `${geoText || unknownLabel} (${isp})` : (geoText || unknownLabel)
  return { location, summary }
}

/**
 * Parse raw ip2region pipe-delimited string.
 * Supports v3 5-field format (`country|province|city|isp|countryCode`) and legacy 4/5-field formats.
 */
export function parseRegionString(raw) {
  const text = String(raw || '').trim()
  if (!text) {
    return {
      countryCode: '',
      country: '',
      province: '',
      city: '',
      isp: '',
      location: '',
      summary: '',
      raw: '',
    }
  }

  const parts = text.split('|')
  let country = ''
  let province = ''
  let city = ''
  let isp = ''
  let countryCode = ''

  if (parts.length >= 5) {
    const last = cleanField(parts[4])
    const isV3Format = /^[A-Za-z]{2}$/.test(last) || last === ''
    if (isV3Format) {
      country = cleanField(parts[0])
      province = cleanField(parts[1])
      city = cleanField(parts[2])
      isp = cleanField(parts[3])
      countryCode = /^[A-Za-z]{2}$/.test(last) ? last.toUpperCase() : ''
    } else {
      country = cleanField(parts[0])
      province = cleanField(parts[2])
      city = cleanField(parts[3])
      isp = cleanField(parts[4])
    }
  } else {
    country = cleanField(parts[0])
    province = cleanField(parts[1])
    city = cleanField(parts[2])
    isp = cleanField(parts[3])
  }

  const { location, summary } = formatRegionSummary({ country, province, city, isp })

  return {
    countryCode,
    country,
    province,
    city,
    isp,
    location,
    summary,
    raw: text,
  }
}

export function parseUserAgent(uaRaw, lang = 'auto') {
  const ua = String(uaRaw || '')
  const isEn = lang === 'en'

  const device = /ipad|macintosh.*mobile/i.test(ua)
    ? 'iPad'
    : /iphone|ipod/i.test(ua)
      ? 'iPhone'
      : /android/i.test(ua)
        ? /mobile/i.test(ua)
          ? isEn ? 'Android Phone' : 'Android 手机'
          : isEn ? 'Android Tablet' : 'Android 平板'
        : /tablet/i.test(ua)
          ? isEn ? 'Tablet' : '平板电脑'
          : /windows|macintosh|linux|x11/i.test(ua)
            ? isEn ? 'Desktop' : '桌面设备'
            : isEn ? 'Unknown Device' : '未知设备'

  const browser = /edg(?:e|a|ios)?\//i.test(ua)
    ? 'Edge'
    : /opr\/|opera|opios\//i.test(ua)
      ? 'Opera'
      : /fxios\/|firefox\//i.test(ua)
        ? 'Firefox'
        : /crios\/|chrome\//i.test(ua)
          ? 'Chrome'
          : /safari\//i.test(ua)
            ? 'Safari'
            : isEn ? 'Unknown Browser' : '未知浏览器'

  const os = /windows/i.test(ua)
    ? 'Windows'
    : /mac os x|macintosh/i.test(ua)
      ? 'macOS'
      : /iphone|ipad|ipod/i.test(ua)
        ? 'iOS'
        : /android/i.test(ua)
          ? 'Android'
          : /linux/i.test(ua)
            ? 'Linux'
            : ''

  return { device, browser, os }
}
