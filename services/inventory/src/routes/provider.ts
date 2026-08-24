// Provider read-only inventory surface (Provider Role v1, spec 9.1 / 9.2 / E1).
//
//   GET /provider/medications?specialty=&q=&sort=&limit=&offset=
//   GET /provider/medications/:key
//   GET /provider/home?specialty=&limit=
//
// Mounted at /inventory/provider in consolidated/index.ts.
//
// Every response is aggregated to MEDICATION level and NEVER includes item
// ids, unit codes, locations, or bins — providers never pull stock. The
// availability rule (status=active AND quantity>0 AND expiry>=today, checked
// on read) lives in ../utils/provider-medications.ts together with the
// grouping logic, so it is unit-tested without a database.
//
// Routes are requireAuth only (no role gate): superadmins reuse the same
// aggregation in the dispense-request queue UI. Scoping is by the request's
// active clinic, via the clinic's locations (the core `items` table has no
// clinic_id — same approach as stats.ts).
//
// Dates: every date in a response is ISO (YYYY-MM-DD). The frontend renders
// MM/DD/YYYY (spec B3).
//
// Query shape: two round-trips (clinic locations, then items) instead of an
// N+1 per medication. Item rows are paged past PostgREST's 1000-row cap.

import { Router, Request, Response } from 'express';
import { requireAuth } from '../middleware/auth';
import { supabaseServer } from '../utils/supabase';
import {
  aggregateMedications,
  medicationDetail,
  parseSort,
  sanitizeSearchTerm,
  sortCards,
  todayISO,
  AVAILABLE_STATUS,
  SEARCH_ATTR_FIELDS,
  type ProviderItemRow,
} from '../utils/provider-medications';

const router = Router();

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const HOME_DEFAULT_LIMIT = 20;
const PAGE = 1000; // PostgREST max-rows default

// Only the columns the aggregation needs. Deliberately NOT id / unit_code /
// location_id — they never reach the response layer.
const ITEM_COLUMNS = 'status, expiry_date, created_at, attributes';

function clinicIdFrom(req: Request): string | null {
  return (req as any).clinic?.clinicId ?? (req as any).user?.activeClinicId ?? null;
}

function intParam(v: unknown, dflt: number, max: number): number {
  const n = parseInt(String(v ?? ''), 10);
  if (!Number.isFinite(n) || n < 0) return dflt;
  return Math.min(n, max);
}

function specialtyParam(req: Request): string | null {
  const s = (req.query.specialty as string | undefined)?.trim();
  return s ? s : null;
}

/** Location ids belonging to the active clinic (items are scoped through them). */
async function clinicLocationIds(clinicId: string): Promise<string[]> {
  const { data, error } = await supabaseServer
    .from('locations')
    .select('location_id')
    .eq('clinic_id', clinicId);
  if (error) throw new Error(error.message);
  return (data ?? []).map((l: any) => l.location_id as string).filter(Boolean);
}

interface FetchOpts {
  /** When set, fetch every non-removed status (search mode / detail); otherwise active only. */
  allStatuses: boolean;
  /** Sanitized search term; ORed ilike across attribute fields (same as GET /items). */
  term?: string | null;
  specialty?: string | null;
}

/** Fetch the clinic's item rows for aggregation. */
async function fetchItems(locIds: string[], opts: FetchOpts): Promise<ProviderItemRow[]> {
  if (locIds.length === 0) return [];
  const rows: ProviderItemRow[] = [];
  for (let from = 0; ; from += PAGE) {
    let query = supabaseServer.from('items').select(ITEM_COLUMNS).in('location_id', locIds);
    query = opts.allStatuses ? query.neq('status', 'removed') : query.eq('status', AVAILABLE_STATUS);
    if (opts.specialty) query = query.ilike('attributes->>specialty_class', opts.specialty);
    if (opts.term) {
      query = query.or(SEARCH_ATTR_FIELDS.map((f) => `attributes->>${f}.ilike.%${opts.term}%`).join(','));
    }
    const { data, error } = await query.range(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    const batch = (data ?? []) as unknown as ProviderItemRow[];
    rows.push(...batch);
    if (batch.length < PAGE) break;
  }
  return rows;
}

// ---------------------------------------------------------------------------
// GET /provider/medications
// ---------------------------------------------------------------------------

router.get('/medications', requireAuth, async (req: Request, res: Response) => {
  try {
    const clinicId = clinicIdFrom(req);
    if (!clinicId) return res.status(400).json({ error: 'No active clinic' });

    const specialty = specialtyParam(req);
    const term = sanitizeSearchTerm(req.query.q as string | undefined);
    const sort = parseSort(req.query.sort);
    const limit = intParam(req.query.limit, DEFAULT_LIMIT, MAX_LIMIT) || DEFAULT_LIMIT;
    const offset = intParam(req.query.offset, 0, Number.MAX_SAFE_INTEGER);
    const today = todayISO();

    const locIds = await clinicLocationIds(clinicId);
    // E1: when searching, medications with zero availability are still listed
    // (availableUnits: 0) so the provider learns they exist. Never on the
    // specialty home list.
    const searching = term !== null;
    const rows = await fetchItems(locIds, { allStatuses: searching, term, specialty });
    const cards = sortCards(
      aggregateMedications(rows, { today, specialty, includeUnavailable: searching }),
      sort,
    );

    return res.json({
      medications: cards.slice(offset, offset + limit),
      total: cards.length,
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message ?? 'Internal error' });
  }
});

// ---------------------------------------------------------------------------
// GET /provider/medications/:key
// ---------------------------------------------------------------------------

router.get('/medications/:key', requireAuth, async (req: Request, res: Response) => {
  try {
    const clinicId = clinicIdFrom(req);
    if (!clinicId) return res.status(400).json({ error: 'No active clinic' });
    const today = todayISO();

    const locIds = await clinicLocationIds(clinicId);
    // All non-removed statuses so a fully reserved / expired medication still
    // resolves (with availableUnits: 0) instead of 404ing in the request modal.
    const rows = await fetchItems(locIds, { allStatuses: true });
    const detail = medicationDetail(rows, req.params.key, today);
    if (!detail) return res.status(404).json({ error: 'Medication not found' });
    return res.json({ medication: detail });
  } catch (error: any) {
    return res.status(500).json({ error: error.message ?? 'Internal error' });
  }
});

// ---------------------------------------------------------------------------
// GET /provider/home
// ---------------------------------------------------------------------------

router.get('/home', requireAuth, async (req: Request, res: Response) => {
  try {
    const clinicId = clinicIdFrom(req);
    if (!clinicId) return res.status(400).json({ error: 'No active clinic' });

    const specialty = specialtyParam(req);
    const limit = intParam(req.query.limit, HOME_DEFAULT_LIMIT, MAX_LIMIT) || HOME_DEFAULT_LIMIT;
    const today = todayISO();

    const locIds = await clinicLocationIds(clinicId);
    const rows = await fetchItems(locIds, { allStatuses: false, specialty });
    const available = sortCards(
      aggregateMedications(rows, { today, specialty, includeUnavailable: false }),
      'quantity',
    ).slice(0, limit);

    return res.json({
      specialty,
      available,
      // TODO(dispense_requests lane): populate with the provider's most
      // frequently requested medications once dispense_requests exists.
      topRequested: [],
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message ?? 'Internal error' });
  }
});

export default router;
