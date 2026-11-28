-- Finalize Access Management mutation boundary and lockout safety.
-- Forward-only migration.

begin;

set local role postgres;

-- app_roles must be read-only via table access; mutations are RPC-only.
revoke all on table public.app_roles from public, anon, authenticated;
grant select on table public.app_roles to authenticated;

drop policy if exists app_roles_insert_super_admin_manage on public.app_roles;
drop policy if exists app_roles_update_super_admin_manage on public.app_roles;
drop policy if exists app_roles_delete_super_admin_manage on public.app_roles;

drop policy if exists app_roles_authenticated_read on public.app_roles;
create policy app_roles_authenticated_read
on public.app_roles
for select
to authenticated
using (true);

-- Keep profile self-service/admin profile maintenance for non-access fields,
-- but block direct mutation of access-control fields outside atomic RPCs.
revoke all on table public.profiles from public, anon;
revoke insert, delete, truncate, references, trigger on table public.profiles from authenticated;
grant select, update on table public.profiles to authenticated;

drop policy if exists "Staff can manage profiles" on public.profiles;
drop policy if exists profiles_select_self_or_admin on public.profiles;
drop policy if exists profiles_update_non_access_fields on public.profiles;

create policy profiles_select_self_or_admin
on public.profiles
for select
to authenticated
using (
  auth_user_id = auth.uid()
  or is_admin()
);

create policy profiles_update_non_access_fields
on public.profiles
for update
to authenticated
using (
  auth_user_id = auth.uid()
  or is_admin()
)
with check (
  auth_user_id = auth.uid()
  or is_admin()
);

create or replace function public.block_direct_profile_access_field_changes()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if current_user in ('postgres', 'service_role') then
    return new;
  end if;

  if new.role is distinct from old.role
     or new.additional_roles is distinct from old.additional_roles
     or new.permissions is distinct from old.permissions
     or new.denied_permissions is distinct from old.denied_permissions
     or new.is_active is distinct from old.is_active then
    raise exception 'Direct updates of access-control fields are not allowed.';
  end if;

  return new;
end;
$$;

alter function public.block_direct_profile_access_field_changes() owner to postgres;
revoke all on function public.block_direct_profile_access_field_changes() from public, anon, authenticated;

drop trigger if exists block_direct_profile_access_field_changes on public.profiles;
create trigger block_direct_profile_access_field_changes
before update on public.profiles
for each row
execute function public.block_direct_profile_access_field_changes();

create or replace function public.access_management_effective_permissions_for_user(
  p_auth_user_id uuid
)
returns text[]
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_ctx record;
  v_role_keys text[] := '{}'::text[];
  v_role_permissions text[] := '{}'::text[];
  v_result text[] := '{}'::text[];
begin
  if p_auth_user_id is null then
    return '{}'::text[];
  end if;

  select
    lower(coalesce(p.role, '')) as role_key,
    array(
      select lower(btrim(x))
      from unnest(coalesce(p.additional_roles, '{}'::text[])) x
      where btrim(coalesce(x, '')) <> ''
    ) as additional_roles,
    array(
      select lower(btrim(x))
      from unnest(coalesce(p.permissions, '{}'::text[])) x
      where btrim(coalesce(x, '')) <> ''
    ) as explicit_permissions,
    array(
      select lower(btrim(x))
      from unnest(coalesce(p.denied_permissions, '{}'::text[])) x
      where btrim(coalesce(x, '')) <> ''
    ) as denied_permissions,
    coalesce(p.is_active, false) as is_active
  into v_ctx
  from public.profiles p
  where p.auth_user_id = p_auth_user_id
  limit 1;

  if not found or coalesce(v_ctx.is_active, false) = false then
    return '{}'::text[];
  end if;

  v_role_keys := array(
    select distinct lower(btrim(x))
    from unnest(array_append(coalesce(v_ctx.additional_roles, '{}'::text[]), coalesce(v_ctx.role_key, ''))) x
    where btrim(coalesce(x, '')) <> ''
  );

  if coalesce(array_length(v_role_keys, 1), 0) > 0 then
    select coalesce(array_agg(distinct lower(btrim(p))), '{}'::text[])
      into v_role_permissions
    from public.app_roles r
    cross join unnest(coalesce(r.permissions, '{}'::text[])) p
    where lower(r.key) = any(v_role_keys)
      and btrim(coalesce(p, '')) <> '';
  end if;

  v_result := array(
    select distinct lower(btrim(x))
    from unnest(coalesce(v_role_permissions, '{}'::text[]) || coalesce(v_ctx.explicit_permissions, '{}'::text[])) x
    where btrim(coalesce(x, '')) <> ''
  );

  if coalesce(array_length(v_ctx.denied_permissions, 1), 0) > 0 then
    v_result := array(
      select x
      from unnest(v_result) x
      where x <> all(v_ctx.denied_permissions)
    );
  end if;

  return coalesce(v_result, '{}'::text[]);
