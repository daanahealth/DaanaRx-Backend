// Provider read-only surface — spec test T2 + grouping / E1 / shape checks.
//
// Exercises the pure aggregation module the route delegates to
// (src/utils/provider-medications.ts). The route itself only adds supabase
// fetching + pagination, so this covers the visibility rule end to end.
//
// Run:
//   npm run test:provider
//   (node --require ts-node/register --test services/inventory/src/routes/__tests__/provider.test.ts)

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  aggregateMedications,
  medicationDetail,
  sortCards,
  sanitizeSearchTerm,
  matchesSearch,
  isDispensable,
  keyFromIdentity,
  identityOf,
  type ProviderItemRow,
} from '../../utils/provider-medications';

const TODAY = '2026-08-23';

function item(
  over: Partial<ProviderItemRow> & { attributes?: Record<string, unknown> } = {},
): ProviderItemRow {
  const { attributes, ...rest } = over;
  return {
    status: 'active',
    expiry_date: '2027-01-15',
    created_at: '2026-06-01T00:00:00Z',
    ...rest,
    attributes: {
      medication_name: 'Metformin',
      dosage: '500',
      unit: 'mg',
      form: 'Tablet',
      specialty_class: 'ENDOCRINE',
      quantity: 10,
      ...(attributes ?? {}),
    },
  };
}

// Fields that must never appear anywhere in a provider response.
const FORBIDDEN_KEYS = ['id', 'item_id', 'itemId', 'unit_code', 'unitCode', 'code', 'location', 'location_id', 'locationId', 'bin'];

function assertNoItemIdentifiers(value: unknown, path = '$'): void {
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertNoItemIdentifiers(v, `${path}[${i}]`));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      assert.ok(!FORBIDDEN_KEYS.includes(k), `forbidden field "${k}" at ${path}`);
      assertNoItemIdentifiers(v, `${path}.${k}`);
    }
  }
}

// ---------------------------------------------------------------------------
// T2: non-dispensable fixtures produce zero visibility on the home list
// ---------------------------------------------------------------------------

test('T2: expired / zero-qty / in_cart / pending_approval / checked_out / removed / no-expiry are invisible', () => {
  const rows: ProviderItemRow[] = [
    item({ expiry_date: '2026-08-22' }), // expired yesterday, status still active
    item({ expiry_date: '2020-01-01', status: 'expired' }),
    item({ attributes: { quantity: 0 } }),
    item({ attributes: { quantity: -3 } }),
    item({ status: 'in_cart' }),
    item({ status: 'pending_approval' }),
    item({ status: 'checked_out' }),
    item({ status: 'removed' }),
    item({ expiry_date: null }),
  ];
  for (const r of rows) assert.equal(isDispensable(r, TODAY), false, JSON.stringify(r));
  const cards = aggregateMedications(rows, { today: TODAY, includeUnavailable: false });
  assert.deepEqual(cards, []);
});

test('T2: item expiring today is still dispensable; tomorrow-expired is not', () => {
  assert.equal(isDispensable(item({ expiry_date: TODAY }), TODAY), true);
  assert.equal(isDispensable(item({ expiry_date: '2026-08-22' }), TODAY), false);
});

test('T2: reserved stock does not leak into counts of an otherwise available medication', () => {
  const rows = [
    item({ attributes: { quantity: 4 } }),
    item({ status: 'in_cart', attributes: { quantity: 100 } }),
    item({ status: 'pending_approval', attributes: { quantity: 100 } }),
    item({ expiry_date: '2026-01-01', attributes: { quantity: 100 } }),
  ];
  const [card] = aggregateMedications(rows, { today: TODAY, includeUnavailable: false });
  assert.equal(card.availableUnits, 1);
  assert.equal(card.availableQuantity, 4);
});

// ---------------------------------------------------------------------------
// Grouping / aggregation
// ---------------------------------------------------------------------------

