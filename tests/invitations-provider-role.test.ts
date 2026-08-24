// POST /auth/invitations accepts userRole 'provider' end-to-end at the route
// layer: the request is validated, the persisted invitation row carries
// user_role = 'provider' + the profile, and the response echoes it. (The live
// DB additionally needs migrations/007_invitations_provider_role.sql, which
// widens the invitations.user_role CHECK constraint — the fake client here
// does not enforce constraints, so this guards the application layer only.)

import request from 'supertest';
import { buildApp, TEST_CLINIC_ID } from './helpers/app';
import type { FakeSupabase } from './helpers/fake-supabase';

jest.mock('../services/auth/src/utils/supabase', () => require('./helpers/mocks').fakeClients());
jest.mock('../services/inventory/src/utils/supabase', () => require('./helpers/mocks').fakeClients());
jest.mock('../services/transaction/src/utils/supabase', () => require('./helpers/mocks').fakeClients());
jest.mock('../services/notification/src/utils/supabase', () => require('./helpers/mocks').fakeClients());

const authDb: FakeSupabase = jest.requireMock('../services/auth/src/utils/supabase').supabaseServer;
const app = buildApp();

const PROVIDER_INVITE = {
  email: 'newdoc@example.test', userRole: 'provider',
  fullName: 'Dr New', credential: 'NP', specialty: 'CARDIO',
};

beforeEach(() => {
  authDb.tables = {};
  authDb.calls = [];
});

describe('POST /auth/invitations — role provider', () => {
  test('every documented role is accepted; unknown roles are 400', async () => {
    for (const userRole of ['admin', 'employee']) {
      const res = await request(app).post('/auth/invitations').set('x-test-role', 'superadmin')
        .send({ email: `${userRole}@example.test`, userRole });
      expect(res.status).toBe(200);
      expect(res.body.userRole).toBe(userRole);
    }
    const res = await request(app).post('/auth/invitations').set('x-test-role', 'superadmin')
      .send({ email: 'x@example.test', userRole: 'superadmin' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/admin, employee or provider/);
  });

  test('superadmin can invite a provider; the row is stored with user_role provider', async () => {
    const res = await request(app).post('/auth/invitations').set('x-test-role', 'superadmin').send(PROVIDER_INVITE);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      email: PROVIDER_INVITE.email, clinicId: TEST_CLINIC_ID, userRole: 'provider', status: 'invited',
      providerProfile: { fullName: 'Dr New', credential: 'NP', specialty: 'CARDIO' },
    });
    expect(authDb.tables.invitations).toHaveLength(1);
    expect(authDb.tables.invitations[0]).toMatchObject({
      clinic_id: TEST_CLINIC_ID, invited_by: 'user-superadmin', user_role: 'provider', status: 'invited',
      provider_profile: { fullName: 'Dr New', credential: 'NP', specialty: 'CARDIO' },
    });
  });

  test('re-inviting the same email upgrades the pending invitation to provider', async () => {
    await request(app).post('/auth/invitations').set('x-test-role', 'superadmin')
      .send({ email: PROVIDER_INVITE.email, userRole: 'employee' });
    expect(authDb.tables.invitations[0]).toMatchObject({ user_role: 'employee', provider_profile: null });

    const res = await request(app).post('/auth/invitations').set('x-test-role', 'superadmin').send(PROVIDER_INVITE);
    expect(res.status).toBe(200);
    expect(authDb.tables.invitations).toHaveLength(1);
    expect(authDb.tables.invitations[0]).toMatchObject({ user_role: 'provider', provider_profile: { specialty: 'CARDIO' } });
  });

  test('provider invitations require a superadmin and a complete profile', async () => {
    let res = await request(app).post('/auth/invitations').set('x-test-role', 'admin').send(PROVIDER_INVITE);
    expect(res.status).toBe(403);
    res = await request(app).post('/auth/invitations').set('x-test-role', 'superadmin')
      .send({ email: PROVIDER_INVITE.email, userRole: 'provider', fullName: 'Dr New' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/credential/);
    expect(authDb.tables.invitations ?? []).toHaveLength(0);
  });
});
