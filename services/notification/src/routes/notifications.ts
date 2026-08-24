// In-app notification inbox (migration 006). Mounted at /notifications.
//
//   GET  /notifications?unread=1&limit=50   the caller's notifications, newest first
//   GET  /notifications/count               { unread }
//   POST /notifications/:id/read            mark one as read (own only)
//
// Always scoped to the caller (user_id from the verified token) AND the
// active clinic. Any role may read its own inbox.

import { Router, Request, Response } from 'express';
import { requireAuth } from '../middleware/auth';
import { supabaseServer } from '../utils/supabase';

const router = Router();

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

function format(row: any) {
  return {
    id: row.id,
    kind: row.kind,
    payload: row.payload ?? {},
    readAt: row.read_at ?? null,
    createdAt: row.created_at,
  };
}

router.get('/', requireAuth, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user;
    const clinic = (req as any).clinic;
    const unreadOnly = req.query.unread === '1' || req.query.unread === 'true';
    const parsed = parseInt(String(req.query.limit ?? ''), 10);
    const limit = Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, MAX_LIMIT) : DEFAULT_LIMIT;

    let query = supabaseServer
      .from('notifications')
      .select('id, kind, payload, read_at, created_at')
      .eq('user_id', user.userId)
      .eq('clinic_id', clinic.clinicId)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (unreadOnly) query = query.is('read_at', null);
    const { data, error } = await query;
    if (error) throw new Error(error.message);
    res.json({ notifications: (data ?? []).map(format) });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/count', requireAuth, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user;
    const clinic = (req as any).clinic;
    const { data, error } = await supabaseServer
      .from('notifications')
      .select('id')
      .eq('user_id', user.userId)
      .eq('clinic_id', clinic.clinicId)
      .is('read_at', null);
    if (error) throw new Error(error.message);
    res.json({ unread: (data ?? []).length });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/:id/read', requireAuth, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user;
    const { data, error } = await supabaseServer
      .from('notifications')
      .update({ read_at: new Date().toISOString() })
      .eq('id', req.params.id)
      .eq('user_id', user.userId)
      .select('id, kind, payload, read_at, created_at')
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return res.status(404).json({ error: 'Notification not found' });
    res.json({ notification: format(data) });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

export default router;
