-- FIN-FIX-006C: Atomic POS concurrency guard. REVIEW CANDIDATE.
-- Preserve existing payment journal and immutable request replay.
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

-- Preserve the existing idempotency journal.
drop function public.record_admin_pos_payment_atomic(
  uuid, uuid, numeric, public.payment_method, numeric, text
);

create function public.record_admin_pos_payment_atomic(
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
begin
  -- auth.uid is the verified JWT subject, never a client-supplied actor.
  -- Narrow authorization: active staff with payments.create only.
  -- The derived delivery balance is an internal side effect, not routes.edit.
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

  -- Reserve the key in this transaction. A concurrent duplicate waits for
  -- the same key to commit/rollback; payment and journal never commit apart.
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
    or v_request.request_payload is distinct from v_payload
  then
    raise exception using
      errcode = '22023', message = 'Payment request ID conflict.';
  end if;

  if v_request.result_payload is not null then
    -- Original response, not current booking state: retry is not a new payment.
    return v_request.result_payload;
  end if;

  -- Serialize calls to this RPC on the same booking. Other legacy writers
  -- have not yet been migrated to a common locking/idempotency contract.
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
      'requestId', p_request_id,
      'bookingId', p_booking_id
    );
    update public.admin_pos_payment_requests
      set result_payload = v_result
      where request_id = p_request_id;
    return v_result;
  end if;


  -- Existing payments_after_change trigger computes authoritative totals
  -- from paid ledger rows excluding tips. Do not subtract the payment again.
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

  -- Derived financial field only. Preserve driver collection flags,
  -- pickup balance, statuses, and cancelled/failed deliveries.
  -- No existing eligible delivery is legitimate.
  update public.route_stops
    set balance_due = v_booking.balance_due
    where booking_id = p_booking_id
      and stop_type = 'delivery'
      and status not in ('cancelled', 'failed')
      and balance_due is distinct from v_booking.balance_due;

  -- Catch an unexpected trigger suppressing or altering the derived update.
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

-- Create and grant in the same transaction: no PUBLIC execute window.
revoke all on function public.record_admin_pos_payment_atomic(
  uuid, uuid, numeric, public.payment_method, numeric, text, numeric, numeric, numeric
) from public, anon, authenticated, service_role;

grant execute on function public.record_admin_pos_payment_atomic(
  uuid, uuid, numeric, public.payment_method, numeric, text, numeric, numeric, numeric
) to authenticated;

comment on function public.record_admin_pos_payment_atomic(
  uuid, uuid, numeric, public.payment_method, numeric, text, numeric, numeric, numeric
) is 'FIN-FIX-006C: authenticated staff non-Stripe POS payment, immutable request replay and derived delivery balance. No discount writes.';

commit;
