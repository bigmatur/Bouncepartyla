-- MOD-002 | REVIEW CANDIDATE
-- Additive schema only. Apply to a disposable/staging database after approval.
-- No changes to existing booking rows, pricing, Stripe, inventory, marker_color,
-- Storage bucket policies, or existing table grants/RLS.
-- Reserve migration number 200; check release-wide numbering before deployment.

begin;
set local lock_timeout = '5s';

-- Icons are non-sensitive catalog assets. The uploader will validate bytes,
-- dimensions and size, and generate immutable object keys under booking-icons/.
-- The existing catalog-images bucket is intended; its write policies are
-- reviewed separately before enabling upload. SVG is deferred until sanitized.
create table public.icon_library (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  storage_path text not null unique,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint icon_library_name_check
    check (char_length(btrim(name)) between 1 and 120),
  constraint icon_library_storage_path_check
    check (
      storage_path ~
        '^booking-icons/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|webp)$'
    )
);

alter table public.icon_library enable row level security;
revoke all on table public.icon_library
  from public, anon, authenticated, service_role;
grant select, insert, update, delete on table public.icon_library
  to authenticated;
grant select on table public.icon_library to service_role;

-- Read metadata includes archived icons so assigned images do not disappear
-- from orders after an administrator archives an icon. No client data here.
create policy icon_library_select_authenticated
  on public.icon_library for select to authenticated using (true);
create policy icon_library_insert_catalog_create
  on public.icon_library for insert to authenticated
  with check (public.current_user_has_app_permission('catalog.create'));
create policy icon_library_update_catalog_edit
  on public.icon_library for update to authenticated
  using (public.current_user_has_app_permission('catalog.edit'))
  with check (public.current_user_has_app_permission('catalog.edit'));
create policy icon_library_delete_catalog_delete
  on public.icon_library for delete to authenticated
  using (public.current_user_has_app_permission('catalog.delete'));

-- A NULL icon reference means no marker. The existing option image is separate.
-- The 1,000 character limit is a hard safety cap; option-specific requirements
-- will be validated by the booking write paths before enabling customer input.
alter table public.modifier_group_options
  add column marker_icon_id uuid
    references public.icon_library(id) on delete restrict,
  add column custom_text_enabled boolean not null default false,
  add column custom_text_required boolean not null default false,
  add column custom_text_label text,
  add column custom_text_placeholder text,
  add column custom_text_max_length integer not null default 250,
  add constraint modifier_group_options_custom_text_required_check
    check (not custom_text_required or custom_text_enabled),
  add constraint modifier_group_options_custom_text_max_length_check
    check (custom_text_max_length between 1 and 1000),
  add constraint modifier_group_options_custom_text_label_check
    check (custom_text_label is null or
      char_length(btrim(custom_text_label)) between 1 and 120),
  add constraint modifier_group_options_custom_text_placeholder_check
    check (custom_text_placeholder is null or
      char_length(btrim(custom_text_placeholder)) between 1 and 250);

create index idx_modifier_group_options_marker_icon_id
  on public.modifier_group_options(marker_icon_id)
  where marker_icon_id is not null;

-- Store the response on the actual selected option/booking item, NOT on the
-- catalog option or a price snapshot. Existing notes remain untouched.
alter table public.booking_modifiers
  add column custom_text text,
  add constraint booking_modifiers_custom_text_length_check
    check (custom_text is null or char_length(custom_text) <= 1000);

-- Optional system mappings, derived from the CURRENT booking's venue_type
-- or generator_required. No icon arrays or cached markers on bookings.
create table public.booking_icon_rules (
  id uuid primary key default gen_random_uuid(),
  venue_type public.venue_type,
  generator_required boolean not null default false,
  icon_id uuid not null references public.icon_library(id) on delete restrict,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint booking_icon_rules_exactly_one_source_check
    check ((venue_type is not null) <> generator_required),
  constraint booking_icon_rules_venue_type_key unique (venue_type)
);

create unique index booking_icon_rules_single_generator_idx
  on public.booking_icon_rules(generator_required)
  where generator_required;
create index idx_booking_icon_rules_icon_id
  on public.booking_icon_rules(icon_id);

alter table public.booking_icon_rules enable row level security;
revoke all on table public.booking_icon_rules
  from public, anon, authenticated, service_role;
grant select, insert, update, delete on table public.booking_icon_rules
  to authenticated;
grant select on table public.booking_icon_rules to service_role;

create policy booking_icon_rules_select_authenticated
  on public.booking_icon_rules for select to authenticated using (true);
create policy booking_icon_rules_insert_catalog_create
  on public.booking_icon_rules for insert to authenticated
  with check (public.current_user_has_app_permission('catalog.create'));
create policy booking_icon_rules_update_catalog_edit
  on public.booking_icon_rules for update to authenticated
  using (public.current_user_has_app_permission('catalog.edit'))
  with check (public.current_user_has_app_permission('catalog.edit'));
create policy booking_icon_rules_delete_catalog_delete
  on public.booking_icon_rules for delete to authenticated
  using (public.current_user_has_app_permission('catalog.delete'));

comment on table public.icon_library is
  'MOD-002: reusable non-sensitive operational icon metadata; archive referenced items.';
comment on column public.booking_modifiers.custom_text is
  'MOD-002: customer text for this specific selected option; preserve through booking edits.';
comment on table public.booking_icon_rules is
  'MOD-002: optional current venue_type or generator_required icon mappings; no booking cache.';

commit;
