/* MOD-003 storage policy fixture, no live Supabase or host mounts. */
'use strict';
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');

const root = resolve(__dirname, '../..');
const image = 'postgres:17-alpine';
const name = 'mod003-disposable-' + randomUUID();
const args = ['exec', '-i', name, 'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'postgres'];
const migration = readFileSync(resolve(root, 'supabase/migrations/201_mod_003_icon_storage.sql'), 'utf8');
const psql = sql => execFileSync('docker', args, { input: sql, encoding: 'utf8', stdio: ['pipe','pipe','pipe'], timeout: 30000 });

const fixture = String.raw`
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create schema storage;
grant usage on schema storage to anon, authenticated, service_role;

create table storage.buckets (
  id text primary key, name text not null unique, "public" boolean not null default false,
  file_size_limit bigint, allowed_mime_types text[]
);
create table storage.objects (
  id uuid primary key default gen_random_uuid(),
  bucket_id text references storage.buckets(id), name text not null
);
grant select,insert,update,delete on all tables in schema storage to anon,authenticated,service_role;
alter table storage.buckets enable row level security;
alter table storage.objects enable row level security;
-- Deliberately broad permissive policies, more permissive than observed.
create policy fixture_broad_buckets on storage.buckets for all to public
  using(true) with check(true);
create policy fixture_broad_objects on storage.objects for all to public
  using(true) with check(true);
insert into storage.buckets values ('catalog-images','catalog-images',true,123456,array['image/jpeg']);
insert into storage.objects(bucket_id,name) values ('catalog-images','original.jpg');
create table fixture_bucket_before as select * from storage.buckets;
`;

const assertions = String.raw`
do $test$
begin
  if not exists (select 1 from storage.buckets where id='catalog-icons'
    and name='catalog-icons' and "public" and file_size_limit=2097152
    and allowed_mime_types=array['image/png','image/webp'])
  then raise exception 'Icon bucket settings incorrect'; end if;
  if (select to_jsonb(b) from storage.buckets b where id='catalog-images')
    is distinct from (select to_jsonb(b) from fixture_bucket_before b)
  then raise exception 'Existing bucket metadata changed'; end if;
  if (select count(*) from pg_policies where schemaname='storage'
     and policyname in ('mod003_catalog_icons_no_direct_objects','mod003_catalog_icons_no_direct_buckets')
     and permissive='RESTRICTIVE' and cmd='ALL') <> 2
  then raise exception 'Expected restrictive policies missing'; end if;
  if (select count(*) from pg_policies where schemaname='storage'
    and policyname in ('fixture_broad_buckets','fixture_broad_objects')) <> 2
  then raise exception 'Existing policies changed'; end if;
end $test$;

set role service_role;
insert into storage.objects(bucket_id,name) values ('catalog-icons','booking-icons/demo.png');
reset role;
`;

const directRoleTests = String.raw`
do $test$
declare affected integer;
begin
  if exists(select 1 from storage.objects where bucket_id='catalog-icons')
    or exists(select 1 from storage.buckets where id='catalog-icons')
  then raise exception 'Direct listing exposed icon assets or bucket metadata'; end if;
  if not exists(select 1 from storage.objects where bucket_id='catalog-images')
  then raise exception 'Existing bucket access blocked'; end if;
  insert into storage.objects(bucket_id,name) values ('catalog-images','legacy-test.jpg');
  delete from storage.objects where bucket_id='catalog-images' and name='legacy-test.jpg';
  if not found then raise exception 'Existing bucket write unexpectedly blocked'; end if;

  begin
    insert into storage.objects(bucket_id,name) values ('catalog-icons','forbidden.png');
    raise exception 'Direct icon insert succeeded';
  exception when insufficient_privilege then null;
  end;
  begin
    update storage.objects set bucket_id='catalog-icons' where name='original.jpg';
    raise exception 'Direct move into icon bucket succeeded';
  exception when insufficient_privilege then null;
  end;
  update storage.objects set name='unauthorized.png' where bucket_id='catalog-icons';
  get diagnostics affected=row_count;
  if affected<>0 then raise exception 'Direct icon update succeeded'; end if;
  delete from storage.objects where bucket_id='catalog-icons';
  get diagnostics affected=row_count;
  if affected<>0 then raise exception 'Direct icon delete succeeded'; end if;
  update storage.buckets set "public"=false where id='catalog-icons';
  get diagnostics affected=row_count;
  if affected<>0 then raise exception 'Direct bucket update succeeded'; end if;
  delete from storage.buckets where id='catalog-icons';
  get diagnostics affected=row_count;
  if affected<>0 then raise exception 'Direct bucket delete succeeded'; end if;
end $test$;
`;

async function main() {
  let started=false;
  try {
    execFileSync('docker',['image','inspect',image],{stdio:'ignore',timeout:15000});
    execFileSync('docker',['run','--detach','--rm','--pull=never','--network','none',
      '--name',name,'-e','POSTGRES_PASSWORD=disposable-test-only',image],
      {stdio:'pipe',timeout:30000});
    started=true;
    const deadline=Date.now()+60000;
    let ready=false;
    while(Date.now()<deadline) {
      const r=spawnSync('docker',['logs',name],{encoding:'utf8',timeout:5000});
      const logs=(r.stdout||'')+(r.stderr||'');
      if(logs.includes('PostgreSQL init process complete')) {
        const c=spawnSync('docker',args,{input:'select 1;',encoding:'utf8',timeout:5000});
        if(c.status===0){ready=true;break;}
      }
      await sleep(500);
    }
    assert.ok(ready,'Disposable PostgreSQL startup failed');
    psql(fixture);

    psql('alter table storage.objects disable row level security;');
    const rejected=spawnSync('docker',args,{input:migration,encoding:'utf8',timeout:30000});
    assert.notEqual(rejected.status,0,'Migration must reject disabled RLS');
    assert.match(rejected.stderr,/Expected RLS/);
    psql(String.raw`do $$ begin
      if exists(select 1 from storage.buckets where id='catalog-icons')
      then raise exception 'Failed migration left a bucket'; end if;
      end $$;
      alter table storage.objects enable row level security;`);
    console.log('PASS: RLS prerequisite and rollback guard');

    psql(migration);
    psql(assertions);
    psql('set role anon;\n'+directRoleTests+'\nreset role;');
    psql('set role authenticated;\n'+directRoleTests+'\nreset role;');
    psql(String.raw`
      set role service_role;
      do $$ begin
        if (select count(*) from storage.objects where bucket_id='catalog-icons' and name='booking-icons/demo.png')<>1
        then raise exception 'Direct operations altered the icon'; end if;
        update storage.objects set name='booking-icons/replaced.png' where bucket_id='catalog-icons';
        if not found then raise exception 'Server update denied'; end if;
        delete from storage.objects where bucket_id='catalog-icons';
        if not found then raise exception 'Server delete denied'; end if;
      end $$;
      reset role;`);
    console.log('PASS: isolated bucket settings, preserved legacy access, denied direct anon/authenticated operations, server access');
    console.log('Migration SHA256:',createHash('sha256').update(migration).digest('hex'));
    console.log('NOTE: Storage API, public asset delivery, and server authorization are not simulated by this SQL fixture.');
  } finally {
    if(started) spawnSync('docker',['rm','-f',name],{stdio:'ignore',timeout:15000});
  }
}
main().catch(e=>{if(e.stderr) console.error(String(e.stderr));console.error(e.message||e);process.exitCode=1;});
