"use client";

import { useState, useMemo, useEffect, useRef } from "react";
import { anchorStepCard } from "@/lib/checkout/step-anchor";
import { useRouter } from "next/navigation";
import { UnifiedLot } from "@/types/lot";
import { createClient } from "@/lib/supabase/client";
import type { User } from "@supabase/supabase-js";
import {
  CheckoutData,
  CheckoutStep,
  CustomerDetails,
  VehicleDetails,
  PriceBreakdown,
  CheckoutCostData,
  DirectCheckoutTerms,
  ExtraFieldValue,
} from "@/types/checkout";
import { CheckoutSteps } from "./checkout-steps";
import { CustomerDetailsStep } from "./customer-details-step";
import { VehicleDetailsStep } from "./vehicle-details-step";
import { StripeProvider } from "./stripe-provider";
import { StripePaymentForm } from "./stripe-payment-form";
import { OrderSummary } from "./order-summary";
import { CheckoutTripStrip } from "./checkout-trip-strip";
import { tripStripPrice } from "@/lib/checkout/total-label";
import type { ApplyPromoResult } from "./promo-code";
import { PROMO_PRICING_HEADER, PROMO_PRICING_VERSION, promoDiscountCents, promoRefusalMessage, type PromoRule } from "@/lib/promo/discount";
import { cartFromCostData, createLatestGate, decideCheckoutPromo, ruleFromValidateResponse } from "@/lib/promo/checkout-promo";
import { confirmationHandOff } from "@/lib/confirmation/guest-email";
import {
  trackAddPaymentInfo,
  trackCheckoutBack,
  trackCheckoutFirstField,
  trackCheckoutPaymentInitFailed,
  trackCheckoutStepView,
  trackCheckoutValidationError,
} from "@/lib/analytics/gtag";
import { bucketCheckoutFailure, deviceToday, fieldList, isPricedLoad, leadDays } from "@/lib/analytics/checkout-funnel";
import { freeCancelText, freeCancelWindow, showFreeCancelBadge } from "@/lib/cancellation/free-cancel-window";
import { getAirportByCode } from "@/config/airports";
import { markPurchaseToTrack } from "@/lib/analytics/purchase-once";
import { postAuthActionFor, reservationRequestHeaders } from "@/lib/checkout/post-auth-outcome";
import { saveRecoveryMarker } from "@/lib/checkout/recovery-marker";
import { StageUnreachableError } from "@/lib/checkout/submit-report";
import {
  PROTECTION_PLANS,
  planCodeForNewPaymentIntent,
  protectionChoiceToCode,
  type ProtectionChoice,
  type ProtectionPlanCode,
} from "@/lib/parkguard/plans";
import { capturePaymentError, captureAPIError } from "@/lib/sentry";
import { isVehicleFieldName } from "@/lib/booking/vehicle-field-aliases";
import { checkoutExtraFields, extraFieldStepErrors } from "@/lib/booking/required-extra-fields";
import { VehicleSizeSelector } from "./vehicle-size-selector";
import { TERMS_VERSION } from "@/lib/checkout/terms-acceptance";
import { PARK_GUARD_ON_CONVERTED_LOTS } from "@/lib/fx/cad-usd";
import { CURRENCY_NOTICE_VERSION, isConvertedCheckout, money } from "@/lib/fx/usd-label";
import { CONVERTED_DRIFT_FIELDS, DIRECT_DRIFT_FIELDS, pricedDifferently } from "@/lib/checkout/price-drift";
import {
  atLotEstimate,
  initialVehicleChoice,
  refreshVehicleChoice,
  vehicleSizeOptions,
  type VehicleChoice,
} from "@/lib/direct/vehicle-display";

interface CheckoutFormProps {
  lot: UnifiedLot;
  checkIn: string;
  checkOut: string;
  checkInTime: string;
  checkOutTime: string;
  costData?: CheckoutCostData | null;
  fromDate?: string;
  toDate?: string;
  /** Raw `vehicleSize` URL param (direct lots); validated here against the server's terms. */
  requestedVehicleSize: string | null;
  /** Raw `vehicleSizeSource` URL param ("checkout" after a change on this page). */
  requestedVehicleSizeSource: string | null;
}

// Dev mode - skip Stripe payment for testing (only in development)
const DEV_SKIP_PAYMENT =
  process.env.NODE_ENV === "development" &&
  process.env.NEXT_PUBLIC_DEV_SKIP_PAYMENT === "true";

/** The order summary column: the details step's trip strip links here on phones. */
const ORDER_SUMMARY_ID = "order-summary";

// Matches /out of date/ so the checkout funnel buckets it as `stale_quote`.
const DIRECT_PRICE_STALE_MESSAGE =
  "The price shown for this lot is out of date. Please reload the page to see the current total — you have not been charged.";