test('groups by normalized (name, dose, form) and sums quantities; earliestExpiry is FEFO', () => {
  const rows = [
    item({ expiry_date: '2027-03-01', attributes: { quantity: 5 } }),
    item({ expiry_date: '2026-12-01', attributes: { medication_name: '  metformin ', quantity: 7 } }),
    item({ expiry_date: '2028-01-01', attributes: { dosage: '500 mg', unit: 'mg', quantity: 1 } }), // dosage embeds unit
    item({ attributes: { dosage: '1000', quantity: 2 } }), // different dose -> separate group
    item({ attributes: { form: 'Capsule', quantity: 3 } }), // different form -> separate group
  ];
  const cards = sortCards(aggregateMedications(rows, { today: TODAY, includeUnavailable: false }), 'quantity');
  assert.equal(cards.length, 3);
  const main = cards[0];
  assert.equal(main.medicationName, 'Metformin');
  assert.equal(main.dose, '500 mg');
  assert.equal(main.form, 'Tablet');
  assert.equal(main.specialtyClass, 'ENDOCRINE');
  assert.equal(main.availableUnits, 3);
  assert.equal(main.availableQuantity, 13);
  assert.equal(main.earliestExpiry, '2026-12-01');
  assert.equal(main.key, keyFromIdentity(identityOf(rows[0].attributes!)));
  assert.deepEqual(
    cards.map((c) => c.availableQuantity),
    [13, 3, 2],
  );
});

test('sort=name and sort=expiry', () => {
  const rows = [
    item({ expiry_date: '2027-06-01', attributes: { medication_name: 'Zolpidem', quantity: 9 } }),
    item({ expiry_date: '2026-09-01', attributes: { medication_name: 'Amlodipine', quantity: 1 } }),
    item({ expiry_date: '2027-01-01', attributes: { medication_name: 'Lisinopril', quantity: 5 } }),
  ];
  const cards = aggregateMedications(rows, { today: TODAY, includeUnavailable: false });
  assert.deepEqual(sortCards(cards, 'name').map((c) => c.medicationName), ['Amlodipine', 'Lisinopril', 'Zolpidem']);
  assert.deepEqual(sortCards(cards, 'expiry').map((c) => c.medicationName), ['Amlodipine', 'Lisinopril', 'Zolpidem']);
  assert.deepEqual(sortCards(cards, 'quantity').map((c) => c.medicationName), ['Zolpidem', 'Lisinopril', 'Amlodipine']);
});

test('specialty filter is case-insensitive on attributes.specialty_class', () => {
  const rows = [item(), item({ attributes: { medication_name: 'Lisinopril', specialty_class: 'CARDIO' } })];
  const cards = aggregateMedications(rows, { today: TODAY, specialty: 'cardio', includeUnavailable: false });
  assert.deepEqual(cards.map((c) => c.medicationName), ['Lisinopril']);
});

// ---------------------------------------------------------------------------
// E1: search shows zero-available medications, home list does not
// ---------------------------------------------------------------------------

test('E1: search mode keeps medications with zero availability, flagged availableUnits: 0', () => {
  const rows = [
    item({ status: 'checked_out', attributes: { medication_name: 'Atorvastatin', quantity: 30 } }),
    item({ expiry_date: '2025-01-01', attributes: { medication_name: 'Atorvastatin', quantity: 30 } }),
  ];
  const search = aggregateMedications(rows, { today: TODAY, includeUnavailable: true });
  assert.equal(search.length, 1);
  assert.equal(search[0].medicationName, 'Atorvastatin');
  assert.equal(search[0].availableUnits, 0);
  assert.equal(search[0].availableQuantity, 0);
  assert.equal(search[0].earliestExpiry, null);

  const home = aggregateMedications(rows, { today: TODAY, includeUnavailable: false });
  assert.deepEqual(home, []);
});

