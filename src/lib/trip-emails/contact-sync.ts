import { resend } from "@/lib/resend/client";
import { linkableAirport, literalWallClock, normalizeEmail } from "./shared";
import { sleep } from "./sleep";

/**
 * Resend Contacts sync: each paid booking's guest becomes (or updates) a
 * Resend contact with first/last name and three properties, and is added to
 * ONE segment by airport (EWR, LAX, everything else). The selector and the
 * clean-up planner are PURE; the Resend I/O is the upsert, the clean-up
 * (unsubscribe, segment removal) and the reads of a contact and the contact
 * list.
 *
 * Never on the booking path: the cron (src/app/api/cron/resend-contact-sync)
 * sweeps bookings created in the last LOOKBACK_HOURS, so a Resend outage can
 * never block or fail a booking, and a failed sync is retried next run (the
 * upsert is idempotent — unlike an email, a repeat is harmless).
 *
 * Skipped: anything but a confirmed/completed booking, a booking mid-
 * cancellation, one with a Stripe dispute on record, a test-mode booking (only
 * live bookings are ever synced — staging shares the Resend account), test
 * lots, no usable email, an address that opted out of any of our emails, and
 * bookings already synced / failed / out of attempts in the ledger.
 */

export const LOOKBACK_HOURS = 72;
export const MAX_ATTEMPTS = 5;
export const CONTACT_CALL_TIMEOUT_MS = 8_000;

export const SYNC_STATUSES: readonly string[] = ["confirmed", "completed"];

export type SegmentKey = "ewr" | "lax" | "general";
export const SEGMENT_KEYS: readonly SegmentKey[] = ["ewr", "lax", "general"];
export type SegmentIds = Record<SegmentKey, string>;

export function segmentKeyFor(airportCode: string | null): SegmentKey {
  const code = airportCode?.trim().toUpperCase();
  return code === "EWR" ? "ewr" : code === "LAX" ? "lax" : "general";
}

/** The three segment ids from env (never hard-coded), or null if any is missing. */
export function segmentIdsFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): SegmentIds | null {
  const ewr = env.RESEND_SEGMENT_EWR?.trim();
  const lax = env.RESEND_SEGMENT_LAX?.trim();
  const general = env.RESEND_SEGMENT_GENERAL?.trim();
  return ewr && lax && general ? { ewr, lax, general } : null;
}

export interface SyncBookingRow {
  id: string;
  /** bookings.status; NULL (no NOT NULL in 001) is never eligible. */
  status: string | null;
  cancelState: string | null;
  checkIn: string;
  checkOut: string;
  airportCode: string | null;
  reslabLocationId: number | null;
  livemode: boolean | null;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
}

export interface SyncLedgerRow {
  bookingId: string;
  status: "synced" | "retry" | "failed";
  attempts: number;
}

/** A booking of this address synced by an EARLIER run (its ledger row) and
 *  still confirmed / completed: it can be the contact's latest trip. */
export interface PriorTrip {
  /** Lowercased. */
  email: string;
  checkIn: string;
  checkOut: string;
  airportCode: string | null;
}

export interface ContactGroup {
  email: string;
  firstName: string | null;
  lastName: string | null;
  segment: SegmentKey;
  /** Properties pushed to Resend (strings; airport_code only for an airport we sell). */
  properties: Record<string, string>;
  /** Every booking this upsert covers (each gets a ledger row). */
  bookingIds: string[];
  /** The attempts already made for these bookings (the max). */
  attempts: number;
}

export interface SyncSelection {
  groups: ContactGroup[];
  skipped: {
    notEligible: number;
    cancelling: number;
    disputed: number;
    testMode: number;
    testLot: number;
    noEmail: number;
    optedOut: number;
    invalidDates: number;
    alreadySynced: number;
    failed: number;
    outOfAttempts: number;
    /** The address can't be put in a Resend URL path (see isPathSafeEmail). */
    unsafeAddress: number;
  };
}

