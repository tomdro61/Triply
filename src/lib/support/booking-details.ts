import { z } from "zod";
import { isTestBooking } from "@/config/admin";
import { parseMoneyColumn } from "@/lib/utils/money";

/**
 * The booking a support ticket is about, shaped for the ticket panel on
 * /admin/support so the team can answer without opening /admin/bookings.
 * Admin-only (the route checks ADMIN_EMAILS); never sent to a customer.
 */

/**
 * The bookings columns the support panel reads (plus the customer join).
 * NOT the staff cancellation note: it lives in `booking_cancellation_notes`
 * (migration 032), service-role only, because customers can read every column
 * of their own bookings row. The route reads it separately.
 * `livemode` and `reslab_location_id` decide isTestBooking: staging and
 * previews write to this same table, so a ticket's number can reach a test row.
 */
export const SUPPORT_BOOKING_COLUMNS =
  "id, reslab_reservation_number, status, livemode, reslab_location_id, inventory_source, location_name, location_address, airport_code, check_in, check_out, subtotal, grand_total, triply_service_fee, due_at_location, discount_amount, promo_code, protection_plan, protection_plan_price, vehicle_info, vehicle_size_label, vehicle_surcharge_cents, vehicle_surcharge_tax_cents, cancellation_reason, cancelled_by, created_at, customers(email, first_name, last_name, phone)";

type Money = string | number | null | undefined;

export interface SupportBookingRow {
  id: string;
  reslab_reservation_number: string;
  status: string | null;
  /** Required (not optional), so a fixture or select that drops them fails to compile. */
  livemode: boolean | null;
  reslab_location_id: number | null;
  inventory_source?: string | null;
  location_name: string;
  location_address?: string | null;
  airport_code?: string | null;
  check_in: string;
  check_out: string;
  subtotal?: Money;
  grand_total?: Money;
  triply_service_fee?: Money;
  due_at_location?: Money;
  discount_amount?: Money;
  promo_code?: string | null;
  protection_plan?: string | null;
  protection_plan_price?: Money;
  vehicle_info?: {
    make?: string | null;
    model?: string | null;
    color?: string | null;
    licensePlate?: string | null;
    state?: string | null;
  } | null;
  vehicle_size_label?: string | null;
  vehicle_surcharge_cents?: number | null;
  vehicle_surcharge_tax_cents?: number | null;
  cancellation_reason?: string | null;
  cancelled_by?: string | null;
  /** TIMESTAMPTZ DEFAULT now(), but nullable in migration 001. */
  created_at: string | null;
  customers?:
    | { email: string | null; first_name: string | null; last_name: string | null; phone: string | null }
    | Array<{ email: string | null; first_name: string | null; last_name: string | null; phone: string | null }>
    | null;
}

export interface SupportBookingDetails {
  id: string;
  reservationNumber: string;
  status: string | null;
  /**
   * A staging / Stripe test-mode booking, or one at a test lot (isTestBooking).
   * Not real money, and hidden by the Bookings page's default "live" filter.
   */
  isTest: boolean;
  inventorySource: "direct" | "reslab";
  locationName: string;
  locationAddress: string | null;
  airportCode: string | null;
  checkIn: string;
  checkOut: string;
  customer: { name: string; email: string | null; phone: string | null };
  /** True when the booking's customer email equals the ticket's (case-insensitive). */
  emailMatchesTicket: boolean;
  vehicle: { description: string | null; plate: string | null; sizeLabel: string | null };
  money: {
    /**
     * The charge rebuilt from the row: the same sum the Bookings modal shows as
     * "Paid online" (not read from Stripe). null when grand_total is unreadable
     * or the sum comes out negative, where the modal shows $0.00: the panel
     * says the figures don't add up instead of a believable $0.00.
     */
    paidOnline: number | null;
    dueAtLocation: number;
    /** Direct lots only: the oversized-vehicle estimate paid AT THE LOT. */
    atLotEstimate: number;
    discount: number;
    promoCode: string | null;
  };
  /** price null = not recorded on the row (the modal's "Price not recorded"). */
  protection: { plan: string; price: number | null } | null;
  /** Set only when the booking is cancelled or refunded (the modal's rule). */
  cancellation: {
    reason: string | null;
    /** null = none, or unavailable (see noteUnavailable). */
    note: string | null;
    /** The notes table couldn't be read: say so rather than imply "no note". */
    noteUnavailable: boolean;
    by: string | null;
  } | null;
  bookedAt: string | null;
}

const clean = (v: string | null | undefined): string | null => {
  const t = (v ?? "").trim();
  return t ? t : null;
};

/** A money column that must be present: a finite number, or null (absent / unreadable). */
function strictMoney(v: Money): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string" || v.trim() === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** "cancelled" and "refunded" are both a cancelled booking (a refunding cancel sets "refunded"). */
export function isCancelledStatus(status: string | null): boolean {
  return status === "cancelled" || status === "refunded";
}

