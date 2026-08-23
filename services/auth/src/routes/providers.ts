// Provider account management (superadmin only). Mounted at /auth/providers.
//
//   GET    /auth/providers            list providers in the active clinic
//   GET    /auth/providers/:userId    one provider (user + profile)
//   PATCH  /auth/providers/:userId    edit fullName/credential/specialty/active
//
// Creation happens through POST /auth/invite (role 'provider' + profile
// fields) or an invitation with role 'provider' — there is no self-signup.
// Deactivating (active=false) fires onProviderDeactivated (spec E6).

import { Router, Request, Response } from 'express';
import { requireAuth, requireRole } from '../middleware/auth';
import { supabaseServer } from '../utils/supabase';
import { PROVIDER_MANAGER_ROLES } from '../../../../lib/roles';
import { formatProviderProfile, parseProviderProfilePatch } from '../../../../lib/provider';
import {
  PROVIDER_PROFILE_COLUMNS,
  loadAllowedSpecialties,
  loadProviderProfiles,
} from '../providers/profiles';
import { onProviderDeactivated } from '../providers/hooks';

const router = Router();

function formatProviderUser(user: any, profile: any) {
  return {
    userId: user.user_id, username: user.username, email: user.email,
    clinicId: user.clinic_id, activeClinicId: user.active_clinic_id || user.clinic_id,
    userRole: user.user_role, createdAt: user.created_at, updatedAt: user.updated_at,
    providerProfile: profile,
  };
}

/** Load a provider user scoped to the caller's clinic; null when absent. */
async function findClinicProvider(userId: string, clinicId: string) {
  const { data: user } = await supabaseServer
    .from('users')
    .select('*')
    .eq('user_id', userId)
    .eq('clinic_id', clinicId)
    .eq('user_role', 'provider')
    .maybeSingle();
  return user ?? null;
}

router.get('/', requireAuth, requireRole(...PROVIDER_MANAGER_ROLES), async (req: Request, res: Response) => {
  try {
    const clinic = (req as any).clinic;
    const { data: users, error } = await supabaseServer
      .from('users')
      .select('*')
      .eq('clinic_id', clinic.clinicId)
      .eq('user_role', 'provider')
      .order('created_at', { ascending: false });
    if (error) throw new Error(error.message);
    const profiles = await loadProviderProfiles((users || []).map((u: any) => u.user_id));
    res.json((users || []).map((u: any) => formatProviderUser(u, profiles.get(u.user_id) ?? null)));
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/:userId', requireAuth, requireRole(...PROVIDER_MANAGER_ROLES), async (req: Request, res: Response) => {
  try {
    const clinic = (req as any).clinic;
    const user = await findClinicProvider(req.params.userId, clinic.clinicId);
    if (!user) return res.status(404).json({ error: 'Provider not found' });
    const profiles = await loadProviderProfiles([user.user_id]);
    res.json(formatProviderUser(user, profiles.get(user.user_id) ?? null));
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.patch('/:userId', requireAuth, requireRole(...PROVIDER_MANAGER_ROLES), async (req: Request, res: Response) => {
  try {
    const clinic = (req as any).clinic;
    const actor = (req as any).user;
    const user = await findClinicProvider(req.params.userId, clinic.clinicId);
    if (!user) return res.status(404).json({ error: 'Provider not found' });

    const allowed = await loadAllowedSpecialties(clinic.clinicId);
    const parsed = parseProviderProfilePatch(req.body, allowed);
    if (parsed.ok === false) return res.status(400).json({ error: parsed.error });

    const { data: current, error: readError } = await supabaseServer
      .from('provider_profiles')
      .select(PROVIDER_PROFILE_COLUMNS)
      .eq('user_id', user.user_id)
      .maybeSingle();
    if (readError) throw new Error(readError.message);
    if (!current) return res.status(404).json({ error: 'Provider profile not found' });

    const update: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (parsed.patch.fullName !== undefined) update.full_name = parsed.patch.fullName;
    if (parsed.patch.credential !== undefined) update.credential = parsed.patch.credential;
    if (parsed.patch.specialty !== undefined) update.specialty = parsed.patch.specialty;
    if (parsed.patch.active !== undefined) update.active = parsed.patch.active;

    const { data: updated, error } = await supabaseServer
      .from('provider_profiles')
      .update(update)
      .eq('user_id', user.user_id)
      .select(PROVIDER_PROFILE_COLUMNS)
      .single();
    if (error || !updated) throw new Error(`Failed to update provider: ${error?.message}`);

    let deactivation: { cancelledRequests: number; returnedUnits: number } | undefined;
    if (current.active && parsed.patch.active === false) {
      deactivation = await onProviderDeactivated({
        userId: user.user_id, clinicId: clinic.clinicId, actorId: actor.userId,
      });
    }

    res.json({ ...formatProviderUser(user, formatProviderProfile(updated)), deactivation });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

export default router;
