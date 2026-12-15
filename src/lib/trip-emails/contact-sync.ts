import { resend } from "@/lib/resend/client";
import { linkableAirport, literalWallClock, normalizeEmail } from "./shared";

/**
 * Resend Contacts sync: each paid booking's guest becomes (or updates) a
 * Resend contact with first/last name and three properties, and is added to
 * ONE segment by airport (EWR, LAX, everything else). The selector is PURE;
 * the upsert is the only Resend I/O.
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
  status: string;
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
  };
}

export function selectContactSyncs(
  bookings: readonly SyncBookingRow[],
  ledger: readonly SyncLedgerRow[],
  options: { testLocationIds?: ReadonlySet<number>; suppressed?: ReadonlySet<string>; disputedBookingIds?: ReadonlySet<string> }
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
  };
  const testLots = options.testLocationIds ?? new Set<number>();
  const suppressed = options.suppressed ?? new Set<string>();
  const disputed = options.disputedBookingIds ?? new Set<string>();
  const byBooking = new Map(ledger.map((r) => [r.bookingId, r]));

  type Item = { b: SyncBookingRow; email: string; checkIn: string; checkOut: string; attempts: number };
  const byEmail = new Map<string, Item[]>();
  for (const b of bookings) {
    if (!SYNC_STATUSES.includes(b.status)) {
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
    const checkIn = literalWallClock(b.checkIn);
    const checkOut = literalWallClock(b.checkOut);
    if (!checkIn || !checkOut) {
      skipped.invalidDates++;
      continue;
    }
    const prior = byBooking.get(b.id);
    if (prior?.status === "synced") {
      skipped.alreadySynced++;
      continue;
    }
    if (prior?.status === "failed") {
      skipped.failed++;
      continue;
    }
    if (prior && prior.attempts >= MAX_ATTEMPTS) {
      skipped.outOfAttempts++;
      continue;
    }
    const list = byEmail.get(email) ?? [];
    list.push({ b, email, checkIn, checkOut, attempts: prior?.attempts ?? 0 });
    byEmail.set(email, list);
  }

  const groups: ContactGroup[] = [];
  for (const [email, items] of byEmail) {
    // The latest trip speaks for the contact (its airport, dates and names).
    const latest = items.reduce((a, b) => (b.checkIn > a.checkIn ? b : a));
    const airport = linkableAirport(latest.b.airportCode);
    groups.push({
      email,
      firstName: latest.b.firstName?.trim() || null,
      lastName: latest.b.lastName?.trim() || null,
      segment: segmentKeyFor(latest.b.airportCode),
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
  const c = error.statusCode;
  // 409: a create raced another (the contact now exists): the next run updates it.
  if (c === undefined || c === 409 || c === 429 || c >= 500) return "retry";
  if (c === 401 || c === 403) return "config";
  return "permanent";
}

type ResendResult = { error: { message: string; statusCode?: unknown; name?: unknown } | null };

async function bounded(label: string, call: Promise<ResendResult>): Promise<ResendResult> {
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

/**
 * Update the contact by email; create it when Resend has none; then add it to
 * its segment. Names are only SET, never cleared (a missing name leaves
 * Resend's as it is), and `unsubscribed` is never touched, so an unsubscribe
 * made in Resend survives every sync. Throws ContactSyncError.
 */
export async function upsertContact(group: ContactGroup, segmentId: string): Promise<void> {
  const names = {
    ...(group.firstName && { firstName: group.firstName }),
    ...(group.lastName && { lastName: group.lastName }),
  };
  const updated = await bounded(
    "contact update",
    resend.contacts.update({ email: group.email, ...names, properties: group.properties })
  );
  if (updated.error) {
    if (!isNotFound(updated.error)) throw toError("contact update", updated.error);
    const created = await bounded(
      "contact create",
      resend.contacts.create({ email: group.email, ...names, properties: group.properties, segments: [{ id: segmentId }] })
    );
    if (created.error) throw toError("contact create", created.error);
    return;
  }
  const added = await bounded("segment add", resend.contacts.segments.add({ email: group.email, segmentId }));
  // Already in the segment is the outcome we wanted.
  if (added.error && added.error.statusCode !== 409) throw toError("segment add", added.error);
}
