// Dispense requests + reservations (Provider Role v1 lane A2).
//
// Spec tests: T3 (concurrent last unit), T4 (fulfil = human actor), T5 (deny
// releases), T6 (TTL sweep = system_ttl), T7 (return), T8 (patient_ref
// gating), T11 (provider never sees unit identifiers), E5, E6, E7, E8, and
// the flag-off 403. Runs against the in-memory FakeSupabase — every write the
// routes make is asserted on the observable rows.

import request from 'supertest';
import { buildApp, TEST_CLINIC_ID } from './helpers/app';
import type { FakeSupabase } from './helpers/fake-supabase';
import { keyOf } from '../lib/medication-key';
import { computeExpiresAt, endOfLocalDay } from '../lib/request-ttl';
import {
  MSG_FLAG_OFF, MSG_INTEGRITY, MSG_NO_UNITS, MSG_REQUEST_GONE,
} from '../services/transaction/src/requests/service';

jest.mock('../services/auth/src/utils/supabase', () => require('./helpers/mocks').fakeClients());
jest.mock('../services/inventory/src/utils/supabase', () => require('./helpers/mocks').fakeClients());
jest.mock('../services/transaction/src/utils/supabase', () => require('./helpers/mocks').fakeClients());
jest.mock('../services/notification/src/utils/supabase', () => require('./helpers/mocks').fakeClients());

const db: FakeSupabase = jest.requireMock('../services/transaction/src/utils/supabase').supabaseServer;
const authDb: FakeSupabase = jest.requireMock('../services/auth/src/utils/supabase').supabaseServer;
const notifDb: FakeSupabase = jest.requireMock('../services/notification/src/utils/supabase').supabaseServer;
const app = buildApp();