end;
$$;

alter function public.access_management_effective_permissions_for_user(uuid) owner to postgres;
revoke all on function public.access_management_effective_permissions_for_user(uuid) from public, anon;
grant execute on function public.access_management_effective_permissions_for_user(uuid) to authenticated;

create or replace function public.access_management_user_can_manage_access(
  p_auth_user_id uuid
)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_permissions text[];
begin
  v_permissions := public.access_management_effective_permissions_for_user(p_auth_user_id);

  return
    coalesce(array_length(v_permissions, 1), 0) > 0
    and 'roles.edit' = any(v_permissions)
    and 'roles.assign' = any(v_permissions);
end;
$$;

alter function public.access_management_user_can_manage_access(uuid) owner to postgres;
revoke all on function public.access_management_user_can_manage_access(uuid) from public, anon;
grant execute on function public.access_management_user_can_manage_access(uuid) to authenticated;

create or replace function public.admin_access_assert_manage_access_survives()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (
    select 1
    from public.profiles p
    where coalesce(p.is_active, false) = true
      and public.access_management_user_can_manage_access(p.auth_user_id)
  ) then
    raise exception 'Access update would lock out all active access managers.';
  end if;
end;
$$;

alter function public.admin_access_assert_manage_access_survives() owner to postgres;
revoke all on function public.admin_access_assert_manage_access_survives() from public, anon;
grant execute on function public.admin_access_assert_manage_access_survives() to authenticated;

create or replace function public.admin_access_insert_audit_entries(p_entries jsonb)
returns void
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  v_user_id uuid := auth.uid();
  v_actor_name text;
  v_actor_email text;
  v_entry jsonb;
  v_action text;
  v_inserted_count integer := 0;
begin
  if v_user_id is null then
    raise exception 'Authentication is required.';
  end if;

  if p_entries is null or jsonb_typeof(p_entries) <> 'array' then
    raise exception 'At least one audit entry is required.';
  end if;

  select
    coalesce(
      nullif(trim(coalesce(u.raw_user_meta_data ->> 'full_name', u.raw_user_meta_data ->> 'name', '')), ''),
      split_part(coalesce(u.email, ''), '@', 1),
      'Staff account'
    ),
    u.email
  into v_actor_name, v_actor_email
  from auth.users u
  where u.id = v_user_id;

  for v_entry in
    select value
    from jsonb_array_elements(p_entries)
  loop
    v_action := nullif(btrim(coalesce(v_entry ->> 'action', '')), '');

    if v_action is null then
      continue;
    end if;

    insert into public.access_audit_log (
      actor_name,
      actor_email,
      target_name,
      target_email,
      target_role,
      action,
      permission_key,
      old_value,
      new_value
    )
    values (
      v_actor_name,
      v_actor_email,
      coalesce(nullif(btrim(coalesce(v_entry ->> 'target_name', '')), ''), 'Unknown target'),
      nullif(btrim(coalesce(v_entry ->> 'target_email', '')), ''),
      nullif(btrim(coalesce(v_entry ->> 'target_role', '')), ''),
      v_action,
      nullif(btrim(coalesce(v_entry ->> 'permission_key', '')), ''),
      nullif(v_entry ->> 'old_value', ''),
      nullif(v_entry ->> 'new_value', '')
    );

    v_inserted_count := v_inserted_count + 1;
  end loop;

  if v_inserted_count = 0 then
    raise exception 'At least one audit entry is required.';
  end if;
