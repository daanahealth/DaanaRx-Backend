// Lifecycle hooks for provider accounts.
//
// Spec E6: when a provider is deactivated, every one of their PENDING dispense
// requests must be auto-cancelled and the reserved units returned to `active`,
// with `request_cancelled` + `unit_returned` transactions written with
// actor_kind='user' and actor_id = the superadmin who deactivated them.
//
// The request/reservation endpoints are built in a later lane. Until that lane
// wires the real implementation, this hook is a no-op that logs — the
// PATCH /auth/providers/:userId route already calls it on every active->false
// flip so the request lane only has to replace the body.

export interface ProviderDeactivatedContext {
  /** The provider whose account was just deactivated. */
  userId: string;
  /** Clinic the deactivation was performed in. */
  clinicId: string;
  /** Superadmin who performed the deactivation (audit actor_id). */
  actorId: string;
}

export type ProviderDeactivatedHandler = (
  ctx: ProviderDeactivatedContext,
) => Promise<{ cancelledRequests: number; returnedUnits: number }>;

/**
 * Default handler. TODO(request lane): replace via `setProviderDeactivatedHandler`
 * with the implementation that:
 *   1. SELECT dispense_requests WHERE provider_id = userId AND status = 'pending'
 *   2. for each: status -> 'cancelled', resolved_at = now()
 *   3. for each dispense_request_units row (released = false):
 *        items.status pending_approval -> active (assertTransition), released = true,
 *        log transactions(action='unit_returned', actor_kind='user', actor_id=actorId)
 *   4. log transactions(action='request_cancelled', ...) per request
 * Contract: idempotent; never throws for a provider with no pending requests.
 */
let handler: ProviderDeactivatedHandler = async (ctx) => {
  console.log(
    `[providers] onProviderDeactivated(${ctx.userId}) — request lane not wired yet; no requests cancelled.`,
  );
  return { cancelledRequests: 0, returnedUnits: 0 };
};

/** Lets the request lane install the real implementation without touching auth. */
export function setProviderDeactivatedHandler(next: ProviderDeactivatedHandler): void {
  handler = next;
}

/** Called by PATCH /auth/providers/:userId whenever `active` flips true -> false. */
export async function onProviderDeactivated(
  ctx: ProviderDeactivatedContext,
): Promise<{ cancelledRequests: number; returnedUnits: number }> {
  return handler(ctx);
}
