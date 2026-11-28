-- Booking creation has already enforced bookings.create before reaching the
-- server-only customer adapter. Keep the customers table closed to direct
-- authenticated access while allowing that trusted workflow to resolve,
-- create, and update the selected customer.

grant select, insert, update on table public.customers to service_role;

notify pgrst, 'reload schema';
