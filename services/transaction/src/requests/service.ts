// Dispense requests + unit reservations (Provider Role v1, spec §6 §7 §8 §11).
//
// A provider requests a MEDICATION + quantity, never a unit. Creating a request
// picks the FEFO-first dispensable items for that medication and atomically
// reserves each one (`active -> pending_approval` via the conditional UPDATE
// in utils/audit.casItemStatus) so two concurrent requests for the last unit
// can never both win (T3). The reservation is released (`-> active`) on
// cancel / deny / expire / provider deactivation, or converted to
// `checked_out` on fulfil.
//
// Every status change goes through assertTransition (inside casItemStatus),
// including the superadmin "return" (`checked_out -> active`), which
// inventory-core >= 0.0.2 models as UNIT_RETURNED_REASON — see returnUnits()
// and the fulfil rollback in fulfillRequest().
//
// Every write to `transactions` sets actor_kind (migration 005 CHECK):
//   * human actions            -> 'user' + actor_id
//   * TTL sweep (T6)           -> 'system_ttl', actor_id null
//   * unit-expiry sweep (E7)   -> 'system_expiry_sweep', actor_id null
//
// Provider-facing shapes NEVER carry item ids, unit codes, or locations.
//
// Multi-tenancy: dispense_requests carries clinic_id; the core `items` table
// does not, so items are scoped through the clinic's `locations` rows (same
// approach as stats.ts / the A3 provider read surface).

import { supabaseServer } from '../utils/supabase';
import { casItemStatus, logTransaction } from '../utils/audit';
import type { ActorKind, RequestTransactionAction } from '../utils/audit';
import { clinicSuperadminIds, insertNotifications } from '../utils/notify';
import type { NotificationKind } from '../utils/notify';
import { resolveFlags } from '../../../../lib/flags';
import type { ClinicFlags } from '../../../../lib/flags';
import { computeExpiresAt } from '../../../../lib/request-ttl';
import {
  identityFromKey,
  identityOf,
  isDispensable,
  keyFromIdentity,
  snapshotOf,
  todayISO,
} from '../../../../lib/medication-key';
import { UNIT_RETURNED_REASON } from '@daana-health/inventory-core';
import type { ItemStatus } from '@daana-health/inventory-core';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type RequestStatus = 'pending' | 'fulfilled' | 'denied' | 'expired' | 'cancelled';
export const RESOLVED_STATUSES: readonly RequestStatus[] = ['fulfilled', 'denied', 'expired', 'cancelled'];

export interface RequestRow {
  id: string;
  clinic_id: string;
  provider_id: string;
  medication_name: string;
  dose: string;
  form: string;
  quantity: number;
  patient_ref: string | null;
  attestation: string;
  status: RequestStatus;
  denial_reason: string | null;
  expires_at: string;
  fulfilled_by: string | null;
  denied_by: string | null;
  created_at: string;
  resolved_at: string | null;
}

interface RequestUnitRow { request_id: string; item_id: string; released: boolean }

interface ItemRow {
  id: string;
  status: ItemStatus;
  location_id: string | null;
  expiry_date: string | null;
  unit_code: string;
  attributes: Record<string, unknown> | null;
  created_at: string;
}

export interface ProviderIdentity {
  userId: string;
  fullName: string;
  credential: string;
  specialty: string;
  active: boolean;
}

/** What a provider sees. No ids/codes/locations of units — ever. */
export interface ProviderRequestView {
  id: string;
  status: RequestStatus;
  medicationName: string;
  dose: string;
  form: string;
  quantity: number;
  patientRef: string | null;
  denialReason: string | null;
  createdAt: string;
  expiresAt: string;
  resolvedAt: string | null;
}

export interface QueueUnitView {
  itemId: string;
  unitCode: string;
  locationCode: string | null;
  expiryDate: string | null;
  status: ItemStatus;
  released: boolean;
}

/** The superadmin queue row. */
export interface QueueRequestView extends ProviderRequestView {
  provider: { userId: string; fullName: string; credential: string; specialty: string };
  fulfilledBy: string | null;
  deniedBy: string | null;
  ageSeconds: number;
  units: QueueUnitView[];
}

/** Thrown by the service for client-visible failures; routes map it 1:1. */
export class RequestError extends Error {
  constructor(public status: number, message: string, public extra: Record<string, unknown> = {}) {
    super(message);
  }
}

const ITEM_COLUMNS = 'id, status, location_id, expiry_date, unit_code, attributes, created_at';
const REQUEST_COLUMNS = '*';
export const MAX_REQUEST_QUANTITY = 50;
export const PATIENT_REF_RE = /^\d{1,10}$/;

export const MSG_FLAG_OFF = 'Medication requests are not enabled for this clinic. Ask a superadmin to turn on provider requests.';
export const MSG_NO_UNITS = 'No units currently available';
export const MSG_REQUEST_GONE = 'This request expired and the unit was released. Ask the provider to re-request.';
export const MSG_INTEGRITY = 'Reservation integrity check failed: a reserved unit is no longer pending approval. Nothing was fulfilled — refresh the queue.';

function nowIso(now: Date): string {
  return now.toISOString();
}

