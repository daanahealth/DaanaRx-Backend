// Spec test T1: a `provider` token is rejected with 403 on EVERY mutating
// route across all four services — and rejected BEFORE the handler touches
// the database (so it can never be a 500 from a half-executed mutation).
//
// Every supabase client below is a Proxy that throws on any property access.
// A provider request that returns 403 therefore proves the deny happened in
// middleware. For contrast, the same routes with an `employee` token must NOT
// return 403 (deny-list, not allow-list — PR #10's rationale): they reach the
// handler, hit the throwing DB, and surface a 4xx/5xx from the handler's own
// catch block. Anonymous requests get 401.

import request from 'supertest';
import { buildApp } from './helpers/app';

jest.mock('../services/auth/src/utils/supabase', () => require('./helpers/mocks').throwingClients());
jest.mock('../services/inventory/src/utils/supabase', () => require('./helpers/mocks').throwingClients());
jest.mock('../services/transaction/src/utils/supabase', () => require('./helpers/mocks').throwingClients());
jest.mock('../services/notification/src/utils/supabase', () => require('./helpers/mocks').throwingClients());

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
interface Route { method: Method; path: string; body?: Record<string, unknown>; note?: string }

const ID = '11111111-1111-4111-8111-111111111111';

/** The full mutation matrix. Keep in sync with the PR body table. */
export const MUTATING_ROUTES: Route[] = [
  // ---- inventory ----
  { method: 'post', path: '/inventory/items', body: {} },
  { method: 'patch', path: `/inventory/items/${ID}`, body: {} },
  { method: 'post', path: `/inventory/items/${ID}/remove`, body: {} },
  { method: 'post', path: '/inventory/units', body: {} },
  { method: 'put', path: `/inventory/units/${ID}`, body: {} },
  { method: 'post', path: '/inventory/units/batch', body: {} },
  { method: 'post', path: '/inventory/lots', body: {} },
  { method: 'post', path: '/inventory/locations', body: {} },
  { method: 'put', path: `/inventory/locations/${ID}`, body: {} },
  { method: 'delete', path: `/inventory/locations/${ID}` },
  { method: 'patch', path: '/inventory/settings/classification', body: { entries: [] } },
  { method: 'patch', path: '/inventory/settings/flags', body: {} },
  // ---- transaction: carts ----
  { method: 'get', path: '/transactions/carts/current', note: 'auto-creates a cart row' },
  { method: 'post', path: '/transactions/carts', body: {} },
  { method: 'post', path: '/transactions/carts/current/items', body: {} },
  { method: 'post', path: `/transactions/carts/${ID}/items`, body: {} },
  { method: 'delete', path: `/transactions/carts/${ID}/items/${ID}` },
  { method: 'post', path: `/transactions/carts/${ID}/submit`, body: {} },
  { method: 'post', path: `/transactions/carts/${ID}/approve`, body: {} },
  { method: 'post', path: `/transactions/carts/${ID}/reject`, body: {} },
  { method: 'post', path: '/transactions/carts/expire-stale', body: {} },
  // ---- transaction: checkout ----
  { method: 'post', path: '/transactions/checkout', body: {} },
  { method: 'post', path: '/transactions/checkout/fefo', body: {} },
  { method: 'post', path: '/transactions/checkout/batch', body: {} },
  { method: 'put', path: `/transactions/${ID}`, body: {} },
  // ---- transaction: dispense-request queue (superadmin side) ----
  { method: 'get', path: '/transactions/requests', note: 'queue exposes unit codes + locations' },
  { method: 'get', path: '/transactions/requests/count' },
  { method: 'post', path: `/transactions/requests/${ID}/fulfill`, body: {} },
  { method: 'post', path: `/transactions/requests/${ID}/deny`, body: { reason: 'x' } },
  { method: 'post', path: `/transactions/requests/${ID}/return`, body: { reason: 'x' } },
  { method: 'post', path: '/transactions/requests/return-unit', body: { itemId: ID, reason: 'x' } },
  { method: 'post', path: '/transactions/requests/expire', body: {} },
  // ---- auth: clinic / users / invites ----
  { method: 'post', path: '/auth/clinic', body: {} },
  { method: 'put', path: '/auth/clinic', body: {} },
  { method: 'delete', path: `/auth/clinic/${ID}` },
  { method: 'post', path: '/auth/invite', body: {} },
  { method: 'get', path: '/auth/users', note: 'user directory' },
  { method: 'get', path: '/auth/providers' },
  { method: 'get', path: `/auth/providers/${ID}` },
  { method: 'patch', path: `/auth/providers/${ID}`, body: {} },
  { method: 'post', path: '/auth/invitations', body: {} },
  { method: 'post', path: `/auth/invitations/${ID}/resend`, body: {} },
  { method: 'delete', path: `/auth/invitations/${ID}` },
];

/** Routes that stay open to providers (reads + self-scoped account actions). */
const PROVIDER_ALLOWED: Route[] = [
  { method: 'get', path: '/inventory/items' },
  { method: 'get', path: '/inventory/settings/flags' },
  { method: 'get', path: '/inventory/settings/classification' },
  { method: 'get', path: '/auth/me' },
];

const app = buildApp();

function send(route: Route, role?: string) {
  let req = request(app)[route.method](route.path);
  if (role) req = req.set('x-test-role', role);
  if (route.body) req = req.send(route.body);
  return req;
}

describe('T1: provider is denied on every mutating route (403, never 500)', () => {
  test.each(MUTATING_ROUTES.map((r) => [`${r.method.toUpperCase()} ${r.path}`, r] as const))(
    '%s -> 403 for provider',
    async (_label, route) => {
      const res = await send(route, 'provider');
      expect(res.status).toBe(403);
      expect(res.body.error).toEqual(expect.any(String));
    },
  );

  test.each(MUTATING_ROUTES.map((r) => [`${r.method.toUpperCase()} ${r.path}`, r] as const))(
    '%s -> 401 for anonymous',
    async (_label, route) => {
      const res = await send(route);
      expect(res.status).toBe(401);
    },
  );
});

describe('deny-list semantics: employees are NOT locked out of stock routes', () => {
  // These routes were open to any authenticated user before PR #10 and stay
  // that way: an employee gets past the gate (and here hits the throwing DB,
  // so anything but 401/403 is the expected outcome).
  const employeeOpen = MUTATING_ROUTES.filter((r) =>
    ['/inventory/items', '/inventory/units', '/transactions/carts', '/transactions/checkout'].some((p) => r.path.startsWith(p)),
  ).filter((r) => !/approve|reject|expire-stale|\/units\/[0-9a-f-]+$/.test(r.path));

  test.each(employeeOpen.map((r) => [`${r.method.toUpperCase()} ${r.path}`, r] as const))(
    '%s reaches the handler for employee',
    async (_label, route) => {
      const res = await send(route, 'employee');
      expect(res.status).not.toBe(403);
      expect(res.status).not.toBe(401);
    },
  );
});

describe('provider reads stay open', () => {
  test.each(PROVIDER_ALLOWED.map((r) => [`${r.method.toUpperCase()} ${r.path}`, r] as const))(
    '%s is not 403 for provider',
    async (_label, route) => {
      const res = await send(route, 'provider');
      expect(res.status).not.toBe(403);
      expect(res.status).not.toBe(401);
    },
  );
});
