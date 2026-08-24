-- ============================================================================
-- 005_provider_role.sql
-- DaanaRX Provider Role v1 — schema (lane A1)
-- Date drafted: 2026-08-23
-- Status: DRAFT — NOT APPLIED. Review before running in the Supabase SQL editor.
--
-- What this adds:
--   * 'provider' as a valid users.user_role (read-only + request role)
--   * provider_profiles            — credential/specialty/active per provider
--   * dispense_requests            — a provider's request for N units of a med
--   * dispense_request_units       — the reserved items behind a request
--   * transaction_action           — request_* and unit_returned audit actions
--   * transactions.actor_kind      — labels automated writers (spec B4)
--   * clinic_settings.flags        — provider feature flags, all OFF by default
--
-- Idempotent: every statement is guarded (IF NOT EXISTS / duplicate_object /
-- catalog lookups) so the file can be re-run safely.
--
-- Not in this file (later lanes): the /requests endpoints, the TTL sweep job,
-- RLS policies (all writes go through the Express layer with the service-role
-- key, which bypasses RLS).
-- ============================================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;  -- gen_random_uuid()

-- ----------------------------------------------------------------------------
-- 1. Allow 'provider' wherever user_role is constrained.
--
-- The users table predates the migration folder (created via the Supabase
-- UI), so we do not know whether user_role is a CHECK constraint, an enum, or
-- free text. Handle all three:
--   a) enum type named user_role  -> ADD VALUE 'provider'
--   b) CHECK constraint on users.user_role -> drop + recreate with 'provider'
--   c) free text -> nothing to do
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_constraint record;
BEGIN
  -- (a) enum type
  IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'user_role' AND typtype = 'e') THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = 'user_role' AND e.enumlabel = 'provider'
    ) THEN
      ALTER TYPE user_role ADD VALUE 'provider';
    END IF;
  END IF;

  -- (b) CHECK constraints on public.users that mention user_role
  FOR v_constraint IN
    SELECT c.conname, pg_get_constraintdef(c.oid) AS def
    FROM pg_constraint c
    JOIN pg_class r ON r.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = r.relnamespace
    WHERE n.nspname = 'public' AND r.relname = 'users' AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%user_role%'
  LOOP
    IF v_constraint.def NOT ILIKE '%provider%' THEN
      EXECUTE format('ALTER TABLE public.users DROP CONSTRAINT %I', v_constraint.conname);
      EXECUTE format(
        'ALTER TABLE public.users ADD CONSTRAINT %I CHECK (user_role IN (%L, %L, %L, %L))',
        v_constraint.conname, 'superadmin', 'admin', 'employee', 'provider'
      );
    END IF;
  END LOOP;
END $$;

