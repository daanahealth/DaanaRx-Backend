// In-app notifications (migration 006, table `notifications`).
//
// Best-effort by design: a failed notification insert must never fail the
// state change it announces (the audit log is the source of truth), so
// errors are logged and swallowed. Read via GET /notifications.

import { supabaseServer } from './supabase';

export type NotificationKind =
  | 'request_created'
  | 'request_fulfilled'
  | 'request_denied'
  | 'request_expired'
  | 'request_cancelled';

export interface NotificationInput {
  clinicId: string;
  userId: string;
  kind: NotificationKind;
  payload: Record<string, unknown>;
}

export async function insertNotifications(rows: NotificationInput[]): Promise<number> {
  if (rows.length === 0) return 0;
  try {
    const { error } = await supabaseServer.from('notifications').insert(
      rows.map((r) => ({ clinic_id: r.clinicId, user_id: r.userId, kind: r.kind, payload: r.payload })),
    );
    if (error) throw new Error(error.message);
    return rows.length;
  } catch (err: any) {
    console.error(`[notify] failed to insert ${rows.length} notification(s): ${err?.message ?? err}`);
    return 0;
  }
}

/** user_ids of the clinic's superadmins (recipients of "new request" notices). */
export async function clinicSuperadminIds(clinicId: string): Promise<string[]> {
  try {
    const { data, error } = await supabaseServer
      .from('users')
      .select('user_id')
      .eq('clinic_id', clinicId)
      .eq('user_role', 'superadmin');
    if (error) throw new Error(error.message);
    return (data ?? []).map((u: any) => u.user_id as string).filter(Boolean);
  } catch (err: any) {
    console.error(`[notify] failed to load superadmins for clinic ${clinicId}: ${err?.message ?? err}`);
    return [];
  }
}