export function selectContactSyncs(
  bookings: readonly SyncBookingRow[],
  ledger: readonly SyncLedgerRow[],
  options: {
    testLocationIds?: ReadonlySet<number>;
    suppressed?: ReadonlySet<string>;
    disputedBookingIds?: ReadonlySet<string>;
    /** The address's earlier synced bookings still valid, so a new booking
     *  for an EARLIER date never moves last_checkin backwards (or the contact
     *  out of the segment of its upcoming trip). */
    priorTrips?: readonly PriorTrip[];
  }
): SyncSelection {
  const skipped: SyncSelection["skipped"] = {
    notEligible: 0,
    cancelling: 0,
    disputed: 0,
    testMode: 0,
    testLot: 0,
    noEmail: 0,
    optedOut: 0,
    invalidDates: 0,
    alreadySynced: 0,
    failed: 0,
    outOfAttempts: 0,
    unsafeAddress: 0,
  };
  const testLots = options.testLocationIds ?? new Set<number>();
  const suppressed = options.suppressed ?? new Set<string>();
  const disputed = options.disputedBookingIds ?? new Set<string>();
  const byBooking = new Map(ledger.map((r) => [r.bookingId, r]));

  type Item = { b: SyncBookingRow; email: string; checkIn: string; checkOut: string; attempts: number };
  type Trip = { checkIn: string; checkOut: string; airportCode: string | null };
  const byEmail = new Map<string, Item[]>();
  // This run's eligible bookings that are NOT pushed now (already synced,
  // failed, out of attempts) are still the address's trips. The route's
  // priorTrips leave every booking of this run out, so without these an
  // earlier-dated new booking would move the contact back from a later trip
  // synced inside the same look-back window.
  const heldByEmail = new Map<string, Trip[]>();
  const hold = (email: string, trip: Trip) => heldByEmail.set(email, [...(heldByEmail.get(email) ?? []), trip]);
  for (const b of bookings) {
    if (b.status === null || !SYNC_STATUSES.includes(b.status)) {
      skipped.notEligible++;
      continue;
    }
    if (b.cancelState !== null) {
      skipped.cancelling++;
      continue;
    }
    if (disputed.has(b.id)) {
      skipped.disputed++;
      continue;
    }
    // Live bookings only (NULL = pre-034, treated as live everywhere).
    if (b.livemode === false) {
      skipped.testMode++;
      continue;
    }
    if (b.reslabLocationId !== null && testLots.has(b.reslabLocationId)) {
      skipped.testLot++;
      continue;
    }
    const email = normalizeEmail(b.email);
    if (!email) {
      skipped.noEmail++;
      continue;
    }
    if (suppressed.has(email)) {
      skipped.optedOut++;
      continue;
    }
    if (!isPathSafeEmail(email)) {
      skipped.unsafeAddress++;
      continue;
    }
    const checkIn = literalWallClock(b.checkIn);
    const checkOut = literalWallClock(b.checkOut);
    if (!checkIn || !checkOut) {
      skipped.invalidDates++;
      continue;
    }
    const prior = byBooking.get(b.id);
    if (prior?.status === "synced" || prior?.status === "failed" || (prior && prior.attempts >= MAX_ATTEMPTS)) {
      if (prior.status === "synced") skipped.alreadySynced++;
      else if (prior.status === "failed") skipped.failed++;
      else skipped.outOfAttempts++;
      hold(email, { checkIn, checkOut, airportCode: b.airportCode });
      continue;
    }
    const list = byEmail.get(email) ?? [];
    list.push({ b, email, checkIn, checkOut, attempts: prior?.attempts ?? 0 });
    byEmail.set(email, list);
  }

  const priorByEmail = new Map<string, Trip[]>();
  for (const t of options.priorTrips ?? []) {
    const checkIn = literalWallClock(t.checkIn);
    const checkOut = literalWallClock(t.checkOut);
    if (!checkIn || !checkOut) continue;
    const list = priorByEmail.get(t.email) ?? [];
    list.push({ checkIn, checkOut, airportCode: t.airportCode });
    priorByEmail.set(t.email, list);
  }

  const groups: ContactGroup[] = [];
  for (const [email, items] of byEmail) {
    // Names come from this run's latest booking (the ledger keeps none).
    const newest = items.reduce((a, b) => (b.checkIn > a.checkIn ? b : a));
    // The latest TRIP — among this run's bookings (pushed or held) AND the
    // address's earlier ones still valid — speaks for its airport and dates.
    const trips = [
      ...items.map((i) => ({ checkIn: i.checkIn, checkOut: i.checkOut, airportCode: i.b.airportCode })),
      ...(heldByEmail.get(email) ?? []),
      ...(priorByEmail.get(email) ?? []),
    ];
    const latest = trips.reduce((a, b) => (b.checkIn > a.checkIn ? b : a));
    const airport = linkableAirport(latest.airportCode);
    groups.push({
      email,
      firstName: newest.b.firstName?.trim() || null,
      lastName: newest.b.lastName?.trim() || null,
      segment: segmentKeyFor(latest.airportCode),
      properties: {
        ...(airport && { airport_code: airport.code }),
        last_checkin: latest.checkIn.slice(0, 10),
        last_checkout: latest.checkOut.slice(0, 10),
      },
      bookingIds: items.map((i) => i.b.id),
      attempts: Math.max(...items.map((i) => i.attempts)),
    });
  }
  return { groups, skipped };
}

