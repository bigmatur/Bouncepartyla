-- The new-booking page verifies bookings.create before loading the customer
-- picker through the server-only service client. Migration 168 intentionally
-- removed the broad authenticated SELECT grant, so keep contact data behind
-- the trusted server boundary instead of reopening it to browser sessions.
grant select on table public.customers to service_role;