// ---------------------------------------------------------------------------
// Loaders
// ---------------------------------------------------------------------------

export async function loadClinicFlags(clinicId: string): Promise<ClinicFlags> {
  const { data, error } = await supabaseServer
    .from('clinic_settings')
    .select('flags')
    .eq('clinic_id', clinicId)
    .maybeSingle();
  if (error) throw new Error(`Failed to load clinic flags: ${error.message}`);
  return resolveFlags(data?.flags);
}

export async function loadProvider(userId: string): Promise<ProviderIdentity | null> {
  const { data, error } = await supabaseServer
    .from('provider_profiles')
    .select('user_id, full_name, credential, specialty, active')
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw new Error(`Failed to load provider profile: ${error.message}`);
  if (!data) return null;
  return {
    userId: data.user_id, fullName: data.full_name, credential: data.credential,
    specialty: data.specialty, active: !!data.active,
  };
}

async function loadProviders(userIds: string[]): Promise<Map<string, ProviderIdentity>> {
  const out = new Map<string, ProviderIdentity>();
  if (userIds.length === 0) return out;
  const { data, error } = await supabaseServer
    .from('provider_profiles')
    .select('user_id, full_name, credential, specialty, active')
    .in('user_id', Array.from(new Set(userIds)));
  if (error) throw new Error(`Failed to load provider profiles: ${error.message}`);
  for (const p of data ?? []) {
    out.set(p.user_id, {
      userId: p.user_id, fullName: p.full_name, credential: p.credential,
      specialty: p.specialty, active: !!p.active,
    });
  }
  return out;
}

/** { location_id -> code } for the clinic. Items are scoped through these. */
async function clinicLocations(clinicId: string): Promise<Map<string, string>> {
  const { data, error } = await supabaseServer
    .from('locations')
    .select('location_id, code')
    .eq('clinic_id', clinicId);
  if (error) throw new Error(`Failed to load locations: ${error.message}`);
  const out = new Map<string, string>();
  for (const l of data ?? []) if (l.location_id) out.set(l.location_id, l.code ?? '');
  return out;
}

async function loadItems(itemIds: string[]): Promise<Map<string, ItemRow>> {
  const out = new Map<string, ItemRow>();
  if (itemIds.length === 0) return out;
  const { data, error } = await supabaseServer
    .from('items')
    .select(ITEM_COLUMNS)
    .in('id', Array.from(new Set(itemIds)));
  if (error) throw new Error(`Failed to load items: ${error.message}`);
  for (const it of (data ?? []) as unknown as ItemRow[]) out.set(it.id, it);
  return out;
}

async function loadRequestUnits(requestIds: string[], liveOnly: boolean): Promise<RequestUnitRow[]> {
  if (requestIds.length === 0) return [];
  let q = supabaseServer
    .from('dispense_request_units')
    .select('request_id, item_id, released')
    .in('request_id', requestIds);
  if (liveOnly) q = q.eq('released', false);
  const { data, error } = await q;
  if (error) throw new Error(`Failed to load request units: ${error.message}`);
  return (data ?? []) as RequestUnitRow[];
}

export async function getRequest(id: string, clinicId: string): Promise<RequestRow | null> {
  const { data, error } = await supabaseServer
    .from('dispense_requests')
    .select(REQUEST_COLUMNS)
    .eq('id', id)
    .eq('clinic_id', clinicId)
    .maybeSingle();
  if (error) throw new Error(`Failed to load request: ${error.message}`);
  return (data as RequestRow | null) ?? null;
}

async function updateRequest(
  id: string,
  expectedStatus: RequestStatus,
  patch: Partial<RequestRow>,
): Promise<RequestRow | null> {
  const { data, error } = await supabaseServer
    .from('dispense_requests')
    .update(patch)
    .eq('id', id)
    .eq('status', expectedStatus)
    .select(REQUEST_COLUMNS)
    .maybeSingle();
  if (error) throw new Error(`Failed to update request: ${error.message}`);
  return (data as RequestRow | null) ?? null;
}

async function markReleased(requestId: string, itemIds: string[]): Promise<void> {
  if (itemIds.length === 0) return;
  const { error } = await supabaseServer
    .from('dispense_request_units')
    .update({ released: true })
    .eq('request_id', requestId)
    .in('item_id', itemIds);
  if (error) throw new Error(`Failed to release request units: ${error.message}`);
}

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

export function toProviderView(r: RequestRow): ProviderRequestView {
  return {
    id: r.id,
    status: r.status,
    medicationName: r.medication_name,
    dose: r.dose,
    form: r.form,
    quantity: r.quantity,
    patientRef: r.patient_ref ?? null,
    denialReason: r.denial_reason ?? null,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    resolvedAt: r.resolved_at ?? null,
  };
}

function providerPayload(p: ProviderIdentity | undefined, providerId: string) {
  return {
    provider_id: providerId,
    provider_name: p?.fullName ?? null,
    provider_credential: p?.credential ?? null,
  };
}

function requestPayload(r: RequestRow, p: ProviderIdentity | undefined) {
  return {
    request_id: r.id,
    ...providerPayload(p, r.provider_id),
    medication_name: r.medication_name,
    dose: r.dose,
    form: r.form,
    quantity: r.quantity,
    patient_ref: r.patient_ref ?? null,
    attestation: r.attestation ?? 'none',
  };
}

