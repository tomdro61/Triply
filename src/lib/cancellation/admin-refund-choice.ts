/**
 * The admin cancel dialog's refund choice (Tom, Dec 20, 2026: "That's not clear
 * at all"). One radio list replaces a checkbox and two buttons; each choice
 * maps to exactly one request-flag pair for `POST /api/admin/bookings/cancel`,
 * whose refund math is unchanged and still works the money out from Stripe.
 *
 * Client-safe: imported by a "use client" page, so no server imports here.
 *
 * The figures are ESTIMATES from the booking row. The route refunds Stripe's
 * `amount_received` − what it withholds − anything already refunded, and
 * releases an uncaptured hold whole; the row can't know those, so the dialog
 * labels these "about" and never puts one on the button (plan review, Dec 20:
 * `cancel-preview/route.ts` refuses row-based quotes for the same reason).
 */

import { parseMoneyColumn, pgWholesaleWithheld } from "@/lib/utils/money";
import { pgWholesaleForRow } from "@/lib/cancellation/refund-math";
import type { CancellabilityResult } from "@/lib/cancellation/eligibility";

/**
 * keep_fee   → the standard cancel: the Triply service fee (and, on a Park Guard
 *              booking, PG's non-refundable wholesale) is kept.
 * refund_fee → the policy ("free cancellation") refund: the fee comes back; the
 *              PG wholesale is still kept, exactly like an online cancel.
 * refund_all → everything, PG wholesale included (Triply eats it): the lot
 *              turned the customer away. Park Guard bookings only; without PG
 *              it is the same money as refund_fee.
 */
export type AdminRefundChoice = "keep_fee" | "refund_fee" | "refund_all";

/** The money columns the estimate reads (strings from PostgREST `numeric`). */
export interface AdminRefundRow {
  grand_total: string | number | null | undefined;
  triply_service_fee: string | number | null | undefined;
  protection_plan: string | null | undefined;
  protection_plan_price: string | number | null | undefined;
  protection_plan_wholesale: string | number | null | undefined;
  due_at_location: string | number | null | undefined;
  discount_amount: string | number | null | undefined;
}

export interface AdminRefundOption {
  choice: AdminRefundChoice;
  /** Estimated refund in CENTS; null when the row's total can't be read. */
  refundCents: number | null;
  /** The service fee this choice keeps, CENTS (0 when it refunds it). */
  keptFeeCents: number;
  /** Park Guard's wholesale this choice keeps, CENTS (0 when none / refund_all). */
  keptParkGuardCents: number;
}

const cents = (v: string | number | null | undefined): number => Math.round(parseMoneyColumn(v) * 100);

/** The Triply service fee on the row, in CENTS. */
export const serviceFeeCents = (row: Pick<AdminRefundRow, "triply_service_fee">): number =>
  cents(row.triply_service_fee);

/** True when the value is a real number (parseMoneyColumn would turn garbage into 0). */
const readable = (v: string | number | null | undefined): boolean =>
  typeof v === "number" ? Number.isFinite(v) : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v));

/** Park Guard was bought: the route's own rule (`!!booking.protection_plan`). */
export const hasParkGuard = (row: Pick<AdminRefundRow, "protection_plan">): boolean => !!row.protection_plan;

/**
 * What the customer paid online, in CENTS, from the row: parking total + Triply
 * service fee + Park Guard premium − due at the lot − promo discount, never
 * negative. The dialog's "Paid online" line. Each part is rounded to cents
 * before adding. null when `grand_total` can't be read (the estimate would be
 * meaningless).
 */
export function paidOnlineCents(row: AdminRefundRow): number | null {
  if (!readable(row.grand_total)) return null;
  const total =
    cents(row.grand_total) +
    cents(row.triply_service_fee) +
    cents(row.protection_plan_price) -
    cents(row.due_at_location) -
    cents(row.discount_amount);
  return Math.max(0, total);
}

/**
 * Park Guard's non-refundable wholesale a keep_fee / refund_fee cancel
 * withholds, in CENTS: the same helpers and the same rule as the route
 * (`min(row wholesale, premium)`; a PG row with no wholesale withholds 0).
 */
