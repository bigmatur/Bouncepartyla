-- Emergency compatibility layer for the production application at 5dc33c6.
-- Restores runtime privileges removed by the RBAC migrations without changing data.

begin;

grant select, insert, update, delete on table public.bookings to authenticated;
grant select, insert, update on table public.customers to authenticated;
grant select, insert, update, delete on table public.booking_items to authenticated;
grant select, insert, update, delete on table public.booking_modifiers to authenticated;
grant select, insert, update, delete on table public.inventory_reservations to authenticated;
grant select, insert, update, delete on table public.route_stops to authenticated;
grant select, insert, update, delete on table public.booking_checklist_items to authenticated;
grant select, insert, update, delete on table public.booking_photos to authenticated;
grant select, insert, update, delete on table public.contracts to authenticated;
grant select, insert, update, delete on table public.payments to authenticated;

grant select, insert, update on table public.profiles to authenticated;
grant select, insert, update, delete on table public.app_roles to authenticated;
grant select on table public.access_audit_log to authenticated;

-- The stable access-management screen writes these records directly.
-- Keep that path restricted to the existing strict super-admin helper.
drop policy if exists profiles_stable_super_admin_manage on public.profiles;
create policy profiles_stable_super_admin_manage
on public.profiles
for all
to authenticated
using (public.current_user_is_security_admin())
with check (public.current_user_is_security_admin());

drop policy if exists app_roles_stable_super_admin_manage on public.app_roles;
create policy app_roles_stable_super_admin_manage
on public.app_roles
for all
to authenticated
using (public.current_user_is_security_admin())
with check (public.current_user_is_security_admin());

-- Creating a booking in the stable application also creates/updates its
-- contract and, for the in-person flow, its initial payment record.
drop policy if exists contracts_stable_booking_create on public.contracts;
create policy contracts_stable_booking_create
on public.contracts
for all
to authenticated
using (
  public.current_user_has_app_permission('bookings.create')
  or public.current_user_has_app_permission('bookings.edit')
)
with check (
  public.current_user_has_app_permission('bookings.create')
  or public.current_user_has_app_permission('bookings.edit')
);

drop policy if exists payments_stable_booking_create on public.payments;
create policy payments_stable_booking_create
on public.payments
for all
to authenticated
using (
  public.current_user_has_app_permission('bookings.create')
  or public.current_user_has_app_permission('payments.create')
)
with check (
  public.current_user_has_app_permission('bookings.create')
  or public.current_user_has_app_permission('payments.create')
);

notify pgrst, 'reload schema';

commit;
