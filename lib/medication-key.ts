// Medication identity + availability helpers shared by the provider read
// surface (lane A3, services/inventory/src/utils/provider-medications.ts) and
// the dispense-request lane (services/transaction/src/requests/*).
//
// A provider requests a MEDICATION, never a unit. The medication is addressed
// by an opaque `key` = base64url of the normalized identity `name|dose|form`
// built from `items.attributes`. Both lanes MUST derive the key identically so
// a request made from a card resolves the same item rows the card counted —
// hence one shared module. (A3 currently carries a private copy of these
// functions; it should import from here once both lanes are on main.)
//
// Availability (spec hard rule): an item is dispensable right now only when
//   status === 'active'  AND  attributes.quantity > 0  AND  expiry_date >= today.
// Items with no expiry date are treated as NOT dispensable (conservative).
//
// No supabase / express imports: unit-testable without a database.

export const AVAILABLE_STATUS = 'active';

/** The subset of an `items` row (schema 002) these helpers need. */
export interface MedicationItemRow {
  status: string;
  expiry_date: string | null; // ISO date (YYYY-MM-DD)
  created_at?: string | null;
  attributes: Record<string, unknown> | null;
}

function str(v: unknown): string {
  if (v === null || v === undefined) return '';
  return String(v).trim();
}

/** Lower-case, trimmed, whitespace-collapsed. */
export function normalizeText(v: unknown): string {
  return str(v).toLowerCase().replace(/\s+/g, ' ');
}

/** Human-readable dose: "500 mg". Handles dosage that already embeds the unit. */
export function formatDose(attrs: Record<string, unknown>): string {
  const dosage = str(attrs.dosage);
  const unit = str(attrs.unit);
  if (!dosage) return unit;
  if (!unit || dosage.toLowerCase().endsWith(unit.toLowerCase())) return dosage;
  return `${dosage} ${unit}`;
}

/** Normalized identity tuple used for grouping: `name|dose|form`. */
export function identityOf(attrs: Record<string, unknown>): string {
  return [normalizeText(attrs.medication_name), normalizeText(formatDose(attrs)), normalizeText(attrs.form)].join('|');
}

/** Opaque URL-safe key (base64url of the identity). Stable across requests. */
export function keyFromIdentity(identity: string): string {
  return Buffer.from(identity, 'utf8').toString('base64url');
}

/** Convenience: key straight from an item's attributes. */
export function keyOf(attrs: Record<string, unknown>): string {
  return keyFromIdentity(identityOf(attrs));
}

/** Decode a key back to its identity, or null for garbage (round-trip checked). */
export function identityFromKey(key: string): string | null {
  try {
    const decoded = Buffer.from(key, 'base64url').toString('utf8');
    if (Buffer.from(decoded, 'utf8').toString('base64url') !== key) return null;
    return decoded;
  } catch {
    return null;
  }
}

/** Display snapshot for a medication (what dispense_requests denormalises). */
export interface MedicationSnapshot {
  medicationName: string;
  dose: string;
  form: string;
}

export function snapshotOf(attrs: Record<string, unknown>): MedicationSnapshot {
  return {
    medicationName: str(attrs.medication_name),
    dose: formatDose(attrs),
    form: str(attrs.form),
  };
}

export function quantityOf(attrs: Record<string, unknown> | null): number {
  const raw = attrs?.quantity;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.floor(n));
}

/** ISO date (YYYY-MM-DD) for "today" in UTC — same convention as stats.ts. */
export function todayISO(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** True iff the item can be dispensed right now (see header for the rule). */
export function isDispensable(row: MedicationItemRow, today: string): boolean {
  if (row.status !== AVAILABLE_STATUS) return false;
  if (quantityOf(row.attributes) <= 0) return false;
  if (!row.expiry_date) return false;
  return row.expiry_date.slice(0, 10) >= today; // ISO dates compare lexicographically
}