export function parkGuardKeptCents(row: AdminRefundRow): number {
  if (!hasParkGuard(row)) return 0;
  const { wholesaleDollars } = pgWholesaleForRow(row);
  return Math.round(pgWholesaleWithheld(parseMoneyColumn(row.protection_plan_price), wholesaleDollars) * 100);
}

/** A PG row with no wholesale recorded: nothing is withheld (Triply absorbs it). */
export const parkGuardWholesaleMissing = (row: AdminRefundRow): boolean => pgWholesaleForRow(row).missing;

/**
 * The choices to offer, in display order. Choices that would move the same
 * money as another are left out:
 *   - keep_fee when the service fee is $0 (same as refund_fee);
 *   - refund_all without Park Guard, or when nothing of PG is withheld.
 * refund_fee is always offered.
 */
export function adminRefundOptions(row: AdminRefundRow): AdminRefundOption[] {
  const paid = paidOnlineCents(row);
  const fee = serviceFeeCents(row);
  const pgKept = parkGuardKeptCents(row);
  const refund = (kept: number): number | null => (paid === null ? null : Math.max(0, paid - kept));

  const options: AdminRefundOption[] = [];
  if (fee > 0) {
    options.push({ choice: "keep_fee", refundCents: refund(fee + pgKept), keptFeeCents: fee, keptParkGuardCents: pgKept });
  }
  options.push({ choice: "refund_fee", refundCents: refund(pgKept), keptFeeCents: 0, keptParkGuardCents: pgKept });
  if (hasParkGuard(row) && pgKept > 0) {
    options.push({ choice: "refund_all", refundCents: refund(0), keptFeeCents: 0, keptParkGuardCents: 0 });
  }
  return options;
}

/**
 * The choice pre-selected when the dialog opens, from the free-cancellation
 * rule (more than 24 h before check-in, lot time: the self-cancel's own check):
 * refund the fee when it applies, else keep it. When keep_fee isn't offered
 * (a $0 fee), refund_fee: the same money. Never refund_all.
 */
export function defaultAdminRefundChoice(row: AdminRefundRow, policy: CancellabilityResult): AdminRefundChoice {
  if (policy.cancellable) return "refund_fee";
  return adminRefundOptions(row).some((o) => o.choice === "keep_fee") ? "keep_fee" : "refund_fee";
}

/** Why the policy pre-selected what it did, in the lot's time. */
export function policyReasonText(policy: CancellabilityResult): string {
  switch (policy.reason) {
    case "ok":
      return "More than 24 hours before check-in (lot time): free cancellation, the same as an online cancel.";
    case "within_24h":
      return "Less than 24 hours before check-in, or check-in has passed (lot time): the service fee is normally kept.";
    case "unknown_timezone":
      return "The lot's time zone is unknown, so the 24-hour rule can't be checked: the service fee is normally kept.";
    case "bad_timestamp":
      return "The check-in time can't be read, so the 24-hour rule can't be checked: the service fee is normally kept.";
  }
}

/** The three flag pairs the route accepts; both true (a 400) can't be built. */
export type AdminRefundFlags =
  | { refundServiceFee: false; refundServiceFeeOnly: false }
  | { refundServiceFee: false; refundServiceFeeOnly: true }
  | { refundServiceFee: true; refundServiceFeeOnly: false };

/**
 * The request flags for a choice. Throws on refund_all for a booking without
 * Park Guard: the dialog never offers it there, so reaching it is a bug, not a
 * request to send.
 */
export function adminRefundRequestFlags(
  choice: AdminRefundChoice,
  row: Pick<AdminRefundRow, "protection_plan">,
): AdminRefundFlags {
  switch (choice) {
    case "keep_fee":
      return { refundServiceFee: false, refundServiceFeeOnly: false };
    case "refund_fee":
      return { refundServiceFee: false, refundServiceFeeOnly: true };
    case "refund_all":
      if (!hasParkGuard(row)) throw new Error("refund_all is only for Park Guard bookings");
      return { refundServiceFee: true, refundServiceFeeOnly: false };
  }
}
