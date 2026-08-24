// Minimal in-memory stand-in for the supabase-js query builder, covering the
// chains the auth/settings routes use:
//   from(t).select(c).eq/neq/in/lt/lte/gt/gte/is(k,v).order().range().limit().maybeSingle()/single()/await
//   from(t).insert(row).select().single()
//   from(t).update(row).eq(k,v).select().single()
//   from(t).upsert(row, { onConflict })
// Rows are plain objects; tables are arrays. Good enough to assert on the
// observable rows a route writes — not a SQL engine.

export type Row = Record<string, any>;

let uuidSeq = 0;
/** Deterministic, uuid-shaped ids (routes 404 on non-uuid path params). */
export function fakeUuid(n?: number): string {
  const v = n ?? ++uuidSeq;
  return `00000000-0000-4000-8000-${String((uuidSeq += 1) * 100000 + v).padStart(12, '0')}`;
}

export class FakeSupabase {
  tables: Record<string, Row[]> = {};
  /** Tables which, when touched, throw — to prove a route never reached the DB. */
  forbiddenTables = new Set<string>();
  calls: Array<{ table: string; op: string }> = [];

  seed(table: string, rows: Row[]): void {
    this.tables[table] = rows.map((r) => ({ ...r }));
  }

  from(table: string): FakeQuery {
    if (this.forbiddenTables.has(table)) throw new Error(`DB touched: ${table}`);
    if (!this.tables[table]) this.tables[table] = [];
    return new FakeQuery(this, table);
  }

  rpc(): Promise<{ data: any; error: any }> {
    return Promise.resolve({ data: null, error: null });
  }

  // auth.admin stubs used by /auth/invite and /auth/invitations/accept
  auth = {
    admin: {
      createUser: async ({ email }: { email: string }) => ({
        data: { user: { id: `auth-${email}` } },
        error: null,
      }),
      deleteUser: async () => ({ data: null, error: null }),
      updateUserById: async () => ({ data: null, error: null }),
    },
    signInWithPassword: async () => ({ data: { user: null }, error: { message: 'stub' } }),
  };
}

type Filter = { op: 'eq' | 'neq' | 'in' | 'lt' | 'lte' | 'gt' | 'gte' | 'is'; col: string; val: any };

class FakeQuery implements PromiseLike<{ data: any; error: any }> {
  private filters: Filter[] = [];
  private op: 'select' | 'insert' | 'update' | 'delete' | 'upsert' = 'select';
  private payload: Row | Row[] | null = null;
  private conflictKey: string | null = null;
  private mode: 'many' | 'single' | 'maybe' = 'many';

  constructor(private db: FakeSupabase, private table: string) {}

  select(): this { return this; }
  insert(row: Row | Row[]): this { this.op = 'insert'; this.payload = row; return this; }
  update(row: Row): this { this.op = 'update'; this.payload = row; return this; }
  delete(): this { this.op = 'delete'; return this; }
  upsert(row: Row, opts?: { onConflict?: string }): this {
    this.op = 'upsert'; this.payload = row; this.conflictKey = opts?.onConflict ?? null; return this;
  }
  eq(col: string, val: any): this { this.filters.push({ op: 'eq', col, val }); return this; }
  in(col: string, val: any[]): this { this.filters.push({ op: 'in', col, val }); return this; }
  lt(col: string, val: any): this { this.filters.push({ op: 'lt', col, val }); return this; }
  lte(col: string, val: any): this { this.filters.push({ op: 'lte', col, val }); return this; }
  gt(col: string, val: any): this { this.filters.push({ op: 'gt', col, val }); return this; }
  gte(col: string, val: any): this { this.filters.push({ op: 'gte', col, val }); return this; }
  neq(col: string, val: any): this { this.filters.push({ op: 'neq', col, val }); return this; }
  is(col: string, val: any): this { this.filters.push({ op: 'is', col, val }); return this; }
  order(): this { return this; }
  range(): this { return this; }
  limit(): this { return this; }
  single(): Promise<{ data: any; error: any }> { this.mode = 'single'; return this.exec(); }
  maybeSingle(): Promise<{ data: any; error: any }> { this.mode = 'maybe'; return this.exec(); }

  then<A = { data: any; error: any }, B = never>(
    onFulfilled?: ((v: { data: any; error: any }) => A | PromiseLike<A>) | null,
    onRejected?: ((e: any) => B | PromiseLike<B>) | null,
  ): Promise<A | B> {
    return this.exec().then(onFulfilled, onRejected);
  }

  private matches(row: Row): boolean {
    return this.filters.every((f) => {
      if (f.op === 'eq') return row[f.col] === f.val;
      if (f.op === 'in') return (f.val as any[]).includes(row[f.col]);
      if (f.op === 'neq') return row[f.col] !== f.val;
      if (f.op === 'is') return f.val === null ? row[f.col] === null || row[f.col] === undefined : row[f.col] === f.val;
      if (f.op === 'lte') return row[f.col] <= f.val;
      if (f.op === 'gt') return row[f.col] > f.val;
      if (f.op === 'gte') return row[f.col] >= f.val;
      return row[f.col] < f.val;
    });
  }

  /** Return snapshots, like PostgREST does — callers must never see later mutations. */
  private finish(live: Row[]): { data: any; error: any } {
    const rows = live.map((r) => ({ ...r }));
    if (this.mode === 'single') {
      if (rows.length !== 1) return { data: null, error: { message: `expected 1 row, got ${rows.length}` } };
      return { data: rows[0], error: null };
    }
    if (this.mode === 'maybe') return { data: rows[0] ?? null, error: null };
    return { data: rows, error: null };
  }

  private async exec(): Promise<{ data: any; error: any }> {
    this.db.calls.push({ table: this.table, op: this.op });
    const rows = this.db.tables[this.table];
    if (this.op === 'insert') {
      const list = Array.isArray(this.payload) ? this.payload : [this.payload as Row];
      const created = list.map((r, i) => ({ id: fakeUuid(rows.length + i + 1), created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...r }));
      rows.push(...created);
      return this.finish(created);
    }
    if (this.op === 'update') {
      const hit = rows.filter((r) => this.matches(r));
      hit.forEach((r) => Object.assign(r, this.payload));
      return this.finish(hit);
    }
    if (this.op === 'delete') {
      const keep = rows.filter((r) => !this.matches(r));
      this.db.tables[this.table] = keep;
      return this.finish([]);
    }
    if (this.op === 'upsert') {
      const row = this.payload as Row;
      const key = this.conflictKey ?? 'id';
      const existing = rows.find((r) => r[key] === row[key]);
      if (existing) Object.assign(existing, row); else rows.push({ ...row });
      return this.finish([existing ?? row]);
    }
    return this.finish(rows.filter((r) => this.matches(r)));
  }
}