export interface CancellationNote {
  note: string | null;
  unavailable: boolean;
}

export function toSupportBookingDetails(
  row: SupportBookingRow,
  ticketEmail: string,
  cancellationNote: CancellationNote = { note: null, unavailable: false }
): SupportBookingDetails {
  const c = Array.isArray(row.customers) ? row.customers[0] ?? null : row.customers ?? null;
  const ownerEmail = clean(c?.email);
  const name = [clean(c?.first_name), clean(c?.last_name)].filter(Boolean).join(" ");

  // "Paid online", the /admin/bookings modal's sum: grand_total (the parking
  // total before the promo; on a direct lot, subtotal + tax) + Triply service
  // fee + protection premium − due at location − promo discount. The optional
  // parts count as 0 when absent (as in the modal); grand_total must be there.
  // One difference: the modal floors a negative sum at $0.00, this returns null.
  const serviceFee = parseMoneyColumn(row.triply_service_fee);
  const premium = parseMoneyColumn(row.protection_plan_price);
  const dueAtLocation = parseMoneyColumn(row.due_at_location);
  const discount = parseMoneyColumn(row.discount_amount);
  const grandTotal = strictMoney(row.grand_total);
  const sum = grandTotal === null ? null : grandTotal + serviceFee + premium - dueAtLocation - discount;
  // Round to cents BEFORE the sign check: a sum that should be exactly 0 can
  // come out as -4e-16 in floating point.
  const cents = sum === null ? null : Math.round(sum * 100) / 100;
  const paidOnline = cents === null || cents < 0 ? null : cents === 0 ? 0 : cents;
  const direct = row.inventory_source === "direct";
  const atLotEstimate = direct
    ? ((row.vehicle_surcharge_cents ?? 0) + (row.vehicle_surcharge_tax_cents ?? 0)) / 100
    : 0;

  const v = row.vehicle_info ?? null;
  const description = [clean(v?.color), clean(v?.make), clean(v?.model)].filter(Boolean).join(" ") || null;
  const plate = clean(v?.licensePlate) ? [clean(v?.licensePlate), clean(v?.state)].filter(Boolean).join(" · ") : null;

  const plan = clean(row.protection_plan);
  const cancelled = isCancelledStatus(row.status);

  return {
    id: row.id,
    reservationNumber: row.reslab_reservation_number,
    status: row.status,
    isTest: isTestBooking(row),
    inventorySource: direct ? "direct" : "reslab",
    locationName: row.location_name,
    locationAddress: clean(row.location_address),
    airportCode: clean(row.airport_code),
    checkIn: row.check_in,
    checkOut: row.check_out,
    customer: { name: name || "—", email: ownerEmail, phone: clean(c?.phone) },
    emailMatchesTicket: !!ownerEmail && ownerEmail.toLowerCase() === ticketEmail.trim().toLowerCase(),
    vehicle: { description, plate, sizeLabel: clean(row.vehicle_size_label) },
    money: { paidOnline, dueAtLocation, atLotEstimate, discount, promoCode: clean(row.promo_code) },
    protection: plan && plan !== "none" ? { plan, price: strictMoney(row.protection_plan_price) } : null,
    // A reason can be on a booking whose cancel didn't go through (it is
    // written first, cleared best-effort): only a cancelled status counts.
    cancellation: cancelled
      ? {
          reason: clean(row.cancellation_reason),
          note: clean(cancellationNote.note),
          noteUnavailable: cancellationNote.unavailable,
          by: clean(row.cancelled_by),
        }
      : null,
    bookedAt: row.created_at,
  };
}

/**
 * The money line, worded for what support may tell a customer. The figure is
 * rebuilt from the booking row, so it is the ORIGINAL charge: a refund is
 * usually smaller (an admin cancel keeps the service fee, the Park Guard
 * wholesale is withheld, a Stripe-dashboard refund can be any amount) and is
 * not stored here. A failed payment was never captured.
 */
export function chargeLine(b: Pick<SupportBookingDetails, "status" | "cancellation" | "money">): {
  label: string;
  amount: number | null;
  note: string | null;
} {
  if (b.status === "payment_failed") {
    return { label: "Paid online", amount: null, note: "Not captured (the payment failed). Check Stripe." };
  }
  if (b.status === "disputed") {
    // Nothing moves a booking off "disputed" when the dispute closes (won,
    // lost, an inquiry that never became a chargeback), so don't say it is open.
    return {
      label: "Original charge",
      amount: b.money.paidOnline,
      note:
        "A dispute was filed on this charge; it may have closed since. Check it in Stripe before promising or refusing a refund." +
        (b.money.paidOnline === null ? " The booking's figures also don't add up." : ""),
    };
  }
  if (b.money.paidOnline === null) {
    return {
      label: "Paid online",
      amount: null,
      note: "The booking's figures don't add up. Check the charge in Stripe before quoting an amount.",
    };
  }
  if (b.cancellation) {
    return {
      label: "Original charge",
      amount: b.money.paidOnline,
      note: "The refund amount isn't shown here. Check Stripe before quoting it.",
    };
  }
  return { label: "Paid online", amount: b.money.paidOnline, note: null };
}