end;
$$;

alter function public.admin_access_insert_audit_entries(jsonb) owner to postgres;
revoke all on function public.admin_access_insert_audit_entries(jsonb) from public, anon;
grant execute on function public.admin_access_insert_audit_entries(jsonb) to authenticated;

create or replace function public.admin_access_upsert_role_atomic(
  p_key text,
  p_name text,
  p_description text,
  p_is_system boolean,
  p_permissions text[],
  p_interfaces text[],
  p_audit_entries jsonb default '[]'::jsonb
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_key text := lower(btrim(coalesce(p_key, '')));
  v_name text := nullif(btrim(coalesce(p_name, '')), '');
  v_existing_system boolean;
  v_reserved boolean := v_key in (
    'super_admin',
    'admin',
    'manager',
    'dispatcher',
    'cashier',
    'warehouse',
    'content_manager',
    'driver',
    'customer'
  );
begin
  if not public.current_user_can_manage_access('roles.edit') then
    raise exception 'Access denied. Missing roles.edit permission.';
  end if;

  lock table public.app_roles in share row exclusive mode;
  lock table public.profiles in share row exclusive mode;

  if v_key = '' or v_name is null then
    raise exception 'Role key and role name are required.';
  end if;

  select coalesce(r.is_system, false)
    into v_existing_system
  from public.app_roles r
  where lower(r.key) = v_key
  limit 1;

  if v_reserved and not coalesce(p_is_system, false) then
    raise exception 'Reserved role keys must remain system roles.';
  end if;

  if coalesce(v_existing_system, false) and not coalesce(p_is_system, false) then
    raise exception 'System roles cannot be converted to custom roles.';
  end if;

  if coalesce(p_is_system, false) and not v_reserved and v_existing_system is distinct from true then
    raise exception 'System role keys are restricted.';
  end if;

  insert into public.app_roles (
    key,
    name,
    description,
    is_system,
    permissions,
    interfaces,
    updated_at
  )
  values (
    v_key,
    v_name,
    p_description,
    coalesce(p_is_system, false),
    coalesce(p_permissions, '{}'::text[]),
    case
      when coalesce(array_length(p_interfaces, 1), 0) = 0 then '{admin}'::text[]
      else p_interfaces
    end,
    timezone('utc', now())
  )
  on conflict (key) do update
  set
    name = excluded.name,
    description = excluded.description,
    is_system = excluded.is_system,
    permissions = excluded.permissions,
    interfaces = excluded.interfaces,
    updated_at = excluded.updated_at;

  perform public.admin_access_assert_manage_access_survives();
  perform public.admin_access_insert_audit_entries(p_audit_entries);
end;
$$;

alter function public.admin_access_upsert_role_atomic(text, text, text, boolean, text[], text[], jsonb) owner to postgres;
revoke all on function public.admin_access_upsert_role_atomic(text, text, text, boolean, text[], text[], jsonb) from public, anon;
grant execute on function public.admin_access_upsert_role_atomic(text, text, text, boolean, text[], text[], jsonb) to authenticated;

create or replace function public.admin_access_delete_role_atomic(
  p_key text,
  p_audit_entries jsonb default '[]'::jsonb
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_key text := lower(btrim(coalesce(p_key, '')));
  v_is_system boolean;
begin
  if not public.current_user_can_manage_access('roles.edit') then
    raise exception 'Access denied. Missing roles.edit permission.';
  end if;

  lock table public.app_roles in share row exclusive mode;
  lock table public.profiles in share row exclusive mode;

  if v_key = '' then
    raise exception 'Role key is required.';
  end if;

  select coalesce(r.is_system, false)
    into v_is_system
  from public.app_roles r
  where lower(r.key) = v_key
  for update;

  if v_is_system is null then
    raise exception 'Role not found.';
  end if;

  if v_is_system or v_key in (
    'super_admin',
    'admin',
    'manager',
    'dispatcher',
    'cashier',
    'warehouse',
    'content_manager',
    'driver',
    'customer'
  ) then
    raise exception 'System roles cannot be deleted.';
  end if;

  if exists (
    select 1
    from public.profiles p
    where lower(coalesce(p.role, '')) = v_key
       or v_key = any(
         array(
           select lower(btrim(x))
           from unnest(coalesce(p.additional_roles, '{}'::text[])) x
           where btrim(coalesce(x, '')) <> ''
         )
       )
  ) then
    raise exception 'Remove this role from assigned users before deleting it.';
  end if;

  delete from public.app_roles r
  where lower(r.key) = v_key;

  perform public.admin_access_assert_manage_access_survives();
  perform public.admin_access_insert_audit_entries(p_audit_entries);
end;
$$;

alter function public.admin_access_delete_role_atomic(text, jsonb) owner to postgres;
revoke all on function public.admin_access_delete_role_atomic(text, jsonb) from public, anon;
grant execute on function public.admin_access_delete_role_atomic(text, jsonb) to authenticated;

create or replace function public.admin_access_upsert_user_access_atomic(
  p_auth_user_id uuid,
  p_driver_record_id uuid,
  p_primary_role text,
  p_additional_roles text[],
  p_permissions text[],
  p_denied_permissions text[],
  p_default_interface text,
  p_is_active boolean,
  p_route_driver_notes text,
  p_audit_entries jsonb default '[]'::jsonb
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_primary_role text := lower(btrim(coalesce(p_primary_role, 'driver')));
  v_default_interface text := lower(btrim(coalesce(p_default_interface, 'admin')));
  v_profile_id uuid;
begin
  if not public.current_user_can_manage_access('roles.assign') then
    raise exception 'Access denied. Missing roles.assign permission.';
  end if;

  lock table public.app_roles in share row exclusive mode;
  lock table public.profiles in share row exclusive mode;

  if p_auth_user_id is null and p_driver_record_id is null then
    raise exception 'The selected employee is not linked to a staff or auth record.';
  end if;

  if p_auth_user_id is not null then
    select p.id
      into v_profile_id
    from public.profiles p
    where p.auth_user_id = p_auth_user_id
    limit 1;

    if v_profile_id is null then
      insert into public.profiles (
        auth_user_id,
        role,
        additional_roles,
        default_interface,
        permissions,
        denied_permissions,
        is_active,
        updated_at
      )
      values (
        p_auth_user_id,
        v_primary_role,
        coalesce(p_additional_roles, '{}'::text[]),
        v_default_interface,
        coalesce(p_permissions, '{}'::text[]),
        coalesce(p_denied_permissions, '{}'::text[]),
        coalesce(p_is_active, true),
        timezone('utc', now())
      );
    else
      update public.profiles
      set
        role = v_primary_role,
        additional_roles = coalesce(p_additional_roles, '{}'::text[]),
        default_interface = v_default_interface,
        permissions = coalesce(p_permissions, '{}'::text[]),
        denied_permissions = coalesce(p_denied_permissions, '{}'::text[]),
        is_active = coalesce(p_is_active, true),
        updated_at = timezone('utc', now())
      where id = v_profile_id;
    end if;
  end if;

  if p_driver_record_id is not null then
    begin
      update public.route_drivers
      set
        notes = coalesce(p_route_driver_notes, notes),
        updated_at = timezone('utc', now())
      where id = p_driver_record_id;
    exception
      when undefined_column then
        update public.route_drivers
        set
          notes = coalesce(p_route_driver_notes, notes)
        where id = p_driver_record_id;
    end;
  end if;

  perform public.admin_access_assert_manage_access_survives();
  perform public.admin_access_insert_audit_entries(p_audit_entries);
end;
$$;

alter function public.admin_access_upsert_user_access_atomic(uuid, uuid, text, text[], text[], text[], text, boolean, text, jsonb) owner to postgres;
revoke all on function public.admin_access_upsert_user_access_atomic(uuid, uuid, text, text[], text[], text[], text, boolean, text, jsonb) from public, anon;
grant execute on function public.admin_access_upsert_user_access_atomic(uuid, uuid, text, text[], text[], text[], text, boolean, text, jsonb) to authenticated;

notify pgrst, 'reload schema';

commit;
