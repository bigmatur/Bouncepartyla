-- REVIEW ONLY. Do not apply without explicit approval.
--
-- Purpose:
-- 1) Enforce catalog.create/edit/publish/delete at DB policy layer.
-- 2) Enforce inventory mark mutation permissions at DB policy layer.
-- 3) Keep existing customer-facing read policies intact.
--
-- Compatibility impact:
-- - Staff roles relying on broad role-only inventory/catalog writes will be narrowed.
-- - Existing app actions already check these permissions, so expected behavior is preserved.
--
-- Required order:
-- - Apply after 153_effective_permission_helpers_REVIEW.sql.
--
-- Rollback:
-- - Drop new policies/triggers and restore previous role-based manage policies.

begin;

-- ---------------------------------------------------------------------------
-- Catalog mutation policies (fine-grained).
-- ---------------------------------------------------------------------------

drop policy if exists categories_manage_catalog_staff on public.categories;
drop policy if exists products_manage_catalog_staff on public.products;
drop policy if exists modifier_groups_manage_catalog_staff on public.modifier_groups;
drop policy if exists modifier_group_options_manage_catalog_staff on public.modifier_group_options;
drop policy if exists modifiers_manage_catalog_staff on public.modifiers;
drop policy if exists product_modifier_groups_manage_catalog_staff on public.product_modifier_groups;
drop policy if exists product_inventory_components_manage_catalog_staff on public.product_inventory_components;

drop policy if exists categories_insert_catalog_create on public.categories;
drop policy if exists categories_update_catalog_edit on public.categories;
drop policy if exists categories_delete_catalog_delete on public.categories;

drop policy if exists products_insert_catalog_create on public.products;
drop policy if exists products_update_catalog_edit on public.products;
drop policy if exists products_delete_catalog_delete on public.products;

drop policy if exists modifier_groups_insert_catalog_create on public.modifier_groups;
drop policy if exists modifier_groups_update_catalog_edit on public.modifier_groups;
drop policy if exists modifier_groups_delete_catalog_delete on public.modifier_groups;

drop policy if exists modifier_group_options_insert_catalog_create on public.modifier_group_options;
drop policy if exists modifier_group_options_update_catalog_edit on public.modifier_group_options;
drop policy if exists modifier_group_options_delete_catalog_delete on public.modifier_group_options;

drop policy if exists modifiers_insert_catalog_create on public.modifiers;
drop policy if exists modifiers_update_catalog_edit on public.modifiers;
drop policy if exists modifiers_delete_catalog_delete on public.modifiers;

drop policy if exists product_modifier_groups_insert_catalog_create on public.product_modifier_groups;
drop policy if exists product_modifier_groups_update_catalog_edit on public.product_modifier_groups;
drop policy if exists product_modifier_groups_delete_catalog_delete on public.product_modifier_groups;

drop policy if exists product_inventory_components_insert_catalog_create on public.product_inventory_components;
drop policy if exists product_inventory_components_update_catalog_edit on public.product_inventory_components;
drop policy if exists product_inventory_components_delete_catalog_delete on public.product_inventory_components;

create policy categories_insert_catalog_create
on public.categories
for insert
to authenticated
with check (public.current_user_has_app_permission('catalog.create'));

create policy categories_update_catalog_edit
on public.categories
for update
to authenticated
using (public.current_user_has_app_permission('catalog.edit'))
with check (public.current_user_has_app_permission('catalog.edit'));

create policy categories_delete_catalog_delete
on public.categories
for delete
to authenticated
using (public.current_user_has_app_permission('catalog.delete'));

create policy products_insert_catalog_create
on public.products
for insert
to authenticated
with check (public.current_user_has_app_permission('catalog.create'));

create policy products_update_catalog_edit
on public.products
for update
to authenticated
using (public.current_user_has_app_permission('catalog.edit'))
with check (public.current_user_has_app_permission('catalog.edit'));

create policy products_delete_catalog_delete
on public.products
for delete
to authenticated
using (public.current_user_has_app_permission('catalog.delete'));

create policy modifier_groups_insert_catalog_create
on public.modifier_groups
for insert
to authenticated
with check (public.current_user_has_app_permission('catalog.create'));

create policy modifier_groups_update_catalog_edit
on public.modifier_groups
for update
to authenticated
using (public.current_user_has_app_permission('catalog.edit'))
with check (public.current_user_has_app_permission('catalog.edit'));

create policy modifier_groups_delete_catalog_delete
on public.modifier_groups
for delete
to authenticated
using (public.current_user_has_app_permission('catalog.delete'));

create policy modifier_group_options_insert_catalog_create
on public.modifier_group_options
for insert
to authenticated
with check (public.current_user_has_app_permission('catalog.create'));

create policy modifier_group_options_update_catalog_edit
on public.modifier_group_options
for update
to authenticated
using (public.current_user_has_app_permission('catalog.edit'))
with check (public.current_user_has_app_permission('catalog.edit'));

create policy modifier_group_options_delete_catalog_delete
on public.modifier_group_options
for delete
to authenticated
using (public.current_user_has_app_permission('catalog.delete'));

create policy modifiers_insert_catalog_create
on public.modifiers
for insert
to authenticated
with check (public.current_user_has_app_permission('catalog.create'));

create policy modifiers_update_catalog_edit
on public.modifiers
for update
to authenticated
using (public.current_user_has_app_permission('catalog.edit'))
with check (public.current_user_has_app_permission('catalog.edit'));

create policy modifiers_delete_catalog_delete
on public.modifiers
for delete
to authenticated
using (public.current_user_has_app_permission('catalog.delete'));

