-- MOD-003 storage foundation | REVIEW CANDIDATE
-- Requires Supabase Storage schema. Apply to staging only after review.
-- Supersedes the intended catalog-images bucket in migration 200's comment.
-- The icon_library.storage_path format remains booking-icons/<uuid>.png|webp.
-- Non-sensitive public icon downloads; all mutations via server-only Storage
-- calls following verified catalog permissions. Do not expose a secret key.
-- Existing buckets, permissions and staging isolation remain untouched.

begin;
set local lock_timeout = '5s';

do $guard$
begin
  if not exists (
    select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'storage' and c.relname = 'objects' and c.relrowsecurity
  ) or not exists (
    select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'storage' and c.relname = 'buckets' and c.relrowsecurity
  ) then
    raise exception 'Expected RLS on both Storage tables; review before installing.';
  end if;
  if not exists (
    select 1 from pg_roles where rolname = 'service_role' and rolbypassrls
  ) then
    raise exception 'Expected the existing trusted Supabase service_role.';
  end if;
end $guard$;

-- Fail rather than silently overwrite an existing bucket with the same ID.
insert into storage.buckets (id, name, "public", file_size_limit, allowed_mime_types)
values ('catalog-icons', 'catalog-icons', true, 2097152, array['image/png','image/webp']);

-- No new permissive access policies: prohibit direct object operations and
-- bucket metadata operations for browser/mobile roles. IS DISTINCT FROM
-- preserves the behavior of all rows outside this new bucket, including NULLs.
-- Public URL delivery uses the Storage public endpoint, not a list policy.
create policy mod003_catalog_icons_no_direct_objects
  on storage.objects as restrictive for all to anon, authenticated
  using (bucket_id is distinct from 'catalog-icons')
  with check (bucket_id is distinct from 'catalog-icons');

create policy mod003_catalog_icons_no_direct_buckets
  on storage.buckets as restrictive for all to anon, authenticated
  using (id is distinct from 'catalog-icons')
  with check (id is distinct from 'catalog-icons');

commit;
