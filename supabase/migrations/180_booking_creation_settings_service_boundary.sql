-- createBookingAction verifies bookings.create before it reads these settings.
-- Keep the browser-facing authenticated role restricted and expose only the
-- configuration needed by the already-authorized server-side booking workflow.
grant select on table public.booking_contract_settings to service_role;
grant select on table public.booking_receipt_design_settings to service_role;
