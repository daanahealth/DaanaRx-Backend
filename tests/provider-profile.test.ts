// Provider accounts: creation requires the three profile fields, /me and
// /users expose the profile, PATCH /auth/providers/:id validates + fires the
// deactivation hook (spec E6).

import request from 'supertest';
import { PROVIDER_CREDENTIALS, parseProviderProfile, parseProviderProfilePatch } from '../lib/provider';
import { buildApp, TEST_CLINIC_ID } from './helpers/app';
import type { FakeSupabase } from './helpers/fake-supabase';
import { setProviderDeactivatedHandler, ProviderDeactivatedContext } from '../services/auth/src/providers/hooks';

jest.mock('../services/auth/src/utils/supabase', () => require('./helpers/mocks').fakeClients());
jest.mock('../services/inventory/src/utils/supabase', () => require('./helpers/mocks').fakeClients());
jest.mock('../services/transaction/src/utils/supabase', () => require('./helpers/mocks').fakeClients());
jest.mock('../services/notification/src/utils/supabase', () => require('./helpers/mocks').fakeClients());

const authDb: FakeSupabase = jest.requireMock('../services/auth/src/utils/supabase').supabaseServer;
const app = buildApp();

const PROVIDER_ID = 'prov-1';
function seedProvider(active = true) {
  authDb.seed('users', [
    { user_id: PROVIDER_ID, username: 'drjones', email: 'jones@example.test', clinic_id: TEST_CLINIC_ID, user_role: 'provider', created_at: 't', updated_at: 't' },
    { user_id: 'emp-1', username: 'emp', email: 'emp@example.test', clinic_id: TEST_CLINIC_ID, user_role: 'employee', created_at: 't', updated_at: 't' },
  ]);
  authDb.seed('provider_profiles', [
    { user_id: PROVIDER_ID, full_name: 'Dr Jones', credential: 'MD', specialty: 'CARDIO', active, created_at: 't', updated_at: 't' },
  ]);
}

beforeEach(() => {
  authDb.tables = {};
  authDb.calls = [];
});

describe('lib/provider — parseProviderProfile', () => {
  test('requires fullName, credential, specialty', () => {
    expect(parseProviderProfile({})).toMatchObject({ ok: false, error: expect.stringMatching(/fullName/) });
    expect(parseProviderProfile({ fullName: 'Dr X' })).toMatchObject({ ok: false, error: expect.stringMatching(/credential/) });
    expect(parseProviderProfile({ fullName: 'Dr X', credential: 'MD' })).toMatchObject({ ok: false, error: expect.stringMatching(/specialty/) });
  });
  test('credential must be one of the enum', () => {
    expect(PROVIDER_CREDENTIALS).toEqual(['MD', 'DO', 'NP', 'PA', 'PharmD', 'Other']);
    expect(parseProviderProfile({ fullName: 'Dr X', credential: 'RN', specialty: 'CARDIO' })).toMatchObject({ ok: false });
  });
  test('specialty must be a classification code (clinic list wins)', () => {
    expect(parseProviderProfile({ fullName: 'Dr X', credential: 'MD', specialty: 'CARDIOLOGY' })).toMatchObject({ ok: false });
    expect(parseProviderProfile({ fullName: 'Dr X', credential: 'MD', specialty: 'CARDIO' })).toEqual({
      ok: true, profile: { fullName: 'Dr X', credential: 'MD', specialty: 'CARDIO' },
    });
    expect(parseProviderProfile({ fullName: 'Dr X', credential: 'MD', specialty: 'CUSTOM' }, ['CUSTOM'])).toMatchObject({ ok: true });
  });
  test('patch: rejects empty and bad active', () => {
    expect(parseProviderProfilePatch({})).toMatchObject({ ok: false });
    expect(parseProviderProfilePatch({ active: 'no' })).toMatchObject({ ok: false });
    expect(parseProviderProfilePatch({ active: false, fullName: ' Dr Y ' })).toEqual({ ok: true, patch: { active: false, fullName: 'Dr Y' } });
  });
});

describe('POST /auth/invite with userRole provider', () => {
  const base = { email: 'new@example.test', username: 'newdoc', userRole: 'provider' };

  test('400 without profile fields — and no user is created', async () => {
    const res = await request(app).post('/auth/invite').set('x-test-role', 'superadmin').send(base);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/fullName/);
    expect(authDb.tables.users ?? []).toHaveLength(0);
    expect(authDb.tables.provider_profiles ?? []).toHaveLength(0);
  });

  test('400 on bad credential / unknown specialty', async () => {
    let res = await request(app).post('/auth/invite').set('x-test-role', 'superadmin')
      .send({ ...base, fullName: 'Dr New', credential: 'RN', specialty: 'CARDIO' });
    expect(res.status).toBe(400);
    res = await request(app).post('/auth/invite').set('x-test-role', 'superadmin')
      .send({ ...base, fullName: 'Dr New', credential: 'NP', specialty: 'NOPE' });
    expect(res.status).toBe(400);
    expect(authDb.tables.users ?? []).toHaveLength(0);
  });

  test('creates user + profile and returns providerProfile', async () => {
    const res = await request(app).post('/auth/invite').set('x-test-role', 'superadmin')
      .send({ ...base, fullName: 'Dr New', credential: 'NP', specialty: 'PSYCH' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ userRole: 'provider', providerProfile: { fullName: 'Dr New', credential: 'NP', specialty: 'PSYCH', active: true } });
    expect(authDb.tables.users).toHaveLength(1);
    expect(authDb.tables.provider_profiles[0]).toMatchObject({ user_id: authDb.tables.users[0].user_id, full_name: 'Dr New', credential: 'NP', specialty: 'PSYCH' });
  });

  test('rejects unknown roles and superadmin creation', async () => {
    for (const userRole of ['owner', 'superadmin']) {
      const res = await request(app).post('/auth/invite').set('x-test-role', 'superadmin').send({ ...base, userRole });
      expect(res.status).toBe(400);
    }
  });

  test('non-superadmins cannot create providers', async () => {
    for (const role of ['admin', 'employee', 'provider']) {
      const res = await request(app).post('/auth/invite').set('x-test-role', role)
        .send({ ...base, fullName: 'Dr New', credential: 'NP', specialty: 'PSYCH' });
      expect(res.status).toBe(403);
    }
  });
});

