// Dispense-request routes (Provider Role v1). Mounted at /transactions/requests
// (consolidated/index.ts, BEFORE the /transactions catch-all).
//
// Provider (role 'provider'; 403 while flags.provider_requests_enabled is off):
//   POST /                       { medicationKey, quantity=1, patientRef? }
//   GET  /mine                   own requests, any status — never unit ids/codes/locations
//   POST /:id/cancel             own + pending -> cancelled, units released
//
// Superadmin:
//   GET  /?status=pending|resolved   queue, oldest-first, with reserved units
//   GET  /count                      { pending } for the nav badge
//   POST /:id/fulfill                pending -> fulfilled (units checked_out)
//   POST /:id/deny     { reason }    pending -> denied (units released)
//   POST /:id/return   { reason }    fulfilled: units checked_out -> active
//   POST /return-unit  { itemId, reason }   unit-history path for the same
//   POST /expire                     manual/ops trigger for the TTL sweep (T6) + unit-expiry
//                                    sweep (E7). Not required in production: the same sweep
//                                    runs lazily (throttled) on GET /, /count, /mine and on an
//                                    in-process interval — see ../requests/sweep.ts.
//
// Any role:
//   GET  /top?days=30            [{ medicationKey, medicationName, dose, form, count }]
//
// All logic lives in ../requests/service.ts; this file is HTTP glue.

import { Router, Request, Response } from 'express';
import { requireAuth, requireRole } from '../middleware/auth';
import { handleTransitionError, UUID_RE } from '../utils/audit';
import { sweepIfDue } from '../requests/sweep';
import {
  cancelRequest,
  createRequest,
  denyRequest,
  expirePendingRequests,
  fulfillRequest,
  getRequest,
  listMine,
  listQueue,
  loadClinicFlags,
  loadProvider,
  MSG_FLAG_OFF,
  pendingCount,
  RequestError,
  returnRequest,
  returnUnitById,
  sweepExpiredUnitsInRequests,
  topRequested,
} from '../requests/service';
import type { RequestRow } from '../requests/service';

const router = Router();

function clinicIdOf(req: Request): string {
  const id = (req as any).clinic?.clinicId ?? (req as any).user?.activeClinicId;
  if (!id) throw new RequestError(400, 'No active clinic');
  return id;
}

function fail(res: Response, err: unknown): void {
  if (err instanceof RequestError) {
    res.status(err.status).json({ error: err.message, ...err.extra });
    return;
  }
  if (handleTransitionError(res, err)) return;
  res.status(500).json({ error: (err as Error)?.message ?? 'Internal error' });
}

async function loadRequestOr404(req: Request): Promise<RequestRow> {
  const id = req.params.id;
  if (!UUID_RE.test(id)) throw new RequestError(404, 'Request not found');
  const row = await getRequest(id, clinicIdOf(req));
  if (!row) throw new RequestError(404, 'Request not found');
  return row;
}

/** Provider gate: role provider + clinic flag on. Runs before any mutation. */
async function requireProviderRequests(req: Request): Promise<void> {
  const flags = await loadClinicFlags(clinicIdOf(req));
  if (!flags.provider_requests_enabled) {
    throw new RequestError(403, MSG_FLAG_OFF, { flag: 'provider_requests_enabled' });
  }
}

const SUPERADMIN = requireRole('superadmin');
const PROVIDER = requireRole('provider');

// ---------------------------------------------------------------------------
// Any role
// ---------------------------------------------------------------------------

router.get('/top', requireAuth, async (req: Request, res: Response) => {
  try {
    const parsed = parseInt(String(req.query.days ?? '30'), 10);
    const days = Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 365) : 30;
    res.json({ days, topRequested: await topRequested(clinicIdOf(req), days) });
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

router.post('/', requireAuth, PROVIDER, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user;
    const clinicId = clinicIdOf(req);
    const flags = await loadClinicFlags(clinicId);
    if (!flags.provider_requests_enabled) {
      throw new RequestError(403, MSG_FLAG_OFF, { flag: 'provider_requests_enabled' });
    }
    const provider = await loadProvider(user.userId);
    if (!provider) throw new RequestError(403, 'No provider profile for this account');
    const body = req.body ?? {};
    const request = await createRequest({
      clinicId, provider, flags,
      medicationKey: body.medicationKey, quantity: body.quantity, patientRef: body.patientRef,
    });
    res.status(201).json({ request });
  } catch (err) {
    fail(res, err);
  }
});

