\set ON_ERROR_STOP on
create schema extensions;
create role anon;
create role authenticated;
create role service_role;
create table public.customers (id uuid primary key, full_name text, phone text);
create table public.products (id uuid primary key, name text);
create table public.bookings (
  id uuid primary key, status text, customer_id uuid,
  balance_due numeric, delivery_date date, pickup_date date, event_date date,
  setup_address text, setup_city text, setup_state text, setup_zip text,
  delivery_window_start time, delivery_window_end time,
  pickup_window_start time, pickup_window_end time,
  event_start_time time, event_end_time time
);
create table public.booking_items (
  id uuid primary key, booking_id uuid, product_id uuid, quantity integer, created_at timestamptz
);
create table public.route_stops (
  id bigint generated always as identity primary key,
  booking_id uuid, stop_date date, stop_type text, status text,
  customer_name text, customer_phone text, address text, city text, state text, zip text,
  scheduled_start_time time, scheduled_end_time time, driver_name text, truck_name text,
  items_summary text, setup_notes text, pickup_notes text,
  balance_due numeric, sort_order integer, updated_at timestamptz
);
create function public.sync_booking_route_stops_after_external_payment(uuid)
returns jsonb language sql security definer set search_path = public, extensions
as $$ select '{"success":false,"status":"original"}'::jsonb $$;
revoke all on function public.sync_booking_route_stops_after_external_payment(uuid) from public, anon, authenticated;
grant execute on function public.sync_booking_route_stops_after_external_payment(uuid) to service_role;

create table public.test_original_function as
select proowner, proacl from pg_proc
where oid = 'public.sync_booking_route_stops_after_external_payment(uuid)'::regprocedure;

insert into public.customers values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Example', '555');
insert into public.products values ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'Tent');
insert into public.bookings (id, status, customer_id, balance_due, event_date, event_start_time, event_end_time)
values
  ('00000000-0000-4000-8000-000000000001', 'booked', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 6.70, '2030-01-02', '10:00', '17:00'),
  ('00000000-0000-4000-8000-000000000002', 'confirmed', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 40, '2030-01-02', '10:00', '17:00'),
  ('00000000-0000-4000-8000-000000000003', 'booked', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 50, '2030-01-02', '10:00', '17:00'),
  ('00000000-0000-4000-8000-000000000004', 'draft', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 5, '2030-01-02', '10:00', '17:00'),
  ('00000000-0000-4000-8000-000000000005', 'booked', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 25, '2030-01-02', '10:00', '17:00'),
  ('00000000-0000-4000-8000-000000000006', 'inventory_reserved', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 3.70, '2030-01-02', '10:00', '17:00'),
  ('00000000-0000-4000-8000-000000000007', 'inventory_reserved', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 3.70, '2030-01-02', '10:00', '17:00'),
  ('00000000-0000-4000-8000-000000000008', 'inventory_reserved', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 3.70, '2030-01-02', '10:00', '17:00');
insert into public.booking_items values ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', '00000000-0000-4000-8000-000000000002', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 2, now());
insert into public.route_stops (booking_id, stop_type, status, balance_due, updated_at)
select '00000000-0000-4000-8000-000000000001'::uuid, 'delivery', status, 123, '2020-01-01'::timestamptz
from unnest(array['scheduled','on_the_way','arrived','installed','cancelled','failed','completed']) as status;
insert into public.route_stops (booking_id, stop_type, status, balance_due, updated_at)
values ('00000000-0000-4000-8000-000000000001', 'pickup', 'scheduled', 88, '2020-01-01');
insert into public.route_stops (booking_id, stop_type, status, balance_due, updated_at)
values ('00000000-0000-4000-8000-000000000001', 'delivery', 'scheduled', null, '2020-01-01');
insert into public.route_stops (booking_id, stop_type, status, balance_due, updated_at)
select '00000000-0000-4000-8000-000000000005'::uuid, 'delivery', status, 123, '2020-01-01'::timestamptz
from unnest(array['cancelled','failed']) as status;
insert into public.route_stops (booking_id, stop_type, status, balance_due, updated_at)
select '00000000-0000-4000-8000-000000000006'::uuid, 'delivery', status, 4.70, '2020-01-01'::timestamptz
from unnest(array['scheduled','on_the_way','arrived','installed','cancelled','failed','completed']) as status;
insert into public.route_stops (booking_id, stop_type, status, balance_due, updated_at)
values
  ('00000000-0000-4000-8000-000000000006', 'delivery', 'scheduled', null, '2020-01-01'),
  ('00000000-0000-4000-8000-000000000006', 'pickup', 'scheduled', 88, '2020-01-01'),
  ('00000000-0000-4000-8000-000000000008', 'delivery', 'scheduled', 4.70, '2020-01-01'),
  ('00000000-0000-4000-8000-000000000004', 'delivery', 'scheduled', 7, '2020-01-01');

create table public.test_route_stop_updates (stop_id bigint);
create function public.test_track_route_stop_update() returns trigger language plpgsql as $$
begin
  insert into public.test_route_stop_updates values (new.id);
  return new;
end;
$$;
create trigger test_track_route_stop_update after update on public.route_stops
for each row execute function public.test_track_route_stop_update();