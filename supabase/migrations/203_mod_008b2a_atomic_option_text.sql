-- Text-only save. Do not use this RPC for structural booking edits.
begin;

-- The audited staging setup had RLS enabled and no user triggers on modifiers.
-- Fail closed if the deployment differs; investigate rather than widening access.
do $guard$
begin
  if (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname in ('bookings','booking_items','booking_modifiers')
      and c.relrowsecurity) <> 3 then
    raise exception 'Expected booking RLS prerequisites';
  end if;
  if (select count(*) from pg_attribute a where not a.attisdropped and
      ((a.attrelid = 'public.booking_modifiers'::regclass and a.attname = 'custom_text') or
       (a.attrelid = 'public.modifier_group_options'::regclass and a.attname in
        ('custom_text_enabled','custom_text_required','custom_text_max_length')))) <> 4 then
    raise exception 'Expected migration 200 custom text columns';
  end if;
  if exists (select 1 from pg_trigger t
      where t.tgrelid = 'public.booking_modifiers'::regclass and not t.tgisinternal) then
    raise exception 'Unexpected booking_modifiers triggers; review text-only side effects';
  end if;
end;
$guard$;

create function public.admin_update_booking_option_texts(
  p_booking_id uuid,
  p_changes jsonb
)
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_change jsonb;
  v_row public.booking_modifiers%rowtype;
  v_settings record;
  v_new text;
  v_count integer := 0;
  v_seen uuid[] := array[]::uuid[];
  v_id uuid;
begin
  if auth.uid() is null
    or not coalesce(public.current_user_has_app_permission('bookings.view'), false)
    or not coalesce(public.current_user_has_app_permission('bookings.edit'), false)
    or not exists (
      select 1 from public.current_user_permission_context() c
      where c.auth_user_id = auth.uid() and c.is_active
        and c.role_key not in ('', 'customer')
    )
  then raise exception 'Booking edit permission required' using errcode = '42501';
  end if;

  if p_booking_id is null or jsonb_typeof(p_changes) is distinct from 'array'
    then raise exception 'Invalid option text request' using errcode = '22023';
  end if;
  if jsonb_array_length(p_changes) > 200 or octet_length(p_changes::text) > 2000000
    then raise exception 'Too many option text changes' using errcode = '22023';
  end if;

  -- RLS applies: no privileged client or SECURITY DEFINER bypass.
  perform 1 from public.bookings b where b.id = p_booking_id for update;
  if not found then raise exception 'Booking unavailable' using errcode = '42501'; end if;

  -- Stable order avoids inconsistent modifier lock ordering between text editors.
  for v_change in
    select value from jsonb_array_elements(p_changes) order by value->>'id'
  loop
    if jsonb_typeof(v_change) is distinct from 'object'
      or jsonb_typeof(v_change->'id') is distinct from 'string'
      or jsonb_typeof(v_change->'item_id') is distinct from 'string'
      or jsonb_typeof(v_change->'group_id') is distinct from 'string'
      or jsonb_typeof(v_change->'option_id') is distinct from 'string'
      or coalesce(jsonb_typeof(v_change->'expected_text'), '') not in ('string', 'null')
      or jsonb_typeof(v_change->'text') is distinct from 'string'
      then raise exception 'Invalid option text change' using errcode = '22023';
    end if;
    v_id := (v_change->>'id')::uuid;
    if v_id = any(v_seen) then
      raise exception 'Duplicate option text change' using errcode = '22023';
    end if;
    v_seen := array_append(v_seen, v_id);

    select m.* into v_row from public.booking_modifiers m
      where m.id = v_id and m.booking_id = p_booking_id
      for update;
    if not found then raise exception 'Booking option unavailable' using errcode = '42501'; end if;
    if v_row.booking_item_id is distinct from (v_change->>'item_id')::uuid
      or v_row.modifier_group_id is distinct from (v_change->>'group_id')::uuid
      or v_row.modifier_group_option_id is distinct from (v_change->>'option_id')::uuid
      or v_row.custom_text is distinct from (v_change->>'expected_text')
      then raise exception 'Booking option changed; reload the editor' using errcode = '40001';
    end if;

    perform 1 from public.booking_items i
      where i.id = v_row.booking_item_id and i.booking_id = p_booking_id for share;
    if not found then raise exception 'Booking item unavailable' using errcode = '42501'; end if;

    v_new := v_change->>'text';
    if char_length(v_new) > 2000 then
      raise exception 'Invalid option text length' using errcode = '22023';
    end if;
    -- Preserve unchanged historical text even if the catalog rules have changed.
    if v_new = coalesce(v_row.custom_text, '') then continue; end if;

    select o.custom_text_enabled, o.custom_text_required, o.custom_text_max_length
      into v_settings from public.modifier_group_options o
      where o.id = v_row.modifier_group_option_id
        and o.modifier_group_id = v_row.modifier_group_id
        and o.active = true;
    if not found or v_settings.custom_text_enabled is distinct from true then
      raise exception 'Option text is no longer editable' using errcode = '22023';
    end if;
    -- Match ECMAScript trim (including NBSP, Unicode spaces and BOM).
    v_new := btrim(v_new, E'\t\n\r' || chr(11) || chr(12) || ' ' ||
      chr(160) || chr(5760) || chr(8192) || chr(8193) || chr(8194) ||
      chr(8195) || chr(8196) || chr(8197) || chr(8198) || chr(8199) ||
      chr(8200) || chr(8201) || chr(8202) || chr(8232) || chr(8233) ||
      chr(8239) || chr(8287) || chr(12288) || chr(65279));
    if (v_settings.custom_text_required and v_new = '')
      or v_settings.custom_text_max_length is null
      or char_length(v_new) > least(1000, v_settings.custom_text_max_length)
      or translate(v_new, E'\t\n\r', '') ~ '[[:cntrl:]]'
      then raise exception 'Option text does not meet current rules' using errcode = '22023';
    end if;

    if nullif(v_new, '') is not distinct from v_row.custom_text then continue; end if;
    update public.booking_modifiers
      set custom_text = nullif(v_new, '')
      where id = v_id and booking_id = p_booking_id;
    if not found then raise exception 'Booking option update denied' using errcode = '42501'; end if;
    v_count := v_count + 1;
  end loop;

  -- An exception rolls back the entire RPC, including previously updated rows.
  return v_count;
end;
$$;

revoke all on function public.admin_update_booking_option_texts(uuid, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.admin_update_booking_option_texts(uuid, jsonb) to authenticated;
notify pgrst, 'reload schema';

commit;
