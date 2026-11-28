-- Canonical booking pricing is calculated only on the server. Grant the
-- service role the narrow configuration/cache access required by that path.
grant select on table public.business_settings to service_role;
grant select on table public.delivery_zip_zones to service_role;
grant select on table public.delivery_radius_zones to service_role;
grant select on table public.delivery_zones to service_role;
grant select on table public.tax_rates_cache to service_role;
grant insert on table public.tax_rate_cache to service_role;