// --- Clean-up: what Resend must stop doing -------------------------------------

/** Implied consent from a purchase lasts 24 months (CASL); a booking older
 *  than this no longer keeps its address in our segments. */
export const CONSENT_MONTHS = 24;

/** Booking statuses that end a synced booking's place in our segments. */
export const WITHDRAWN_STATUSES: readonly string[] = ["cancelled", "refunded", "payment_failed", "disputed"];

/** A resend_contact_syncs row (any status: a 'retry' or 'failed' row may
 *  still have reached Resend), as the clean-up reads it. */
export interface SyncedRow {
  bookingId: string;
  email: string;
  /** The segment this row put the contact in (null: unknown). */
  segmentId: string | null;
  unsubscribePushed: boolean;
  withdrawn: boolean;
}

export interface CleanupPlan {
  /** Push unsubscribed: true: an opt-out in any of our lists, or a Stripe
   *  dispute on one of the address's bookings. Then stamp
   *  unsubscribe_pushed_at on every row of the address (pushed once). */
  unsubscribe: Array<{ email: string; reason: "opted_out" | "disputed" }>;
  /** Take out of our segments (still subscribed): none of the address's
   *  synced bookings is still valid. Then stamp withdrawn_at on those rows. */
  removeFromSegments: Array<{ email: string; bookingIds: string[]; segmentIds: string[] }>;
  /** Withdrawn bookings whose contact stays as it is — the address still has
   *  a valid synced booking, or Resend already holds it unsubscribed: only
   *  withdrawn_at is stamped, so the row leaves the sweep for good. */
  withdrawOnly: string[];
}

const isWithdrawnStatus = (status: string | undefined) => status !== undefined && WITHDRAWN_STATUSES.includes(status);

/**
 * PURE. Decides the clean-up for the rows the sweep found:
 * - `rows`: the candidate rows (opted-out / disputed addresses not yet pushed,
 *   and withdrawn bookings not yet stamped) PLUS, for every address with a
 *   withdrawn booking, ALL of that address's synced rows — the "another valid
 *   booking" rule needs the whole picture;
 * - `bookingStatus`: the CURRENT bookings.status of every booking in `rows`
 *   that was read (a booking missing here counts as not valid);
 * - the disputes on record and the opted-out addresses.
 *
 * Why cancelled/refunded only REMOVES from segments and does not unsubscribe:
 * the person did not ask to stop hearing from us, and a later booking puts
 * them back in a segment. A dispute is a chargeback — we stop marketing to
 * that address entirely, as an opt-out. An address with another synced
 * booking still confirmed / completed keeps its contact as it is (a customer
 * is a customer; its segment is the latest synced trip's).
 */
export function planCleanup(
  rows: readonly SyncedRow[],
  bookingStatus: ReadonlyMap<string, string>,
  disputedBookingIds: ReadonlySet<string>,
  suppressed: ReadonlySet<string>,
  /** Bookings made more than CONSENT_MONTHS ago: they no longer keep the
   *  address in our segments (CASL implied consent), like a cancellation. */
  expiredBookingIds: ReadonlySet<string> = new Set()
): CleanupPlan {
  const plan: CleanupPlan = { unsubscribe: [], removeFromSegments: [], withdrawOnly: [] };
  const byEmail = new Map<string, Map<string, SyncedRow>>();
  for (const r of rows) {
    const list = byEmail.get(r.email) ?? new Map<string, SyncedRow>();
    list.set(r.bookingId, r); // one row per booking, whichever read found it
    byEmail.set(r.email, list);
  }
  for (const [email, byId] of byEmail) {
    const list = [...byId.values()];
    const status = (r: SyncedRow) => bookingStatus.get(r.bookingId);
    const disputed = list.some((r) => disputedBookingIds.has(r.bookingId) || status(r) === "disputed");
    const notPushed = list.some((r) => !r.unsubscribePushed);
    if (notPushed && (suppressed.has(email) || disputed)) {
      plan.unsubscribe.push({ email, reason: suppressed.has(email) ? "opted_out" : "disputed" });
      continue;
    }
    const ends = (r: SyncedRow) => isWithdrawnStatus(status(r)) || expiredBookingIds.has(r.bookingId);
    const pending = list.filter((r) => !r.withdrawn && ends(r));
    if (pending.length === 0) continue;
    const ids = pending.map((r) => r.bookingId);
    // Already unsubscribed in Resend: no broadcast reaches it; just close the rows.
    if (list.some((r) => r.unsubscribePushed)) {
      plan.withdrawOnly.push(...ids);
      continue;
    }
    const stillValid = list.some((r) => !r.withdrawn && status(r) !== undefined && !ends(r));
    if (stillValid) plan.withdrawOnly.push(...ids);
    else {
      // Only the segments our rows recorded (one per contact); none recorded,
      // or any row whose attempt did not finish (no segment: membership
      // unknown) → all three (the caller).
      const segmentIds = list.some((r) => !r.segmentId)
        ? []
        : [...new Set(list.map((r) => r.segmentId).filter((v): v is string => !!v))];
      plan.removeFromSegments.push({ email, bookingIds: ids, segmentIds });
    }
  }
  return plan;
}

