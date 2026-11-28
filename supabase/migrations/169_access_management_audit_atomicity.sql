-- Access Management: secure audit logging and atomic mutation RPCs.
-- Forward-only migration.

begin;

set local role postgres;

create or replace function public.current_user_can_manage_access(p_permission text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.profiles p
    where p.auth_user_id = auth.uid()
      and coalesce(p.is_active, false) = true
      and public.current_user_has_app_permission(p_permission)
  );
$$;

alter function public.current_user_can_manage_access(text) owner to postgres;
revoke all on function public.current_user_can_manage_access(text) from public, anon;
grant execute on function public.current_user_can_manage_access(text) to authenticated;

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
begin
  if v_user_id is null then
    raise exception 'Authentication is required.';
  end if;

  if p_entries is null or jsonb_typeof(p_entries) <> 'array' then
    return;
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
  end loop;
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

  perform public.admin_access_insert_audit_entries(p_audit_entries);
end;
$$;

alter function public.admin_access_upsert_user_access_atomic(uuid, uuid, text, text[], text[], text[], text, boolean, text, jsonb) owner to postgres;
revoke all on function public.admin_access_upsert_user_access_atomic(uuid, uuid, text, text[], text[], text[], text, boolean, text, jsonb) from public, anon;
grant execute on function public.admin_access_upsert_user_access_atomic(uuid, uuid, text, text[], text[], text[], text, boolean, text, jsonb) to authenticated;

alter table if exists public.access_audit_log enable row level security;

drop policy if exists access_audit_log_select_staff_manage on public.access_audit_log;
create policy access_audit_log_select_staff_manage
on public.access_audit_log
for select
to authenticated
using (
  public.current_user_has_app_permission('roles.view')
  or public.current_user_has_app_permission('roles.edit')
  or public.current_user_has_app_permission('roles.assign')
);

revoke all on table public.access_audit_log from public, anon, authenticated;
grant select on table public.access_audit_log to authenticated;

notify pgrst, 'reload schema';

commit;
