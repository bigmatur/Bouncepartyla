-- FIN-FIX-006D: Atomic POS payment recovery and durable cancellation.
-- REVIEW CANDIDATE. Staging only after approval.
begin;

do $guard$
begin
  if not exists (
    select 1 from pg_roles where rolname = current_user and (rolbypassrls or rolsuper)
  ) then
    raise exception 'Migration requires a trusted owner with BYPASSRLS.';
  end if;
  if has_schema_privilege('anon', 'public', 'CREATE')
    or has_schema_privilege('authenticated', 'public', 'CREATE')
  then
    raise exception 'Unexpected CREATE privilege on public schema; review before installing.';
  end if;
end;
$guard$;

create or replace function public.record_admin_pos_payment_atomic(
  p_request_id uuid,
  p_booking_id uuid,
  p_amount numeric,
  p_method public.payment_method,
  p_tip_amount numeric default 0,
  p_note text default null,
  p_expected_total_amount numeric default null,
  p_expected_amount_paid numeric default null,
  p_expected_balance_due numeric default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $function$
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

create or replace function public.get_admin_pos_payment_request_status_atomic(
  p_request_id uuid,
  p_booking_id uuid,
  p_amount numeric,
  p_method public.payment_method,
  p_tip_amount numeric default 0,
  p_note text default null,
  p_expected_total_amount numeric default null,
  p_expected_amount_paid numeric default null,
  p_expected_balance_due numeric default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $function$
declare
  v_actor uuid := auth.uid();
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_payload jsonb;
  v_request public.admin_pos_payment_requests%rowtype;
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

  select *
    into v_request
    from public.admin_pos_payment_requests
    where request_id = p_request_id;

  if not found then
    return jsonb_build_object(
      'success', false,
      'code', 'REQUEST_NOT_REGISTERED',
      'terminal', false,
      'authoritative', false,
      'requestId', p_request_id,
      'bookingId', p_booking_id
    );
  end if;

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

  if v_request.result_payload is null then
    return jsonb_build_object(
      'success', false,
      'code', 'REQUEST_IN_PROGRESS',
      'terminal', false,
      'authoritative', true,
      'requestId', p_request_id,
      'bookingId', p_booking_id
    );
  end if;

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
    return v_request.result_payload || jsonb_build_object(
      'terminal', true,
      'authoritative', true,
      'requestId', p_request_id,
      'bookingId', p_booking_id
    );
  end if;
  return v_request.result_payload;
end;
$function$;

create or replace function public.cancel_admin_pos_payment_request_atomic(
  p_request_id uuid,
  p_booking_id uuid,
  p_amount numeric,
  p_method public.payment_method,
  p_tip_amount numeric default 0,
  p_note text default null,
  p_expected_total_amount numeric default null,
  p_expected_amount_paid numeric default null,
  p_expected_balance_due numeric default null,
  p_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $function$
declare
  v_actor uuid := auth.uid();
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_payload jsonb;
  v_request public.admin_pos_payment_requests%rowtype;
  v_result jsonb;
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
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

  -- Migration 196 omitted expected-state fields; migration 197/198 include them.
  if (v_request.request_payload ? 'expectedTotalAmount')
    or (v_request.request_payload ? 'expectedAmountPaid')
    or (v_request.request_payload ? 'expectedBalanceDue')
  then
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

  v_result := jsonb_build_object(
    'success', false,
    'code', 'REQUEST_CANCELLED',
    'terminal', true,
    'authoritative', true,
    'requestId', p_request_id,
    'bookingId', p_booking_id,
    'cancelledAt', clock_timestamp(),
    'reason', coalesce(v_reason, 'cancelled_by_staff')
  );

  update public.admin_pos_payment_requests
    set result_payload = v_result
    where request_id = p_request_id;

  return v_result;
end;
$function$;

revoke all on function public.record_admin_pos_payment_atomic(
  uuid, uuid, numeric, public.payment_method, numeric, text, numeric, numeric, numeric
) from public, anon, authenticated, service_role;

grant execute on function public.record_admin_pos_payment_atomic(
  uuid, uuid, numeric, public.payment_method, numeric, text, numeric, numeric, numeric
) to authenticated;

revoke all on function public.get_admin_pos_payment_request_status_atomic(
  uuid, uuid, numeric, public.payment_method, numeric, text, numeric, numeric, numeric
) from public, anon, authenticated, service_role;

grant execute on function public.get_admin_pos_payment_request_status_atomic(
  uuid, uuid, numeric, public.payment_method, numeric, text, numeric, numeric, numeric
) to authenticated;

revoke all on function public.cancel_admin_pos_payment_request_atomic(
  uuid, uuid, numeric, public.payment_method, numeric, text, numeric, numeric, numeric, text
) from public, anon, authenticated, service_role;

grant execute on function public.cancel_admin_pos_payment_request_atomic(
  uuid, uuid, numeric, public.payment_method, numeric, text, numeric, numeric, numeric, text
) to authenticated;

comment on function public.record_admin_pos_payment_atomic(
  uuid, uuid, numeric, public.payment_method, numeric, text, numeric, numeric, numeric
) is 'FIN-FIX-006D: atomic non-Stripe POS payment with durable replay and cancelled-request rejection.';

comment on function public.get_admin_pos_payment_request_status_atomic(
  uuid, uuid, numeric, public.payment_method, numeric, text, numeric, numeric, numeric
) is 'FIN-FIX-006D: authoritative request state lookup for non-Stripe POS atomic requests.';

comment on function public.cancel_admin_pos_payment_request_atomic(
  uuid, uuid, numeric, public.payment_method, numeric, text, numeric, numeric, numeric, text
) is 'FIN-FIX-006D: durable cancellation marker for non-Stripe POS atomic requests.';

commit;
