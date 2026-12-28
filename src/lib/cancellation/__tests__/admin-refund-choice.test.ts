import { describe, it, expect } from "vitest";
import {
  adminRefundOptions,
  adminRefundRequestFlags,
  defaultAdminRefundChoice,
  paidOnlineCents,
  parkGuardKeptCents,
  parkGuardWholesaleMissing,
  policyReasonText,
  serviceFeeCents,
  type AdminRefundRow,
} from "../admin-refund-choice";
import type { CancellabilityResult } from "../eligibility";

// The booking in Tom's Dec 20 screenshot: $98.45 + $2.46 fees + $0 tax = $100.91
// parking total, $6.05 service fee, no Park Guard, paid online $106.96.
const NO_PG: AdminRefundRow = {
  grand_total: "100.91",
  triply_service_fee: "6.05",
  protection_plan: null,
  protection_plan_price: null,
  protection_plan_wholesale: null,
  due_at_location: "0",
  discount_amount: null,
};

// A Park Guard row whose paid-online sum equals the route test's $100 Stripe charge
// (81.06 parking + 5.95 fee + 12.99 premium, Plan A wholesale $6). The route test's own
// seed row differs (the route reads Stripe, not the row).
const PG: AdminRefundRow = {
  grand_total: "81.06",
  triply_service_fee: "5.95",
  protection_plan: "A",
  protection_plan_price: "12.99",
  protection_plan_wholesale: "6.00",
  due_at_location: "0",
  discount_amount: null,
};

const OK: CancellabilityResult = { cancellable: true, reason: "ok" };
const WITHIN: CancellabilityResult = { cancellable: false, reason: "within_24h" };
const NO_TZ: CancellabilityResult = { cancellable: false, reason: "unknown_timezone" };
const BAD_TS: CancellabilityResult = { cancellable: false, reason: "bad_timestamp" };

const byChoice = (row: AdminRefundRow) => Object.fromEntries(adminRefundOptions(row).map((o) => [o.choice, o]));

describe("paidOnlineCents", () => {
  it("matches the dialog's Paid online line (Tom's booking: $106.96)", () => {
    expect(paidOnlineCents(NO_PG)).toBe(10_696);
  });

  it("subtracts due at the lot and the promo discount, adds the Park Guard premium", () => {
    expect(paidOnlineCents({ ...PG, due_at_location: "50.00", discount_amount: "5.00" })).toBe(10_000 - 5_000 - 500);
  });

  it("is never negative", () => {
    expect(paidOnlineCents({ ...NO_PG, due_at_location: "500" })).toBe(0);
  });

  it("adds in cents, with no float drift (0.1 + 0.2 = 30¢)", () => {
    expect(paidOnlineCents({ ...NO_PG, grand_total: "0.1", triply_service_fee: "0.2" })).toBe(30);
  });

  it("is null when the parking total can't be read: no made-up estimate", () => {
    expect(paidOnlineCents({ ...NO_PG, grand_total: null })).toBeNull();
    expect(paidOnlineCents({ ...NO_PG, grand_total: "" })).toBeNull();
    expect(paidOnlineCents({ ...NO_PG, grand_total: "abc" })).toBeNull();
  });

  it("accepts numbers as well as numeric strings", () => {
    expect(paidOnlineCents({ ...NO_PG, grand_total: 100.91, triply_service_fee: 6.05 })).toBe(10_696);
  });
});