/** retry = transient (429, 5xx, timeout, network); config = our key/domain
 *  (401/403, stop the run); permanent = Resend rejected this contact. */
export type SyncFailure = "retry" | "config" | "permanent";

export class ContactSyncError extends Error {
  constructor(
    message: string,
    readonly statusCode: number | undefined,
    readonly resendName: string | undefined
  ) {
    super(message);
    this.name = "ContactSyncError";
  }
}

export function classifySyncFailure(error: unknown): SyncFailure {
  if (!(error instanceof ContactSyncError)) return "retry";
  if (error.resendName === UNSAFE_ADDRESS) return "permanent";
  const c = error.statusCode;
  // 409: a create raced another (the contact now exists): the next run updates it.
  if (c === undefined || c === 409 || c === 429 || c >= 500) return "retry";
  if (c === 401 || c === 403) return "config";
  return "permanent";
}

/**
 * The Resend SDK (6.x) puts the address into the URL path UNENCODED
 * (`/contacts/${email}`, `/contacts/${email}/segments/${id}`). An address with
 * `#`, `?`, `/`, `%`, a backslash or whitespace would address a different
 * path, and the 404 that comes back would look like "no such contact". Such
 * addresses are never sent to those calls: the caller gets UNSAFE_ADDRESS
 * (permanent) or "unknown". Encoding them is not an option we can verify — the
 * API's handling of an encoded path segment is undocumented.
 */
