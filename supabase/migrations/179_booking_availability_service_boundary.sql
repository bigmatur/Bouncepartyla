-- Availability checks run only after bookings.create authorization. The
-- server needs reservation reads to calculate overlapping stock safely.
grant select on table public.inventory_reservations to service_role;
