// In-memory fixed-window rate limit for the mutating endpoints.
//
// The API's only identity is the self-declared client uuid, and every
// write carries it, so the client id is the key the limiter can use. The
// limit is generous on purpose — the shipped client paces itself at one
// submit per group per minute — so it only stops a runaway or abusive
// script from filling the database; normal play never comes close.
//
// Reads are not limited: they change nothing, answers are capped by the
// `limit` parameter, and the queries run on indexed fields.
//
// The counters live in this process and reset on restart. A multi-replica
// deploy would split one window across replicas; the Railway service runs
// a single replica today.

/** Writes allowed per key per window. */
export const WRITE_LIMIT = {
  maxRequests: 30,
  windowMs: 60_000,
} as const;

// Bound the map: once it grows past this many keys, expired windows are
// dropped so a stream of one-shot client ids cannot grow it without end.
const MAX_TRACKED_KEYS = 10_000;

interface Window {
  count: number;
  startedAt: number;
}

const windows = new Map<string, Window>();

/**
 * Records one request for `key`. Returns 0 when the request is allowed, or
 * the whole seconds until the window resets when the key is over the limit.
 * `now` is injectable so tests can move the clock.
 */
export function rateLimit(key: string, now = Date.now()): number {
  if (windows.size >= MAX_TRACKED_KEYS) {
    for (const [k, win] of windows) {
      if (now - win.startedAt >= WRITE_LIMIT.windowMs) windows.delete(k);
    }
  }
  const win = windows.get(key);
  if (!win || now - win.startedAt >= WRITE_LIMIT.windowMs) {
    windows.set(key, { count: 1, startedAt: now });
    return 0;
  }
  win.count += 1;
  if (win.count <= WRITE_LIMIT.maxRequests) return 0;
  return Math.ceil((win.startedAt + WRITE_LIMIT.windowMs - now) / 1000);
}

/** Test hook: forget every window (the module state outlives one test). */
export function resetRateLimitsForTests(): void {
  windows.clear();
}
