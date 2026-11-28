-- Fix profile access-field guard trigger to evaluate caller identity, not function owner.
-- Forward-only migration.

begin;

set local role postgres;

create or replace function public.block_direct_profile_access_field_changes()
returns trigger
language plpgsql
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

notify pgrst, 'reload schema';

commit;
