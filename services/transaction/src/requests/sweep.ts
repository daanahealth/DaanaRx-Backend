// Lazy TTL sweep (T6 / E7) — no scheduler required.
//
// Instead of a cron hitting POST /expire, the sweep runs (a) inline, throttled,
// at the top of every read that could show a stale pending request (queue,
// badge count, provider's own list) and (b) on a best-effort interval while the
// process is awake. Both call the same idempotent service functions, so a
// missed tick only delays the *proactive* release of a reserved unit; every
// mutating path (fulfill/cancel) already re-checks `expires_at` itself.
//
// The actor on every entry stays `system_ttl` / `system_expiry_sweep` — the
// trigger changed, not the attribution (spec B4).

import { expirePendingRequests, sweepExpiredUnitsInRequests } from './service';

const MIN_GAP_MS = Number(process.env.REQUEST_SWEEP_MIN_GAP_MS) || 60_000;

let lastRunAt = 0;
let inFlight: Promise<void> | null = null;

/** Run the sweep unless it ran within MIN_GAP_MS. Never throws — sweep failures
 *  must not break the read that triggered them; they are logged instead. */
export function sweepIfDue(now = new Date()): Promise<void> {
  if (inFlight) return inFlight;
  if (now.getTime() - lastRunAt < MIN_GAP_MS) return Promise.resolve();
  lastRunAt = now.getTime();
  inFlight = (async () => {
    try {
      await expirePendingRequests(now);
      await sweepExpiredUnitsInRequests(now);
    } catch (err) {
      console.error('[requests] TTL sweep failed:', err instanceof Error ? err.message : err);
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

/** Best-effort periodic sweep while the process is awake (free-tier dynos
 *  sleep; the inline path covers the wake-up). unref'd so it never keeps the
 *  process alive. Returns the timer so tests / shutdown can clear it. */
export function startSweepInterval(intervalMs = Number(process.env.REQUEST_SWEEP_INTERVAL_MS) || 5 * 60_000): NodeJS.Timeout {
  const t = setInterval(() => void sweepIfDue(), intervalMs);
  t.unref();
  return t;
}

/** Test hook. */
export function _resetSweepThrottle(): void {
  lastRunAt = 0;
  inFlight = null;
}
