begin;

alter table public.bookings
  add column if not exists admin_stripe_checkout_pending boolean not null default false,
  add column if not exists admin_stripe_requested_status public.booking_status,
  add column if not exists admin_stripe_expected_amount numeric(12,2),
  add column if not exists admin_stripe_expected_tip numeric(12,2);

create index if not exists idx_bookings_admin_stripe_pending
  on public.bookings(id)
  where admin_stripe_checkout_pending = true;

create or replace function public.queue_notification_after_contract_signed()
returns trigger
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_new text := lower(coalesce(new.status::text, $$$$));
  v_old text := case when tg_op = $$UPDATE$$ then lower(coalesce(old.status::text, $$$$)) else $$$$ end;
  v_deposit_amount numeric := 0;
  v_paid numeric := 0;
  v_booking_found boolean := false;
begin
  if v_new = $$signed$$ and v_old <> $$signed$$ then
    if exists (
      select 1 from public.bookings b
      where b.id = new.booking_id
        and b.admin_stripe_checkout_pending = true
    ) then
      return new;
    end if;

    select coalesce(b.deposit_amount, 0)
      into v_deposit_amount
    from public.bookings b
    where b.id = new.booking_id;

    v_booking_found := found;

    if v_booking_found and v_deposit_amount > 0 then
      select coalesce(sum(greatest(coalesce(p.amount,0)-coalesce(p.tip_amount,0),0)),0)
        into v_paid
      from public.payments p
      where p.booking_id = new.booking_id
        and lower(coalesce(p.status::text, $$$$)) in ($$paid$$,$$completed$$,$$succeeded$$);
    end if;

    if v_booking_found and (v_deposit_amount <= 0 or v_paid >= v_deposit_amount) then
      perform public.enqueue_customer_booking_notification(
        $$contract_signed$$, new.booking_id, new.id::text,
        jsonb_build_object($$contract_id$$, new.id)
      );
    end if;
  end if;
  return new;
end;
$function$;

create or replace function public.should_create_reservation_checklist(p_booking_id uuid)
returns boolean
language sql
security definer
set search_path = public
as $$
  select not exists (
    select 1 from public.bookings
    where id = p_booking_id
      and admin_stripe_checkout_pending = true
  );
$$;

drop trigger if exists trg_create_checklist_item_from_inventory_reservation on public.inventory_reservations;

create trigger trg_create_checklist_item_from_inventory_reservation
  after insert on public.inventory_reservations
  for each row
  when (public.should_create_reservation_checklist(new.booking_id))
  execute function public.create_checklist_item_from_inventory_reservation();

drop trigger if exists trg_create_checklist_item_from_booking_item on public.booking_items;

create trigger trg_create_checklist_item_from_booking_item
  after insert on public.booking_items
  for each row
  when (public.should_create_reservation_checklist(new.booking_id))
  execute function public.create_checklist_item_from_booking_item();

create or replace function public.guard_admin_initial_stripe_booking()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
begin
  if auth.role() = 'service_role' and current_user in ('service_role', 'postgres') then
    if tg_op = 'DELETE' then
      return old;
    end if;
    return new;
  end if;
  if tg_op = 'DELETE' then
    if old.admin_stripe_checkout_pending = true then
      raise exception 'Cannot delete pending admin Stripe booking' using errcode = '42501';
    end if;
    return old;
  end if;
  if tg_op = 'INSERT' then
    if new.admin_stripe_checkout_pending is distinct from false
       or new.admin_stripe_requested_status is not null
       or new.admin_stripe_expected_amount is not null
       or new.admin_stripe_expected_tip is not null then
      raise exception 'Unauthorized admin Stripe checkout fields' using errcode = '42501';
    end if;
    return new;
  end if;
  if new.admin_stripe_checkout_pending is distinct from old.admin_stripe_checkout_pending
     or new.admin_stripe_requested_status is distinct from old.admin_stripe_requested_status
     or new.admin_stripe_expected_amount is distinct from old.admin_stripe_expected_amount
     or new.admin_stripe_expected_tip is distinct from old.admin_stripe_expected_tip then
    raise exception 'Unauthorized admin Stripe checkout modification' using errcode = '42501';
  end if;
  if old.admin_stripe_checkout_pending = true then
    if (to_jsonb(new) - 'updated_at') is distinct from (to_jsonb(old) - 'updated_at') then
      raise exception 'Admin Stripe checkout is pending' using errcode = '42501';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_guard_admin_initial_stripe_booking on public.bookings;
create trigger trg_guard_admin_initial_stripe_booking
before insert or update or delete on public.bookings
for each row
execute function public.guard_admin_initial_stripe_booking();

alter table public.booking_checkout_attempts
  add column if not exists admin_stripe_retry_verified_at timestamptz;

