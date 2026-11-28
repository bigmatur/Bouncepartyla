-- RBAC stabilization boundary.
-- Forward-only: closes helper RPC exposure, aligns driver/customer boundaries,
-- and removes the driver role from the admin interface catalog.

begin;

set local role postgres;

-- Internal helpers are callable only by their SECURITY DEFINER owner through
-- the public atomic access-management RPCs.
revoke all on function public.admin_access_insert_audit_entries(jsonb)
  from public, anon, authenticated;
revoke all on function public.admin_access_assert_manage_access_survives()
  from public, anon, authenticated;
revoke all on function public.access_management_effective_permissions_for_user(uuid)
  from public, anon, authenticated;
revoke all on function public.access_management_user_can_manage_access(uuid)
  from public, anon, authenticated;

-- The staff directory remains an authenticated RPC, but now performs its own
-- permission check before reading auth.users.
create or replace function public.admin_access_user_directory()
returns table (
  auth_user_id uuid,
  email text,
  full_name text,
  last_sign_in_at timestamptz
)
language plpgsql
stable
security definer
set search_path = public, auth
as $$
begin
  if not (
    public.current_user_has_app_permission('roles.view')
    or public.current_user_has_app_permission('roles.edit')
    or public.current_user_has_app_permission('roles.assign')
  ) then
    raise exception 'Access denied. Missing roles.view permission.';
  end if;

  return query
  select
    users.id,
    users.email::text,
    coalesce(
      nullif(trim(coalesce(users.raw_user_meta_data ->> 'full_name', users.raw_user_meta_data ->> 'name', '')), ''),
      split_part(coalesce(users.email, ''), '@', 1)
    )::text,
    users.last_sign_in_at
  from auth.users as users
  where exists (
    select 1
    from public.profiles as profiles
    where profiles.auth_user_id = users.id
      and profiles.role is not null
  )
  or exists (
    select 1
    from public.route_drivers as drivers
    where drivers.auth_user_id = users.id
  );
end;
$$;

alter function public.admin_access_user_directory() owner to postgres;
revoke all on function public.admin_access_user_directory() from public, anon;
grant execute on function public.admin_access_user_directory() to authenticated;

-- Driver is a driver-interface role. Admin preview is granted through an
-- explicit additional role/permission, not implicitly by primary role.
update public.app_roles
set interfaces = '{driver}'::text[],
    updated_at = timezone('utc', now())
where lower(key) = 'driver';

-- Driver RLS identity now requires both an active canonical profile and the
-- effective driver permission. route_drivers.active remains an operational flag.
create or replace function public.current_route_driver_name()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select rd.name
  from public.route_drivers rd
  join public.profiles p
    on p.auth_user_id = rd.auth_user_id
  where rd.auth_user_id = auth.uid()
    and p.is_active = true
    and public.current_user_has_app_permission('preview.driver')
    and rd.active = true
    and rd.deleted_at is null
  order by rd.sort_order asc, rd.created_at asc
  limit 1;
$$;

create or replace function public.current_user_is_route_driver()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.route_drivers rd
    join public.profiles p
      on p.auth_user_id = rd.auth_user_id
    where rd.auth_user_id = auth.uid()
      and p.is_active = true
      and public.current_user_has_app_permission('preview.driver')
      and rd.active = true
      and rd.deleted_at is null
  );
$$;

alter function public.current_route_driver_name() owner to postgres;
alter function public.current_user_is_route_driver() owner to postgres;
revoke all on function public.current_route_driver_name() from public, anon;
revoke all on function public.current_user_is_route_driver() from public, anon;
grant execute on function public.current_route_driver_name() to authenticated;
grant execute on function public.current_user_is_route_driver() to authenticated;

-- Replace the legacy role<>customer customer boundary with effective
-- permissions. Existing customer self-service policies remain intact.
drop policy if exists customers_select_staff_all on public.customers;
create policy customers_select_staff_all
on public.customers
for select
to authenticated
using (public.current_user_has_app_permission('customers.view'));

drop policy if exists customers_insert_staff_all on public.customers;
create policy customers_insert_staff_all
on public.customers
for insert
to authenticated
with check (
  public.current_user_has_app_permission('customers.edit')
  or public.current_user_has_app_permission('bookings.create')
);

drop policy if exists customers_update_staff_all on public.customers;
create policy customers_update_staff_all
on public.customers
for update
to authenticated
using (public.current_user_has_app_permission('customers.edit'))
with check (public.current_user_has_app_permission('customers.edit'));

notify pgrst, 'reload schema';

commit;
