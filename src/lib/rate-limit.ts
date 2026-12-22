export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetSeconds: number;
  retryAfterSeconds: number;
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

/**
 * In-memory token bucket. It is deliberately tiny: one map lookup and a few
 * arithmetic operations per request. Limits are per process; the README's
 * scale-out notes explain the Redis swap for multiple instances.
 */
export class TokenBucketLimiter {
  private readonly disabled: boolean;
  private readonly buckets = new Map<string, Bucket>();
  private lastCleanupAt = 0;

  constructor(disabled = false) {
    this.disabled = disabled;
  }

  consume(key: string, limit: number, windowSeconds: number, now = Date.now()): RateLimitResult {
    const capacity = Math.max(1, limit);
    const windowMs = Math.max(1, windowSeconds) * 1000;
    const refillPerMs = capacity / windowMs;

    if (this.disabled) {
      return {
        allowed: true,
        limit: capacity,
        remaining: capacity,
        resetSeconds: 0,
        retryAfterSeconds: 0,
      };
    }

    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { tokens: capacity, updatedAt: now };
      this.buckets.set(key, bucket);
    } else {
      const elapsed = Math.max(0, now - bucket.updatedAt);
      bucket.tokens = Math.min(capacity, bucket.tokens + elapsed * refillPerMs);
      bucket.updatedAt = now;
    }

    let allowed = true;
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
    } else {
      allowed = false;
    }

    const secondsToFull = (capacity - bucket.tokens) / refillPerMs / 1000;
    const secondsToToken = (1 - bucket.tokens) / refillPerMs / 1000;

    this.maybeCleanup(now, windowMs);

    return {
      allowed,
      limit: capacity,
      remaining: Math.max(0, Math.floor(bucket.tokens)),
      resetSeconds: Math.max(0, Math.ceil(secondsToFull)),
      retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil(secondsToToken)),
    };
  }

  private maybeCleanup(now: number, windowMs: number): void {
    if (this.buckets.size < 5_000 || now - this.lastCleanupAt < 60_000) return;
    this.lastCleanupAt = now;
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.updatedAt > Math.max(windowMs * 10, 10 * 60_000)) {
        this.buckets.delete(key);
      }
    }
  }

  size(): number {
    return this.buckets.size;
  }
}