function medicationLabel(r: RequestRow): string {
  return [r.medication_name, r.dose, r.form].filter(Boolean).join(' ');
}

// ---------------------------------------------------------------------------
// FEFO
// ---------------------------------------------------------------------------

/**
 * Same total order as inventory-core's compareFEFO (spec "FEFO Logic"):
 * expiry asc (nulls last) -> created_at asc (date received) -> unit_code asc.
 */
export function compareItemsFEFO(a: ItemRow, b: ItemRow): number {
  if (a.expiry_date !== b.expiry_date) {
    if (a.expiry_date === null) return 1;
    if (b.expiry_date === null) return -1;
    return a.expiry_date < b.expiry_date ? -1 : 1;
  }
  if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
  if (a.unit_code !== b.unit_code) return a.unit_code < b.unit_code ? -1 : 1;
  return 0;
}

/** Dispensable items for a medication key in the clinic, FEFO-ordered. */
async function dispensableItems(clinicId: string, identity: string, today: string): Promise<ItemRow[]> {
  const locations = await clinicLocations(clinicId);
  const locIds = Array.from(locations.keys());
  if (locIds.length === 0) return [];
  const rows: ItemRow[] = [];
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabaseServer
      .from('items')
      .select(ITEM_COLUMNS)
      .in('location_id', locIds)
      .eq('status', 'active')
      .range(from, from + PAGE - 1);
    if (error) throw new Error(`Failed to load items: ${error.message}`);
    const batch = (data ?? []) as unknown as ItemRow[];
    rows.push(...batch);
    if (batch.length < PAGE) break;
  }
  return rows
    .filter((it) => identityOf(it.attributes ?? {}) === identity && isDispensable(it, today))
    .sort(compareItemsFEFO);
}

// ---------------------------------------------------------------------------
// Create (provider)
// ---------------------------------------------------------------------------

export interface CreateRequestInput {
  clinicId: string;
  provider: ProviderIdentity;
  flags: ClinicFlags;
  medicationKey: unknown;
  quantity: unknown;
  patientRef: unknown;
  now?: Date;
}

export async function createRequest(input: CreateRequestInput): Promise<ProviderRequestView> {
  const now = input.now ?? new Date();
  const { clinicId, provider, flags } = input;

  if (!flags.provider_requests_enabled) throw new RequestError(403, MSG_FLAG_OFF, { flag: 'provider_requests_enabled' });
  if (!provider.active) throw new RequestError(403, 'This provider account is deactivated.');

  const identity = typeof input.medicationKey === 'string' ? identityFromKey(input.medicationKey) : null;
  if (!identity) throw new RequestError(400, 'medicationKey is required (use the key from the medication card)');

  const quantity = input.quantity === undefined || input.quantity === null ? 1 : input.quantity;
  if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 1 || quantity > MAX_REQUEST_QUANTITY) {
    throw new RequestError(400, `quantity must be an integer between 1 and ${MAX_REQUEST_QUANTITY}`);
  }

  let patientRef: string | null = null;
  if (input.patientRef !== undefined && input.patientRef !== null && input.patientRef !== '') {
    if (!flags.patient_ref_enabled) {
      throw new RequestError(400, 'Patient reference is not enabled for this clinic', { flag: 'patient_ref_enabled' });
    }
    const raw = String(input.patientRef).trim();
    if (!PATIENT_REF_RE.test(raw)) throw new RequestError(400, 'patientRef must be numeric and at most 10 characters');
    patientRef = raw;
  }

  const today = todayISO(now);
  const candidates = await dispensableItems(clinicId, identity, today);
  if (candidates.length === 0) throw new RequestError(409, MSG_NO_UNITS, { conflict: 'no_units' });
  if (candidates.length < quantity) {
    const label = medicationLabelFromAttrs(candidates[0].attributes ?? {});
    throw new RequestError(409, `Only ${candidates.length} unit(s) of ${label} currently available`, {
      conflict: 'insufficient_units', available: candidates.length,
    });
  }

  // Reserve the first `quantity` FEFO items, one conditional UPDATE each. A
  // lost race on any of them rolls back the ones we already flipped (T3).
  const chosen = candidates.slice(0, quantity);
  const reserved: ItemRow[] = [];
  const rollback = async () => {
    for (const it of reserved) {
      await casItemStatus(it.id, 'pending_approval', 'active', provider.userId);
    }
  };
  for (const it of chosen) {
    const flipped = await casItemStatus(it.id, 'active', 'pending_approval', provider.userId);
    if (!flipped) {
      await rollback();
      const remaining = candidates.filter((c) => c.id !== it.id && !chosen.some((x) => x.id === c.id));
      if (remaining.length === 0) throw new RequestError(409, MSG_NO_UNITS, { conflict: 'concurrent_reservation' });
      const label = medicationLabelFromAttrs(remaining[0].attributes ?? {});
      throw new RequestError(
        409,
        `That unit was just reserved. Next available: ${label}, next FEFO expiry ${remaining[0].expiry_date}`,
        { conflict: 'concurrent_reservation', nextExpiry: remaining[0].expiry_date },
      );
    }
    reserved.push(it);
  }

  const snap = snapshotOf(reserved[0].attributes ?? {});
  const expiresAt = computeExpiresAt(flags.request_ttl, flags.timezone, now);

  const { data: created, error: reqErr } = await supabaseServer
    .from('dispense_requests')
    .insert({
      clinic_id: clinicId,
      provider_id: provider.userId,
      medication_name: snap.medicationName,
      dose: snap.dose,
      form: snap.form,
      quantity,
      patient_ref: patientRef,
      attestation: 'none',
      status: 'pending',
      expires_at: expiresAt.toISOString(),
      created_at: nowIso(now),
    })
    .select(REQUEST_COLUMNS)
    .single();
  if (reqErr || !created) {
    await rollback();
    throw new Error(`Failed to create request: ${reqErr?.message}`);
  }
  const request = created as RequestRow;

  const { error: unitsErr } = await supabaseServer
    .from('dispense_request_units')
    .insert(reserved.map((it) => ({ request_id: request.id, item_id: it.id, released: false })));
  if (unitsErr) {
    await rollback();
    await supabaseServer.from('dispense_requests').delete().eq('id', request.id);
    throw new Error(`Failed to reserve units: ${unitsErr.message}`);
  }

  const codes = reserved.map((it) => it.unit_code);
  for (const it of reserved) {
    await logTransaction({
      itemId: it.id,
      action: 'request_created',
      actorId: provider.userId,
      actorKind: 'user',
      oldValue: { status: 'active' },
      newValue: { status: 'pending_approval', ...requestPayload(request, provider), reserved_codes: codes },
      reason: 'request_created',
    });
  }

  const superadmins = await clinicSuperadminIds(clinicId);
  await insertNotifications(
    superadmins.map((userId) => ({
      clinicId, userId, kind: 'request_created' as NotificationKind,
      payload: { requestId: request.id, providerName: provider.fullName, medication: medicationLabel(request), quantity },
    })),
  );

  return toProviderView(request);
}

