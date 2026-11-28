begin;

grant select on table
  public.booking_photos,
  public.booking_checklist_items,
  public.handover_documents,
  public.inventory_cleaning_tasks,
  public.product_inventory_components,
  public.staff_time_entries
to authenticated;

drop policy if exists booking_checklist_items_select_inventory_staff on public.booking_checklist_items;
drop policy if exists booking_checklist_items_select_route_staff on public.booking_checklist_items;
drop policy if exists booking_checklist_items_select_by_permission on public.booking_checklist_items;
create policy booking_checklist_items_select_by_permission
on public.booking_checklist_items for select to authenticated
using (
  public.current_user_has_app_permission('routes.view')
  or public.current_user_has_app_permission('inventory.view')
  or public.current_driver_has_booking(booking_id)
);

drop policy if exists "Staff full access booking_photos" on public.booking_photos;
drop policy if exists booking_photos_select_by_permission on public.booking_photos;
create policy booking_photos_select_by_permission
on public.booking_photos for select to authenticated
using (public.current_user_has_app_permission('bookings.view'));

drop policy if exists inventory_cleaning_tasks_staff_all on public.inventory_cleaning_tasks;
drop policy if exists inventory_cleaning_tasks_select_by_permission on public.inventory_cleaning_tasks;
drop policy if exists inventory_cleaning_tasks_insert_by_permission on public.inventory_cleaning_tasks;
drop policy if exists inventory_cleaning_tasks_update_by_permission on public.inventory_cleaning_tasks;
drop policy if exists inventory_cleaning_tasks_delete_by_permission on public.inventory_cleaning_tasks;
create policy inventory_cleaning_tasks_select_by_permission
on public.inventory_cleaning_tasks for select to authenticated
using (public.current_user_has_app_permission('inventory.view'));
create policy inventory_cleaning_tasks_insert_by_permission
on public.inventory_cleaning_tasks for insert to authenticated
with check (public.current_user_has_app_permission('inventory.edit'));
create policy inventory_cleaning_tasks_update_by_permission
on public.inventory_cleaning_tasks for update to authenticated
using (public.current_user_has_app_permission('inventory.edit'))
with check (public.current_user_has_app_permission('inventory.edit'));
create policy inventory_cleaning_tasks_delete_by_permission
on public.inventory_cleaning_tasks for delete to authenticated
using (public.current_user_has_app_permission('inventory.edit'));

drop policy if exists handover_documents_staff_select on public.handover_documents;
drop policy if exists handover_documents_select_by_permission on public.handover_documents;
create policy handover_documents_select_by_permission
on public.handover_documents for select to authenticated
using (public.current_user_has_app_permission('routes.view'));

drop policy if exists product_inventory_components_select_active_or_catalog_staff on public.product_inventory_components;
drop policy if exists product_inventory_components_select_by_permission on public.product_inventory_components;
create policy product_inventory_components_select_by_permission
on public.product_inventory_components for select to authenticated
using (
  public.current_user_has_app_permission('catalog.view')
  or public.current_user_has_app_permission('inventory.view')
  or exists (
    select 1 from public.products p
    where p.id = product_inventory_components.product_id and p.active = true
  )
);

commit;
