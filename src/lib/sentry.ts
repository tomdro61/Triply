import * as Sentry from "@sentry/nextjs";

type BookingErrorContext = {
  lotId?: string;
  step?: "search" | "details" | "checkout" | "confirmation" | "account";
  userId?: string;
  airportCode?: string;
  confirmationNumber?: string;
  /** Tag `inventory_source` (direct lots, 4b plan §9.3). */
  inventorySource?: "reslab" | "direct";
  /** Group events by this instead of the stack trace (one Sentry issue per key). */
  fingerprint?: string[];
  /** Below `error` for something worth seeing that is not a fault (e.g. the
   *  lot's price dropped after checkout; the customer pays what they
   *  authorized). Omitted = Sentry's default. */
  level?: "warning" | "info";
};

export function captureBookingError(
  error: Error,
  context: BookingErrorContext
) {
  Sentry.withScope((scope) => {
    scope.setTag("booking.step", context.step);
    if (context.fingerprint) scope.setFingerprint(context.fingerprint);
    if (context.inventorySource) scope.setTag("inventory_source", context.inventorySource);
    if (context.lotId) scope.setTag("booking.lotId", context.lotId);
    if (context.airportCode) scope.setTag("booking.airport", context.airportCode);
    if (context.confirmationNumber) {
      // setContext, not setTag — confirmation numbers are per-event unique;
      // using them as tags creates high-cardinality index bloat in Sentry.
      // Clamp to a reasonable length so a malformed path param can't push
      // an unbounded string into Sentry.
      scope.setContext("booking", {
        confirmationNumber: context.confirmationNumber.slice(0, 64),
      });
    }
    if (context.userId) scope.setUser({ id: context.userId });
    if (context.level) scope.setLevel(context.level);
    Sentry.captureException(error);
  });
}

export function capturePaymentError(
  error: Error,
  context: {
    stripePaymentIntentId?: string;
    amount?: number;
    userId?: string;
    /** Group events by this instead of the stack trace — one Sentry issue (and
     *  one new-issue email) per key, e.g. per PaymentIntent. */
    fingerprint?: string[];
    /** Tag `inventory_source` (direct lots, 4b plan §9.3). */
    inventorySource?: "reslab" | "direct";
    /** Send only what this call sets (onlyOwnData): no incoming request body,
     *  breadcrumbs or user. For a report that can fire from the Stripe webhook
     *  (the event's metadata holds the customer's email) or a booking POST
     *  (the body is the customer's details). The amount moves to `detail`. */
    ownDataOnly?: boolean;
  }
) {
  Sentry.withScope((scope) => {
    if (context.ownDataOnly) {
      scope.addEventProcessor((event) =>
        onlyOwnData(event, context.amount !== undefined ? { "payment.amount": context.amount } : undefined)
      );
    }
    scope.setTag("payment.error", "true");
    if (context.inventorySource) scope.setTag("inventory_source", context.inventorySource);
    if (context.fingerprint) scope.setFingerprint(context.fingerprint);
    if (context.stripePaymentIntentId) {
      scope.setTag("payment.intentId", context.stripePaymentIntentId);
    }
    if (context.amount) {
      scope.setExtra("payment.amount", context.amount);
    }
    if (context.userId) scope.setUser({ id: context.userId });
    scope.setLevel("error");
    Sentry.captureException(error);
  });
}

export function captureAPIError(
  error: Error,
  context: {
    endpoint: string;
    method: string;
    statusCode?: number;
    /** A sub-step within the endpoint (e.g. a best-effort side write). */
    stage?: string;
    /** An upstream error code (e.g. Postgres SQLSTATE). */
    code?: string;
    /**
     * Free-form diagnostic context attached to the event WITHOUT affecting
     * grouping (unlike the message). Use for per-event detail such as a
     * PostgREST `details`/`hint`, a failing row, or how many times a deduped
     * fault has already occurred on a warm instance (see /api/newsletter).
     * Lands in the "detail" context. (Same shape as PR #31's addition — keep
     * these identical so the two branches merge cleanly.)
     */
    extra?: Record<string, unknown>;
    /** Opt-in severity for an expected degradation (e.g. a time budget ran
     *  out). Omitted = Sentry's default for an exception, as before. */
    level?: "warning" | "info";
    /** Group events by this instead of the stack trace (one Sentry issue per key). */
    fingerprint?: string[];
  }
) {
  Sentry.withScope((scope) => {
    if (context.fingerprint) scope.setFingerprint(context.fingerprint);
    scope.setTag("api.endpoint", context.endpoint);
    scope.setTag("api.method", context.method);
    if (context.statusCode) {
      scope.setTag("api.statusCode", context.statusCode.toString());
    }
    if (context.stage) scope.setTag("api.stage", context.stage);
    if (context.code) scope.setContext("api", { code: context.code });
    if (context.extra) {
      scope.setContext("detail", context.extra);
    }
    if (context.level) scope.setLevel(context.level);
    Sentry.captureException(error);
  });
}

