-- ============================================================================
-- 008_cleanup_e2e_provider_tables.sql
-- E2E cleanup RPC — cover the Provider Role v1 tables + cart FK
-- Date drafted: 2026-08-23
-- Status: DRAFT — NOT APPLIED. Review before running in the Supabase SQL editor.
--
-- Replaces public.cleanup_e2e_test_data() (originally created by Supabase
-- migration 20260609184147_cleanup_e2e_test_data_fn; its source lived only in
-- the database — the body below reproduces it verbatim and adds two fixes):
--
--   (a) FK cart_items_item_id_fkey: an E2E item that sits in a cart owned by a
--       NON-e2e user blocked `delete from items`. cart_items rows are now also
--       deleted by item_id for every E2E-clinic item.
--   (b) New tables from 005/006 were not covered. notifications,
--       dispense_request_units, dispense_requests, provider_profiles and
--       invitations rows scoped to the E2E clinics / e2e users are deleted
--       first, in FK-safe order (units -> requests -> profiles).
--
-- Idempotent: CREATE OR REPLACE. Callers (e2e-live.yml, the daana-e2e-pr
-- skill) are unchanged: `select cleanup_e2e_test_data();`
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.cleanup_e2e_test_data()
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_clinics int;
begin
  -- ---- (b) Provider Role v1 tables, FK-safe order -------------------------
  delete from public.notifications where clinic_id in (
      select clinic_id from public.clinics where name like 'E2E%')
    or user_id in (select user_id from public.users where email like 'e2e_%@daana-test.local');

  delete from public.dispense_request_units where request_id in (
    select id from public.dispense_requests
    where clinic_id in (select clinic_id from public.clinics where name like 'E2E%')
       or provider_id in (select user_id from public.users where email like 'e2e_%@daana-test.local'));
  delete from public.dispense_request_units where item_id in (
    select id from public.items
    where attributes->>'medication_name' like 'DEMO-Amox-%'
       or location_id in (select location_id from public.locations
                          where clinic_id in (select clinic_id from public.clinics where name like 'E2E%')));

  delete from public.dispense_requests
    where clinic_id in (select clinic_id from public.clinics where name like 'E2E%')
       or provider_id in (select user_id from public.users where email like 'e2e_%@daana-test.local');

  delete from public.provider_profiles where user_id in (
    select user_id from public.users where email like 'e2e_%@daana-test.local');

  delete from public.invitations
    where clinic_id in (select clinic_id from public.clinics where name like 'E2E%')
       or email like 'e2e_%@daana-test.local'
       or invited_by in (select user_id from public.users where email like 'e2e_%@daana-test.local');

  -- ---- existing logic --------------------------------------------------------
  delete from public.transactions where item_id in (
    select id from public.items
    where attributes->>'medication_name' like 'DEMO-Amox-%'
       or location_id in (select location_id from public.locations
                          where clinic_id in (select clinic_id from public.clinics where name like 'E2E%')));
  delete from public.cart_items where cart_id in (
    select id from public.carts where owner_id in (
      select user_id from public.users where email like 'e2e_%@daana-test.local'));
  -- (a) E2E items parked in carts owned by non-e2e users (cart_items_item_id_fkey)
  delete from public.cart_items where item_id in (
    select id from public.items
    where attributes->>'medication_name' like 'DEMO-Amox-%'
       or location_id in (select location_id from public.locations
                          where clinic_id in (select clinic_id from public.clinics where name like 'E2E%')));
  delete from public.carts where owner_id in (
    select user_id from public.users where email like 'e2e_%@daana-test.local');
  delete from public.items
    where attributes->>'medication_name' like 'DEMO-Amox-%'
       or location_id in (select location_id from public.locations
                          where clinic_id in (select clinic_id from public.clinics where name like 'E2E%'));
  delete from public.locations where clinic_id in (select clinic_id from public.clinics where name like 'E2E%');
  delete from public.clinic_settings where clinic_id in (select clinic_id from public.clinics where name like 'E2E%');
  delete from public.feedback where feedback_message like '%automated functional test%';
  delete from public.users where email like 'e2e_%@daana-test.local';
  delete from public.clinics where name like 'E2E%';
  get diagnostics v_clinics = row_count;
  delete from auth.users where email like 'e2e_%@daana-test.local';
  return json_build_object('ok', true, 'clinics_deleted', v_clinics);
end;
$function$;

COMMIT;