function medicationLabelFromAttrs(attrs: Record<string, unknown>): string {
  const s = snapshotOf(attrs);
  return [s.medicationName, s.dose, s.form].filter(Boolean).join(' ');
}

// ---------------------------------------------------------------------------
// Release (shared by cancel / deny / expire / deactivate / unit-expiry)
// ---------------------------------------------------------------------------

interface ReleaseOptions {
  action: RequestTransactionAction;
  actorId: string | null;
  actorKind: ActorKind;
  reason: string;
  note?: string | null;
  now: Date;
}

/**
 * Return every live reserved unit of `request` to `active` and mark the join
 * rows released. Idempotent: units that are no longer pending_approval are
 * just marked released (their status is owned by whoever moved them).
 * Returns the item ids that were actually flipped.
 */
async function releaseUnits(request: RequestRow, provider: ProviderIdentity | undefined, opts: ReleaseOptions): Promise<string[]> {
  const live = await loadRequestUnits([request.id], true);
  const items = await loadItems(live.map((u) => u.item_id));
  const flipped: string[] = [];
  for (const u of live) {
    const item = items.get(u.item_id);
    if (item && item.status === 'pending_approval') {
      const ok = await casItemStatus(item.id, 'pending_approval', 'active', opts.actorId);
      if (ok) {
        flipped.push(item.id);
        await logTransaction({
          itemId: item.id,
          action: opts.action,
          actorId: opts.actorId,
          actorKind: opts.actorKind,
          oldValue: { status: 'pending_approval' },
          newValue: { status: 'active', ...requestPayload(request, provider) },
          reason: opts.reason,
          note: opts.note ?? null,
        });
      }
    }
  }
  await markReleased(request.id, live.map((u) => u.item_id));
  return flipped;
}

async function notifyProvider(request: RequestRow, kind: NotificationKind, extra: Record<string, unknown> = {}) {
  await insertNotifications([{
    clinicId: request.clinic_id, userId: request.provider_id, kind,
    payload: { requestId: request.id, medication: medicationLabel(request), quantity: request.quantity, ...extra },
  }]);
}

// ---------------------------------------------------------------------------
// Provider: cancel
// ---------------------------------------------------------------------------

export async function cancelRequest(request: RequestRow, providerId: string, now = new Date()): Promise<ProviderRequestView> {
  if (request.provider_id !== providerId) throw new RequestError(404, 'Request not found');
  if (request.status !== 'pending') throw new RequestError(409, `This request is already ${request.status}`);
  const provider = (await loadProvider(providerId)) ?? undefined;
  await releaseUnits(request, provider, {
    action: 'request_cancelled', actorId: providerId, actorKind: 'user', reason: 'cancelled by provider', now,
  });
  const updated = await updateRequest(request.id, 'pending', { status: 'cancelled', resolved_at: nowIso(now) });
  if (!updated) throw new RequestError(409, 'This request was resolved concurrently; refresh');
  return toProviderView(updated);
}

// ---------------------------------------------------------------------------
// Superadmin: deny / fulfill / return
// ---------------------------------------------------------------------------

