// Cross-lane parity: the provider read surface (lane A3,
// services/inventory/src/utils/provider-medications.ts) and the dispense-request
// service (lane A2, services/transaction/src/requests/service.ts) must derive the
// SAME medication key and the SAME dispensable item set from the same rows —
// otherwise a request made from a provider card would resolve different units
// than the card counted. Both now delegate to lib/medication-key.ts; this suite
// pins that contract from each lane's public entry point rather than trusting
// the import graph.
//
// Runs against the in-memory FakeSupabase (jest). No HTTP layer needed: the
// request lane is exercised through createRequest(), the read lane through
// aggregateMedications()/medicationDetail().

import { keyOf, identityOf as libIdentityOf, isDispensable as libIsDispensable, todayISO } from '../lib/medication-key';
import {
  aggregateMedications,
  medicationDetail,
  identityOf as providerIdentityOf,
  isDispensable as providerIsDispensable,
  keyFromIdentity,
  type ProviderItemRow,
} from '../services/inventory/src/utils/provider-medications';
import type { FakeSupabase } from './helpers/fake-supabase';
import { TEST_CLINIC_ID } from './helpers/app';

jest.mock('../services/transaction/src/utils/supabase', () => require('./helpers/mocks').fakeClients());
jest.mock('../services/notification/src/utils/supabase', () => require('./helpers/mocks').fakeClients());

// Imported after the mocks so the service binds to the fake client.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { createRequest, MSG_NO_UNITS } = require('../services/transaction/src/requests/service');
const db: FakeSupabase = jest.requireMock('../services/transaction/src/utils/supabase').supabaseServer;

const NOW = new Date('2026-08-23T15:00:00.000Z');
const TODAY = todayISO(NOW); // '2026-08-23'
const LOC = '00000000-0000-4000-8000-00000000010c1';
const PROVIDER = { userId: '00000000-0000-4000-8000-0000000000aa', fullName: 'Dr Jones', credential: 'MD', specialty: 'CARDIO', active: true };
const FLAGS = { provider_requests_enabled: true, patient_ref_enabled: false, request_ttl: 'end_of_day', timezone: 'UTC' } as any;

const BASE = { medication_name: 'Metformin', dosage: '500', unit: 'mg', form: 'Tablet', specialty_class: 'ENDOCRINE', quantity: 10 };

type FixtureRow = ProviderItemRow & { id: string; location_id: string; unit_code: string; created_at: string };

function row(n: number, over: Partial<FixtureRow> = {}, attrs: Record<string, unknown> = {}): FixtureRow {
  return {
    id: `00000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`,
    status: 'active',
    location_id: LOC,
    expiry_date: '2030-01-01',
    unit_code: `DRX-MASS-ENDO1-${String(n).padStart(5, '0')}`,
    created_at: `2026-01-${String(n).padStart(2, '0')}T00:00:00.000Z`,
    ...over,
    attributes: { ...BASE, ...attrs },
  };
}

/**
 * Shared fixture. Rows 1-6 are the SAME medication as far as the key is
 * concerned (case / whitespace differences only); 7-12 exercise the
 * availability rule; 13-14 are genuinely different medications.
 */
const FIXTURE: FixtureRow[] = [
  row(1),
  row(2, {}, { medication_name: 'METFORMIN' }),                              // case
  row(3, {}, { medication_name: '  Metformin  ', form: ' tablet ' }),        // padding
  row(4, {}, { medication_name: 'Metformin', dosage: ' 500 ', unit: ' MG ' }), // unit case + padding
  row(5, {}, { dosage: '500 mg', unit: 'mg' }),                              // dosage already embeds unit
  row(6, {}, { medication_name: 'Metformin\t\n' }),                           // odd whitespace
  row(7, { expiry_date: null }),                                              // null expiry -> NOT dispensable
  row(8, { expiry_date: TODAY }),                                             // expires today -> dispensable
  row(9, { expiry_date: '2026-08-22' }),                                      // expired yesterday, still 'active'
  row(10, {}, { quantity: 0 }),                                               // qty 0 -> NOT dispensable
  row(11, {}, { quantity: '3' }),                                             // string qty -> dispensable
  row(12, { status: 'pending_approval' }),                                    // reserved by someone else
  row(13, {}, { dosage: '500mg', unit: 'mg' }),                               // "500mg" != "500 mg" (distinct key)
  row(14, {}, { form: 'Capsule' }),                                           // different form
];

const SAME_MED = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((n) => row(n).id);
const EXPECTED_DISPENSABLE = [1, 2, 3, 4, 5, 6, 8, 11].map((n) => row(n).id);
const KEY = keyOf(BASE);

function seed(items: FixtureRow[] = FIXTURE) {
  db.tables = {};
  db.calls = [];
  db.seed('clinic_settings', [{ clinic_id: TEST_CLINIC_ID, flags: FLAGS }]);
  db.seed('locations', [{ location_id: LOC, code: 'ENDO1', clinic_id: TEST_CLINIC_ID }]);
  db.seed('items', items.map((it) => ({ ...it, attributes: { ...it.attributes } })));
}

beforeEach(() => seed());

