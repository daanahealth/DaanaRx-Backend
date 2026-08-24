// Single source of truth for user roles and the read-only deny-list.
//
// Every service's middleware/auth.ts re-exports READ_ONLY_ROLES from here so
// the four copies can never drift. Routes gate stock/cart/user/clinic/settings
// mutations with `denyRole(...READ_ONLY_ROLES)` — a DENY-list, not an
// allow-list, per PR #10's rationale: the clinic's volunteers and interns hold
// assorted legacy roles, and an allow-list would silently lock them out of
// check-in. Denying only the intentionally read-only roles keeps every current
// account working while closing the gap for providers.

/** All roles a `users.user_role` row may hold. */
export const USER_ROLES = ['superadmin', 'admin', 'employee', 'provider'] as const;
export type UserRole = (typeof USER_ROLES)[number];

/**
 * Roles that may read inventory and raise dispense requests, but never mutate
 * stock, carts, users, clinics or settings.
 */
export const READ_ONLY_ROLES = ['provider'] as const;
export type ReadOnlyRole = (typeof READ_ONLY_ROLES)[number];

export function isUserRole(value: unknown): value is UserRole {
  return typeof value === 'string' && (USER_ROLES as readonly string[]).includes(value);
}

export function isReadOnlyRole(value: unknown): value is ReadOnlyRole {
  return typeof value === 'string' && (READ_ONLY_ROLES as readonly string[]).includes(value);
}

/** Roles that may create provider accounts and manage provider profiles. */
export const PROVIDER_MANAGER_ROLES = ['superadmin'] as const;

/** Error body returned by denyRole() for every blocked mutation. */
export const READ_ONLY_DENIED_MESSAGE =
  'This account can browse inventory and request medications, but cannot modify stock.';