export async function denyRequest(request: RequestRow, actorId: string, reason: unknown, now = new Date()): Promise<QueueRequestView> {
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (!text) throw new RequestError(400, 'A reason is required to deny a request');
  if (request.status !== 'pending') throw new RequestError(409, MSG_REQUEST_GONE, { status: request.status });
  const provider = (await loadProvider(request.provider_id)) ?? undefined;
  await releaseUnits(request, provider, {
    action: 'request_denied', actorId, actorKind: 'user', reason: text, now,
  });
  const updated = await updateRequest(request.id, 'pending', {
    status: 'denied', denial_reason: text, denied_by: actorId, resolved_at: nowIso(now),
  });
  if (!updated) throw new RequestError(409, 'This request was resolved concurrently; refresh');
  await notifyProvider(updated, 'request_denied', { reason: text });
  return (await queueViews([updated], now))[0];
}

export async function fulfillRequest(request: RequestRow, actorId: string, now = new Date()): Promise<QueueRequestView> {
  if (request.status === 'pending' && request.expires_at < nowIso(now)) {
    // The TTL sweep has not run yet; expire it now so the queue is truthful (E5).
    await expireOne(request, now);
    throw new RequestError(409, MSG_REQUEST_GONE, { status: 'expired' });
  }
  if (request.status !== 'pending') throw new RequestError(409, MSG_REQUEST_GONE, { status: request.status });

  const provider = (await loadProvider(request.provider_id)) ?? undefined;
  const live = await loadRequestUnits([request.id], true);
  const items = await loadItems(live.map((u) => u.item_id));

  // E8: verify every reservation BEFORE flipping anything — never partially fulfil.
  const broken = live.filter((u) => items.get(u.item_id)?.status !== 'pending_approval');
  if (live.length === 0 || broken.length > 0) {
    console.error(
      `[ALERT] dispense request ${request.id}: reservation integrity broken — ` +
        `${broken.length}/${live.length} reserved unit(s) not pending_approval ` +
        `(${broken.map((u) => `${u.item_id}=${items.get(u.item_id)?.status ?? 'missing'}`).join(', ')})`,
    );
    throw new RequestError(409, MSG_INTEGRITY, { integrity: 'broken', itemIds: broken.map((u) => u.item_id) });
  }

  const flipped: string[] = [];
  for (const u of live) {
    const ok = await casItemStatus(u.item_id, 'pending_approval', 'checked_out', actorId);
    if (!ok) {
      console.error(`[ALERT] dispense request ${request.id}: unit ${u.item_id} changed status during fulfilment; rolling back`);
      await rollbackFulfil(request, provider, flipped, actorId, items);
      throw new RequestError(409, MSG_INTEGRITY, { integrity: 'broken', itemIds: [u.item_id] });
    }
    flipped.push(u.item_id);
  }

  const updated = await updateRequest(request.id, 'pending', {
    status: 'fulfilled', fulfilled_by: actorId, resolved_at: nowIso(now),
  });
  if (!updated) {
    await rollbackFulfil(request, provider, flipped, actorId, items);
    throw new RequestError(409, 'This request was resolved concurrently; refresh');
  }
  await markReleased(request.id, flipped);

  // T4: the human superadmin is the actor; provider attribution rides in the payload.
  for (const id of flipped) {
    await logTransaction({
      itemId: id,
      action: 'request_fulfilled',
      actorId,
      actorKind: 'user',
      oldValue: { status: 'pending_approval' },
      newValue: { status: 'checked_out', ...requestPayload(updated, provider), unit_code: items.get(id)?.unit_code ?? null },
      reason: 'request_fulfilled',
    });
  }
  await notifyProvider(updated, 'request_fulfilled');
  return (await queueViews([updated], now))[0];
}

/**
 * Compensate a fulfilment that failed part-way (a unit changed status under
 * us, or the request row was resolved concurrently).
 *
 * Fulfil flips units one at a time, so on failure some units are already
 * `checked_out`. inventory-core has NO `checked_out -> pending_approval` edge
 * (and we deliberately do not want one: a dispensed unit only ever comes back
 * to the shelf, never straight into a reservation). So instead of an
 * unchecked UPDATE we compensate with two legal, audited edges per unit:
 *
 *   1. `checked_out -> active`  — the 0.0.2 return-to-shelf edge, logged as
 *      `unit_returned` with reason FULFIL_ROLLBACK_REASON so the audit trail
 *      shows the unit was never really dispensed;
 *   2. `active -> pending_approval` — re-reserve it (logged `request_created`,
 *      same reason) so the request stays `pending` with its units intact and
 *      can be retried.
 *
 * `transactions.reason` is shown verbatim as the Reason column in the frontend
 * log / CSV export, so the reason reads as prose rather than a machine tag.
 *
 * If step 2 loses a race (another request grabbed the unit while it was
 * briefly `active`), the unit is left where it is, its join row is marked
 * released, and the E8 integrity alert is logged — the next fulfil attempt
 * will then refuse with MSG_INTEGRITY exactly as today, rather than silently
 * dispensing a unit that now belongs to someone else.
 */
/** Prose because `transactions.reason` is a human-facing column (see rollbackFulfil). */
const FULFIL_ROLLBACK_REASON = 'fulfil rolled back';

