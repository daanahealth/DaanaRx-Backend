// Provider read-only inventory surface — pure aggregation logic.
//
// Spec: DaanaRX Provider Role v1, sections 9.1 / 9.2 / E1.
//
// HARD RULE: a provider must never see as "available" anything that cannot be
// dispensed RIGHT NOW. An item counts as available only when ALL of:
//   - status === 'active'                    (excludes in_cart, pending_approval,
//                                             checked_out, removed, expired)
//   - attributes.quantity > 0
//   - expiry_date is present AND >= today    (checked on read, regardless of
//                                             whether a background job has
//                                             already flipped status to
//                                             'expired')
// An item with NO expiry date is treated as not dispensable (conservative).
//
// Everything here is aggregated to MEDICATION level. Output types deliberately
// carry no item id, unit code, location, or bin — providers never pull stock,
// so they never learn where it lives. `assertNoItemIdentifiers` in the test
// suite guards this contract.
//
// This module has NO supabase / express imports so it can be unit-tested with
// node:test + ts-node without a database.

export const AVAILABLE_STATUS = 'active';

/** The subset of an `items` row this module needs (schema 002). */
export interface ProviderItemRow {
  status: string;
  expiry_date: string | null; // ISO date (YYYY-MM-DD)
  created_at?: string | null;
  attributes: Record<string, unknown> | null;
}

export interface MedicationCard {
  /** Stable, opaque, URL-safe group key. Derived from the normalized identity. */
  key: string;
  medicationName: string;
  /** Dose as displayed, e.g. "500 mg" (dosage + unit). Empty string if unknown. */
  dose: string;
  form: string;
  specialtyClass: string;
  /** Number of dispensable items (units/bins) right now. 0 = exists but not available (E1). */
  availableUnits: number;
  /** Sum of attributes.quantity over dispensable items. */
  availableQuantity: number;
  /**
   * Earliest expiry among dispensable items, ISO YYYY-MM-DD, or null when
   * nothing is available. The frontend renders dates as MM/DD/YYYY (spec B3);
   * the API always emits ISO.
   */
  earliestExpiry: string | null;
}

export interface MedicationDetail extends MedicationCard {
  /**
   * Top 3 FEFO expiry dates among dispensable items (what a dispense request
   * would reserve first). Dates only — never ids or locations. ISO dates.
   */
  nextExpiries: Array<{ expiryDate: string; availableUnits: number; availableQuantity: number }>;
}

export type MedicationSort = 'quantity' | 'name' | 'expiry';

// ---------------------------------------------------------------------------
// Normalization / keys
// ---------------------------------------------------------------------------

function str(v: unknown): string {
  if (v === null || v === undefined) return '';
  return String(v).trim();
}

