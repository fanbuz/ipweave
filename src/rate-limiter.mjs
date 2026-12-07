/**
 * Bounded sliding-window per-client inbound rate limiter (`rpm = 0` disables limiting).
 * Uses LRU eviction when `maxKeys` is reached to prevent unbounded memory growth.
 */
export class InboundRateLimiter {
  constructor({ rpm = 0, windowMs = 60000, maxKeys = 10000, nowFn = () => Date.now() } = {}) {
    this.rpm = Number.isFinite(rpm) && rpm > 0 ? Math.floor(rpm) : 0
    this.windowMs = windowMs
    this.maxKeys = Number.isFinite(maxKeys) && maxKeys > 0 ? Math.floor(maxKeys) : 10000
    this.nowFn = nowFn
    this.buckets = new Map()
    this.lastSweepAt = nowFn()
  }

  get enabled() {
    return this.rpm > 0
  }

  consume(key, weight = 1) {
    if (!this.enabled) {
      return { allowed: true, limit: 0, remaining: 0, resetSeconds: 0 }
    }

    const cost = Number.isFinite(weight) && weight > 0 ? Math.floor(weight) : 1
    const now = this.nowFn()
    const cutoff = now - this.windowMs

    if (now - this.lastSweepAt >= this.windowMs) {
      this._sweep(cutoff)
      this.lastSweepAt = now
    }

    let timestamps = this.buckets.get(key)
    if (timestamps) {
      this.buckets.delete(key)
    } else {
      if (this.buckets.size >= this.maxKeys) {
        this._sweep(cutoff)
      }
      while (this.buckets.size >= this.maxKeys) {
        const oldestKey = this.buckets.keys().next().value
        if (oldestKey === undefined) break
        this.buckets.delete(oldestKey)
      }
      timestamps = []
    }

    while (timestamps.length > 0 && timestamps[0] <= cutoff) {
      timestamps.shift()
    }
    this.buckets.set(key, timestamps)

    const oldest = timestamps[0] ?? now
    const resetSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000))

    if (timestamps.length + cost > this.rpm) {
      return {
        allowed: false,
        limit: this.rpm,
        remaining: Math.max(0, this.rpm - timestamps.length),
        resetSeconds,
      }
    }

    for (let i = 0; i < cost; i += 1) {
      timestamps.push(now)
    }
    return {
      allowed: true,
      limit: this.rpm,
      remaining: Math.max(0, this.rpm - timestamps.length),
      resetSeconds,
    }
  }

  _sweep(cutoff) {
    for (const [k, timestamps] of this.buckets.entries()) {
      while (timestamps.length > 0 && timestamps[0] <= cutoff) {
        timestamps.shift()
      }
      if (timestamps.length === 0) {
        this.buckets.delete(k)
      }
    }
  }
}
