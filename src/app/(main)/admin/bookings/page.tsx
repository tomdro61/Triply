"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  Search,
  ChevronLeft,
  ChevronRight,
  Loader2,
  MapPin,
  Clock,
  Filter,
  Download,
  Eye,
  Calendar,
  X,
  ShieldCheck,
} from "lucide-react";
import { formatDate, formatDateTime, formatPrice } from "@/lib/utils";
import { csvEscape } from "@/lib/utils/csv";
import { captureAPIError } from "@/lib/sentry";
import type { AttributionRow } from "@/lib/attribution/display";
import { bookingSourceLabel as sourceLabel } from "@/lib/attribution/source";
import { isCancellable, type CancellabilityResult } from "@/lib/cancellation/eligibility";
import {
  adminRefundOptions,
  adminRefundRequestFlags,
  defaultAdminRefundChoice,
  paidOnlineCents,
  parkGuardKeptCents,
  parkGuardWholesaleMissing,
  policyReasonText,
  serviceFeeCents,
  type AdminRefundChoice,
  type AdminRefundFlags,
  type AdminRefundOption,
} from "@/lib/cancellation/admin-refund-choice";
import {
  ADMIN_CANCELLATION_REASONS,
  CANCELLATION_REASON_LABELS,
  adminReasonSchema,
  type AdminCancellationReason,
  type CancellationReason,
} from "@/lib/cancellation/reason-codes";
// Type-only (erased at build): the server's own unions, so a new action, skip
// reason or outcome fails the build here instead of rendering a generic line.
import type { DirectAdminAction } from "@/lib/direct/admin-actions/booking";
import type { BookingAlertKind, OpenAlert } from "@/lib/direct/admin-actions/alerts";
import type { CustomerEmailOutcome, DirectRedriveSkipReason } from "@/lib/booking/create-booking";
import type { LotNoticeOutcome } from "@/lib/direct/lot-notice";
import { adminDateRange } from "@/lib/admin/eastern-day";

interface Booking {
  id: string;
  reslab_reservation_number: string;
  /** NULL on a direct-lot booking (Triply-owned lot, no ResLab location). */
  reslab_location_id: number | null;
  /** "direct" = Triply-owned lot (migration 034); anything else is ResLab. */
  inventory_source?: string | null;
  /** The direct lot's CMS id; NULL on ResLab rows. */
  direct_lot_id?: string | null;
  /**
   * Direct lots (migration 036): the oversized-vehicle estimate PAID AT THE
   * LOT. Display only — never part of any online figure. NULL on ResLab rows.
   */
  vehicle_size_label?: string | null;
  vehicle_surcharge_cents?: number | null;
  vehicle_surcharge_tax_cents?: number | null;
  location_name: string;
  /** The lot's IANA zone — the 24 h free-cancellation rule is judged in it. */
  location_timezone?: string | null;
  check_in: string;
  check_out: string;
  subtotal: string;
  tax_total: string;
  fees_total: string;
  grand_total: string;
  triply_service_fee: string;
  due_at_location: string | null;
  discount_amount: string | null;
  promo_code: string | null;
  stripe_payment_intent_id: string | null;
  status: string;
  protection_plan: string | null;
  protection_plan_price: string | null;
  /** PG wholesale snapshotted per row at fulfilment (migration 021). */
  protection_plan_wholesale: string | null;
  pg_identifier: string | null;
  pg_sync_status: "pending" | "synced" | "skipped_missing_data" | null;
  /** Marketing attribution (migration 023). channel is the derived first-touch
   *  channel; attribution.first.cmp is the utm_campaign. Visitor-controlled
   *  strings — render as text only, never as an href. */
  channel: AttributionRow["channel"];
  airport_code: string | null;
  attribution: AttributionRow["attribution"];
  vehicle_info: {
    make: string;
    model: string;
    color: string;
    licensePlate: string;
    state: string;
  };
  created_at: string;
  /** Migration 032. Absent until 032 is applied; NULL = unknown. */
  cancellation_reason?: CancellationReason | null;
  cancellation_note?: string | null;
  cancelled_by?: "customer" | "admin" | "system" | null;
  customers: {
    id: string;
    email: string;
    first_name: string;
    last_name: string;
    phone: string;
  };
}

interface Pagination {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

function StatusBadge({ status }: { status: string }) {
  const statusStyles: Record<string, string> = {
    confirmed: "bg-green-100 text-green-800",
    cancelled: "bg-red-100 text-red-800",
    refunded: "bg-yellow-100 text-yellow-800",
    completed: "bg-gray-100 text-gray-800",
  };

  return (
    <span
      className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${
        statusStyles[status] || "bg-gray-100 text-gray-800"
      }`}
    >
      {status.charAt(0).toUpperCase() + status.slice(1)}
    </span>
  );
}

/** ResLab vs Triply's own (direct) lots — the list column, filter and CSV. */
const inventoryLabel = (b: Pick<Booking, "inventory_source">) =>
  b.inventory_source === "direct" ? "Triply lot" : "ResLab";

const usdFromCents = (c: number) => formatPrice(c / 100);

/** The dialog's refund choice for one booking, with the policy read it was shown with. */
interface StoredRefundChoice {
  bookingId: string;
  choice: AdminRefundChoice;
  /** The free-cancellation rule's answer when the dialog opened. */
  policy: CancellabilityResult;
  /** What that rule pre-selected (tagged "Policy default"). */
  policyChoice: AdminRefundChoice;
}

/**
 * The cancel dialog's wording for one refund choice. The figures are estimates
 * from the booking row (see admin-refund-choice.ts); the route works the actual
 * refund out from what Stripe received.
 */
function refundChoiceText(
  o: AdminRefundOption,
  b: Booking
): { title: string; detail: string | null; amount: string } {
  const feeCents = serviceFeeCents(b);
  const fee = usdFromCents(feeCents);
  // Park Guard's non-refundable part the fee choices keep (0 without PG or with no wholesale).
  const pgKeptCents = parkGuardKeptCents(b);
  const pgKept = usdFromCents(pgKeptCents);
  const amount = o.refundCents === null ? "estimate unavailable" : `about ${usdFromCents(o.refundCents)} back`;
  switch (o.choice) {
    case "keep_fee":
      return {
        title: `Keep the ${fee} service fee`,
        detail: pgKeptCents > 0 ? `Park Guard's ${pgKept} non-refundable part is kept too.` : null,
        amount,
      };
    case "refund_fee":
      if (pgKeptCents > 0) {
        return {
          title: feeCents > 0 ? `Refund the ${fee} service fee too` : "Refund everything but Park Guard's non-refundable part",
          detail: `Park Guard's ${pgKept} non-refundable part is still kept, as on an online cancel.`,
          amount,
        };
      }
      return {
        title: "Refund everything, service fee included",
        detail:
          parkGuardWholesaleMissing(b)
            ? "Park Guard's wholesale isn't recorded on this booking, so nothing is withheld (Triply absorbs it)."
            : null,
        amount,
      };
    case "refund_all":
      return {
        title: "Refund everything, Park Guard included",
        detail: `For when the lot turned the customer away: Triply absorbs Park Guard's ${pgKept} non-refundable part.`,
        amount,
      };
  }
}

type InventoryFilter = "all" | "reslab" | "direct";
/** Live vs test bookings (staging and production share one database). */
type ModeFilter = "live" | "test" | "all";
const asModeFilter = (v: unknown): ModeFilter | null => (v === "live" || v === "test" || v === "all" ? v : null);

/** GET /api/admin/direct-bookings/action — what the direct-lot panel shows. */
interface DirectLotInfo {
  lotRecipients: string[] | null;
  cmsInbox: string[] | null;
  recipientsRev: number | null;
  lotNotifiedAt: string | null;
  lotNoticeClaimedAt: string | null;
  lotCancelNotifiedAt: string | null;
  /** Has the original customer confirmation gone? null = couldn't read. */
  customerEmailSent: boolean | null;
  /** null = couldn't read. */
  openAlerts: OpenAlert[] | null;
  otherEnvironment: boolean;
}

type DirectAction = DirectAdminAction;

const DIRECT_ACTION_LABELS: Record<DirectAction, string> = {
  retry_lot_notice: "Retry lot notice",
  repoint_lot_inbox: "Re-point to current CMS inbox",
  resend_lot_cancellation: "Re-send lot cancellation",
  resend_customer_confirmation: "Re-send customer confirmation",
  resolve_alerts: "Lot phoned — mark resolved",
};

