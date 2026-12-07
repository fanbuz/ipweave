import net from 'node:net'

/**
 * Normalize raw IPv4/IPv6 strings: strip whitespace, brackets, IPv6 zone IDs,
 * and IPv4-mapped IPv6 prefixes (`::ffff:x.x.x.x`). Returns null if invalid.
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
  const mappedMatch = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(s)
  if (mappedMatch) {
    s = mappedMatch[1]
  }

  const version = net.isIP(s)
  if (version !== 4 && version !== 6) return null
  return { ip: version === 6 ? s.toLowerCase() : s, version }
}

function ipv4ToUint32(ip) {
  const parts = ip.split('.').map(Number)
  return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0
}

function isPrivateIpv4(ip) {
  const n = ipv4ToUint32(ip)
  // RFC1918, loopback, link-local, CGNAT, documentation & multicast/reserved blocks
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
  if (b0 >= 224) return true
  return false
}

function expandIpv6(ip) {
  const halves = ip.split('::')
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length > 1 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - (left.length + right.length)
  const zeros = missing > 0 ? Array(missing).fill('0') : []
  return [...left, ...zeros, ...right].map(h => Number.parseInt(h || '0', 16))
}

function isPrivateIpv6(ip) {
  const segs = expandIpv6(ip)
  if (segs.length !== 8 || segs.some(Number.isNaN)) return false
  const allZeroPrefix = segs.slice(0, 7).every(x => x === 0)
  if (allZeroPrefix && (segs[7] === 0 || segs[7] === 1)) return true
  if ((segs[0] & 0xfe00) === 0xfc00) return true
  if ((segs[0] & 0xffc0) === 0xfe80) return true
  if ((segs[0] & 0xff00) === 0xff00) return true
  if (segs[0] === 0x2001 && segs[1] === 0x0db8) return true
  return false
}

export function isPrivateOrReservedIp(ip, version) {
  if (version === 4) return isPrivateIpv4(ip)
  if (version === 6) return isPrivateIpv6(ip)
  return false
}

export function extractClientIp(req, trustProxyHeaders = true) {
  if (trustProxyHeaders && req?.headers) {
    const cfIp = normalizeIp(String(req.headers['cf-connecting-ip'] || ''))
    if (cfIp) return cfIp

    const xff = String(req.headers['x-forwarded-for'] || '')
    if (xff) {
      for (const part of xff.split(',')) {
        const parsed = normalizeIp(part)
        if (parsed) return parsed
      }
    }

    const xReal = normalizeIp(String(req.headers['x-real-ip'] || ''))
    if (xReal) return xReal
  }

  return normalizeIp(String(req?.socket?.remoteAddress || ''))
}

function cleanField(val) {
  const s = String(val ?? '').trim()
  return !s || s === '0' ? '' : s
}

export function formatRegionSummary({ country, province, city, isp }) {
  const locParts = []
  for (const item of [country, province, city]) {
    if (item && !locParts.includes(item)) {
      locParts.push(item)
    }
  }
  const location = locParts.join(' · ')
  const geoText = locParts.join(' ')
  const summary = isp ? `${geoText || '未知地区'} (${isp})` : (geoText || '未知地区')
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
    if (/^[A-Za-z]{2}$/.test(last)) {
      country = cleanField(parts[0])
      province = cleanField(parts[1])
      city = cleanField(parts[2])
      isp = cleanField(parts[3])
      countryCode = last.toUpperCase()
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

export function parseUserAgent(uaRaw) {
  const ua = String(uaRaw || '')
  const device = /ipad|macintosh.*mobile/i.test(ua)
    ? 'iPad'
    : /iphone|ipod/i.test(ua)
      ? 'iPhone'
      : /android/i.test(ua)
        ? /mobile/i.test(ua)
          ? 'Android 手机'
          : 'Android 平板'
        : /tablet/i.test(ua)
          ? '平板电脑'
          : /windows|macintosh|linux|x11/i.test(ua)
            ? '桌面设备'
            : '未知设备'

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
            : '未知浏览器'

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
