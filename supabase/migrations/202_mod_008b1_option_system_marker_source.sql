-- Additive visual-only classification. Do not backfill from unreliable booking flags.
-- Check release-wide migration numbering before applying to staging.
begin;
set local lock_timeout = '5s';

alter table public.modifier_group_options
  add column system_marker_source text,
  add constraint modifier_group_options_system_marker_source_check
    check (system_marker_source is null or system_marker_source in
      ('backyard', 'park', 'indoor_venue', 'school', 'church', 'other', 'generator'));

comment on column public.modifier_group_options.system_marker_source is
  'Explicit visual system-marker source. No effect on booking venue, approval, pricing, generator requirements or inventory. NULL means no system marker.';

commit;
