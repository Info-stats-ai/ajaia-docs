import { Ratelimit } from '@upstash/ratelimit';

// Rate limiting shared across every serverless instance (Upstash Redis), with a defined
// degrade mode: if Redis is not configured, errors, or is slower than REDIS_TIMEOUT_MS, the
// decision falls back to a per-instance in-memory window instead of failing the request or
// waving everything through. `ratelimit_degraded` in /api/metrics counts how often that happens.
const REDIS_TIMEOUT_MS = 150;

function memoryWindow() {
  const windows = new Map();
  return {
    hit(key, max, windowMs, now) {
      let entry = windows.get(key);
      if (!entry || entry.resetAt <= now) {
        entry = { count: 0, resetAt: now + windowMs };
        windows.set(key, entry);
      }
      entry.count += 1;
      if (windows.size > 10_000) {
        for (const [storedKey, stored] of windows) if (stored.resetAt <= now) windows.delete(storedKey);
      }
      return { allowed: entry.count <= max, remaining: Math.max(0, max - entry.count), resetAt: entry.resetAt };
    },
  };
}

export function createRateLimiter({ redis, metrics, logger, now = () => Date.now() }) {
  const memory = memoryWindow();
  const redisLimiters = new Map();

  const redisLimiter = (name, max, windowSeconds) => {
    const id = `${name}:${max}:${windowSeconds}`;
    if (!redisLimiters.has(id)) {
      redisLimiters.set(
        id,
        new Ratelimit({ redis, limiter: Ratelimit.slidingWindow(max, `${windowSeconds} s`), prefix: `ajaia:rl:${name}`, analytics: false }),
      );
    }
    return redisLimiters.get(id);
  };

  async function check(name, key, max, windowSeconds) {
    if (redis) {
      let timer;
      try {
        const result = await Promise.race([
          redisLimiter(name, max, windowSeconds).limit(key),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('redis timeout')), REDIS_TIMEOUT_MS);
          }),
        ]);
        return { allowed: result.success, remaining: result.remaining, resetAt: result.reset, source: 'redis' };
      } catch (error) {
        metrics.increment('ratelimit_degraded');
        logger.warn({ message: 'rate limiter degraded to memory', reason: error.message });
      } finally {
        clearTimeout(timer);
      }
    }
    return { ...memory.hit(`${name}:${key}`, max, windowSeconds * 1000, now()), source: 'memory' };
  }

  return {
    backend: redis ? 'redis' : 'memory',
    check,
    middleware(name, max, keyOf, onLimited) {
      return async (request, response, next) => {
        try {
          const result = await check(name, keyOf(request), max, 60);
          response.setHeader('RateLimit-Policy', `${max};w=60`);
          response.setHeader('RateLimit', `limit=${max}, remaining=${result.remaining}, reset=${Math.max(0, Math.ceil((result.resetAt - now()) / 1000))}`);
          if (!result.allowed) return next(onLimited());
          next();
        } catch (error) {
          next(error);
        }
      };
    },
  };
}
