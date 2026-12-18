-- Migration 053: pre-trip reminder + next-trip email ledgers, their opt-out
-- table, one opt-out view every email cron reads, and the Resend contact-sync
-- ledger.
--
-- APPLY IN THE SUPABASE SQL EDITOR against Triply-prod (shared by staging +
-- prod) BEFORE THE PR IS MERGED. Not only before the switches: the two live
-- crons (post-trip-review, checkout-recovery) read the view email_optouts AND
-- the table trip_emails (the shared daily budget, src/lib/trip-emails/
-- budget.ts, counts it) from this migration. Either one missing stops both
-- crons (they fail closed rather than send to an address whose opt-out they
-- could not read, or past a budget they could not count).
--
-- Additive: three new tables and two new views; no column of an existing table
-- changes. The foreign keys to bookings take a brief lock on bookings, bounded
-- by lock_timeout below (on a timeout, nothing is applied: run it again).
-- Re-run-safe (IF NOT EXISTS / CREATE OR REPLACE).
--
-- BEFORE APPLYING, confirm no earlier draft of this migration was applied —
-- IF NOT EXISTS would silently keep an old table with other columns:
--   SELECT to_regclass('public.trip_emails'), to_regclass('public.trip_email_optouts'),
--          to_regclass('public.resend_contact_syncs'), to_regclass('public.email_optouts');
--   -- all four must be NULL
--
-- trip_emails — the send ledger for two emails, the review_emails (037)
-- pattern exactly: the cron INSERTs a 'claimed' row BEFORE calling Resend;
-- UNIQUE (booking_id, kind) makes a retried or overlapping run fail with 23505
-- and skip, so a booking never gets the same email twice. 429 → 'retry'
-- (re-claimed by a later run with a conditional UPDATE); a rejection →
-- 'failed'; an unknown outcome (timeout, 5xx, idempotency conflict) →
-- 'unconfirmed', never retried. `attempts` counts the claims (the INSERT is
-- 1, each re-claim of a 'retry' row adds 1); a 'retry' row that has used
-- MAX_SEND_ATTEMPTS (3, src/lib/trip-emails/ledger.ts) is set to 'failed'
-- instead of re-claimed, so one bad row cannot stop every hourly run.
-- send_started_at is stamped right before the Resend call: an old 'claimed'
-- row with it NULL provably never reached Resend and is removed by the cron
-- of the same mode; one with it set is alarmed for a human. The shared daily
-- email budget (src/lib/trip-emails/budget.ts) counts send_started_at here,
-- in review_emails and in checkout_recovery_emails.
--   kind 'pre_trip'  — transactional reminder, the evening before check-in.
--   kind 'next_trip' — commercial "Flying from {airport} again?", 30 days after
--                      check-out. The cron also reads this table BY EMAIL to
--                      hold each address to one next-trip email per 90 days
--                      (idx_trip_emails_next_trip_email).
-- `email` is the lowercased address the email went to; the next-trip
-- unsubscribe link resolves it. `livemode` is the mode of the deployment that
-- sent it.
--
-- trip_email_optouts — address-level opt-out. `source`:
--   'unsubscribe_link' — the next-trip email's unsubscribe link
--     (/api/trip-emails/unsubscribe) and its List-Unsubscribe header;
--   'resend' — the hourly contact sync copied Resend's unsubscribed flag (an
--     unsubscribe made from a Resend broadcast), so our own crons honour it.
--
-- email_optouts (view) — THE list of addresses that opted out, one rule for
-- every reader: lower(btrim(email)), one row per (address, source). Sources:
-- trip, review, recovery, newsletter, waitlist (the five opt-out lists) and
-- dispute (both addresses of any booking with a Stripe dispute on record: the
-- booked guest from the checkout snapshot and the customers row). Each cron
-- reads the sources that apply to it (src/lib/trip-emails/shared.ts
-- readSuppressed).
--
-- resend_contact_syncs — one row per booking pushed (or deliberately not
-- pushed) to Resend Contacts. The sync is an idempotent upsert, so no
-- claim/unconfirmed states: 'synced', 'retry' (transient Resend fault, tried
-- again next run up to the cron's attempt cap) or 'failed' (Resend rejected
-- this contact). segment_id records which of our segments the contact was put
-- in, on 'synced' rows only (NULL otherwise: an unfinished attempt may have
-- left it in the old segment, the new one or both). The clean-up and the next
-- upsert leave only the recorded segments, or every segment of ours when any
-- row of the address has none. `email` is the Resend contact's
-- address (lowercased), read by the cron's clean-up sweeps, which take rows in
-- ANY status: a 'retry' or 'failed' row may still have reached Resend (a
-- segment add that worked before a removal failed; a create that timed out
-- but landed), so its contact must still be unsubscribed or withdrawn.
--   unsubscribe_pushed_at — set once the address's opt-out or dispute has been
--     pushed to Resend as unsubscribed: true. Stamped on every row of the
--     address, so each address is pushed once.
--   withdrawn_at — set once the booking turned cancelled / refunded /
--     payment_failed / disputed, or was made more than 24 months ago (CASL's
--     implied consent from a purchase), and was handled (the contact is taken
--     out of our segments when the address has no other booking still valid).
--   cleanup_failed_at / cleanup_error — Resend permanently rejected the
--     clean-up for this row (alarmed once); the sweeps skip it until cleared.
--
-- All tables are server-only: RLS on, no policies, and the 029/031/037
-- REVOKE/GRANT pair — only the service role reads or writes them. The views
-- are security_invoker (the caller's rights, not the owner's) and granted to
-- the service role only.
--
-- ROLLBACK. Only AFTER the app is rolled back to before this PR: while its
-- code is live, the review and recovery crons read trip_emails (the daily
-- budget) and email_optouts, and dropping either stops both. Never drop
-- trip_email_optouts or email_optouts: they hold opt-outs people asked for.
-- With the app rolled back, and only if the two tables are no longer needed:
--   DROP VIEW IF EXISTS resend_contact_sync_optout_pending;
--   DROP TABLE IF EXISTS resend_contact_syncs;
--   DROP TABLE IF EXISTS trip_emails;

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS trip_emails (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'claimed',
  email TEXT NOT NULL,
  livemode BOOLEAN NOT NULL,
  last_error TEXT,
  attempts INT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- The most recent claim (first INSERT or a re-claim of a 'retry' row).
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Set immediately before the Resend call; NULL = Resend was never reached.
  send_started_at TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  -- Its index (booking_id first) also serves the unsubscribe route's lookup
  -- by booking_id.
  CONSTRAINT trip_emails_booking_kind_unique UNIQUE (booking_id, kind),
  CONSTRAINT trip_emails_kind_check CHECK (kind IN ('pre_trip', 'next_trip')),
  CONSTRAINT trip_emails_status_check CHECK (status IN ('claimed', 'retry', 'sent', 'failed', 'unconfirmed')),
  CONSTRAINT trip_emails_email_lowercase CHECK (email = lower(email)),
  CONSTRAINT trip_emails_attempts_check CHECK (attempts >= 1)
);

