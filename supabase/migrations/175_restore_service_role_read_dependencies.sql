begin;

-- Trusted server-side pages already authorize the signed-in user before using
-- createServiceClient(). These explicit grants restore only the read
-- dependencies those pages need; they do not grant anything to anon or
-- authenticated roles and do not add write privileges.
grant select on table
  public.booking_items,
  public.booking_modifiers,
  public.booking_photos,
  public.booking_price_calculations,
  public.crm_conversations,
  public.crm_messages,
  public.drivers,
  public.handover_documents,
  public.integration_connections,
  public.inventory_categories,
  public.inventory_cleaning_tasks,
  public.inventory_items,
  public.inventory_units,
  public.modifiers,
  public.product_inventory_components,
  public.products,
  public.staff_time_entries,
  public.system_settings,
  public.warehouse_locations
to service_role;

commit;