test('search term semantics: 2+ chars, case-insensitive, PostgREST-unsafe chars stripped', () => {
  assert.equal(sanitizeSearchTerm(undefined), null);
  assert.equal(sanitizeSearchTerm(' m '), null);
  assert.equal(sanitizeSearchTerm('me'), 'me');
  assert.equal(sanitizeSearchTerm('met(f),*'), 'met f');
  assert.equal(matchesSearch(item().attributes, 'METF'), true);
  assert.equal(matchesSearch(item().attributes, 'tablet'), true);
  assert.equal(matchesSearch(item().attributes, 'endo'), true);
  assert.equal(matchesSearch(item().attributes, 'xyz'), false);
});

// ---------------------------------------------------------------------------
// Detail: nextExpiries (top 3 FEFO, dispensable only)
// ---------------------------------------------------------------------------

test('detail returns top 3 FEFO expiries from dispensable items only, and 404s an unknown key', () => {
  const rows = [
    item({ expiry_date: '2027-05-01', attributes: { quantity: 1 } }),
    item({ expiry_date: '2026-10-01', attributes: { quantity: 2 } }),
    item({ expiry_date: '2026-10-01', attributes: { quantity: 3 } }),
    item({ expiry_date: '2027-01-01', attributes: { quantity: 4 } }),
    item({ expiry_date: '2028-01-01', attributes: { quantity: 5 } }),
    item({ expiry_date: '2026-01-01', attributes: { quantity: 99 } }), // expired -> excluded
    item({ expiry_date: '2026-09-01', status: 'in_cart', attributes: { quantity: 99 } }), // reserved -> excluded
  ];
  const key = keyFromIdentity(identityOf(rows[0].attributes!));
  const d = medicationDetail(rows, key, TODAY);
  assert.ok(d);
  assert.equal(d.availableUnits, 5);
  assert.equal(d.availableQuantity, 15);
  assert.equal(d.earliestExpiry, '2026-10-01');
  assert.deepEqual(d.nextExpiries, [
    { expiryDate: '2026-10-01', availableUnits: 2, availableQuantity: 5 },
    { expiryDate: '2027-01-01', availableUnits: 1, availableQuantity: 4 },
    { expiryDate: '2027-05-01', availableUnits: 1, availableQuantity: 1 },
  ]);
  assert.equal(medicationDetail(rows, 'not-a-real-key!!', TODAY), null);
  assert.equal(medicationDetail(rows, keyFromIdentity('nope|x|y'), TODAY), null);
});

// ---------------------------------------------------------------------------
// Shape: no location / code / id anywhere
// ---------------------------------------------------------------------------

test('responses contain no item ids, codes, locations, or bins', () => {
  const rows = [item(), item({ expiry_date: '2026-11-01' }), item({ status: 'in_cart' })];
  const cards = aggregateMedications(rows, { today: TODAY, includeUnavailable: true });
  assertNoItemIdentifiers({ medications: cards, total: cards.length });
  const d = medicationDetail(rows, cards[0].key, TODAY);
  assertNoItemIdentifiers({ medication: d });
  assertNoItemIdentifiers({ specialty: 'ENDOCRINE', available: cards, topRequested: [] });
  assert.deepEqual(Object.keys(cards[0]).sort(), [
    'availableQuantity',
    'availableUnits',
    'dose',
    'earliestExpiry',
    'form',
    'key',
    'medicationName',
    'specialtyClass',
  ]);
  // Dates are ISO (frontend renders MM/DD/YYYY, spec B3).
  assert.match(cards[0].earliestExpiry!, /^\d{4}-\d{2}-\d{2}$/);
});

test('route source never selects id / unit_code / location columns from items', () => {
  const fs = require('fs') as typeof import('fs');
  const path = require('path') as typeof import('path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'provider.ts'), 'utf8');
  const m = src.match(/const ITEM_COLUMNS = '([^']+)'/);
  assert.ok(m, 'ITEM_COLUMNS constant present');
  const cols = m![1].split(',').map((s) => s.trim());
  assert.deepEqual(cols, ['status', 'expiry_date', 'created_at', 'attributes']);
});