create policy product_modifier_groups_insert_catalog_create
on public.product_modifier_groups
for insert
to authenticated
with check (public.current_user_has_app_permission('catalog.create'));

create policy product_modifier_groups_update_catalog_edit
on public.product_modifier_groups
for update
to authenticated
using (public.current_user_has_app_permission('catalog.edit'))
with check (public.current_user_has_app_permission('catalog.edit'));

create policy product_modifier_groups_delete_catalog_delete
on public.product_modifier_groups
for delete
to authenticated
using (public.current_user_has_app_permission('catalog.delete'));

create policy product_inventory_components_insert_catalog_create
on public.product_inventory_components
for insert
to authenticated
with check (public.current_user_has_app_permission('catalog.create'));

create policy product_inventory_components_update_catalog_edit
on public.product_inventory_components
for update
to authenticated
using (public.current_user_has_app_permission('catalog.edit'))
with check (public.current_user_has_app_permission('catalog.edit'));

create policy product_inventory_components_delete_catalog_delete
on public.product_inventory_components
for delete
to authenticated
using (public.current_user_has_app_permission('catalog.delete'));

-- Publish transition guard for active flag changes.
create or replace function public.guard_catalog_publish_permission()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_jwt_role text := coalesce(current_setting('request.jwt.claim.role', true), '');
begin
  if v_jwt_role = 'service_role' then
    return new;
  end if;

  if tg_op = 'UPDATE' and old.active is distinct from new.active then
    if not public.current_user_has_app_permission('catalog.publish') then
      raise exception 'Missing permission: catalog.publish';
    end if;
  end if;

  return new;
end;
$$;

drop trigger if exists trg_guard_catalog_publish_products on public.products;
create trigger trg_guard_catalog_publish_products
before update on public.products
for each row execute function public.guard_catalog_publish_permission();

drop trigger if exists trg_guard_catalog_publish_modifier_groups on public.modifier_groups;
create trigger trg_guard_catalog_publish_modifier_groups
before update on public.modifier_groups
for each row execute function public.guard_catalog_publish_permission();

drop trigger if exists trg_guard_catalog_publish_modifier_group_options on public.modifier_group_options;
create trigger trg_guard_catalog_publish_modifier_group_options
before update on public.modifier_group_options
for each row execute function public.guard_catalog_publish_permission();

drop trigger if exists trg_guard_catalog_publish_modifiers on public.modifiers;
create trigger trg_guard_catalog_publish_modifiers
before update on public.modifiers
for each row execute function public.guard_catalog_publish_permission();

-- ---------------------------------------------------------------------------
-- Inventory mark permissions.
-- ---------------------------------------------------------------------------

drop policy if exists inventory_units_manage_inventory_staff on public.inventory_units;

drop policy if exists inventory_damage_reports_manage_inventory_staff on public.inventory_damage_reports;

drop policy if exists inventory_units_insert_inventory_edit on public.inventory_units;
drop policy if exists inventory_units_update_inventory_permissions on public.inventory_units;
drop policy if exists inventory_units_delete_inventory_edit on public.inventory_units;

drop policy if exists inventory_damage_reports_insert_mark_permissions on public.inventory_damage_reports;
drop policy if exists inventory_damage_reports_update_mark_permissions on public.inventory_damage_reports;
drop policy if exists inventory_damage_reports_delete_inventory_edit on public.inventory_damage_reports;

create policy inventory_units_insert_inventory_edit
on public.inventory_units
for insert
to authenticated
with check (
  public.current_user_has_app_permission('inventory.edit')
);

create policy inventory_units_update_inventory_permissions
on public.inventory_units
for update
to authenticated
using (
  public.current_user_has_app_permission('inventory.edit')
  or public.current_user_has_app_permission('inventory.mark_dirty')
  or public.current_user_has_app_permission('inventory.mark_damaged')
  or public.current_user_has_app_permission('inventory.mark_missing')
)
with check (
  case
    when lower(coalesce(status::text, '')) = 'dirty'
      then public.current_user_has_app_permission('inventory.mark_dirty')
    when lower(coalesce(status::text, '')) = 'damaged'
      then public.current_user_has_app_permission('inventory.mark_damaged')
    when lower(coalesce(status::text, '')) = 'missing'
      then public.current_user_has_app_permission('inventory.mark_missing')
    else public.current_user_has_app_permission('inventory.edit')
  end
);

create policy inventory_units_delete_inventory_edit
on public.inventory_units
for delete
to authenticated
using (
  public.current_user_has_app_permission('inventory.edit')
);

create policy inventory_damage_reports_insert_mark_permissions
on public.inventory_damage_reports
for insert
to authenticated
with check (
  public.current_user_has_app_permission('inventory.mark_damaged')
  or public.current_user_has_app_permission('inventory.mark_missing')
  or public.current_user_has_app_permission('inventory.edit')
);

create policy inventory_damage_reports_update_mark_permissions
on public.inventory_damage_reports
for update
to authenticated
using (
  public.current_user_has_app_permission('inventory.mark_damaged')
  or public.current_user_has_app_permission('inventory.mark_missing')
  or public.current_user_has_app_permission('inventory.edit')
)
with check (
  public.current_user_has_app_permission('inventory.mark_damaged')
  or public.current_user_has_app_permission('inventory.mark_missing')
  or public.current_user_has_app_permission('inventory.edit')
);

create policy inventory_damage_reports_delete_inventory_edit
on public.inventory_damage_reports
for delete
to authenticated
using (
  public.current_user_has_app_permission('inventory.edit')
);

notify pgrst, 'reload schema';

commit;