/**
 * The lot was told, but the customer's original confirmation never went:
 * `retry_lot_notice` then sends only that confirmation (the notice answers
 * not_claimed), so the button reads "Send confirmation now".
 */
const confirmationOnly = (status: string, data: DirectLotInfo) =>
  status === "confirmed" && !!data.lotNotifiedAt && data.customerEmailSent === false;

const actionLabel = (action: DirectAction, status: string, data: DirectLotInfo) =>
  action === "retry_lot_notice" && confirmationOnly(status, data) ? "Send confirmation now" : DIRECT_ACTION_LABELS[action];

const ALERT_KIND_LABELS: Record<BookingAlertKind, string> = {
  lot_notice: "Lot not told about the booking",
  cancel_notice: "Lot not told about the cancellation",
  followup: "Manifest follow-up cancel failed",
};

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const strOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);
const hasKey = <K extends string>(map: Record<K, unknown>, v: unknown): v is K =>
  typeof v === "string" && Object.prototype.hasOwnProperty.call(map, v);

function parseOpenAlerts(v: unknown): OpenAlert[] | null {
  if (!Array.isArray(v)) return null;
  const out: OpenAlert[] = [];
  for (const item of v) {
    if (typeof item !== "object" || item === null) continue;
    const r = item as Record<string, unknown>;
    if (!hasKey(ALERT_KIND_LABELS, r.kind) || typeof r.first_seen_at !== "string") continue;
    out.push({ kind: r.kind, first_seen_at: r.first_seen_at, alerted_at: strOrNull(r.alerted_at) });
  }
  return out;
}

function parseDirectLotInfo(body: Record<string, unknown>): DirectLotInfo {
  return {
    lotRecipients: isStringArray(body.lotRecipients) ? body.lotRecipients : null,
    cmsInbox: isStringArray(body.cmsInbox) ? body.cmsInbox : null,
    recipientsRev: typeof body.recipientsRev === "number" ? body.recipientsRev : null,
    lotNotifiedAt: strOrNull(body.lotNotifiedAt),
    lotNoticeClaimedAt: strOrNull(body.lotNoticeClaimedAt),
    lotCancelNotifiedAt: strOrNull(body.lotCancelNotifiedAt),
    customerEmailSent: typeof body.customerEmailSent === "boolean" ? body.customerEmailSent : null,
    openAlerts: parseOpenAlerts(body.openAlerts),
    otherEnvironment: body.otherEnvironment === true,
  };
}

const RETRY_SKIP_REASONS: Record<DirectRedriveSkipReason, string> = {
  not_direct: "Stripe doesn't record this as a Triply-lot booking — nothing sent.",
  refunded: "The payment was refunded in full — nothing sent.",
  held: "The booking's own checkout is still finishing — nothing sent. Try again in a couple of minutes.",
  no_number: "The checkout record has no confirmation number — nothing sent. Handle it by hand.",
  unreadable: "The booking couldn't be read back — nothing sent. See Sentry.",
  not_confirmed: "The booking is no longer confirmed — nothing sent.",
  mid_cancel: "A cancellation is in progress — nothing sent.",
};

const NOTICE_OUTCOMES: Record<LotNoticeOutcome, string> = {
  sent: "Lot notice sent.",
  not_claimed: "Nothing sent — the notice was already sent or another send holds it. Refresh in a few minutes.",
  skipped: "Not sent — no test inbox is configured here (DIRECT_LOT_NOTICE_OVERRIDE_TO).",
  failed:
    "The lot notice failed or Resend didn't answer — see Sentry. If it didn't answer it may still arrive; don't retry for 5 minutes.",
};

/** null = nothing worth saying (it had already gone). */
const CUSTOMER_EMAIL_OUTCOMES: Record<CustomerEmailOutcome, string | null> = {
  sent: "The customer's confirmation (unsent until now) was also sent.",
  failed: "The customer's confirmation (also unsent) didn't go — see Sentry; it is retried automatically.",
  not_claimed: "The customer's confirmation was already sent or is being sent elsewhere.",
  already_sent: null,
};

/** "Send confirmation now" (the lot already told): only the confirmation's outcome matters. */
const CONFIRMATION_ONLY_OUTCOMES: Record<CustomerEmailOutcome, { ok: boolean; message: string }> = {
  sent: { ok: true, message: "Customer confirmation sent." },
  failed: {
    ok: false,
    message: "The customer's confirmation didn't go — see Sentry; it is retried automatically until check-out.",
  },
  not_claimed: { ok: false, message: "The confirmation was already sent or is being sent elsewhere — refresh in a few minutes." },
  already_sent: { ok: true, message: "The confirmation had already gone — nothing sent." },
};

const UNEXPECTED_REPLY = { ok: false, message: "Unexpected reply — refresh and check before trying again." };

/** The outcome line for a 2xx action response. Reads the body defensively — never claims more than it says. */
function describeDirectOutcome(
  action: DirectAction,
  body: Record<string, unknown>,
  onlyConfirmation: boolean
): { ok: boolean; message: string } {
  if (action === "retry_lot_notice") {
    const r = (typeof body.result === "object" && body.result !== null ? body.result : {}) as Record<string, unknown>;
    if (r.kind === "skipped") {
      return hasKey(RETRY_SKIP_REASONS, r.reason) ? { ok: false, message: RETRY_SKIP_REASONS[r.reason] } : UNEXPECTED_REPLY;
    }
    if (r.kind === "error") {
      return {
        ok: false,
        message: `The retry hit an unexpected error — the ${onlyConfirmation ? "confirmation" : "lot notice"} may or may not have gone. See Sentry and refresh before trying again.`,
      };
    }
    if (r.kind !== "attempted" || !hasKey(NOTICE_OUTCOMES, r.notice) || !hasKey(CUSTOMER_EMAIL_OUTCOMES, r.customerEmail)) {
      return UNEXPECTED_REPLY;
    }
    // The lot was already told: its notice answers not_claimed by design.
    if (onlyConfirmation) return CONFIRMATION_ONLY_OUTCOMES[r.customerEmail];
    const parts = [NOTICE_OUTCOMES[r.notice]];
    const customer = CUSTOMER_EMAIL_OUTCOMES[r.customerEmail];
    if (customer) parts.push(customer);
    parts.push("The retried notice keeps its original URGENT flag — phone the lot if check-in is close.");
    return { ok: r.notice === "sent", message: parts.join(" ") };
  }
  if (action === "repoint_lot_inbox") {
    const from = isStringArray(body.from) ? body.from.join(", ") : "?";
    const to = isStringArray(body.to) ? body.to.join(", ") : "?";
    return { ok: true, message: `Re-pointed: ${from} → ${to}. Now press "Retry lot notice" to send it there.` };
  }
  if (action === "resolve_alerts") {
    if (typeof body.resolved !== "number") return UNEXPECTED_REPLY;
    if (body.resolved === 0) return { ok: true, message: "No open alerts for this booking — nothing to resolve." };
    return { ok: true, message: `Marked ${body.resolved} alert${body.resolved === 1 ? "" : "s"} resolved — they stop now.` };
  }
  const n = typeof body.n === "number" ? body.n : null;
  const to = isStringArray(body.recipients) ? body.recipients.join(", ") : "?";
  const label = `re-send${n ? ` #${n}` : ""}`;
  if (body.outcome === "sent") return { ok: true, message: `Sent (${label}) to ${to}.` };
  if (body.outcome === "unknown") {
    return {
      ok: false,
      message: `Resend didn't confirm the ${label} — it may have been sent (or may still arrive). Check Sentry before sending again.`,
    };
  }
  return {
    ok: false,
    message: `The ${label} didn't go (or Resend didn't answer in time and it may still arrive) — check Sentry before sending again.`,
  };
}

type DirectLotInfoState =
  | { state: "loading" }
  | { state: "error"; message: string }
  | { state: "ready"; data: DirectLotInfo };

/**
 * Direct-lot (Triply-owned lot) panel in the booking modal (6b plan §6):
 * what the lot was told, the inbox on file, the open alerts, and the admin
 * actions.
 *
 * State: `info` (loading | error | ready) from the GET; `busy` = the one
 * action in flight. A ref is the synchronous double-click guard (state lands
 * a render later); `busy` disables every button while anything runs. A 2xx
 * shows the outcome (green only when it definitely went), a 4xx/5xx its
 * `error`; a 2xx then re-reads the panel and refreshes the list. The parent
 * keys it by booking id, so opening another booking starts clean.
 */
