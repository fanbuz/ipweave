const LATENCY_BUCKETS_SECONDS = [0.001, 0.005, 0.025, 0.1, 0.5, 2.5]

function escapeLabel(val) {
  return String(val).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
}

export class MetricsRegistry {
  constructor() {
    this.httpRequests = new Map()
    this.rateLimitedTotal = 0
    this.bucketCounts = new Array(LATENCY_BUCKETS_SECONDS.length + 1).fill(0)
    this.durationSumSeconds = 0
    this.durationCount = 0
  }

  observeHttpRequest(route, status, durationMs) {
    const key = `${route}|${status}`
    this.httpRequests.set(key, (this.httpRequests.get(key) || 0) + 1)

    const seconds = Math.max(0, durationMs / 1000)
    this.durationSumSeconds += seconds
    this.durationCount += 1
    for (let i = 0; i < LATENCY_BUCKETS_SECONDS.length; i += 1) {
      if (seconds <= LATENCY_BUCKETS_SECONDS[i]) {
        this.bucketCounts[i] += 1
      }
    }
    this.bucketCounts[LATENCY_BUCKETS_SECONDS.length] += 1
  }

  incRateLimited() {
    this.rateLimitedTotal += 1
  }

  renderPrometheus({ status, uptimeSeconds }) {
    const lines = [
      '# HELP ipweave_uptime_seconds Process uptime in seconds.',
      '# TYPE ipweave_uptime_seconds gauge',
      `ipweave_uptime_seconds ${uptimeSeconds}`,
      '# HELP ipweave_http_requests_total Total HTTP requests handled.',
      '# TYPE ipweave_http_requests_total counter',
    ]

    for (const [key, count] of this.httpRequests.entries()) {
      const [route, code] = key.split('|')
      lines.push(`ipweave_http_requests_total{route="${escapeLabel(route)}",status="${escapeLabel(code)}"} ${count}`)
    }

    lines.push(
      '# HELP ipweave_rate_limited_total Requests rejected by inbound rate limiter.',
      '# TYPE ipweave_rate_limited_total counter',
      `ipweave_rate_limited_total ${this.rateLimitedTotal}`,
      '# HELP ipweave_http_request_duration_seconds HTTP request latency histogram.',
      '# TYPE ipweave_http_request_duration_seconds histogram'
    )

    for (let i = 0; i < LATENCY_BUCKETS_SECONDS.length; i += 1) {
      lines.push(`ipweave_http_request_duration_seconds_bucket{le="${LATENCY_BUCKETS_SECONDS[i]}"} ${this.bucketCounts[i]}`)
    }
    lines.push(
      `ipweave_http_request_duration_seconds_bucket{le="+Inf"} ${this.bucketCounts[LATENCY_BUCKETS_SECONDS.length]}`,
      `ipweave_http_request_duration_seconds_sum ${this.durationSumSeconds.toFixed(6)}`,
      `ipweave_http_request_duration_seconds_count ${this.durationCount}`
    )

    const m = status?.metrics || {}
    lines.push(
      '# HELP ipweave_lookups_total Total IP lookups by category.',
      '# TYPE ipweave_lookups_total counter',
      `ipweave_lookups_total{kind="all"} ${m.totalLookups || 0}`,
      `ipweave_lookups_total{kind="ipv4"} ${m.ipv4Hits || 0}`,
      `ipweave_lookups_total{kind="ipv6"} ${m.ipv6Hits || 0}`,
      `ipweave_lookups_total{kind="private"} ${m.privateHits || 0}`,
      `ipweave_lookups_total{kind="mmdb"} ${m.mmdbHits || 0}`,
      `ipweave_lookups_total{kind="online_enriched"} ${m.onlineEnriched || 0}`,
      '# HELP ipweave_xdb_reloads_total Successful hot reloads of xdb searchers.',
      '# TYPE ipweave_xdb_reloads_total counter',
      `ipweave_xdb_reloads_total ${m.xdbReloads || 0}`,
      '# HELP ipweave_cache_entries Current number of cached base lookups.',
      '# TYPE ipweave_cache_entries gauge',
      `ipweave_cache_entries ${status?.cache?.size || 0}`,
      '# HELP ipweave_cache_hits_total Base cache hits and misses.',
      '# TYPE ipweave_cache_hits_total counter',
      `ipweave_cache_hits_total ${status?.cache?.hits || 0}`,
      '# TYPE ipweave_cache_misses_total counter',
      `ipweave_cache_misses_total ${status?.cache?.misses || 0}`
    )

    const providers = status?.online?.providers || {}
    if (Object.keys(providers).length > 0) {
      lines.push(
        '# HELP ipweave_upstream_requests_total Online GeoIP upstream requests.',
        '# TYPE ipweave_upstream_requests_total counter',
        '# HELP ipweave_upstream_errors_total Online GeoIP upstream errors.',
        '# TYPE ipweave_upstream_errors_total counter'
      )
      for (const [id, p] of Object.entries(providers)) {
        lines.push(`ipweave_upstream_requests_total{provider="${escapeLabel(id)}"} ${p.metrics?.requests || 0}`)
        lines.push(`ipweave_upstream_errors_total{provider="${escapeLabel(id)}"} ${p.metrics?.errors || 0}`)
      }
    }

    return `${lines.join('\n')}\n`
  }
}