export function captureParkGuardError(
  error: Error,
  context: {
    bookingId?: string;
    reslabReservationNumber?: string;
    operation: "capture" | "update";
    statusCode?: number;
    /**
     * Park Guard's identifier — set when PG returned one but a downstream
     * step failed (e.g., local DB write of pg_identifier failed). Surfaced
     * as a structured context field so ops can recover it programmatically
     * instead of parsing the error message string.
     */
    pgIdentifier?: string;
  }
) {
  Sentry.withScope((scope) => {
    scope.setTag("parkguard.error", "true");
    scope.setTag("parkguard.operation", context.operation);
    if (context.bookingId) scope.setTag("parkguard.bookingId", context.bookingId);
    if (context.reslabReservationNumber) {
      scope.setTag("parkguard.reslabReservationNumber", context.reslabReservationNumber);
    }
    if (context.statusCode) {
      scope.setTag("parkguard.statusCode", context.statusCode.toString());
    }
    if (context.pgIdentifier) {
      scope.setContext("parkguard", { pgIdentifier: context.pgIdentifier });
    }
    scope.setLevel("error");
    Sentry.captureException(error);
  });
}

/**
 * A Stripe payment on our account that did NOT come from checkout — a Payment
 * Link, a dashboard charge, a manual invoice. Nothing to fulfil, nothing wrong.
 * Recorded at info level under its own fingerprint so it is visible without
 * paging as a "cannot fulfil" error (TRIPLY-24 was a $4.74 Payment Link).
 */
export function captureNonCheckoutPayment(context: {
  stripePaymentIntentId: string;
  amount: number;
  eventType: string;
}) {
  Sentry.withScope((scope) => {
    scope.setLevel("info");
    scope.setTag("payment.nonCheckout", "true");
    scope.setTag("payment.intentId", context.stripePaymentIntentId);
    scope.setFingerprint(["payment", "non-checkout"]);
    scope.setContext("payment", {
      amount: context.amount,
      eventType: context.eventType,
    });
    Sentry.captureMessage(
      `Non-checkout Stripe payment received (${context.eventType}, $${context.amount.toFixed(2)}) — no lotId metadata, no staged booking; nothing to fulfil`
    );
  });
}

/**
 * An Apple Pay / Google Pay sheet that closed without paying: elements.submit()
 * answered `validation_error` / `incomplete` with a wallet selected. Nothing
 * was staged or confirmed. Usually the customer closed it, but the client
 * cannot tell that from a sheet that failed and closed itself (a live-mode
 * domain / merchant-validation problem looks identical), so this is recorded
 * at info level, one fingerprint per method ("unknown" when the Payment
 * Element's change event had not fired; "card" / "link" if the bare code ever
 * comes from them): a jump after a deploy or a live-mode change is visible,
 * and a single close never pages as a payment error.
 */
export function captureWalletSheetClosed(context: {
  method: string;
  stripePaymentIntentId?: string;
  amount: number;
}) {
  Sentry.withScope((scope) => {
    scope.setLevel("info");
    scope.setTag("payment.walletClosed", context.method);
    if (context.stripePaymentIntentId) scope.setTag("payment.intentId", context.stripePaymentIntentId);
    scope.setFingerprint(["elements-submit", "wallet-closed", context.method]);
    scope.setContext("payment", { amount: context.amount, method: context.method });
    Sentry.captureMessage(
      context.method === "apple_pay" || context.method === "google_pay"
        ? `Wallet sheet closed without paying (${context.method})`
        : `Bare \`incomplete\` from elements.submit() with ${context.method} selected — wallet close not confirmed`
    );
  });
}

/**
 * The pre-charge "lot-declared fields" check in /api/reservations/pending.
 *
 * Deliberately NOT capturePaymentError: nothing here is a payment failure, and
 * on a bad ResLab afternoon a skip fires on every checkout — filed as
 * `payment.error` it would bury the real ones. Warning level and its own tag;
 * the PaymentIntent id stays a tag so a skip can be matched to a later
 * fulfilment failure for the same payment.
 *
 * Grouping: skips are one issue (they follow ResLab's health, not a lot). A
 * refusal or a missing lot is grouped PER LOT, so a lot that starts turning
 * customers away opens its own issue instead of adding events to an old one.
 */
export function captureRequiredFieldCheck(
  outcome: "skipped" | "refused" | "lot_not_found",
  message: string,
  context: {
    stripePaymentIntentId: string;
    locationId: number;
    /** Field names, a ResLab status, a parse issue — never customer answers. */
    detail?: Record<string, unknown>;
  }
) {
  Sentry.withScope((scope) => {
    scope.setLevel("warning");
    scope.setTag("check", "required_extra_fields");
    scope.setTag("check.outcome", outcome);
    scope.setTag("payment.intentId", context.stripePaymentIntentId);
    scope.setTag("booking.lotId", String(context.locationId));
    scope.setFingerprint(
      outcome === "skipped"
        ? ["required-extra-fields", outcome]
        : ["required-extra-fields", outcome, String(context.locationId)]
    );
    if (context.detail) scope.setContext("detail", context.detail);
    Sentry.captureException(new Error(message));
  });
}

