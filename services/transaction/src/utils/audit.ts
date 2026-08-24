// Shared audit + status-flip helpers for the transaction service.
//
// Every status change in this service goes through casItemStatus() (which
// calls inventory-core's assertTransition) and is followed by logTransaction()
// so the `transactions` table is a complete, uniform audit log.
//
// actor_kind (migration 005, spec B4): a human actor is always 'user' with
// actor_id set; automated jobs are labeled 'system_ttl' / 'system_expiry_sweep'
// and may carry a null actor_id. The DB CHECK rejects ('user', null), so
// logTransaction() enforces the same invariant before the round trip.

import type { Response } from 'express';
import { supabaseServer } from './supabase';
import { assertTransition, InvalidStatusTransitionError } from '@daana-health/inventory-core';
import type { ItemStatus, TransactionAction } from '@daana-health/inventory-core';

/** transaction_action values added by migration 005 (not yet in inventory-core's type). */
export type RequestTransactionAction =
  | 'request_created'
  | 'request_fulfilled'
  | 'request_denied'
  | 'request_cancelled'
  | 'request_expired'
  | 'unit_returned';

export type AuditAction = TransactionAction | RequestTransactionAction;

export type ActorKind = 'user' | 'system_ttl' | 'system_expiry_sweep';

export interface LogTransactionParams {
  itemId: string;
  action: AuditAction;
  actorId: string | null;
  /** Defaults to 'user'. Must be a system_* kind when actorId is null. */
  actorKind?: ActorKind;
  oldValue?: Record<string, unknown> | null;
  newValue?: Record<string, unknown> | null;
  reason?: string | null;
  note?: string | null;
}

/** Append a transactions-table row. Returns the inserted row or throws. */
export async function logTransaction(params: LogTransactionParams) {
  const { itemId, action, actorId, oldValue, newValue, reason, note } = params;
  const actorKind: ActorKind = params.actorKind ?? 'user';
  if (actorKind === 'user' && !actorId) {
    throw new Error(`Transaction ${action} on ${itemId}: actor_kind 'user' requires an actor_id`);
  }
  const { data, error } = await supabaseServer
    .from('transactions')
    .insert({
      item_id: itemId,
      action,
      actor_id: actorId,
      actor_kind: actorKind,
      old_value: oldValue ?? null,
      new_value: newValue ?? null,
      reason: reason ?? null,
      note: note ?? null,
    })
    .select('*')
    .single();
  if (error) {
    throw new Error(`Failed to log transaction: ${error.message}`);
  }
  return data;
}

/**
 * Conditional status flip. Returns the updated row if the status was still
 * `expectedFrom` at the moment of UPDATE, or null if the race was lost.
 *
 * supabase-js equivalent of "UPDATE items SET status = ? WHERE id = ? AND
 * status = ? RETURNING *" — one statement, atomic in Postgres.
 */
export async function casItemStatus(
  itemId: string,
  expectedFrom: ItemStatus,
  to: ItemStatus,
  actorId: string | null,
) {
  // Validate the transition before touching the DB — saves a round trip and
  // gives a clear 409 for impossible transitions.
  assertTransition(expectedFrom, to);
  return casItemStatusUnchecked(itemId, expectedFrom, to, actorId);
}

/**
 * The raw conditional UPDATE without the state-machine check. Only for the
 * ONE transition inventory-core does not model: a superadmin returning a
 * dispensed unit (`checked_out -> active`, spec E4 "unit_returned"). Every
 * other caller must use casItemStatus().
 */
export async function casItemStatusUnchecked(
  itemId: string,
  expectedFrom: ItemStatus,
  to: ItemStatus,
  actorId: string | null,
) {
  const { data, error } = await supabaseServer
    .from('items')
    .update({
      status: to,
      last_edited_at: new Date().toISOString(),
      last_edited_by: actorId,
    })
    .eq('id', itemId)
    .eq('status', expectedFrom)
    .select('*')
    .maybeSingle();

  if (error) throw new Error(`Failed to update item status: ${error.message}`);
  return data;
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Map an InvalidStatusTransitionError to a 409; returns true if handled. */
export function handleTransitionError(res: Response, err: unknown): boolean {
  if (err instanceof InvalidStatusTransitionError) {
    res.status(409).json({
      error: `Invalid status transition: ${err.from} -> ${err.to}`,
      from: err.from,
      to: err.to,
    });
    return true;
  }
  return false;
}