async function rollbackFulfil(
  request: RequestRow,
  provider: ProviderIdentity | undefined,
  flipped: string[],
  actorId: string,
  items: Map<string, ItemRow>,
): Promise<void> {
  const lost: string[] = [];
  for (const id of flipped) {
    const item = items.get(id);
    const returned = await casItemStatus(id, 'checked_out', 'active', actorId);
    if (!returned) {
      // Someone else moved it out of checked_out (e.g. a concurrent return);
      // nothing we can safely undo — flag it and leave it.
      lost.push(id);
      continue;
    }
    await logTransaction({
      itemId: id,
      action: 'unit_returned',
      actorId,
      actorKind: 'user',
      oldValue: { status: 'checked_out' },
      newValue: { status: 'active', ...requestPayload(request, provider), unit_code: item?.unit_code ?? null, location_id: item?.location_id ?? null },
      reason: FULFIL_ROLLBACK_REASON,
      note: `fulfilment of request ${request.id} rolled back`,
    });
    const reserved = await casItemStatus(id, 'active', 'pending_approval', actorId);
    if (!reserved) {
      lost.push(id);
      continue;
    }
    await logTransaction({
      itemId: id,
      action: 'request_created',
      actorId,
      actorKind: 'user',
      oldValue: { status: 'active' },
      newValue: { status: 'pending_approval', ...requestPayload(request, provider), unit_code: item?.unit_code ?? null },
      reason: FULFIL_ROLLBACK_REASON,
      note: `re-reserved after rolled-back fulfilment of request ${request.id}`,
    });
  }
  if (lost.length > 0) {
    await markReleased(request.id, lost);
    console.error(
      `[ALERT] dispense request ${request.id}: reservation integrity broken during fulfil rollback — ` +
        `${lost.length}/${flipped.length} unit(s) could not be re-reserved (${lost.join(', ')})`,
    );
  }
}

/**
 * Return dispensed units to stock (spec E4 / T7): `checked_out -> active`,
 * original location preserved (never re-coded), quantity untouched. Uses the
 * checked `checked_out -> active` edge inventory-core 0.0.2 models for
 * UNIT_RETURNED_REASON; `removed` is now the only terminal status.
 */
async function returnUnits(
  request: RequestRow, itemIds: string[], actorId: string, reason: string,
): Promise<string[]> {
  const provider = (await loadProvider(request.provider_id)) ?? undefined;
  const items = await loadItems(itemIds);
  const returned: string[] = [];
  for (const id of itemIds) {
    const item = items.get(id);
    if (!item || item.status !== 'checked_out') continue;
    const ok = await casItemStatus(id, 'checked_out', 'active', actorId);
    if (!ok) continue;
    returned.push(id);
    await logTransaction({
      itemId: id,
      action: 'unit_returned',
      actorId,
      actorKind: 'user',
      oldValue: { status: 'checked_out' },
      newValue: { status: 'active', ...requestPayload(request, provider), unit_code: item.unit_code, location_id: item.location_id },
      // `reason` is rendered verbatim as the human-readable Reason column in the
      // frontend transaction log / CSV export, so it stays the superadmin's text;
      // the engine constant rides in the note (the `action` column already says it).
      reason,
      note: `${UNIT_RETURNED_REASON}: returned from request ${request.id}`,
    });
  }
  return returned;
}

export async function returnRequest(request: RequestRow, actorId: string, reason: unknown, now = new Date()): Promise<{ request: QueueRequestView; returnedItemIds: string[] }> {
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (!text) throw new RequestError(400, 'A reason is required to return units');
  if (request.status !== 'fulfilled') throw new RequestError(409, 'Only fulfilled requests can be returned', { status: request.status });
  const units = await loadRequestUnits([request.id], false);
  const returned = await returnUnits(request, units.map((u) => u.item_id), actorId, text);
  if (returned.length === 0) throw new RequestError(409, 'No checked-out units remain on this request');
  return { request: (await queueViews([request], now))[0], returnedItemIds: returned };
}

/** Unit-history path: return one item by id, resolving its fulfilled request. */
export async function returnUnitById(itemId: string, clinicId: string, actorId: string, reason: unknown, now = new Date()): Promise<{ requestId: string; itemId: string }> {
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (!text) throw new RequestError(400, 'A reason is required to return a unit');
  const { data: links, error } = await supabaseServer
    .from('dispense_request_units')
    .select('request_id, item_id, released')
    .eq('item_id', itemId);
  if (error) throw new Error(`Failed to load unit requests: ${error.message}`);
  const requestIds = (links ?? []).map((l: any) => l.request_id as string);
  if (requestIds.length === 0) throw new RequestError(404, 'No dispense request found for this unit');
  const { data: reqs, error: rErr } = await supabaseServer
    .from('dispense_requests')
    .select(REQUEST_COLUMNS)
    .in('id', requestIds)
    .eq('clinic_id', clinicId)
    .eq('status', 'fulfilled');
  if (rErr) throw new Error(`Failed to load requests: ${rErr.message}`);
  const fulfilled = ((reqs ?? []) as RequestRow[]).sort((a, b) => (a.resolved_at ?? '') < (b.resolved_at ?? '') ? 1 : -1);
  if (fulfilled.length === 0) throw new RequestError(404, 'No fulfilled dispense request found for this unit');
  const returned = await returnUnits(fulfilled[0], [itemId], actorId, text);
  if (returned.length === 0) throw new RequestError(409, 'Unit is not checked out');
  return { requestId: fulfilled[0].id, itemId };
}

