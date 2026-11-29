-- Restore the intended driver role for the single active Ilias driver account.
-- This is deliberately scoped to the profile linked through route_drivers.
do $migration$
declare
  v_auth_user_id uuid;
  v_driver_count integer;
  v_profile_count integer;
begin
  select count(*)
    into v_driver_count
  from public.route_drivers
  where (
      lower(coalesce(name, '')) like '%ilias%'
      or lower(coalesce(name, '')) like '%khush%'
    )
    and auth_user_id is not null
    and coalesce(active, true) = true
    and deleted_at is null;

  if v_driver_count <> 1 then
    raise exception 'Expected exactly one active linked Ilias driver, found %', v_driver_count;
  end if;

  select auth_user_id
    into v_auth_user_id
  from public.route_drivers
  where (
      lower(coalesce(name, '')) like '%ilias%'
      or lower(coalesce(name, '')) like '%khush%'
    )
    and auth_user_id is not null
    and coalesce(active, true) = true
    and deleted_at is null;

  if v_auth_user_id is null then
    raise exception 'The active Ilias driver is not linked to an auth account';
  end if;

  select count(*)
    into v_profile_count
  from public.profiles
  where auth_user_id = v_auth_user_id
    and coalesce(is_active, true) = true;

  if v_profile_count <> 1 then
    raise exception 'Expected exactly one active profile for the linked Ilias driver, found %', v_profile_count;
  end if;

  update public.profiles
  set role = 'driver',
      updated_at = now()
  where auth_user_id = v_auth_user_id
    and coalesce(is_active, true) = true
    and role is distinct from 'driver';
end
$migration$;
