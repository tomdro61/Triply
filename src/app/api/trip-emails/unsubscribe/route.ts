import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/server";
import { captureAPIError } from "@/lib/sentry";
import { verifyNextTripUnsubscribe } from "@/lib/trip-emails/next-trip-email";
import { pushUnsubscribe } from "@/lib/trip-emails/contact-sync";
import { errorMessage, redact } from "@/lib/trip-emails/shared";

/**
 * GET/POST /api/trip-emails/unsubscribe?id=<booking id>&token=<HMAC>
 *
 * Opt-out for the next-trip email, the /api/reviews/unsubscribe shape:
 * - GET only renders a confirm button — link scanners prefetch every GET in
 *   an email and must not opt people out.
 * - POST performs it; also what a mail client sends for
 *   List-Unsubscribe-Post: List-Unsubscribe=One-Click.
 * Address-level: records the address the email went to (trip_emails.email,
 * kind 'next_trip') in trip_email_optouts, which the next-trip cron and the
 * Resend contact sync check before every send / sync. Then, best effort, the
 * address is marked unsubscribed in Resend too (so a broadcast skips it); if
 * that call fails the opt-out row still stands and the fault goes to Sentry;
 * for an address the contact sync added, its hourly clean-up pushes it again.
 */

export const dynamic = "force-dynamic";

const ENDPOINT = "/api/trip-emails/unsubscribe";
const INVALID_LINK = "This unsubscribe link is invalid or has expired.";
const GENERIC_ERROR = "Something went wrong. Please try again.";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function htmlPage(message: string, status: number, bodyExtra = "") {
  return new NextResponse(
    `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Triply</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<style>body{font-family:Arial,sans-serif;max-width:480px;margin:80px auto;text-align:center;color:#111827;padding:0 20px}
button{font:inherit;background:#f87356;color:#fff;border:0;border-radius:8px;padding:12px 24px;font-weight:bold;cursor:pointer}</style></head>
<body><h1>Triply</h1><p>${message}</p>${bodyExtra}</body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } }
  );
}

type LinkCheck = { ok: true; id: string } | { ok: false; response: NextResponse };

function checkLink(request: NextRequest, method: "GET" | "POST"): LinkCheck {
  const id = request.nextUrl.searchParams.get("id");
  const token = request.nextUrl.searchParams.get("token");
  if (!id || !token || !UUID_RE.test(id)) return { ok: false, response: htmlPage(INVALID_LINK, 400) };
  let valid: boolean;
  try {
    valid = verifyNextTripUnsubscribe(id, token);
  } catch (error) {
    // Missing signing secret: our fault, not the link's — say "try again".
    captureAPIError(error instanceof Error ? error : new Error(String(error)), { endpoint: ENDPOINT, method, stage: "verify_token" });
    return { ok: false, response: htmlPage(GENERIC_ERROR, 500) };
  }
  return valid ? { ok: true, id: id.toLowerCase() } : { ok: false, response: htmlPage(INVALID_LINK, 400) };
}

async function lookupEmails(
  bookingId: string,
  method: "GET" | "POST"
): Promise<{ ok: true; emails: string[] } | { ok: false; response: NextResponse }> {
  const supabase = await createAdminClient();
  const { data, error } = await supabase
    .from("trip_emails")
    .select("email")
    .eq("booking_id", bookingId)
    .eq("kind", "next_trip")
    .abortSignal(AbortSignal.timeout(3_000));
  if (error) {
    captureAPIError(new Error(error.message), { endpoint: ENDPOINT, method, stage: "lookup", code: error.code });
    return { ok: false, response: htmlPage(GENERIC_ERROR, 500) };
  }
  const emails = [
    ...new Set(
      (Array.isArray(data) ? data : [])
        .map((r) => (typeof r.email === "string" ? r.email.toLowerCase() : ""))
        .filter((e) => e !== "")
    ),
  ];
  if (emails.length === 0) return { ok: false, response: htmlPage("This link no longer exists.", 404) };
  return { ok: true, emails };
}

export async function GET(request: NextRequest) {
  const link = checkLink(request, "GET");
  if (!link.ok) return link.response;
  try {
    const found = await lookupEmails(link.id, "GET");
    if (!found.ok) return found.response;
  } catch (error) {
    captureAPIError(error instanceof Error ? error : new Error(String(error)), { endpoint: ENDPOINT, method: "GET" });
    return htmlPage(GENERIC_ERROR, 500);
  }
  return htmlPage(
    "Unsubscribe from Triply marketing emails? You'll still get emails about bookings you make.",
    200,
    `<form method="post" action="${request.nextUrl.toString().replace(/&/g, "&amp;").replace(/"/g, "&quot;")}">
      <button type="submit">Yes, unsubscribe me</button>
    </form>`
  );
}

export async function POST(request: NextRequest) {
  const link = checkLink(request, "POST");
  if (!link.ok) return link.response;
  try {
    const found = await lookupEmails(link.id, "POST");
    if (!found.ok) return found.response;
    const supabase = await createAdminClient();
    for (const email of found.emails) {
      const { error } = await supabase.from("trip_email_optouts").insert({ email }).abortSignal(AbortSignal.timeout(3_000));
      // 23505 = already opted out — the outcome the person asked for.
      if (error && error.code !== "23505") {
        captureAPIError(new Error(error.message), { endpoint: ENDPOINT, method: "POST", stage: "insert", code: error.code });
        return htmlPage(GENERIC_ERROR, 500);
      }
    }
    for (const email of found.emails) {
      try {
        await pushUnsubscribe(email);
      } catch (error) {
        captureAPIError(new Error(`Resend unsubscribe push failed: ${redact(errorMessage(error))}`), {
          endpoint: ENDPOINT,
          method: "POST",
          stage: "resend_unsubscribe",
        });
      }
    }
  } catch (error) {
    captureAPIError(error instanceof Error ? error : new Error(String(error)), { endpoint: ENDPOINT, method: "POST" });
    return htmlPage(GENERIC_ERROR, 500);
  }
  // What this opt-out stops: the next-trip email, the review request and the
  // unfinished-booking reminder (each cron reads trip_email_optouts) and, via
  // the Resend push above, every Resend broadcast. Booking emails (the
  // confirmation, the pre-trip reminder) are service emails and still go out.
  return htmlPage(
    "You're unsubscribed from Triply marketing emails. We won't send this address trip suggestions, review requests, unfinished-booking reminders or newsletters. You'll still get emails about bookings you make, like your confirmation and a reminder before your trip.",
    200
  );
}