/**
 * The cancellation heading: what the row records, nothing more. It never says
 * the reservation with the lot was released, because no row column records
 * that: the admin cancel route still refunds and sets the status when the
 * ResLab cancel fails (the admin sees a one-off partial-cancel message).
 *
 * "system" is the Stripe webhook recording a refund made outside the app
 * (dashboard, dispute, partner): for a ResLab lot nothing cancelled the
 * reservation at all, so say so. A refund with no recorded canceller may be
 * the same. A direct lot is different: that webhook sends the lot its cancel
 * notice itself (failures alert separately), so no caution there.
 */
export function cancellationHeadline(
  status: string | null,
  by: string | null,
  inventorySource: "direct" | "reslab"
): { title: string; caution: string | null } {
  if (status !== "refunded") return { title: by ? `Cancelled by ${by}` : "Cancelled", caution: null };
  if (by === "admin" || by === "customer") return { title: `Cancelled and refunded by ${by}`, caution: null };
  return {
    title: by === "system" ? "Refunded outside the app (Stripe)" : "Refunded",
    caution:
      inventorySource === "direct"
        ? null
        : "Nothing records that the reservation with the lot was cancelled. Confirm it with the lot before telling the customer it is.",
  };
}

/** Only a confirmed booking gets the "Cancel or refund" link: the admin cancel route refuses any other status. */
export function isActiveStatus(status: string | null): boolean {
  return status === "confirmed";
}

/**
 * Whether the lot may still collect what is due there: a confirmed booking,
 * or a disputed one (a dispute cancels nothing at the lot). Not after a
 * cancel or a failed payment, nor once the stay is completed.
 */
export function lotMayCollect(status: string | null): boolean {
  return status === "confirmed" || status === "disputed";
}

/**
 * The route's answer, checked on the client: a missing field or a wrong type
 * is a failure (extra fields are dropped), never "no booking", and never a
 * half-object that crashes the panel while rendering.
 */
const detailsSchema = z.object({
  id: z.string(),
  reservationNumber: z.string(),
  status: z.string().nullable(),
  isTest: z.boolean(),
  inventorySource: z.enum(["direct", "reslab"]),
  locationName: z.string(),
  locationAddress: z.string().nullable(),
  airportCode: z.string().nullable(),
  checkIn: z.string(),
  checkOut: z.string(),
  customer: z.object({ name: z.string(), email: z.string().nullable(), phone: z.string().nullable() }),
  emailMatchesTicket: z.boolean(),
  vehicle: z.object({ description: z.string().nullable(), plate: z.string().nullable(), sizeLabel: z.string().nullable() }),
  money: z.object({
    paidOnline: z.number().nullable(),
    dueAtLocation: z.number(),
    atLotEstimate: z.number(),
    discount: z.number(),
    promoCode: z.string().nullable(),
  }),
  protection: z.object({ plan: z.string(), price: z.number().nullable() }).nullable(),
  cancellation: z
    .object({ reason: z.string().nullable(), note: z.string().nullable(), noteUnavailable: z.boolean(), by: z.string().nullable() })
    .nullable(),
  bookedAt: z.string().nullable(),
}) satisfies z.ZodType<SupportBookingDetails>;

// `satisfies` only catches a schema LOOSER than the interface; this also fails
// the build when it is STRICTER (e.g. z.string() for a field that can be null,
// which would reject a real booking at runtime).
type SchemaMatchesInterface = [z.infer<typeof detailsSchema>] extends [SupportBookingDetails]
  ? [SupportBookingDetails] extends [z.infer<typeof detailsSchema>]
    ? true
    : false
  : false;
const schemaMatchesInterface: SchemaMatchesInterface = true;
void schemaMatchesInterface;

const answerSchema = z.object({ booking: detailsSchema.nullable() });

export function parseBookingAnswer(data: unknown): { ok: true; booking: SupportBookingDetails | null } | { ok: false } {
  const parsed = answerSchema.safeParse(data);
  return parsed.success ? { ok: true, booking: parsed.data.booking } : { ok: false };
}

/** What the person at the desk should do, by HTTP status (never the server's bare word). */
export function bookingFailureMessage(status: number): string {
  if (status === 401) return "Your session expired. Sign in again, then reopen the ticket.";
  if (status === 403) return "Only team admins can see bookings here.";
  if (status === 404) return "This ticket no longer exists. Refresh the list.";
  return `Couldn't load the booking (error ${status}). Try again, or look it up in Bookings.`;
}
