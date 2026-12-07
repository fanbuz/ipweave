/**
 * Sliding-window per-client inbound rate limiter (`rpm = 0` disables limiting).
 * Periodically prunes stale buckets to keep memory bounded.
 */
export class InboundRateLimiter {
  constructor({ rpm = 0, windowMs = 60000, nowFn = () => Date.now() } = {}) {
    this.rpm = Number.isFinite(rpm) && rpm > 0 ? Math.floor(rpm) : 0
    this.windowMs = windowMs
    this.nowFn = nowFn
    this.buckets = new Map()
    this.lastSweepAt = nowFn()
  }

  get enabled() {
    return this.rpm > 0
  }

  consume(key) {
    if (!this.enabled) {
      return { allowed: true, limit: 0, remaining: 0, resetSeconds: 0 }
    }

    const now = this.nowFn()
    const cutoff = now - this.windowMs

    if (now - this.lastSweepAt >= this.windowMs) {
      this._sweep(cutoff)
      this.lastSweepAt = now
    }

    let timestamps = this.buckets.get(key)
    if (!timestamps) {
      timestamps = []
      this.buckets.set(key, timestamps)
    }

    while (timestamps.length > 0 && timestamps[0] <= cutoff) {
      timestamps.shift()
    }

    const oldest = timestamps[0] ?? now
    const resetSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000))

    if (timestamps.length >= this.rpm) {
      return {
        allowed: false,
        limit: this.rpm,
        remaining: 0,
        resetSeconds,
      }
    }

    timestamps.push(now)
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
