/**
 * An in-memory stand-in for the Supabase client, good enough for the booking
 * engine's query surface.
 *
 * It deliberately PARSES the PostgREST filter strings rather than pattern-
 * matching on call order. The mutex's entire correctness lives in one `.or()`
 * expression — `status.eq.pending,and(status.eq.processing,claimed_at.lt.<iso>)`
 * — and a fake that ignored it would only prove that the fake serializes writes,
 * which is worthless. A typo in that string is the failure mode that matters:
 * match nothing and no booking ever completes; match everything and every caller
 * wins the mutex and double-books.
 *
 * Errors can be injected per table+operation so the "a DB fault must never look
 * like a business outcome" invariant is testable.
 */

export type Row = Record<string, unknown>;

interface Filter {
  op: "eq" | "in" | "is" | "lt" | "lte" | "gte" | "like" | "ilike" | "or" | "not";
  col: string;
  val: unknown;
}

/** Parse one PostgREST `col.op.value` leaf into a predicate. */
function leaf(expr: string): (row: Row) => boolean {
  const first = expr.indexOf(".");
  const second = expr.indexOf(".", first + 1);
  const col = expr.slice(0, first);
  const op = expr.slice(first + 1, second);
  const raw = expr.slice(second + 1);
  if (op === "not") {
    // `col.not.op.value`. SQL three-valued logic: NOT (NULL op x) is NULL, so a
    // NULL column never matches a negated comparison — except `not.is.null`.
    const inner = leaf(`${col}.${raw}`);
    const isNullCheck = raw.startsWith("is.");
    return (row) => (row[col] == null && !isNullCheck ? false : !inner(row));
  }
  return (row) => {
    const actual = row[col];
    switch (op) {
      case "eq":
        return String(actual) === raw;
      case "lt":
        return actual != null && String(actual) < raw;
      case "gte":
        return actual != null && String(actual) >= raw;
      case "is":
        return raw === "null" ? actual == null : String(actual) === raw;
      case "ilike":
        // Same LIKE-pattern semantics as the `.ilike()` builder (see likeRegex).
        return actual != null && likeRegex(raw).test(String(actual));
      case "in": {
        // PostgREST `col.in.(a,b,c)`.
        const list = raw.replace(/^\(/, "").replace(/\)$/, "").split(",").map((s) => s.trim());
        return list.includes(String(actual));
      }
      default:
        throw new Error(`supabase-fake: unsupported or() operator "${op}"`);
    }
  };
}

/**
 * PostgREST's `ilike` takes a LIKE PATTERN, not a literal: `%` matches any
 * run of characters and `_` matches exactly one, both case-insensitively.
 *
 * Modelling it as case-insensitive EQUALITY (what this fake used to do) is
 * the `.or()` incident in reverse — a fake LESS permissive than the database.
 * It let `.ilike("email", "first_last@gmail.com")` look watertight in tests
 * while production also matched `first.last@`, `first-last@` and `firstXlast@`
 * and silently unsubscribed strangers (review pass 4, item 1). Any caller
 * that must match one exact address has to use `.eq`, and this is what makes
 * a test prove it.
 */
