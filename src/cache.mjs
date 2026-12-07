export class RegionCache {
  constructor({ maxEntries = 10000, ttlMs = 3600 * 1000 } = {}) {
    this.maxEntries = maxEntries
    this.ttlMs = ttlMs
    this.store = new Map()
    this.stats = {
      hits: 0,
      misses: 0,
    }
  }

  get(key, now = Date.now()) {
    const entry = this.store.get(key)
    if (!entry) {
      this.stats.misses += 1
      return null
    }
    if (now >= entry.expiresAt) {
      this.store.delete(key)
      this.stats.misses += 1
      return null
    }
    // Refresh LRU order
    this.store.delete(key)
    this.store.set(key, entry)
    this.stats.hits += 1
    return entry.value
  }

  set(key, value, now = Date.now()) {
    if (this.store.has(key)) {
      this.store.delete(key)
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey)
      }
    }
    this.store.set(key, {
      value,
      expiresAt: now + this.ttlMs,
    })
  }

  clear() {
    this.store.clear()
  }

  snapshotStats() {
    return {
      size: this.store.size,
      maxEntries: this.maxEntries,
      ttlSeconds: Math.floor(this.ttlMs / 1000),
      hits: this.stats.hits,
      misses: this.stats.misses,
    }
  }
}