/** Which comparison, and the outcomes each can report (payment-compare.ts). */
export type PaymentCompareOutcome = {
  request: "match" | "differs" | "row_differs" | "fee_differs" | "fee_unknown" | "payment_record_unusable";
  unstaged: "no_staged_row";
  price_check: "match" | "payment_fee_over" | "payment_fee_within" | "fee_unreadable" | "unverified";
  reservation: "match" | "differs";
};
export type PaymentCompareSite = keyof PaymentCompareOutcome;

/**
 * Reduces an event to what the comparison itself put on it: its message,
 * level, tags, fingerprint and `detail` (plus the trace ids). Everything the
 * SDK adds from its surroundings goes: the incoming request, breadcrumbs
 * (console output and outgoing URLs from earlier in the same invocation),
 * the user, `extra` and every other context.
 */
export function onlyOwnData<T extends { request?: unknown; breadcrumbs?: unknown; user?: unknown; extra?: unknown; contexts?: Record<string, unknown> }>(
  event: T,
  /** The caller's own detail: a `detail` context inherited from the surroundings is never kept. */
  detail?: Record<string, unknown>
): T {
  delete event.request;
  delete event.breadcrumbs;
  delete event.user;
  delete event.extra;
  const trace = event.contexts?.trace;
  event.contexts = { ...(detail !== undefined && { detail }), ...(trace !== undefined && { trace }) };
  return event;
}

/**
 * A report-only comparison at fulfilment (src/lib/booking/payment-compare.ts).
 * Never a payment error: nothing was decided, nothing failed. `info` for a
 * match, `warning` for every other outcome; one issue per site and outcome,
 * so a level never changes inside an issue.
 *
 * The event is cut down to its own data (onlyOwnData). These fire on every
 * path into the booking engine: POST /api/reservations (the body is the
 * customer's details), /api/reservations/complete, the Stripe webhook (the
 * body is the event, whose metadata holds the customer's email) and the sweep
 * cron (several bookings in one invocation, so breadcrumbs from one would
 * ride on the next).
 */
export function capturePaymentCompare<S extends PaymentCompareSite>(
  site: S,
  outcome: PaymentCompareOutcome[S] | "crashed",
  context: {
    stripePaymentIntentId: string;
    livemode: boolean;
    tags?: Record<string, string>;
    /** Field names, ids and cents. Never customer details. */
    detail?: Record<string, string | number | boolean | null | readonly string[]>;
  }
) {
  Sentry.withScope((scope) => {
    scope.setLevel(outcome === "match" ? "info" : "warning");
    scope.setTag("check", "payment_compare");
    scope.setTag("check.site", site);
    scope.setTag("check.outcome", outcome);
    scope.setTag("payment.intentId", context.stripePaymentIntentId);
    scope.setTag("payment.livemode", context.livemode ? "live" : "test");
    for (const [key, value] of Object.entries(context.tags ?? {})) scope.setTag(key, value);
    scope.setFingerprint(["payment-compare", site, outcome]);
    scope.addEventProcessor((event) => onlyOwnData(event, context.detail));
    Sentry.captureMessage(`payment compare: ${site} ${outcome}`);
  });
}

/**
 * Direct-lot notice to the LOT (4b plan §3.4). The lot's only channel for a
 * booking or a cancellation — every failed or skipped send is an event, tagged
 * so an alert rule can page on `direct_lot_notice:failed`.
 */
export function captureDirectLotNotice(
  error: Error,
  context: { stripePaymentIntentId: string; kind: "booking" | "cancel"; outcome: "sent" | "not_claimed" | "skipped" | "failed" }
) {
  Sentry.withScope((scope) => {
    scope.setTag("direct_lot_notice", context.outcome);
    scope.setTag("direct_lot_notice.kind", context.kind);
    scope.setTag("inventory_source", "direct");
    scope.setTag("payment.intentId", context.stripePaymentIntentId);
    scope.setLevel(context.outcome === "failed" ? "error" : "warning");
    Sentry.captureException(error);
  });
}

/**
 * Direct-lot payout statement email (Phase 6a). Sent after the month is marked
 * paid; a skipped or failed send leaves the statement paid but un-emailed, and
 * the admin page offers a re-send. Tagged `direct_lot_statement:<outcome>`.
 */
export function captureDirectLotStatement(
  error: Error,
  context: { statementId: string; outcome: "skipped" | "failed" | "unknown" }
) {
  Sentry.withScope((scope) => {
    scope.setTag("direct_lot_statement", context.outcome);
    scope.setTag("inventory_source", "direct");
    scope.setContext("statement", { statementId: context.statementId });
    scope.setLevel(context.outcome === "skipped" ? "warning" : "error");
    Sentry.captureException(error);
  });
}