export function CheckoutForm({
  lot,
  checkIn,
  checkOut,
  checkInTime,
  checkOutTime,
  costData,
  fromDate,
  toDate,
  requestedVehicleSize,
  requestedVehicleSizeSource,
}: CheckoutFormProps) {
  const router = useRouter();
  const supabase = createClient();
  const [currentStep, setCurrentStep] = useState<CheckoutStep>("details");
  // Display only: the 24 h cancellation gate is enforced server-side in the lot's
  // time zone (lib/cancellation). When the badge is hidden, the short-notice text
  // says what applies instead, so the promise made on the search slider never just
  // disappears (audit item 4).
  const readCancelTerms = () => {
    const w = freeCancelWindow(checkIn, checkInTime, getAirportByCode(lot.airportCode ?? "")?.timezone, new Date());
    return {
      showFreeCancellation: showFreeCancelBadge(leadDays(checkIn, deviceToday()), w),
      // Same caveat the full badge carries whenever cancellation is still open.
      shortNoticeCancelText:
        w.kind !== "closed"
          ? `${freeCancelText(w)}. Park Guard protection plans are partly non-refundable.`
          : freeCancelText(w),
    };
  };
  const [{ showFreeCancellation, shortNoticeCancelText }, setCancelTerms] = useState(readCancelTerms);
  // Checkout can stay open past the lot's cutoff: re-read the clock each minute, re-render only on a change.
  useEffect(() => {
    const timer = setInterval(() => {
      const next = readCancelTerms();
      setCancelTerms((prev) =>
        prev.showFreeCancellation === next.showFreeCancellation && prev.shortNoticeCancelText === next.shortNoticeCancelText
          ? prev
          : next
      );
    }, 60_000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- readCancelTerms reads only these
  }, [checkIn, checkInTime, lot.airportCode]);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [clientSecret, setClientSecret] = useState<string | null>(null);
  const [paymentIntentId, setPaymentIntentId] = useState<string | null>(null);
  const [isCreatingPaymentIntent, setIsCreatingPaymentIntent] = useState(false);
  // Bumped once per update-pi that succeeded and is still the latest click.
  // StripePaymentForm re-syncs the Payment Element on each bump
  // (elements.fetchUpdates) so the Apple Pay / Google Pay sheet shows the
  // new total, not the one the Element learned at mount. 0 = nothing to sync.
  const [priceVersion, setPriceVersion] = useState(0);

  // --- Direct lots: oversized-vehicle choice (vehicle-surcharge plan §1.5) ---
  // The terms are the server's: from the checkout GET, then replaced by the
  // POST that creates the PaymentIntent (the ones stamped on it, R5). The
  // surcharge is paid AT THE LOT: nothing here ever changes an online amount
  // or the PaymentIntent, so a change needs no network call.
  const isDirect = lot.source === "direct";
  // Park Guard is not offered on a lot whose price we convert (Canada).
  // The lot's price is converted from Canadian dollars (the server's figures
  // say so, or the lot itself): amounts read "US$", the Pay step says the
  // charge is in US dollars, and no protection plan is offered.
  const converted = isConvertedCheckout(lot, costData);
  const protectionHidden = !PARK_GUARD_ON_CONVERTED_LOTS && converted;
  const [directTerms, setDirectTerms] = useState<DirectCheckoutTerms | null>(
    isDirect ? (costData?.direct ?? null) : null
  );
  // null on a direct lot with surcharges = no valid choice yet (R8): the
  // selector opens expanded and Pay waits for a pick.
  const [vehicleChoice, setVehicleChoice] = useState<VehicleChoice | null>(() =>
    initialVehicleChoice(isDirect ? costData?.direct : null, requestedVehicleSize, requestedVehicleSizeSource)
  );
  const vehicleSizeAnswered = !isDirect || vehicleChoice !== null;
  // Set when the PaymentIntent POST priced the lot differently from the page
  // (the lot was edited mid-checkout). `costData` is from page load and never
  // refreshes, so Continue stays refused until a reload — each retry would
  // otherwise create another PaymentIntent and refuse again.
  const [directPriceStale, setDirectPriceStale] = useState(false);

  // Get current user on mount
  useEffect(() => {
    const getUser = async () => {
      const { data: { user } } = await supabase.auth.getUser();
      setUser(user);

      // Pre-fill customer details if user is logged in
      if (user) {
        const nameParts = (user.user_metadata?.full_name || user.user_metadata?.name || "").split(" ");
        setCustomerDetails(prev => ({
          ...prev,
          firstName: nameParts[0] || prev.firstName,
          lastName: nameParts.slice(1).join(" ") || prev.lastName,
          email: user.email || prev.email,
        }));
      }
    };
    getUser();
  }, [supabase.auth]);

  // Form data
  const [customerDetails, setCustomerDetails] = useState<CustomerDetails>({
    firstName: "",
    lastName: "",
    email: "",
    phone: "",
  });

  const [vehicleDetails, setVehicleDetails] = useState<VehicleDetails>({
    make: "",
    model: "",
    color: "",
    licensePlate: "",
    state: "",
  });

  // Dynamic extra fields from API
  const [extraFieldValues, setExtraFieldValues] = useState<Record<string, string>>({});

  // --- Promo code (promo plan Part 2; /sketch-flow Nov 7) ---
  // The applied code's rule (percent OR fixed amount, plus its minimum), from
  // /api/promo/validate. The discount shown is that rule on the page's prices
  // until a PaymentIntent exists; then the server's applied amount wins.
  const [promoRule, setPromoRule] = useState<PromoRule | null>(null);
  const promoCode = promoRule?.code ?? null;
  // The same rule as of NOW: state lags a render behind, and Continue must
  // send exactly the code the page will show. Written only by setAppliedPromo.
  const promoRuleRef = useRef<PromoRule | null>(null);
  const setAppliedPromo = (rule: PromoRule | null) => {
    promoRuleRef.current = rule;
    setPromoRule(rule);
  };
  // The discount the CURRENT PaymentIntent was created with, in cents (from
  // the POST); null when there is no PaymentIntent or no code on it.
  const [serverPromoCents, setServerPromoCents] = useState<number | null>(null);
  // Why the code was dropped when the PaymentIntent was created (the server
  // refused it). Its own slot, never submitError: it is not a payment error.
  const [promoNotice, setPromoNotice] = useState<string | null>(null);
  // Apply's validate request is overtaken by Remove and by Continue: a late
  // answer must never add a discount the PaymentIntent doesn't carry.
  const [promoGate] = useState(createLatestGate);
  const pageCart = useMemo(() => cartFromCostData(costData), [costData]);
  // A rule's discount on the page's prices. It was checked against pageCart
  // at Apply and costData never changes after load, so a set rule always
  // gives a discount here.
  const promoCentsOnPage = (rule: PromoRule): number => {
    const result = pageCart ? promoDiscountCents(rule, pageCart) : null;
    return result && "cents" in result ? result.cents : 0;
  };
  const promoDiscountDollars = (serverPromoCents ?? (promoRule ? promoCentsOnPage(promoRule) : 0)) / 100;
  const [serverCostsToken, setServerCostsToken] = useState<string | null>(null);
  const [acceptedTerms, setAcceptedTerms] = useState(false);
  // null = no decision yet. Nothing is pre-selected (2026-11-02, reverses the
  // 2026-09-17 Plan A default): the payment step opens with every option
  // unticked and the PaymentIntent created parking-only, so the summary and
  // the hold both show the price the customer compared on the search card.
  // Pay Now stays disabled until they pick a tier or "none"; the pick goes
  // through the existing update-pi flow. Never reset back to null once
  // decided — re-entry after Back keeps the customer's own choice.
  const [protectionPlanChoice, setProtectionPlanChoice] = useState<ProtectionChoice | null>(null);
  const [protectionPlanUpdating, setProtectionPlanUpdating] = useState(false);
  // Toggle errors are kept SEPARATE from submitError so the StripePaymentForm
  // doesn't render them under the "Payment Error" heading (which is reserved
  // for actual Stripe / booking failures).
  const [protectionChoiceError, setProtectionChoiceError] = useState<string | null>(null);
  // Set when a network error makes the server-side PaymentIntent state
  // unknown — the fetch rejected but Stripe may have already processed the
  // update on the server. Submit must be blocked in this state because the
  // customer's visible choice may diverge from what they'd actually be
  // charged; the only way out is for them to re-select (which fires a
  // fresh update-pi and reconciles state) or refresh the page.
  const [protectionStateAmbiguous, setProtectionStateAmbiguous] = useState(false);
  // Sequence ID for in-flight update-pi requests. Each click increments;
  // responses that arrive after a newer click are discarded so they can't
  // clobber the latest state. Prevents the rapid-click race condition.
  const inflightChoiceId = useRef(0);
  // Wire value for the current choice: a tier code, or null for BOTH "none"
  // and undecided. Undecided reaches the API only when the PaymentIntent is
  // created (parking-only) — Pay Now stays disabled until the customer picks,
  // so a null here at submit time means "declined".
  const selectedPlanCode =
    protectionPlanChoice === null ? null : protectionChoiceToCode(protectionPlanChoice);
  const selectedPlan = selectedPlanCode ? PROTECTION_PLANS[selectedPlanCode] : null;

  // Validation errors
  const [customerErrors, setCustomerErrors] = useState<
    Partial<Record<keyof CustomerDetails, string>>
  >({});
  const [vehicleErrors, setVehicleErrors] = useState<
    Partial<Record<keyof VehicleDetails, string>>
  >({});
  // Keyed by the lot's extra-field NAME (see extraFieldStepErrors).
  const [extraFieldErrors, setExtraFieldErrors] = useState<Record<string, string>>({});

  // ── Checkout-funnel analytics ─────────────────────────────────────────────
  // Effects and a ref only: no state, and nothing here can change a step,
  // a validation outcome or the payment flow (see checkout-funnel.ts).
  const formAreaRef = useRef<HTMLDivElement>(null);
  // Last step reported, so an effect re-run on the SAME step (StrictMode's
  // dev double-mount) doesn't count twice; Back → forward still re-reports.
  const lastStepViewRef = useRef<CheckoutStep | null>(null);

  useEffect(() => {
    if (lastStepViewRef.current === currentStep) return;
    lastStepViewRef.current = currentStep;
    trackCheckoutStepView(currentStep);
  }, [currentStep]);

  // The step forms use native required / type=email / type=tel, so for an
  // empty or malformed field the BROWSER blocks the submit and our validators
  // never run. `invalid` doesn't bubble, so listen in the capture phase on the
  // form area; inputs name themselves with data-funnel-field.
  useEffect(() => {
    const area = formAreaRef.current;
    if (!area) return;
    const pending = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onInvalid = (e: Event) => {
      const key = e.target instanceof HTMLElement ? e.target.dataset.funnelField : undefined;
      if (!key) return;
      pending.add(key);
      if (timer) return;
      // One submit fires one `invalid` per bad field: report them together.
      timer = setTimeout(() => {
        trackCheckoutValidationError({ step: currentStep, fields: fieldList(pending), source: "browser" });
        pending.clear();
        timer = null;
      }, 0);
    };
    area.addEventListener("invalid", onInvalid, true);
    return () => {
      area.removeEventListener("invalid", onInvalid, true);
      if (timer) clearTimeout(timer);
    };
  }, [currentStep]);

  // First field filled in, once per checkout load: separates "never started
  // the form" from "started and quit" at the details step. Listens for
  // `input` (typing, autofill, picking from a select), not focus: the browser
  // focuses the first invalid field after an empty submit, which is not the
  // customer starting the form. `input` bubbles; a signed-in customer's
  // prefilled fields set state and fire none, which is right.
  const firstFieldTrackedRef = useRef(false);
  useEffect(() => {
    const area = formAreaRef.current;
    if (!area) return;
    const onInput = (e: Event) => {
      if (firstFieldTrackedRef.current) return;
      const key = e.target instanceof HTMLElement ? e.target.dataset.funnelField : undefined;
      if (!key) return;
      firstFieldTrackedRef.current = true;
      trackCheckoutFirstField({ step: currentStep, field: key });
    };
    area.addEventListener("input", onInput);
    return () => area.removeEventListener("input", onInput);
  }, [currentStep]);

  // On a step change (Next or Back) bring the card — step indicator first —
  // back under the navbar, so the new step never opens with its first fields
  // already scrolled past. Not on first render: the page loads at the top.
  // A ref, not state: nothing here can change a step or the payment flow.
  const anchoredStepRef = useRef<CheckoutStep | null>(null);
  useEffect(() => {
    if (anchoredStepRef.current === currentStep) return;
    const isFirstRender = anchoredStepRef.current === null;
    anchoredStepRef.current = currentStep;
    if (isFirstRender) return;
    const area = formAreaRef.current;
    if (area) anchorStepCard(area);
  }, [currentStep]);

  // Calculate price breakdown using API data when available
  const priceBreakdown = useMemo<PriceBreakdown>(() => {
    const start = new Date(checkIn);
    const end = new Date(checkOut);
    const diffTime = Math.abs(end.getTime() - start.getTime());
    const calculatedDays = Math.max(1, Math.ceil(diffTime / (1000 * 60 * 60 * 24)));

    const protectionPlan = selectedPlan?.price ?? 0;

    // Use API data if available
    if (costData) {
      const days = costData.numberOfDays || calculatedDays;
      // Roll fees into the daily rate so it matches the search page
      const baseWithFees = costData.subtotal + costData.feesTotal;
      const dailyRate = baseWithFees / days;

      // The promo rule's discount (the server's once a PaymentIntent exists),
      // never more than the parking paid online — so never out of the fee.
      const discount = promoDiscountDollars;

      const serviceFee = costData.serviceFee || 0;

      return {
        dailyRate,
        days,
        subtotal: baseWithFees,
        discount,
        taxes: costData.taxTotal,
        fees: 0,
        serviceFee,
        protectionPlan,
        total: costData.grandTotal + serviceFee + protectionPlan - discount,
        // Server clamps with Math.max(0, ...) before charging Stripe; mirror
        // it client-side so a large promo doesn't render a negative "Due Now".
        dueNow: Math.max(0, costData.dueNow + protectionPlan - discount),
        dueAtLocation: costData.dueAtLocation,
      };
    }

    // Fallback calculation
    const dailyRate = lot.pricing?.minPrice ?? 0;
    const subtotal = dailyRate * calculatedDays;

    // No page prices, so handleApplyPromo refuses every code: this is 0.
    const discount = promoDiscountDollars;

    const afterDiscount = subtotal - discount;
    const taxes = Math.round(afterDiscount * 0.08 * 100) / 100; // 8% tax
    const total = afterDiscount + taxes + protectionPlan;

    return {
      dailyRate,
      days: calculatedDays,
      subtotal,
      discount,
      taxes,
      fees: 0,
      serviceFee: 0,
      protectionPlan,
      total,
      dueNow: total,
      dueAtLocation: 0,
    };
  }, [checkIn, checkOut, lot.pricing?.minPrice, promoDiscountDollars, costData, selectedPlan]);

  // Validation functions
  const validateCustomerDetails = (): boolean => {
    const errors: Partial<Record<keyof CustomerDetails, string>> = {};

    if (!customerDetails.firstName.trim()) {
      errors.firstName = "First name is required";
    }
    if (!customerDetails.lastName.trim()) {
      errors.lastName = "Last name is required";
    }
    if (!customerDetails.email.trim()) {
      errors.email = "Email is required";
    } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerDetails.email)) {
      errors.email = "Please enter a valid email";
    }
    if (!customerDetails.phone.trim()) {
      errors.phone = "Phone number is required";
    }

    trackCheckoutValidationError({ step: "details", fields: fieldList(Object.keys(errors)), source: "form" });
    setCustomerErrors(errors);
    return Object.keys(errors).length === 0;
  };

  const validateVehicleDetails = (): boolean => {
    const errors: Partial<Record<keyof VehicleDetails, string>> = {};

    if (!vehicleDetails.make.trim()) {
      errors.make = "Make is required";
    }
    if (!vehicleDetails.model.trim()) {
      errors.model = "Model is required";
    }
    if (!vehicleDetails.color) {
      errors.color = "Color is required";
    }
    if (!vehicleDetails.licensePlate.trim()) {
      errors.licensePlate = "License plate is required";
    }
    if (!vehicleDetails.state) {
      errors.state = "State or province is required";
    }

    setVehicleErrors(errors);

    // Lot-declared fields (e.g. a return flight number). ResLab rejects a blank
    // one AFTER the card is authorised, so the step must not advance without
    // them. The pending route re-checks server-side before the charge.
    const extraErrors = extraFieldStepErrors(lot.extraFields, vehicleDetails, extraFieldValues);
    setExtraFieldErrors(extraErrors);
    trackCheckoutValidationError({
      step: "vehicle",
      fields: fieldList([...Object.keys(errors), ...Object.keys(extraErrors).map((name) => `extra:${name}`)]),
      source: "form",
    });

    return Object.keys(errors).length === 0 && Object.keys(extraErrors).length === 0;
  };

  // Step handlers
  const handleCustomerNext = () => {
    if (validateCustomerDetails()) {
      setSubmitError(null); // Clear any previous errors
      setCurrentStep("vehicle");
    }
  };

  const handleVehicleNext = async () => {
    if (!validateVehicleDetails()) return;
    if (directPriceStale) {
      setSubmitError(DIRECT_PRICE_STALE_MESSAGE);
      return;
    }
    // An Apply still in flight must not land after this point: the
    // PaymentIntent is created with the code applied NOW (or none).
    promoGate.invalidate();
    setPromoNotice(null);
    // A message from an earlier Continue (e.g. "couldn't check your promo
    // code") must not outlive it: every failure below sets its own.
    setSubmitError(null);
    const sentPromo = promoRuleRef.current;
    const sentPromoPageCents = sentPromo ? promoCentsOnPage(sentPromo) : 0;

    // In dev mode, skip payment intent creation. The dev button has no
    // protection selector, so it books with "none" unless a choice exists
    // (requireProtectionChoice would otherwise throw on "Complete Booking (Dev)").
    if (DEV_SKIP_PAYMENT) {
      setProtectionPlanChoice((prev) => prev ?? "none");
      setCurrentStep("payment");
      return;
    }

    // Create PaymentIntent with server-verified price
    setIsCreatingPaymentIntent(true);
    let initStatus: number | undefined; // analytics only — read in the catch
    try {

      // The PaymentIntent is created WITH the protection choice so the amount
      // Stripe holds matches what the payment step shows. First visit: no
      // choice yet → parking-only (null). Re-entry after Back: whatever the
      // customer last chose (a tier, or null for "none"). The server applies
      // the premium and stamps the tier metadata pair at creation; later
      // changes go through /api/checkout/lot/update-pi. The key is always
      // present (explicit null) — required at the API boundary.
      const protectionPlanCodeForPI: ProtectionPlanCode | null =
        planCodeForNewPaymentIntent(protectionPlanChoice);
      let requestBody: Record<string, unknown>;
      if (isDirect) {
        // Direct lots (A-28): the server prices from its own lot read; no
        // ResLab ids exist. The vehicle size is NOT sent — it is never charged.
        requestBody = {
          inventorySource: "direct",
          lotId: lot.id,
          checkin: checkIn,
          checkout: checkOut,
          checkinTime: checkInTime,
          checkoutTime: checkOutTime,
          customerEmail: customerDetails.email,
          protectionPlanCode: protectionPlanCodeForPI,
          // The checkbox version this bundle renders (dispute evidence quotes it).
          termsVersion: TERMS_VERSION,
          ...(sentPromo && { promoCode: sentPromo.code }),
        };
      } else {
        const parkingTypeId = costData?.parkingTypeId || lot.pricing?.parkingTypes?.[0]?.id;
        if (!parkingTypeId || !lot.reslabLocationId) {
          throw new Error("Missing required lot data for payment");
        }
        requestBody = {
          lotId: lot.id,
          locationId: lot.reslabLocationId,
          checkin: checkIn,
          checkout: checkOut,
          checkinTime: checkInTime,
          checkoutTime: checkOutTime,
          parkingTypeId,
          customerEmail: customerDetails.email,
          protectionPlanCode: protectionPlanCodeForPI,
          // The checkbox version this bundle renders (dispute evidence quotes it).
          termsVersion: TERMS_VERSION,
          ...(sentPromo && { promoCode: sentPromo.code }),
          // A lot priced in Canadian dollars: the rate this page's figures
          // were converted with. The server refuses a different current rate.
          // ...and the wording of the "charged in US dollars" sentence this
          // bundle's Pay step shows (stamped on the payment, like termsVersion).
          ...(costData?.fxRateId && { fxRateId: costData.fxRateId, currencyNotice: CURRENCY_NOTICE_VERSION }),
        };
      }
      const response = await fetch("/api/checkout/lot", {
        method: "POST",
        // The promo pricing this page speaks: without it the server refuses
        // a code as from a stale page (a header, which older servers ignore).
        headers: { "Content-Type": "application/json", [PROMO_PRICING_HEADER]: String(PROMO_PRICING_VERSION) },
        body: JSON.stringify(requestBody),
      });
      initStatus = response.status;

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || "Failed to initialize payment");
      }

      let terms: DirectCheckoutTerms | undefined;
      if (isDirect) {
        // The terms just stamped on the PaymentIntent are the ones the server
        // will compute the at-lot estimate from (R5) — show exactly those.
        terms = data.direct;
        if (!terms || !costData) {
          captureAPIError(new Error("Direct checkout could not show the PaymentIntent's terms"), {
            endpoint: "/api/checkout/lot",
            method: "POST",
            stage: !terms ? "direct_terms_missing" : "direct_costdata_missing",
            extra: { lotId: lot.id, paymentIntentId: data.paymentIntentId },
          });
          throw new Error("We couldn't load this lot's checkout details. Please reload the page — you have not been charged.");
        }
        // The summary and the Pay button show the checkout GET's prices; the
        // PaymentIntent was priced from a fresh lot read. If the lot's rate or
        // tax changed in between, stop here, before the card is confirmed,
        // rather than charge an amount the customer was never shown. Parking,
        // tax and the service fee are computed before any discount, so a
        // promo cannot move them; the promo is checked below, for both paths.
        if (pricedDifferently(costData, data, DIRECT_DRIFT_FIELDS)) {
          captureAPIError(new Error("Direct checkout PaymentIntent priced differently from the checkout page"), {
            endpoint: "/api/checkout/lot",
            method: "POST",
            stage: "direct_price_drift",
            extra: {
              lotId: lot.id,
              paymentIntentId: data.paymentIntentId,
              page: { subtotal: costData.subtotal, taxTotal: costData.taxTotal, serviceFee: costData.serviceFee },
              paymentIntent: { subtotal: data.subtotal, taxTotal: data.taxTotal, serviceFee: data.serviceFee },
            },
          });
          // The page's prices are from load and never refresh: only a reload fixes it.
          setDirectPriceStale(true);
          throw new Error(DIRECT_PRICE_STALE_MESSAGE);
        }
      } else if (costData?.fxRateId) {
        // A converted (Canadian-dollar) lot: the same rule as a direct lot.
        // The Pay button shows this page's figures; if the PaymentIntent was
        // priced differently (the lot's price moved since the page loaded),
        // stop before the card is confirmed. Every part AND the total: a
        // changed long-stay discount moves only the total.
        if (pricedDifferently(costData, data, CONVERTED_DRIFT_FIELDS)) {
          captureAPIError(new Error("Converted-lot PaymentIntent priced differently from the checkout page"), {
            endpoint: "/api/checkout/lot",
            method: "POST",
            stage: "fx_price_drift",
            extra: { lotId: lot.id, paymentIntentId: data.paymentIntentId, fxRateId: costData.fxRateId },
          });
          setDirectPriceStale(true);
          throw new Error(DIRECT_PRICE_STALE_MESSAGE);
        }
      }

      // The promo the PaymentIntent was created with (both paths). The server
      // priced it, so its figure is the one shown. A code it refused is
      // dropped and the customer stays here: the summary updates and the next
      // Continue creates a PaymentIntent without it. This one is never
      // confirmed, so nothing is charged. Not a payment error, so not
      // submitError.
      let appliedPromoCents: number | null = null;
      if (sentPromo) {
        const decision = decideCheckoutPromo(sentPromo, sentPromoPageCents, data.promo);
        if (decision.report) {
          captureAPIError(new Error(decision.report.message), {
            endpoint: "/api/checkout/lot",
            method: "POST",
            stage: decision.action === "keep" ? "promo_amount_differs" : decision.report.level === "warning" ? "promo_cart_refused" : "promo_verdict_unusable",
            ...(decision.report.level === "warning" && { level: "warning" as const }),
            extra: { lotId: lot.id, paymentIntentId: data.paymentIntentId, pageCart },
          });
        }
        if (decision.action === "drop") {
          setAppliedPromo(null);
          setServerPromoCents(null);
          setPromoNotice(decision.notice);
          return;
        }
        appliedPromoCents = decision.appliedCents;
      }
      setServerPromoCents(appliedPromoCents);
      if (terms) {
        const stampedTerms = terms;
        setDirectTerms(stampedTerms);
        setVehicleChoice((prev) => refreshVehicleChoice(prev, stampedTerms));
      }
      setClientSecret(data.clientSecret);
      setPaymentIntentId(data.paymentIntentId);
      if (data.costsToken) {
        setServerCostsToken(data.costsToken);
      }
      // No pre-selection: an undecided customer stays undecided (Pay Now is
      // gated on a pick), and the PI above is parking-only until they choose.
      // A converted lot offers no protection plan (the selector is hidden and
      // the server refuses one), so its answer is "none".
      if (protectionHidden) setProtectionPlanChoice("none");
      setCurrentStep("payment");
      // Report the SERVER-verified total (it includes any premium a returning
      // customer already chose).
      const trackedTotal =
        typeof data.verifiedTotal === "number" ? data.verifiedTotal : priceBreakdown.total;
      trackAddPaymentInfo({ lotId: lot.id, lotName: lot.name, total: trackedTotal });
    } catch (error) {
      console.error("PaymentIntent creation error:", error);
      setSubmitError(
        error instanceof Error ? error.message : "Failed to initialize payment"
      );
      trackCheckoutPaymentInitFailed({
        reason: bucketCheckoutFailure({
          status: initStatus,
          message: error instanceof Error ? error.message : undefined,
          error,
        }),
        status: initStatus,
      });
    } finally {
      setIsCreatingPaymentIntent(false);
    }
  };

  const handleVehicleBack = () => {
    trackCheckoutBack("vehicle");
    setCurrentStep("details");
  };

  const handlePaymentBack = () => {
    trackCheckoutBack("payment");
    // Invalidate any in-flight update-pi toggle from the prior PI so its
    // resolution can't clobber fresh state on the new PI created after
    // navigation. The sequence-ID stale-discard guard inside
    // doProtectionPlanUpdate will short-circuit when myId !== current.
    inflightChoiceId.current += 1;
    setProtectionPlanUpdating(false);
    // Clear the existing PaymentIntent state so re-entering the payment step
    // creates a fresh PI. Otherwise a customer who toggles protection while
    // back on the vehicle step could end up paying the old (stale) amount.
    setClientSecret(null);
    setPaymentIntentId(null);
    // A fresh PaymentIntent means a fresh Element that reads the amount on
    // mount; no catch-up sync is owed on re-entry.
    setPriceVersion(0);
    // The promo stays applied; the next PaymentIntent's POST prices it again.
    setServerPromoCents(null);
    setPromoNotice(null);
    // The choice is deliberately KEPT: re-entering the payment step creates a
    // fresh PI from it, so the customer doesn't have to choose again. Stale-
    // toggle protection is the sequence-ID bump above, not a reset.
    // (protectionStateAmbiguous already nulls the choice itself when a
    // network failure made the server state unknown — that stays.)
    setProtectionChoiceError(null);
    setProtectionStateAmbiguous(false);
    setCurrentStep("vehicle");
  };

  // Protection-plan choice handler — fires server-side PI update so Stripe
  // charges the right amount on Pay Now. Optimistically updates the UI; rolls
  // back on failure. Race-protected via sequence ID so rapid clicks between
  // tiers can't land out of order (the selector is also disabled while a
  // request is in flight). Errors route to protectionChoiceError (separate
  // from submitError) so the wrong heading doesn't surface in the UI.
  //
  // The sync wrapper increments the sequence ID and captures `myId` BEFORE
  // any await scheduling — guarantees serialization even under stress (e.g.,
  // synthetic Playwright double-clicks) where two event handlers might race.
  const handleProtectionPlanChange = (choice: ProtectionChoice) => {
    if (!paymentIntentId) {
      // Dev-mode (no PI created) — local state only. Should never happen in
      // production because StripePaymentForm only renders when clientSecret
      // exists. Log if it does so we catch any future regression.
      if (process.env.NODE_ENV !== "production") {
        console.warn(
          "handleProtectionPlanChange called without paymentIntentId (DEV_SKIP_PAYMENT?)"
        );
      }
      setProtectionPlanChoice(choice);
      return;
    }
    inflightChoiceId.current += 1;
    const myId = inflightChoiceId.current;
    void doProtectionPlanUpdate(choice, myId, paymentIntentId);
  };

  const doProtectionPlanUpdate = async (
    choice: ProtectionChoice,
    myId: number,
    piId: string
  ) => {
    const previous = protectionPlanChoice;
    const requestedCode = protectionChoiceToCode(choice);
    // Premium the customer is asking for — Sentry context only.
    const requestedPremium = requestedCode ? PROTECTION_PLANS[requestedCode].price : 0;
    setProtectionPlanChoice(choice);
    setProtectionPlanUpdating(true);
    setProtectionChoiceError(null);
    setProtectionStateAmbiguous(false);

    let response: Response | null = null;
    let errorMessage: string | null = null;
    let networkAmbiguous = false;
    let shouldCaptureSentry = false;

    try {
      response = await fetch("/api/checkout/lot/update-pi", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paymentIntentId: piId, protectionPlanCode: requestedCode }),
      });

      if (!response.ok) {
        let serverMsg = "";
        try {
          const data = await response.json();
          serverMsg = data?.error || "";
        } catch {
          /* body wasn't JSON */
        }
        if (response.status === 422) {
          errorMessage =
            serverMsg ||
            "Couldn't update protection — please go back and restart checkout";
        } else if (response.status === 409) {
          errorMessage =
            "Payment is already in progress — refresh the page and try again";
        } else {
          errorMessage =
            serverMsg || "Couldn't update protection — please try again";
          // 400 (Zod validation) or 5xx — ops should know about regressions
          // and outages even if the user-facing message is generic.
          if (response.status === 400 || response.status >= 500) {
            shouldCaptureSentry = true;
          }
        }
      }
    } catch (networkErr) {
      capturePaymentError(
        networkErr instanceof Error
          ? networkErr
          : new Error(String(networkErr)),
        { stripePaymentIntentId: piId, amount: requestedPremium }
      );
      // Network rejection means we don't know whether Stripe applied the
      // update server-side. Rolling back the UI choice while Stripe holds
      // the new amount would let the customer click Pay Now believing they're
      // being charged one amount and then be charged another — the mismatch
      // would only surface as a 400 from /api/reservations after the card
      // was already charged. Mark the state ambiguous and block submit
      // until the customer re-toggles (forces a fresh update-pi and
      // resolves the state).
      networkAmbiguous = true;
      errorMessage =
        "Couldn't confirm the protection update — please select your protection option again to verify your total before paying";
    }

    if (shouldCaptureSentry && response) {
      capturePaymentError(
        new Error(
          `update-pi returned ${response.status}: ${errorMessage || "unknown"}`
        ),
        { stripePaymentIntentId: piId, amount: requestedPremium }
      );
    }

    // Stale response? A newer click superseded this request; discard the
    // result so it can't clobber fresh state. The newer call will set
    // protectionPlanUpdating to false when it completes.
    if (myId !== inflightChoiceId.current) {
      return;
    }

    if (errorMessage !== null) {
      if (networkAmbiguous) {
        // The server may or may not have applied the update, so the visible
        // choice can't be trusted. CLEAR it rather than keep the optimistic
        // value: a native radio that is already checked does not fire onChange
        // when clicked again, so a still-selected card would make "select your
        // option again" a dead end for the exact option the customer wants.
        // With no card checked, any click — including that one — fires a fresh
        // update-pi and resolves the state. Submit stays blocked meanwhile.
        setProtectionPlanChoice(null);
        setProtectionStateAmbiguous(true);
      } else {
        // HTTP error from the server is an explicit "didn't apply" — safe
        // to roll back to the previous choice.
        setProtectionPlanChoice(previous);
      }
      setProtectionChoiceError(errorMessage);
    } else {
      // The server amount changed and this is the latest click: tell the
      // Payment Element (see priceVersion). Pay stays disabled in
      // StripePaymentForm until the sync resolves.
      setPriceVersion((v) => v + 1);
    }
    setProtectionPlanUpdating(false);
  };

  // Promo code handlers. Apply asks /api/promo/validate for the code's RULE,
  // then applies it to the page's prices with the same function the server
  // charges from (promoDiscountCents), so a refusal ("needs $25 of parking",
  // "not for pay-at-the-lot") shows at Apply, not at Pay. Returns a
  // discriminated result so the widget can tell "this code gives no discount"
  // from "couldn't reach the server" — the latter is misleading if shown as
  // "invalid promo code".
  const handleApplyPromo = async (code: string): Promise<ApplyPromoResult> => {
    // Overtaken by Remove or Continue → the answer is ignored.
    const isCurrent = promoGate.begin();
    try {
      const response = await fetch("/api/promo/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
      if (!isCurrent()) return { ok: false, reason: "superseded" };
      if (!response.ok) {
        // 4xx — server rejected the code (validation, rate limit, auth).
        // Customer should see "invalid", not "retry".
        // 5xx — server fault. Customer sees "retry"; ops sees Sentry alert.
        if (response.status >= 500) {
          captureAPIError(
            new Error(`/api/promo/validate returned ${response.status}`),
            {
              endpoint: "/api/promo/validate",
              method: "POST",
              statusCode: response.status,
            }
          );
          return { ok: false, reason: "network" };
        }
        return { ok: false, reason: "invalid" };
      }
      const data = await response.json();
      if (!isCurrent()) return { ok: false, reason: "superseded" };
      if (!data.valid) {
        return { ok: false, reason: "invalid", message: typeof data.error === "string" ? data.error : undefined };
      }
      const rule = ruleFromValidateResponse(data);
      if (!rule) {
        captureAPIError(new Error("/api/promo/validate returned a valid code with an unreadable rule"), {
          endpoint: "/api/promo/validate",
          method: "POST",
          stage: "rule_unreadable",
          extra: { code },
        });
        return { ok: false, reason: "network", message: "We couldn't check that code right now. Please try again in a moment." };
      }
      if (!pageCart) {
        return { ok: false, reason: "invalid", message: "We couldn't price this booking to check your code. Please reload the page and try again." };
      }
      const discount = promoDiscountCents(rule, pageCart);
      if ("refused" in discount) {
        return { ok: false, reason: "invalid", message: promoRefusalMessage(discount.refused, rule, converted) };
      }
      setAppliedPromo(rule);
      setServerPromoCents(null);
      setPromoNotice(null);
      return { ok: true };
    } catch (err) {
      // True fetch rejection — network failure, offline, CORS, abort.
      captureAPIError(err instanceof Error ? err : new Error(String(err)), {
        endpoint: "/api/promo/validate",
        method: "POST",
      });
      return { ok: false, reason: isCurrent() ? "network" : "superseded" };
    }
  };

  const handleRemovePromo = () => {
    promoGate.invalidate();
    setAppliedPromo(null);
    setServerPromoCents(null);
    setPromoNotice(null);
  };

  /**
   * The customer's protection decision, or throw. Every fulfilment call runs
   * after Pay Now, which is disabled until a card is picked, so `null` here is
   * a state bug — refuse loudly rather than quietly send "declined". (The
   * server books whatever the PaymentIntent was charged for regardless; this
   * keeps the client's own claim honest.)
   */
  const requireProtectionChoice = (stripePaymentIntentId?: string): ProtectionChoice => {
    if (protectionPlanChoice === null) {
      // Should be unreachable (Pay Now gates on a pick and the selector is
      // locked while processing). If it fires post-charge the webhook still
      // completes the booking from the staged row — but ops must hear about it.
      capturePaymentError(
        new Error("Checkout submitted with no protection choice in state"),
        { stripePaymentIntentId, amount: priceBreakdown.dueNow }
      );
      throw new Error("Please choose a protection option before paying.");
    }
    return protectionPlanChoice;
  };

  /**
   * Go to the confirmation page for a finished booking. The signed booking key
   * (when the route sent one) and the guest's email are handed over in
   * sessionStorage, not the URL — GA4, Clarity and Sentry record page URLs
   * (see lib/confirmation/guest-email.ts). Only when storage is unavailable do
   * they ride in the URL, and then by a FULL page load so the layout's guards
   * run before anything records it.
   */
  const goToConfirmation = (reservationNumber: string, bookingKey?: string) => {
    const path = `/confirmation/${reservationNumber}?lot=${lot.id}&checkin=${checkIn}&checkout=${checkOut}&checkinTime=${encodeURIComponent(checkInTime)}&checkoutTime=${encodeURIComponent(checkOutTime)}&serviceFee=${priceBreakdown.serviceFee}`;
    const { url, fullLoad } = confirmationHandOff(path, reservationNumber, customerDetails.email, bookingKey);
    if (fullLoad) window.location.assign(url);
    else router.push(url);
  };

  /**
   * The customer's vehicle choice on a direct lot, or throw — Pay Now is
   * disabled until one exists (R8), so null here is a state bug.
   */
  const requireVehicleChoice = (stripePaymentIntentId: string): VehicleChoice => {
    if (vehicleChoice === null) {
      capturePaymentError(new Error("Direct checkout submitted with no vehicle size in state"), {
        stripePaymentIntentId,
        amount: priceBreakdown.dueNow,
      });
      throw new Error("Please choose your vehicle size before paying.");
    }
    return vehicleChoice;
  };

  /**
   * The DIRECT-lot booking payload (`directPendingBookingSchema`, .strict):
   * identity, contact, vehicle and the size CODE only. No money, no location —
   * the server takes every amount from the PaymentIntent (B10/R5).
   */
  const buildDirectBookingBody = (stripePaymentIntentId: string, choice: ProtectionChoice) => {
    if (!fromDate || !toDate) throw new Error("Unable to complete booking. Please reload the page.");
    const vehicleSize = requireVehicleChoice(stripePaymentIntentId);
    return {
      inventorySource: "direct" as const,
      lotId: lot.id,
      fromDate,
      toDate,
      customer: customerDetails,
      vehicle: vehicleDetails,
      userId: user?.id || null,
      stripePaymentIntentId,
      protectionPlanCode: protectionChoiceToCode(choice),
      vehicleSize: vehicleSize.code,
      vehicleSizeSource: vehicleSize.source,
    };
  };

  /**
   * The booking payload. Built once and used for BOTH the pre-payment staging
   * call and the post-payment fulfilment call, so the durable row and the live
   * request can never describe different bookings. The protection choice is a
   * parameter (not read from state) so the caller has to discharge "undecided"
   * explicitly — see requireProtectionChoice.
   */
  // The vehicle step is AUTHORITATIVE for every vehicle-named extra field: a
  // value typed into a same-named "additional" input (hidden today, but any
  // stale state) must never outrank what the confirmation email and admin show.
  // Built by the same function the step gate validates (checkoutExtraFields),
  // so the gate can never pass a map other than the one sent.
  const extraFieldsForRequest = (): Record<string, string> =>
    checkoutExtraFields(lot.extraFields, vehicleDetails, extraFieldValues);

  const buildReservationBody = (
    stripePaymentIntentId: string,
    choice: ProtectionChoice
  ) => {
    const parkingTypeId =
      costData?.parkingTypeId || lot.pricing?.parkingTypes?.[0]?.id;
    // A lot that names its vehicle fields differently (`vehicle_make`,
    // `license_plate_number`, …) gets the vehicle step's answers under ITS
    // names; typed extra fields still win. Blank here = ResLab "Validation
    // error" after the card is authorised (2026-09-25, BNA lot 471).
    const extraFields = extraFieldsForRequest();

    return {
      locationId: lot.reslabLocationId,
      costsToken: serverCostsToken || costData?.costsToken,
      fromDate: fromDate,
      toDate: toDate,
      parkingTypeId: parkingTypeId,
      customer: customerDetails,
      vehicle: vehicleDetails,
      extraFields,
      // Location info for Supabase
      locationName: lot.name,
      locationAddress: `${lot.address}, ${lot.city}, ${lot.state}`,
      // Informational only — the server derives airport_code itself (PR #26).
      // Set for direct lots; a ResLab lot loaded by id has no airport context
      // here (the old `lot.id.split("-")[0]` only ever produced "RESLAB").
      airportCode: lot.airportCode || "",
      // Pricing info
      subtotal: costData?.subtotal || priceBreakdown.subtotal,
      taxTotal: costData?.taxTotal || priceBreakdown.taxes,
      feesTotal: costData?.feesTotal || priceBreakdown.fees,
      grandTotal: costData?.grandTotal || priceBreakdown.total,
      triplyServiceFee: priceBreakdown.serviceFee,
      // User ID for linking to account (if logged in)
      userId: user?.id || null,
      // Park Guard tier ("A" | "B" | "C") or null. Sent explicitly (never
      // omitted) so the API boundary sees an unambiguous value — avoids the
      // "silent default" anti-pattern from CLAUDE.md.
      protectionPlanCode: protectionChoiceToCode(choice),
      // Stripe payment reference
      stripePaymentIntentId,
    };
  };

  /** Query params needed to rebuild this customer's confirmation URL on the
   *  redirect-return path, where none of the above client state still exists. */
  const confirmationParams = () => ({
    lot: lot.id,
    checkin: checkIn,
    checkout: checkOut,
    checkinTime: checkInTime,
    checkoutTime: checkOutTime,
    serviceFee: String(priceBreakdown.serviceFee),
  });

  /**
   * Persist the booking payload BEFORE the card is confirmed.
   *
   * THROWS on any failure, which aborts the payment. That is deliberate: a
   * customer redirected to their bank for 3-D Secure never returns to this tab,
   * so without a durable row the webhook has nothing to fulfil from and the
   * charge becomes an orphan. Blocking checkout is the strictly better failure.
   */
  const stagePendingBooking = async (stripePaymentIntentId: string) => {
    // Built BEFORE the fetch so a throw from the builders (a code bug) is not
    // mistaken for a network failure below.
    const body = JSON.stringify({
      ...(isDirect
        ? buildDirectBookingBody(stripePaymentIntentId, requireProtectionChoice(stripePaymentIntentId))
        : buildReservationBody(stripePaymentIntentId, requireProtectionChoice(stripePaymentIntentId))),
      confirmationParams: confirmationParams(),
    });

    // fetch() does NOT reject on 4xx/5xx — the status must be checked explicitly
    // or a failed stage would silently let the charge proceed. It DOES reject
    // when the request never reaches the server (offline, DNS, blocked); that
    // is tagged so the payment form words it ("check your connection") instead
    // of showing the browser's "Failed to fetch".
    let response: Response;
    try {
      response = await fetch("/api/reservations/pending", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
    } catch (networkError) {
      throw new StageUnreachableError(networkError);
    }

    if (!response.ok) {
      const detail = await response.json().catch(() => null);
      // Pay pressed again on a payment that is ALREADY authorized (the first
      // attempt's finish failed): the booking is under way. Hand off to the
      // finishing page, and still throw so confirmPayment never runs again
      // (4b plan §9 M-A, §10 F-9). Never "you have not been charged" here.
      if (response.status === 409 && detail?.code === "already_authorized") {
        rememberLotForNextPage();
        saveRecoveryMarker({ paymentIntentId: stripePaymentIntentId, clientSecret: clientSecret ?? "" });
        // replace, not push: Back from the finishing page must not land on a
        // blank checkout that invites a second booking (and a second hold).
        router.replace(
          `/checkout/complete?payment_intent=${encodeURIComponent(
            stripePaymentIntentId
          )}&payment_intent_client_secret=${encodeURIComponent(clientSecret ?? "")}`
        );
        throw new Error(detail.error || "Your payment is authorized — we're finishing your booking.");
      }
      throw new Error(
        detail?.error ||
          "We couldn't prepare your booking. Please try again — you have not been charged."
      );
    }
  };

  // The confirmation / finishing pages read the lot from this cache when they
  // have it, and work without it. Storage can throw (blocked site data, quota)
  // and a throw here, AFTER the card is authorized, would surface as a raw
  // "QuotaExceededError" over a held card with Pay Now live again — so never
  // let it.
  const rememberLotForNextPage = () => {
    try {
      sessionStorage.setItem(`lot-${lot.id}`, JSON.stringify(lot));
    } catch {
      // best effort — see above
    }
  };

  // Handle successful Stripe payment - then create ResLab reservation.
  //
  // From here on the customer's card is AUTHORIZED. The only answers that keep
  // them on this page are the ones in which the engine has released that hold
  // (402 / 409). Everything else — in flight, unknown, unreadable — hands off to
  // /checkout/complete, which polls the engine for the truth. The rule itself
  // is `postAuthActionFor` (pure, unit-tested).
  const handlePaymentSuccess = async (stripePaymentIntentId: string) => {
    setIsSubmitting(true);
    setSubmitError(null);

    const handOff = (reason: string) => {
      rememberLotForNextPage();
      // So a refresh of the complete page (which scrubs its own URL) resumes
      // the same payment instead of "we couldn't identify this payment".
      saveRecoveryMarker({ paymentIntentId: stripePaymentIntentId, clientSecret: clientSecret ?? "" });
      if (reason !== "pending") {
        // Count how often the post-authorization recovery path fires, and why
        // — one issue per reason. WITH the PaymentIntent id: for a network
        // failure or a gateway timeout the server may have been killed
        // mid-fulfilment and sent nothing to Sentry, so this is the only
        // pointer ops has to the payment. No customer data.
        capturePaymentError(
          new Error(`checkout: handed off to /checkout/complete after payment (${reason})`),
          {
            stripePaymentIntentId,
            fingerprint: ["post-auth-handoff", reason],
            inventorySource: isDirect ? "direct" : "reslab",
          }
        );
      }
      // BOTH params are required. /checkout/complete authenticates against the
      // client secret — Stripe supplies it on its own redirects, and this
      // in-app hand-off must too. Sending only payment_intent made the page
      // fail its first check and show "we couldn't identify this payment" to a
      // customer whose card had just been authorized successfully.
      //
      // replace, not push: Back from the finishing page must not land on a
      // blank checkout that invites a second booking (and a second hold).
      router.replace(
        `/checkout/complete?payment_intent=${encodeURIComponent(
          stripePaymentIntentId
        )}&payment_intent_client_secret=${encodeURIComponent(clientSecret ?? "")}`
      );
    };

    let status = 0;
    let body: unknown = null;
    try {
      const response = await fetch("/api/reservations", {
        method: "POST",
        // With the client secret, so the answer can carry the booking key.
        headers: reservationRequestHeaders(clientSecret),
        body: JSON.stringify(
          isDirect
            ? buildDirectBookingBody(stripePaymentIntentId, requireProtectionChoice(stripePaymentIntentId))
            : buildReservationBody(stripePaymentIntentId, requireProtectionChoice(stripePaymentIntentId))
        ),
      });
      status = response.status;
      // A gateway 502/504 answers with an HTML page, not JSON. That is a
      // hand-off (status kept, body null), never a thrown "Payment Error".
      body = await response.json().catch(() => null);
    } catch (error) {
      console.error("Reservation request failed after payment:", error);
      status = 0;
      body = null;
    }

    const action = postAuthActionFor({ status, body });

    switch (action.kind) {
      case "confirmed": {
        // Store lot data for confirmation page
        rememberLotForNextPage();
        // The confirmation page sends the GA4 purchase only for this mark.
        markPurchaseToTrack(action.reservationNumber);

        // Redirect to confirmation page
        goToConfirmation(action.reservationNumber, action.bookingKey);
        return;
      }
      case "handoff":
        handOff(action.reason);
        return;
      case "stay":
        console.error("Reservation refused after payment:", action.message);
        setSubmitError(action.message);
        setIsSubmitting(false);
        return;
    }
  };

  // Submit booking (dev mode - no Stripe payment)
  const handleSubmit = async () => {
    setIsSubmitting(true);
    setSubmitError(null);

    try {
      // Get parking type ID from costData or lot pricing
      const parkingTypeId = costData?.parkingTypeId || lot.pricing?.parkingTypes?.[0]?.id;

      // Check if we have the required data for ResLab reservation
      const canCreateResLabReservation =
        lot.reslabLocationId &&
        costData?.costsToken &&
        parkingTypeId;

      if (!canCreateResLabReservation) {
        if (DEV_SKIP_PAYMENT) {
          // Dev mode without full API data - create mock confirmation
          console.log("[DEV MODE] Creating mock reservation (missing costsToken or parkingTypeId)");
          // DEV- so a mock id never matches the real TRP- confirmation format (direct lots, A-21).
          const confirmationId = `DEV-${Date.now().toString(36).toUpperCase()}`;

          // Store lot data for confirmation page (in case lot ID isn't in mock data)
          sessionStorage.setItem(`lot-${lot.id}`, JSON.stringify(lot));

          goToConfirmation(confirmationId);
          return;
        }

        // Production mode - missing required data
        throw new Error("Unable to complete booking. Please try again.");
      }

      // In dev mode, skip Stripe payment and go straight to ResLab
      if (DEV_SKIP_PAYMENT) {
        console.log("[DEV MODE] Skipping Stripe payment, creating ResLab reservation directly");
      }

      // Build extra fields for API (same function as buildReservationBody)
      const extraFields = extraFieldsForRequest();

      // Create reservation via API
      const response = await fetch("/api/reservations", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          locationId: lot.reslabLocationId,
          costsToken: costData.costsToken,
          fromDate: fromDate,
          toDate: toDate,
          parkingTypeId: parkingTypeId,
          customer: customerDetails,
          vehicle: vehicleDetails,
          extraFields,
          // Location info for Supabase
          locationName: lot.name,
          locationAddress: `${lot.address}, ${lot.city}, ${lot.state}`,
          airportCode: lot.airportCode || "",
          // Pricing info
          subtotal: costData.subtotal || priceBreakdown.subtotal,
          taxTotal: costData.taxTotal || priceBreakdown.taxes,
          feesTotal: costData.feesTotal || priceBreakdown.fees,
          grandTotal: costData.grandTotal || priceBreakdown.total,
          triplyServiceFee: priceBreakdown.serviceFee,
          // User ID for linking to account (if logged in)
          userId: user?.id || null,
          // Park Guard tier ("A" | "B" | "C") or null. Sent explicitly (never
          // omitted) so the API boundary sees an unambiguous value — avoids
          // the "silent default" anti-pattern from CLAUDE.md.
          protectionPlanCode: protectionChoiceToCode(requireProtectionChoice()),
        }),
      });

      const result = await response.json();

      if (!response.ok) {
        throw new Error(result.error || "Failed to create reservation");
      }

      // Store lot data for confirmation page (in case lot ID isn't in mock data)
      sessionStorage.setItem(`lot-${lot.id}`, JSON.stringify(lot));
      // The confirmation page sends the GA4 purchase only for this mark.
      markPurchaseToTrack(result.reservation.reservationNumber);

      // Redirect to confirmation page with reservation number
      goToConfirmation(result.reservation.reservationNumber);
    } catch (error) {
      console.error("Reservation error:", error);
      setSubmitError(
        error instanceof Error ? error.message : "Failed to complete booking"
      );
      setIsSubmitting(false);
    }
  };

  // A size change is display + staged-payload only: no PaymentIntent update.
  // The URL keeps the choice so a refresh does not lose it.
  const handleVehicleSizeChange = (code: string) => {
    setVehicleChoice({ code, source: "checkout" });
    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      url.searchParams.set("vehicleSize", code);
      url.searchParams.set("vehicleSizeSource", "checkout");
      window.history.replaceState(window.history.state, "", url.toString());
    }
  };

  // R1: the at-lot estimate and trip total are their OWN display fields —
  // never folded into priceBreakdown, whose total/dueNow are the card charge.
  const vehicleEstimate = (() => {
    if (!isDirect || !directTerms || !vehicleChoice) return null;
    const option = vehicleSizeOptions(directTerms.vehicleSurcharges).find((o) => o.code === vehicleChoice.code);
    if (!option) return null;
    const e = atLotEstimate(option, directTerms.days, directTerms.taxRatePercent);
    return {
      label: option.label,
      ...e,
      tripTotalCents: Math.round(priceBreakdown.total * 100) + e.atLotCents,
    };
  })();

  return (
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
      {/* Main Form */}
      <div className="lg:col-span-2">
        <div ref={formAreaRef} className="bg-white rounded-xl shadow-sm border border-gray-200 p-4 sm:p-8">
          <CheckoutSteps currentStep={currentStep} />

          {currentStep === "details" && (
            <CheckoutTripStrip
              lotName={lot.name}
              checkIn={checkIn}
              checkOut={checkOut}
              price={tripStripPrice({
                priced: isPricedLoad(costData),
                priceBreakdown,
                vehicleEstimate,
                usdLabel: converted,
              })}
              summaryId={ORDER_SUMMARY_ID}
            />
          )}

          {currentStep === "details" && (
            <CustomerDetailsStep
              data={customerDetails}
              onChange={setCustomerDetails}
              onNext={handleCustomerNext}
              errors={customerErrors}
              showFreeCancellation={showFreeCancellation}
              shortNoticeCancelText={shortNoticeCancelText}
            />
          )}

          {currentStep === "vehicle" && (
            <>
              <VehicleDetailsStep
                data={vehicleDetails}
                onChange={setVehicleDetails}
                onNext={handleVehicleNext}
                onBack={handleVehicleBack}
                errors={vehicleErrors}
                extraFields={lot.extraFields}
                // Hide by NAME: every lot field the vehicle inputs answer. Safe
                // to hide even while the inputs are empty — the step cannot
                // advance until all five are filled (validateVehicleDetails),
                // so a hidden field is never sent blank.
                filledByVehicleStep={new Set((lot.extraFields ?? []).filter((f) => isVehicleFieldName(f.name)).map((f) => f.name))}
                extraFieldValues={extraFieldValues}
                extraFieldErrors={extraFieldErrors}
                onExtraFieldChange={(name, value) => {
                  setExtraFieldValues((prev) => ({ ...prev, [name]: value }));
                  setExtraFieldErrors((prev) => {
                    if (!(name in prev)) return prev;
                    const next = { ...prev };
                    delete next[name];
                    return next;
                  });
                }}
                isLoading={isCreatingPaymentIntent}
              />
              {promoNotice && (
                <div role="status" className="mt-4 p-4 bg-amber-50 border border-amber-200 rounded-lg">
                  <p className="text-amber-800 text-sm">{promoNotice}</p>
                </div>
              )}
              {submitError && (
                <div className="mt-4 p-4 bg-red-50 border border-red-200 rounded-lg">
                  <p className="text-red-700 text-sm">{submitError}</p>
                </div>
              )}
            </>
          )}

          {currentStep === "payment" && (
            DEV_SKIP_PAYMENT ? (
              // Dev mode: skip payment, create reservation directly
              <div className="space-y-6">
                <div className="bg-purple-100 border border-purple-300 rounded-lg p-3 flex items-center gap-2">
                  <div className="bg-purple-500 text-white text-xs font-bold px-2 py-0.5 rounded">
                    DEV MODE
                  </div>
                  <p className="text-purple-800 text-sm">
                    Stripe payment is bypassed. Reservation will be created directly.
                  </p>
                </div>
                {submitError && (
                  <div className="p-4 bg-red-50 border border-red-200 rounded-lg">
                    <p className="text-red-700 text-sm">{submitError}</p>
                  </div>
                )}
                <div className="flex gap-4">
                  <button
                    type="button"
                    onClick={handlePaymentBack}
                    disabled={isSubmitting}
                    className="flex items-center justify-center px-6 py-3 border border-gray-300 rounded-lg text-gray-700 font-medium hover:bg-gray-50 transition-colors disabled:opacity-50"
                  >
                    Back
                  </button>
                  <button
                    type="button"
                    onClick={handleSubmit}
                    disabled={isSubmitting}
                    className="flex-1 bg-brand-orange text-white font-bold py-3.5 rounded-lg hover:bg-orange-600 transition-all shadow-md disabled:opacity-50 flex items-center justify-center gap-2"
                  >
                    {isSubmitting ? "Creating Reservation..." : `Complete Booking (Dev) - ${money(priceBreakdown.total, converted)}`}
                  </button>
                </div>
              </div>
            ) : clientSecret ? (
              <StripeProvider clientSecret={clientSecret}>
                <StripePaymentForm
                  priceBreakdown={priceBreakdown}
                  acceptedTerms={acceptedTerms}
                  onTermsChange={setAcceptedTerms}
                  onBack={handlePaymentBack}
                  onPaymentSuccess={handlePaymentSuccess}
                  onBeforeConfirm={
                    paymentIntentId
                      ? () => stagePendingBooking(paymentIntentId)
                      : undefined
                  }
                  isSubmitting={isSubmitting}
                  submitError={submitError}
                  dueAtLocation={lot.dueAtLocation}
                  protectionPlanChoice={protectionPlanChoice}
                  protectionHidden={protectionHidden}
                  usdLabel={converted}
                  onProtectionPlanChange={handleProtectionPlanChange}
                  protectionPlanUpdating={protectionPlanUpdating}
                  protectionChoiceError={protectionChoiceError}
                  protectionStateAmbiguous={protectionStateAmbiguous}
                  priceVersion={priceVersion}
                  paymentIntentId={paymentIntentId ?? undefined}
                  vehicleSizeAnswered={vehicleSizeAnswered}
                  renderVehicleSize={
                    isDirect && directTerms && directTerms.vehicleSurcharges.length > 0
                      ? (disabled) => (
                          <VehicleSizeSelector
                            terms={directTerms}
                            value={vehicleChoice?.code ?? null}
                            onChange={handleVehicleSizeChange}
                            disabled={disabled}
                          />
                        )
                      : undefined
                  }
                />
              </StripeProvider>
            ) : (
              <div className="text-center py-8">
                <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-brand-orange mx-auto mb-4" />
                <p className="text-gray-500">Initializing payment...</p>
              </div>
            )
          )}
        </div>
      </div>

      {/* Order Summary Sidebar */}
      <div id={ORDER_SUMMARY_ID} className="lg:col-span-1 scroll-mt-24">
        <OrderSummary
          lot={lot}
          usdLabel={converted}
          checkIn={checkIn}
          checkOut={checkOut}
          checkInTime={checkInTime}
          checkOutTime={checkOutTime}
          priceBreakdown={priceBreakdown}
          promoCode={promoCode}
          promoPercent={promoRule?.percent ?? null}
          onApplyPromo={handleApplyPromo}
          onRemovePromo={handleRemovePromo}
          // Lock promo while the PaymentIntent is being created and once it
          // exists. A promo applied then would update the displayed total but
          // NOT the PI amount, so Stripe would charge the wrong total.
          promoLocked={clientSecret !== null ? "payment" : isCreatingPaymentIntent ? "creating" : null}
          vehicleEstimate={vehicleEstimate}
          showFreeCancellation={showFreeCancellation}
          shortNoticeCancelText={shortNoticeCancelText}
        />
      </div>
    </div>
  );
}
