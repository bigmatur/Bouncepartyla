/* Disposable SQL only: existing local PostgreSQL image, no network or volumes. */
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { randomUUID, createHash } = require("node:crypto");
const { setTimeout: sleep } = require("node:timers/promises");
const image = "postgres:17-alpine", name = "mod008b2a-" + randomUUID();
const args = ["exec","-i",name,"psql","-X","-v","ON_ERROR_STOP=1","-U","postgres","-d","postgres"];
const psql = sql => execFileSync("docker",args,{input:sql,encoding:"utf8",stdio:["pipe","pipe","pipe"],timeout:30000});
const migration = readFileSync(resolve(__dirname,"../migrations/203_mod_008b2a_atomic_option_text.sql"),"utf8");
const id = n => "00000000-0000-4000-8000-"+String(n).padStart(12,"0");
const booking=id(1), other=id(2), a=id(10), b=id(11), c=id(12), itemA=id(20), itemB=id(21), itemC=id(22), group=id(30), option=id(31), required=id(32);
const fixture = `
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create schema auth;
grant usage on schema auth to authenticated;
create function auth.uid() returns uuid language sql stable as
$$ select nullif(current_setting('fixture.uid',true),'')::uuid $$;
create function public.current_user_has_app_permission(text) returns boolean language sql stable as
$$ select case $1 when 'bookings.view' then true when 'bookings.edit' then current_setting('fixture.edit',true)='yes' else false end $$;
create function public.current_user_permission_context()
returns table(auth_user_id uuid, role_key text, is_active boolean) language sql stable as
$$ select auth.uid(), current_setting('fixture.role',true), current_setting('fixture.active',true)='yes' $$;
create table public.bookings(id uuid primary key, total_amount numeric, balance_due numeric);
create table public.booking_items(id uuid primary key, booking_id uuid references public.bookings, product_id uuid, quantity integer);
create table public.modifier_group_options(id uuid primary key,modifier_group_id uuid,active boolean,
 custom_text_enabled boolean, custom_text_required boolean, custom_text_max_length int);
create table public.booking_modifiers(id uuid primary key, booking_id uuid references public.bookings,
 booking_item_id uuid references public.booking_items on delete cascade, modifier_group_id uuid,
 modifier_group_option_id uuid references public.modifier_group_options, custom_text text, unit_price numeric);
create table public.inventory_reservations(id uuid primary key,booking_item_id uuid references public.booking_items on delete cascade,status text);
create table public.booking_inventory_requirements(id uuid primary key,booking_item_id uuid references public.booking_items on delete cascade);
create table public.booking_checklist_items(id uuid primary key,booking_item_id uuid references public.booking_items on delete set null, returned bool);
create table public.route_stops(id uuid primary key,booking_id uuid references public.bookings, balance_due numeric);
insert into public.bookings values ('${booking}',500,200),('${other}',400,100);
insert into public.booking_items values ('${itemA}','${booking}','${id(50)}',1),('${itemB}','${booking}','${id(50)}',1),('${itemC}','${other}','${id(50)}',1);
insert into public.modifier_group_options values ('${option}','${group}',true,true,false,20),('${required}','${group}',true,true,true,20);
insert into public.booking_modifiers values ('${a}','${booking}','${itemA}','${group}','${option}','Alice',10),('${b}','${booking}','${itemB}','${group}','${required}','Bob',20),('${c}','${other}','${itemC}','${group}','${option}','Carol',30);
insert into public.inventory_reservations values ('${id(40)}','${itemA}','loaded');
insert into public.booking_inventory_requirements values ('${id(41)}','${itemA}');
insert into public.booking_checklist_items values ('${id(42)}','${itemA}',true);
insert into public.route_stops values ('${id(43)}','${booking}',200);
grant select,update on public.bookings,public.booking_items,public.booking_modifiers to authenticated;
grant select on public.modifier_group_options to authenticated;
alter table public.bookings enable row level security;
alter table public.booking_items enable row level security;
alter table public.booking_modifiers enable row level security;
create policy b_scope on public.bookings for all to authenticated using(id='${booking}') with check(id='${booking}');
create policy i_scope on public.booking_items for all to authenticated using(booking_id='${booking}') with check(booking_id='${booking}');
create policy m_scope on public.booking_modifiers for all to authenticated using(booking_id='${booking}') with check(booking_id='${booking}');
`;
const asStaff = `set role authenticated; select set_config('fixture.uid','${id(99)}',false);
select set_config('fixture.edit','yes',false); select set_config('fixture.role','manager',false); select set_config('fixture.active','yes',false);`;
const change = (mid,iid,oid,old,text) => ({id:mid,item_id:iid,group_id:group,option_id:oid,expected_text:old,text});
const call = (changes, bid=booking) => `select public.admin_update_booking_option_texts('${bid}', $payload$${JSON.stringify(changes)}$payload$::jsonb);`;
const A = (old,t)=>change(a,itemA,option,old,t), B=(old,t)=>change(b,itemB,required,old,t);
function reject(sql, pattern) {
  const r=spawnSync("docker",args,{input:sql,encoding:"utf8",timeout:30000});
  assert.notEqual(r.status,0,"Expected DB rejection");
  assert.match(r.stderr,pattern);
}
const snapshot = () => psql(`select jsonb_build_object(
 'b',(select jsonb_agg(to_jsonb(x) order by id) from public.bookings x),
 'i',(select jsonb_agg(to_jsonb(x) order by id) from public.booking_items x),
 'm',(select jsonb_agg(to_jsonb(x)-'custom_text' order by id) from public.booking_modifiers x),
 'r',(select jsonb_agg(to_jsonb(x) order by id) from public.inventory_reservations x),
 'q',(select jsonb_agg(to_jsonb(x) order by id) from public.booking_inventory_requirements x),
 'c',(select jsonb_agg(to_jsonb(x) order by id) from public.booking_checklist_items x),
 's',(select jsonb_agg(to_jsonb(x) order by id) from public.route_stops x));`);
