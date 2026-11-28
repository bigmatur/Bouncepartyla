-- REVIEW ONLY. Do not apply without explicit approval.
--
-- Purpose:
-- 1) Enforce DB-level permissions for payments/contracts CRUD paths.
-- 2) Prevent direct authenticated reads of sensitive columns on bookings/customers.
-- 3) Provide narrow trusted RPC boundaries for sensitive reads and financial reports.
--
-- Compatibility impact:
-- - Authenticated direct selects of protected columns will fail after apply.
-- - Client code must use protected RPCs or trusted server boundary.
-- - Service-role workflows (Stripe/webhooks/server jobs) remain valid.
--
-- Required order:
-- - Apply after 153_effective_permission_helpers_REVIEW.sql.
--
-- Rollback:
-- - Drop added policies/functions and restore prior grants if needed.

begin;

-- ---------------------------------------------------------------------------
-- Ensure RLS on financial core tables.
-- ---------------------------------------------------------------------------
alter table if exists public.payments enable row level security;
alter table if exists public.contracts enable row level security;

-- ---------------------------------------------------------------------------
-- Payments policies by fine-grained permission.
-- ---------------------------------------------------------------------------

drop policy if exists "Staff full access payments" on public.payments;
drop policy if exists payments_manage_staff on public.payments;

drop policy if exists payments_select_by_permission on public.payments;
create policy payments_select_by_permission
on public.payments
for select
to authenticated
using (
  public.current_user_has_app_permission('payments.view')
);

drop policy if exists payments_insert_by_permission on public.payments;
create policy payments_insert_by_permission
on public.payments
for insert
to authenticated
with check (
  public.current_user_has_app_permission('payments.create')
);

drop policy if exists payments_update_by_permission on public.payments;
create policy payments_update_by_permission
on public.payments
for update
to authenticated
using (
  public.current_user_has_app_permission('payments.edit')
  or public.current_user_has_app_permission('payments.refund')
)
with check (
  public.current_user_has_app_permission('payments.edit')
  or public.current_user_has_app_permission('payments.refund')
);

drop policy if exists payments_delete_by_permission on public.payments;
create policy payments_delete_by_permission
on public.payments
for delete
to authenticated
using (
  public.current_user_has_app_permission('payments.edit')
);

-- Refine refund mutation checks for update intent.
create or replace function public.guard_payment_update_permission()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_jwt_role text := coalesce(current_setting('request.jwt.claim.role', true), '');
  v_can_edit boolean := public.current_user_has_app_permission('payments.edit');
  v_can_refund boolean := public.current_user_has_app_permission('payments.refund');
begin
  if v_jwt_role = 'service_role' then
    return new;
  end if;

  if lower(coalesce(new.status, '')) = 'refunded'
     and lower(coalesce(old.status, '')) <> 'refunded' then
    if not v_can_refund then
      raise exception 'Missing permission: payments.refund';
    end if;
    return new;
  end if;

  if not v_can_edit then
    raise exception 'Missing permission: payments.edit';
  end if;

  return new;
end;
$$;

drop trigger if exists trg_guard_payment_update_permission on public.payments;
create trigger trg_guard_payment_update_permission
before update on public.payments
for each row execute function public.guard_payment_update_permission();

-- ---------------------------------------------------------------------------
-- Contracts policies by fine-grained permission.
-- ---------------------------------------------------------------------------

drop policy if exists "Staff full access contracts" on public.contracts;
drop policy if exists contracts_manage_staff on public.contracts;

drop policy if exists contracts_select_by_permission on public.contracts;
create policy contracts_select_by_permission
on public.contracts
for select
to authenticated
using (
  public.current_user_has_app_permission('contracts.view')
);

drop policy if exists contracts_insert_by_permission on public.contracts;
create policy contracts_insert_by_permission
on public.contracts
for insert
to authenticated
with check (
  public.current_user_has_app_permission('contracts.send')
  or public.current_user_has_app_permission('contracts.edit')
);

drop policy if exists contracts_update_by_permission on public.contracts;
create policy contracts_update_by_permission
on public.contracts
for update
to authenticated
using (
  public.current_user_has_app_permission('contracts.send')
  or public.current_user_has_app_permission('contracts.edit')
)
with check (
  public.current_user_has_app_permission('contracts.send')
  or public.current_user_has_app_permission('contracts.edit')
);

drop policy if exists contracts_delete_by_permission on public.contracts;
create policy contracts_delete_by_permission
on public.contracts
for delete
to authenticated
using (
  public.current_user_has_app_permission('contracts.edit')
);

-- ---------------------------------------------------------------------------
-- Sensitive column protection (column-level privileges).
-- RLS protects rows only; these revokes protect sensitive columns.
-- ---------------------------------------------------------------------------

revoke select (internal_notes, subtotal, modifiers_total, delivery_fee, discount_amount, taxable_amount, tax_rate, tax_amount, total_amount, deposit_amount, amount_paid, balance_due, payment_status, contract_status)
on public.bookings
from authenticated;

revoke select (phone, email, default_address, default_city, default_state, default_zip, warning_notes)
on public.customers
from authenticated;

-- ---------------------------------------------------------------------------
-- Narrow trusted RPC boundaries for sensitive reads.
-- ---------------------------------------------------------------------------