router.get('/mine', requireAuth, PROVIDER, async (req: Request, res: Response) => {
  try {
    await sweepIfDue();
    const user = (req as any).user;
    res.json({ requests: await listMine(clinicIdOf(req), user.userId) });
  } catch (err) {
    fail(res, err);
  }
});

router.post('/:id/cancel', requireAuth, PROVIDER, async (req: Request, res: Response) => {
  try {
    await requireProviderRequests(req);
    const user = (req as any).user;
    const row = await loadRequestOr404(req);
    res.json({ request: await cancelRequest(row, user.userId) });
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------------------
// Superadmin
// ---------------------------------------------------------------------------

router.get('/', requireAuth, SUPERADMIN, async (req: Request, res: Response) => {
  try {
    const status = String(req.query.status ?? 'pending');
    if (status !== 'pending' && status !== 'resolved') {
      return res.status(400).json({ error: 'status must be pending or resolved' });
    }
    await sweepIfDue();
    const requests = await listQueue(clinicIdOf(req), status);
    res.json({ status, requests, count: requests.length });
  } catch (err) {
    fail(res, err);
  }
});

router.get('/count', requireAuth, SUPERADMIN, async (req: Request, res: Response) => {
  try {
    await sweepIfDue();
    res.json({ pending: await pendingCount(clinicIdOf(req)) });
  } catch (err) {
    fail(res, err);
  }
});

router.post('/:id/fulfill', requireAuth, SUPERADMIN, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user;
    const row = await loadRequestOr404(req);
    res.json({ request: await fulfillRequest(row, user.userId) });
  } catch (err) {
    fail(res, err);
  }
});

router.post('/:id/deny', requireAuth, SUPERADMIN, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user;
    const row = await loadRequestOr404(req);
    res.json({ request: await denyRequest(row, user.userId, req.body?.reason) });
  } catch (err) {
    fail(res, err);
  }
});

router.post('/:id/return', requireAuth, SUPERADMIN, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user;
    const row = await loadRequestOr404(req);
    res.json(await returnRequest(row, user.userId, req.body?.reason));
  } catch (err) {
    fail(res, err);
  }
});

router.post('/return-unit', requireAuth, SUPERADMIN, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user;
    const itemId = req.body?.itemId;
    if (typeof itemId !== 'string' || !UUID_RE.test(itemId)) {
      return res.status(400).json({ error: 'itemId (uuid) required' });
    }
    res.json(await returnUnitById(itemId, clinicIdOf(req), user.userId, req.body?.reason));
  } catch (err) {
    fail(res, err);
  }
});

/**
 * POST /expire — superadmin, OR a cron carrying `x-internal-job-token:
 * $INTERNAL_JOB_TOKEN` (no user token needed). Runs the request TTL sweep
 * (T6, actor_kind system_ttl) and the unit-expiry sweep (E7,
 * actor_kind system_expiry_sweep) across all clinics.
 */
function internalJobAuthorized(req: Request): boolean {
  const expected = process.env.INTERNAL_JOB_TOKEN;
  if (!expected) return false;
  const given = req.header('x-internal-job-token');
  return typeof given === 'string' && given.length > 0 && given === expected;
}

router.post('/expire', async (req: Request, res: Response) => {
  try {
    const user = (req as any).user;
    if (!internalJobAuthorized(req)) {
      if (!user) return res.status(401).json({ error: 'Authentication required' });
      if (user.userRole !== 'superadmin') return res.status(403).json({ error: 'Insufficient permissions' });
    }
    const ttl = await expirePendingRequests();
    const sweep = await sweepExpiredUnitsInRequests();
    res.json({ ...ttl, ...sweep, ranAt: new Date().toISOString() });
  } catch (err) {
    fail(res, err);
  }
});

export default router;