describe('POST /auth/invitations with userRole provider', () => {
  test('admin cannot invite providers; superadmin needs profile fields', async () => {
    let res = await request(app).post('/auth/invitations').set('x-test-role', 'admin')
      .send({ email: 'p@example.test', userRole: 'provider', fullName: 'Dr P', credential: 'DO', specialty: 'NEURO' });
    expect(res.status).toBe(403);
    res = await request(app).post('/auth/invitations').set('x-test-role', 'superadmin')
      .send({ email: 'p@example.test', userRole: 'provider' });
    expect(res.status).toBe(400);
    res = await request(app).post('/auth/invitations').set('x-test-role', 'superadmin')
      .send({ email: 'p@example.test', userRole: 'provider', fullName: 'Dr P', credential: 'DO', specialty: 'NEURO' });
    expect(res.status).toBe(200);
    expect(authDb.tables.invitations[0]).toMatchObject({ user_role: 'provider', provider_profile: { fullName: 'Dr P', credential: 'DO', specialty: 'NEURO' } });
  });
});

describe('profile exposure', () => {
  test('GET /auth/me includes providerProfile for providers only', async () => {
    seedProvider();
    let res = await request(app).get('/auth/me').set('x-test-role', 'provider').set('x-test-user-id', PROVIDER_ID);
    expect(res.status).toBe(200);
    expect(res.body.providerProfile).toMatchObject({ userId: PROVIDER_ID, fullName: 'Dr Jones', credential: 'MD', specialty: 'CARDIO', active: true });
    res = await request(app).get('/auth/me').set('x-test-role', 'employee');
    expect(res.status).toBe(200);
    expect(res.body.providerProfile).toBeUndefined();
  });

  test('GET /auth/users includes providerProfile (null for non-providers)', async () => {
    seedProvider();
    const res = await request(app).get('/auth/users').set('x-test-role', 'admin');
    expect(res.status).toBe(200);
    const byId = Object.fromEntries(res.body.map((u: any) => [u.userId, u]));
    expect(byId[PROVIDER_ID].providerProfile).toMatchObject({ fullName: 'Dr Jones', credential: 'MD', specialty: 'CARDIO' });
    expect(byId['emp-1'].providerProfile).toBeNull();
  });
});

describe('GET/PATCH /auth/providers/:userId', () => {
  test('GET returns user + profile; 404 for non-providers', async () => {
    seedProvider();
    let res = await request(app).get(`/auth/providers/${PROVIDER_ID}`).set('x-test-role', 'superadmin');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ userId: PROVIDER_ID, userRole: 'provider', providerProfile: { specialty: 'CARDIO' } });
    res = await request(app).get('/auth/providers/emp-1').set('x-test-role', 'superadmin');
    expect(res.status).toBe(404);
  });

  test('PATCH validates and updates fields', async () => {
    seedProvider();
    let res = await request(app).patch(`/auth/providers/${PROVIDER_ID}`).set('x-test-role', 'superadmin').send({ credential: 'RN' });
    expect(res.status).toBe(400);
    res = await request(app).patch(`/auth/providers/${PROVIDER_ID}`).set('x-test-role', 'superadmin').send({ specialty: 'PSYCH', fullName: 'Dr J Jones' });
    expect(res.status).toBe(200);
    expect(res.body.providerProfile).toMatchObject({ specialty: 'PSYCH', fullName: 'Dr J Jones', active: true });
    expect(res.body.deactivation).toBeUndefined();
  });

  test('PATCH active=false fires onProviderDeactivated once, with the actor', async () => {
    seedProvider();
    const calls: ProviderDeactivatedContext[] = [];
    setProviderDeactivatedHandler(async (ctx) => { calls.push(ctx); return { cancelledRequests: 2, returnedUnits: 3 }; });

    let res = await request(app).patch(`/auth/providers/${PROVIDER_ID}`).set('x-test-role', 'superadmin').send({ active: false });
    expect(res.status).toBe(200);
    expect(res.body.providerProfile.active).toBe(false);
    expect(res.body.deactivation).toEqual({ cancelledRequests: 2, returnedUnits: 3 });
    expect(calls).toEqual([{ userId: PROVIDER_ID, clinicId: TEST_CLINIC_ID, actorId: 'user-superadmin' }]);

    // Already inactive: no second hook call.
    res = await request(app).patch(`/auth/providers/${PROVIDER_ID}`).set('x-test-role', 'superadmin').send({ active: false });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
  });

  test('admins and providers get 403', async () => {
    seedProvider();
    for (const role of ['admin', 'employee', 'provider']) {
      const res = await request(app).patch(`/auth/providers/${PROVIDER_ID}`).set('x-test-role', role).send({ active: false });
      expect(res.status).toBe(403);
    }
  });
});
