// Clinic flags: schema defaults + validation (lib/flags.ts) and the
// GET/PATCH /inventory/settings/flags routes against an in-memory supabase.

import request from 'supertest';
import { DEFAULT_FLAGS, FLAG_KEYS, mergeFlags, parseFlagsPatch, resolveFlags } from '../lib/flags';
import { buildApp, TEST_CLINIC_ID } from './helpers/app';
import type { FakeSupabase } from './helpers/fake-supabase';

jest.mock('../services/auth/src/utils/supabase', () => require('./helpers/mocks').fakeClients());
jest.mock('../services/inventory/src/utils/supabase', () => require('./helpers/mocks').fakeClients());
jest.mock('../services/transaction/src/utils/supabase', () => require('./helpers/mocks').fakeClients());
jest.mock('../services/notification/src/utils/supabase', () => require('./helpers/mocks').fakeClients());

const inventoryDb: FakeSupabase = jest.requireMock('../services/inventory/src/utils/supabase').supabaseServer;
const app = buildApp();

beforeEach(() => {
  inventoryDb.tables = {};
  inventoryDb.calls = [];
});

describe('lib/flags — defaults', () => {
  test('every flag is off / neutral by default', () => {
    expect(DEFAULT_FLAGS).toEqual({
      provider_requests_enabled: false,
      patient_ref_enabled: false,
      attestation_mode: 'none',
      request_ttl: 'end_of_day',
      timezone: 'America/New_York',
    });
    expect(FLAG_KEYS).toHaveLength(5);
  });

  test('resolveFlags fills missing keys and survives garbage', () => {
    expect(resolveFlags(undefined)).toEqual(DEFAULT_FLAGS);
    expect(resolveFlags(null)).toEqual(DEFAULT_FLAGS);
    expect(resolveFlags({ provider_requests_enabled: true })).toEqual({ ...DEFAULT_FLAGS, provider_requests_enabled: true });
    expect(resolveFlags({ provider_requests_enabled: 'yes' })).toEqual(DEFAULT_FLAGS);
    expect(resolveFlags('nonsense')).toEqual(DEFAULT_FLAGS);
  });
});

describe('lib/flags — parseFlagsPatch validation', () => {
  test('accepts a well-typed partial patch', () => {
    const r = parseFlagsPatch({ provider_requests_enabled: true, request_ttl: 4, attestation_mode: 'checkbox' });
    expect(r).toEqual({ ok: true, flags: { provider_requests_enabled: true, request_ttl: 4, attestation_mode: 'checkbox' } });
  });
  test.each([
    [{ nope: true }, /Unknown flag "nope"/],
    [{ provider_requests_enabled: 'true' }, /must be a boolean/],
    [{ patient_ref_enabled: 1 }, /must be a boolean/],
    [{ attestation_mode: 'video' }, /attestation_mode must be one of/],
    [{ request_ttl: 0 }, /request_ttl/],
    [{ request_ttl: 1.5 }, /request_ttl/],
    [{ request_ttl: 999 }, /request_ttl/],
    [{ request_ttl: 'tomorrow' }, /request_ttl/],
    [[], /JSON object/],
    [null, /JSON object/],
  ])('rejects %j', (input, message) => {
    const r = parseFlagsPatch(input);
    expect(r.ok).toBe(false);
    if (r.ok === false) expect(r.error).toMatch(message);
  });
  test('mergeFlags overlays the patch on the current set', () => {
    expect(mergeFlags({ ...DEFAULT_FLAGS }, { patient_ref_enabled: true })).toEqual({ ...DEFAULT_FLAGS, patient_ref_enabled: true });
  });
});

describe('GET /inventory/settings/flags', () => {
  test('returns defaults when the clinic has no settings row', async () => {
    const res = await request(app).get('/inventory/settings/flags').set('x-test-role', 'employee');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ flags: DEFAULT_FLAGS });
  });

  test('is readable by a provider (the UI needs them)', async () => {
    inventoryDb.seed('clinic_settings', [{ clinic_id: TEST_CLINIC_ID, flags: { provider_requests_enabled: true } }]);
    const res = await request(app).get('/inventory/settings/flags').set('x-test-role', 'provider');
    expect(res.status).toBe(200);
    expect(res.body.flags).toEqual({ ...DEFAULT_FLAGS, provider_requests_enabled: true });
  });

  test('requires auth', async () => {
    const res = await request(app).get('/inventory/settings/flags');
    expect(res.status).toBe(401);
  });
});

describe('PATCH /inventory/settings/flags', () => {
  test('superadmin can set flags; result is merged with defaults and persisted', async () => {
    const res = await request(app)
      .patch('/inventory/settings/flags')
      .set('x-test-role', 'superadmin')
      .send({ provider_requests_enabled: true, request_ttl: 12 });
    expect(res.status).toBe(200);
    expect(res.body.flags).toEqual({ ...DEFAULT_FLAGS, provider_requests_enabled: true, request_ttl: 12 });
    expect(inventoryDb.tables.clinic_settings).toHaveLength(1);
    expect(inventoryDb.tables.clinic_settings[0]).toMatchObject({
      clinic_id: TEST_CLINIC_ID,
      flags: { ...DEFAULT_FLAGS, provider_requests_enabled: true, request_ttl: 12 },
    });
  });

  test('a second PATCH keeps previously set flags', async () => {
    inventoryDb.seed('clinic_settings', [{ clinic_id: TEST_CLINIC_ID, flags: { provider_requests_enabled: true } }]);
    const res = await request(app)
      .patch('/inventory/settings/flags')
      .set('x-test-role', 'superadmin')
      .send({ patient_ref_enabled: true });
    expect(res.status).toBe(200);
    expect(res.body.flags).toEqual({ ...DEFAULT_FLAGS, provider_requests_enabled: true, patient_ref_enabled: true });
  });

  test('rejects unknown keys and bad types with 400 and writes nothing', async () => {
    for (const body of [{ bogus: 1 }, { attestation_mode: 'video' }, { request_ttl: -1 }]) {
      const res = await request(app).patch('/inventory/settings/flags').set('x-test-role', 'superadmin').send(body);
      expect(res.status).toBe(400);
    }
    expect(inventoryDb.tables.clinic_settings ?? []).toHaveLength(0);
  });

  test.each(['admin', 'employee', 'provider'])('%s gets 403', async (role) => {
    const res = await request(app).patch('/inventory/settings/flags').set('x-test-role', role).send({ provider_requests_enabled: true });
    expect(res.status).toBe(403);
  });
});
