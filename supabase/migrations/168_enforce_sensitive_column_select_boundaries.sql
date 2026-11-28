-- Enforce sensitive-column boundaries for authenticated sessions.
--
-- Why this exists:
-- Column-level REVOKE does not override table-level SELECT. Existing broad
-- table grants on bookings/customers allowed direct reads of sensitive columns.
-- This migration removes table-level SELECT and grants explicit safe columns.

begin;

revoke select on table public.bookings from authenticated;
revoke select on table public.customers from authenticated;

do $$
declare
  v_booking_safe_cols text;
  v_customer_safe_cols text;
begin
  select string_agg(format('%I', c.column_name), ', ' order by c.ordinal_position)
    into v_booking_safe_cols
  from information_schema.columns c
  where c.table_schema = 'public'
    and c.table_name = 'bookings'
    and c.column_name not in (
      'internal_notes',
      'subtotal',
      'modifiers_total',
      'delivery_fee',
      'discount_amount',
      'taxable_amount',
      'tax_rate',
      'tax_amount',
      'total_amount',
      'deposit_amount',
      'amount_paid',
      'balance_due',
      'payment_status',
      'contract_status'
    );

  if v_booking_safe_cols is null or length(v_booking_safe_cols) = 0 then
    raise exception '159 failed: no safe columns resolved for public.bookings';
  end if;

  execute format('grant select (%s) on table public.bookings to authenticated', v_booking_safe_cols);

  select string_agg(format('%I', c.column_name), ', ' order by c.ordinal_position)
    into v_customer_safe_cols
  from information_schema.columns c
  where c.table_schema = 'public'
    and c.table_name = 'customers'
    and c.column_name not in (
      'phone',
      'email',
      'default_address',
      'default_city',
      'default_state',
      'default_zip',
      'warning_notes'
    );

  if v_customer_safe_cols is null or length(v_customer_safe_cols) = 0 then
    raise exception '159 failed: no safe columns resolved for public.customers';
  end if;

  execute format('grant select (%s) on table public.customers to authenticated', v_customer_safe_cols);
end;
$$;

notify pgrst, 'reload schema';

commit;
