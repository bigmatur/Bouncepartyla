-- Align profiles.role with the extensible app_roles catalog.
-- The previous hard-coded CHECK rejected manager, warehouse,
-- content_manager and every custom role created in Access Management.

begin;

set local role postgres;

alter table public.profiles
  drop constraint if exists profiles_role_check;

alter table public.profiles
  add constraint profiles_role_check
  check (
    role is null
    or (
      char_length(role) between 1 and 64
      and role = lower(role)
      and role ~ '^[a-z0-9_-]+$'
    )
  ) not valid;

alter table public.profiles
  validate constraint profiles_role_check;

notify pgrst, 'reload schema';

commit;
