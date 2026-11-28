begin;

create or replace function public.inventory_item_is_public(p_inventory_item_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select
    exists (
      select 1 from public.products p
      where p.inventory_item_id = p_inventory_item_id and p.active = true
    )
    or exists (
      select 1
      from public.inventory_recipes r
      join public.products p on p.id = r.product_id
      where r.inventory_item_id = p_inventory_item_id and p.active = true
    )
    or exists (
      select 1
      from public.product_inventory_components component
      join public.products p on p.id = component.product_id
      where component.inventory_item_id = p_inventory_item_id and p.active = true
    )
    or exists (
      select 1
      from public.modifier_group_options mgo
      join public.product_modifier_groups pmg on pmg.modifier_group_id = mgo.modifier_group_id
      join public.products p on p.id = pmg.product_id
      where mgo.inventory_item_id = p_inventory_item_id
        and mgo.active = true and pmg.active = true and p.active = true
    );
$$;

revoke all on function public.inventory_item_is_public(uuid) from public, anon;
grant execute on function public.inventory_item_is_public(uuid) to authenticated, service_role;

-- Dashboard reads use the signed-in user's JWT so RLS remains the authority.
-- PostgreSQL table privileges are required before those policies can run.
grant select on table
  public.booking_items,
  public.booking_modifiers,
  public.inventory_reservations,
  public.inventory_units,
  public.inventory_items,
  public.inventory_categories,
  public.products,
  public.modifiers,
  public.modifier_groups,
  public.warehouse_locations,
  public.notification_deliveries,
  public.crm_conversations,
  public.crm_messages,
  public.tax_rates_cache
to authenticated;

drop policy if exists notification_deliveries_staff_all on public.notification_deliveries;

drop policy if exists crm_conversations_manage_crm_staff on public.crm_conversations;
drop policy if exists crm_conversations_select_crm_staff on public.crm_conversations;
drop policy if exists crm_conversations_select_by_permission on public.crm_conversations;
drop policy if exists crm_conversations_insert_by_permission on public.crm_conversations;
drop policy if exists crm_conversations_update_by_permission on public.crm_conversations;
drop policy if exists crm_conversations_delete_by_permission on public.crm_conversations;
create policy crm_conversations_select_by_permission
on public.crm_conversations for select to authenticated
using (public.current_user_has_app_permission('customers.view'));
create policy crm_conversations_insert_by_permission
on public.crm_conversations for insert to authenticated
with check (public.current_user_has_app_permission('customers.edit'));
create policy crm_conversations_update_by_permission
on public.crm_conversations for update to authenticated
using (public.current_user_has_app_permission('customers.edit'))
with check (public.current_user_has_app_permission('customers.edit'));
create policy crm_conversations_delete_by_permission
on public.crm_conversations for delete to authenticated
using (public.current_user_has_app_permission('customers.edit'));

drop policy if exists crm_messages_manage_crm_staff on public.crm_messages;
drop policy if exists crm_messages_select_crm_staff on public.crm_messages;
drop policy if exists crm_messages_select_by_permission on public.crm_messages;
drop policy if exists crm_messages_insert_by_permission on public.crm_messages;
drop policy if exists crm_messages_update_by_permission on public.crm_messages;
drop policy if exists crm_messages_delete_by_permission on public.crm_messages;
create policy crm_messages_select_by_permission
on public.crm_messages for select to authenticated
using (public.current_user_has_app_permission('customers.view'));
create policy crm_messages_insert_by_permission
on public.crm_messages for insert to authenticated
with check (public.current_user_has_app_permission('customers.edit'));
create policy crm_messages_update_by_permission
on public.crm_messages for update to authenticated
using (public.current_user_has_app_permission('customers.edit'))
with check (public.current_user_has_app_permission('customers.edit'));
create policy crm_messages_delete_by_permission
on public.crm_messages for delete to authenticated
using (public.current_user_has_app_permission('customers.edit'));

drop policy if exists products_select_active_or_catalog_staff on public.products;
drop policy if exists products_select_active_or_catalog_permission on public.products;
create policy products_select_active_or_catalog_permission
on public.products for select to authenticated
using (active = true or public.current_user_has_app_permission('catalog.view'));

drop policy if exists modifier_groups_select_active_or_catalog_staff on public.modifier_groups;
drop policy if exists modifier_groups_select_active_or_catalog_permission on public.modifier_groups;
create policy modifier_groups_select_active_or_catalog_permission
on public.modifier_groups for select to authenticated
using (active = true or public.current_user_has_app_permission('catalog.view'));

drop policy if exists inventory_categories_manage_inventory_staff on public.inventory_categories;
drop policy if exists inventory_categories_select_by_permission on public.inventory_categories;
drop policy if exists inventory_categories_insert_by_permission on public.inventory_categories;
drop policy if exists inventory_categories_update_by_permission on public.inventory_categories;
drop policy if exists inventory_categories_delete_by_permission on public.inventory_categories;
create policy inventory_categories_select_by_permission
on public.inventory_categories for select to authenticated
using (public.current_user_has_app_permission('inventory.view'));
create policy inventory_categories_insert_by_permission
on public.inventory_categories for insert to authenticated
with check (public.current_user_has_app_permission('inventory.edit'));
create policy inventory_categories_update_by_permission
on public.inventory_categories for update to authenticated
using (public.current_user_has_app_permission('inventory.edit'))
with check (public.current_user_has_app_permission('inventory.edit'));
create policy inventory_categories_delete_by_permission
on public.inventory_categories for delete to authenticated
using (public.current_user_has_app_permission('inventory.edit'));

drop policy if exists warehouse_locations_select_staff on public.warehouse_locations;
drop policy if exists warehouse_locations_insert_inventory_staff on public.warehouse_locations;
drop policy if exists warehouse_locations_update_inventory_staff on public.warehouse_locations;
drop policy if exists warehouse_locations_delete_inventory_staff on public.warehouse_locations;
drop policy if exists warehouse_locations_select_by_permission on public.warehouse_locations;
drop policy if exists warehouse_locations_insert_by_permission on public.warehouse_locations;
drop policy if exists warehouse_locations_update_by_permission on public.warehouse_locations;
drop policy if exists warehouse_locations_delete_by_permission on public.warehouse_locations;
create policy warehouse_locations_select_by_permission
on public.warehouse_locations for select to authenticated
using (
  public.current_user_has_app_permission('inventory.view')
  or public.current_user_has_app_permission('routes.view')
);
create policy warehouse_locations_insert_by_permission
on public.warehouse_locations for insert to authenticated
with check (public.current_user_has_app_permission('inventory.edit'));
create policy warehouse_locations_update_by_permission
on public.warehouse_locations for update to authenticated
using (public.current_user_has_app_permission('inventory.edit'))
with check (public.current_user_has_app_permission('inventory.edit'));
create policy warehouse_locations_delete_by_permission
on public.warehouse_locations for delete to authenticated
using (public.current_user_has_app_permission('inventory.edit'));

-- Replace legacy "any staff" policies with permission-based boundaries.
drop policy if exists "Staff full access booking_items" on public.booking_items;
drop policy if exists booking_items_select_staff_all on public.booking_items;
drop policy if exists booking_items_insert_staff_all on public.booking_items;
drop policy if exists booking_items_select_by_permission on public.booking_items;
drop policy if exists booking_items_insert_by_permission on public.booking_items;
drop policy if exists booking_items_update_by_permission on public.booking_items;
drop policy if exists booking_items_delete_by_permission on public.booking_items;
create policy booking_items_select_by_permission
on public.booking_items for select to authenticated
using (public.current_user_has_app_permission('bookings.view'));
create policy booking_items_insert_by_permission
on public.booking_items for insert to authenticated
with check (
  public.current_user_has_app_permission('bookings.create')
  or public.current_user_has_app_permission('bookings.edit')
);
create policy booking_items_update_by_permission
on public.booking_items for update to authenticated
using (public.current_user_has_app_permission('bookings.edit'))
with check (public.current_user_has_app_permission('bookings.edit'));
create policy booking_items_delete_by_permission
on public.booking_items for delete to authenticated
using (public.current_user_has_app_permission('bookings.edit'));

drop policy if exists "Staff full access booking_modifiers" on public.booking_modifiers;
drop policy if exists booking_modifiers_select_staff_all on public.booking_modifiers;
drop policy if exists booking_modifiers_insert_staff_all on public.booking_modifiers;
drop policy if exists booking_modifiers_select_by_permission on public.booking_modifiers;
drop policy if exists booking_modifiers_insert_by_permission on public.booking_modifiers;
drop policy if exists booking_modifiers_update_by_permission on public.booking_modifiers;
drop policy if exists booking_modifiers_delete_by_permission on public.booking_modifiers;
create policy booking_modifiers_select_by_permission
on public.booking_modifiers for select to authenticated
using (public.current_user_has_app_permission('bookings.view'));
create policy booking_modifiers_insert_by_permission
on public.booking_modifiers for insert to authenticated
with check (
  public.current_user_has_app_permission('bookings.create')
  or public.current_user_has_app_permission('bookings.edit')
);
create policy booking_modifiers_update_by_permission
on public.booking_modifiers for update to authenticated
using (public.current_user_has_app_permission('bookings.edit'))
with check (public.current_user_has_app_permission('bookings.edit'));
create policy booking_modifiers_delete_by_permission
on public.booking_modifiers for delete to authenticated
using (public.current_user_has_app_permission('bookings.edit'));

drop policy if exists "Staff full access inventory_reservations" on public.inventory_reservations;
drop policy if exists inventory_reservations_select_staff_all on public.inventory_reservations;
drop policy if exists inventory_reservations_select_authenticated_active on public.inventory_reservations;
drop policy if exists inventory_reservations_insert_staff_all on public.inventory_reservations;
drop policy if exists inventory_reservations_select_by_permission on public.inventory_reservations;
drop policy if exists inventory_reservations_insert_by_permission on public.inventory_reservations;
drop policy if exists inventory_reservations_update_by_permission on public.inventory_reservations;
drop policy if exists inventory_reservations_delete_by_permission on public.inventory_reservations;
create policy inventory_reservations_select_by_permission
on public.inventory_reservations for select to authenticated
using (public.current_user_has_app_permission('inventory.view'));
create policy inventory_reservations_insert_by_permission
on public.inventory_reservations for insert to authenticated
with check (public.current_user_has_app_permission('inventory.edit'));
create policy inventory_reservations_update_by_permission
on public.inventory_reservations for update to authenticated
using (public.current_user_has_app_permission('inventory.edit'))
with check (public.current_user_has_app_permission('inventory.edit'));
create policy inventory_reservations_delete_by_permission
on public.inventory_reservations for delete to authenticated
using (public.current_user_has_app_permission('inventory.edit'));

drop policy if exists inventory_units_select_staff_all on public.inventory_units;
drop policy if exists inventory_units_select_customer_active_main_products on public.inventory_units;
drop policy if exists inventory_units_select_customer_active_products on public.inventory_units;
drop policy if exists inventory_units_select_public_catalog on public.inventory_units;
drop policy if exists inventory_units_select_by_permission on public.inventory_units;
create policy inventory_units_select_public_catalog
on public.inventory_units for select to authenticated
using (public.inventory_item_is_public(inventory_item_id));
create policy inventory_units_select_by_permission
on public.inventory_units for select to authenticated
using (public.current_user_has_app_permission('inventory.view'));

drop policy if exists "Staff full access inventory_items" on public.inventory_items;
drop policy if exists inventory_items_select_staff_all on public.inventory_items;
drop policy if exists inventory_items_select_customer_active_main_products on public.inventory_items;
drop policy if exists inventory_items_select_customer_active_recipes on public.inventory_items;
drop policy if exists inventory_items_select_staff_or_active_modifiers on public.inventory_items;
drop policy if exists inventory_items_select_staff_or_active_product_components on public.inventory_items;
drop policy if exists inventory_items_select_active_modifiers on public.inventory_items;
drop policy if exists inventory_items_select_active_product_components on public.inventory_items;
drop policy if exists inventory_items_select_public_catalog on public.inventory_items;
drop policy if exists inventory_items_select_by_permission on public.inventory_items;
create policy inventory_items_select_public_catalog
on public.inventory_items for select to authenticated
using (public.inventory_item_is_public(id));
create policy inventory_items_select_by_permission
on public.inventory_items for select to authenticated
using (public.current_user_has_app_permission('inventory.view'));

drop policy if exists tax_rates_cache_select_authenticated on public.tax_rates_cache;
drop policy if exists tax_rates_cache_select_financial_staff on public.tax_rates_cache;
create policy tax_rates_cache_select_financial_staff
on public.tax_rates_cache for select to authenticated
using (public.current_user_has_app_permission('bookings.view_financials'));

commit;
