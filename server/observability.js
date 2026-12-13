import { randomUUID } from 'node:crypto';

const SAMPLE_WINDOW = 1000;

function percentile(sortedValues, fraction) {
  if (sortedValues.length === 0) return null;
  const index = Math.min(sortedValues.length - 1, Math.ceil(fraction * sortedValues.length) - 1);
  return Math.round(sortedValues[Math.max(0, index)] * 100) / 100;
}

export function createMetrics() {
  const routes = new Map();
  const counters = new Map();
  const startedAt = new Date().toISOString();

  function routeStats(route) {
    if (!routes.has(route)) {
      routes.set(route, { count: 0, status4xx: 0, status5xx: 0, bytesIn: 0, bytesOut: 0, samples: [] });
    }
    return routes.get(route);
  }

  return {
    recordRequest({ route, status, durationMs, bytesIn, bytesOut }) {
      const stats = routeStats(route);
      stats.count += 1;
      if (status >= 500) stats.status5xx += 1;
      else if (status >= 400) stats.status4xx += 1;
      stats.bytesIn += bytesIn;
      stats.bytesOut += bytesOut;
      stats.samples.push(durationMs);
      if (stats.samples.length > SAMPLE_WINDOW) stats.samples.shift();
    },
    increment(name, amount = 1) {
      counters.set(name, (counters.get(name) ?? 0) + amount);
    },
    latency(route) {
      const stats = routes.get(route);
      if (!stats) return null;
      const sorted = [...stats.samples].sort((left, right) => left - right);
      return { p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95), p99: percentile(sorted, 0.99) };
    },
    snapshot() {
      const routeSummaries = {};
      for (const [route, stats] of routes) {
        routeSummaries[route] = {
          count: stats.count,
          status4xx: stats.status4xx,
          status5xx: stats.status5xx,
          bytesIn: stats.bytesIn,
          bytesOut: stats.bytesOut,
          latencyMs: this.latency(route),
        };
      }
      return { startedAt, windowPerRoute: SAMPLE_WINDOW, routes: routeSummaries, counters: Object.fromEntries(counters) };
    },
  };
}

export function createLogger({ silent = false } = {}) {
  const write = (level, fields) => {
    if (silent) return;
    process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), level, ...fields })}\n`);
  };
  return {
    info: (fields) => write('info', fields),
    warn: (fields) => write('warn', fields),
    error: (fields) => write('error', fields),
  };
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;

// One structured log line and one metrics sample per request. The route pattern (not the raw URL)
// is used as the metrics key so document IDs don't explode cardinality.
export function requestTelemetry({ metrics, logger }) {
  return (request, response, next) => {
    const incomingId = request.get('x-request-id');
    request.id = incomingId && REQUEST_ID_PATTERN.test(incomingId) ? incomingId : randomUUID();
    // Handlers push [stage, milliseconds] here; they are reported in Server-Timing and the log line.
    request.timings = [];
    response.setHeader('X-Request-Id', request.id);

    const started = process.hrtime.bigint();
    const elapsedMs = () => Number(process.hrtime.bigint() - started) / 1e6;

    const originalWriteHead = response.writeHead;
    response.writeHead = function writeHeadWithTiming(...args) {
      if (!response.headersSent) {
        const stages = request.timings.map(([name, duration]) => `${name};dur=${duration.toFixed(1)}`);
        response.setHeader('Server-Timing', [`app;dur=${elapsedMs().toFixed(1)}`, ...stages].join(', '));
      }
      return originalWriteHead.apply(this, args);
    };

    response.on('finish', () => {
      const durationMs = elapsedMs();
      const route = request.route ? `${request.method} ${request.baseUrl}${request.route.path}` : `${request.method} (unmatched)`;
      const bytesIn = Number(request.get('content-length') ?? 0);
      const bytesOut = Number(response.getHeader('content-length') ?? 0);
      metrics.recordRequest({ route, status: response.statusCode, durationMs, bytesIn, bytesOut });

      const retryAttempt = Number(request.get('x-retry-attempt') ?? 0);
      if (retryAttempt > 0) metrics.increment('client_retries');

      const level = response.statusCode >= 500 ? 'error' : 'info';
      logger[level]({
        requestId: request.id,
        method: request.method,
        route,
        status: response.statusCode,
        durationMs: Math.round(durationMs * 10) / 10,
        bytesIn,
        bytesOut,
        userId: request.user?.id,
        retryAttempt: retryAttempt || undefined,
        stages: request.timings.length ? Object.fromEntries(request.timings.map(([name, duration]) => [name, Math.round(duration * 10) / 10])) : undefined,
      });
    });
    next();
  };
}
