// Data helpers for provider_profiles (migration 005). Shared by the auth
// routes (/me, /users, /invite), the invitations accept flow, and the
// /providers management routes.

import { supabaseServer } from '../utils/supabase';
import {
  DEFAULT_SPECIALTY_CODES,
  formatProviderProfile,
  ProviderProfile,
  ProviderProfileInput,
} from '../../../../lib/provider';

export const PROVIDER_PROFILE_COLUMNS =
  'user_id, full_name, credential, specialty, active, created_at, updated_at';

/** Fetch profiles for a set of user ids, keyed by user_id. Missing ids are simply absent. */
export async function loadProviderProfiles(
  userIds: string[],
): Promise<Map<string, ProviderProfile>> {
  const out = new Map<string, ProviderProfile>();
  if (userIds.length === 0) return out;
  const { data, error } = await supabaseServer
    .from('provider_profiles')
    .select(PROVIDER_PROFILE_COLUMNS)
    .in('user_id', userIds);
  if (error) throw new Error(`Failed to load provider profiles: ${error.message}`);
  for (const row of data || []) out.set(row.user_id, formatProviderProfile(row));
  return out;
}

export async function loadProviderProfile(userId: string): Promise<ProviderProfile | null> {
  const map = await loadProviderProfiles([userId]);
  return map.get(userId) ?? null;
}

/**
 * The clinic's classification class_name list — its stored overrides when
 * present, else the MASS default guide. Used to validate `specialty`.
 */
export async function loadAllowedSpecialties(clinicId: string | null): Promise<string[]> {
  if (!clinicId) return [...DEFAULT_SPECIALTY_CODES];
  const { data } = await supabaseServer
    .from('clinic_settings')
    .select('classification')
    .eq('clinic_id', clinicId)
    .maybeSingle();
  const entries = data && Array.isArray(data.classification) ? data.classification : null;
  if (!entries || entries.length === 0) return [...DEFAULT_SPECIALTY_CODES];
  const names = entries
    .map((e: any) => (typeof e?.class_name === 'string' ? e.class_name : null))
    .filter((n: string | null): n is string => !!n);
  return names.length > 0 ? names : [...DEFAULT_SPECIALTY_CODES];
}

export async function insertProviderProfile(
  userId: string,
  profile: ProviderProfileInput,
): Promise<ProviderProfile> {
  const { data, error } = await supabaseServer
    .from('provider_profiles')
    .insert({
      user_id: userId,
      full_name: profile.fullName,
      credential: profile.credential,
      specialty: profile.specialty,
      active: true,
    })
    .select(PROVIDER_PROFILE_COLUMNS)
    .single();
  if (error || !data) throw new Error(`Failed to create provider profile: ${error?.message}`);
  return formatProviderProfile(data);
}
