-- ============================================================================
-- 007_invitations_provider_role.sql
-- DaanaRX Provider Role v1 — allow 'provider' in invitations.user_role
-- Date drafted: 2026-08-23
-- Status: DRAFT — NOT APPLIED. Review before running in the Supabase SQL editor.
--
-- Why: the live `invitations` table carries
--   CHECK (user_role IN ('admin', 'employee'))
-- which 005_provider_role.sql only widened on `users`, not on `invitations`.
-- As a result `POST /auth/invitations { userRole: 'provider' }` fails the
-- insert with a check-constraint violation and the route returns 400.
--
-- Idempotent: loops over the CHECK constraints on public.invitations that
-- mention user_role and only drops + recreates the ones that do not already
-- allow 'provider'. Safe to re-run.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_constraint record;
BEGIN
  FOR v_constraint IN
    SELECT c.conname, pg_get_constraintdef(c.oid) AS def
    FROM pg_constraint c
    JOIN pg_class r ON r.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = r.relnamespace
    WHERE n.nspname = 'public' AND r.relname = 'invitations' AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%user_role%'
  LOOP
    IF v_constraint.def NOT ILIKE '%provider%' THEN
      EXECUTE format('ALTER TABLE public.invitations DROP CONSTRAINT %I', v_constraint.conname);
      EXECUTE format(
        'ALTER TABLE public.invitations ADD CONSTRAINT %I CHECK (user_role IN (%L, %L, %L))',
        v_constraint.conname, 'admin', 'employee', 'provider'
      );
    END IF;
  END LOOP;
END $$;

COMMIT;
