// Builds an Express app that mounts the REAL routers under the same public
// prefixes as consolidated/index.ts, but with a header-driven auth shim in
// place of the JWT middleware so tests can pick a role per request:
//   x-test-role: superadmin | admin | employee | provider   (absent = anonymous)
//
// Each service's utils/supabase module MUST be jest.mock'ed by the test file
// before calling buildApp() (the real module throws without SUPABASE_URL).

import express, { Request, Response, NextFunction } from 'express';

export const TEST_CLINIC_ID = '00000000-0000-4000-8000-00000000c1c1';

export function testUser(role: string, userId = `user-${role}`) {
  return {
    userId, username: role, email: `${role}@example.test`,
    clinicId: TEST_CLINIC_ID, activeClinicId: TEST_CLINIC_ID, userRole: role,
    createdAt: new Date(), updatedAt: new Date(),
  };
}

function testAuth(req: Request, _res: Response, next: NextFunction): void {
  const role = req.header('x-test-role');
  if (role) {
    (req as any).user = testUser(role, req.header('x-test-user-id') || undefined);
    (req as any).clinic = { clinicId: TEST_CLINIC_ID, name: 'Test Clinic' };
  }
  next();
}

export function buildApp() {
  /* eslint-disable @typescript-eslint/no-var-requires */
  const authRoutes = require('../../services/auth/src/routes/auth').default;
  const invitationRoutes = require('../../services/auth/src/routes/invitations').default;
  const providerRoutes = require('../../services/auth/src/routes/providers').default;
  const drugRoutes = require('../../services/inventory/src/routes/drugs').default;
  const locationRoutes = require('../../services/inventory/src/routes/locations').default;
  const lotRoutes = require('../../services/inventory/src/routes/lots').default;
  const unitRoutes = require('../../services/inventory/src/routes/units').default;
  const statsRoutes = require('../../services/inventory/src/routes/stats').default;
  const itemRoutes = require('../../services/inventory/src/routes/items').default;
  const itemsNextCodeRoutes = require('../../services/inventory/src/routes/items-next-code').default;
  const settingsRoutes = require('../../services/inventory/src/routes/settings').default;
  const transactionRoutes = require('../../services/transaction/src/routes/transactions').default;
  const cartsRoutes = require('../../services/transaction/src/routes/carts').default;
  const requestsRoutes = require('../../services/transaction/src/routes/requests').default;
  const { cancelRequestsForDeactivatedProvider } = require('../../services/transaction/src/requests/service');
  const { setProviderDeactivatedHandler } = require('../../services/auth/src/providers/hooks');
  const reports = require('../../services/transaction/src/routes/reports');
  const feedbackRoutes = require('../../services/notification/src/routes/feedback').default;
  const notificationsRoutes = require('../../services/notification/src/routes/notifications').default;
  /* eslint-enable @typescript-eslint/no-var-requires */

  const app = express();
  app.use(express.json());
  app.use(testAuth);

  app.use('/auth/invitations', invitationRoutes);
  app.use('/auth/providers', providerRoutes);
  app.use('/auth', authRoutes);

  app.use('/inventory/drugs', drugRoutes);
  app.use('/inventory/locations', locationRoutes);
  app.use('/inventory/lots', lotRoutes);
  app.use('/inventory/units', unitRoutes);
  app.use('/inventory/items', itemsNextCodeRoutes);
  app.use('/inventory/items', itemRoutes);
  app.use('/inventory/settings', settingsRoutes);
  app.use('/inventory', statsRoutes);

  app.use('/transactions/carts', cartsRoutes);
  app.use('/transactions/requests', requestsRoutes);
  app.use('/transactions/reports', reports.default);
  app.use('/transactions/transactions', reports.transactionLogRoutes);
  app.use('/transactions', transactionRoutes);

  app.use('/notifications', feedbackRoutes);
  app.use('/notifications', notificationsRoutes);
  setProviderDeactivatedHandler(cancelRequestsForDeactivatedProvider);

  app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
  return app;
}
