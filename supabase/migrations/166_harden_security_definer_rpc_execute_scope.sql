-- REVIEW ONLY. Do not apply without explicit approval.
--
-- Purpose:
-- - Restrict EXECUTE scope for high-impact SECURITY DEFINER RPCs.
-- - Align grants with intended callers:
--   * finalize_booking_after_external_payment: service_role only
--   * admin/driver route-stop mutation RPCs: authenticated staff/driver sessions
-- - Keep deterministic search_path for all four functions.

begin;

alter function public.finalize_booking_after_external_payment(uuid)
  set search_path = public;

revoke all on function public.finalize_booking_after_external_payment(uuid)
  from public, anon, authenticated;
grant execute on function public.finalize_booking_after_external_payment(uuid)
  to service_role;

alter function public.admin_update_route_stop_status(uuid, text)
  set search_path = public;

revoke all on function public.admin_update_route_stop_status(uuid, text)
  from public, anon;
grant execute on function public.admin_update_route_stop_status(uuid, text)
  to authenticated;

alter function public.mark_my_route_stop_payment_collected(uuid, numeric, text)
  set search_path = public;

revoke all on function public.mark_my_route_stop_payment_collected(uuid, numeric, text)
  from public, anon;
grant execute on function public.mark_my_route_stop_payment_collected(uuid, numeric, text)
  to authenticated;

alter function public.update_my_route_stop_status(uuid, text)
  set search_path = public;

revoke all on function public.update_my_route_stop_status(uuid, text)
  from public, anon;
grant execute on function public.update_my_route_stop_status(uuid, text)
  to authenticated;

notify pgrst, 'reload schema';

commit;
