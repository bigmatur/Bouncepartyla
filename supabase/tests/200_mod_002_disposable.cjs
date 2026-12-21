/* MOD-002 isolated PostgreSQL schema/RLS test. No real booking data or connections. */
'use strict';
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');

const root = resolve(__dirname, '../..');
const image = 'postgres:17-alpine';
const name = 'mod002-disposable-' + randomUUID();
const args = ['exec', '-i', name, 'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'postgres'];
const migration = readFileSync(resolve(root, 'supabase/migrations/200_mod_002_booking_icons_custom_text.sql'), 'utf8');

function psql(sql) {
  return execFileSync('docker', args, { input: sql, encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'], timeout: 30000 });
}

// Minimal schema fixture: the permissions helper is deliberately simulated.
// This validates the new policies and DDL, not the real identity/RBAC pipeline.
const fixture = String.raw`
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
revoke create on schema public from public;
grant usage on schema public to anon, authenticated, service_role;

create function public.current_user_has_app_permission(permission text)
returns boolean language sql stable as $$
  select coalesce(permission = any(string_to_array(
    current_setting('test.permissions', true), ',')), false)
$$;

create type public.venue_type as enum ('backyard', 'park', 'indoor');
create table public.bookings (
  id uuid primary key, total_amount numeric not null, amount_paid numeric not null,
  balance_due numeric not null, marker_color text, venue_type public.venue_type,
  generator_required boolean not null default false
);
create table public.modifier_group_options (
  id uuid primary key, option_name text, price_delta numeric not null default 0,
  marker_color text, image_url text, active boolean not null default true
);
create table public.booking_modifiers (
  id uuid primary key, booking_id uuid not null references public.bookings(id),
  booking_item_id uuid, modifier_group_option_id uuid references public.modifier_group_options(id),
  quantity integer not null default 1, unit_price numeric not null default 0,
  subtotal numeric not null default 0, notes text
);
alter table public.modifier_group_options enable row level security;
alter table public.booking_modifiers enable row level security;
create policy existing_catalog_read on public.modifier_group_options
  for select to authenticated using (active);
create policy existing_booking_read on public.booking_modifiers
  for select to authenticated using (false);
grant select on public.modifier_group_options, public.booking_modifiers to authenticated;

insert into public.bookings values
 ('10000000-0000-4000-8000-000000000001', 300, 50, 250, '#123456', 'backyard', false);
insert into public.modifier_group_options (id,option_name,price_delta,marker_color,image_url) values
 ('20000000-0000-4000-8000-000000000001','Generator',50,'#456789','existing-photo'),
 ('20000000-0000-4000-8000-000000000002','Custom Balloons',20,null,null);
insert into public.booking_modifiers values
 ('30000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001',
  '40000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001',1,50,50,'existing note');
create table fixture_before as
select (select jsonb_agg(to_jsonb(b) order by b.id) from public.bookings b) as bookings,
       (select jsonb_agg(to_jsonb(o) order by o.id) from public.modifier_group_options o) as options,
       (select jsonb_agg(to_jsonb(m) order by m.id) from public.booking_modifiers m) as modifiers,
       (select jsonb_agg(to_jsonb(p) order by p.tablename,p.policyname) from pg_policies p
        where p.schemaname='public' and p.tablename in ('booking_modifiers','modifier_group_options')) as policies;
`;

const tests = String.raw`
-- Backward compatibility and preservation of preexisting data and policies.
do $test$
declare old_row record;
begin
  select * into strict old_row from fixture_before;
  if old_row.bookings is distinct from
    (select jsonb_agg(to_jsonb(b) order by b.id) from public.bookings b)
  then raise exception 'Existing booking or its financial data changed'; end if;
  if old_row.options is distinct from
    (select jsonb_agg(to_jsonb(o) - array['marker_icon_id','custom_text_enabled','custom_text_required',
      'custom_text_label','custom_text_placeholder','custom_text_max_length'] order by o.id)
      from public.modifier_group_options o)
  then raise exception 'Existing catalog data changed'; end if;
  if old_row.modifiers is distinct from
    (select jsonb_agg(to_jsonb(m)-'custom_text' order by m.id) from public.booking_modifiers m)
  then raise exception 'Existing modifier data changed'; end if;
  if old_row.policies is distinct from
    (select jsonb_agg(to_jsonb(p) order by p.tablename,p.policyname) from pg_policies p
     where p.schemaname='public' and p.tablename in ('booking_modifiers','modifier_group_options'))
  then raise exception 'Existing RLS policy changed'; end if;
  if exists (select 1 from public.modifier_group_options
    where marker_icon_id is not null or custom_text_enabled or custom_text_required
      or custom_text_label is not null or custom_text_placeholder is not null
      or custom_text_max_length <> 250)
  or exists (select 1 from public.booking_modifiers where custom_text is not null)
  then raise exception 'Unexpected defaults'; end if;
  if has_table_privilege('anon','public.icon_library','SELECT')
  or has_table_privilege('anon','public.booking_icon_rules','SELECT')
  or has_table_privilege('service_role','public.icon_library','INSERT')
  or has_table_privilege('service_role','public.booking_icon_rules','UPDATE')
  or not has_table_privilege('service_role','public.icon_library','SELECT')
  or not has_table_privilege('service_role','public.booking_icon_rules','SELECT')
  then raise exception 'Unexpected grants'; end if;
end $test$;

-- No catalog permission: read non-sensitive metadata, but no writes.
set role authenticated;
set test.permissions = '';
do $test$
begin
  perform count(*) from public.icon_library;
  perform count(*) from public.booking_icon_rules;
  begin
    insert into public.icon_library (name,storage_path) values
      ('Rejected','booking-icons/50000000-0000-4000-8000-000000000099.png');
    raise exception 'Unauthorized icon insert succeeded';
  exception when insufficient_privilege then null;
  end;
end $test$;

-- Catalog create permissions.
set test.permissions = 'catalog.create';
insert into public.icon_library (id,name,storage_path) values
 ('50000000-0000-4000-8000-000000000001','Generator','booking-icons/50000000-0000-4000-8000-000000000001.png'),
 ('50000000-0000-4000-8000-000000000002','Unused','booking-icons/50000000-0000-4000-8000-000000000002.webp');
insert into public.booking_icon_rules (id,venue_type,icon_id) values
 ('60000000-0000-4000-8000-000000000001','park','50000000-0000-4000-8000-000000000001');
insert into public.booking_icon_rules (id,generator_required,icon_id) values
 ('60000000-0000-4000-8000-000000000002',true,'50000000-0000-4000-8000-000000000001');
do $test$
declare affected integer;
begin
  update public.icon_library set name='Unauthorized edit';
  get diagnostics affected = row_count;
  if affected <> 0 then raise exception 'Create-only role edited icons'; end if;
  delete from public.booking_icon_rules;
  get diagnostics affected = row_count;
  if affected <> 0 then raise exception 'Create-only role deleted rules'; end if;
  begin
    insert into public.icon_library(name,storage_path) values ('Bad','arbitrary.svg');
    raise exception 'Invalid storage path accepted';
  exception when check_violation then null;
  end;
end $test$;

-- Edit permission only: archive and disable a rule; cannot create/delete.
set test.permissions = 'catalog.edit';
update public.icon_library set active=false where id='50000000-0000-4000-8000-000000000001';
update public.booking_icon_rules set active=false where id='60000000-0000-4000-8000-000000000001';
do $test$
declare affected integer;
begin
  begin
    insert into public.booking_icon_rules(venue_type,icon_id) values
      ('backyard','50000000-0000-4000-8000-000000000002');
    raise exception 'Edit-only role created rule';
  exception when insufficient_privilege then null;
  end;
  delete from public.icon_library where id='50000000-0000-4000-8000-000000000002';
  get diagnostics affected = row_count;
  if affected <> 0 then raise exception 'Edit-only role deleted icon'; end if;
  if (select active from public.icon_library where id='50000000-0000-4000-8000-000000000001')
     or (select active from public.booking_icon_rules where id='60000000-0000-4000-8000-000000000001')
  then raise exception 'Catalog edit failed'; end if;
end $test$;

reset role;

-- Multiple options may reference one icon, and custom text belongs to the
-- individual selected option rather than the booking or catalog.
update public.modifier_group_options set marker_icon_id='50000000-0000-4000-8000-000000000001';
update public.modifier_group_options set custom_text_enabled=true, custom_text_required=true,
  custom_text_label='Balloon colors', custom_text_max_length=250
  where id='20000000-0000-4000-8000-000000000002';
insert into public.booking_modifiers
 (id,booking_id,booking_item_id,modifier_group_option_id,quantity,unit_price,subtotal,custom_text)
 values ('30000000-0000-4000-8000-000000000002','10000000-0000-4000-8000-000000000001',
 '40000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000002',1,20,20,'Sage green + ivory');
do $test$
begin
  if (select count(*) from public.modifier_group_options where
    marker_icon_id='50000000-0000-4000-8000-000000000001') <> 2
    or (select custom_text from public.booking_modifiers where
      id='30000000-0000-4000-8000-000000000002') is distinct from 'Sage green + ivory'
  then raise exception 'Icon or text storage failed'; end if;
  begin
    update public.booking_modifiers set custom_text=repeat('x',1001);
    raise exception 'Oversize text accepted';
  exception when check_violation then null;
  end;
  begin
    update public.modifier_group_options set custom_text_enabled=false,custom_text_required=true
      where id='20000000-0000-4000-8000-000000000002';
    raise exception 'Required disabled text accepted';
  exception when check_violation then null;
  end;
  begin
    update public.modifier_group_options set custom_text_max_length=0;
    raise exception 'Invalid max length accepted';
  exception when check_violation then null;
  end;
  begin
    insert into public.booking_icon_rules(venue_type,generator_required,icon_id)
      values('backyard',true,'50000000-0000-4000-8000-000000000001');
    raise exception 'Two rule sources accepted';
  exception when check_violation then null;
  end;
  begin
    insert into public.booking_icon_rules(generator_required,icon_id)
      values(false,'50000000-0000-4000-8000-000000000001');
    raise exception 'Missing rule source accepted';
  exception when check_violation then null;
  end;
  begin
    insert into public.booking_icon_rules(venue_type,icon_id)
      values('park','50000000-0000-4000-8000-000000000001');
    raise exception 'Duplicate venue rule accepted';
  exception when unique_violation then null;
  end;
  begin
    insert into public.booking_icon_rules(generator_required,icon_id)
      values(true,'50000000-0000-4000-8000-000000000001');
    raise exception 'Duplicate generator rule accepted';
  exception when unique_violation then null;
  end;
end $test$;

-- All authenticated readers can still resolve archived icon metadata.
set role authenticated;
set test.permissions = '';
do $test$
begin
  if not exists(select 1 from public.icon_library
    where id='50000000-0000-4000-8000-000000000001' and not active)
  then raise exception 'Archived icon not readable'; end if;
end $test$;

-- Delete permission is necessary but cannot bypass FK protection.
set test.permissions = 'catalog.delete';
do $test$
begin
  begin
    delete from public.icon_library where id='50000000-0000-4000-8000-000000000001';
    raise exception 'Referenced icon deleted';
  exception when foreign_key_violation then null;
  end;
  delete from public.icon_library where id='50000000-0000-4000-8000-000000000002';
  if found is not true then raise exception 'Unreferenced icon deletion failed'; end if;
end $test$;
reset role;
`;

async function main() {
  let started = false;
  try {
    // Require a local image, rather than silently pulling from the network.
    execFileSync('docker', ['image', 'inspect', image], { stdio: 'ignore', timeout: 15000 });
    execFileSync('docker', ['run', '--detach', '--rm', '--pull=never', '--network', 'none',
      '--name', name, '-e', 'POSTGRES_PASSWORD=disposable-test-only', image],
      { stdio: 'pipe', timeout: 30000 });
    started = true;

    let ready = false;
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      const result = spawnSync('docker', ['logs', name], { encoding: 'utf8', timeout: 5000 });
      const logs = (result.stdout || '') + (result.stderr || '');
      const initialized = logs.indexOf('PostgreSQL init process complete');
      // Stdout and stderr can be returned separately by docker logs.
      if (initialized >= 0) {
        const check = spawnSync('docker', args, { input: 'select 1;', encoding: 'utf8', timeout: 5000 });
        if (check.status === 0) { ready = true; break; }
      }
      await sleep(500);
    }
    assert.ok(ready, 'Disposable PostgreSQL did not start');

    psql(fixture);
    console.log('PASS: fixture prepared');
    psql(migration);
    console.log('PASS: migration applied to disposable database');
    psql(tests);
    console.log('PASS: legacy data, defaults, RLS mock, icon reuse, text constraints, rule uniqueness and FK protection');
    console.log('Migration SHA256:', createHash('sha256').update(migration).digest('hex'));
    console.log('NOTE: actual app edit flows, Storage and real RBAC require separate staging tests.');
  } finally {
    if (started) spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore', timeout: 15000 });
  }
}
main().catch(error => {
  if (error.stderr) console.error(String(error.stderr));
  console.error(error.message || error);
  process.exitCode = 1;
});
