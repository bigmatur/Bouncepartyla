-- The new-booking page verifies bookings.create before loading these server-only
-- reference/configuration rows. Keep the browser role restricted and let the
-- already-authorized server page read only the dependencies it needs.
grant select on table public.categories to service_role;
grant select on table public.product_modifier_groups to service_role;
grant select on table public.modifier_groups to service_role;
grant select on table public.modifier_group_options to service_role;
grant select on table public.warehouse_working_hours to service_role;
grant select on table public.warehouse_working_hour_exceptions to service_role;
grant select on table public.payment_method_settings to service_role;
grant select on table public.payment_pos_settings to service_role;
grant select on table public.booking_contract_settings to service_role;