export function isPathSafeEmail(email: string): boolean {
  return !/[#?/%\\\s]/.test(email);
}

export const UNSAFE_ADDRESS = "unsafe_address";

function assertPathSafe(email: string, label: string): void {
  if (!isPathSafeEmail(email)) {
    throw new ContactSyncError(`Resend ${label}: the address cannot be used in a Resend URL path`, undefined, UNSAFE_ADDRESS);
  }
}

type ResendResult = { error: { message: string; statusCode?: unknown; name?: unknown } | null };

/** Spacing for the trip-email Resend calls (contact sync, the next-trip
 *  pre-check and send): one call per RESEND_GAP_MS, about 1.8 a second.
 *  What it does NOT cover: it is per server instance, and the senders outside
 *  it (booking confirmations, the review and recovery emails, alerts) are not
 *  paced against it. Against a 2-a-second team limit that leaves little room
 *  for them while a paced run is busy; the crons are scheduled off each
 *  other's minutes for that reason. Check the team's limit in the Resend
 *  dashboard before switching the sync on, and raise this if it is 2. */
export const RESEND_GAP_MS = 550;
/** Wait before the one repeat of a call Resend answered 429. */
export const RATE_LIMIT_BACKOFF_MS = 1_000;
/** Time for one paced Resend call that does not answer: the gap, then the
 *  call's timeout. */
export const PACED_CALL_MAX_MS = RESEND_GAP_MS + CONTACT_CALL_TIMEOUT_MS;
/** Extra time one 429 costs: the back-off and the gap before the repeat (a
 *  429 comes back at once, so its first call costs almost nothing). */
export const RATE_LIMIT_REPEAT_MS = RATE_LIMIT_BACKOFF_MS + RESEND_GAP_MS;

/** Spaces calls out: each `wait()` resolves no sooner than `gapMs` after the
 *  previous one did. */
export function createPacer(gapMs: number): { wait: () => Promise<void> } {
  // Each caller BOOKS the next free slot before it sleeps, so two callers
  // that arrive together (overlapping crons on one instance) get distinct
  // slots instead of both reading the same `last` and firing at once.
  // A booked slot is never more than MAX_QUEUE gaps ahead: deeper means the
  // clock jumped backwards (or callers piled up), and waiting it out could
  // run past the function's deadline, so the queue restarts from now.
  const MAX_QUEUE = 8;
  let next = Number.NEGATIVE_INFINITY;
  return {
    async wait() {
      const now = Date.now();
      if (next - now > MAX_QUEUE * gapMs) next = now;
      const slot = Math.max(now, next);
      next = slot + gapMs;
      if (slot > now) await sleep(slot - now);
    },
  };
}

/** One pacer per server instance for every Resend call this module and the
 *  trip-email sends make (src/lib/trip-emails/ledger.ts sendTripEmail). */
export const resendPacer = createPacer(RESEND_GAP_MS);

const isRateLimited = (e: ResendResult["error"]) =>
  !!e && (e.statusCode === 429 || e.name === "rate_limit_exceeded");

/**
 * One Resend call: paced, bounded by CONTACT_CALL_TIMEOUT_MS, and repeated ONCE
 * after RATE_LIMIT_BACKOFF_MS when Resend answers 429 — a 429 means the call
 * was refused, not done, so the repeat is safe and uses no sync attempt. A
 * second 429 is returned to the caller (classified "retry").
 */
async function callResend<T extends ResendResult>(label: string, call: () => Promise<T>): Promise<T> {
  await resendPacer.wait();
  let r = await bounded(label, call());
  if (isRateLimited(r.error)) {
    await sleep(RATE_LIMIT_BACKOFF_MS);
    await resendPacer.wait();
    r = await bounded(label, call());
  }
  return r;
}

async function bounded<T extends ResendResult>(label: string, call: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new ContactSyncError(`Resend ${label} did not answer within ${CONTACT_CALL_TIMEOUT_MS} ms`, undefined, undefined)),
      CONTACT_CALL_TIMEOUT_MS
    );
  });
  try {
    return await Promise.race([call, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function toError(label: string, error: NonNullable<ResendResult["error"]>): ContactSyncError {
  return new ContactSyncError(
    `Resend ${label}: ${error.message}`,
    typeof error.statusCode === "number" ? error.statusCode : undefined,
    typeof error.name === "string" ? error.name : undefined
  );
}

const isNotFound = (e: NonNullable<ResendResult["error"]>) => e.statusCode === 404 || e.name === "not_found";

/** Removes the contact from one segment; "not a member" / no such contact is
 *  the outcome we wanted. Throws ContactSyncError. */
async function leaveSegment(email: string, segmentId: string): Promise<void> {
  assertPathSafe(email, "segment remove");
  const removed = await callResend("segment remove", () => resend.contacts.segments.remove({ email, segmentId }));
  if (removed.error && !isNotFound(removed.error)) throw toError("segment remove", removed.error);
}

/**
 * Update the contact by email; create it when Resend has none; then add it to
 * its segment and take it out of the OTHER segments of ours it was recorded
 * in (`recordedSegmentIds`: the segment_id of the address's ledger rows). When
 * Resend already had the contact but we recorded none (a ledger write that
 * failed, or a contact made by hand), it is taken out of the other two of our
 * segments to be sure: one contact = one of our segments; segments made by
 * hand in Resend are left alone. Names are only SET, never cleared (a missing
 * name leaves Resend's as it is), and `unsubscribed` is never touched, so an
 * unsubscribe made in Resend survives every sync. Throws ContactSyncError.
 */
export async function upsertContact(
  group: ContactGroup,
  segments: SegmentIds,
  recordedSegmentIds: readonly string[] = []
): Promise<void> {
  assertPathSafe(group.email, "contact update");
  const segmentId = segments[group.segment];
  const names = {
    ...(group.firstName && { firstName: group.firstName }),
    ...(group.lastName && { lastName: group.lastName }),
  };
  const updated = await callResend("contact update", () =>
    resend.contacts.update({ email: group.email, ...names, properties: group.properties })
  );
  if (updated.error) {
    if (!isNotFound(updated.error)) throw toError("contact update", updated.error);
    const created = await callResend("contact create", () =>
      resend.contacts.create({ email: group.email, ...names, properties: group.properties, segments: [{ id: segmentId }] })
    );
    if (created.error) throw toError("contact create", created.error);
    return;
  }
  const added = await callResend("segment add", () => resend.contacts.segments.add({ email: group.email, segmentId }));
  // Already in the segment is the outcome we wanted.
  if (added.error && added.error.statusCode !== 409) throw toError("segment add", added.error);
  // Added first, removed after: a fault in between leaves the contact in two
  // segments (retried next run), never in none.
  const ours = new Set(SEGMENT_KEYS.map((k) => segments[k]));
  const recorded = recordedSegmentIds.filter((id) => ours.has(id));
  const leave = recorded.length > 0 ? new Set(recorded) : ours;
  for (const id of leave) if (id !== segmentId) await leaveSegment(group.email, id);
}

/** Marks the address unsubscribed in Resend (every broadcast then skips it).
 *  No contact there is fine: nothing to send to. Throws ContactSyncError. */
export async function pushUnsubscribe(email: string): Promise<void> {
  assertPathSafe(email, "contact unsubscribe");
  const r = await callResend("contact unsubscribe", () => resend.contacts.update({ email, unsubscribed: true }));
  if (r.error && !isNotFound(r.error)) throw toError("contact unsubscribe", r.error);
}

/** Takes the address out of the given segments of ours — the ones its rows
 *  recorded; none recorded → all three (it stays a contact, still
 *  subscribed). Throws ContactSyncError. */
export async function removeFromOurSegments(
  email: string,
  segments: SegmentIds,
  recordedSegmentIds: readonly string[] = []
): Promise<void> {
  assertPathSafe(email, "segment remove");
  const ours = new Set(SEGMENT_KEYS.map((k) => segments[k]));
  const recorded = recordedSegmentIds.filter((id) => ours.has(id));
  for (const id of recorded.length > 0 ? new Set(recorded) : ours) await leaveSegment(email, id);
}

export type SubscriptionState = "subscribed" | "unsubscribed" | "absent" | "unknown";

/** Whether Resend holds this address as unsubscribed (an unsubscribe made
 *  from a broadcast lives only there). Paced; a 429 is waited out once.
 *  "unknown" when it can't be read, or when the address can't go in a Resend
 *  URL path (isPathSafeEmail) — the caller must not send then; `detail` says
 *  why (status and Resend error name, never the address). Never throws. */
export async function readResendSubscription(
  email: string
): Promise<{ state: SubscriptionState; detail?: string }> {
  if (!isPathSafeEmail(email)) return { state: "unknown", detail: UNSAFE_ADDRESS };
  try {
    const r = await callResend("contact get", () => resend.contacts.get({ email }));
    if (r.error) {
      if (isNotFound(r.error)) return { state: "absent" };
      return { state: "unknown", detail: `${String(r.error.statusCode ?? "?")}/${String(r.error.name ?? "?")}` };
    }
    const unsubscribed: unknown = r.data?.unsubscribed;
    if (typeof unsubscribed !== "boolean") return { state: "unknown", detail: "no unsubscribed flag in the answer" };
    return { state: unsubscribed ? "unsubscribed" : "subscribed" };
  } catch (error) {
    return { state: "unknown", detail: error instanceof Error ? error.message : String(error) };
  }
}

/** Contacts read per page (Resend's maximum). */
const LIST_PAGE = 100;

/**
 * Every address Resend holds as unsubscribed, across the account's contacts
 * (an unsubscribe from any broadcast), up to `maxPages` pages. Lowercased.
 * `complete` is false when there were more pages than that. Throws
 * ContactSyncError on a failed page (the caller copies nothing then).
 */
export async function listResendUnsubscribed(
  maxPages: number,
  hasTime: () => boolean = () => true
): Promise<{ emails: string[]; complete: boolean; stoppedFor?: "pages" | "time" }> {
  const out = new Set<string>();
  let after: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    if (!hasTime()) return { emails: [...out], complete: false, stoppedFor: "time" };
    const r = await callResend("contact list", () =>
      resend.contacts.list(after ? { limit: LIST_PAGE, after } : { limit: LIST_PAGE })
    );
    if (r.error) throw toError("contact list", r.error);
    const data = r.data?.data ?? [];
    for (const c of data) {
      const e = normalizeEmail(c.email);
      if (c.unsubscribed === true && e) out.add(e);
    }
    if (!r.data?.has_more || data.length === 0) return { emails: [...out], complete: true };
    after = data[data.length - 1].id;
  }
  return { emails: [...out], complete: false, stoppedFor: "pages" };
}
