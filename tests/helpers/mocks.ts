// Factories for jest.mock()'ing each service's utils/supabase module.
// Used as `jest.mock(path, () => require('./helpers/mocks').throwingClients())`
// — jest hoists mock factories above imports, so they must not close over
// test-file locals.

import { FakeSupabase } from './fake-supabase';

/** A client that throws on ANY property access: proves a route never reached the DB. */
export function throwingClients() {
  const make = (name: string) =>
    new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'then') return undefined; // not a thenable
          throw new Error(`DB touched via ${name}.${String(prop)} — deny should have happened first`);
        },
      },
    );
  return { supabaseServer: make('supabaseServer'), supabaseAuth: make('supabaseAuth') };
}

/** An in-memory client shared by supabaseServer and supabaseAuth. */
export function fakeClients() {
  const db = new FakeSupabase();
  return { supabaseServer: db, supabaseAuth: db };
}
