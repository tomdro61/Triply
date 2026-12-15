-- Migration 053: pre-trip reminder + next-trip email ledgers, their opt-out
-- table, and the Resend contact-sync ledger.
--
-- APPLY IN THE SUPABASE SQL EDITOR against Triply-prod (shared by staging +
-- prod) BEFORE switching on PRE_TRIP_REMINDER_EMAILS_ENABLED,
-- NEXT_TRIP_EMAILS_ENABLED or RESEND_CONTACT_SYNC_ENABLED. Strictly additive:
-- three new tables, no change to bookings or any existing table. Re-run-safe
-- (IF NOT EXISTS).
--
-- BEFORE APPLYING, confirm no earlier draft of this migration was applied —
-- IF NOT EXISTS would silently keep an old table with other columns:
--   SELECT to_regclass('public.trip_emails'), to_regclass('public.trip_email_optouts'),
--          to_regclass('public.resend_contact_syncs');
--   -- all three must be NULL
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
-- send_started_at is stamped right before the
-- Resend call: an old 'claimed' row with it NULL provably never reached Resend
-- and is removed by the cron; one with it set is alarmed for a human.
--   kind 'pre_trip'  — transactional reminder, the evening before check-in.
--   kind 'next_trip' — commercial "Flying from {airport} again?", 30 days after
--                      check-out. The cron also reads this table BY EMAIL to
--                      hold each address to one next-trip email per 90 days
--                      (idx_trip_emails_next_trip_email).
-- `email` is the lowercased address the email went to (the booked guest);
-- the next-trip unsubscribe link resolves it. `livemode` is the mode of the
-- deployment that sent it.
--
-- trip_email_optouts — address-level opt-out written by the next-trip email's
-- unsubscribe link (/api/trip-emails/unsubscribe) and its List-Unsubscribe
-- header. The next-trip cron and the contact sync also skip addresses opted
-- out of the review email, the recovery email, the newsletter or the waitlist.
--
-- resend_contact_syncs — one row per booking pushed (or deliberately not
-- pushed) to Resend Contacts. The sync is an idempotent upsert, so no
-- claim/unconfirmed states: 'synced', 'retry' (transient Resend fault, tried
-- again next run up to the cron's attempt cap) or 'failed' (Resend rejected
-- this contact). segment_id records which segment the contact was added to.
-- `email` is the Resend contact's address (lowercased): the only link from a
-- synced booking to its contact, read by the cron's two clean-up sweeps:
--   unsubscribe_pushed_at — set once the address's opt-out (any of our
--     opt-out lists) or a Stripe dispute has been pushed to Resend as
--     unsubscribed: true. Stamped on every row of the address, so each
--     address is pushed once.
--   withdrawn_at — set once the booking turned cancelled / refunded /
--     payment_failed / disputed and was handled (the contact is removed from
--     our segments when the address has no other synced booking still valid).
--
-- All three tables are server-only: RLS on, no policies, and the 029/031/037
-- REVOKE/GRANT pair — only the service role reads or writes them.
--
-- ROLLBACK:
--   DROP TABLE IF EXISTS resend_contact_syncs;
--   DROP TABLE IF EXISTS trip_email_optouts;
--   DROP TABLE IF EXISTS trip_emails;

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

-- The unsubscribe route resolves a booking's recipient address.
CREATE INDEX IF NOT EXISTS idx_trip_emails_booking ON trip_emails (booking_id);

-- The next-trip 90-day cap reads every next-trip row for an address.
CREATE INDEX IF NOT EXISTS idx_trip_emails_next_trip_email
  ON trip_emails (email, created_at)
  WHERE kind = 'next_trip';

ALTER TABLE trip_emails ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE trip_emails FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE trip_emails TO service_role;

CREATE TABLE IF NOT EXISTS trip_email_optouts (
  email TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT trip_email_optouts_email_lowercase CHECK (email = lower(email))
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
  CONSTRAINT resend_contact_syncs_status_check CHECK (status IN ('synced', 'retry', 'failed')),
  CONSTRAINT resend_contact_syncs_email_lowercase CHECK (email = lower(email))
);

-- Both sweeps read the synced rows not yet handled, every hour.
CREATE INDEX IF NOT EXISTS idx_resend_contact_syncs_open
  ON resend_contact_syncs (email)
  WHERE status = 'synced' AND (unsubscribe_pushed_at IS NULL OR withdrawn_at IS NULL);

ALTER TABLE resend_contact_syncs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE resend_contact_syncs FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE resend_contact_syncs TO service_role;
