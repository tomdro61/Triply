import { z } from "zod";
import { format } from "date-fns";
import { TZDate } from "@date-fns/tz";
import { getAirportByCode } from "@/config/airports";
import { isValidTimeZone } from "@/lib/utils/time";
import type { createAdminClient } from "@/lib/supabase/server";

/**
 * Helpers shared by the pre-trip reminder, the next-trip email and the Resend
 * contact sync (all three crons follow src/app/api/cron/post-trip-review):
 * the booked-guest lookup, the opt-out read (fails closed), the disputes read,
 * and the lot-local wall-clock arithmetic.
 *
 * TIME RULE (CLAUDE.md): bookings.check_in / check_out are literal lot-local
 * wall clocks. They are never converted; only real instants ("now",
 * bookings.created_at) are projected into the lot's zone, and wall clocks are
 * compared as "YYYY-MM-DD HH:mm" strings or by calendar arithmetic on them.
 */

export type Supabase = Awaited<ReturnType<typeof createAdminClient>>;

export const DB_TIMEOUT_MS = 3_000;
export const dbSignal = () => AbortSignal.timeout(DB_TIMEOUT_MS);
/** PostgREST's default row cap; hitting it means rows may be missing. */
export const ROW_CAP = 1000;
/** Ids per `.in()` filter, so the request URL stays short. */
export const IN_CHUNK = 150;
/** Addresses per opt-out lookup; small enough that a full page means trouble. */
const SUPPRESSION_CHUNK = 50;
/** The most rows a cron's bookings read pages through; past it the run fails
 *  (500 + Sentry) rather than judge a partial set. */
export const BOOKINGS_READ_CAP = 10_000;

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function chunks<T>(xs: readonly T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

/** Lowercased + trimmed, or null when it is not a usable address. */
export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const e = raw.trim().toLowerCase();
  return EMAIL_RE.test(e) ? e : null;
}

/** Every page of a query in a stable order (the caller orders by a unique
 *  key last), up to `cap` rows. Throws on a read error, and when the rows run
 *  past `cap` — the caller fails closed instead of judging a partial set. */
export async function readAllPages(
  label: string,
  cap: number,
  page: (from: number, to: number) => PromiseLike<{ data: unknown[] | null; error: { message: string } | null }>
): Promise<unknown[]> {
  const rows: unknown[] = [];
  for (let from = 0; from <= cap; from += ROW_CAP) {
    const to = Math.min(from + ROW_CAP - 1, cap);
    const { data, error } = await page(from, to);
    if (error) throw new Error(`${label} read failed: ${error.message}`);
    const got = data ?? [];
    rows.push(...got);
    if (got.length < to - from + 1) break;
  }
  if (rows.length > cap) throw new Error(`${label} read exceeds ${cap} rows; refusing to judge a partial set`);
  return rows;
}