-- The stale-claim scan (status = 'claimed' AND claimed_at < …) runs every run.
CREATE INDEX IF NOT EXISTS idx_trip_emails_claimed
  ON trip_emails (claimed_at)
  WHERE status = 'claimed';

-- The next-trip 90-day cap reads every next-trip row for an address.
CREATE INDEX IF NOT EXISTS idx_trip_emails_next_trip_email
  ON trip_emails (email, created_at)
  WHERE kind = 'next_trip';

-- The daily email budget counts recent send starts.
CREATE INDEX IF NOT EXISTS idx_trip_emails_send_started
  ON trip_emails (send_started_at)
  WHERE send_started_at IS NOT NULL;

ALTER TABLE trip_emails ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE trip_emails FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE trip_emails TO service_role;

CREATE TABLE IF NOT EXISTS trip_email_optouts (
  email TEXT PRIMARY KEY,
  source TEXT NOT NULL DEFAULT 'unsubscribe_link',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT trip_email_optouts_email_lowercase CHECK (email = lower(email)),
  CONSTRAINT trip_email_optouts_source_check CHECK (source IN ('unsubscribe_link', 'resend'))
);

ALTER TABLE trip_email_optouts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE trip_email_optouts FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE trip_email_optouts TO service_role;

CREATE TABLE IF NOT EXISTS resend_contact_syncs (
  booking_id UUID PRIMARY KEY REFERENCES bookings(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  status TEXT NOT NULL,
  segment_id TEXT,
  attempts INT NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  synced_at TIMESTAMPTZ,
  unsubscribe_pushed_at TIMESTAMPTZ,
  withdrawn_at TIMESTAMPTZ,
  -- Set when Resend permanently rejected this row's clean-up (unsubscribe or
  -- segment removal); the sweep then leaves the row alone (alarmed once).
  -- Clear it to try again.
  cleanup_failed_at TIMESTAMPTZ,
  cleanup_error TEXT,
  CONSTRAINT resend_contact_syncs_status_check CHECK (status IN ('synced', 'retry', 'failed')),
  CONSTRAINT resend_contact_syncs_email_lowercase CHECK (email = lower(email))
);

