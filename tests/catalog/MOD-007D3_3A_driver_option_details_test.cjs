"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { resolve } = require("node:path");
const root = resolve(__dirname, "../..");
const sharedPath = resolve(root, "src/lib/booking/operational-option-details.ts");
const path = resolve(root, "src/lib/booking/driver-operational-option-details.ts");
let ts;
try { ts = require("typescript"); } catch (e) { if (e.code !== "MODULE_NOT_FOUND") throw e; }
function compile(p, deps = {}) {
  if (!ts) {
    const { registerHooks } = require("node:module");
    const hook = registerHooks({ resolve(specifier, ctx, next) {
      if (specifier === "./operational-option-details") return next(specifier + ".ts", ctx);
      return next(specifier, ctx);
    }});
    try { return require(p); } finally { hook.deregister(); }
  }
  const result = ts.transpileModule(fs.readFileSync(p,"utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    reportDiagnostics: true,
  });
  assert.equal((result.diagnostics || []).filter(d => d.category === ts.DiagnosticCategory.Error).length, 0);
  const m = {exports:{}};
  new Function("require","module","exports",result.outputText)(name => {
    assert.ok(name in deps, name); return deps[name];
  }, m, m.exports);
  return m.exports;
}
const shared = compile(sharedPath);
const {loadDriverOperationalOptionDetails: load} = compile(path, {"./operational-option-details": shared});
const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12,"0");
const uid=id(1), mine=id(2), other=id(3), hidden=id(4), stale=id(5), date="2026-12-21";
const makeStop=(n,booking=mine,extra={})=>({id:id(n),booking_id:booking,stop_date:date,stop_type:"delivery",status:"scheduled",driver_name:"Alice",...extra});
const stops=[
 makeStop(10),makeStop(11,mine,{stop_type:"pickup"}),makeStop(12,other,{driver_name:"Bob"}),
 makeStop(13,other,{status:"cancelled"}),makeStop(14,other,{status:"canceled"}),
 makeStop(15,other,{stop_type:"break"}),makeStop(16,other,{stop_date:"2026-12-22"}),
 makeStop(17,other),makeStop(18,hidden),
];
const candidates=stops.filter(s=>s.id!==id(18)).map(s=>({id:s.id,booking_id:s.id===id(17)?stale:s.booking_id}));
const profile={name:"Alice",auth_user_id:uid,active:true,deleted_at:null};
function database(tables, {errors={},ignore=false}={}) {
 const calls=[];
 return {calls,from(table){
   let data=tables[table]||[];
   const c={table,filters:[]};calls.push(c);
   const f=(k,v,fn)=>{c.filters.push([k,v]);if(!ignore)data=data.filter(fn);return q};
   const res=()=>({data,error:errors[table]||null});
   const q={select(){return q},eq(k,v){return f(k,v,r=>r[k]===v)},
    is(k,v){return f(k,v,r=>r[k]===v)},in(k,v){return f(k,v,r=>v.includes(r[k]))},
    not(){return q},order(){return q},range(a,b){return Promise.resolve({...res(),data:data.slice(a,b+1)})},
    maybeSingle(){return Promise.resolve({...res(),data:data.length===1?data[0]:null,error:data.length>1?{code:"PGRST116"}:errors[table]})},
    then(ok,bad){return Promise.resolve(res()).then(ok,bad)}
   };return q;
 }};
}
const baseAccess={user:{id:uid},isActive:true,role:"driver",can:()=>false};
const serviceTables={
 booking_modifiers:[{id:id(101),booking_id:mine,booking_item_id:null,modifier_group_option_id:null,custom_text:"Blue / Alice"},
 {id:id(102),booking_id:other,booking_item_id:null,modifier_group_option_id:null,custom_text:"Other"}],
};
async function main(){
 let serviceCalls=0;
 const service=database(serviceTables,{ignore:true});
 const factory=()=>{serviceCalls++;return service};
 const caller=database({route_drivers:[profile],route_stops:stops},{ignore:true});
 const out=await load(caller,factory,baseAccess,date,candidates);
 assert.deepEqual(Object.keys(out),[id(10),id(11)]);
 assert.equal(out[id(10)].details[0].text,"Blue / Alice");
 assert.deepEqual(service.calls.find(c=>c.table==="booking_modifiers").filters,[["booking_id",[mine]]]);
 assert.ok(caller.calls.find(c=>c.table==="route_stops").filters.some(x=>x[0]==="driver_name"&&x[1]==="Alice"));
 assert.equal(serviceCalls,1);
 for(const access of [{...baseAccess,user:null},{...baseAccess,isActive:false},{...baseAccess,role:"staff"}]){
   assert.deepEqual(await load(caller,factory,access,date,candidates),{});
 }
 for(const linked of [[],[{...profile,active:false}],[{...profile,auth_user_id:id(900)}],[{...profile,name:" "}],[profile,profile]]){
   assert.deepEqual(await load(database({route_drivers:linked,route_stops:stops}),factory,baseAccess,date,candidates),{});
 }
 assert.deepEqual(await load(caller,factory,baseAccess,"2026-02-30",candidates),{});
 assert.deepEqual(await load(caller,factory,baseAccess,date,[]),{});
 assert.deepEqual(await load(database({route_drivers:[profile],route_stops:stops},{errors:{route_stops:{code:"42501"}}}),factory,baseAccess,date,candidates),{});
 assert.deepEqual(await load(database({route_drivers:[profile],route_stops:[]}),factory,baseAccess,date,candidates),{});
 assert.equal(serviceCalls,1);
 const staff=await load(database({route_stops:stops.slice(0,3)}),factory,{...baseAccess,role:"staff",can:p=>p==="routes.view"},date,candidates);
 assert.deepEqual(Object.keys(staff),[id(10),id(11),id(12)]);
 assert.equal(staff[id(12)].details[0].text,"Other");
 assert.equal(serviceCalls,2);
 const fallback=await load(caller,()=>database(serviceTables,{errors:{booking_modifiers:{code:"42703"}}}),baseAccess,date,candidates);
 assert.deepEqual(fallback[id(10)].details,[]);
 for(const file of ["page.tsx","checklists/page.tsx","stops/[id]/page.tsx"]){
   const source=fs.readFileSync(resolve(root,"src/app/admin/routes/driver",file),"utf8");
   assert.match(source,/loadDriverOperationalOptionDetails\(\s*supabase, createServiceClient, access/);
   assert.match(source,/bookingId === stop.booking_id/);
 }
 const app=fs.readFileSync(resolve(root,"src/app/admin/routes/driver/DriverRouteApp.tsx"),"utf8");
 assert.match(app,/BookingOperationalOptionDetails details=\{stop.optionDetails\}/);
 assert.match(app,/!breakStop && Boolean\(stop.optionDetails\?\.length\)/);
 console.log("PASS: active linked driver, staff routes.view, exact RLS stop/booking/date/assignment scope, cancelled/break exclusion, no early service reads, legacy failure fallback and UI wiring");
 console.log("NOTE: legacy email-only driver assignments intentionally fail closed for new text; real RLS and browser UI require staging.");
}
main().catch(e=>{console.error(e);process.exitCode=1});