function likeRegex(pattern: string, caseInsensitive = true): RegExp {
  let out = "";
  for (const ch of pattern) {
    if (ch === "%") out += "[\\s\\S]*";
    else if (ch === "_") out += "[\\s\\S]";
    else out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`, caseInsensitive ? "i" : "");
}

/** Split on commas that are NOT inside parentheses. */
function splitTop(expr: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i];
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "," && depth === 0) {
      out.push(expr.slice(start, i));
      start = i + 1;
    }
  }
  out.push(expr.slice(start));
  return out.filter(Boolean);
}

function parseOr(expr: string): (row: Row) => boolean {
  const terms = splitTop(expr).map((term) => {
    if (term.startsWith("and(") && term.endsWith(")")) {
      const inner = splitTop(term.slice(4, -1)).map(leaf);
      return (row: Row) => inner.every((f) => f(row));
    }
    return leaf(term);
  });
  return (row) => terms.some((f) => f(row));
}

/**
 * CHECK constraints the direct-lots engine must respect (migrations 034, 036,
 * 038) and promo_codes' kind rules (002, 049), evaluated on INSERT only, against the row WITH its column defaults
 * applied (the stored row is left as the caller wrote it, so recorded snapshots
 * don't change). Returns the violated constraint's name, or null.
 *
 * Not modelled on UPDATE — Postgres DOES enforce these on UPDATE, so this fake
 * is more permissive there. Two reasons it can't cheaply be stricter: suites
 * seed rows through `seed()`, which bypasses insert and so holds rows that
 * would never pass these CHECKs (a bookings row without `reslab_location_id`,
 * say), and an UPDATE payload is partial — evaluating it would mean merging
 * into such a seeded row and failing the update for a column it never touched.
 * A test that needs CHECK-on-UPDATE behaviour must inject it (`failWhen`).
 */
function violatedCheck(table: string, row: Row): string | null {
  const v = { inventory_source: "reslab", ...row } as Row;
  const isNull = (x: unknown) => x === null || x === undefined;
  if (table === "bookings") {
    const reslabOk = v.inventory_source === "reslab" && !isNull(v.reslab_location_id) && isNull(v.direct_lot_id);
    const directOk = v.inventory_source === "direct" && !isNull(v.direct_lot_id) && isNull(v.reslab_location_id);
    if (!reslabOk && !directOk) return "bookings_inventory_source_ids_check";
    if (v.inventory_source === "direct") {
      const snap = v.lot_snapshot as Row | null | undefined;
      if (isNull(v.livemode) || isNull(snap) || (snap && "notificationEmails" in snap)) {
        return "bookings_direct_fields_check_v2";
      }
    }
    const vehicleCols = ["vehicle_size", "vehicle_size_label", "vehicle_surcharge_cents", "vehicle_surcharge_tax_cents", "vehicle_size_source"];
    if (v.inventory_source === "reslab" && vehicleCols.some((c) => !isNull(v[c]))) return "bookings_vehicle_size_check";
    if (v.inventory_source === "direct" && vehicleCols.some((c) => isNull(v[c]))) return "bookings_vehicle_size_check";
  }
  if (table === "pending_bookings") {
    const reslabOk = v.inventory_source === "reslab" && !isNull(v.location_id) && !isNull(v.parking_type_id) && isNull(v.direct_lot_id);
    const directOk =
      v.inventory_source === "direct" && !isNull(v.direct_lot_id) && !isNull(v.lot_snapshot) &&
      isNull(v.location_id) && isNull(v.parking_type_id);
    if (!reslabOk && !directOk) return "pending_bookings_inventory_source_ids_check";
  }
  if (table === "direct_booking_terms") {
    // 038: column CHECKs (Postgres names an inline column CHECK <table>_<col>_check).
    const share = Number(v.partner_share_percent);
    if (isNull(v.partner_share_percent) || !(share >= 0 && share <= 100)) {
      return "direct_booking_terms_partner_share_percent_check";
    }
    if (isNull(v.tax_rate_percent) || !(Number(v.tax_rate_percent) >= 0)) return "direct_booking_terms_tax_rate_percent_check";
    if (v.tax_collected_by !== "triply" && v.tax_collected_by !== "lot") return "direct_booking_terms_tax_collected_by_check";
    const recipients = v.lot_recipients;
    if (!Array.isArray(recipients) || recipients.length < 1 || recipients.some((r) => isNull(r))) {
      return "direct_booking_terms_lot_recipients_check";
    }
  }
  if (table === "promo_codes") {
    // 002 + 049: a code is a percent OR a dollar amount, never both or neither.
    // Without these, a mint that wrote both kinds passed every test and would
    // have 503'd every real newsletter signup (Nov 2026 plan review).
    if (typeof v.code !== "string" || v.code !== v.code.trim().toUpperCase()) return "promo_codes_code_normalised";
    const pct = v.discount_percent;
    const amt = v.discount_amount;
    if ([pct, amt].filter((x) => !isNull(x)).length !== 1) return "promo_codes_one_kind";
    if (!isNull(pct) && !(Number(pct) > 0 && Number(pct) <= 100)) return "promo_codes_discount_percent_check";
    if (!isNull(amt) && !(Number(amt) > 0 && Number(amt) <= 20)) return "promo_codes_discount_amount_range";
    if (!isNull(v.min_subtotal) && !(Number(v.min_subtotal) >= 0)) return "promo_codes_min_subtotal_nonneg";
  }
  return null;
}

/**
 * UNIQUE / PRIMARY KEY constraints the engine relies on, checked on INSERT.
 * Returns the REAL constraint name (what Postgres puts in the 23505 message),
 * or null.
 */
function violatedUnique(table: string, row: Row, rows: Row[]): string | null {
  const samePi = (r: Row) => r.stripe_payment_intent_id === row.stripe_payment_intent_id;
  switch (table) {
    case "pending_bookings":
      // 015: stripe_payment_intent_id is the PRIMARY KEY.
      if (rows.some(samePi)) return "pending_bookings_pkey";
      // 034: partial UNIQUE index on reslab_reservation_number (non-null).
      if (row.reslab_reservation_number != null && rows.some((r) => r.reslab_reservation_number === row.reslab_reservation_number)) {
        return "pending_bookings_reservation_number_uq";
      }
      return null;
    case "bookings":
      // 003: stripe_payment_intent_id TEXT UNIQUE (NULLs never collide).
      if (row.stripe_payment_intent_id != null && rows.some(samePi)) return "bookings_stripe_payment_intent_id_key";
      // 001: reslab_reservation_number TEXT UNIQUE.
      if (row.reslab_reservation_number != null && rows.some((r) => r.reslab_reservation_number === row.reslab_reservation_number)) {
        return "bookings_reslab_reservation_number_key";
      }
      return null;
    case "direct_booking_terms":
      // 038: stripe_payment_intent_id is the PRIMARY KEY.
      return rows.some(samePi) ? "direct_booking_terms_pkey" : null;
    case "cart_claims":
      // 015: partial UNIQUE index on cart_key WHERE released_at IS NULL.
      return rows.some((r) => r.cart_key === row.cart_key && r.released_at == null) ? "idx_cart_claims_live" : null;
    case "checkout_recovery_emails":
      // 031: the recovery cron's claim-before-send lock.
      return rows.some(samePi) ? "checkout_recovery_emails_pi_unique" : null;
    case "checkout_recovery_optouts":
      // 031: the opt-out table's PK.
      return rows.some((r) => r.email === row.email) ? "checkout_recovery_optouts_pkey" : null;
    case "direct_lot_resends":
      // 041: UNIQUE (booking_id, kind, source) — the admin re-send / follow-up once-only claim.
      return rows.some((r) => r.booking_id === row.booking_id && r.kind === row.kind && r.source === row.source)
        ? "direct_lot_resends_booking_id_kind_source_key"
        : null;
    case "disputes":
      // 045: stripe_dispute_id is the PRIMARY KEY.
      return rows.some((r) => r.stripe_dispute_id === row.stripe_dispute_id) ? "disputes_pkey" : null;
    case "fraud_warnings":
      // 046: stripe_warning_id is the PRIMARY KEY.
      return rows.some((r) => r.stripe_warning_id === row.stripe_warning_id) ? "fraud_warnings_pkey" : null;
    case "review_emails":
      // 037: UNIQUE (booking_id, kind), the review cron's claim-before-send lock.
      return rows.some((r) => r.booking_id === row.booking_id && r.kind === row.kind)
        ? "review_emails_booking_kind_unique"
        : null;
    case "trip_emails":
      // 053: UNIQUE (booking_id, kind), the trip-email claim-before-send lock.
      return rows.some((r) => r.booking_id === row.booking_id && r.kind === row.kind) ? "trip_emails_booking_kind_unique" : null;
    case "trip_email_optouts":
      // 053: email is the PRIMARY KEY.
      return rows.some((r) => r.email === row.email) ? "trip_email_optouts_pkey" : null;
    case "booking_reviews":
      // 037: UNIQUE (booking_id), one review per booking.
      return rows.some((r) => r.booking_id === row.booking_id) ? "booking_reviews_booking_unique" : null;
    case "review_email_optouts":
      // 037: the opt-out table's PK.
      return rows.some((r) => r.email === row.email) ? "review_email_optouts_pkey" : null;
    case "trip_emails":
      // 053: UNIQUE (booking_id, kind), the pre-trip / next-trip claim-before-send lock.
      return rows.some((r) => r.booking_id === row.booking_id && r.kind === row.kind)
        ? "trip_emails_booking_kind_unique"
        : null;
    case "trip_email_optouts":
      // 053: the opt-out table's PK.
      return rows.some((r) => r.email === row.email) ? "trip_email_optouts_pkey" : null;
    case "resend_contact_syncs":
      // 053: booking_id is the PRIMARY KEY.
      return rows.some((r) => r.booking_id === row.booking_id) ? "resend_contact_syncs_pkey" : null;
    default:
      return null;
  }
}

export class FakeSupabase {
  /** PostgREST silently caps every response at `max-rows` (1,000 on Supabase)
   *  whatever `.limit()`/`.range()` asked for. Off by default so older suites
   *  keep their shape; a paging test sets it to 1000 so a single wide
   *  `.range(0, 9999)` can't pass for real paging. */
  maxRows: number | null = null;
  tables: Record<string, Row[]> = {
    pending_bookings: [],
    bookings: [],
    cart_claims: [],
    customers: [],
    direct_booking_terms: [],
  };

  /** `${table}:${op}` -> injected error. Consumed on first use. */
  private injected = new Map<string, { message: string; code: string }>();

  /** `${table}:${op}` -> injected error that is NEVER consumed. A one-shot
   *  failure can only prove a single request's behaviour; a SUSTAINED fault
   *  (a column missing all deploy long, an UPDATE failing for half an hour)
   *  is what turns a "harmless, it just retries next time" write into a loop,
   *  and needs a fault that keeps failing. */
  private persistent = new Map<string, { message: string; code: string }>();

  /** Payload-conditional injected errors, consumed on first MATCH. Lets a test
   *  fail a SPECIFIC write among several same-`table:op` writes (e.g. the terminal
   *  status write vs the earlier claim UPDATE — both `bookings:update`) by
   *  matching on the update payload. */
  private conditional: Array<{
    table: string;
    op: string;
    predicate: (payload: Row | null) => boolean;
    message: string;
    code: string;
    /** The write is APPLIED, then the error is returned (a statement that
     *  committed but whose answer was lost — a timeout, a dropped connection). */
    afterCommit: boolean;
  }> = [];

  /** Every query executed, for assertions like "createReservation was skipped". */
  log: Array<{ table: string; op: string }> = [];

  /** The column list of every SELECT executed, in order. Kept OUT of `log` on
   *  purpose: the fulfilment golden snapshot records `log`, and a select-string
   *  change must not churn it. Use this to assert a query never reads a column
   *  (e.g. a customer-facing read touching partner terms). */
  selects: Array<{ table: string; select: string }> = [];
  /** `.select(...)` strings asked for on an insert / update / delete. */
  mutationSelects: Array<{ table: string; op: string; select: string }> = [];
  /** Every query that carried `.abortSignal(...)`, with its write payload. The
   *  fake never hangs, so this is how a test proves a write is bounded at all. */
  signalled: Array<{ table: string; op: string; payload: Row | null }> = [];

  seed(table: string, rows: Row[]) {
    this.tables[table] = rows.map((r) => ({ ...r }));
    return this;
  }

  /** Make the next `op` on `table` fail, once. `code` lets a test exercise
   *  error-class-dependent branches (e.g. a Postgres 23514 CHECK violation as a
   *  PERMANENT booking-insert failure vs a transient connection reset). */
  failOnce(
    table: string,
    op: "select" | "insert" | "update" | "delete",
    message: string,
    code = "XXFAKE"
  ) {
    this.injected.set(`${table}:${op}`, { message, code });
    return this;
  }

  /** Make EVERY `op` on `table` fail until `clearFailures()`. `failOnce` only
   *  ever exercises the optimistic path — a retry, or a second write on the
   *  same row, silently succeeds under it. A SUSTAINED fault (write
   *  unavailability, a rotated key) is the case where a retry and its own
   *  bookkeeping write both fail, and it needs its own injector to be
   *  testable at all. */
  failAlways(
    table: string,
    op: "select" | "insert" | "update" | "delete",
    message: string,
    code = "XXFAKE"
  ) {
    this.persistent.set(`${table}:${op}`, { message, code });
    return this;
  }

  /** Drops every injected failure (one-shot, conditional and persistent).
   *  Call between tests — a `failAlways` left set would leak into the next. */
  clearFailures() {
    this.injected.clear();
    this.persistent.clear();
    this.conditional = [];
    return this;
  }

  clearFailAlways(table: string, op: "select" | "insert" | "update" | "delete") {
    this.persistent.delete(`${table}:${op}`);
    return this;
  }

  /** Fail the first `op` on `table` whose payload matches `predicate`, once.
   *  Use to target one write among several same-table:op writes. */
  failWhen(
    table: string,
    op: "select" | "insert" | "update" | "delete",
    predicate: (payload: Row | null) => boolean,
    message: string,
    code = "XXFAKE"
  ) {
    this.conditional.push({ table, op, predicate, message, code, afterCommit: false });
    return this;
  }

  /** Like `failWhen`, but the write IS applied before the error comes back:
   *  the statement committed and only its answer was lost (a client-side
   *  timeout, a dropped connection). Code that treats every write error as
   *  "nothing changed" fails a test under this. */
  failAfterCommitWhen(
    table: string,
    op: "insert" | "update" | "delete",
    predicate: (payload: Row | null) => boolean,
    message: string,
    code = "XXFAKE"
  ) {
    this.conditional.push({ table, op, predicate, message, code, afterCommit: true });
    return this;
  }

  from(table: string) {
    return new FakeQuery(this, table);
  }

  /** Read-only views, computed from the tables the way their SQL does. */
  views: Partial<Record<string, (db: FakeSupabase) => Row[]>> = {
    // Migration 053: every opted-out address, lower(btrim(email)), by source.
    email_optouts: (db) => {
      const norm = (e: unknown) => String(e ?? "").trim().toLowerCase();
      const out: Row[] = [];
      const lists: Array<[string, string, boolean]> = [
        ["trip_email_optouts", "trip", false],
        ["review_email_optouts", "review", false],
        ["checkout_recovery_optouts", "recovery", false],
        ["newsletter_subscribers", "newsletter", true],
        ["booking_waitlist", "waitlist", true],
      ];
      for (const [t, source, needsUnsub] of lists) {
        for (const r of db.tables[t] ?? []) if (!needsUnsub || r.unsubscribed_at != null) out.push({ email: norm(r.email), source });
      }
      for (const d of db.tables.disputes ?? []) {
        const b = d.booking_id ? (db.tables.bookings ?? []).find((x) => x.id === d.booking_id) : undefined;
        const pi = d.payment_intent_id ?? b?.stripe_payment_intent_id;
        const pb = pi ? (db.tables.pending_bookings ?? []).find((x) => x.stripe_payment_intent_id === pi) : undefined;
        const guest = (pb?.customer as { email?: unknown } | undefined)?.email;
        if (guest != null) out.push({ email: norm(guest), source: "dispute" });
        const c = b ? (db.tables.customers ?? []).find((x) => x.id === b.customer_id) : undefined;
        if (c?.email != null) out.push({ email: norm(c.email), source: "dispute" });
      }
      return out;
    },
    // Migration 053: contact-sync rows (any status), not yet pushed nor parked,
    // whose address is in email_optouts.
    resend_contact_sync_optout_pending: (db) => {
      const opted = new Set((db.views.email_optouts?.(db) ?? []).map((r) => String(r.email)));
      return (db.tables.resend_contact_syncs ?? [])
        .filter((r) => r.unsubscribe_pushed_at == null && r.cleanup_failed_at == null && opted.has(String(r.email)))
        .map((r) => ({
          booking_id: r.booking_id,
          email: r.email,
          segment_id: r.segment_id ?? null,
          unsubscribe_pushed_at: r.unsubscribe_pushed_at ?? null,
          withdrawn_at: r.withdrawn_at ?? null,
        }));
    },
  };

  /** Postgres functions a test provides by name; an unknown name is a
   *  PGRST202 error, as PostgREST returns for a function it cannot find. */
  rpcHandlers: Record<string, (args: Record<string, unknown>) => { data: unknown; error: unknown }> = {};
  rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];

  rpc(fn: string, args: Record<string, unknown> = {}) {
    this.rpcCalls.push({ fn, args });
    const handler = this.rpcHandlers[fn];
    const result = handler
      ? handler(args)
      : { data: null, error: { message: `Could not find the function public.${fn}`, code: "PGRST202" } };
    const call = {
      abortSignal: (_signal: AbortSignal) => call,
      then: <T>(onFulfilled: (r: { data: unknown; error: unknown }) => T) => Promise.resolve(result).then(onFulfilled),
    };
    return call;
  }

  _takeConditional(
    table: string,
    op: string,
    payload: Row | null
  ): { message: string; code: string; afterCommit: boolean } | null {
    const idx = this.conditional.findIndex(
      (c) => c.table === table && c.op === op && c.predicate(payload)
    );
    if (idx >= 0) {
      const [c] = this.conditional.splice(idx, 1);
      return { message: c.message, code: c.code, afterCommit: c.afterCommit };
    }
    return null;
  }

  _take(table: string, op: string): { message: string; code: string } | null {
    const key = `${table}:${op}`;
    const err = this.injected.get(key);
    if (err) {
      this.injected.delete(key);
      return err;
    }
    return this.persistent.get(key) ?? null;
  }
}

/** Tables whose selects return only the named columns (see FakeQuery.project). */
const PROJECTED_TABLES = new Set(["promo_codes"]);

class FakeQuery implements PromiseLike<{ data: unknown; error: unknown; count?: number }> {
  private filters: Filter[] = [];
  private op: "select" | "insert" | "update" | "delete" = "select";
  private payload: Row | null = null;
  private selectStr = "";
  /** `.select()` called AFTER insert/update/delete — PostgREST only returns
   *  the affected rows when it is. */
  private selectOnMutation = false;
  private mutationSelectStr = "";
  private singleRow = false;
  private requireOne = false;
  private orOnMutation = false;
  /** Set by `.upsert(..., { onConflict })`: the column whose match turns the
   *  insert into an update of the existing row. */
  private upsertOn: string | null = null;
  private limitN: number | null = null;
  private rangeFrom: number | null = null;
  private countMode = false;
  private headOnly = false;
  /** Every `.order()` call, in order — PostgREST sorts by all of them (the first is primary). */
  private orders: Array<{ col: string; asc: boolean }> = [];

  constructor(private db: FakeSupabase, private table: string) {}

  select(str = "", opts?: { count?: "exact" | "planned" | "estimated"; head?: boolean }) {
    if (this.op === "select") {
      this.selectStr = str;
      // `{ count: "exact", head: true }` is how a caller asks "how many rows
      // match?" without transferring them. Modelled for real (count computed
      // BEFORE any limit, no rows in `data`) so a route that reads `count`
      // can't pass a test purely because the fake handed back `data` anyway.
      if (opts?.count) this.countMode = true;
      if (opts?.head) this.headOnly = true;
    } else {
      this.selectOnMutation = true;
      this.mutationSelectStr = str;
    }
    return this;
  }
  insert(payload: Row) {
    this.op = "insert";
    this.payload = payload;
    return this;
  }
  update(payload: Row) {
    this.op = "update";
    this.payload = payload;
    return this;
  }
  /** INSERT ... ON CONFLICT (onConflict) DO UPDATE. Injected failures target it
   *  as an `insert`. Without `onConflict` this fake does a plain insert, which
   *  is STRICTER than the real server (supabase-js always sends
   *  `resolution=merge-duplicates`, so PostgREST would merge on the primary
   *  key) — a caller that relies on the implicit PK merge gets a duplicate row
   *  here, never a false pass. Callers in this codebase pass the key column. */
  upsert(payload: Row | Row[], opts?: { onConflict?: string; ignoreDuplicates?: boolean }) {
    this.op = "insert";
    this.upsertOn = opts?.onConflict ?? null;
    // A multi-row `ON CONFLICT DO NOTHING` (ignoreDuplicates): modelled as one
    // statement — rows whose key exists are skipped, the rest inserted, and
    // only the inserted rows come back.
    if (Array.isArray(payload)) {
      this.payload = {};
      this.batchPayload = payload;
      this.ignoreDuplicates = opts?.ignoreDuplicates === true;
    } else {
      this.payload = payload;
    }
    return this;
  }
  private batchPayload: Row[] | null = null;
  private ignoreDuplicates = false;
  delete() {
    this.op = "delete";
    return this;
  }
  eq(col: string, val: unknown) {
    this.filters.push({ op: "eq", col, val });
    return this;
  }
  in(col: string, val: unknown[]) {
    this.filters.push({ op: "in", col, val });
    return this;
  }
  /** PostgREST `.not(col, op, value)`, e.g. `.not("status", "in", "(a,b)")`. */
  not(col: string, op: string, val: unknown) {
    this.filters.push({ op: "not", col, val: `${col}.not.${op}.${val === null ? "null" : String(val)}` });
    return this;
  }
  is(col: string, val: unknown) {
    this.filters.push({ op: "is", col, val });
    return this;
  }
  lt(col: string, val: unknown) {
    this.filters.push({ op: "lt", col, val });
    return this;
  }
  lte(col: string, val: unknown) {
    this.filters.push({ op: "lte", col, val });
    return this;
  }
  gte(col: string, val: unknown) {
    this.filters.push({ op: "gte", col, val });
    return this;
  }
  like(col: string, val: unknown) {
    this.filters.push({ op: "like", col, val });
    return this;
  }
  ilike(col: string, val: unknown) {
    this.filters.push({ op: "ilike", col, val });
    return this;
  }
  or(expr: string) {
    // Mirror a real-PostgREST constraint the hard way, on purpose: `.or()` works
    // on a SELECT but FAILS on an UPDATE/DELETE with "column ... does not exist".
    // An earlier fake silently accepted `.or()` on updates, so 31 tests passed
    // while the production mutex matched zero rows and every booking stalled on
    // staging. The fake must never be more permissive than the database again.
    this.orOnMutation = this.op !== "select";
    this.filters.push({ op: "or", col: "", val: expr });
    return this;
  }
  // A no-op fake here let `.order("opens_on")`'s selection guarantee (oldest
  // overdue rows attempted first, so the backlog can't starve the same rows
  // run after run) go completely untested — the fake always returned
  // insertion order regardless of what was asked for, which would pass a
  // test that got the intended row purely by luck of seed order.
  order(col: string, opts?: { ascending?: boolean }) {
    this.orders.push({ col, asc: opts?.ascending ?? true });
    return this;
  }
  limit(n: number) {
    this.limitN = n;
    return this;
  }
  /** PostgREST `Range: from-to` (inclusive, zero-based). Applied after ordering,
   *  before the count is read — the count stays over every match. */
  range(from: number, to: number) {
    this.rangeFrom = from;
    this.limitN = to - from + 1;
    return this;
  }
  /** Accepted, never fired: the fake never hangs, so a deadline has nothing to
   *  cut short. Recorded in `db.signalled` so a test can check a query is
   *  bounded. Call it after the operation (as the code does). */
  abortSignal(_signal: AbortSignal) {
    this.db.signalled.push({ table: this.table, op: this.op, payload: this.payload });
    return this;
  }
  /** Type-only in supabase-js. */
  returns() {
    return this;
  }
  maybeSingle() {
    this.singleRow = true;
    return this;
  }
  /** Unlike maybeSingle, `.single()` returns a PGRST116 ERROR when no row
   *  matches. Callers in this codebase rely on that distinction — several
   *  destructure only `{ data }` and treat PGRST116 as a plain "not found". */
  single() {
    this.singleRow = true;
    this.requireOne = true;
    return this;
  }

  private embed(row: Row): Row {
    return this.embeddedBooking(this.embeddedCustomer(row));
  }

  /** `bookings!inner(status)` from resend_contact_syncs (the contact sync's
   *  withdrawn-booking join): the booking's status, by booking_id. */
  private embeddedBooking(row: Row): Row {
    if (this.table !== "resend_contact_syncs" || !this.selectStr.includes("bookings!inner(")) return row;
    const b = this.db.tables.bookings?.find((x) => x.id === row.booking_id);
    return { ...row, bookings: b ? { status: b.status ?? null, created_at: b.created_at ?? null } : null };
  }

  private embeddedCustomer(row: Row): Row {
    // `customers!inner(...)` and the plain left-join embed `customers(...)`.
    if (!this.selectStr.includes("customers!inner") && !this.selectStr.includes("customers(")) return row;
    const cust = this.db.tables.customers.find((c) => c.id === row.customer_id);
    if (!cust) return { ...row, customers: null };
    // Names only when the select asks for them (the review cron, disputes).
    const embed: Row = { email: cust.email };
    if (this.selectStr.includes("first_name")) embed.first_name = cust.first_name ?? null;
    if (this.selectStr.includes("last_name")) embed.last_name = cust.last_name ?? null;
    if (this.selectStr.includes("user_id")) embed.user_id = cust.user_id ?? null;
    return { ...row, customers: embed };
  }

  /**
   * PostgREST returns only the columns a select names. Modelled for the tables
   * in PROJECTED_TABLES only (other suites lean on whole rows): a select that
   * forgets a column hands back a row without it, so a reader that needs the
   * column fails its test instead of passing on the fake's whole row
   * (newsletter welcome code, Nov 2026 review). A named column the seeded row
   * lacks comes back null: in Postgres every row has every column.
   */
  private project(row: Row, select: string): Row {
    if (!PROJECTED_TABLES.has(this.table)) return row;
    const cols = select.split(",").map((c) => c.trim()).filter(Boolean);
    if (cols.length === 0 || cols.some((c) => !/^[a-z_][a-z0-9_]*$/.test(c))) return row;
    return Object.fromEntries(cols.map((c) => [c, row[c] ?? null]));
  }

  private matches(row: Row): boolean {
    const withEmbed = this.embed(row);
    return this.filters.every((f) => {
      if (f.op === "or") return parseOr(String(f.val))(withEmbed);
      if (f.op === "not") return leaf(String(f.val))(withEmbed);

      // Embedded column reference, e.g. "customers.email".
      let actual: unknown;
      if (f.col.includes(".")) {
        const [rel, col] = f.col.split(".");
        actual = (withEmbed[rel] as Row | null)?.[col];
        // An !inner join drops rows with no match.
        if (withEmbed[rel] == null) return false;
      } else {
        actual = withEmbed[f.col];
      }

      switch (f.op) {
        case "eq":
          return String(actual) === String(f.val);
        case "in":
          return (f.val as unknown[]).map(String).includes(String(actual));
        case "is":
          return f.val === null ? actual == null : actual === f.val;
        case "lt":
          return actual != null && String(actual) < String(f.val);
        case "lte":
          return actual != null && String(actual) <= String(f.val);
        case "gte":
          return actual != null && String(actual) >= String(f.val);
        case "like":
          return actual != null && likeRegex(String(f.val), false).test(String(actual));
        case "ilike":
          // A real LIKE pattern match — see likeRegex. Never equality.
          return actual != null && likeRegex(String(f.val)).test(String(actual));
        default:
          return true;
      }
    });
  }

  then<R1 = { data: unknown; error: unknown; count?: number }, R2 = never>(
    onfulfilled?:
      | ((value: { data: unknown; error: unknown; count?: number }) => R1 | PromiseLike<R1>)
      | null,
    onrejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null
  ): PromiseLike<R1 | R2> {
    return Promise.resolve(this.run()).then(onfulfilled, onrejected);
  }

  private run(): { data: unknown; error: unknown; count?: number } {
    this.db.log.push({ table: this.table, op: this.op });
    if (this.op === "select") this.db.selects.push({ table: this.table, select: this.selectStr });
    else if (this.selectOnMutation) this.db.mutationSelects.push({ table: this.table, op: this.op, select: this.mutationSelectStr });

    // Real PostgREST rejects `.or()` on a mutating request. Reproduce it so a
    // regression to `.update(...).or(...)` fails a test instead of silently
    // matching nothing in production.
    if (this.orOnMutation) {
      return {
        data: null,
        error: {
          message: `column ${this.table}.status does not exist`,
          code: "42703",
        },
      };
    }

    const conditional = this.db._takeConditional(
      this.table,
      this.op,
      this.payload
    );
    if (conditional) {
      const error = { message: conditional.message, code: conditional.code };
      if (!conditional.afterCommit) return { data: null, error };
      this.execute(); // applied — only the answer is lost
      return { data: null, error };
    }
    return this.execute();
  }

  private execute(): { data: unknown; error: unknown; count?: number } {
    const injected = this.db._take(this.table, this.op);
    if (injected) {
      return { data: null, error: injected };
    }

    const view = this.db.views[this.table];
    if (view && this.op !== "select") return { data: null, error: { message: `cannot change view ${this.table}`, code: "55000" } };
    const rows = view ? view(this.db) : (this.db.tables[this.table] ??= []);

    if (this.op === "insert" && this.batchPayload) {
      if (!this.upsertOn || !this.ignoreDuplicates) {
        throw new Error("FakeSupabase: a multi-row write is modelled only as upsert(rows, { onConflict, ignoreDuplicates: true })");
      }
      const key = this.upsertOn;
      const inserted: Row[] = [];
      for (const p of this.batchPayload) {
        const row = { ...p } as Row;
        if (rows.some((r) => String(r[key]) === String(row[key]))) continue;
        if (!row.id) row.id = `row_${rows.length + 1}`;
        if (!row.created_at) row.created_at = new Date().toISOString();
        row.updated_at = new Date().toISOString();
        rows.push(row);
        inserted.push(row);
      }
      if (!this.selectOnMutation) return { data: null, error: null };
      return { data: inserted.map((r) => this.project(r, this.mutationSelectStr)), error: null };
    }
    if (this.op === "insert") {
      const row = { ...this.payload } as Row;
      if (this.upsertOn) {
        const key = this.upsertOn;
        const existing = rows.find((r) => String(r[key]) === String(row[key]));
        if (existing) {
          Object.assign(existing, row);
          existing.updated_at = new Date().toISOString();
          if (!this.selectOnMutation) return { data: null, error: null };
          return { data: this.singleRow ? { ...existing } : [{ ...existing }], error: null };
        }
      }
      // Postgres evaluates CHECK constraints BEFORE the unique index insertion,
      // so a row that violates both reports 23514, not 23505.
      const check = violatedCheck(this.table, row);
      if (check) {
        return {
          data: null,
          error: {
            message: `new row for relation "${this.table}" violates check constraint "${check}"`,
            code: "23514",
          },
        };
      }
      const unique = violatedUnique(this.table, row, rows);
      if (unique) {
        return {
          data: null,
          error: { message: `duplicate key value violates unique constraint "${unique}"`, code: "23505" },
        };
      }
      if (!row.id) row.id = `row_${rows.length + 1}`;
      if (!row.created_at) row.created_at = new Date().toISOString();
      row.updated_at = new Date().toISOString();
      rows.push(row);
      if (!this.selectOnMutation) return { data: null, error: null };
      const shown = this.project(row, this.mutationSelectStr);
      return { data: this.singleRow ? shown : [shown], error: null };
    }

    const hit = rows.filter((r) => this.matches(r));

    if (this.op === "update") {
      // 034's partial UNIQUE fires on UPDATE too — that is where a confirmation
      // number collision surfaces (recordReslabNumber). Validate before
      // mutating so the statement stays atomic, as Postgres does.
      const newNumber = this.payload?.reslab_reservation_number;
      if (this.table === "pending_bookings" && newNumber != null) {
        const clash =
          hit.length > 1 ||
          rows.some((r) => !hit.includes(r) && r.reslab_reservation_number === newNumber);
        if (clash) {
          return { data: null, error: { message: "duplicate key value violates unique constraint \"pending_bookings_reservation_number_uq\"", code: "23505" } };
        }
      }
      for (const r of hit) {
        Object.assign(r, this.payload);
        r.updated_at = new Date().toISOString();
      }
      if (!this.selectOnMutation) return { data: null, error: null };
      const out = hit.map((r) => this.project({ ...r }, this.mutationSelectStr));
      return { data: this.singleRow ? out[0] ?? null : out, error: null };
    }

    if (this.op === "delete") {
      const out = hit.map((r) => ({ ...r }));
      this.db.tables[this.table] = rows.filter((r) => !this.matches(r));
      // Without `.select()` PostgREST returns NO rows from a DELETE, so a
      // caller that skips it cannot tell a 0-row delete from a successful
      // one. Reproduce that: a fake that always handed back the deleted rows
      // would bless exactly the bug the orphan-cleanup `.select("id")` in
      // /api/newsletter exists to catch.
      if (!this.selectOnMutation) return { data: null, error: null };
      const shown = out.map((r) => this.project(r, this.mutationSelectStr));
      return { data: this.singleRow ? shown[0] ?? null : shown, error: null };
    }

    const ordered = this.orders.length
      ? [...hit].sort((a, b) => {
          for (const { col, asc } of this.orders) {
            const av = a[col];
            const bv = b[col];
            if (av == null && bv == null) continue;
            // Postgres: ASC => NULLS LAST, DESC => NULLS FIRST. Never the
            // reverse — a fake that orders nulls first would bless a row
            // PostgREST puts last.
            if (av == null) return asc ? 1 : -1;
            if (bv == null) return asc ? -1 : 1;
            if (av < bv) return asc ? -1 : 1;
            if (av > bv) return asc ? 1 : -1;
          }
          return 0;
        })
      : hit;
    // The count is over EVERY match, before `.limit()` — that is what
    // PostgREST returns, and a backlog check that counted only the limited
    // page would under-report exactly when the backlog is worst.
    const start = this.rangeFrom ?? 0;
    const asked = this.limitN == null ? ordered.slice(start) : ordered.slice(start, start + this.limitN);
    const limited = this.db.maxRows != null ? asked.slice(0, this.db.maxRows) : asked;
    if (this.countMode || this.headOnly) {
      return {
        data: this.headOnly ? null : limited.map((r) => this.embed({ ...r })),
        count: hit.length,
        error: null,
      };
    }
    const out = limited.map((r) => this.project(this.embed({ ...r }), this.selectStr));
    // Real PostgREST returns a PGRST116 error for .single() on EITHER zero OR
    // multiple matches — the multiple case matters because customers.email is
    // not UNIQUE in prod, so a duplicate-email lookup errors rather than
    // silently returning the first row.
    if (this.requireOne && out.length !== 1) {
      return {
        data: null,
        error: { code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned" },
      };
    }
    return { data: this.singleRow ? out[0] ?? null : out, error: null };
  }
}