create or replace function public.get_booking_sensitive_snapshot(
  p_booking_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_jwt_role text := coalesce(current_setting('request.jwt.claim.role', true), '');
  v_booking record;
  v_out jsonb := '{}'::jsonb;
begin
  if p_booking_id is null then
    raise exception 'booking_id is required';
  end if;

  if v_jwt_role <> 'service_role' and auth.uid() is null then
    raise exception 'authentication required';
  end if;

  if v_jwt_role <> 'service_role' and not public.current_user_has_app_permission('bookings.view') then
    raise exception 'Missing permission: bookings.view';
  end if;

  select b.id, b.internal_notes, b.subtotal, b.modifiers_total, b.delivery_fee,
         b.discount_amount, b.taxable_amount, b.tax_rate, b.tax_amount,
         b.total_amount, b.deposit_amount, b.amount_paid, b.balance_due,
         b.payment_status, b.contract_status
    into v_booking
  from public.bookings b
  where b.id = p_booking_id;

  if not found then
    return jsonb_build_object('found', false);
  end if;

  v_out := jsonb_build_object('found', true, 'booking_id', v_booking.id);

  if v_jwt_role = 'service_role' or public.current_user_has_app_permission('bookings.view_internal_notes') then
    v_out := v_out || jsonb_build_object('internal_notes', v_booking.internal_notes);
  end if;

  if v_jwt_role = 'service_role'
     or (public.current_user_has_app_permission('bookings.view_financials') and public.current_user_has_app_permission('payments.view')) then
    v_out := v_out || jsonb_build_object(
      'subtotal', v_booking.subtotal,
      'modifiers_total', v_booking.modifiers_total,
      'delivery_fee', v_booking.delivery_fee,
      'discount_amount', v_booking.discount_amount,
      'taxable_amount', v_booking.taxable_amount,
      'tax_rate', v_booking.tax_rate,
      'tax_amount', v_booking.tax_amount,
      'total_amount', v_booking.total_amount,
      'deposit_amount', v_booking.deposit_amount,
      'amount_paid', v_booking.amount_paid,
      'balance_due', v_booking.balance_due,
      'payment_status', v_booking.payment_status,
      'contract_status', v_booking.contract_status
    );
  end if;

  return v_out;
end;
$$;

revoke all on function public.get_booking_sensitive_snapshot(uuid) from public, anon;
grant execute on function public.get_booking_sensitive_snapshot(uuid) to authenticated;
grant execute on function public.get_booking_sensitive_snapshot(uuid) to service_role;

create or replace function public.get_customer_contact_snapshot(
  p_customer_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_jwt_role text := coalesce(current_setting('request.jwt.claim.role', true), '');
  v_customer record;
begin
  if p_customer_id is null then
    raise exception 'customer_id is required';
  end if;

  if v_jwt_role <> 'service_role' and auth.uid() is null then
    raise exception 'authentication required';
  end if;

  if v_jwt_role <> 'service_role' and not public.current_user_has_app_permission('customers.view_contact_data') then
    raise exception 'Missing permission: customers.view_contact_data';
  end if;

  select c.id, c.phone, c.email, c.default_address, c.default_city, c.default_state, c.default_zip, c.warning_notes
    into v_customer
  from public.customers c
  where c.id = p_customer_id;

  if not found then
    return jsonb_build_object('found', false);
  end if;

  return jsonb_build_object(
    'found', true,
    'customer_id', v_customer.id,
    'phone', v_customer.phone,
    'email', v_customer.email,
    'default_address', v_customer.default_address,
    'default_city', v_customer.default_city,
    'default_state', v_customer.default_state,
    'default_zip', v_customer.default_zip,
    'warning_notes', v_customer.warning_notes
  );
end;
$$;

revoke all on function public.get_customer_contact_snapshot(uuid) from public, anon;
grant execute on function public.get_customer_contact_snapshot(uuid) to authenticated;
grant execute on function public.get_customer_contact_snapshot(uuid) to service_role;

create or replace function public.get_financial_report_bookings(
  p_from date,
  p_to date
)
returns table (
  booking_id uuid,
  event_date date,
  total_amount numeric,
  amount_paid numeric,
  balance_due numeric,
  payment_status text,
  contract_status text
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_jwt_role text := coalesce(current_setting('request.jwt.claim.role', true), '');
begin
  if v_jwt_role <> 'service_role' and auth.uid() is null then
    raise exception 'authentication required';
  end if;

  if v_jwt_role <> 'service_role' and not public.current_user_has_app_permission('reports.financial') then
    raise exception 'Missing permission: reports.financial';
  end if;

  return query
  select
    b.id,
    b.event_date,
    b.total_amount,
    b.amount_paid,
    b.balance_due,
    b.payment_status::text,
    b.contract_status::text
  from public.bookings b
  where (p_from is null or b.event_date >= p_from)
    and (p_to is null or b.event_date <= p_to)
  order by b.event_date desc, b.id;
end;
$$;

revoke all on function public.get_financial_report_bookings(date, date) from public, anon;
grant execute on function public.get_financial_report_bookings(date, date) to authenticated;
grant execute on function public.get_financial_report_bookings(date, date) to service_role;

notify pgrst, 'reload schema';

commit;
