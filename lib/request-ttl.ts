// Dispense-request expiry (spec: clinic flag `request_ttl`).
//
//   'end_of_day' -> 23:59:59 clinic-local on the day the request is created
//   N (hours)    -> created_at + N hours
//
// Clinic-local time uses the IANA zone in clinic_settings.flags.timezone,
// falling back to DEFAULT_TIMEZONE. Pure: no Date.now() inside, callers pass
// `now` so the sweep/tests are deterministic. Uses Intl only (no tz library).

import type { RequestTtl } from './flags';

export const DEFAULT_TIMEZONE = 'America/New_York';

export function isValidTimezone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || tz.trim() === '') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

interface Parts { year: number; month: number; day: number; hour: number; minute: number; second: number }

function partsIn(utc: Date, timeZone: string): Parts {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const out: Record<string, number> = {};
  for (const p of fmt.formatToParts(utc)) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return {
    year: out.year, month: out.month, day: out.day,
    hour: out.hour === 24 ? 0 : out.hour, minute: out.minute, second: out.second,
  };
}

/** Offset (ms) of `timeZone` from UTC at the instant `utcMs`. */
function offsetMs(utcMs: number, timeZone: string): number {
  const p = partsIn(new Date(utcMs), timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - utcMs;
}

/** The UTC instant of a wall-clock time in `timeZone` (DST-safe). */
export function zonedTimeToUtc(
  y: number, m: number, d: number, h: number, mi: number, s: number, timeZone: string,
): Date {
  const asUtc = Date.UTC(y, m - 1, d, h, mi, s);
  let utc = asUtc - offsetMs(asUtc, timeZone);
  const check = offsetMs(utc, timeZone);
  if (asUtc - check !== utc) utc = asUtc - check;
  return new Date(utc);
}

/** 23:59:59 on `now`'s calendar day in `timeZone`. */
export function endOfLocalDay(now: Date, timeZone: string): Date {
  const p = partsIn(now, timeZone);
  return zonedTimeToUtc(p.year, p.month, p.day, 23, 59, 59, timeZone);
}

/** expires_at for a request created at `now` under `ttl`. */
export function computeExpiresAt(ttl: RequestTtl, timeZone: string, now: Date = new Date()): Date {
  const tz = isValidTimezone(timeZone) ? timeZone : DEFAULT_TIMEZONE;
  if (ttl === 'end_of_day') return endOfLocalDay(now, tz);
  return new Date(now.getTime() + ttl * 60 * 60 * 1000);
}