// ---------------------------------------------------------------------------
// Sweeps: TTL (T6) and unit expiry (E7)
// ---------------------------------------------------------------------------

async function expireOne(request: RequestRow, now: Date): Promise<boolean> {
  const provider = (await loadProvider(request.provider_id)) ?? undefined;
  await releaseUnits(request, provider, {
    action: 'request_expired', actorId: null, actorKind: 'system_ttl', reason: 'request_ttl', now,
  });
  const updated = await updateRequest(request.id, 'pending', { status: 'expired', resolved_at: nowIso(now) });
  if (updated) await notifyProvider(updated, 'request_expired');
  return !!updated;
}

/** T6: every pending request past expires_at -> expired, units released, actor_kind='system_ttl'. */
export async function expirePendingRequests(now = new Date()): Promise<{ expiredRequests: number }> {
  const { data, error } = await supabaseServer
    .from('dispense_requests')
    .select(REQUEST_COLUMNS)
    .eq('status', 'pending')
    .lt('expires_at', nowIso(now));
  if (error) throw new Error(`Failed to load expired requests: ${error.message}`);
  let expiredRequests = 0;
  for (const r of (data ?? []) as RequestRow[]) {
    if (await expireOne(r, now)) expiredRequests += 1;
  }
  return { expiredRequests };
}

/**
 * E7: a reserved unit whose expiry_date passed while its request was pending.
 * The request is auto-denied ("unit expired"), every reserved unit is released
 * (`pending_approval -> active`), and the expired unit is then moved
 * `active -> expired` (inventory-core has no pending_approval -> expired edge,
 * so it takes the two-step path). actor_kind='system_expiry_sweep'.
 */
export async function sweepExpiredUnitsInRequests(now = new Date()): Promise<{ deniedRequests: number; expiredItems: number }> {
  const today = todayISO(now);
  const { data, error } = await supabaseServer
    .from('dispense_requests')
    .select(REQUEST_COLUMNS)
    .eq('status', 'pending');
  if (error) throw new Error(`Failed to load pending requests: ${error.message}`);
  const pending = (data ?? []) as RequestRow[];
  if (pending.length === 0) return { deniedRequests: 0, expiredItems: 0 };

  const live = await loadRequestUnits(pending.map((r) => r.id), true);
  const items = await loadItems(live.map((u) => u.item_id));
  const expiredByRequest = new Map<string, ItemRow[]>();
  for (const u of live) {
    const it = items.get(u.item_id);
    if (it && it.expiry_date && it.expiry_date.slice(0, 10) < today) {
      const list = expiredByRequest.get(u.request_id) ?? [];
      list.push(it);
      expiredByRequest.set(u.request_id, list);
    }
  }

  let deniedRequests = 0;
  let expiredItems = 0;
  for (const r of pending) {
    const expired = expiredByRequest.get(r.id);
    if (!expired) continue;
    const provider = (await loadProvider(r.provider_id)) ?? undefined;
    await releaseUnits(r, provider, {
      action: 'request_denied', actorId: null, actorKind: 'system_expiry_sweep', reason: 'unit expired', now,
    });
    for (const it of expired) {
      const ok = await casItemStatus(it.id, 'active', 'expired', null);
      if (!ok) continue;
      expiredItems += 1;
      await logTransaction({
        itemId: it.id,
        action: 'edit',
        actorId: null,
        actorKind: 'system_expiry_sweep',
        oldValue: { status: 'active' },
        newValue: { status: 'expired', expiry_date: it.expiry_date },
        reason: 'expired',
      });
    }
    const updated = await updateRequest(r.id, 'pending', {
      status: 'denied', denial_reason: 'unit expired', resolved_at: nowIso(now),
    });
    if (updated) {
      deniedRequests += 1;
      await notifyProvider(updated, 'request_denied', { reason: 'unit expired' });
    }
  }
  return { deniedRequests, expiredItems };
}

// ---------------------------------------------------------------------------
// E6: provider deactivated
// ---------------------------------------------------------------------------