function DirectLotPanel({ booking, onChanged }: { booking: Booking; onChanged: () => void }) {
  const [info, setInfo] = useState<DirectLotInfoState>({ state: "loading" });
  const [busy, setBusy] = useState<DirectAction | null>(null);
  const inFlight = useRef(false);
  const [outcome, setOutcome] = useState<{ ok: boolean; message: string } | null>(null);
  const number = booking.reslab_reservation_number;
  const status = booking.status;
  const cancelled = status === "cancelled" || status === "refunded";

  async function loadInfo() {
    try {
      const res = await fetch(`/api/admin/direct-bookings/action?reservationNumber=${encodeURIComponent(number)}`);
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        setInfo({ state: "error", message: typeof body.error === "string" ? body.error : `Couldn't load (HTTP ${res.status})` });
        return;
      }
      setInfo({ state: "ready", data: parseDirectLotInfo(body) });
    } catch {
      setInfo({ state: "error", message: "Network error — couldn't load the lot details." });
    }
  }

  useEffect(() => {
    void loadInfo();
    // Keyed by booking id by the parent: load once per booking.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function confirmText(action: DirectAction, data: DirectLotInfo): string {
    const onFile = data.lotRecipients?.join(", ") ?? "(none on file)";
    switch (action) {
      case "retry_lot_notice":
        if (confirmationOnly(status, data)) {
          return `Send the customer's booking confirmation for ${number} now? It never went. The lot was already told — nothing is sent to the lot.`;
        }
        return `Send the lot its booking notice for ${number} now (to ${onFile})? If the customer's confirmation never went, it is sent too.`;
      case "repoint_lot_inbox":
        return `Re-point ${number}'s unsent lot notice?\n\nFrom: ${onFile}\nTo: ${data.cmsInbox?.join(", ") ?? "the lot's current CMS inbox"}\n\nNothing is sent — press "Retry lot notice" afterwards.`;
      case "resend_lot_cancellation":
        return `Re-send the cancellation of ${number} to the lot (${onFile}) as a reminder?`;
      case "resend_customer_confirmation":
        return `Re-send the booking confirmation for ${number} to the guest's email?`;
      case "resolve_alerts":
        return `Record that you phoned the lot about ${number}? Its open alerts stop.`;
    }
  }

  async function run(action: DirectAction, data: DirectLotInfo) {
    if (inFlight.current) return;
    if (!confirm(confirmText(action, data))) return;
    const onlyConfirmation = action === "retry_lot_notice" && confirmationOnly(status, data);
    inFlight.current = true;
    setBusy(action);
    setOutcome(null);
    try {
      const res = await fetch("/api/admin/direct-bookings/action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reservationNumber: number, action }),
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        setOutcome({ ok: false, message: typeof body.error === "string" ? body.error : `Failed (HTTP ${res.status})` });
      } else {
        setOutcome(describeDirectOutcome(action, body, onlyConfirmation));
        await loadInfo();
        onChanged();
      }
    } catch {
      setOutcome({ ok: false, message: "Network error — it may or may not have run. Refresh and check before trying again." });
    } finally {
      inFlight.current = false;
      setBusy(null);
    }
  }


  return (
    <div>
      <h3 className="font-semibold text-gray-900 mb-2">Triply lot — notices</h3>
      <div className="bg-gray-50 rounded-lg p-4 space-y-2 text-sm">
        {info.state === "loading" && (
          <p className="flex items-center gap-2 text-gray-500">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading…
          </p>
        )}
        {info.state === "error" && <p className="text-red-700">{info.message}</p>}
        {info.state === "ready" && (
          <>
            <p>
              <span className="text-gray-500">Lot told:</span>{" "}
              {info.data.lotNotifiedAt ? (
                formatDateTime(info.data.lotNotifiedAt)
              ) : (
                <span className="text-amber-700 font-medium">
                  not yet
                  {info.data.lotNoticeClaimedAt ? ` (a send started ${formatDateTime(info.data.lotNoticeClaimedAt)})` : ""}
                </span>
              )}
            </p>
            {cancelled && (
              <p>
                <span className="text-gray-500">Cancellation sent:</span>{" "}
                {info.data.lotCancelNotifiedAt ? formatDateTime(info.data.lotCancelNotifiedAt) : "not sent"}
              </p>
            )}
            {status === "confirmed" && (
              <p>
                <span className="text-gray-500">Customer confirmation:</span>{" "}
                {info.data.customerEmailSent === null ? (
                  "couldn't check"
                ) : info.data.customerEmailSent ? (
                  "sent"
                ) : (
                  <span className="text-amber-700 font-medium">not yet — retried automatically until check-out</span>
                )}
              </p>
            )}
            <div>
              <span className="text-gray-500">Open alerts:</span>{" "}
              {info.data.openAlerts === null ? (
                <span className="text-amber-700">couldn&apos;t read them</span>
              ) : info.data.openAlerts.length === 0 ? (
                "none"
              ) : (
                <ul className="mt-1 ml-4 list-disc text-amber-800">
                  {info.data.openAlerts.map((a) => (
                    <li key={`${a.kind}-${a.first_seen_at}`}>
                      {ALERT_KIND_LABELS[a.kind]} — since {formatDateTime(a.first_seen_at)}
                      {a.alerted_at ? `, last posted ${formatDateTime(a.alerted_at)}` : ", not posted yet"}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <p>
              <span className="text-gray-500">Lot inbox on file:</span>{" "}
              {info.data.lotRecipients?.join(", ") ?? "none"}
              {(info.data.recipientsRev ?? 0) > 0 && (
                <span className="ml-1 text-xs text-gray-400">(re-pointed ×{info.data.recipientsRev})</span>
              )}
            </p>
            {info.data.otherEnvironment ? (
              <p className="text-amber-800">
                This booking was made in the other environment (staging vs production) — manage it from that
                environment&apos;s admin.
              </p>
            ) : (
              <div className="flex flex-wrap gap-2 pt-2">
                {(
                  [
                    // "Retry lot notice" while the lot isn't told; "Send confirmation now"
                    // once it is but the customer's original confirmation never went.
                    status === "confirmed" && (!info.data.lotNotifiedAt || confirmationOnly(status, info.data))
                      ? "retry_lot_notice"
                      : null,
                    status === "confirmed" && !info.data.lotNotifiedAt && !info.data.lotNoticeClaimedAt
                      ? "repoint_lot_inbox"
                      : null,
                    cancelled && info.data.lotCancelNotifiedAt ? "resend_lot_cancellation" : null,
                    // Not while the original hasn't gone: "Send confirmation now" sends it (the POST refuses this too).
                    status === "confirmed" && info.data.customerEmailSent !== false ? "resend_customer_confirmation" : null,
                    info.data.openAlerts === null || info.data.openAlerts.length > 0 ? "resolve_alerts" : null,
                  ] as Array<DirectAction | null>
                )
                  .filter((a): a is DirectAction => a !== null)
                  .map((a) => (
                    <button
                      key={a}
                      onClick={() => void run(a, info.data)}
                      disabled={busy !== null}
                      className="px-3 py-1.5 rounded-lg border border-gray-300 bg-white text-gray-800 hover:bg-gray-100 disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {busy === a ? "Working…" : actionLabel(a, status, info.data)}
                    </button>
                  ))}
              </div>
            )}
          </>
        )}
        {outcome && (
          <div className={`p-3 rounded-lg ${outcome.ok ? "bg-green-50 text-green-800" : "bg-amber-50 text-amber-900"}`}>
            {outcome.message}
          </div>
        )}
      </div>
    </div>
  );
}

export default function AdminBookingsPage() {
  const [bookings, setBookings] = useState<Booking[]>([]);
  const [pagination, setPagination] = useState<Pagination>({
    page: 1,
    limit: 20,
    total: 0,
    totalPages: 0,
  });
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  // Degraded-search notices from the API (customer lookup failed / truncated).
  const [searchWarnings, setSearchWarnings] = useState<string[]>([]);
  const [status, setStatus] = useState("all");
  const [inventory, setInventory] = useState<InventoryFilter>("all");
  // null = the API's default (this deployment's own mode); `appliedMode` is what it applied.
  const [mode, setMode] = useState<ModeFilter | null>(null);
  const [appliedMode, setAppliedMode] = useState<ModeFilter | null>(null);
  // A failed load is shown as an error, never as "No bookings found" or as the previous rows.
  const [loadError, setLoadError] = useState<string | null>(null);
  // Only the latest request may update the list: switching filters quickly must not leave
  // one mode's rows under another mode's label.
  const fetchSeq = useRef(0);
  const [dateRange, setDateRange] = useState("all");
  const [customStartDate, setCustomStartDate] = useState("");
  const [customEndDate, setCustomEndDate] = useState("");
  const [showCustomDatePicker, setShowCustomDatePicker] = useState(false);
  const [selectedBooking, setSelectedBooking] = useState<Booking | null>(null);
  const [cancelling, setCancelling] = useState(false);
  // Set synchronously, so a second click before the next render can't send a
  // second request (`cancelling` only disables the button after a render).
  const cancelInFlight = useRef(false);
  // Required reason + optional admin note for the cancel (migration 032).
  const [cancelReason, setCancelReason] = useState<AdminCancellationReason | "">("");
  const [cancelNote, setCancelNote] = useState("");
  // The refund choice (admin-refund-choice.ts). Pre-selected ONCE when the
  // dialog opens, by the free-cancellation rule (more than 24 h before check-in,
  // lot time — the self-cancel's own check), so a guest who cancels by email
  // gets what one who cancels online gets. The rule's result is stored with it:
  // the "Policy default" tag and its reason never move while the dialog is open, and a
  // retry that crosses the 24 h mark never flips the refund (Codex review).
  // Staff can pick another choice until a request has been sent.
  const [refundChoice, setRefundChoice] = useState<StoredRefundChoice | null>(null);
  // The choice a cancel request was already sent with (and the policy read it
  // was shown with), per booking, for the page's life: closing and reopening
  // the dialog keeps it; a reload clears it. That choice is then locked: a
  // retry with another choice would reuse the `admin-cancel:<pi>` Stripe
  // idempotency key with a different amount.
  const [sentChoices, setSentChoices] = useState<Record<string, StoredRefundChoice>>({});
  /** The stored choice for THIS booking, or null (the button stays disabled). */
  const choiceFor = (b: Booking) => (refundChoice?.bookingId === b.id ? refundChoice : null);
  function openBookingDialog(booking: Booking) {
    const policy = isCancellable(booking.check_in, booking.location_timezone);
    const policyChoice = defaultAdminRefundChoice(booking, policy);
    setSelectedBooking(booking);
    setCancelResult(null);
    setCancelReason("");
    setCancelNote("");
    setRefundChoice(sentChoices[booking.id] ?? { bookingId: booking.id, choice: policyChoice, policy, policyChoice });
  }
  // Tagged with the booking it belongs to and shown only on that booking's
  // dialog, so one booking's result (and refund figure) never shows on another.
  const [cancelResult, setCancelResult] = useState<{
    bookingId: string;
    success: boolean;
    message: string;
    /**
     * Dollars THIS request refunded (the route's `refundedNow`): a number when
     * known, null when the refund call failed (outcome unknown: check Stripe),
     * undefined when the response didn't say.
     */
    refundedNow?: number | null;
    /** The route wrote the booking cancelled/refunded: this dialog can't retry it. */
    markedCancelled?: boolean;
    parkGuardSyncFailed?: boolean;
    // The cancel went through but the reason / note did not get saved
    // (migration 032 not applied, or a transient write failure).
    reasonNotRecorded?: boolean;
    noteNotRecorded?: boolean;
  } | null>(null);

  async function handleCancelBooking(booking: Booking) {
    if (cancelInFlight.current) return;
    // ONE resolved choice drives the confirm text and the request flags.
    const stored = choiceFor(booking);
    if (!stored) return; // no choice for THIS booking: the button is disabled too
    const fail = (message: string) => setCancelResult({ bookingId: booking.id, success: false, message });
    // The dialog's own failures go to Sentry too: a function timeout (504) is
    // killed before the route's own Sentry call can flush, and the route may
    // already have released the lot and refunded.
    const report = (stage: string, what: string, err: unknown, statusCode?: number) =>
      captureAPIError(new Error(`Admin cancel dialog: ${what}`), {
        endpoint: "/api/admin/bookings/cancel",
        method: "POST",
        statusCode,
        stage,
        fingerprint: ["admin-cancel-dialog", stage],
        extra: {
          reservationNumber: booking.reslab_reservation_number,
          choice: stored.choice,
          cause: err instanceof Error ? err.message : String(err),
        },
      });
    if (!cancelReason) {
      fail("Pick a cancellation reason first.");
      return;
    }
    const choice = stored.choice;
    const option = adminRefundOptions(booking).find((o) => o.choice === choice);
    if (!option) {
      fail(
        sentChoices[booking.id]
          ? "The refund choice already sent for this booking no longer fits its figures. Check the payment in Stripe, then reload the page."
          : "That refund choice isn't offered for this booking. Close and reopen it."
      );
      return;
    }
    let flags: AdminRefundFlags;
    try {
      flags = adminRefundRequestFlags(choice, booking); // throws on refund_all without Park Guard
    } catch (err) {
      console.error("admin cancel: refund choice refused", err);
      report("admin_dialog_choice_refused", "refund choice refused by the flag builder", err);
      fail("That refund choice can't be sent for this booking. Nothing was changed. Close and reopen it.");
      return;
    }
    const { title, detail } = refundChoiceText(option, booking);
    const about =
      option.refundCents === null
        ? "The refund is worked out from what Stripe received"
        : `The customer gets about ${usdFromCents(option.refundCents)} back. The exact amount is worked out from what Stripe received, less anything already refunded; a payment that was never captured is released in full instead (nothing is kept)`;
    const confirmMsg = `Cancel ${booking.reslab_reservation_number}: ${title.toUpperCase()}.${detail ? ` ${detail}` : ""}\n\n${about}.\n\nThis cannot be undone.`;
    if (!confirm(confirmMsg)) {
      return;
    }
    cancelInFlight.current = true;
    setCancelling(true);
    setCancelResult(null);
    // Locked from here on, whatever the outcome: a retry must send the same choice.
    setSentChoices((prev) => ({ ...prev, [booking.id]: stored }));
    try {
      const response = await fetch("/api/admin/bookings/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reservationNumber: booking.reslab_reservation_number,
          stripePaymentIntentId: booking.stripe_payment_intent_id,
          ...flags,
          reason: cancelReason,
          note: cancelNote.trim() || undefined,
        }),
      });
      // A gateway error page (e.g. a 504) is not JSON, and the route may
      // already have released the lot and refunded: never call that a
      // network error, and never guess.
      let data;
      try {
        data = await response.json();
      } catch (err) {
        console.error(`admin cancel: unreadable response (HTTP ${response.status})`, err);
        report("admin_dialog_unreadable", `unreadable response (HTTP ${response.status})`, err, response.status);
        fail(
          `HTTP ${response.status}, no readable result: the cancel may have partly run. Check the booking and the payment in Stripe, and refresh, before retrying.`
        );
        return;
      }
      const cancelled = !!(data.success || data.results?.supabase);
      // The route says whether the reason / note actually landed. Only trust a
      // true; a missing field (older bundle / unexpected body) counts as not
      // recorded so the screen never claims more than the database holds.
      const reasonRecorded = data.reasonRecorded === true;
      const noteRecorded = data.noteRecorded === true;
      const noteGiven = cancelNote.trim().length > 0;
      setCancelResult({
        bookingId: booking.id,
        success: !!data.success,
        // 4xx/5xx bodies carry `error`, not `message` — without this fallback a
        // refused cancel rendered an empty red box.
        message: data.message ?? data.error ?? `Cancel failed (HTTP ${response.status})`,
        refundedNow:
          typeof data.refundedNow === "number" || data.refundedNow === null ? data.refundedNow : undefined,
        markedCancelled: cancelled,
        parkGuardSyncFailed: data.results?.parkGuard === false,
        reasonNotRecorded: cancelled && !reasonRecorded,
        noteNotRecorded: cancelled && noteGiven && !noteRecorded,
      });
      if (cancelled) {
        const newStatus = data.newStatus || "cancelled";
        // Show only what was saved; an unsaved reason renders as "Unknown /
        // not given", matching what the report will show. Patched into the
        // list row too, so reopening the booking from the list (no refetch)
        // shows the same thing as the panel.
        const patch = (b: Booking): Booking => ({
          ...b,
          status: newStatus,
          cancellation_reason: reasonRecorded ? cancelReason : b.cancellation_reason ?? null,
          cancellation_note: noteRecorded ? cancelNote.trim() : b.cancellation_note ?? null,
          cancelled_by: reasonRecorded ? "admin" : b.cancelled_by ?? null,
        });
        setBookings((prev) => prev.map((b) => (b.id === booking.id ? patch(b) : b)));
        setSelectedBooking((prev) => (prev?.id === booking.id ? patch(prev) : prev));
      }
    } catch (err) {
      console.error("admin cancel: request failed", err);
      report("admin_dialog_network", "request failed before a response", err);
      fail(
        "Network error: the request may or may not have reached the server. Check the booking and the payment in Stripe, and refresh, before retrying."
      );
    } finally {
      cancelInFlight.current = false;
      setCancelling(false);
    }
  }

  async function fetchBookings(page = 1) {
    const seq = ++fetchSeq.current;
    setLoading(true);
    try {
      const params = new URLSearchParams({
        page: page.toString(),
        limit: "20",
      });

      if (status !== "all") {
        params.set("status", status);
      }

      if (inventory !== "all") {
        params.set("inventory", inventory);
      }

      if (mode) {
        params.set("mode", mode);
      }

      if (search) {
        params.set("search", search);
      }

      // Date range filtering, on Eastern calendar days.
      const { startDate, endDate } = adminDateRange(dateRange, { start: customStartDate, end: customEndDate });
      if (startDate) params.set("startDate", startDate);
      if (endDate) params.set("endDate", endDate);

      const res = await fetch(`/api/admin/bookings?${params}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (seq !== fetchSeq.current) return;

      setBookings(data.bookings || []);
      setPagination(data.pagination);
      setSearchWarnings(Array.isArray(data.warnings) ? data.warnings : []);
      setAppliedMode(asModeFilter(data.mode));
      setLoadError(null);
    } catch (error) {
      if (seq !== fetchSeq.current) return;
      console.error("Failed to fetch bookings:", error);
      setBookings([]);
      setAppliedMode(null);
      setSearchWarnings([]);
      setLoadError(`Bookings failed to load (${error instanceof Error ? error.message : "network error"}). Refresh to try again.`);
    } finally {
      if (seq === fetchSeq.current) setLoading(false);
    }
  }

  useEffect(() => {
    fetchBookings(1);
  }, [status, inventory, mode, dateRange, customStartDate, customEndDate]);

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    fetchBookings(1);
  };

  const handlePageChange = (newPage: number) => {
    fetchBookings(newPage);
  };

  const exportCSV = () => {
    if (loadError || !appliedMode) return;
    const headers = [
      "Confirmation #",
      "Customer Name",
      "Email",
      "Phone",
      "Location",
      "Inventory",
      "Check In",
      "Check Out",
      "Booking Total",
      "Promo Code",
      "Discount",
      "Paid Online",
      "Status",
      "Protection Plan",
      "Protection Premium",
      "Park Guard ID",
      "Created",
      "Source",
      "Airport",
      "UTM Source",
      "UTM Medium",
      "UTM Campaign",
    ];

    const rows = bookings.map((b) => {
      const bookingTotal =
        parseFloat(b.grand_total) +
        parseFloat(b.triply_service_fee || "0") +
        parseFloat(b.protection_plan_price || "0");
      const discount = parseFloat(b.discount_amount || "0");
      const dueAtLocation = parseFloat(b.due_at_location || "0");
      const paidOnline = Math.max(0, bookingTotal - dueAtLocation - discount);
      return [
        b.reslab_reservation_number,
        `${b.customers?.first_name} ${b.customers?.last_name}`,
        b.customers?.email,
        b.customers?.phone,
        b.location_name,
        inventoryLabel(b),
        formatDateTime(b.check_in),
        formatDateTime(b.check_out),
        bookingTotal.toFixed(2),
        b.promo_code || "",
        discount > 0 ? discount.toFixed(2) : "",
        paidOnline.toFixed(2),
        b.status,
        b.protection_plan || "",
        b.protection_plan_price ? parseFloat(b.protection_plan_price).toFixed(2) : "",
        b.pg_identifier || "",
        formatDateTime(b.created_at),
        sourceLabel(b),
        b.airport_code || "",
        b.attribution?.first?.src || "",
        b.attribution?.first?.med || "",
        b.attribution?.first?.cmp || "",
      ];
    });

    // csvEscape neutralises formula injection — utm_* values are typed by the
    // visitor and would otherwise execute in an admin's spreadsheet.
    const csv = [headers, ...rows]
      .map((row) => row.map(csvEscape).join(","))
      .join("\n");
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    // The applied mode is in the name: a test-only export must never pass for real revenue.
    a.download = `triply-bookings-${appliedMode}-${new Date().toISOString().split("T")[0]}.csv`;
    a.click();
  };

  return (
    <div>
      <div className="mb-8">
        <h1 className="text-2xl font-bold text-gray-900">Bookings</h1>
        <p className="text-gray-600">Manage all parking reservations</p>
      </div>

      {/* Filters */}
      {searchWarnings.length > 0 && (
        <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
          {searchWarnings.includes("customer_search_unavailable") && (
            <p>
              <strong>Name/email search is unavailable right now</strong> — results below match only
              the confirmation number and lot name. Check Sentry.
            </p>
          )}
          {searchWarnings.includes("mode_default_unknown") && (
            <p>
              <strong>This site&apos;s Stripe key wasn&apos;t recognised</strong> — showing live and test
              bookings together. Check STRIPE_SECRET_KEY.
            </p>
          )}
          {searchWarnings.includes("customer_search_truncated") && (
            <p>
              <strong>Too many customers match that term</strong> — results are incomplete. Narrow the
              search (full name or full email).
            </p>
          )}
        </div>
      )}
      <div className="bg-white rounded-xl border border-gray-200 p-4 mb-6">
        <div className="flex flex-wrap items-center gap-4">
          <form onSubmit={handleSearch} className="flex-1 min-w-[200px]">
            <div className="relative">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-5 w-5 text-gray-400" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search by name, email, confirmation # (RTL…), or lot…"
                className="w-full pl-10 pr-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-brand-orange focus:border-transparent outline-none"
              />
            </div>
          </form>

          <div className="flex items-center gap-2">
            <Filter size={18} className="text-gray-400" />
            <select
              value={status}
              onChange={(e) => setStatus(e.target.value)}
              className="px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-brand-orange focus:border-transparent outline-none bg-white"
            >
              <option value="all">All Status</option>
              <option value="confirmed">Confirmed</option>
              <option value="cancelled">Cancelled</option>
              <option value="completed">Completed</option>
            </select>
            <select
              value={inventory}
              onChange={(e) => {
                const v = e.target.value;
                setInventory(v === "reslab" || v === "direct" ? v : "all");
              }}
              aria-label="Inventory"
              className="px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-brand-orange focus:border-transparent outline-none bg-white"
            >
              <option value="all">All Inventory</option>
              <option value="reslab">ResLab</option>
              <option value="direct">Triply lots</option>
            </select>
            <select
              value={mode ?? appliedMode ?? ""}
              onChange={(e) => setMode(asModeFilter(e.target.value))}
              aria-label="Live or test bookings"
              className="px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-brand-orange focus:border-transparent outline-none bg-white"
            >
              {!mode && !appliedMode && <option value="">{loading ? "Loading…" : "Default"}</option>}
              <option value="live">Live bookings</option>
              <option value="test">Test bookings</option>
              <option value="all">Live + test</option>
            </select>
          </div>

          <div className="flex items-center gap-2">
            <Calendar size={18} className="text-gray-400" />
            <select
              value={dateRange}
              onChange={(e) => {
                setDateRange(e.target.value);
                if (e.target.value === "custom") {
                  setShowCustomDatePicker(true);
                } else {
                  setShowCustomDatePicker(false);
                  setCustomStartDate("");
                  setCustomEndDate("");
                }
              }}
              className="px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-brand-orange focus:border-transparent outline-none bg-white"
            >
              <option value="all">All Time</option>
              <option value="today">Today</option>
              <option value="week">This Week</option>
              <option value="month">This Month</option>
              <option value="custom">Custom Range</option>
            </select>
          </div>

          {showCustomDatePicker && (
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="date"
                value={customStartDate}
                onChange={(e) => setCustomStartDate(e.target.value)}
                className="px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-brand-orange focus:border-transparent outline-none bg-white"
              />
              <span className="text-gray-400">to</span>
              <input
                type="date"
                value={customEndDate}
                onChange={(e) => setCustomEndDate(e.target.value)}
                className="px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-brand-orange focus:border-transparent outline-none bg-white"
              />
              <button
                onClick={() => {
                  setDateRange("all");
                  setShowCustomDatePicker(false);
                  setCustomStartDate("");
                  setCustomEndDate("");
                }}
                className="p-2 text-gray-400 hover:text-gray-600"
                title="Clear dates"
              >
                <X size={18} />
              </button>
            </div>
          )}

          <button
            onClick={exportCSV}
            disabled={loading || !!loadError || !appliedMode}
            className="flex items-center gap-2 px-4 py-2 bg-gray-100 text-gray-700 rounded-lg hover:bg-gray-200 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Download size={18} />
            Export CSV
          </button>
        </div>
      </div>

      {/* Bookings Table */}
      <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
        {loading ? (
          <div className="p-8 flex items-center justify-center">
            <Loader2 className="h-8 w-8 animate-spin text-brand-orange" />
          </div>
        ) : loadError ? (
          <div role="alert" className="p-8 text-center text-red-700">
            {loadError}
          </div>
        ) : bookings.length === 0 ? (
          <div className="p-8 text-center text-gray-500">
            {appliedMode === "live" || appliedMode === "test" ? (
              <>
                No {appliedMode} bookings found.{" "}
                <button type="button" onClick={() => setMode("all")} className="text-brand-orange underline">
                  Look in live + test
                </button>
              </>
            ) : (
              "No bookings found"
            )}
          </div>
        ) : (
          <>
            {/* Mobile card view */}
            <div className="md:hidden divide-y divide-gray-200">
              {bookings.map((booking) => (
                <button
                  key={booking.id}
                  onClick={() => openBookingDialog(booking)}
                  className="w-full text-left p-4 hover:bg-gray-50 active:bg-gray-100 transition-colors"
                >
                  <div className="flex items-start justify-between gap-3 mb-2">
                    <div className="flex-1 min-w-0">
                      <p className="font-mono text-sm text-brand-orange truncate">
                        {booking.reslab_reservation_number}
                      </p>
                      <p className="text-xs text-gray-400 mt-0.5">
                        {formatDateTime(booking.created_at)}
                      </p>
                    </div>
                    <StatusBadge status={booking.status} />
                  </div>
                  <p className="text-sm font-medium text-gray-900 truncate">
                    {booking.customers?.first_name} {booking.customers?.last_name}
                  </p>
                  <p className="text-sm text-gray-500 truncate">
                    {booking.customers?.email}
                  </p>
                  <div className="flex items-center gap-1 text-sm text-gray-600 mt-2">
                    <MapPin size={14} className="text-gray-400 flex-shrink-0" />
                    <span className="truncate">{booking.location_name}</span>
                    <span className="flex-shrink-0 text-xs text-gray-400">· {inventoryLabel(booking)}</span>
                  </div>
                  <div className="flex items-center justify-between mt-2 gap-2">
                    <div className="flex items-center gap-1 text-xs text-gray-500 min-w-0">
                      <Clock size={14} className="text-gray-400 flex-shrink-0" />
                      <span className="truncate">
                        {formatDate(booking.check_in, { month: "short", day: "numeric" })} – {formatDate(booking.check_out, { month: "short", day: "numeric" })}
                      </span>
                    </div>
                    <span className="font-semibold text-gray-900 flex-shrink-0 flex items-center gap-1">
                      {formatPrice(
                        parseFloat(booking.grand_total) +
                          parseFloat(booking.triply_service_fee || "0") +
                          parseFloat(booking.protection_plan_price || "0")
                      )}
                      {booking.protection_plan && (
                        <ShieldCheck size={12} className="text-emerald-600" />
                      )}
                    </span>
                  </div>
                </button>
              ))}
            </div>

            {/* Desktop table view */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full">
                <thead className="bg-gray-50 border-b border-gray-200">
                  <tr>
                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                      Confirmation #
                    </th>
                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                      Customer
                    </th>
                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                      Location
                    </th>
                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                      Inventory
                    </th>
                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                      Dates
                    </th>
                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                      Total
                    </th>
                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                      Status
                    </th>
                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                      Source
                    </th>
                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-200">
                  {bookings.map((booking) => (
                    <tr key={booking.id} className="hover:bg-gray-50">
                      <td className="px-6 py-4 whitespace-nowrap">
                        <span className="font-mono text-sm text-brand-orange">
                          {booking.reslab_reservation_number}
                        </span>
                        <p className="text-xs text-gray-400 mt-0.5">
                          {formatDateTime(booking.created_at)}
                        </p>
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap">
                        <div>
                          <p className="text-sm font-medium text-gray-900">
                            {booking.customers?.first_name} {booking.customers?.last_name}
                          </p>
                          <p className="text-sm text-gray-500">
                            {booking.customers?.email}
                          </p>
                          <p className="text-xs text-gray-400">
                            {booking.customers?.phone}
                          </p>
                        </div>
                      </td>
                      <td className="px-6 py-4">
                        <div className="flex items-center gap-1 text-sm text-gray-900">
                          <MapPin size={14} className="text-gray-400 flex-shrink-0" />
                          <span className="truncate max-w-[200px]">
                            {booking.location_name}
                          </span>
                        </div>
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-600">
                        {inventoryLabel(booking)}
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap">
                        <div className="text-sm">
                          <div className="flex items-center gap-1 text-gray-600">
                            <Clock size={14} className="text-gray-400" />
                            {formatDate(booking.check_in, { month: "short", day: "numeric", year: "numeric" })}
                          </div>
                          <div className="text-gray-400 text-xs mt-0.5">
                            to {formatDate(booking.check_out, { month: "short", day: "numeric", year: "numeric" })}
                          </div>
                        </div>
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap">
                        <div className="flex items-center gap-2">
                          <span className="font-semibold text-gray-900">
                            {formatPrice(
                              parseFloat(booking.grand_total) +
                                parseFloat(booking.triply_service_fee || "0") +
                                parseFloat(booking.protection_plan_price || "0")
                            )}
                          </span>
                          {booking.protection_plan && (
                            <span title="Parking Protection opt-in">
                              <ShieldCheck size={14} className="text-emerald-600" />
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap">
                        <StatusBadge status={booking.status} />
                      </td>
                      <td
                        className="px-6 py-4 whitespace-nowrap text-sm text-gray-600"
                        title={
                          booking.attribution?.first?.cmp
                            ? `Campaign: ${booking.attribution.first.cmp}`
                            : undefined
                        }
                      >
                        {sourceLabel(booking)}
                        {booking.airport_code && booking.airport_code !== "RESLAB" && (
                          <span className="ml-1 text-xs text-gray-400">· {booking.airport_code}</span>
                        )}
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap">
                        <button
                          onClick={() => openBookingDialog(booking)}
                          className="text-brand-orange hover:text-orange-600 p-1"
                          title="View Details"
                        >
                          <Eye size={18} />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Pagination */}
            <div className="px-4 sm:px-6 py-4 border-t border-gray-200 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <p className="text-sm text-gray-600">
                Showing {((pagination.page - 1) * pagination.limit) + 1} to{" "}
                {Math.min(pagination.page * pagination.limit, pagination.total)} of{" "}
                {pagination.total} bookings
              </p>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => handlePageChange(pagination.page - 1)}
                  disabled={pagination.page === 1}
                  className="p-2 rounded-lg border border-gray-300 hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <ChevronLeft size={18} />
                </button>
                <span className="text-sm text-gray-600">
                  Page {pagination.page} of {pagination.totalPages}
                </span>
                <button
                  onClick={() => handlePageChange(pagination.page + 1)}
                  disabled={pagination.page === pagination.totalPages}
                  className="p-2 rounded-lg border border-gray-300 hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <ChevronRight size={18} />
                </button>
              </div>
            </div>
          </>
        )}
      </div>

      {/* Booking Detail Modal */}
      {selectedBooking && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-xl max-w-2xl w-full max-h-[90vh] overflow-y-auto">
            <div className="px-6 py-4 border-b border-gray-200 flex items-center justify-between">
              <h2 className="text-lg font-semibold text-gray-900">
                Booking Details
              </h2>
              <button
                onClick={() => { setSelectedBooking(null); setCancelResult(null); }}
                disabled={cancelling}
                title={cancelling ? "Wait for the cancel to finish" : undefined}
                className="text-gray-400 hover:text-gray-600 disabled:opacity-50"
              >
                &times;
              </button>
            </div>

            <div className="p-6 space-y-6">
              {/* Confirmation */}
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-sm text-gray-500">Confirmation Number</p>
                  <p className="text-xl font-mono font-bold text-brand-orange">
                    {selectedBooking.reslab_reservation_number}
                  </p>
                </div>
                <StatusBadge status={selectedBooking.status} />
              </div>

              {/* Customer Info */}
              <div>
                <h3 className="font-semibold text-gray-900 mb-2">Customer</h3>
                <div className="bg-gray-50 rounded-lg p-4 space-y-1">
                  <p>
                    <span className="text-gray-500">Name:</span>{" "}
                    {selectedBooking.customers?.first_name} {selectedBooking.customers?.last_name}
                  </p>
                  <p>
                    <span className="text-gray-500">Email:</span>{" "}
                    {selectedBooking.customers?.email}
                  </p>
                  <p>
                    <span className="text-gray-500">Phone:</span>{" "}
                    {selectedBooking.customers?.phone}
                  </p>
                </div>
              </div>

              {/* Booking Info */}
              <div>
                <h3 className="font-semibold text-gray-900 mb-2">Reservation</h3>
                <div className="bg-gray-50 rounded-lg p-4 space-y-1">
                  <p>
                    <span className="text-gray-500">Location:</span>{" "}
                    {selectedBooking.location_name}
                  </p>
                  <p>
                    <span className="text-gray-500">Check-in:</span>{" "}
                    {formatDateTime(selectedBooking.check_in)}
                  </p>
                  <p>
                    <span className="text-gray-500">Check-out:</span>{" "}
                    {formatDateTime(selectedBooking.check_out)}
                  </p>
                </div>
              </div>

              {/* Payment Breakdown */}
              {(() => {
                const subtotal = parseFloat(selectedBooking.subtotal || "0");
                const fees = parseFloat(selectedBooking.fees_total || "0");
                const taxes = parseFloat(selectedBooking.tax_total || "0");
                const serviceFee = parseFloat(selectedBooking.triply_service_fee || "0");
                const protectionPremium = parseFloat(
                  selectedBooking.protection_plan_price || "0"
                );
                const dueAtLocation = parseFloat(selectedBooking.due_at_location || "0");
                // Promo (migration 016). discount_amount is the dollars taken off
                // the subtotal, already reflected in the Stripe charge.
                const discountAmount = parseFloat(selectedBooking.discount_amount || "0");
                const promoCode = selectedBooking.promo_code || null;
                const bookingTotal =
                  parseFloat(selectedBooking.grand_total) +
                  serviceFee +
                  protectionPremium;
                // Parking + fee + PG premium − due at the lot − promo discount
                // (grand_total is pre-discount), so it matches the Stripe charge.
                // The same sum the refund choices estimate from; null when the
                // parking total can't be read.
                const paidOnline = paidOnlineCents(selectedBooking);
                // Direct lots only: the oversized-vehicle surcharge the customer
                // pays AT THE LOT. Its own line — never folded into the online
                // figures above (a direct row's due_at_location is 0).
                const atLotEstimateCents =
                  selectedBooking.inventory_source === "direct"
                    ? (selectedBooking.vehicle_surcharge_cents ?? 0) +
                      (selectedBooking.vehicle_surcharge_tax_cents ?? 0)
                    : 0;

                return (
                  <div>
                    <h3 className="font-semibold text-gray-900 mb-2">Payment Breakdown</h3>
                    <div className="bg-gray-50 rounded-lg p-4 space-y-2">
                      <div className="flex justify-between text-sm">
                        <span className="text-gray-500">Subtotal (to location)</span>
                        <span>{formatPrice(subtotal)}</span>
                      </div>
                      {fees > 0 && (
                        <div className="flex justify-between text-sm">
                          <span className="text-gray-500">Fees</span>
                          <span>{formatPrice(fees)}</span>
                        </div>
                      )}
                      <div className="flex justify-between text-sm">
                        <span className="text-gray-500">Taxes</span>
                        <span>{formatPrice(taxes)}</span>
                      </div>
                      <div className="flex justify-between text-sm">
                        <span className="text-gray-500">Triply service fee</span>
                        <span className="text-green-600 font-medium">
                          {formatPrice(serviceFee)}
                        </span>
                      </div>
                      {protectionPremium > 0 && (
                        <div className="flex justify-between text-sm">
                          <span className="text-gray-500">Parking Protection premium</span>
                          <span>{formatPrice(protectionPremium)}</span>
                        </div>
                      )}
                      <div className="border-t border-gray-200 pt-2 mt-2 flex justify-between font-semibold">
                        <span>Booking total</span>
                        <span>{formatPrice(bookingTotal)}</span>
                      </div>
                      {discountAmount > 0 && (
                        <div className="flex justify-between text-sm">
                          <span className="text-gray-500">
                            Promo discount
                            {promoCode && (
                              <span className="ml-1.5 inline-block rounded bg-purple-100 px-1.5 py-0.5 text-xs font-semibold text-purple-700 align-middle">
                                {promoCode}
                              </span>
                            )}
                          </span>
                          <span className="text-purple-700 font-medium">
                            −{formatPrice(discountAmount)}
                          </span>
                        </div>
                      )}
                      <div className="border-t border-gray-200 pt-2 mt-2 flex justify-between text-sm">
                        <span className="text-gray-500">Paid online</span>
                        <span className="font-medium">
                          {paidOnline === null ? "unknown" : usdFromCents(paidOnline)}
                        </span>
                      </div>
                      {dueAtLocation > 0 && (
                        <div className="flex justify-between text-sm">
                          <span className="text-gray-500">Due at location</span>
                          <span className="text-amber-700 font-medium">
                            {formatPrice(dueAtLocation)}
                          </span>
                        </div>
                      )}
                      {atLotEstimateCents > 0 && (
                        <div className="flex justify-between text-sm">
                          <span className="text-gray-500">
                            Est. at the lot
                            {selectedBooking.vehicle_size_label && (
                              <span className="ml-1 text-xs">
                                ({selectedBooking.vehicle_size_label}, not charged online)
                              </span>
                            )}
                          </span>
                          <span className="text-amber-700 font-medium">
                            {formatPrice(atLotEstimateCents / 100)}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })()}

              {/* Parking Protection */}
              {selectedBooking.protection_plan && (
                <div>
                  <h3 className="font-semibold text-gray-900 mb-2">Parking Protection</h3>
                  <div className="bg-gray-50 rounded-lg p-4 space-y-1">
                    <p>
                      <span className="text-gray-500">Plan:</span>{" "}
                      {selectedBooking.protection_plan}
                    </p>
                    <p>
                      <span className="text-gray-500">Premium:</span>{" "}
                      {selectedBooking.protection_plan_price != null ? (
                        formatPrice(parseFloat(selectedBooking.protection_plan_price))
                      ) : (
                        <span className="text-amber-700 text-sm font-medium">
                          Price not recorded
                        </span>
                      )}
                    </p>
                    <p>
                      <span className="text-gray-500">Park Guard ID:</span>{" "}
                      {selectedBooking.pg_identifier ? (
                        <span className="font-mono text-sm">{selectedBooking.pg_identifier}</span>
                      ) : selectedBooking.pg_sync_status === "skipped_missing_data" ? (
                        <span className="text-red-700 text-sm font-medium">
                          Permanently skipped — required address fields were missing on the lot record at booking time. Fix the lot data in ResLab and manually add this booking to the Coverage Hub.
                        </span>
                      ) : selectedBooking.pg_sync_status === "synced" ? (
                        // pg_identifier was cleared by the webhook partial-refund branch
                        // after PG was successfully cancelled. Do NOT re-enroll via the
                        // resync script — PG already has this as cancelled and a new
                        // capture would create a duplicate they'd bill us for.
                        <span className="text-gray-700 text-sm font-medium">
                          Cancelled with Park Guard via Stripe refund webhook. Do not re-enroll.
                        </span>
                      ) : (
                        <span className="text-amber-700 text-sm font-medium">
                          Not confirmed with Park Guard. If more than a few minutes old, check Sentry — reconciliation retries transient failures.
                        </span>
                      )}
                    </p>
                  </div>
                </div>
              )}

              {/* Vehicle Info */}
              {selectedBooking.vehicle_info && (
                <div>
                  <h3 className="font-semibold text-gray-900 mb-2">Vehicle</h3>
                  <div className="bg-gray-50 rounded-lg p-4 space-y-1">
                    <p>
                      <span className="text-gray-500">Vehicle:</span>{" "}
                      {selectedBooking.vehicle_info.make} {selectedBooking.vehicle_info.model}
                    </p>
                    <p>
                      <span className="text-gray-500">Color:</span>{" "}
                      {selectedBooking.vehicle_info.color}
                    </p>
                    <p>
                      <span className="text-gray-500">License Plate:</span>{" "}
                      {selectedBooking.vehicle_info.licensePlate} ({selectedBooking.vehicle_info.state})
                    </p>
                  </div>
                </div>
              )}

              {/* Triply-lot notices + admin actions (6b §6) — direct bookings only */}
              {selectedBooking.inventory_source === "direct" && (
                <DirectLotPanel
                  key={selectedBooking.id}
                  booking={selectedBooking}
                  onChanged={() => void fetchBookings(pagination.page)}
                />
              )}

              {/* Recorded cancellation reason (migration 032) */}
              {(selectedBooking.status === "cancelled" || selectedBooking.status === "refunded") && (
                <div className="p-3 rounded-lg text-sm bg-gray-50 text-gray-700">
                  <span className="font-medium">Cancellation reason:</span>{" "}
                  {CANCELLATION_REASON_LABELS[selectedBooking.cancellation_reason ?? "unknown"]}
                  {selectedBooking.cancelled_by && (
                    <span className="text-gray-500"> · by {selectedBooking.cancelled_by}</span>
                  )}
                  {selectedBooking.cancellation_note && (
                    <p className="mt-1 text-gray-600 whitespace-pre-wrap">{selectedBooking.cancellation_note}</p>
                  )}
                </div>
              )}

              {/* Cancel reason (required before the cancel button works) and the refund choice */}
              {selectedBooking.status === "confirmed" && (
                <div className="space-y-2">
                  <label htmlFor="admin-cancel-reason" className="block text-sm font-medium text-gray-700">
                    Cancellation reason <span className="text-red-600">*</span>
                  </label>
                  <select
                    id="admin-cancel-reason"
                    value={cancelReason}
                    onChange={(e) => {
                      const parsed = adminReasonSchema.safeParse(e.target.value);
                      setCancelReason(parsed.success ? parsed.data : "");
                    }}
                    disabled={cancelling}
                    className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm bg-white"
                  >
                    <option value="">Select a reason…</option>
                    {ADMIN_CANCELLATION_REASONS.map((r) => (
                      <option key={r} value={r}>
                        {CANCELLATION_REASON_LABELS[r]}
                      </option>
                    ))}
                  </select>
                  <textarea
                    value={cancelNote}
                    onChange={(e) => setCancelNote(e.target.value)}
                    maxLength={500}
                    rows={2}
                    disabled={cancelling}
                    placeholder="Note (optional, staff only — stored apart from the booking, not readable by the customer)"
                    className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm"
                  />
                  {/* The refund choice (admin-refund-choice.ts): one radio per
                      distinct outcome, each with its estimated refund. */}
                  {(() => {
                    const stored = choiceFor(selectedBooking);
                    const options = adminRefundOptions(selectedBooking);
                    const locked = sentChoices[selectedBooking.id] !== undefined;
                    // One choice (a $0 fee, no Park Guard part): nothing to pick,
                    // so no "Policy default" tag and no reason line.
                    const showPolicy = !!stored && options.length > 1;
                    return (
                      <fieldset className="space-y-2 pt-1" disabled={cancelling || locked}>
                        <legend className="mb-1 block text-sm font-medium text-gray-700">Refund</legend>
                        {options.map((o) => {
                          const t = refundChoiceText(o, selectedBooking);
                          const selected = stored?.choice === o.choice;
                          return (
                            <label
                              key={o.choice}
                              className={`flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-70 ${
                                selected ? "border-brand-orange bg-orange-50" : "border-gray-200 bg-white hover:border-gray-300"
                              }`}
                            >
                              <input
                                type="radio"
                                name="admin-refund-choice"
                                value={o.choice}
                                className="mt-0.5 h-4 w-4 accent-[#f87356]"
                                checked={selected}
                                onChange={() => {
                                  if (stored) setRefundChoice({ ...stored, choice: o.choice });
                                }}
                              />
                              <span className="flex-1">
                                <span className="flex flex-wrap items-baseline justify-between gap-x-3">
                                  <span className="font-medium text-gray-900">
                                    {t.title}
                                    {showPolicy && stored?.policyChoice === o.choice && (
                                      <span className="ml-2 inline-block rounded bg-gray-100 px-1.5 py-0.5 align-middle text-xs font-medium text-gray-600">
                                        Policy default
                                      </span>
                                    )}
                                  </span>
                                  <span className="text-gray-700">{t.amount}</span>
                                </span>
                                {t.detail && <span className="mt-0.5 block text-xs text-gray-500">{t.detail}</span>}
                              </span>
                            </label>
                          );
                        })}
                        {showPolicy && stored && (
                          <p className="text-xs text-gray-600">Policy default: {policyReasonText(stored.policy)}</p>
                        )}
                        <p className="text-xs text-gray-500">
                          Amounts are estimates from the booking. The refund is worked out from what Stripe received,
                          less anything already refunded; a payment that was never captured is released in full instead.
                        </p>
                        {locked && (
                          <p className="text-xs text-amber-700">
                            A cancel was already sent with this choice, so it is locked and a retry sends the same
                            choice. If the result said nothing was changed, reload the page to pick again.
                          </p>
                        )}
                      </fieldset>
                    );
                  })()}
                </div>
              )}

              {/* Cancel Result */}
              {cancelResult && cancelResult.bookingId === selectedBooking.id && (
                <>
                  <div className={`p-3 rounded-lg text-sm ${cancelResult.success ? "bg-green-50 text-green-800" : "bg-red-50 text-red-800"}`}>
                    {cancelResult.message}
                    {typeof cancelResult.refundedNow === "number" && cancelResult.refundedNow > 0 && (
                      <span className="mt-1 block font-medium">
                        Refunded now: {formatPrice(cancelResult.refundedNow)}
                      </span>
                    )}
                    {cancelResult.refundedNow === null && (
                      <span className="mt-1 block font-medium">
                        {cancelResult.markedCancelled
                          ? "The refund call failed, so whether money went back is unknown. Check the payment in Stripe: if no refund is there, refund it in Stripe by hand. The booking is now marked cancelled, so this window can't retry it."
                          : "The refund call failed, so whether money went back is unknown: check the payment in Stripe before retrying."}
                      </span>
                    )}
                  </div>
                  {cancelResult.parkGuardSyncFailed && (
                    <div className="mt-2 p-3 rounded-lg text-sm bg-amber-50 text-amber-900 border border-amber-200">
                      <strong>Park Guard sync pending —</strong> the cancellation refund went through, but Park Guard wasn&apos;t notified. Manually mark the reservation cancelled in the Coverage Hub or check Sentry for details.
                    </div>
                  )}
                  {(cancelResult.reasonNotRecorded || cancelResult.noteNotRecorded) && (
                    <div className="mt-2 p-3 rounded-lg text-sm bg-amber-50 text-amber-900 border border-amber-200">
                      <strong>
                        {cancelResult.reasonNotRecorded ? "Cancellation reason" : "Admin note"} not saved —
                      </strong>{" "}
                      the cancellation itself went through, but the{" "}
                      {cancelResult.reasonNotRecorded && cancelResult.noteNotRecorded
                        ? "reason and note were"
                        : cancelResult.reasonNotRecorded
                        ? "reason was"
                        : "note was"}{" "}
                      not written to the database (check Sentry; if migration 032 isn&apos;t applied, apply it).
                      {cancelResult.noteNotRecorded && cancelNote.trim() && (
                        <>
                          {" "}Your note, so it isn&apos;t lost:
                          <p className="mt-1 whitespace-pre-wrap font-mono text-xs">{cancelNote.trim()}</p>
                        </>
                      )}
                    </div>
                  )}
                </>
              )}

              {/* Actions */}
              <div className="flex flex-wrap gap-3 pt-4 border-t border-gray-200">
                <Link
                  href={`/confirmation/${selectedBooking.reslab_reservation_number}`}
                  target="_blank"
                  className="flex-1 text-center px-4 py-2 bg-brand-orange text-white rounded-lg hover:bg-orange-600 transition-colors"
                >
                  View Confirmation Page
                </Link>
                {selectedBooking.status === "confirmed" && (
                    /* One button: what it refunds is the choice picked above. */
                    <button
                      onClick={() => void handleCancelBooking(selectedBooking)}
                      disabled={cancelling || !cancelReason || !choiceFor(selectedBooking)}
                      title={cancelReason ? undefined : "Pick a cancellation reason first"}
                      className="px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 transition-colors disabled:opacity-50"
                    >
                      {cancelling ? "Cancelling..." : "Cancel & refund"}
                    </button>
                )}
                <button
                  onClick={() => { setSelectedBooking(null); setCancelResult(null); }}
                  disabled={cancelling}
                  title={cancelling ? "Wait for the cancel to finish" : undefined}
                  className="px-4 py-2 bg-gray-100 text-gray-700 rounded-lg hover:bg-gray-200 transition-colors disabled:opacity-50"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
