-- REVIEW ONLY. Do not apply without explicit approval.
--
-- Purpose:
-- Establish canonical DB helper functions that evaluate effective app permissions
-- from the same DB sources used by /admin/access:
-- - profiles.role
-- - profiles.additional_roles
-- - profiles.permissions (explicit grants)
-- - profiles.denied_permissions (explicit denies)
-- - app_roles.permissions (system/custom role permissions)
--
-- Compatibility:
-- - No table/column mutation.
-- - Safe to apply before policy hardening migrations.
-- - Service-role sessions always pass permission checks.
--
-- Rollback:
-- - Drop functions created in this migration.

begin;

-- ---------------------------------------------------------------------------
-- Preconditions (fail closed)
-- ---------------------------------------------------------------------------
do $$
begin
  if to_regclass('public.app_roles') is null then
    raise exception 'Missing prerequisite: public.app_roles. Apply 016_access_roles_and_audit.sql before 153.';
  end if;

  if not exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'profiles'
      and column_name = 'additional_roles'
  ) then
    raise exception 'Missing prerequisite: public.profiles.additional_roles. Apply 016_access_roles_and_audit.sql before 153.';
  end if;

  if not exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'profiles'
      and column_name = 'permissions'
  ) then
    raise exception 'Missing prerequisite: public.profiles.permissions. Apply 014_unified_access_control.sql before 153.';
  end if;

  if not exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'profiles'
      and column_name = 'denied_permissions'
  ) then
    raise exception 'Missing prerequisite: public.profiles.denied_permissions. Apply 014_unified_access_control.sql before 153.';
  end if;
end;
$$;

create or replace function public.current_user_permission_context()
returns table (
  auth_user_id uuid,
  role_key text,
  additional_roles text[],
  explicit_permissions text[],
  denied_permissions text[],
  is_active boolean
)
language sql
stable
security definer
set search_path = public
as $$
  select
    p.auth_user_id,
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
  from public.profiles p
  where p.auth_user_id = auth.uid()
  limit 1;
$$;

revoke all on function public.current_user_permission_context() from public, anon;
grant execute on function public.current_user_permission_context() to authenticated;

create or replace function public.current_user_effective_permissions()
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
  v_jwt_role text := coalesce(current_setting('request.jwt.claim.role', true), '');
begin
  if v_jwt_role = 'service_role' then
    return array['*'];
  end if;

  if auth.uid() is null then
    return '{}'::text[];
  end if;

  select *
    into v_ctx
  from public.current_user_permission_context();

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

revoke all on function public.current_user_effective_permissions() from public, anon;
grant execute on function public.current_user_effective_permissions() to authenticated;

create or replace function public.current_user_has_app_permission(
  p_permission text
)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_permission text := lower(btrim(coalesce(p_permission, '')));
  v_permissions text[];
  v_jwt_role text := coalesce(current_setting('request.jwt.claim.role', true), '');
begin
  if v_jwt_role = 'service_role' then
    return true;
  end if;

  if v_permission = '' or auth.uid() is null then
    return false;
  end if;

  v_permissions := public.current_user_effective_permissions();
  return v_permission = any(v_permissions);
end;
$$;

revoke all on function public.current_user_has_app_permission(text) from public, anon;
grant execute on function public.current_user_has_app_permission(text) to authenticated;

notify pgrst, 'reload schema';

commit;
