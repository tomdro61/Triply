-- Migration 054: team_board_items — the shared "waiting on" board at /admin/board.
-- One row per thing one of us is waiting on the other for (review a PR, add a
-- promo code, OK a send). `owner` is whose turn it is.
--
-- APPLY with the one-transaction apply script (or the Supabase MCP
-- apply_migration) against Triply-prod (shared by staging + prod) BEFORE the
-- page is used. Additive: one new table, no change to any existing table.
-- Re-run-safe (IF NOT EXISTS throughout). No BEGIN/COMMIT.
--
-- Staging and production share this table on purpose: it is a team list, not
-- booking data, so both deployments show the same board.
--
-- Writes come only from the server (service_role) through the admin API
-- (ADMIN_EMAILS-gated). No DELETE: an item is closed ('done'), never removed.
--
-- ROLLBACK (drops every item):
--   DROP TABLE IF EXISTS team_board_items;

SET LOCAL lock_timeout = '3s';
SET LOCAL search_path = public;

CREATE TABLE IF NOT EXISTS team_board_items (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title       TEXT NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 300),
  -- Whose turn it is.
  owner       TEXT NOT NULL CHECK (owner IN ('tom', 'vin')),
  -- A PR, ticket or doc. https only (checked by the API as well).
  link        TEXT CHECK (link IS NULL OR (link LIKE 'https://%' AND length(link) <= 2000)),
  notes       TEXT NOT NULL DEFAULT '' CHECK (length(notes) <= 5000),
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done')),
  created_by  TEXT NOT NULL,
  done_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_team_board_items_open ON team_board_items (status, owner, created_at);

ALTER TABLE team_board_items ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON team_board_items FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON team_board_items TO service_role;
