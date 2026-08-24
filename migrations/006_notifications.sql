-- ============================================================================
-- 006_notifications.sql
-- DaanaRX Provider Role v1 — in-app notifications (lane A2)
-- Date drafted: 2026-08-23
-- Status: DRAFT — NOT APPLIED. Run after 005_provider_role.sql.
--
-- Minimal per-user inbox. Written by the dispense-request lane:
--   * superadmins of the clinic  <- request_created
--   * the requesting provider    <- request_fulfilled | request_denied |
--                                   request_expired | request_cancelled
-- Read via GET /notifications, acknowledged via POST /notifications/:id/read.
-- Idempotent (IF NOT EXISTS guards).
-- ============================================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS notifications (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id   uuid NOT NULL REFERENCES public.clinics(clinic_id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES public.users(user_id) ON DELETE CASCADE,
  kind        text NOT NULL,
  payload     jsonb NOT NULL DEFAULT '{}'::jsonb,
  read_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE notifications IS
  'Per-user in-app inbox. kind = request_created | request_fulfilled | request_denied | request_expired | request_cancelled. payload carries the request id + medication snapshot.';

CREATE INDEX IF NOT EXISTS notifications_user_unread_idx
  ON notifications (user_id, created_at DESC) WHERE read_at IS NULL;
CREATE INDEX IF NOT EXISTS notifications_user_created_idx
  ON notifications (user_id, created_at DESC);

COMMIT;
