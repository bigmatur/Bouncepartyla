-- FIN-FIX-008C.1: reconcile active delivery balances and serialize this RPC.
-- No historical backfill or uniqueness constraint is performed.
do $$
begin
  if to_regprocedure('public.sync_booking_route_stops_after_external_payment(uuid)') is null then
    raise exception 'FIN-FIX-008C.1 requires the existing route synchronization function';
  end if;
end;
$$;

create or replace function public.sync_booking_route_stops_after_external_payment(
  p_booking_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_booking public.bookings%rowtype;
  v_customer_name text := '';
  v_customer_phone text := '';
  v_items_summary text := '';
  v_now timestamptz := now();
begin
  select b.* into v_booking
  from public.bookings b
  where b.id = p_booking_id
  for update;

  if not found then
    return jsonb_build_object('success', false, 'status', 'booking_not_found');
  end if;

  if v_booking.status::text not in ('booked', 'confirmed', 'inventory_reserved') then
    return jsonb_build_object('success', false, 'status', 'booking_not_finalized');
  end if;

  select coalesce(c.full_name, ''), coalesce(c.phone, '')
  into v_customer_name, v_customer_phone
  from public.customers c
  where c.id = v_booking.customer_id;

  select coalesce(string_agg(
    coalesce(p.name, 'Product') || ' x ' || greatest(coalesce(bi.quantity, 1), 1)::text,
    E'\n'
    order by bi.created_at
  ), '')
  into v_items_summary
  from public.booking_items bi
  left join public.products p on p.id = bi.product_id
  where bi.booking_id = p_booking_id;

  begin
    update public.route_stops rs
    set balance_due = greatest(coalesce(v_booking.balance_due, 0), 0)
    where rs.booking_id = p_booking_id
      and rs.stop_type::text = 'delivery'
      and rs.status::text in ('scheduled', 'on_the_way', 'arrived')
      and rs.balance_due is distinct from
        greatest(coalesce(v_booking.balance_due, 0), 0);

    -- Preserve the original creation guard: inventory_reserved only syncs
    -- existing eligible delivery stops and never creates either stop type.
    if v_booking.status::text = 'inventory_reserved' then
      return jsonb_build_object('success', true, 'status', 'synced', 'booking_id', p_booking_id);
    end if;

    if not exists (
      select 1 from public.route_stops rs
      where rs.booking_id = p_booking_id
        and rs.stop_type::text = 'delivery'
        and coalesce(rs.status::text, '') not in ('cancelled', 'failed')
    ) then
      insert into public.route_stops (
        booking_id, stop_date, stop_type, status,
        customer_name, customer_phone,
        address, city, state, zip,
        scheduled_start_time, scheduled_end_time,
        driver_name, truck_name,
        items_summary, setup_notes,
        balance_due, sort_order, updated_at
      ) values (
        p_booking_id,
        coalesce(v_booking.delivery_date, v_booking.event_date),
        'delivery', 'scheduled',
        nullif(v_customer_name, ''), nullif(v_customer_phone, ''),
        v_booking.setup_address, v_booking.setup_city,
        coalesce(v_booking.setup_state, 'CA'), v_booking.setup_zip,
        coalesce(v_booking.delivery_window_start::time, v_booking.event_start_time),
        coalesce(v_booking.delivery_window_end::time, v_booking.event_start_time),
        null, null,
        nullif(v_items_summary, ''),
        case when v_booking.event_start_time is not null
          then 'Event starts at ' || v_booking.event_start_time::text || '. Setup should be completed before start time.'
          else null end,
        greatest(coalesce(v_booking.balance_due, 0), 0),
        100, v_now
      );
    end if;

    if not exists (
      select 1 from public.route_stops rs
      where rs.booking_id = p_booking_id
        and rs.stop_type::text = 'pickup'
        and coalesce(rs.status::text, '') not in ('cancelled', 'failed')
    ) then
      insert into public.route_stops (
        booking_id, stop_date, stop_type, status,
        customer_name, customer_phone,
        address, city, state, zip,
        scheduled_start_time, scheduled_end_time,
        driver_name, truck_name,
        items_summary, pickup_notes,
        balance_due, sort_order, updated_at
      ) values (
        p_booking_id,
        coalesce(v_booking.pickup_date, v_booking.event_date),
        'pickup', 'scheduled',
        nullif(v_customer_name, ''), nullif(v_customer_phone, ''),
        v_booking.setup_address, v_booking.setup_city,
        coalesce(v_booking.setup_state, 'CA'), v_booking.setup_zip,
        coalesce(v_booking.pickup_window_start::time, v_booking.event_end_time),
        coalesce(v_booking.pickup_window_end::time, v_booking.event_end_time),
        null, null,
        nullif(v_items_summary, ''),
        case when v_booking.event_end_time is not null
          then 'Event ends at ' || v_booking.event_end_time::text || '. Pickup can be scheduled after event end.'
          else null end,
        0, 200, v_now
      );
    end if;

    return jsonb_build_object('success', true, 'status', 'synced', 'booking_id', p_booking_id);
  exception when others then
    return jsonb_build_object(
      'success', false,
      'status', 'route_sync_failed',
      'booking_id', p_booking_id,
      'error', sqlerrm
    );
  end;
end;
$$;