CREATE OR REPLACE FUNCTION public.acquire_booking_temporary_inventory_hold(p_booking_id uuid, p_attempt_kind text DEFAULT 'admin_initial_hold'::text, p_hold_minutes integer DEFAULT 60, p_require_active_completion_session boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_booking public.bookings%rowtype;
  v_hold_expires_at timestamptz;
  v_now timestamptz := now();
  v_attempt_id uuid := gen_random_uuid();
  v_authorized boolean := false;
  v_requires_customer_flow boolean := false;
  v_replace_attempt_ids uuid[];
  v_item_ids uuid[];
  v_requirement record;
  v_units_exist boolean;
  v_baseline numeric(12,2);
  v_used numeric(12,2);
  v_planned numeric(12,2);
  v_missing jsonb := '[]'::jsonb;
  v_unit_id uuid;
  v_int_quantity integer;
  v_reuse_attempt public.booking_checkout_attempts%rowtype;
  v_blocking_stripe_attempt public.booking_checkout_attempts%rowtype;
begin
  if p_booking_id is null then
    return jsonb_build_object('status', 'booking_not_found');
  end if;

  if p_attempt_kind not in ('admin_initial_hold', 'customer_temporary_deposit') then
    return jsonb_build_object('status', 'invalid_attempt_kind');
  end if;

  if p_hold_minutes is null or p_hold_minutes <= 0 then
    return jsonb_build_object('status', 'invalid_hold_duration');
  end if;

  select *
  into v_booking
  from public.bookings b
  where b.id = p_booking_id
  for update;

  if not found then
    return jsonb_build_object('status', 'booking_not_found');
  end if;

  v_requires_customer_flow := p_attempt_kind = 'customer_temporary_deposit';

  if v_booking.admin_stripe_checkout_pending then
    if auth.role() is distinct from 'service_role' or p_attempt_kind is distinct from 'admin_initial_hold' or v_booking.booking_source is distinct from 'admin' then
      return jsonb_build_object('status', 'forbidden');
    end if;
    v_authorized := true;
  elsif v_requires_customer_flow then
    v_authorized := public.current_user_owns_booking(p_booking_id);

    if not v_authorized then
      return jsonb_build_object('status', 'forbidden');
    end if;

    if p_require_active_completion_session and not public.current_user_has_active_completion_session(p_booking_id) then
      return jsonb_build_object('status', 'completion_session_invalid');
    end if;
  else
    v_authorized := public.current_user_can_create_bookings();

    if not v_authorized then
      return jsonb_build_object('status', 'forbidden');
    end if;
  end if;

  if coalesce(v_booking.status::text, '') <> 'pending_deposit' then
    return jsonb_build_object(
      'status', 'booking_not_pending_deposit',
      'booking_status', coalesce(v_booking.status::text, '')
    );
  end if;

  select array_agg(distinct bir.inventory_item_id order by bir.inventory_item_id)
  into v_item_ids
  from public.booking_inventory_requirements bir
  where bir.booking_id = p_booking_id;

  if v_item_ids is null or array_length(v_item_ids, 1) is null then
    return jsonb_build_object('status', 'requirements_missing');
  end if;

  perform 1
  from public.inventory_items ii
  where ii.id = any(v_item_ids)
  order by ii.id
  for update;

  perform public.cleanup_expired_temporary_inventory_holds(v_item_ids, null);

  select a.*
  into v_reuse_attempt
  from public.booking_checkout_attempts a
  where a.booking_id = p_booking_id
    and a.state in ('holding', 'stripe_bound')
    and a.hold_expires_at > now()
    and not exists (
      select 1
      from public.booking_inventory_requirements bir
      where bir.booking_id = p_booking_id
        and coalesce(
          (
            select sum(greatest(coalesce(ir.quantity, 0), 1))
            from public.inventory_reservations ir
            where ir.hold_attempt_id = a.id
              and ir.booking_item_id = bir.booking_item_id
              and ir.inventory_item_id = bir.inventory_item_id
              and ir.hold_requirement_key = bir.requirement_key
              and ir.status = 'reserved'
              and ir.hold_expires_at > now()
              and tstzrange(ir.reserved_from, ir.reserved_until, '[)')
                  && tstzrange(bir.reserved_from, bir.reserved_until, '[)')
          ),
          0
        ) < bir.quantity
    )
  order by a.created_at desc
  limit 1
  for update;

  if found then
    if v_reuse_attempt.state = 'holding' and not v_booking.admin_stripe_checkout_pending then
      v_hold_expires_at := greatest(
        v_reuse_attempt.hold_expires_at,
        now() + make_interval(mins => p_hold_minutes)
      );

      update public.booking_checkout_attempts
      set attempt_kind = case
            when p_attempt_kind = 'customer_temporary_deposit'
              then 'customer_temporary_deposit'
            else attempt_kind
          end,
          hold_expires_at = v_hold_expires_at,
          updated_at = now()
      where id = v_reuse_attempt.id;

      update public.inventory_reservations ir
      set hold_expires_at = v_hold_expires_at,
          updated_at = now()
      where ir.hold_attempt_id = v_reuse_attempt.id
        and ir.status = 'reserved'
        and ir.hold_requirement_key is not null
        and coalesce(ir.hold_expires_at, '-infinity'::timestamptz) < v_hold_expires_at;
    else
      v_hold_expires_at := v_reuse_attempt.hold_expires_at;
    end if;

    return jsonb_build_object(
      'status', 'ok',
      'attempt_id', v_reuse_attempt.id,
      'hold_expires_at', v_hold_expires_at,
      'reused', true,
      'stripe_checkout_session_id', v_reuse_attempt.stripe_checkout_session_id
    );
  end if;

  select a.*
  into v_blocking_stripe_attempt
  from public.booking_checkout_attempts a
  where a.booking_id = p_booking_id
    and a.state = 'stripe_bound'
    and a.hold_expires_at > now()
  order by a.created_at desc
  limit 1
  for update;

  if found then
    return jsonb_build_object(
      'status', 'stripe_attempt_active',
      'attempt_id', v_blocking_stripe_attempt.id,
      'stripe_checkout_session_id', v_blocking_stripe_attempt.stripe_checkout_session_id,
      'hold_expires_at', v_blocking_stripe_attempt.hold_expires_at
    );
  end if;

  if v_booking.admin_stripe_checkout_pending then
    if exists (select 1 from public.payments p where p.booking_id = p_booking_id) or exists (select 1 from public.inventory_reservations ir where ir.booking_id = p_booking_id and ir.status = 'reserved') then
      return jsonb_build_object('status', 'admin_stripe_reconciliation_required');
    end if;
    if exists (select 1 from public.booking_checkout_attempts a where a.booking_id = p_booking_id and (a.attempt_kind is distinct from 'admin_initial_hold' or a.admin_stripe_retry_verified_at is null or a.stripe_checkout_session_id is null or a.state not in ('released', 'expired'))) then
      return jsonb_build_object('status', 'admin_stripe_reconciliation_required');
    end if;
  end if;

  select array_agg(a.id)
  into v_replace_attempt_ids
  from public.booking_checkout_attempts a
  where a.booking_id = p_booking_id
    and a.state = 'holding'
    and a.hold_expires_at > now();

  create temporary table if not exists pg_temp.tmp_hold_allocations (
    booking_item_id uuid not null,
    inventory_item_id uuid not null,
    inventory_unit_id uuid,
    quantity numeric(12,2) not null,
    reserved_from timestamptz not null,
    reserved_until timestamptz not null,
    requirement_key text not null,
    inventory_behavior text not null
  ) on commit drop;

  truncate table pg_temp.tmp_hold_allocations;

  for v_requirement in
    select
      bir.booking_item_id,
      bir.inventory_item_id,
      bir.quantity,
      bir.reserved_from,
      bir.reserved_until,
      bir.requirement_key,
      bir.inventory_behavior
    from public.booking_inventory_requirements bir
    where bir.booking_id = p_booking_id
    order by bir.inventory_item_id, bir.requirement_key
  loop
    select exists (
      select 1
      from public.inventory_units iu
      where iu.inventory_item_id = v_requirement.inventory_item_id
        and iu.retired_at is null
        and iu.status <> 'retired'
    )
    into v_units_exist;

    if v_units_exist then
      if v_requirement.quantity <> trunc(v_requirement.quantity) then
        v_missing := v_missing || jsonb_build_object(
          'requirement_key', v_requirement.requirement_key,
          'inventory_item_id', v_requirement.inventory_item_id,
          'reason', 'non_integer_quantity_for_serialized'
        );
        continue;
      end if;

      v_int_quantity := greatest(1, v_requirement.quantity::integer);

      for i in 1..v_int_quantity loop
        select iu.id
        into v_unit_id
        from public.inventory_units iu
        where iu.inventory_item_id = v_requirement.inventory_item_id
          and iu.retired_at is null
          and iu.status in ('available', 'returned')
          and not exists (
            select 1
            from pg_temp.tmp_hold_allocations ta
            where ta.inventory_unit_id = iu.id
          )
          and not exists (
            select 1
            from public.inventory_reservations ir
            where ir.inventory_unit_id = iu.id
              and ir.status in ('reserved', 'picked', 'loaded', 'delivered', 'installed')
              and tstzrange(ir.reserved_from, ir.reserved_until, '[)')
                  && tstzrange(v_requirement.reserved_from, v_requirement.reserved_until, '[)')
              and (
                v_replace_attempt_ids is null
                or ir.hold_attempt_id is null
                or not (ir.hold_attempt_id = any(v_replace_attempt_ids))
              )
          )
        order by iu.id
        for update of iu skip locked
        limit 1;

        if v_unit_id is null then
          v_missing := v_missing || jsonb_build_object(
            'requirement_key', v_requirement.requirement_key,
            'inventory_item_id', v_requirement.inventory_item_id,
            'reason', 'serialized_units_unavailable'
          );
          exit;
        end if;

        insert into pg_temp.tmp_hold_allocations (
          booking_item_id,
          inventory_item_id,
          inventory_unit_id,
          quantity,
          reserved_from,
          reserved_until,
          requirement_key,
          inventory_behavior
        )
        values (
          v_requirement.booking_item_id,
          v_requirement.inventory_item_id,
          v_unit_id,
          1,
          v_requirement.reserved_from,
          v_requirement.reserved_until,
          v_requirement.requirement_key,
          v_requirement.inventory_behavior
        );
      end loop;
    else
      select
        case
          when coalesce(ii.quantity_on_hand, 0) > 0 or coalesce(ii.quantity_available, 0) > 0
            then greatest(coalesce(ii.quantity_on_hand, 0), coalesce(ii.quantity_available, 0))
          else greatest(coalesce(ii.total_quantity, 0), coalesce(ii.quantity_on_hand, 0), coalesce(ii.quantity_available, 0))
        end
      into v_baseline
      from public.inventory_items ii
      where ii.id = v_requirement.inventory_item_id;

      select coalesce(sum(greatest(coalesce(ir.quantity, 0), 1)), 0)
      into v_used
      from public.inventory_reservations ir
      where ir.inventory_item_id = v_requirement.inventory_item_id
        and ir.inventory_unit_id is null
        and ir.status in ('reserved', 'picked', 'loaded', 'delivered', 'installed')
        and tstzrange(ir.reserved_from, ir.reserved_until, '[)')
            && tstzrange(v_requirement.reserved_from, v_requirement.reserved_until, '[)')
        and (
          v_replace_attempt_ids is null
          or ir.hold_attempt_id is null
          or not (ir.hold_attempt_id = any(v_replace_attempt_ids))
        );

      select coalesce(sum(ta.quantity), 0)
      into v_planned
      from pg_temp.tmp_hold_allocations ta
      where ta.inventory_item_id = v_requirement.inventory_item_id
        and ta.inventory_unit_id is null
        and tstzrange(ta.reserved_from, ta.reserved_until, '[)')
            && tstzrange(v_requirement.reserved_from, v_requirement.reserved_until, '[)');

      if coalesce(v_baseline, 0) - coalesce(v_used, 0) - coalesce(v_planned, 0) < v_requirement.quantity then
        v_missing := v_missing || jsonb_build_object(
          'requirement_key', v_requirement.requirement_key,
          'inventory_item_id', v_requirement.inventory_item_id,
          'reason', 'quantity_unavailable',
          'required', v_requirement.quantity
        );
      else
        insert into pg_temp.tmp_hold_allocations (
          booking_item_id,
          inventory_item_id,
          inventory_unit_id,
          quantity,
          reserved_from,
          reserved_until,
          requirement_key,
          inventory_behavior
        )
        values (
          v_requirement.booking_item_id,
          v_requirement.inventory_item_id,
          null,
          v_requirement.quantity,
          v_requirement.reserved_from,
          v_requirement.reserved_until,
          v_requirement.requirement_key,
          v_requirement.inventory_behavior
        );
      end if;
    end if;
  end loop;

  if jsonb_array_length(v_missing) > 0 then
    return jsonb_build_object(
      'status', 'inventory_unavailable',
      'missing_requirements', v_missing
    );
  end if;

  v_hold_expires_at := now() + make_interval(mins => p_hold_minutes);

  insert into public.booking_checkout_attempts (
    id,
    booking_id,
    attempt_kind,
    state,
    hold_expires_at,
    created_by_auth_user_id
  )
  values (
    v_attempt_id,
    p_booking_id,
    p_attempt_kind,
    'holding',
    v_hold_expires_at,
    auth.uid()
  );

  if v_replace_attempt_ids is not null and array_length(v_replace_attempt_ids, 1) is not null then
    update public.inventory_reservations ir
    set status = 'released',
        updated_at = now(),
        notes = trim(both from concat_ws(' | ', nullif(ir.notes, ''), 'temporary hold replaced'))
    where ir.hold_attempt_id = any(v_replace_attempt_ids)
      and ir.status = 'reserved'
      and ir.hold_expires_at is not null;

    update public.booking_checkout_attempts a
    set state = 'released',
        released_at = now(),
        updated_at = now()
    where a.id = any(v_replace_attempt_ids)
      and a.state = 'holding';
  end if;

  insert into public.inventory_reservations (
    booking_id,
    booking_item_id,
    inventory_item_id,
    inventory_unit_id,
    quantity,
    status,
    inventory_behavior,
    reserved_from,
    reserved_until,
    hold_expires_at,
    hold_attempt_id,
    hold_requirement_key,
    notes,
    created_at,
    updated_at
  )
  select
    p_booking_id,
    ta.booking_item_id,
    ta.inventory_item_id,
    ta.inventory_unit_id,
    ta.quantity,
    'reserved',
    ta.inventory_behavior,
    ta.reserved_from,
    ta.reserved_until,
    v_hold_expires_at,
    v_attempt_id,
    ta.requirement_key,
    case
      when p_attempt_kind = 'admin_initial_hold'
        then 'Admin send-to-customer temporary hold'
      else 'Customer checkout temporary hold'
    end,
    v_now,
    v_now
  from pg_temp.tmp_hold_allocations ta;

  return jsonb_build_object(
    'status', 'ok',
    'attempt_id', v_attempt_id,
    'hold_expires_at', v_hold_expires_at
  );
exception
  when exclusion_violation then
    return jsonb_build_object(
      'status', 'inventory_unavailable',
      'missing_requirements', jsonb_build_array(
        jsonb_build_object('reason', 'serialized_conflict_race')
      )
    );
end;
$function$;

CREATE OR REPLACE FUNCTION public.bind_booking_checkout_attempt_to_stripe_session(p_booking_id uuid, p_attempt_id uuid, p_stripe_checkout_session_id text, p_stripe_expires_at timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_attempt public.booking_checkout_attempts%rowtype;
  v_booking public.bookings%rowtype;
  v_authorized boolean := false;
  v_effective_hold_expires_at timestamptz;
begin
  if p_booking_id is null or p_attempt_id is null or nullif(trim(coalesce(p_stripe_checkout_session_id, '')), '') is null then
    return jsonb_build_object('status', 'invalid_input');
  end if;

  select *
  into v_booking
  from public.bookings b
  where b.id = p_booking_id
  for update;

  if not found then
    return jsonb_build_object('status', 'booking_not_found');
  end if;

  if v_booking.admin_stripe_checkout_pending then
    v_authorized := coalesce(auth.role() = 'service_role' and v_booking.booking_source = 'admin', false);
  else
  v_authorized := public.current_user_can_create_bookings()
    or (
      public.current_user_owns_booking(p_booking_id)
      and (
        public.current_user_has_active_completion_session(p_booking_id)
        or (
          coalesce(v_booking.booking_source, '') = 'customer_self_service'
          and coalesce(v_booking.customer_approval_state, 'none') = 'approved'
          and coalesce(v_booking.customer_approval_expires_at, '-infinity'::timestamptz) > now()
        )
      )
    );

  end if;

  if not v_authorized then
    return jsonb_build_object('status', 'forbidden');
  end if;

  select *
  into v_attempt
  from public.booking_checkout_attempts a
  where a.id = p_attempt_id
    and a.booking_id = p_booking_id
  for update;

  if not found then
    return jsonb_build_object('status', 'attempt_not_found');
  end if;

  if v_booking.admin_stripe_checkout_pending and v_attempt.attempt_kind is distinct from 'admin_initial_hold' then
    return jsonb_build_object('status', 'invalid_attempt_kind');
  end if;

  if coalesce(v_booking.booking_source, '') = 'customer_self_service'
     and v_attempt.attempt_kind = 'customer_temporary_deposit'
     and coalesce(v_booking.customer_approval_state, 'none') <> 'approved' then
    return jsonb_build_object('status', 'approval_not_active');
  end if;

  if coalesce(v_booking.booking_source, '') = 'customer_self_service'
     and v_attempt.attempt_kind = 'customer_temporary_deposit'
     and coalesce(v_booking.customer_approval_expires_at, '-infinity'::timestamptz) <= now() then
    perform public.expire_customer_booking_approval_if_needed(p_booking_id, 'bind_expired');
    return jsonb_build_object('status', 'approval_expired');
  end if;

  if v_attempt.state not in ('holding', 'stripe_bound') then
    return jsonb_build_object('status', 'attempt_not_active');
  end if;

  if v_attempt.hold_expires_at <= now() then
    perform public.release_booking_checkout_attempt_hold(
      p_booking_id,
      p_attempt_id,
      v_attempt.stripe_checkout_session_id,
      'attempt_expired_before_stripe_bind'
    );

    return jsonb_build_object('status', 'attempt_expired');
  end if;

  if v_attempt.stripe_checkout_session_id is not null
     and v_attempt.stripe_checkout_session_id <> p_stripe_checkout_session_id then
    return jsonb_build_object('status', 'attempt_session_mismatch');
  end if;

  if v_attempt.attempt_kind = 'customer_temporary_deposit'
     and p_stripe_expires_at is null then
    return jsonb_build_object('status', 'stripe_expiry_required');
  end if;

  if coalesce(v_booking.booking_source, '') = 'customer_self_service'
     and v_attempt.attempt_kind = 'customer_temporary_deposit'
      and v_attempt.approval_revision is not null
      and v_attempt.approval_revision <> v_booking.customer_approval_revision then
    return jsonb_build_object('status', 'approval_revision_mismatch');
  end if;

  v_effective_hold_expires_at := greatest(
    v_attempt.hold_expires_at,
    coalesce(p_stripe_expires_at + interval '10 minutes', v_attempt.hold_expires_at)
  );

  if coalesce(v_booking.booking_source, '') = 'customer_self_service'
     and v_attempt.attempt_kind = 'customer_temporary_deposit' then
    v_effective_hold_expires_at := least(v_effective_hold_expires_at, v_booking.customer_approval_expires_at);
    if v_effective_hold_expires_at <= now() then
      perform public.expire_customer_booking_approval_if_needed(p_booking_id, 'bind_expired');
      return jsonb_build_object('status', 'approval_expired');
    end if;
  end if;

  update public.booking_checkout_attempts
  set stripe_checkout_session_id = p_stripe_checkout_session_id,
      stripe_expires_at = p_stripe_expires_at,
      hold_expires_at = v_effective_hold_expires_at,
      approval_revision = case
        when coalesce(v_booking.booking_source, '') = 'customer_self_service'
             and v_attempt.attempt_kind = 'customer_temporary_deposit'
          then v_booking.customer_approval_revision
        else approval_revision
      end,
      state = 'stripe_bound',
      updated_at = now()
  where id = p_attempt_id
  returning hold_expires_at into v_effective_hold_expires_at;

  update public.inventory_reservations ir
  set hold_expires_at = v_effective_hold_expires_at,
      updated_at = now()
  where ir.hold_attempt_id = p_attempt_id
    and ir.status = 'reserved';

  return jsonb_build_object(
    'status', 'ok',
    'attempt_id', p_attempt_id,
    'stripe_checkout_session_id', p_stripe_checkout_session_id,
    'hold_expires_at', v_effective_hold_expires_at
  );
end;
$function$;

CREATE OR REPLACE FUNCTION public.release_booking_checkout_attempt_hold(p_booking_id uuid, p_attempt_id uuid, p_stripe_checkout_session_id text DEFAULT NULL::text, p_reason text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_attempt public.booking_checkout_attempts%rowtype;
  v_booking public.bookings%rowtype;
  v_released_count integer := 0;
  v_authorized boolean := false;
begin
  if p_booking_id is null or p_attempt_id is null then
    return jsonb_build_object('status', 'invalid_input');
  end if;

  select * into v_booking from public.bookings where id = p_booking_id for update;

  if not found then
    return jsonb_build_object('status', 'booking_not_found');
  end if;

  if v_booking.admin_stripe_checkout_pending and auth.role() is distinct from 'service_role' then
    return jsonb_build_object('status', 'forbidden');
  end if;

  v_authorized := auth.role() = 'service_role'
    or public.current_user_can_create_bookings()
    or (
      public.current_user_owns_booking(p_booking_id)
      and public.current_user_has_active_completion_session(p_booking_id)
    );

  if not v_authorized then
    return jsonb_build_object('status', 'forbidden');
  end if;

  select *
  into v_attempt
  from public.booking_checkout_attempts a
  where a.id = p_attempt_id
    and a.booking_id = p_booking_id
  for update;

  if not found then
    return jsonb_build_object('status', 'attempt_not_found', 'released_count', 0);
  end if;

  if v_booking.admin_stripe_checkout_pending and v_attempt.stripe_checkout_session_id is not null and p_stripe_checkout_session_id is distinct from v_attempt.stripe_checkout_session_id then
    return jsonb_build_object('status', 'stale_session_noop', 'released_count', 0);
  end if;

  if p_stripe_checkout_session_id is not null
     and v_attempt.stripe_checkout_session_id is not null
     and v_attempt.stripe_checkout_session_id <> p_stripe_checkout_session_id then
    return jsonb_build_object('status', 'stale_session_noop', 'released_count', 0);
  end if;

  with released as (
    update public.inventory_reservations ir
    set status = 'released',
        updated_at = now(),
        notes = trim(both from concat_ws(' | ', nullif(ir.notes, ''), coalesce(p_reason, 'temporary hold released')))
    where ir.hold_attempt_id = p_attempt_id
      and ir.status = 'reserved'
      and ir.hold_expires_at is not null
    returning 1
  )
  select count(*) into v_released_count from released;

  update public.booking_checkout_attempts
  set state = 'released',
      released_at = now(),
      updated_at = now()
  where id = p_attempt_id
    and state in ('holding', 'stripe_bound');

  return jsonb_build_object(
    'status', 'ok',
    'released_count', v_released_count,
    'attempt_id', p_attempt_id
  );
end;
$function$;

create or replace function public.finalize_admin_initial_stripe_checkout(
  p_booking_id uuid,
  p_attempt_id uuid,
  p_stripe_checkout_session_id text,
  p_amount numeric,
  p_tip_amount numeric,
  p_payment_intent_id text
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_attempt public.booking_checkout_attempts%rowtype;
  v_booking public.bookings%rowtype;
  v_item_ids uuid[];
  v_missing jsonb := '[]'::jsonb;
  v_requirement record;
  v_allocated numeric;
  v_payment public.payments%rowtype;
  v_checklist jsonb;
  v_finalize_error text;
  v_finalize_sqlstate text;
begin
  if p_booking_id is null or p_attempt_id is null then
    return jsonb_build_object('success', false, 'status', 'invalid_input');
  end if;

  if nullif(trim(coalesce(p_stripe_checkout_session_id, '')), '') is null then
    return jsonb_build_object('success', false, 'status', 'invalid_input');
  end if;

  if p_amount is null or p_tip_amount is null or p_amount::text in ('NaN','Infinity','-Infinity') or p_tip_amount::text in ('NaN','Infinity','-Infinity') or p_amount > 99999999.99 or p_tip_amount > 99999999.99 or p_amount <= 0 or p_tip_amount < 0 or p_tip_amount > p_amount or p_amount <> round(p_amount, 2) or p_tip_amount <> round(p_tip_amount, 2) then
    return jsonb_build_object('success', false, 'status', 'invalid_payment_amount');
  end if;

  select *
  into v_booking
  from public.bookings b
  where b.id = p_booking_id
  for update;

  if not found then
    return jsonb_build_object('success', false, 'status', 'booking_not_found');
  end if;

  if v_booking.booking_source::text is distinct from 'admin' or v_booking.admin_stripe_requested_status is null then
    return jsonb_build_object('success', false, 'status', 'admin_checkout_invalid');
  end if;

  select *
  into v_attempt
  from public.booking_checkout_attempts a
  where a.id = p_attempt_id
    and a.booking_id = p_booking_id
  for update;

  if not found then
    return jsonb_build_object('success', false, 'status', 'attempt_not_found');
  end if;

  if v_attempt.attempt_kind <> 'admin_initial_hold' then
    return jsonb_build_object('success', false, 'status', 'attempt_kind_invalid');
  end if;

  if v_attempt.stripe_checkout_session_id is null
     or v_attempt.stripe_checkout_session_id <> p_stripe_checkout_session_id then
    return jsonb_build_object('success', false, 'status', 'attempt_session_mismatch');
  end if;

  select * into v_payment
  from public.payments
  where method = 'stripe'
    and external_reference = p_stripe_checkout_session_id
  for update;

  if v_payment.id is not null and (v_payment.booking_id is distinct from p_booking_id or v_payment.amount is distinct from p_amount or coalesce(v_payment.tip_amount, 0) is distinct from p_tip_amount or v_payment.status::text is distinct from 'paid') then
    return jsonb_build_object('success', false, 'status', 'existing_payment_conflict');
  end if;

  if v_attempt.state = 'finalized' then
    if v_payment.id is null then
      return jsonb_build_object('success', false, 'status', 'finalized_payment_missing');
    end if;

    return jsonb_build_object(
      'success', true,
      'status', 'already_finalized',
      'booking_id', p_booking_id,
      'attempt_id', p_attempt_id
    );
  end if;

  if v_payment.id is null then
    insert into public.payments (booking_id, amount, method, status, external_reference, tip_amount, note, paid_at)
    values (p_booking_id, p_amount, 'stripe', 'paid', p_stripe_checkout_session_id, p_tip_amount, concat('Admin initial Stripe checkout: ', p_payment_intent_id), now())
    on conflict (external_reference) where method = 'stripe' and external_reference is not null and btrim(external_reference) <> '' do nothing
    returning * into v_payment;

    if v_payment.id is null then
      select * into v_payment from public.payments
      where method = 'stripe' and external_reference = p_stripe_checkout_session_id
      for update;
    end if;
  end if;

  if v_payment.id is null or v_payment.booking_id is distinct from p_booking_id or v_payment.amount is distinct from p_amount or coalesce(v_payment.tip_amount, 0) is distinct from p_tip_amount or v_payment.status::text is distinct from 'paid' then
    return jsonb_build_object('success', false, 'status', 'payment_insert_conflict');
  end if;

  if v_booking.admin_stripe_checkout_pending is distinct from true then
    update public.booking_checkout_attempts
    set failure_reason = 'admin_checkout_not_pending_after_payment', updated_at = now()
    where id = p_attempt_id;
    return jsonb_build_object('success', false, 'status', 'admin_checkout_not_pending', 'payment_id', v_payment.id);
  end if;

  if v_booking.admin_stripe_expected_amount is distinct from (p_amount - p_tip_amount) or v_booking.admin_stripe_expected_tip is distinct from p_tip_amount then
    update public.booking_checkout_attempts
    set failure_reason = 'payment_amount_mismatch', updated_at = now()
    where id = p_attempt_id;
    return jsonb_build_object('success', false, 'status', 'payment_amount_mismatch', 'payment_id', v_payment.id);
  end if;

  if v_attempt.state <> 'stripe_bound' then
    update public.booking_checkout_attempts
    set failure_reason = 'attempt_not_stripe_bound', updated_at = now()
    where id = p_attempt_id;
    return jsonb_build_object('success', false, 'status', 'attempt_not_stripe_bound', 'payment_id', v_payment.id);
  end if;

  if v_booking.status::text is distinct from 'pending_deposit' then
    update public.booking_checkout_attempts
    set failure_reason = 'booking_status_conflict', updated_at = now()
    where id = p_attempt_id;
    return jsonb_build_object('success', false, 'status', 'booking_status_conflict', 'payment_id', v_payment.id);
  end if;

  if v_attempt.hold_expires_at is null or v_attempt.hold_expires_at <= clock_timestamp() then
    update public.booking_checkout_attempts
    set failure_reason = 'inventory_hold_expired_after_payment', updated_at = now()
    where id = p_attempt_id;
    return jsonb_build_object('success', false, 'status', 'inventory_hold_expired_after_payment', 'payment_id', v_payment.id);
  end if;

  begin
  perform 1 from public.booking_inventory_requirements bir
  where bir.booking_id = p_booking_id
  order by bir.id
  for update;

  select array_agg(distinct bir.inventory_item_id order by bir.inventory_item_id)
  into v_item_ids
  from public.booking_inventory_requirements bir
  where bir.booking_id = p_booking_id;

  if v_item_ids is null or array_length(v_item_ids, 1) is null then
    update public.booking_checkout_attempts
    set failure_reason = 'requirements_missing', updated_at = now()
    where id = p_attempt_id;
    return jsonb_build_object('success', false, 'status', 'requirements_missing', 'payment_id', v_payment.id);
  end if;

  perform 1
  from public.inventory_items ii
  where ii.id = any(v_item_ids)
  order by ii.id
  for update;

  if v_attempt.hold_expires_at <= clock_timestamp() then
    update public.booking_checkout_attempts
    set failure_reason = 'inventory_hold_expired_while_waiting', updated_at = now()
    where id = p_attempt_id;
    return jsonb_build_object('success', false, 'status', 'inventory_hold_expired_while_waiting', 'payment_id', v_payment.id);
  end if;

  perform public.cleanup_expired_temporary_inventory_holds(v_item_ids, array[p_attempt_id]);

  perform 1 from public.inventory_reservations ir
  where ir.hold_attempt_id = p_attempt_id
  order by ir.id
  for update;

  for v_requirement in
    select
      bir.booking_item_id,
      bir.inventory_item_id,
      bir.requirement_key,
      bir.quantity,
      bir.reserved_from,
      bir.reserved_until
    from public.booking_inventory_requirements bir
    where bir.booking_id = p_booking_id
    order by bir.inventory_item_id, bir.requirement_key
  loop
    select coalesce(sum(ir.quantity), 0)
    into v_allocated
    from public.inventory_reservations ir
    where ir.hold_attempt_id = p_attempt_id
      and ir.booking_id = p_booking_id
      and ir.booking_item_id = v_requirement.booking_item_id
      and ir.inventory_item_id = v_requirement.inventory_item_id
      and ir.hold_requirement_key = v_requirement.requirement_key
      and ir.status = 'reserved'
      and ir.hold_expires_at is not null
      and ir.hold_expires_at > clock_timestamp()
      and ir.reserved_from <= v_requirement.reserved_from
      and ir.reserved_until >= v_requirement.reserved_until;

    if coalesce(v_allocated, 0) <> v_requirement.quantity then
      v_missing := v_missing || jsonb_build_object(
        'requirement_key', v_requirement.requirement_key,
        'inventory_item_id', v_requirement.inventory_item_id,
        'required', v_requirement.quantity,
        'allocated', coalesce(v_allocated, 0)
      );
    end if;
  end loop;

  if jsonb_array_length(v_missing) > 0 then
    update public.booking_checkout_attempts
    set failure_reason = 'inventory_hold_missing_after_payment', updated_at = now()
    where id = p_attempt_id;
    return jsonb_build_object(
      'success', false,
      'status', 'inventory_hold_missing_after_payment',
      'missing_requirements', v_missing
    );
  end if;

  if exists (
    select 1 from public.inventory_reservations ir
    where ir.hold_attempt_id = p_attempt_id
      and ir.status = 'reserved'
      and (ir.booking_id is distinct from p_booking_id
        or ir.quantity <= 0
        or ir.quantity::text in ('NaN','Infinity','-Infinity')
        or ir.hold_expires_at is null
        or ir.hold_expires_at <= clock_timestamp()
        or not exists (
          select 1 from public.booking_inventory_requirements bir
          where bir.booking_id = p_booking_id
            and bir.booking_item_id = ir.booking_item_id
            and bir.inventory_item_id = ir.inventory_item_id
            and bir.requirement_key = ir.hold_requirement_key
            and bir.inventory_behavior = ir.inventory_behavior
            and bir.requirement_type = ir.requirement_type
            and ir.reserved_from <= bir.reserved_from
            and ir.reserved_until >= bir.reserved_until
        ))
  ) then
    raise exception 'Invalid or expired admin inventory reservation';
  end if;

  if v_attempt.hold_expires_at <= clock_timestamp() then
    raise exception 'Admin inventory hold expired before finalization';
  end if;

  update public.inventory_reservations ir
  set hold_expires_at = null,
      hold_attempt_id = null,
      hold_requirement_key = null,
      updated_at = now(),
      notes = trim(both from concat_ws(' | ', nullif(ir.notes, ''), 'temporary hold finalized'))
  where ir.hold_attempt_id = p_attempt_id
    and ir.booking_id = p_booking_id
    and ir.status = 'reserved';

  v_checklist := public.initialize_booking_checklist_items_insert_only_internal(p_booking_id);

  if coalesce((v_checklist ->> 'success')::boolean, false) is not true then
    raise exception 'Admin Stripe checklist initialization failed: %', v_checklist;
  end if;

  update public.bookings
  set status = v_booking.admin_stripe_requested_status,
      admin_stripe_checkout_pending = false,
      updated_at = now()
  where id = p_booking_id;

  perform public.enqueue_staff_booking_notification('booking_created', p_booking_id, 'admin', 'created', jsonb_build_object('booking_source', 'admin', 'admin_initial_stripe', true));
  perform public.enqueue_staff_booking_notification('booking_created', p_booking_id, 'manager', 'created', jsonb_build_object('booking_source', 'admin', 'admin_initial_stripe', true));

  update public.booking_checkout_attempts
  set state = 'finalized',
      finalized_at = now(),
      failure_reason = null,
      updated_at = now()
  where id = p_attempt_id;

  exception when others then
    get stacked diagnostics v_finalize_error = message_text, v_finalize_sqlstate = returned_sqlstate;

    update public.booking_checkout_attempts
    set failure_reason = concat('admin_finalize_error: ', v_finalize_sqlstate, ': ', v_finalize_error),
        updated_at = now()
    where id = p_attempt_id;

    return jsonb_build_object(
      'success', false,
      'status', 'admin_finalize_requires_reconciliation',
      'booking_id', p_booking_id,
      'attempt_id', p_attempt_id,
      'payment_id', v_payment.id
    );
  end;

  return jsonb_build_object(
    'success', true,
    'status', 'confirmed',
    'booking_id', p_booking_id,
    'attempt_id', p_attempt_id
  );
end;
$$;

revoke all on function public.finalize_admin_initial_stripe_checkout(uuid, uuid, text, numeric, numeric, text) from public, anon, authenticated;
grant execute on function public.finalize_admin_initial_stripe_checkout(uuid, uuid, text, numeric, numeric, text) to service_role;

CREATE OR REPLACE FUNCTION public.record_admin_pos_payment_atomic(p_request_id uuid, p_booking_id uuid, p_amount numeric, p_method payment_method, p_tip_amount numeric DEFAULT 0, p_note text DEFAULT NULL::text, p_expected_total_amount numeric DEFAULT NULL::numeric, p_expected_amount_paid numeric DEFAULT NULL::numeric, p_expected_balance_due numeric DEFAULT NULL::numeric)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  v_actor uuid := auth.uid();
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_payload jsonb;
  v_request public.admin_pos_payment_requests%rowtype;
  v_booking public.bookings%rowtype;
  v_payment_id uuid;
  v_paid_at timestamptz;
  v_result jsonb;
  v_code text;
begin
  if v_actor is null
    or public.current_user_is_staff() is not true
    or public.current_user_has_app_permission('payments.create') is not true
  then
    raise exception using
      errcode = '42501', message = 'Missing permission: payments.create';
  end if;

  if p_request_id is null
    or p_request_id = '00000000-0000-0000-0000-000000000000'::uuid
    or p_booking_id is null
  then
    raise exception using
      errcode = '22023', message = 'Request ID and booking ID are required.';
  end if;

  if p_method is null or p_method = 'stripe'::public.payment_method then
    raise exception using
      errcode = '22023', message = 'Only non-Stripe POS payments are supported.';
  end if;

  if p_amount is null or p_tip_amount is null
    or p_amount::text in ('NaN', 'Infinity', '-Infinity')
    or p_tip_amount::text in ('NaN', 'Infinity', '-Infinity')
    or p_amount <= 0
    or p_tip_amount < 0
    or p_tip_amount > p_amount
    or round(p_amount, 2) <> p_amount
    or round(p_tip_amount, 2) <> p_tip_amount
  then
    raise exception using
      errcode = '22023', message = 'Invalid payment amount or tip.';
  end if;

  v_payload := jsonb_build_object(
    'amount', p_amount,
    'tipAmount', p_tip_amount,
    'method', p_method::text,
    'note', v_note
  );

  if p_expected_total_amount is not null
    or p_expected_amount_paid is not null
    or p_expected_balance_due is not null
  then
    v_payload := v_payload || jsonb_build_object(
      'expectedTotalAmount', p_expected_total_amount,
      'expectedAmountPaid', p_expected_amount_paid,
      'expectedBalanceDue', p_expected_balance_due
    );
  end if;

  insert into public.admin_pos_payment_requests
    (request_id, actor_auth_user_id, booking_id, request_payload)
  values
    (p_request_id, v_actor, p_booking_id, v_payload)
  on conflict (request_id) do nothing;

  select *
    into strict v_request
    from public.admin_pos_payment_requests
    where request_id = p_request_id
    for update;

  if v_request.actor_auth_user_id is distinct from v_actor
    or v_request.booking_id is distinct from p_booking_id
    or v_request.request_payload -> 'amount' is distinct from to_jsonb(p_amount)
    or v_request.request_payload -> 'tipAmount' is distinct from to_jsonb(p_tip_amount)
    or v_request.request_payload -> 'method' is distinct from to_jsonb(p_method::text)
    or (
      case
        when v_request.request_payload -> 'note' is null then null
        when jsonb_typeof(v_request.request_payload -> 'note') = 'null' then null
        when jsonb_typeof(v_request.request_payload -> 'note') = 'string'
          then case when btrim(v_request.request_payload ->> 'note') = '' then null else v_request.request_payload ->> 'note' end
        else '__INVALID_NOTE_JSON_TYPE__'
      end
    ) is distinct from v_note
  then
    raise exception using
      errcode = '22023', message = 'Payment request ID conflict.';
  end if;

  -- Migration 196 omitted expected-state fields. Migration 197/198 store all three.
  if (
    v_request.request_payload ? 'expectedTotalAmount'
    or v_request.request_payload ? 'expectedAmountPaid'
    or v_request.request_payload ? 'expectedBalanceDue'
  ) then
    if not (
      v_request.request_payload ? 'expectedTotalAmount'
      and v_request.request_payload ? 'expectedAmountPaid'
      and v_request.request_payload ? 'expectedBalanceDue'
    ) then
      raise exception using
        errcode = '22023', message = 'Incomplete immutable financial snapshot.';
    end if;
    if p_expected_total_amount is null
      or p_expected_amount_paid is null
      or p_expected_balance_due is null
      or v_request.request_payload -> 'expectedTotalAmount' is distinct from to_jsonb(p_expected_total_amount)
      or v_request.request_payload -> 'expectedAmountPaid' is distinct from to_jsonb(p_expected_amount_paid)
      or v_request.request_payload -> 'expectedBalanceDue' is distinct from to_jsonb(p_expected_balance_due)
    then
      raise exception using
        errcode = '22023', message = 'Immutable financial snapshot conflict.';
    end if;
  elsif p_expected_total_amount is not null
    or p_expected_amount_paid is not null
    or p_expected_balance_due is not null
  then
    raise exception using
      errcode = '22023', message = 'Legacy immutable financial snapshot conflict.';
  end if;

  if v_request.result_payload is not null then
    v_code := coalesce(v_request.result_payload ->> 'code', '');

    if v_code = 'REQUEST_CANCELLED' then
      if v_request.result_payload -> 'terminal' is distinct from to_jsonb(true)
        or v_request.result_payload -> 'authoritative' is distinct from to_jsonb(true)
        or v_request.result_payload ->> 'requestId' is distinct from p_request_id::text
        or v_request.result_payload ->> 'bookingId' is distinct from p_booking_id::text
      then
        raise exception using
          errcode = '22023', message = 'Inconsistent stored cancellation result.';
      end if;
      return v_request.result_payload;
    end if;

    if v_request.result_payload ->> 'paymentId' is not null
      and v_request.result_payload -> 'success' is null
    then
      if v_request.result_payload ->> 'bookingId' is distinct from p_booking_id::text then
        raise exception using
          errcode = '22023', message = 'Inconsistent stored payment identity.';
      end if;
      return v_request.result_payload || jsonb_build_object(
        'success', true,
        'code', 'PAYMENT_RECORDED',
        'terminal', true,
        'authoritative', true,
        'requestId', p_request_id,
        'bookingId', p_booking_id
      );
    end if;

    if v_code = 'STALE_FINANCIAL_STATE'
      and v_request.result_payload -> 'terminal' is null
    then
      if v_request.result_payload ->> 'requestId' is distinct from p_request_id::text
        or v_request.result_payload ->> 'bookingId' is distinct from p_booking_id::text
      then
        raise exception using
          errcode = '22023', message = 'Inconsistent stored stale-state identity.';
      end if;
      return v_request.result_payload || jsonb_build_object(
        'success', false,
        'terminal', true,
        'authoritative', true,
        'requestId', p_request_id,
        'bookingId', p_booking_id
      );
    end if;

    if v_code = 'STALE_FINANCIAL_STATE'
      and v_request.result_payload -> 'terminal' is not distinct from to_jsonb(true)
      and v_request.result_payload -> 'authoritative' is not distinct from to_jsonb(true)
      and v_request.result_payload -> 'success' is not distinct from to_jsonb(false)
      and v_request.result_payload ->> 'requestId' = p_request_id::text
      and v_request.result_payload ->> 'bookingId' = p_booking_id::text
    then
      return v_request.result_payload;
    end if;

    if v_code = 'PAYMENT_RECORDED'
      and v_request.result_payload -> 'success' is not distinct from to_jsonb(true)
      and v_request.result_payload -> 'terminal' is not distinct from to_jsonb(true)
      and v_request.result_payload -> 'authoritative' is not distinct from to_jsonb(true)
      and v_request.result_payload ->> 'requestId' = p_request_id::text
      and v_request.result_payload ->> 'bookingId' = p_booking_id::text
      and v_request.result_payload ->> 'paymentId' is not null
    then
      return v_request.result_payload;
    end if;

    raise exception using
      errcode = '22023', message = 'Unrecognized or inconsistent stored POS payment result.';
  end if;

  -- Serialize calls to this RPC on the same booking.
  select *
    into v_booking
    from public.bookings
    where id = p_booking_id
    for update;

  if not found then
    raise exception using
      errcode = 'P0002', message = 'Booking not found.';
  end if;

  if v_booking.admin_stripe_checkout_pending = true then
    raise exception using errcode = '42501', message = 'Complete or resolve the initial Stripe checkout before adding another payment.';
  end if;

  if v_booking.total_amount is null then
    raise exception using
      errcode = '22023', message = 'Booking total is missing.';
  end if;

  if p_expected_total_amount is null
    or p_expected_amount_paid is null
    or p_expected_balance_due is null
  then
    raise exception using
      errcode = '22023', message = 'Expected financial state is required.';
  end if;

  if p_expected_total_amount::text in ('NaN', 'Infinity', '-Infinity')
    or p_expected_amount_paid::text in ('NaN', 'Infinity', '-Infinity')
    or p_expected_balance_due::text in ('NaN', 'Infinity', '-Infinity')
    or round(p_expected_total_amount, 2) <> p_expected_total_amount
    or round(p_expected_amount_paid, 2) <> p_expected_amount_paid
    or round(p_expected_balance_due, 2) <> p_expected_balance_due
  then
    raise exception using
      errcode = '22023', message = 'Invalid expected financial state.';
  end if;

  if v_booking.total_amount is distinct from p_expected_total_amount
    or v_booking.amount_paid is distinct from p_expected_amount_paid
    or v_booking.balance_due is distinct from p_expected_balance_due
  then
    v_result := jsonb_build_object(
      'success', false,
      'code', 'STALE_FINANCIAL_STATE',
      'terminal', true,
      'authoritative', true,
      'requestId', p_request_id,
      'bookingId', p_booking_id,
      'rejectedAt', clock_timestamp()
    );
    update public.admin_pos_payment_requests
      set result_payload = v_result
      where request_id = p_request_id;
    return v_result;
  end if;

  insert into public.payments
    (booking_id, amount, method, status, tip_amount, note, paid_at,
     accepted_by_auth_user_id)
  values
    (p_booking_id, p_amount, p_method, 'paid', p_tip_amount, v_note,
     clock_timestamp(), v_actor)
  returning id, paid_at into strict v_payment_id, v_paid_at;

  select *
    into strict v_booking
    from public.bookings
    where id = p_booking_id;

  update public.route_stops
    set balance_due = v_booking.balance_due
    where booking_id = p_booking_id
      and stop_type = 'delivery'
      and status not in ('cancelled', 'failed')
      and balance_due is distinct from v_booking.balance_due;

  if exists (
    select 1 from public.route_stops
    where booking_id = p_booking_id
      and stop_type = 'delivery'
      and status not in ('cancelled', 'failed')
      and balance_due is distinct from v_booking.balance_due
  ) then
    raise exception 'Delivery balance synchronization failed.';
  end if;

  v_result := jsonb_build_object(
    'success', true,
    'code', 'PAYMENT_RECORDED',
    'terminal', true,
    'authoritative', true,
    'requestId', p_request_id,
    'bookingId', p_booking_id,
    'paymentId', v_payment_id,
    'method', p_method::text,
    'amount', p_amount,
    'baseAmount', p_amount - p_tip_amount,
    'tipAmount', p_tip_amount,
    'discountAmount', v_booking.discount_amount,
    'taxAmount', v_booking.tax_amount,
    'totalAmount', v_booking.total_amount,
    'balanceDue', v_booking.balance_due,
    'amountPaid', v_booking.amount_paid,
    'paymentStatus', v_booking.payment_status,
    'paidAt', v_paid_at,
    'stripeCheckoutUrl', null
  );

  update public.admin_pos_payment_requests
    set result_payload = v_result
    where request_id = p_request_id;

  return v_result;
end;
$function$;

CREATE OR REPLACE FUNCTION public.retry_admin_initial_stripe_checkout(p_booking_id uuid, p_attempt_id uuid, p_session_id text, p_hold_minutes integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public
AS $function$
declare
  v_booking public.bookings%rowtype;
  v_attempt public.booking_checkout_attempts%rowtype;
  v_release jsonb;
  v_acquire jsonb;
begin
  if auth.role() is distinct from 'service_role' then
    return jsonb_build_object('status', 'forbidden');
  end if;
  if p_booking_id is null or p_attempt_id is null or nullif(btrim(p_session_id), '') is null or p_hold_minutes is null or p_hold_minutes not between 60 and 1440 then
    return jsonb_build_object('status', 'invalid_input');
  end if;
  select * into v_booking from public.bookings where id = p_booking_id for update;
  if not found then return jsonb_build_object('status', 'booking_not_found'); end if;
  if v_booking.booking_source is distinct from 'admin' or v_booking.admin_stripe_checkout_pending is distinct from true or v_booking.status::text is distinct from 'pending_deposit' then
    return jsonb_build_object('status', 'booking_not_pending');
  end if;
  if exists (select 1 from public.payments where booking_id = p_booking_id) then
    return jsonb_build_object('status', 'admin_stripe_reconciliation_required');
  end if;
  select * into v_attempt from public.booking_checkout_attempts where id = p_attempt_id and booking_id = p_booking_id for update;
  if not found then return jsonb_build_object('status', 'attempt_not_found'); end if;
  if v_attempt.attempt_kind is distinct from 'admin_initial_hold' or v_attempt.stripe_checkout_session_id is distinct from p_session_id or v_attempt.state not in ('stripe_bound', 'released', 'expired') then
    return jsonb_build_object('status', 'admin_stripe_reconciliation_required');
  end if;
  if exists (select 1 from public.booking_checkout_attempts a where a.booking_id = p_booking_id and a.id <> p_attempt_id and (a.attempt_kind is distinct from 'admin_initial_hold' or a.admin_stripe_retry_verified_at is null or a.stripe_checkout_session_id is null or a.state not in ('released', 'expired'))) then
    return jsonb_build_object('status', 'admin_stripe_reconciliation_required');
  end if;
  if exists (select 1 from public.inventory_reservations where booking_id = p_booking_id and status = 'reserved' and (hold_attempt_id is distinct from p_attempt_id or hold_expires_at is null)) then
    return jsonb_build_object('status', 'admin_stripe_reconciliation_required');
  end if;
  if exists (select 1 from public.inventory_reservations where hold_attempt_id = p_attempt_id and status = 'reserved' and booking_id is distinct from p_booking_id) then
    return jsonb_build_object('status', 'admin_stripe_reconciliation_required');
  end if;
  v_release := public.release_booking_checkout_attempt_hold(p_booking_id, p_attempt_id, p_session_id, 'admin_stripe_verified_unpaid');
  if v_release->>'status' is distinct from 'ok' then
    return jsonb_build_object('status', 'admin_stripe_reconciliation_required');
  end if;
  if not exists (select 1 from public.booking_checkout_attempts where id = p_attempt_id and booking_id = p_booking_id and state in ('released', 'expired')) then
    raise exception 'Admin Stripe retry: invalid previous attempt state';
  end if;
  update public.booking_checkout_attempts
  set admin_stripe_retry_verified_at = coalesce(admin_stripe_retry_verified_at, now()),
      updated_at = now()
  where id = p_attempt_id and booking_id = p_booking_id;
  v_acquire := public.acquire_booking_temporary_inventory_hold(p_booking_id, 'admin_initial_hold', p_hold_minutes, false);
  if v_acquire->>'status' = 'ok' and (v_acquire->>'reused' = 'true' or v_acquire->>'attempt_id' is null or v_acquire->>'attempt_id' = p_attempt_id::text) then
    raise exception 'Admin Stripe retry: expected a new attempt';
  end if;
  return v_acquire;
end;
$function$;
REVOKE ALL ON FUNCTION public.retry_admin_initial_stripe_checkout(uuid,uuid,text,integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.retry_admin_initial_stripe_checkout(uuid,uuid,text,integer) TO service_role;

create or replace function public.admin_stripe_attempt_direct_write_allowed(p_booking_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select not exists (
    select 1 from public.bookings
    where id = p_booking_id
      and (
        admin_stripe_checkout_pending = true
        or admin_stripe_requested_status is not null
      )
  );
$$;

revoke all on function public.admin_stripe_attempt_direct_write_allowed(uuid)
from public, anon, authenticated;

grant execute on function public.admin_stripe_attempt_direct_write_allowed(uuid)
to authenticated, service_role;

create policy fin010_protect_attempt_insert
on public.booking_checkout_attempts
as restrictive for insert to authenticated
with check (public.admin_stripe_attempt_direct_write_allowed(booking_id));

create policy fin010_protect_attempt_update
on public.booking_checkout_attempts
as restrictive for update to authenticated
using (public.admin_stripe_attempt_direct_write_allowed(booking_id))
with check (public.admin_stripe_attempt_direct_write_allowed(booking_id));

create policy fin010_protect_attempt_delete
on public.booking_checkout_attempts
as restrictive for delete to authenticated
using (public.admin_stripe_attempt_direct_write_allowed(booking_id));

COMMIT;