-- ----------------------------------------------------------------------------
-- 2. Enums
-- ----------------------------------------------------------------------------
DO $$ BEGIN
  CREATE TYPE provider_credential AS ENUM ('MD', 'DO', 'NP', 'PA', 'PharmD', 'Other');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE dispense_request_status AS ENUM (
    'pending',    -- awaiting a superadmin/admin decision; units reserved
    'fulfilled',  -- units checked out to the provider
    'denied',     -- declined with a reason; units released
    'expired',    -- TTL sweep; units released
    'cancelled'   -- provider withdrew, or provider deactivated (spec E6)
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Schema only in v1; attestation capture is out of scope for the build.
DO $$ BEGIN
  CREATE TYPE attestation_kind AS ENUM ('none', 'checkbox', 'signature');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Who wrote a transactions row. 'system_*' values are reserved for labeled
-- automated jobs (spec B4) — a human actor is always 'user' with actor_id set.
DO $$ BEGIN
  CREATE TYPE actor_kind AS ENUM ('user', 'system_ttl', 'system_expiry_sweep');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Extend transaction_action. ALTER TYPE ... ADD VALUE IF NOT EXISTS is
-- idempotent (PG 9.6+). Each is its own statement because ADD VALUE cannot
-- run inside a DO block's transaction on older PG; inside BEGIN/COMMIT it is
-- fine on PG 12+, which Supabase runs.
ALTER TYPE transaction_action ADD VALUE IF NOT EXISTS 'request_created';
ALTER TYPE transaction_action ADD VALUE IF NOT EXISTS 'request_fulfilled';
ALTER TYPE transaction_action ADD VALUE IF NOT EXISTS 'request_denied';
ALTER TYPE transaction_action ADD VALUE IF NOT EXISTS 'request_cancelled';
ALTER TYPE transaction_action ADD VALUE IF NOT EXISTS 'request_expired';
ALTER TYPE transaction_action ADD VALUE IF NOT EXISTS 'unit_returned';

-- ----------------------------------------------------------------------------
-- 3. provider_profiles — one row per provider account.
--
-- user_id references public.users(user_id) (the app-level users table that
-- carries user_role / clinic_id), the same table the legacy units/transactions
-- rows reference via user_id. public.users.user_id equals auth.users.id.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS provider_profiles (
  user_id     uuid PRIMARY KEY REFERENCES public.users(user_id) ON DELETE CASCADE,
  full_name   text NOT NULL,
  credential  provider_credential NOT NULL,
  specialty   text NOT NULL,   -- classification class_name (CARDIO, PSYCH, ...)
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE provider_profiles IS
  'Provider (read-only + request) accounts. Deactivating (active=false) blocks sign-in and auto-cancels pending requests (spec E6).';
COMMENT ON COLUMN provider_profiles.specialty IS
  'Classification class_name from clinic_settings.classification (falls back to the MASS default guide).';

CREATE INDEX IF NOT EXISTS provider_profiles_active_idx ON provider_profiles (active);

-- Invitations may carry the provider profile so the account is complete at
-- accept time (POST /auth/invitations with userRole 'provider').
ALTER TABLE invitations
  ADD COLUMN IF NOT EXISTS provider_profile jsonb;
COMMENT ON COLUMN invitations.provider_profile IS
  '{fullName, credential, specialty} captured at invite time for user_role=provider; null otherwise.';

-- ----------------------------------------------------------------------------
-- 4. dispense_requests
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dispense_requests (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id        uuid NOT NULL REFERENCES public.clinics(clinic_id) ON DELETE RESTRICT,
  provider_id      uuid NOT NULL REFERENCES provider_profiles(user_id) ON DELETE RESTRICT,
  -- Denormalised snapshot of what was asked for, so the request reads the
  -- same even if the reserved items are later edited.
  medication_name  text NOT NULL,
  dose             text NOT NULL,
  form             text NOT NULL,
  quantity         integer NOT NULL DEFAULT 1 CHECK (quantity > 0),
  patient_ref      text,
  attestation      attestation_kind NOT NULL DEFAULT 'none',
  status           dispense_request_status NOT NULL DEFAULT 'pending',
  denial_reason    text,
  expires_at       timestamptz NOT NULL,
  fulfilled_by     uuid REFERENCES public.users(user_id) ON DELETE SET NULL,
  denied_by        uuid REFERENCES public.users(user_id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  resolved_at      timestamptz,
  CONSTRAINT dispense_requests_denial_reason_required
    CHECK (status <> 'denied' OR (denial_reason IS NOT NULL AND length(btrim(denial_reason)) > 0))
);

COMMENT ON TABLE dispense_requests IS
  'A provider''s request for N units of a medication. Units are reserved (item_status=pending_approval) while status=pending.';
COMMENT ON COLUMN dispense_requests.expires_at IS
  'TTL from clinic_settings.flags.request_ttl. The sweep job moves pending requests past this to expired and releases units.';

CREATE INDEX IF NOT EXISTS dispense_requests_clinic_status_idx ON dispense_requests (clinic_id, status);
CREATE INDEX IF NOT EXISTS dispense_requests_provider_idx      ON dispense_requests (provider_id);
CREATE INDEX IF NOT EXISTS dispense_requests_expires_at_idx    ON dispense_requests (expires_at) WHERE status = 'pending';

-- ----------------------------------------------------------------------------
-- 5. dispense_request_units — items reserved behind a request.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dispense_request_units (
  request_id  uuid NOT NULL REFERENCES dispense_requests(id) ON DELETE CASCADE,
  item_id     uuid NOT NULL REFERENCES items(id) ON DELETE RESTRICT,
  released    boolean NOT NULL DEFAULT false,
  PRIMARY KEY (request_id, item_id)
);

-- An item can never sit in two live (unreleased) requests at once.
CREATE UNIQUE INDEX IF NOT EXISTS dispense_request_units_live_item_uniq
  ON dispense_request_units (item_id)
  WHERE released = false;

CREATE INDEX IF NOT EXISTS dispense_request_units_item_idx ON dispense_request_units (item_id);

-- ----------------------------------------------------------------------------
-- 6. transactions.actor_kind
-- ----------------------------------------------------------------------------
ALTER TABLE transactions
  ADD COLUMN IF NOT EXISTS actor_kind actor_kind NOT NULL DEFAULT 'user';

-- actor_id may be NULL only for labeled automated writers. Existing rows with
-- actor_id NULL and actor_kind 'user' (e.g. the pre-005 cart-expiry sweep,
-- which logged actor_id=null) must be relabelled BEFORE the constraint can be
-- added, otherwise the ADD CONSTRAINT fails on validation.
UPDATE transactions
   SET actor_kind = 'system_expiry_sweep'
 WHERE actor_id IS NULL AND actor_kind = 'user';

DO $$ BEGIN
  ALTER TABLE transactions
    ADD CONSTRAINT transactions_actor_id_required_for_users
    CHECK (actor_kind <> 'user' OR actor_id IS NOT NULL);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

COMMENT ON COLUMN transactions.actor_kind IS
  'user = a signed-in human (actor_id required). system_* = a labeled automated job (actor_id may be null). Spec B4.';

-- ----------------------------------------------------------------------------
-- 7. clinic_settings.flags
--
-- clinic_settings already exists (created ad hoc for the classification
-- guide; keyed by clinic_id). Guard the table for fresh environments.
-- Keys: provider_requests_enabled (bool), patient_ref_enabled (bool),
--       attestation_mode ('none'|'checkbox'|'signature'),
--       request_ttl ('end_of_day' | hours int).
-- All absent -> defaults, which are all OFF / 'none' / 'end_of_day'.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS clinic_settings (
  clinic_id       uuid PRIMARY KEY REFERENCES public.clinics(clinic_id) ON DELETE CASCADE,
  classification  jsonb,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE clinic_settings
  ADD COLUMN IF NOT EXISTS flags jsonb NOT NULL DEFAULT '{}'::jsonb;

COMMENT ON COLUMN clinic_settings.flags IS
  'Provider Role v1 feature flags. Validated by lib/flags.ts; missing keys mean defaults (all off).';

COMMIT;
