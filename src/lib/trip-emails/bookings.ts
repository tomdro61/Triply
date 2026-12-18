import { z } from "zod";
import {
  customerEmbedSchema,
  type Guest,
  isGuestDrift,
  oneCustomer,
  readGuests,
  resolveRecipient,
  type Supabase,
} from "./shared";

/**
 * The bookings columns the three crons read, parsed with Zod (never cast), and
 * the booked-guest resolution every one of them shares.
 */

export const BOOKING_COLS =
  "id, status, cancel_state, check_in, check_out, created_at, location_name, location_address, airport_code, reslab_location_id, location_timezone, livemode, stripe_payment_intent_id, reslab_reservation_number, customers!inner(email, first_name, last_name, user_id)";

export const bookingRowSchema = z.object({
  id: z.string().uuid(),
  // No NOT NULL on bookings.status (migration 001): a NULL row is read, then
  // skipped by every selector as not eligible.
  status: z.string().nullable(),
  cancel_state: z.string().nullable(),
  check_in: z.string(),
  check_out: z.string(),
  created_at: z.string().nullable(),
  location_name: z.string(),
  location_address: z.string().nullable(),
  airport_code: z.string().nullable(),
  reslab_location_id: z.number().int().nullable(),
  location_timezone: z.string().nullable(),
  livemode: z.boolean().nullable(),
  stripe_payment_intent_id: z.string().nullable(),
  reslab_reservation_number: z.string(),
  customers: z.union([customerEmbedSchema, z.array(customerEmbedSchema)]).nullable(),
});

export type BookingRow = z.infer<typeof bookingRowSchema>;

export function parseBookingRows(raw: readonly unknown[]): { rows: BookingRow[]; invalid: number } {
  const rows: BookingRow[] = [];
  let invalid = 0;
  for (const r of raw) {
    const p = bookingRowSchema.safeParse(r);
    if (p.success) rows.push(p.data);
    else invalid++;
  }
  return { rows, invalid };
}

export interface WithRecipients {
  /** Each booking with who its email goes to (null = no usable address on record). */
  rows: Array<{ row: BookingRow; recipient: Guest | null }>;
  /** Checkout bookings without a readable guest snapshot: skipped, alarmed. */
  noGuest: string[];
  /** Guest checkouts whose address support corrected on the customers row:
   *  the corrected address is used (counted for the report). */
  corrected: number;
  /** The snapshot shape has likely drifted: the run must fail loudly. */
  drift: boolean;
}

/** Resolves every booking's recipient (src/lib/trip-emails/shared.ts
 *  resolveRecipient). Throws on a read error (the caller fails the run). */
export async function attachRecipients(supabase: Supabase, rows: readonly BookingRow[]): Promise<WithRecipients> {
  const pis = [...new Set(rows.map((r) => r.stripe_payment_intent_id).filter((v): v is string => !!v))];
  const guests = await readGuests(supabase, pis);
  const out: WithRecipients["rows"] = [];
  const noGuest: string[] = [];
  let corrected = 0;
  let withPi = 0;
  for (const row of rows) {
    if (row.stripe_payment_intent_id) withPi++;
    const r = resolveRecipient(row.stripe_payment_intent_id, oneCustomer(row.customers), guests);
    if (r === "no_guest") {
      noGuest.push(row.id);
      continue;
    }
    if (r?.corrected) corrected++;
    out.push({ row, recipient: r });
  }
  return { rows: out, noGuest, corrected, drift: isGuestDrift(noGuest.length, withPi) };
}
