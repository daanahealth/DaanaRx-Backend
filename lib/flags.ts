// Clinic feature flags (Provider Role v1, spec §flags).
//
// Persisted as `clinic_settings.flags` JSONB (migration 005). Everything is
// OFF by default: a clinic that has never touched flags behaves exactly as it
// did before the provider role existed. The typed schema below is the only
// validator — both the settings route and its tests import it.

export const ATTESTATION_MODES = ['none', 'checkbox', 'signature'] as const;
export type AttestationMode = (typeof ATTESTATION_MODES)[number];

/**
 * How long a dispense request stays `pending` before the TTL sweep expires it.
 *   'end_of_day'  -> expires at local midnight of the day it was created
 *   number        -> hours (1..168)
 */
export type RequestTtl = 'end_of_day' | number;

export interface ClinicFlags {
  /** Providers may create dispense requests. */
  provider_requests_enabled: boolean;
  /** Requests may carry a free-text patient reference. */
  patient_ref_enabled: boolean;
  /** Attestation captured when a request is fulfilled. Schema-only in v1. */
  attestation_mode: AttestationMode;
  /** Pending-request lifetime. */
  request_ttl: RequestTtl;
  /**
   * IANA zone used for 'end_of_day' request expiry (23:59:59 clinic-local).
   * Defaults to America/New_York (the MASS clinic) when unset.
   */
  timezone: string;
}

export const DEFAULT_FLAGS: Readonly<ClinicFlags> = Object.freeze({
  provider_requests_enabled: false,
  patient_ref_enabled: false,
  attestation_mode: 'none',
  request_ttl: 'end_of_day',
  timezone: 'America/New_York',
});

export const FLAG_KEYS = Object.keys(DEFAULT_FLAGS) as ReadonlyArray<keyof ClinicFlags>;

const MAX_TTL_HOURS = 168;

function isValidTimezone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || tz.trim() === '') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

export type FlagsParseResult =
  | { ok: true; flags: Partial<ClinicFlags> }
  | { ok: false; error: string };

/**
 * Validate a PATCH body. Only known keys, only well-typed values. Unknown keys
 * are rejected (not ignored) so a typo never silently no-ops.
 */
export function parseFlagsPatch(input: unknown): FlagsParseResult {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'Request body must be a JSON object of flag values' };
  }
  const body = input as Record<string, unknown>;
  const out: Partial<ClinicFlags> = {};

  for (const key of Object.keys(body)) {
    if (!(FLAG_KEYS as readonly string[]).includes(key)) {
      return { ok: false, error: `Unknown flag "${key}". Known flags: ${FLAG_KEYS.join(', ')}` };
    }
  }

  if ('provider_requests_enabled' in body) {
    if (typeof body.provider_requests_enabled !== 'boolean') {
      return { ok: false, error: 'provider_requests_enabled must be a boolean' };
    }
    out.provider_requests_enabled = body.provider_requests_enabled;
  }
  if ('patient_ref_enabled' in body) {
    if (typeof body.patient_ref_enabled !== 'boolean') {
      return { ok: false, error: 'patient_ref_enabled must be a boolean' };
    }
    out.patient_ref_enabled = body.patient_ref_enabled;
  }
  if ('attestation_mode' in body) {
    const v = body.attestation_mode;
    if (typeof v !== 'string' || !(ATTESTATION_MODES as readonly string[]).includes(v)) {
      return { ok: false, error: `attestation_mode must be one of: ${ATTESTATION_MODES.join(', ')}` };
    }
    out.attestation_mode = v as AttestationMode;
  }
  if ('request_ttl' in body) {
    const v = body.request_ttl;
    const isHours = typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_TTL_HOURS;
    if (v !== 'end_of_day' && !isHours) {
      return {
        ok: false,
        error: `request_ttl must be "end_of_day" or an integer number of hours (1..${MAX_TTL_HOURS})`,
      };
    }
    out.request_ttl = v as RequestTtl;
  }
  if ('timezone' in body) {
    const v = body.timezone;
    if (!isValidTimezone(v)) {
      return { ok: false, error: 'timezone must be a valid IANA zone name (e.g. "America/New_York")' };
    }
    out.timezone = v;
  }

  return { ok: true, flags: out };
}

/**
 * Coerce whatever is stored in the JSONB column into a complete, valid
 * ClinicFlags. Invalid or missing keys fall back to their defaults so a bad
 * row can never break the UI.
 */
export function resolveFlags(stored: unknown): ClinicFlags {
  const parsed = parseFlagsPatch(stored ?? {});
  if (!parsed.ok) return { ...DEFAULT_FLAGS };
  return { ...DEFAULT_FLAGS, ...parsed.flags };
}

export function mergeFlags(current: ClinicFlags, patch: Partial<ClinicFlags>): ClinicFlags {
  return { ...current, ...patch };
}