const PROVIDER = '00000000-0000-4000-8000-0000000000aa';
const PROVIDER2 = '00000000-0000-4000-8000-0000000000ab';
const SUPER = '00000000-0000-4000-8000-0000000000ff';
const LOC1 = '00000000-0000-4000-8000-00000000010c1';
const LOC2 = '00000000-0000-4000-8000-00000000010c2';
const ITEM = (n: number) => `00000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;

const METFORMIN = { medication_name: 'Metformin', dosage: '500', unit: 'mg', form: 'Tablet', specialty_class: 'ENDOCRINE', quantity: 30 };
const KEY = keyOf(METFORMIN);

function item(n: number, over: Record<string, unknown> = {}) {
  return {
    id: ITEM(n), status: 'active', location_id: LOC1, expiry_date: '2030-01-01',
    unit_code: `DRX-MASS-CARDIO1-${String(n).padStart(5, '0')}`,
    attributes: { ...METFORMIN }, created_at: '2026-01-01T00:00:00.000Z', ...over,
  };
}

function seed(flags: Record<string, unknown> = { provider_requests_enabled: true }, items = [item(1), item(2), item(3)]) {
  db.tables = {};
  db.calls = [];
  db.seed('clinic_settings', [{ clinic_id: TEST_CLINIC_ID, flags }]);
  db.seed('locations', [
    { location_id: LOC1, code: 'CARDIO1', clinic_id: TEST_CLINIC_ID },
    { location_id: LOC2, code: 'ENDO1', clinic_id: TEST_CLINIC_ID },
  ]);
  db.seed('provider_profiles', [
    { user_id: PROVIDER, full_name: 'Dr Jones', credential: 'MD', specialty: 'CARDIO', active: true },
    { user_id: PROVIDER2, full_name: 'Dr Two', credential: 'NP', specialty: 'ENDOCRINE', active: true },
  ]);
  db.seed('users', [
    { user_id: SUPER, user_role: 'superadmin', clinic_id: TEST_CLINIC_ID },
    { user_id: PROVIDER, user_role: 'provider', clinic_id: TEST_CLINIC_ID },
  ]);
  db.seed('items', items);
}

const asProvider = (who = PROVIDER) => ({ 'x-test-role': 'provider', 'x-test-user-id': who });
const asSuper = { 'x-test-role': 'superadmin', 'x-test-user-id': SUPER };

async function create(body: Record<string, unknown> = { medicationKey: KEY, quantity: 1 }, who = PROVIDER) {
  return request(app).post('/transactions/requests').set(asProvider(who)).send(body);
}

const tx = () => db.tables.transactions ?? [];
const itemById = (id: string) => db.tables.items.find((i) => i.id === id)!;
const reqRows = () => db.tables.dispense_requests ?? [];

const FORBIDDEN_KEYS = /^(id|item_id|itemId|unit_code|unitCode|location|location_id|locationCode|units|code)$/;
/** A provider-facing request may carry its own `id` at the top level only — nothing about units. */
function assertNoUnitIdentifiers(value: unknown, depth = 0, path = ''): void {
  if (Array.isArray(value)) return value.forEach((v, i) => assertNoUnitIdentifiers(v, depth, `${path}[${i}]`));
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const isRequestId = k === 'id' && depth === 0;
      if (FORBIDDEN_KEYS.test(k) && !isRequestId) throw new Error(`forbidden key ${path}.${k}`);
      assertNoUnitIdentifiers(v, depth + 1, `${path}.${k}`);
    }
  }
}

beforeEach(() => seed());

// ---------------------------------------------------------------------------

describe('flag gating', () => {
  test('POST / -> 403 with a clear message while provider_requests_enabled is off', async () => {
    seed({});
    const res = await create();
    expect(res.status).toBe(403);
    expect(res.body.error).toBe(MSG_FLAG_OFF);
    expect(itemById(ITEM(1)).status).toBe('active');
    expect(reqRows()).toHaveLength(0);
  });

  test('only providers may create; superadmin/employee get 403', async () => {
    for (const role of ['superadmin', 'employee']) {
      const res = await request(app).post('/transactions/requests').set('x-test-role', role).send({ medicationKey: KEY });
      expect(res.status).toBe(403);
    }
  });
});

describe('T8: patient_ref gating', () => {
  test('rejected while patient_ref_enabled is off', async () => {
    const res = await create({ medicationKey: KEY, patientRef: '12345' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Patient reference is not enabled/);
    expect(itemById(ITEM(1)).status).toBe('active');
  });
  test('validated as numeric <= 10 chars when enabled', async () => {
    seed({ provider_requests_enabled: true, patient_ref_enabled: true });
    expect((await create({ medicationKey: KEY, patientRef: 'ABC' })).status).toBe(400);
    expect((await create({ medicationKey: KEY, patientRef: '12345678901' })).status).toBe(400);
    const ok = await create({ medicationKey: KEY, patientRef: '0012345' });
    expect(ok.status).toBe(201);
    expect(ok.body.request.patientRef).toBe('0012345');
    expect(reqRows()[0].patient_ref).toBe('0012345');
  });
});

describe('POST / — create + reserve', () => {
  test('reserves FEFO items atomically, snapshots the medication, logs request_created per unit', async () => {
    seed({ provider_requests_enabled: true }, [
      item(1, { expiry_date: '2031-01-01' }),
      item(2, { expiry_date: '2029-06-01', created_at: '2026-02-01T00:00:00.000Z' }),
      item(3, { expiry_date: '2029-06-01', created_at: '2026-01-15T00:00:00.000Z' }), // same expiry, received earlier -> first
      item(4, { status: 'checked_out', expiry_date: '2020-01-01' }),
      item(5, { expiry_date: '2020-01-01' }), // expired-by-date but still 'active' -> not dispensable
      item(6, { attributes: { ...METFORMIN, quantity: 0 } }),
    ]);
    const res = await create({ medicationKey: KEY, quantity: 2 });
    expect(res.status).toBe(201);
    const r = res.body.request;
    expect(r).toMatchObject({ status: 'pending', medicationName: 'Metformin', dose: '500 mg', form: 'Tablet', quantity: 2, patientRef: null, denialReason: null });
    assertNoUnitIdentifiers(res.body.request);

    expect(itemById(ITEM(3)).status).toBe('pending_approval');
    expect(itemById(ITEM(2)).status).toBe('pending_approval');
    expect(itemById(ITEM(1)).status).toBe('active');
    expect(itemById(ITEM(5)).status).toBe('active');

    const joins = db.tables.dispense_request_units;
    expect(joins.map((j) => j.item_id).sort()).toEqual([ITEM(2), ITEM(3)].sort());
    expect(joins.every((j) => j.released === false && j.request_id === r.id)).toBe(true);

    const logs = tx().filter((t) => t.action === 'request_created');
    expect(logs).toHaveLength(2);
    for (const l of logs) {
      expect(l.actor_id).toBe(PROVIDER);
      expect(l.actor_kind).toBe('user');
      expect(l.new_value).toMatchObject({
        status: 'pending_approval', request_id: r.id, provider_name: 'Dr Jones', provider_credential: 'MD',
        medication_name: 'Metformin', dose: '500 mg', form: 'Tablet', quantity: 2, patient_ref: null, attestation: 'none',
      });
      expect(l.new_value.reserved_codes.sort()).toEqual(['DRX-MASS-CARDIO1-00002', 'DRX-MASS-CARDIO1-00003']);
    }

    // superadmins are notified
    const notes = db.tables.notifications;
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ user_id: SUPER, clinic_id: TEST_CLINIC_ID, kind: 'request_created' });
    expect(notes[0].payload.requestId).toBe(r.id);
  });

  test("expires_at = 23:59:59 clinic-local for 'end_of_day' (America/New_York by default)", async () => {
    const before = new Date();
    const res = await create();
    expect(res.status).toBe(201);
    const expected = endOfLocalDay(before, 'America/New_York');
    expect(new Date(res.body.request.expiresAt).getTime()).toBe(expected.getTime());
    // sanity on the tz math: 2026-07-04 EDT -> 03:59:59Z next day; EST in Jan -> 04:59:59Z
    expect(endOfLocalDay(new Date('2026-07-04T15:00:00Z'), 'America/New_York').toISOString()).toBe('2026-07-05T03:59:59.000Z');
    expect(endOfLocalDay(new Date('2026-01-10T15:00:00Z'), 'America/New_York').toISOString()).toBe('2026-01-11T04:59:59.000Z');
    expect(computeExpiresAt(4, 'America/New_York', new Date('2026-01-10T15:00:00Z')).toISOString()).toBe('2026-01-10T19:00:00.000Z');
  });

  test('honours an hours ttl and flags.timezone', async () => {
    seed({ provider_requests_enabled: true, request_ttl: 2, timezone: 'Europe/London' });
    const before = Date.now();
    const res = await create();
    const delta = new Date(res.body.request.expiresAt).getTime() - before;
    expect(delta).toBeGreaterThan(2 * 3600 * 1000 - 5000);
    expect(delta).toBeLessThanOrEqual(2 * 3600 * 1000 + 5000);
  });

  test('validation: bad key / bad quantity', async () => {
    expect((await create({ medicationKey: '***' })).status).toBe(400);
    expect((await create({ medicationKey: KEY, quantity: 0 })).status).toBe(400);
    expect((await create({ medicationKey: KEY, quantity: 1.5 })).status).toBe(400);
    expect(reqRows()).toHaveLength(0);
  });

  test('409 when nothing is available / not enough units', async () => {
    seed({ provider_requests_enabled: true }, [item(1, { status: 'checked_out' })]);
    const none = await create();
    expect(none.status).toBe(409);
    expect(none.body.error).toBe(MSG_NO_UNITS);
    seed({ provider_requests_enabled: true }, [item(1)]);
    const few = await create({ medicationKey: KEY, quantity: 3 });
    expect(few.status).toBe(409);
    expect(few.body.error).toMatch(/Only 1 unit\(s\) of Metformin 500 mg Tablet currently available/);
    expect(itemById(ITEM(1)).status).toBe('active');
  });
});

describe('T3: concurrent requests for the last unit — exactly one wins', () => {
  /** Simulate a competing writer flipping the row between our SELECT and our conditional UPDATE. */
  function armRace(itemId: string) {
    const origFrom = db.from.bind(db);
    let armed = true;
    (db as any).from = (table: string) => {
      const q = origFrom(table);
      if (table === 'items' && armed) {
        const update = q.update.bind(q);
        (q as any).update = (row: any) => {
          armed = false;
          itemById(itemId).status = 'pending_approval'; // the other request won
          return update(row);
        };
      }
      return q;
    };
    return () => { (db as any).from = origFrom; };
  }

  test('loser of the last unit gets "No units currently available" and nothing is written', async () => {
    seed({ provider_requests_enabled: true }, [item(1)]);
    const disarm = armRace(ITEM(1));
    const res = await create();
    disarm();
    expect(res.status).toBe(409);
    expect(res.body.error).toBe(MSG_NO_UNITS);
    expect(reqRows()).toHaveLength(0);
    expect(db.tables.dispense_request_units ?? []).toHaveLength(0);
    expect(tx()).toHaveLength(0);
  });

  test('loser with other units remaining gets the "just reserved" message + next FEFO expiry, and flipped units roll back', async () => {
    seed({ provider_requests_enabled: true }, [
      item(1, { expiry_date: '2029-01-01' }),
      item(2, { expiry_date: '2029-06-01' }),
      item(3, { expiry_date: '2030-01-01' }),
    ]);
    // quantity 2: item1 flips fine, item2 is stolen -> item1 must roll back to active.
    const origFrom = db.from.bind(db);
    let updates = 0;
    (db as any).from = (table: string) => {
      const q = origFrom(table);
      if (table === 'items') {
        const update = q.update.bind(q);
        (q as any).update = (row: any) => {
          updates += 1;
          if (updates === 2) itemById(ITEM(2)).status = 'pending_approval';
          return update(row);
        };
      }
      return q;
    };
    const res = await create({ medicationKey: KEY, quantity: 2 });
    (db as any).from = origFrom;
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('That unit was just reserved. Next available: Metformin 500 mg Tablet, next FEFO expiry 2030-01-01');
    expect(itemById(ITEM(1)).status).toBe('active');
    expect(reqRows()).toHaveLength(0);
  });

  test('sequential: second request for the last unit sees nothing available', async () => {
    seed({ provider_requests_enabled: true }, [item(1)]);
    expect((await create()).status).toBe(201);
    const second = await create({ medicationKey: KEY }, PROVIDER2);
    expect(second.status).toBe(409);
    expect(second.body.error).toBe(MSG_NO_UNITS);
    expect(reqRows()).toHaveLength(1);
  });
});

describe('T11: provider views never leak unit identifiers', () => {
  test('GET /mine lists own requests only, without ids/codes/locations', async () => {
    await create();
    await create({ medicationKey: KEY }, PROVIDER2);
    const res = await request(app).get('/transactions/requests/mine').set(asProvider());
    expect(res.status).toBe(200);
    expect(res.body.requests).toHaveLength(1);
    expect(Object.keys(res.body.requests[0]).sort()).toEqual(
      ['createdAt', 'denialReason', 'dose', 'expiresAt', 'form', 'id', 'medicationName', 'patientRef', 'quantity', 'resolvedAt', 'status'],
    );
    assertNoUnitIdentifiers(res.body.requests);
    const forProvider = await request(app).get('/transactions/requests').set(asProvider());
    expect(forProvider.status).toBe(403);
  });
});

describe('POST /:id/cancel (provider)', () => {
  test('own pending request -> cancelled, units released, request_cancelled logged by the provider', async () => {
    const id = (await create()).body.request.id;
    const res = await request(app).post(`/transactions/requests/${id}/cancel`).set(asProvider());
    expect(res.status).toBe(200);
    expect(res.body.request.status).toBe('cancelled');
    expect(itemById(ITEM(1)).status).toBe('active');
    expect(db.tables.dispense_request_units[0].released).toBe(true);
    const log = tx().find((t) => t.action === 'request_cancelled');
    expect(log).toMatchObject({ item_id: ITEM(1), actor_id: PROVIDER, actor_kind: 'user' });
    // a second cancel is a 409, someone else's is a 404
    expect((await request(app).post(`/transactions/requests/${id}/cancel`).set(asProvider())).status).toBe(409);
    const other = (await create({ medicationKey: KEY }, PROVIDER2)).body.request.id;
    expect((await request(app).post(`/transactions/requests/${other}/cancel`).set(asProvider())).status).toBe(404);
  });
});

describe('superadmin queue', () => {
  test('GET / lists pending oldest-first with provider + reserved units; GET /count', async () => {
    db.tables.items.push(item(7, { location_id: LOC2, attributes: { medication_name: 'Lisinopril', dosage: '10 mg', form: 'Tablet', quantity: 5 } }));
    const a = (await create()).body.request.id;
    reqRows().find((r) => r.id === a)!.created_at = '2026-01-01T00:00:00.000Z';
    const b = (await create({ medicationKey: keyOf({ medication_name: 'Lisinopril', dosage: '10 mg', form: 'Tablet' }) }, PROVIDER2)).body.request.id;
    const res = await request(app).get('/transactions/requests').set(asSuper);
    expect(res.status).toBe(200);
    expect(res.body.requests.map((r: any) => r.id)).toEqual([a, b]);
    expect(res.body.requests[0]).toMatchObject({
      provider: { userId: PROVIDER, fullName: 'Dr Jones', credential: 'MD', specialty: 'CARDIO' },
      medicationName: 'Metformin', quantity: 1,
      units: [{ itemId: ITEM(1), unitCode: 'DRX-MASS-CARDIO1-00001', locationCode: 'CARDIO1', expiryDate: '2030-01-01', status: 'pending_approval', released: false }],
    });
    expect(res.body.requests[1].units[0].locationCode).toBe('ENDO1');
    expect(typeof res.body.requests[0].ageSeconds).toBe('number');
    expect((await request(app).get('/transactions/requests/count').set(asSuper)).body).toEqual({ pending: 2 });
    expect((await request(app).get('/transactions/requests?status=bogus').set(asSuper)).status).toBe(400);
  });
});

describe('T4: fulfil', () => {
  test('pending -> fulfilled, units checked_out, request_fulfilled per unit by the superadmin with provider attribution', async () => {
    const id = (await create({ medicationKey: KEY, quantity: 2 })).body.request.id;
    const res = await request(app).post(`/transactions/requests/${id}/fulfill`).set(asSuper);
    expect(res.status).toBe(200);
    expect(res.body.request).toMatchObject({ status: 'fulfilled', fulfilledBy: SUPER });
    expect(reqRows()[0].resolved_at).toEqual(expect.any(String));
    expect(itemById(ITEM(1)).status).toBe('checked_out');
    expect(itemById(ITEM(2)).status).toBe('checked_out');
    expect(db.tables.dispense_request_units.every((j) => j.released)).toBe(true);
    const logs = tx().filter((t) => t.action === 'request_fulfilled');
    expect(logs).toHaveLength(2);
    for (const l of logs) {
      expect(l).toMatchObject({ actor_id: SUPER, actor_kind: 'user' });
      expect(l.new_value).toMatchObject({ status: 'checked_out', request_id: id, provider_id: PROVIDER, provider_name: 'Dr Jones', provider_credential: 'MD' });
    }
    // zero system actors anywhere in the log
    expect(tx().every((t) => t.actor_kind === 'user' && t.actor_id)).toBe(true);
    expect(db.tables.notifications.find((n) => n.kind === 'request_fulfilled')).toMatchObject({ user_id: PROVIDER });
    // resolved bucket
    const resolved = await request(app).get('/transactions/requests?status=resolved').set(asSuper);
    expect(resolved.body.requests.map((r: any) => r.id)).toEqual([id]);
  });

  test('E5: fulfilling a cancelled / denied / expired request -> 409 with the spec message', async () => {
    const id = (await create()).body.request.id;
    await request(app).post(`/transactions/requests/${id}/cancel`).set(asProvider());
    const res = await request(app).post(`/transactions/requests/${id}/fulfill`).set(asSuper);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe(MSG_REQUEST_GONE);
    expect(itemById(ITEM(1)).status).toBe('active');
  });

  test('E5: a pending request past expires_at is expired on the spot (units released) and refused', async () => {
    const id = (await create()).body.request.id;
    reqRows()[0].expires_at = '2000-01-01T00:00:00.000Z';
    const res = await request(app).post(`/transactions/requests/${id}/fulfill`).set(asSuper);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe(MSG_REQUEST_GONE);
    expect(reqRows()[0].status).toBe('expired');
    expect(itemById(ITEM(1)).status).toBe('active');
    expect(tx().find((t) => t.action === 'request_expired')).toMatchObject({ actor_id: null, actor_kind: 'system_ttl' });
  });

  test('E8: a reserved unit that is no longer pending_approval aborts with an alert and NO partial fulfilment', async () => {
    const id = (await create({ medicationKey: KEY, quantity: 2 })).body.request.id;
    itemById(ITEM(2)).status = 'removed'; // integrity broke out of band
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await request(app).post(`/transactions/requests/${id}/fulfill`).set(asSuper);
    expect(errSpy).toHaveBeenCalledWith(expect.stringMatching(/\[ALERT\].*integrity/));
    errSpy.mockRestore();
    expect(res.status).toBe(409);
    expect(res.body.error).toBe(MSG_INTEGRITY);
    expect(res.body.itemIds).toEqual([ITEM(2)]);
    expect(itemById(ITEM(1)).status).toBe('pending_approval'); // untouched
    expect(reqRows()[0].status).toBe('pending');
    expect(tx().filter((t) => t.action === 'request_fulfilled')).toHaveLength(0);
  });

  /** Intercept the Nth UPDATE on `items` to simulate a competing writer. */
  function armItemsUpdate(fn: (n: number) => void) {
    const origFrom = db.from.bind(db);
    let updates = 0;
    (db as any).from = (table: string) => {
      const q = origFrom(table);
      if (table === 'items') {
        const update = q.update.bind(q);
        (q as any).update = (row: any) => { updates += 1; fn(updates); return update(row); };
      }
      return q;
    };
    return () => { (db as any).from = origFrom; };
  }

  test('rollback: a unit stolen mid-fulfil returns the already-flipped units to shelf and re-reserves them (checked edges only)', async () => {
    const id = (await create({ medicationKey: KEY, quantity: 2 })).body.request.id;
    // update #1: item1 pending_approval -> checked_out (ok); before update #2, item2 is moved out from under us.
    const disarm = armItemsUpdate((n) => { if (n === 2) itemById(ITEM(2)).status = 'removed'; });
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await request(app).post(`/transactions/requests/${id}/fulfill`).set(asSuper);
    disarm();
    errSpy.mockRestore();
    expect(res.status).toBe(409);
    expect(res.body.error).toBe(MSG_INTEGRITY);
    expect(res.body.itemIds).toEqual([ITEM(2)]);
    // item1 went checked_out -> active -> pending_approval, so the request stays pending with its unit intact
    expect(itemById(ITEM(1)).status).toBe('pending_approval');
    expect(reqRows()[0].status).toBe('pending');
    expect(db.tables.dispense_request_units.find((j) => j.item_id === ITEM(1))!.released).toBe(false);
    const returned = tx().filter((t) => t.action === 'unit_returned');
    expect(returned).toHaveLength(1);
    expect(returned[0]).toMatchObject({ item_id: ITEM(1), actor_id: SUPER, actor_kind: 'user', reason: 'fulfil_rollback', old_value: { status: 'checked_out' }, new_value: expect.objectContaining({ status: 'active', request_id: id }) });
    const rereserved = tx().filter((t) => t.action === 'request_created' && t.reason === 'fulfil_rollback');
    expect(rereserved).toHaveLength(1);
    expect(rereserved[0]).toMatchObject({ item_id: ITEM(1), old_value: { status: 'active' }, new_value: expect.objectContaining({ status: 'pending_approval', request_id: id }) });
    expect(tx().filter((t) => t.action === 'request_fulfilled')).toHaveLength(0);
    // no unchecked edge was ever taken: nothing went checked_out -> pending_approval directly
    expect(tx().some((t) => t.old_value?.status === 'checked_out' && t.new_value?.status === 'pending_approval')).toBe(false);
  });

  test('rollback: if the re-reserve loses a race the unit stays active, its join row is released, and E8 alerts', async () => {
    const id = (await create({ medicationKey: KEY, quantity: 2 })).body.request.id;
    // #1 item1 -> checked_out ok; #2 item2 stolen; #3 item1 checked_out -> active (rollback step 1);
    // #4 item1 active -> pending_approval (re-reserve) — another request grabs it first.
    const disarm = armItemsUpdate((n) => {
      if (n === 2) itemById(ITEM(2)).status = 'removed';
      if (n === 4) itemById(ITEM(1)).status = 'in_cart';
    });
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await request(app).post(`/transactions/requests/${id}/fulfill`).set(asSuper);
    disarm();
    expect(errSpy).toHaveBeenCalledWith(expect.stringMatching(/\[ALERT\].*integrity broken during fulfil rollback.*1\/1/));
    errSpy.mockRestore();
    expect(res.status).toBe(409);
    expect(itemById(ITEM(1)).status).toBe('in_cart'); // left where the competing writer put it
    expect(db.tables.dispense_request_units.find((j) => j.item_id === ITEM(1))!.released).toBe(true);
    expect(reqRows()[0].status).toBe('pending');
    expect(tx().filter((t) => t.action === 'unit_returned' && t.reason === 'fulfil_rollback')).toHaveLength(1);
    expect(tx().filter((t) => t.action === 'request_created' && t.reason === 'fulfil_rollback')).toHaveLength(0);
    // the next fulfil attempt refuses on integrity instead of dispensing someone else's unit
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const again = await request(app).post(`/transactions/requests/${id}/fulfill`).set(asSuper);
    quiet.mockRestore();
    expect(again.status).toBe(409);
    expect(again.body.error).toBe(MSG_INTEGRITY);
  });
});

describe('T5: deny', () => {
  test('reason required; releases units; request_denied logged; provider notified', async () => {
    const id = (await create()).body.request.id;
    expect((await request(app).post(`/transactions/requests/${id}/deny`).set(asSuper).send({})).status).toBe(400);
    const res = await request(app).post(`/transactions/requests/${id}/deny`).set(asSuper).send({ reason: 'could not locate' });
    expect(res.status).toBe(200);
    expect(res.body.request).toMatchObject({ status: 'denied', denialReason: 'could not locate', deniedBy: SUPER });
    expect(itemById(ITEM(1)).status).toBe('active');
    expect(db.tables.dispense_request_units[0].released).toBe(true);
    expect(tx().find((t) => t.action === 'request_denied')).toMatchObject({ actor_id: SUPER, actor_kind: 'user', reason: 'could not locate' });
    expect(db.tables.notifications.find((n) => n.kind === 'request_denied')).toMatchObject({ user_id: PROVIDER });
    // provider sees the reason, nothing else
    const mine = await request(app).get('/transactions/requests/mine').set(asProvider());
    expect(mine.body.requests[0]).toMatchObject({ status: 'denied', denialReason: 'could not locate' });
    assertNoUnitIdentifiers(mine.body.requests);
  });
});

describe('T7 / E4: return', () => {
  test('fulfilled -> units back to active in their original location, quantity untouched, unit_returned logged', async () => {
    const id = (await create({ medicationKey: KEY, quantity: 2 })).body.request.id;
    await request(app).post(`/transactions/requests/${id}/fulfill`).set(asSuper);
    expect((await request(app).post(`/transactions/requests/${id}/return`).set(asSuper).send({})).status).toBe(400);
    const res = await request(app).post(`/transactions/requests/${id}/return`).set(asSuper).send({ reason: 'patient declined' });
    expect(res.status).toBe(200);
    expect(res.body.returnedItemIds.sort()).toEqual([ITEM(1), ITEM(2)]);
    for (const n of [1, 2]) {
      const it = itemById(ITEM(n));
      expect(it.status).toBe('active');
      expect(it.location_id).toBe(LOC1);
      expect(it.unit_code).toBe(`DRX-MASS-CARDIO1-${String(n).padStart(5, '0')}`);
      expect(it.attributes.quantity).toBe(30);
    }
    const logs = tx().filter((t) => t.action === 'unit_returned');
    expect(logs).toHaveLength(2);
    // reason is inventory-core's UNIT_RETURNED_REASON (the checked checked_out -> active edge); the human reason rides in the note
    expect(logs[0]).toMatchObject({ actor_id: SUPER, actor_kind: 'user', reason: 'unit_returned', old_value: { status: 'checked_out' } });
    expect(logs[0].new_value).toMatchObject({ status: 'active', request_id: id, provider_name: 'Dr Jones' });
    expect(logs[0].note).toContain('patient declined');
    expect(logs[0].note).toContain(id);
    // returning again -> nothing left
    expect((await request(app).post(`/transactions/requests/${id}/return`).set(asSuper).send({ reason: 'x' })).status).toBe(409);
    // a pending request cannot be "returned"
    const pending = (await create({ medicationKey: KEY }, PROVIDER2)).body.request.id;
    expect((await request(app).post(`/transactions/requests/${pending}/return`).set(asSuper).send({ reason: 'x' })).status).toBe(409);
  });

  test('POST /return-unit { itemId } resolves the fulfilled request from unit history', async () => {
    const id = (await create()).body.request.id;
    await request(app).post(`/transactions/requests/${id}/fulfill`).set(asSuper);
    const res = await request(app).post('/transactions/requests/return-unit').set(asSuper).send({ itemId: ITEM(1), reason: 'wrong patient' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ requestId: id, itemId: ITEM(1) });
    expect(itemById(ITEM(1)).status).toBe('active');
    expect(tx().find((t) => t.action === 'unit_returned')).toMatchObject({ item_id: ITEM(1), reason: 'unit_returned', note: expect.stringContaining('wrong patient') });
    expect((await request(app).post('/transactions/requests/return-unit').set(asSuper).send({ itemId: ITEM(2), reason: 'x' })).status).toBe(404);
  });
});

describe('T6: TTL sweep (POST /expire)', () => {
  test('expires pending requests past expires_at with actor_kind system_ttl and a null actor', async () => {
    const a = (await create()).body.request.id;
    const b = (await create({ medicationKey: KEY }, PROVIDER2)).body.request.id;
    reqRows().find((r) => r.id === a)!.expires_at = '2000-01-01T00:00:00.000Z';
    const res = await request(app).post('/transactions/requests/expire').set(asSuper);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ expiredRequests: 1, deniedRequests: 0, expiredItems: 0 });
    expect(reqRows().find((r) => r.id === a)!.status).toBe('expired');
    expect(reqRows().find((r) => r.id === b)!.status).toBe('pending');
    expect(itemById(ITEM(1)).status).toBe('active');
    expect(itemById(ITEM(2)).status).toBe('pending_approval');
    const log = tx().find((t) => t.action === 'request_expired');
    expect(log).toMatchObject({ item_id: ITEM(1), actor_id: null, actor_kind: 'system_ttl' });
    expect(db.tables.notifications.find((n) => n.kind === 'request_expired')).toMatchObject({ user_id: PROVIDER });
  });

  test('accepts the internal job token without a user; rejects a bad token', async () => {
    process.env.INTERNAL_JOB_TOKEN = 'cron-secret';
    try {
      expect((await request(app).post('/transactions/requests/expire')).status).toBe(401);
      expect((await request(app).post('/transactions/requests/expire').set('x-internal-job-token', 'nope')).status).toBe(401);
      expect((await request(app).post('/transactions/requests/expire').set('x-test-role', 'employee')).status).toBe(403);
      const ok = await request(app).post('/transactions/requests/expire').set('x-internal-job-token', 'cron-secret');
      expect(ok.status).toBe(200);
    } finally {
      delete process.env.INTERNAL_JOB_TOKEN;
    }
    expect((await request(app).post('/transactions/requests/expire').set('x-internal-job-token', 'cron-secret')).status).toBe(401);
  });
});

describe('E7: a reserved unit expires while the request is pending', () => {
  test('cart expiry sweep denies the request ("unit expired"), releases the others, expires the unit, system_expiry_sweep actor', async () => {
    const id = (await create({ medicationKey: KEY, quantity: 2 })).body.request.id;
    itemById(ITEM(1)).expiry_date = '2020-01-01'; // passed while reserved
    db.seed('carts', []);
    const res = await request(app).post('/transactions/carts/expire-stale').set(asSuper);
    expect(res.status).toBe(200);
    expect(reqRows()[0]).toMatchObject({ id, status: 'denied', denial_reason: 'unit expired' });
    expect(itemById(ITEM(1)).status).toBe('expired');
    expect(itemById(ITEM(2)).status).toBe('active');
    expect(db.tables.dispense_request_units.every((j) => j.released)).toBe(true);
    const denied = tx().filter((t) => t.action === 'request_denied');
    expect(denied).toHaveLength(2);
    expect(denied.every((t) => t.actor_id === null && t.actor_kind === 'system_expiry_sweep' && t.reason === 'unit expired')).toBe(true);
    const flip = tx().find((t) => t.action === 'edit' && t.reason === 'expired');
    expect(flip).toMatchObject({ item_id: ITEM(1), actor_id: null, actor_kind: 'system_expiry_sweep', new_value: { status: 'expired' } });
    expect(db.tables.notifications.find((n) => n.kind === 'request_denied')).toMatchObject({ user_id: PROVIDER });
  });

  test('the pre-existing cart sweep labels its actor_kind (005 CHECK)', async () => {
    db.seed('carts', [{ id: 'cart-1', status: 'active', expires_at: '2000-01-01T00:00:00.000Z' }]);
    db.seed('cart_items', [{ cart_id: 'cart-1', item_id: ITEM(3) }]);
    itemById(ITEM(3)).status = 'in_cart';
    // FakeSupabase has no relational select; emulate the sweep's nested shape by
    // attaching cart_items on the cart row like PostgREST would.
    db.tables.carts[0].cart_items = [{ item_id: ITEM(3), item: { status: 'in_cart' } }];
    const res = await request(app).post('/transactions/carts/expire-stale').set(asSuper);
    expect(res.status).toBe(200);
    expect(res.body.releasedItems).toBe(1);
    expect(tx().find((t) => t.reason === 'cart_expired')).toMatchObject({ actor_id: null, actor_kind: 'system_expiry_sweep' });
  });
});

describe('E6: provider deactivated', () => {
  test('PATCH /auth/providers/:id active=false cancels pending requests with note "provider deactivated" by the superadmin', async () => {
    authDb.tables = {};
    authDb.seed('users', [{ user_id: PROVIDER, username: 'drjones', email: 'j@x.test', clinic_id: TEST_CLINIC_ID, user_role: 'provider', created_at: 't', updated_at: 't' }]);
    authDb.seed('provider_profiles', [{ user_id: PROVIDER, full_name: 'Dr Jones', credential: 'MD', specialty: 'CARDIO', active: true, created_at: 't', updated_at: 't' }]);
    const a = (await create()).body.request.id;
    const fulfilled = (await create()).body.request.id;
    await request(app).post(`/transactions/requests/${fulfilled}/fulfill`).set(asSuper);

    const res = await request(app).patch(`/auth/providers/${PROVIDER}`).set(asSuper).send({ active: false });
    expect(res.status).toBe(200);
    expect(res.body.deactivation).toEqual({ cancelledRequests: 1, returnedUnits: 1 });
    expect(reqRows().find((r) => r.id === a)!.status).toBe('cancelled');
    expect(reqRows().find((r) => r.id === fulfilled)!.status).toBe('fulfilled');
    expect(itemById(ITEM(1)).status).toBe('active');
    expect(itemById(ITEM(2)).status).toBe('checked_out');
    const log = tx().find((t) => t.action === 'request_cancelled');
    expect(log).toMatchObject({ item_id: ITEM(1), actor_id: SUPER, actor_kind: 'user', note: 'provider deactivated' });
    expect(db.tables.notifications.find((n) => n.kind === 'request_cancelled')).toMatchObject({ user_id: PROVIDER });
  });
});

describe('GET /top', () => {
  test('counts non-cancelled requests per medication over the window', async () => {
    db.tables.items.push(item(8, { attributes: { medication_name: 'Lisinopril', dosage: '10 mg', form: 'Tablet', quantity: 5 } }));
    await create();
    await create({ medicationKey: KEY }, PROVIDER2);
    const lis = keyOf({ medication_name: 'Lisinopril', dosage: '10 mg', form: 'Tablet' });
    await create({ medicationKey: lis }, PROVIDER2);
    const cancelled = (await create()).body.request.id;
    await request(app).post(`/transactions/requests/${cancelled}/cancel`).set(asProvider());
    const res = await request(app).get('/transactions/requests/top?days=30').set(asProvider());
    expect(res.status).toBe(200);
    expect(res.body.topRequested).toEqual([
      { medicationKey: KEY, medicationName: 'Metformin', dose: '500 mg', form: 'Tablet', count: 2 },
      { medicationKey: lis, medicationName: 'Lisinopril', dose: '10 mg', form: 'Tablet', count: 1 },
    ]);
  });
});

describe('notifications inbox', () => {
  test('GET /notifications, /count, POST /:id/read are scoped to the caller', async () => {
    notifDb.tables = {};
    notifDb.seed('notifications', [
      { id: 'n1', clinic_id: TEST_CLINIC_ID, user_id: PROVIDER, kind: 'request_denied', payload: { requestId: 'r' }, read_at: null, created_at: '2026-01-02T00:00:00Z' },
      { id: 'n2', clinic_id: TEST_CLINIC_ID, user_id: PROVIDER, kind: 'request_fulfilled', payload: {}, read_at: '2026-01-01T00:00:00Z', created_at: '2026-01-01T00:00:00Z' },
      { id: 'n3', clinic_id: TEST_CLINIC_ID, user_id: SUPER, kind: 'request_created', payload: {}, read_at: null, created_at: '2026-01-01T00:00:00Z' },
    ]);
    const all = await request(app).get('/notifications').set(asProvider());
    expect(all.status).toBe(200);
    expect(all.body.notifications.map((n: any) => n.id).sort()).toEqual(['n1', 'n2']);
    const unread = await request(app).get('/notifications?unread=1').set(asProvider());
    expect(unread.body.notifications.map((n: any) => n.id)).toEqual(['n1']);
    expect((await request(app).get('/notifications/count').set(asProvider())).body).toEqual({ unread: 1 });
    expect((await request(app).post('/notifications/n3/read').set(asProvider())).status).toBe(404);
    const read = await request(app).post('/notifications/n1/read').set(asProvider());
    expect(read.status).toBe(200);
    expect(read.body.notification.readAt).toEqual(expect.any(String));
    expect((await request(app).get('/notifications/count').set(asProvider())).body).toEqual({ unread: 0 });
    expect((await request(app).get('/notifications')).status).toBe(401);
  });
});
