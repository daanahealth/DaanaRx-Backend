// Provider profile schema (Provider Role v1, spec §B).
//
// Mirrors migration 005's `provider_profiles` table + `provider_credential`
// enum. The auth service validates create/patch bodies with this module; the
// tests exercise the same functions.

export const PROVIDER_CREDENTIALS = ['MD', 'DO', 'NP', 'PA', 'PharmD', 'Other'] as const;
export type ProviderCredential = (typeof PROVIDER_CREDENTIALS)[number];

/**
 * Default classification codes (class_name values of the MASS classification
 * guide — see services/inventory/src/routes/settings.ts DEFAULT_CLASSIFICATION).
 * A clinic's stored classification overrides take precedence when present;
 * this list is the fallback so provider creation works before a clinic has
 * customised its guide.
 */
export const DEFAULT_SPECIALTY_CODES = [
  'CARDIO', 'LIPID', 'PSYCH', 'PULM', 'ENDOCRINE', 'INFECT', 'PAINFLAM',
  'GASTRO', 'UROL', 'NEPHRO', 'SLEEP', 'NEURO', 'VITSUP',
] as const;

export interface ProviderProfileInput {
  fullName: string;
  credential: ProviderCredential;
  specialty: string;
}

export interface ProviderProfile extends ProviderProfileInput {
  userId: string;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export type ProfileParseResult =
  | { ok: true; profile: ProviderProfileInput }
  | { ok: false; error: string };

export type ProfilePatchResult =
  | { ok: true; patch: Partial<ProviderProfileInput> & { active?: boolean } }
  | { ok: false; error: string };

function cleanString(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s.length > 0 ? s : null;
}

/**
 * Validate the three required profile fields for provider creation.
 * `allowedSpecialties` is the clinic's classification class_name list.
 */
export function parseProviderProfile(
  input: unknown,
  allowedSpecialties: readonly string[] = DEFAULT_SPECIALTY_CODES,
): ProfileParseResult {
  const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const fullName = cleanString(body.fullName);
  if (!fullName) return { ok: false, error: 'fullName is required for provider accounts' };

  const credential = cleanString(body.credential);
  if (!credential || !(PROVIDER_CREDENTIALS as readonly string[]).includes(credential)) {
    return { ok: false, error: `credential must be one of: ${PROVIDER_CREDENTIALS.join(', ')}` };
  }

  const specialty = cleanString(body.specialty);
  if (!specialty) return { ok: false, error: 'specialty is required for provider accounts' };
  if (!allowedSpecialties.includes(specialty)) {
    return {
      ok: false,
      error: `specialty must be a classification code (one of: ${allowedSpecialties.join(', ')})`,
    };
  }

  return { ok: true, profile: { fullName, credential: credential as ProviderCredential, specialty } };
}

/** Validate a PATCH body: any subset of the profile fields plus `active`. */
export function parseProviderProfilePatch(
  input: unknown,
  allowedSpecialties: readonly string[] = DEFAULT_SPECIALTY_CODES,
): ProfilePatchResult {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'Request body must be a JSON object' };
  }
  const body = input as Record<string, unknown>;
  const patch: Partial<ProviderProfileInput> & { active?: boolean } = {};

  if ('fullName' in body) {
    const v = cleanString(body.fullName);
    if (!v) return { ok: false, error: 'fullName must be a non-empty string' };
    patch.fullName = v;
  }
  if ('credential' in body) {
    const v = cleanString(body.credential);
    if (!v || !(PROVIDER_CREDENTIALS as readonly string[]).includes(v)) {
      return { ok: false, error: `credential must be one of: ${PROVIDER_CREDENTIALS.join(', ')}` };
    }
    patch.credential = v as ProviderCredential;
  }
  if ('specialty' in body) {
    const v = cleanString(body.specialty);
    if (!v || !allowedSpecialties.includes(v)) {
      return {
        ok: false,
        error: `specialty must be a classification code (one of: ${allowedSpecialties.join(', ')})`,
      };
    }
    patch.specialty = v;
  }
  if ('active' in body) {
    if (typeof body.active !== 'boolean') return { ok: false, error: 'active must be a boolean' };
    patch.active = body.active;
  }
  if (Object.keys(patch).length === 0) {
    return { ok: false, error: 'No updatable fields supplied (fullName, credential, specialty, active)' };
  }
  return { ok: true, patch };
}

/** Map a provider_profiles row to the API shape. */
export function formatProviderProfile(row: {
  user_id: string;
  full_name: string;
  credential: string;
  specialty: string;
  active: boolean;
  created_at: string;
  updated_at: string;
}): ProviderProfile {
  return {
    userId: row.user_id,
    fullName: row.full_name,
    credential: row.credential as ProviderCredential,
    specialty: row.specialty,
    active: row.active,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
