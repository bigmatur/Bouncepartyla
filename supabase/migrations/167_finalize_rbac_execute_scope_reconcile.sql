-- Forward-only reconciliation migration for production RBAC hardening.
-- Purpose:
-- 1) Enforce explicit effective-permission helpers via existing 153/154/155 chain.
-- 2) Finalize execute scope and search_path for high-impact SECURITY DEFINER RPCs.
--
-- Notes:
-- - This migration intentionally does NOT modify historical migration registry rows.
-- - Safe to run after 153/154/155 in environments where prior grants drifted.

begin;

-- Pin deterministic search_path for finalize RPC.
alter function public.finalize_booking_after_external_payment(uuid)
  set search_path = public;

-- Finalizer must remain service-role only.
revoke all on function public.finalize_booking_after_external_payment(uuid)
  from public, anon, authenticated;
grant execute on function public.finalize_booking_after_external_payment(uuid)
  to service_role;

-- Route-stop mutation RPCs are user-session workflows; remove broad/public grants.
alter function public.admin_update_route_stop_status(uuid, text)
  set search_path = public;
revoke all on function public.admin_update_route_stop_status(uuid, text)
  from public, anon, service_role;
grant execute on function public.admin_update_route_stop_status(uuid, text)
  to authenticated;

alter function public.mark_my_route_stop_payment_collected(uuid, numeric, text)
  set search_path = public;
revoke all on function public.mark_my_route_stop_payment_collected(uuid, numeric, text)
  from public, anon, service_role;
grant execute on function public.mark_my_route_stop_payment_collected(uuid, numeric, text)
  to authenticated;

alter function public.update_my_route_stop_status(uuid, text)
  set search_path = public;
revoke all on function public.update_my_route_stop_status(uuid, text)
  from public, anon, service_role;
grant execute on function public.update_my_route_stop_status(uuid, text)
  to authenticated;

notify pgrst, 'reload schema';

commit;