describe("adminRefundOptions", () => {
  it("no Park Guard: keep the fee ($100.91 back) or refund everything ($106.96); no Park Guard choice", () => {
    const o = byChoice(NO_PG);
    expect(Object.keys(o)).toEqual(["keep_fee", "refund_fee"]);
    expect(o.keep_fee).toEqual({ choice: "keep_fee", refundCents: 10_091, keptFeeCents: 605, keptParkGuardCents: 0 });
    expect(o.refund_fee).toEqual({ choice: "refund_fee", refundCents: 10_696, keptFeeCents: 0, keptParkGuardCents: 0 });
  });

  it("Park Guard: when the row matches the charge, the figures equal the route test's refunds (88.05 / 94.00 / 100.00)", () => {
    const o = byChoice(PG);
    expect(Object.keys(o)).toEqual(["keep_fee", "refund_fee", "refund_all"]);
    expect(o.keep_fee.refundCents).toBe(8_805);
    expect(o.keep_fee).toMatchObject({ keptFeeCents: 595, keptParkGuardCents: 600 });
    expect(o.refund_fee.refundCents).toBe(9_400);
    expect(o.refund_fee).toMatchObject({ keptFeeCents: 0, keptParkGuardCents: 600 });
    expect(o.refund_all.refundCents).toBe(10_000);
    expect(o.refund_all).toMatchObject({ keptFeeCents: 0, keptParkGuardCents: 0 });
  });

  it("a $0 service fee offers no separate keep-fee choice (same money)", () => {
    expect(adminRefundOptions({ ...NO_PG, triply_service_fee: "0" }).map((o) => o.choice)).toEqual(["refund_fee"]);
  });

  it("Park Guard with no wholesale recorded withholds nothing, so no separate refund-everything choice", () => {
    const row = { ...PG, protection_plan_wholesale: null };
    expect(parkGuardWholesaleMissing(row)).toBe(true);
    expect(parkGuardKeptCents(row)).toBe(0);
    expect(adminRefundOptions(row).map((o) => o.choice)).toEqual(["keep_fee", "refund_fee"]);
    expect(byChoice(row).refund_fee.refundCents).toBe(10_000);
  });

  it("the Park Guard part kept is never more than the premium paid", () => {
    expect(parkGuardKeptCents({ ...PG, protection_plan_price: "4.00" })).toBe(400);
  });

  it("an empty-string plan is not Park Guard (the route's !!protection_plan rule)", () => {
    expect(adminRefundOptions({ ...PG, protection_plan: "" }).map((o) => o.choice)).toEqual(["keep_fee", "refund_fee"]);
  });

  it("refunds never go below $0 when what is kept exceeds what was paid online", () => {
    const o = byChoice({ ...NO_PG, grand_total: "10", due_at_location: "10", triply_service_fee: "6.05" });
    expect(o.keep_fee.refundCents).toBe(0);
    expect(o.refund_fee.refundCents).toBe(605);
    // Kept (fee $6.05) is more than paid online ($5.05): still $0, never negative.
    expect(byChoice({ ...NO_PG, grand_total: "10", due_at_location: "10", discount_amount: "1" }).keep_fee.refundCents).toBe(0);
  });

  it("an unreadable parking total gives no figures, but the choices are still offered", () => {
    const o = adminRefundOptions({ ...PG, grand_total: null });
    expect(o.map((x) => x.choice)).toEqual(["keep_fee", "refund_fee", "refund_all"]);
    expect(o.every((x) => x.refundCents === null)).toBe(true);
  });
});

describe("defaultAdminRefundChoice", () => {
  it("more than 24 h before check-in → refund the fee (free cancellation)", () => {
    expect(defaultAdminRefundChoice(NO_PG, OK)).toBe("refund_fee");
    expect(defaultAdminRefundChoice(PG, OK)).toBe("refund_fee");
  });

  it("within 24 h, unknown time zone or unreadable check-in → keep the fee", () => {
    for (const p of [WITHIN, NO_TZ, BAD_TS]) {
      expect(defaultAdminRefundChoice(NO_PG, p)).toBe("keep_fee");
      expect(defaultAdminRefundChoice(PG, p)).toBe("keep_fee");
    }
  });

  it("never pre-selects refund everything, $0 fee included", () => {
    for (const p of [OK, WITHIN, NO_TZ, BAD_TS]) {
      expect(defaultAdminRefundChoice(PG, p)).not.toBe("refund_all");
      expect(defaultAdminRefundChoice({ ...PG, triply_service_fee: "0" }, p)).toBe("refund_fee");
    }
  });

  it("a $0 fee: keep_fee isn't offered, so the default is the (same-money) refund_fee", () => {
    expect(defaultAdminRefundChoice({ ...NO_PG, triply_service_fee: "0" }, WITHIN)).toBe("refund_fee");
  });
});

describe("serviceFeeCents", () => {
  it("reads the fee in cents; a missing fee is 0", () => {
    expect(serviceFeeCents(NO_PG)).toBe(605);
    expect(serviceFeeCents({ triply_service_fee: null })).toBe(0);
  });
});

describe("adminRefundRequestFlags", () => {
  it("maps each choice to exactly one flag pair, never both true", () => {
    expect(adminRefundRequestFlags("keep_fee", NO_PG)).toEqual({ refundServiceFee: false, refundServiceFeeOnly: false });
    expect(adminRefundRequestFlags("refund_fee", NO_PG)).toEqual({ refundServiceFee: false, refundServiceFeeOnly: true });
    expect(adminRefundRequestFlags("refund_all", PG)).toEqual({ refundServiceFee: true, refundServiceFeeOnly: false });
  });

  it("refuses refund_all on a booking without Park Guard", () => {
    expect(() => adminRefundRequestFlags("refund_all", NO_PG)).toThrow(/Park Guard/);
  });
});

describe("policyReasonText", () => {
  it("has a line for every reason the 24-hour rule can give", () => {
    expect(policyReasonText(OK)).toMatch(/free cancellation/);
    expect(policyReasonText(WITHIN)).toMatch(/Less than 24 hours before check-in, or check-in has passed/);
    expect(policyReasonText(NO_TZ)).toMatch(/time zone is unknown/);
    expect(policyReasonText(BAD_TS)).toMatch(/check-in time can't be read/);
  });
});