function norm(v: unknown): string {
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

/** Normalized identity tuple used for grouping: (name, dose, form). */
export function identityOf(attrs: Record<string, unknown>): string {
  return [norm(attrs.medication_name), norm(formatDose(attrs)), norm(attrs.form)].join('|');
}

/** Opaque URL-safe key (base64url of the identity). Stable across requests. */
export function keyFromIdentity(identity: string): string {
  return Buffer.from(identity, 'utf8').toString('base64url');
}

export function identityFromKey(key: string): string | null {
  try {
    const decoded = Buffer.from(key, 'base64url').toString('utf8');
    // Round-trip check rejects garbage keys.
    if (Buffer.from(decoded, 'utf8').toString('base64url') !== key) return null;
    return decoded;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Availability
// ---------------------------------------------------------------------------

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
export function isDispensable(row: ProviderItemRow, today: string): boolean {
  if (row.status !== AVAILABLE_STATUS) return false;
  if (quantityOf(row.attributes) <= 0) return false;
  if (!row.expiry_date) return false;
  // ISO date strings compare lexicographically.
  return row.expiry_date.slice(0, 10) >= today;
}

// ---------------------------------------------------------------------------
// Search (mirrors GET /items?q= semantics: case-insensitive substring across
// the medication's visible attribute fields; 2+ chars). unit_code is NOT
// searched here — providers never see codes.
// ---------------------------------------------------------------------------

export const SEARCH_ATTR_FIELDS = [
  'medication_name',
  'dosage',
  'unit',
  'form',
  'specialty_class',
  'notes',
] as const;

export const MIN_SEARCH_LENGTH = 2;

/** Sanitize a raw `q` for use in a PostgREST `or(...ilike...)` filter. */
export function sanitizeSearchTerm(q: string | undefined): string | null {
  if (!q) return null;
  const term = q.trim().replace(/[(),*]/g, ' ').replace(/\s+/g, ' ').trim();
  return term.length >= MIN_SEARCH_LENGTH ? term : null;
}

export function matchesSearch(attrs: Record<string, unknown> | null, term: string): boolean {
  const needle = term.toLowerCase();
  for (const f of SEARCH_ATTR_FIELDS) {
    if (norm(attrs?.[f]).includes(needle)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------

interface Group {
  identity: string;
  attrs: Record<string, unknown>;
  availableUnits: number;
  availableQuantity: number;
  /** expiryDate -> { units, quantity } for dispensable items only */
  byExpiry: Map<string, { availableUnits: number; availableQuantity: number }>;
}

export interface AggregateOptions {
  today: string;
  /** Filter by attributes.specialty_class (case-insensitive). */
  specialty?: string | null;
  /**
   * When true (search mode, spec E1), groups with zero dispensable items are
   * kept so the provider learns the medication exists. When false (specialty
   * home list), only groups with availability are returned.
   */
  includeUnavailable: boolean;
}

function buildGroups(rows: ProviderItemRow[], opts: AggregateOptions): Map<string, Group> {
  const specialty = opts.specialty ? norm(opts.specialty) : null;
  const groups = new Map<string, Group>();
  for (const row of rows) {
    const attrs = row.attributes ?? {};
    if (specialty && norm(attrs.specialty_class) !== specialty) continue;
    if (!str(attrs.medication_name)) continue; // unnamed rows can't be presented
    const identity = identityOf(attrs);
    let g = groups.get(identity);
    if (!g) {
      g = { identity, attrs, availableUnits: 0, availableQuantity: 0, byExpiry: new Map() };
      groups.set(identity, g);
    }
    if (!isDispensable(row, opts.today)) continue;
    const qty = quantityOf(attrs);
    g.availableUnits += 1;
    g.availableQuantity += qty;
    const d = (row.expiry_date as string).slice(0, 10);
    const e = g.byExpiry.get(d) ?? { availableUnits: 0, availableQuantity: 0 };
    e.availableUnits += 1;
    e.availableQuantity += qty;
    g.byExpiry.set(d, e);
  }
  return groups;
}

function sortedExpiries(g: Group): string[] {
  return Array.from(g.byExpiry.keys()).sort(); // ISO dates sort lexicographically = FEFO
}

function toCard(g: Group): MedicationCard {
  const expiries = sortedExpiries(g);
  return {
    key: keyFromIdentity(g.identity),
    medicationName: str(g.attrs.medication_name),
    dose: formatDose(g.attrs),
    form: str(g.attrs.form),
    specialtyClass: str(g.attrs.specialty_class),
    availableUnits: g.availableUnits,
    availableQuantity: g.availableQuantity,
    earliestExpiry: expiries[0] ?? null,
  };
}

function toDetail(g: Group): MedicationDetail {
  const card = toCard(g);
  const nextExpiries = sortedExpiries(g)
    .slice(0, 3)
    .map((d) => ({ expiryDate: d, ...g.byExpiry.get(d)! }));
  return { ...card, nextExpiries };
}

export function sortCards<T extends MedicationCard>(cards: T[], sort: MedicationSort): T[] {
  const byName = (a: T, b: T) =>
    a.medicationName.localeCompare(b.medicationName, undefined, { sensitivity: 'base' }) ||
    a.dose.localeCompare(b.dose, undefined, { numeric: true }) ||
    a.form.localeCompare(b.form);
  const cmp: (a: T, b: T) => number =
    sort === 'name'
      ? byName
      : sort === 'expiry'
        ? (a, b) => {
            // Soonest expiry first; unavailable (null) last.
            if (a.earliestExpiry === b.earliestExpiry) return byName(a, b);
            if (a.earliestExpiry === null) return 1;
            if (b.earliestExpiry === null) return -1;
            return a.earliestExpiry < b.earliestExpiry ? -1 : 1;
          }
        : (a, b) => b.availableQuantity - a.availableQuantity || byName(a, b);
  return [...cards].sort(cmp);
}

/** Aggregate item rows into medication cards (unsorted). */
export function aggregateMedications(rows: ProviderItemRow[], opts: AggregateOptions): MedicationCard[] {
  const cards: MedicationCard[] = [];
  for (const g of buildGroups(rows, opts).values()) {
    if (!opts.includeUnavailable && g.availableUnits === 0) continue;
    cards.push(toCard(g));
  }
  return cards;
}

/** Aggregate + return the single medication for `key`, or null if unknown. */
export function medicationDetail(
  rows: ProviderItemRow[],
  key: string,
  today: string,
): MedicationDetail | null {
  const identity = identityFromKey(key);
  if (!identity) return null;
  const groups = buildGroups(rows, { today, includeUnavailable: true });
  const g = groups.get(identity);
  return g ? toDetail(g) : null;
}

export function parseSort(v: unknown): MedicationSort {
  return v === 'name' || v === 'expiry' ? v : 'quantity';
}