const texts=()=>psql("select id,custom_text from public.booking_modifiers order by id;");
async function main(){
  let started=false;
  try{
    execFileSync("docker",["image","inspect",image],{stdio:"ignore",timeout:15000});
    execFileSync("docker",["run","--detach","--rm","--pull=never","--network","none","--name",name,"-e","POSTGRES_PASSWORD=disposable-only",image],{stdio:"pipe",timeout:30000});
    started=true;
    let ready=false;
    for(let n=0;n<120;n++){
      const logs=spawnSync("docker",["logs",name],{encoding:"utf8",timeout:5000});
      if(((logs.stdout||"")+(logs.stderr||"")).includes("PostgreSQL init process complete") &&
         spawnSync("docker",args,{input:"select 1;",encoding:"utf8",timeout:5000}).status===0){ready=true;break;}
      await sleep(500);
    }
    assert.ok(ready,"Disposable PostgreSQL startup failed");
    psql(fixture);
    psql("alter table public.booking_modifiers disable row level security;");
    reject(migration,/Expected booking RLS prerequisites/);
    psql("alter table public.booking_modifiers enable row level security;");
    psql(migration);
    const before=snapshot();
    const original=texts();
    for(const role of ["anon","service_role"]) reject("set role "+role+";"+call([A("Alice","X")]),/permission denied/);
    reject(asStaff+"select set_config('fixture.edit','no',false);"+call([A("Alice","X")]),/Booking edit permission required/);
    reject(asStaff+"select set_config('fixture.role','customer',false);"+call([A("Alice","X")]),/Booking edit permission required/);
    reject(asStaff+"select set_config('fixture.active','no',false);"+call([A("Alice","X")]),/Booking edit permission required/);
    reject(asStaff+call([change(c,itemC,option,"Carol","X")],other),/Booking unavailable/);
    reject(asStaff+call([change(c,itemC,option,"Carol","X")]),/Booking option unavailable/);
    reject(asStaff+call([change(a,itemB,option,"Alice","X")]),/Booking option changed/);
    reject(asStaff+call([A("Alice","X"), B("stale","Y")]),/Booking option changed/);
    reject(asStaff+call([A("Alice","X"), B("Bob"," ")]),/current rules/);
    reject(asStaff+call([B("Bob","\u00a0")]),/current rules/);
    reject(asStaff+call([A("Alice","X"), A("X","Y")]),/Duplicate option text change/);
    reject(asStaff+call([A("Alice","a".repeat(21))]),/current rules/);
    assert.equal(texts(),original,"Failed RPCs must roll back every text change");
    psql(asStaff+call([A("Alice","  Pink  "),B("Bob","Blue")]));
    assert.match(texts(),/Pink/); assert.match(texts(),/Blue/); assert.match(texts(),/Carol/);
    reject(asStaff+call([A("Alice","X")]),/Booking option changed/);
    psql(asStaff+call([A("Pink","")]));
    assert.match(psql(`select case when custom_text is null then 'PASS_EMPTY' else 'NOT_EMPTY' end from public.booking_modifiers where id='${a}'`),/PASS_EMPTY/);
    psql(`update public.modifier_group_options set custom_text_enabled=false where id='${option}'`);
    reject(asStaff+call([A(null,"New")]),/no longer editable/);
    assert.equal(snapshot(),before,"Non-text booking, item, modifier, reservation, checklist and route data must stay identical");
    console.log("PASS: migration guard, RPC ACL, RLS scope, exact item identity, stale conflict, duplicate/required/length/disabled validation, atomic rollback, unchanged operational data");
    console.log("Migration SHA256:",createHash("sha256").update(migration).digest("hex"));
    console.log("NOTE: mocked RLS/permissions; real staging and concurrency with legacy structural editing still require tests.");
  }finally{if(started)spawnSync("docker",["rm","-f",name],{stdio:"ignore",timeout:15000});}
}
main().catch(e=>{if(e.stderr)console.error(String(e.stderr));console.error(e.message||e);process.exitCode=1;});