export function redact(s: string): string {
  return s.replace(/[^\s@<>()"',;]+@[^\s@<>()"',;]+/g, "[email]");
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// --- The booked guest ---------------------------------------------------------

export type Guest = {
  email: string;
  firstName: string | null;
  lastName: string | null;
  /** pending_bookings.user_id was null: nobody was signed in at checkout.
   *  That column has no foreign key, so it survives account deletion (unlike
   *  customers.user_id, ON DELETE SET NULL). Absent = not known. */
  guestCheckout?: boolean;
};

/** pending_bookings.customer — the guest the booking was made for. */
const guestSchema = z.object({
  stripe_payment_intent_id: z.string(),
  user_id: z.string().nullish(),
  customer: z
    .object({
      email: z.string(),
      firstName: z.string().nullable().optional(),
      lastName: z.string().nullable().optional(),
    })
    .passthrough(),
});

/** The booked guest per PaymentIntent, from the staged checkout payload.
 *  Throws on a read error: without it we could email the wrong person. */
export async function readGuests(supabase: Supabase, paymentIntentIds: string[]): Promise<Map<string, Guest>> {
  const out = new Map<string, Guest>();
  for (const ids of chunks(paymentIntentIds, IN_CHUNK)) {
    const { data, error } = await supabase
      .from("pending_bookings")
      .select("stripe_payment_intent_id, customer, user_id")
      .in("stripe_payment_intent_id", ids)
      .abortSignal(dbSignal());
    if (error) throw new Error(`pending_bookings read failed: ${error.message}`);
    for (const raw of data ?? []) {
      const p = guestSchema.safeParse(raw);
      // A malformed snapshot is treated like a missing one (the caller skips it).
      if (!p.success) continue;
      out.set(p.data.stripe_payment_intent_id, {
        email: p.data.customer.email,
        firstName: p.data.customer.firstName?.trim() || null,
        lastName: p.data.customer.lastName?.trim() || null,
        guestCheckout: p.data.user_id == null,
      });
    }
  }
  return out;
}

export type CustomerEmbed = {
  email: string | null;
  first_name?: string | null;
  last_name?: string | null;
  /** customers.user_id: null = a guest checkout; undefined = not read. */
  user_id?: string | null;
};

export const customerEmbedSchema = z.object({
  email: z.string().nullable(),
  first_name: z.string().nullish(),
  last_name: z.string().nullish(),
  user_id: z.string().nullable().optional(),
});

/** PostgREST returns a many-to-one embed as an object; accept an array too. */
export function oneCustomer(c: CustomerEmbed | CustomerEmbed[] | null): CustomerEmbed | null {
  return Array.isArray(c) ? (c[0] ?? null) : c;
}

/**
 * Who a booking's email goes to:
 * - a checkout booking: the booked guest from the staged checkout payload (a
 *   signed-in account can book for someone else, and its customers row keeps
 *   the account holder's address). EXCEPT a GUEST checkout (nobody signed in
 *   at checkout, pending_bookings.user_id NULL, AND customers.user_id NULL: a
 *   deleted account also leaves customers.user_id NULL, so that alone is not
 *   enough): its customers row was found or created by the address typed at
 *   checkout, so it IS the guest, and when support corrects a mistyped
 *   address only that row changes. A valid customers address that differs
 *   from the snapshot therefore wins (`corrected: true`); the names stay the
 *   snapshot's. A missing snapshot → "no_guest" (the caller skips it rather
 *   than email the wrong person).
 * - a booking with no PaymentIntent at all (manual recoveries): the customers row.
 */
export function resolveRecipient(
  paymentIntentId: string | null,
  customer: CustomerEmbed | null,
  guests: ReadonlyMap<string, Guest>
): (Guest & { corrected?: true }) | "no_guest" | null {
  if (paymentIntentId) {
    const guest = guests.get(paymentIntentId);
    if (!guest) return "no_guest";
    if (guest.guestCheckout === true && customer && customer.user_id === null) {
      const corrected = normalizeEmail(customer.email);
      if (corrected && corrected !== normalizeEmail(guest.email)) return { ...guest, email: corrected, corrected: true };
    }
    return guest;
  }
  if (!customer?.email) return null;
  return {
    email: customer.email,
    firstName: customer.first_name?.trim() || null,
    lastName: customer.last_name?.trim() || null,
  };
}

/** Most checkout bookings missing a snapshot means the payload shape drifted. */
export function isGuestDrift(noGuest: number, withPaymentIntent: number): boolean {
  return noGuest >= 2 && noGuest * 2 > withPaymentIntent;
}

// --- Opt-outs and disputes (fail closed) -----------------------------------------

/** The sources of the view email_optouts (migration 053). */
export type OptoutSource = "trip" | "review" | "recovery" | "newsletter" | "waitlist" | "dispute";
/** Every opt-out list: the review email, the recovery email, the next-trip
 *  email, the newsletter, the waitlist. */
export const ALL_OPTOUT_LISTS: readonly OptoutSource[] = ["trip", "review", "recovery", "newsletter", "waitlist"];
/** Marketing to a customer (the next-trip email, the Resend segments): every
 *  opt-out list plus any address with a Stripe dispute on record. */
export const MARKETING_SUPPRESSION: readonly OptoutSource[] = [...ALL_OPTOUT_LISTS, "dispute"];

/**
 * Lowercased addresses in the view email_optouts (migration 053: the five
 * opt-out lists and disputed bookings' addresses, every one normalized as
 * lower(btrim(email))) for the given sources. The ONE opt-out reader: every
 * email cron calls it with the sources that apply to it. `emails` must be
 * normalized (normalizeEmail). Throws on any read error or a full page (fail
 * closed: nothing is sent).
 */
export async function readSuppressed(
  supabase: Supabase,
  emails: readonly string[],
  sources: readonly OptoutSource[] = ALL_OPTOUT_LISTS
): Promise<Set<string>> {
  const out = new Set<string>();
  const rows = z.array(z.object({ email: z.string() }));
  const asked = [...new Set(emails.map(normalizeEmail).filter((e): e is string => !!e))];
  for (const batch of chunks(asked, SUPPRESSION_CHUNK)) {
    const { data, error } = await supabase
      .from("email_optouts")
      .select("email")
      .in("email", batch)
      .in("source", [...sources])
      .limit(ROW_CAP)
      .abortSignal(dbSignal());
    if (error) throw new Error(`email_optouts read failed: ${error.message}`);
    // One address can have many rows (a waitlist row per trip, several
    // disputes): a page that comes back full may have cut some off.
    if ((data ?? []).length >= ROW_CAP) throw new Error(`email_optouts read hit the ${ROW_CAP}-row cap; opt-outs may be incomplete`);
    for (const r of rows.parse(data ?? [])) out.add(r.email);
  }
  return out;
}

/** Every booking id with a Stripe dispute on record (the table is small; paged,
 *  fails closed). */
export async function readAllDisputedBookingIds(supabase: Supabase): Promise<Set<string>> {
  const rows = await readAllPages("disputes", BOOKINGS_READ_CAP, (f, t) =>
    // stripe_dispute_id (the primary key) last: one booking can have several
    // disputes, and paging on a non-unique order can skip rows at a page edge.
    supabase
      .from("disputes")
      .select("booking_id")
      .order("booking_id")
      .order("stripe_dispute_id")
      .range(f, t)
      .abortSignal(dbSignal())
  );
  const out = new Set<string>();
  for (const r of z.array(z.object({ booking_id: z.string().nullable() })).parse(rows)) if (r.booking_id) out.add(r.booking_id);
  return out;
}

/** Booking ids that have ever had a Stripe dispute (the disputes table keeps the
 *  row after a won dispute changes the booking's status back). Throws on a read
 *  error (fail closed). */
export async function readDisputedBookingIds(supabase: Supabase, bookingIds: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const ids of chunks(bookingIds, IN_CHUNK)) {
    const { data, error } = await supabase
      .from("disputes")
      .select("booking_id")
      .in("booking_id", ids)
      .abortSignal(dbSignal());
    if (error) throw new Error(`disputes read failed: ${error.message}`);
    for (const r of z.array(z.object({ booking_id: z.string().nullable() })).parse(data ?? [])) {
      if (r.booking_id) out.add(r.booking_id);
    }
  }
  return out;
}

// --- Lot-local wall clocks -------------------------------------------------------

/** The lot's IANA zone: bookings.location_timezone, else the airport's, else null. */
export function lotZone(locationTimezone: string | null, airportCode: string | null): string | null {
  if (isValidTimeZone(locationTimezone)) return locationTimezone;
  const airportZone = airportCode ? getAirportByCode(airportCode)?.timezone : undefined;
  return isValidTimeZone(airportZone) ? airportZone : null;
}

/** A real instant as a "YYYY-MM-DD HH:mm" wall clock in `zone`. */
export function wallClockAt(instantMs: number, zone: string): string {
  return format(new TZDate(instantMs, zone), "yyyy-MM-dd HH:mm");
}

const WALL_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** "2026-12-16T10:00:00" / "2026-12-16 10:00:00" → "2026-12-16 10:00", or null.
 *  String work only; range-checked so an overflowing value is refused. */
export function literalWallClock(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const m = WALL_RE.exec(raw);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  const probe = new Date(Date.UTC(y, mo - 1, d, h, mi));
  if (probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d || h > 23 || mi > 59) return null;
  return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}`;
}

/** Calendar arithmetic on a literal "YYYY-MM-DD". */
export function addDays(date: string, days: number): string {
  const m = DATE_RE.exec(date);
  if (!m) throw new Error(`addDays: not YYYY-MM-DD: ${date}`);
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days)).toISOString().slice(0, 10);
}

/** Minutes from wall clock `a` to wall clock `b` (both "YYYY-MM-DD HH:mm"),
 *  as plain calendar arithmetic — no zone, so a DST night counts as 24 h. */
export function minutesBetween(a: string, b: string): number {
  const toMs = (w: string) => {
    const m = WALL_RE.exec(w);
    if (!m) throw new Error(`minutesBetween: not a wall clock: ${w}`);
    return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  };
  return Math.round((toMs(b) - toMs(a)) / 60_000);
}

/** Whole calendar days from `from` to `to` (both "YYYY-MM-DD"). */
export function daysBetween(from: string, to: string): number {
  return Math.round(minutesBetween(`${from} 00:00`, `${to} 00:00`) / 1440);
}

/** An airport code we sell and can link to, or null ("RESLAB", unknown, hidden). */
export function linkableAirport(code: string | null): { code: string; name: string; city: string } | null {
  if (!code) return null;
  const airport = getAirportByCode(code);
  return airport && airport.enabled && !airport.isTest && !airport.isSeaport
    ? { code: airport.code, name: airport.name, city: airport.city }
    : null;
}

export function appBase(): string {
  return (process.env.NEXT_PUBLIC_APP_URL || "https://www.triplypro.com").replace(/\/$/, "");
}

/** Every link in these emails carries the same UTM triple (utm_medium=email so
 *  our attribution classifier and GA4 both file the visit under Email). */
export function withUtm(url: URL, campaign: "pre_trip" | "next_trip", content?: string): string {
  url.searchParams.set("utm_source", "triply");
  url.searchParams.set("utm_medium", "email");
  url.searchParams.set("utm_campaign", campaign);
  if (content) url.searchParams.set("utm_content", content);
  return url.toString();
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