-- Every clean-up read and the sync's "this address's earlier rows" read look
-- rows up by address, in any status.
CREATE INDEX IF NOT EXISTS idx_resend_contact_syncs_email
  ON resend_contact_syncs (email);

ALTER TABLE resend_contact_syncs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE resend_contact_syncs FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE resend_contact_syncs TO service_role;

-- Every address that opted out of any of our emails, or disputed a charge.
-- One normalization rule for all: lower(btrim(email)), trimming tabs and line
-- breaks as well as spaces (what JS trim() removes from an address).
CREATE OR REPLACE VIEW email_optouts
  WITH (security_invoker = true) AS
SELECT lower(btrim(o.email, E' \t\r\n')) AS email, 'trip'::text AS source FROM trip_email_optouts o
UNION ALL
SELECT lower(btrim(o.email, E' \t\r\n')), 'review' FROM review_email_optouts o
UNION ALL
SELECT lower(btrim(o.email, E' \t\r\n')), 'recovery' FROM checkout_recovery_optouts o
UNION ALL
SELECT lower(btrim(n.email, E' \t\r\n')), 'newsletter' FROM newsletter_subscribers n WHERE n.unsubscribed_at IS NOT NULL
UNION ALL
SELECT lower(btrim(w.email, E' \t\r\n')), 'waitlist' FROM booking_waitlist w WHERE w.unsubscribed_at IS NOT NULL
UNION ALL
-- The booked guest of a disputed booking (the checkout snapshot).
SELECT lower(btrim(pb.customer->>'email', E' \t\r\n')), 'dispute'
FROM disputes d
LEFT JOIN bookings b ON b.id = d.booking_id
JOIN pending_bookings pb ON pb.stripe_payment_intent_id = COALESCE(d.payment_intent_id, b.stripe_payment_intent_id)
WHERE pb.customer->>'email' IS NOT NULL
UNION ALL
-- The customers row of a disputed booking (the account holder, or a guest
-- address corrected by support). A dispute row without booking_id is matched
-- by its PaymentIntent, as in the branch above.
SELECT lower(btrim(c.email, E' \t\r\n')), 'dispute'
FROM disputes d
JOIN bookings b ON b.id = COALESCE(
  d.booking_id,
  (SELECT b2.id FROM bookings b2 WHERE b2.stripe_payment_intent_id = d.payment_intent_id LIMIT 1)
)
JOIN customers c ON c.id = b.customer_id
WHERE c.email IS NOT NULL;

REVOKE ALL ON TABLE email_optouts FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE email_optouts TO service_role;

-- Contact-sync rows (any status) whose address is in email_optouts (any
-- source) and whose opt-out is not yet pushed to Resend (nor parked by a
-- permanent clean-up failure). The contact sync reads only this: the opt-out
-- lists never leave the database, and once a row is pushed it drops out.
CREATE OR REPLACE VIEW resend_contact_sync_optout_pending
  WITH (security_invoker = true) AS
SELECT s.booking_id, s.email, s.segment_id, s.unsubscribe_pushed_at, s.withdrawn_at
FROM resend_contact_syncs s
WHERE s.unsubscribe_pushed_at IS NULL
  AND s.cleanup_failed_at IS NULL
  AND EXISTS (SELECT 1 FROM email_optouts o WHERE o.email = s.email);

REVOKE ALL ON TABLE resend_contact_sync_optout_pending FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE resend_contact_sync_optout_pending TO service_role;

RESET lock_timeout;

-- Make the new tables and views visible to the API (PostgREST) at once.
NOTIFY pgrst, 'reload schema';