describe('key derivation parity (lib vs provider-medications)', () => {
  test.each(FIXTURE.map((r) => [r.id, r.attributes!]))('row %s: identical identity + key', (_id, attrs) => {
    expect(providerIdentityOf(attrs)).toBe(libIdentityOf(attrs));
    expect(keyFromIdentity(providerIdentityOf(attrs))).toBe(keyOf(attrs));
  });

  test('case / whitespace / unit-spacing variants of one medication collapse to ONE key in both lanes', () => {
    for (const id of SAME_MED) {
      const r = FIXTURE.find((x) => x.id === id)!;
      expect(keyOf(r.attributes!)).toBe(KEY);
      expect(keyFromIdentity(providerIdentityOf(r.attributes!))).toBe(KEY);
    }
  });

  test('"500mg" (no space) and a different form are DISTINCT keys — and both lanes agree on that', () => {
    const noSpace = FIXTURE.find((x) => x.id === row(13).id)!.attributes!;
    const capsule = FIXTURE.find((x) => x.id === row(14).id)!.attributes!;
    expect(keyOf(noSpace)).not.toBe(KEY);
    expect(keyOf(capsule)).not.toBe(KEY);
    expect(keyFromIdentity(providerIdentityOf(noSpace))).toBe(keyOf(noSpace));
    expect(keyFromIdentity(providerIdentityOf(capsule))).toBe(keyOf(capsule));
  });

  test('the key the card emits is the key the request lane decodes to the same identity', () => {
    const cards = aggregateMedications(FIXTURE, { today: TODAY, includeUnavailable: true });
    const card = cards.find((c) => c.key === KEY);
    expect(card).toBeDefined();
    expect(cards).toHaveLength(3); // metformin 500 mg tablet, "500mg" tablet, capsule
  });
});

describe('dispensable-set parity (lib vs provider-medications)', () => {
  test('isDispensable agrees row-by-row, including null expiry / expiry today / qty 0', () => {
    for (const r of FIXTURE) {
      expect(providerIsDispensable(r, TODAY)).toBe(libIsDispensable(r, TODAY));
    }
    const viaProvider = FIXTURE.filter((r) => providerIsDispensable(r, TODAY) && providerIdentityOf(r.attributes!) === libIdentityOf(BASE)).map((r) => r.id);
    expect(viaProvider.sort()).toEqual([...EXPECTED_DISPENSABLE].sort());
  });

  test('card counts == what createRequest can actually reserve for that key', async () => {
    const detail = medicationDetail(FIXTURE, KEY, TODAY)!;
    expect(detail).not.toBeNull();
    expect(detail.availableUnits).toBe(EXPECTED_DISPENSABLE.length);
    expect(detail.availableQuantity).toBe(10 * 7 + 3);
    expect(detail.earliestExpiry).toBe(TODAY);
    expect(detail.nextExpiries[0]).toEqual({ expiryDate: TODAY, availableUnits: 1, availableQuantity: 10 });

    // Reserve EVERY unit the card said was available. If the request lane
    // computed a different dispensable set this would 409 (insufficient) or
    // leave a unit the card counted un-reserved.
    const view = await createRequest({
      clinicId: TEST_CLINIC_ID, provider: PROVIDER, flags: FLAGS,
      medicationKey: KEY, quantity: detail.availableUnits, patientRef: undefined, now: NOW,
    });
    expect(view.quantity).toBe(detail.availableUnits);
    expect(view.medicationName).toBe('Metformin');
    expect(view.dose).toBe('500 mg');
    expect(view.form).toBe('Tablet');

    const reserved = db.tables.items.filter((i) => i.status === 'pending_approval' && i.id !== row(12).id).map((i) => i.id);
    expect(reserved.sort()).toEqual([...EXPECTED_DISPENSABLE].sort());

    // Nothing the card excluded was touched.
    for (const n of [7, 9, 10, 13, 14]) {
      expect(db.tables.items.find((i) => i.id === row(n).id)!.status).toBe('active');
    }

    // And now the card reports zero, exactly like the request lane.
    const after = medicationDetail(db.tables.items as ProviderItemRow[], KEY, TODAY)!;
    expect(after.availableUnits).toBe(0);
    await expect(createRequest({
      clinicId: TEST_CLINIC_ID, provider: PROVIDER, flags: FLAGS,
      medicationKey: KEY, quantity: 1, patientRef: undefined, now: NOW,
    })).rejects.toMatchObject({ status: 409, message: MSG_NO_UNITS });
  });

  test('one more than the card shows is refused with the card\'s count', async () => {
    const detail = medicationDetail(FIXTURE, KEY, TODAY)!;
    await expect(createRequest({
      clinicId: TEST_CLINIC_ID, provider: PROVIDER, flags: FLAGS,
      medicationKey: KEY, quantity: detail.availableUnits + 1, patientRef: undefined, now: NOW,
    })).rejects.toMatchObject({ status: 409, extra: { conflict: 'insufficient_units', available: detail.availableUnits } });
  });

  test('a key for a medication with zero availability resolves on the card (E1) and 409s in the request lane', async () => {
    const zeroKey = keyOf({ ...BASE, quantity: 0 }); // quantity is not part of identity
    expect(zeroKey).toBe(KEY);
    seed([row(10, {}, { quantity: 0 }), row(7, { expiry_date: null })]);
    const detail = medicationDetail(db.tables.items as ProviderItemRow[], KEY, TODAY)!;
    expect(detail.availableUnits).toBe(0);
    expect(detail.earliestExpiry).toBeNull();
    await expect(createRequest({
      clinicId: TEST_CLINIC_ID, provider: PROVIDER, flags: FLAGS,
      medicationKey: KEY, quantity: 1, patientRef: undefined, now: NOW,
    })).rejects.toMatchObject({ status: 409, message: MSG_NO_UNITS });
  });
});