export async function cancelRequestsForDeactivatedProvider(ctx: {
  userId: string; clinicId: string; actorId?: string | null;
}, now = new Date()): Promise<{ cancelledRequests: number; returnedUnits: number }> {
  const { data, error } = await supabaseServer
    .from('dispense_requests')
    .select(REQUEST_COLUMNS)
    .eq('provider_id', ctx.userId)
    .eq('status', 'pending');
  if (error) throw new Error(`Failed to load provider requests: ${error.message}`);
  const provider = (await loadProvider(ctx.userId)) ?? undefined;
  let cancelledRequests = 0;
  let returnedUnits = 0;
  for (const r of (data ?? []) as RequestRow[]) {
    const flipped = await releaseUnits(r, provider, {
      action: 'request_cancelled',
      actorId: ctx.actorId ?? null,
      actorKind: ctx.actorId ? 'user' : 'system_ttl',
      reason: 'provider deactivated',
      note: 'provider deactivated',
      now,
    });
    returnedUnits += flipped.length;
    const updated = await updateRequest(r.id, 'pending', { status: 'cancelled', resolved_at: nowIso(now) });
    if (updated) {
      cancelledRequests += 1;
      await notifyProvider(updated, 'request_cancelled', { reason: 'provider deactivated' });
    }
  }
  return { cancelledRequests, returnedUnits };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export async function listMine(clinicId: string, providerId: string): Promise<ProviderRequestView[]> {
  const { data, error } = await supabaseServer
    .from('dispense_requests')
    .select(REQUEST_COLUMNS)
    .eq('clinic_id', clinicId)
    .eq('provider_id', providerId);
  if (error) throw new Error(`Failed to load requests: ${error.message}`);
  return ((data ?? []) as RequestRow[])
    .sort((a, b) => (a.created_at < b.created_at ? 1 : -1))
    .map(toProviderView);
}

export async function pendingCount(clinicId: string): Promise<number> {
  const { data, error } = await supabaseServer
    .from('dispense_requests')
    .select('id')
    .eq('clinic_id', clinicId)
    .eq('status', 'pending');
  if (error) throw new Error(`Failed to count requests: ${error.message}`);
  return (data ?? []).length;
}

export type QueueBucket = 'pending' | 'resolved';

export async function listQueue(clinicId: string, bucket: QueueBucket, now = new Date()): Promise<QueueRequestView[]> {
  let q = supabaseServer.from('dispense_requests').select(REQUEST_COLUMNS).eq('clinic_id', clinicId);
  q = bucket === 'pending' ? q.eq('status', 'pending') : q.in('status', [...RESOLVED_STATUSES]);
  const { data, error } = await q;
  if (error) throw new Error(`Failed to load requests: ${error.message}`);
  const rows = ((data ?? []) as RequestRow[]).sort((a, b) =>
    bucket === 'pending'
      ? (a.created_at < b.created_at ? -1 : 1) // oldest first
      : ((a.resolved_at ?? a.created_at) < (b.resolved_at ?? b.created_at) ? 1 : -1),
  );
  return queueViews(rows, now);
}

async function queueViews(rows: RequestRow[], now: Date): Promise<QueueRequestView[]> {
  if (rows.length === 0) return [];
  const providers = await loadProviders(rows.map((r) => r.provider_id));
  const units = await loadRequestUnits(rows.map((r) => r.id), false);
  const items = await loadItems(units.map((u) => u.item_id));
  const locations = rows.length ? await clinicLocations(rows[0].clinic_id) : new Map<string, string>();
  const byRequest = new Map<string, QueueUnitView[]>();
  for (const u of units) {
    const it = items.get(u.item_id);
    const list = byRequest.get(u.request_id) ?? [];
    list.push({
      itemId: u.item_id,
      unitCode: it?.unit_code ?? '',
      locationCode: it?.location_id ? (locations.get(it.location_id) ?? null) : null,
      expiryDate: it?.expiry_date ?? null,
      status: it?.status ?? 'removed',
      released: !!u.released,
    });
    byRequest.set(u.request_id, list);
  }
  return rows.map((r) => {
    const p = providers.get(r.provider_id);
    return {
      ...toProviderView(r),
      provider: {
        userId: r.provider_id,
        fullName: p?.fullName ?? '',
        credential: p?.credential ?? '',
        specialty: p?.specialty ?? '',
      },
      fulfilledBy: r.fulfilled_by ?? null,
      deniedBy: r.denied_by ?? null,
      ageSeconds: Math.max(0, Math.floor((now.getTime() - new Date(r.created_at).getTime()) / 1000)),
      units: (byRequest.get(r.id) ?? []).sort((a, b) => a.unitCode.localeCompare(b.unitCode)),
    };
  });
}

export interface TopRequestedRow {
  medicationKey: string;
  medicationName: string;
  dose: string;
  form: string;
  count: number;
}

/** A3's `topRequested` contract: most-requested medications in the clinic over `days`. */
export async function topRequested(clinicId: string, days: number, limit = 10, now = new Date()): Promise<TopRequestedRow[]> {
  const since = new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
  const { data, error } = await supabaseServer
    .from('dispense_requests')
    .select('medication_name, dose, form, quantity, status, created_at')
    .eq('clinic_id', clinicId)
    .gte('created_at', since);
  if (error) throw new Error(`Failed to load requests: ${error.message}`);
  const groups = new Map<string, TopRequestedRow>();
  for (const r of data ?? []) {
    if (r.status === 'cancelled') continue;
    const identity = [r.medication_name, r.dose, r.form].map((v: unknown) => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ')).join('|');
    const key = keyFromIdentity(identity);
    const g = groups.get(key) ?? { medicationKey: key, medicationName: r.medication_name, dose: r.dose, form: r.form, count: 0 };
    g.count += 1;
    groups.set(key, g);
  }
  return Array.from(groups.values())
    .sort((a, b) => b.count - a.count || a.medicationName.localeCompare(b.medicationName))
    .slice(0, limit);
}
