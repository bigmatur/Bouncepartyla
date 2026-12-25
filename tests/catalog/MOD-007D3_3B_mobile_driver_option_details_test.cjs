"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { resolve } = require("node:path");
const root = resolve(__dirname, "../..");
let ts;
try { ts = require("typescript"); } catch (e) { if (e.code !== "MODULE_NOT_FOUND") throw e; }
function compile(source, deps = {}, names = []) {
  let output;
  if (ts) {
    const result = ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
      reportDiagnostics: true,
    });
    assert.equal((result.diagnostics || []).filter(d => d.category === ts.DiagnosticCategory.Error).length, 0);
    output = result.outputText;
  } else {
    // The disposable workspace uses Node 24, whereas the app has TypeScript.
    const { stripTypeScriptTypes } = require("node:module");
    output = stripTypeScriptTypes(source)
      .replace(/^import\s+\{([^}]+)\}\s+from\s+"([^"]+)";/gm, (_, bindings, path) =>
        "const {" + bindings.replace(/\btype\s+\w+\s*,?/g, "") + "} = require(" + JSON.stringify(path) + ");")
      .replace(/^export\s+/gm, "");
    output += "\nObject.assign(module.exports, {" + names.join(", ") + "});";
  }
  const m = { exports: {} };
  new Function("require", "module", "exports", output)(name => {
    assert.ok(name in deps, name);
    return deps[name];
  }, m, m.exports);
  return m.exports;
}
const read = p => fs.readFileSync(resolve(root,p),"utf8");
const shared = compile(read("src/lib/booking/operational-option-details.ts"), {},
  ["isOptionDetailsDate","loadOperationalOptionDetails","optionDetailsByStop"]);
const DATE = "2026-12-21";
const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12,"0");
const uid=id(1), driverId=id(2), mine=id(3), other=id(4), cancelled=id(5), hidden=id(6);
const makeStop = (n,booking=mine,extra={}) => ({
  id:id(n),booking_id:booking,stop_date:DATE,stop_type:"delivery",status:"scheduled",driver_name:"Alice",...extra,
});
const stops = [
 makeStop(10),makeStop(11,mine,{stop_type:"pickup",status:null}),
 makeStop(12,other,{driver_name:"Bob"}),
 makeStop(13,cancelled,{status:"cancelled"}),
 makeStop(14,cancelled,{status:"canceled"}),
 makeStop(15,other,{stop_date:"2026-12-22"}),
 makeStop(16,other,{stop_type:"break"}),
 makeStop(17,null),makeStop(18,"invalid"),
 makeStop(19,hidden,{rlsHidden:true}),
];
const profile={id:driverId,name:"Alice",auth_user_id:uid,active:true,deleted_at:null};
const serviceTables={
 booking_modifiers:[
  {id:id(101),booking_id:mine,booking_item_id:id(201),modifier_group_option_id:id(301),custom_text:"Blue\nAlice",subtotal:999,notes:"private note"},
  {id:id(102),booking_id:other,booking_item_id:null,modifier_group_option_id:null,custom_text:"Unrelated"},
  {id:id(103),booking_id:cancelled,booking_item_id:null,modifier_group_option_id:null,custom_text:"Cancelled"},
  {id:id(104),booking_id:hidden,booking_item_id:null,modifier_group_option_id:null,custom_text:"Not RLS visible"},
 ],
 modifier_group_options:[{id:id(301),option_name:"Color",custom_text_label:"Name"}],
 booking_items:[{id:id(201),booking_id:mine,products:{name:"Castle"}}],
};
let flags, userCalls, calls, serviceCalls, serviceReads, routeRows, routeProfile, scopeError, lookupError;
function reset(){
 flags={active:true,permission:true,interfaces:["driver"],profileId:id(99),driverId,userId:uid,validToken:true,
   failService:false,ignoreScopeFilters:false,ignoreProfileFilters:false,failAuth:false};
 userCalls=[];calls=[];serviceCalls=0;serviceReads=[];routeRows=stops;routeProfile=[profile];scopeError=false;lookupError=false;
}
function query(table, initial, ignore, error, log) {
 let rows=initial;const call={table,fields:"",filters:[],ranges:[]};log.push(call);
 const filter=(k,v,fn)=>{call.filters.push([k,v]);if(!ignore)rows=rows.filter(fn);return q};
 const q={
  select(fields){call.fields=fields;return q},
  eq(k,v){return filter(k,v,r=>r[k]===v)},
  is(k,v){return filter(k,v,r=>r[k]===v)},
  in(k,v){return filter(k,v,r=>v.includes(r[k]))},
  not(){return q},order(){return q},
  maybeSingle(){return Promise.resolve({data:rows.length===1?rows[0]:null,error:error||rows.length>1?{code:"PGRST116"}:null})},
  range(a,b){call.ranges.push([a,b]);return Promise.resolve({data:rows.slice(a,b+1),error:error?{code:"42501"}:null})},
  then(ok,bad){return Promise.resolve({data:rows,error:error?{code:"42501"}:null}).then(ok,bad)},
 };return q;
}
const caller={
 auth:{getUser:async token=>{userCalls.push(token);return flags.validToken?{data:{user:{id:uid}}}:{error:new Error("invalid"),data:{user:null}}}},
 from(table){
   if(table==="route_drivers")return query(table,routeProfile,flags.ignoreProfileFilters,false,calls);
   assert.equal(table,"route_stops");
   return query(table,routeRows.filter(r=>!r.rlsHidden),flags.ignoreScopeFilters,scopeError,calls);
 },
};
const service={from(table){
 assert.ok(table in serviceTables, "No other service table allowed");
 // Deliberately ignore service filters to verify the shared resolver rechecks row scope.
 return query(table,serviceTables[table],true,lookupError&&table==="booking_modifiers",serviceReads);
}};
const api=compile(read("src/app/api/mobile/driver/option-details/route.ts"), {
 "next/server":{NextResponse:{json:(body,init)=>new Response(JSON.stringify(body),init)}},
 "@supabase/supabase-js":{createClient:(url,key,config)=>{
   assert.equal(config.global.headers.Authorization,"Bearer valid");
   return caller;
 }},
 "@/lib/auth/access":{getUnifiedAccess:async()=>{
   if(flags.failAuth)throw Error("unavailable");
   return {user:{id:flags.userId},profileId:flags.profileId,isActive:flags.active,role:"manager",
     can:p=>p==="routes.view"||(p==="preview.driver"&&flags.permission),
     availableInterfaces:flags.interfaces,driverId:flags.driverId};
 }},
 "@/lib/supabase/service":{createServiceClient:()=>{
   serviceCalls++; if(flags.failService)throw Error("unavailable"); return service;
 }},
 "@/lib/booking/operational-option-details":shared,
},["GET"]);
const req=(date=DATE,token="valid")=>new Request(
 "https://fixture.invalid/api/mobile/driver/option-details?date="+date+"&driver_name=Bob&bookingId="+other+"&stopId="+id(12),
 {headers:token?{authorization:"Bearer "+token}:{}},
);
const empty=date=>({success:true,driverId,date,data:{}});
async function checkStatus(expected, request=req()){
 const r=await api.GET(request);
 assert.equal(r.status,expected);
 assert.equal(r.headers.get("cache-control"),"private, no-store");
 assert.equal(serviceCalls,0);
}
async function main(){
 process.env.NEXT_PUBLIC_SUPABASE_URL="https://fixture.invalid";
 process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY="mock";
 reset();await checkStatus(401,req(DATE,""));
 reset();flags.validToken=false;await checkStatus(401);
 for(const change of [{active:false},{permission:false},{interfaces:["admin"]},{profileId:null},{driverId:null},{userId:other}]){
   reset();Object.assign(flags,change);await checkStatus(403);
 }
 reset();flags.failAuth=true;await checkStatus(503);
 for(const changed of [{auth_user_id:other},{id:other},{active:false},{deleted_at:"2026-01-01"},{name:" "}]){
   reset();routeProfile=[{...profile,...changed}];flags.ignoreProfileFilters=true;
   await checkStatus(403);
 }
 reset();routeProfile=[];await checkStatus(403);
 reset();routeProfile=[profile,profile];await checkStatus(403);
 reset();await checkStatus(400,req("2026-02-30"));
 reset();flags.ignoreScopeFilters=true;
 const response=await api.GET(req());assert.equal(response.status,200);
 assert.equal(response.headers.get("cache-control"),"private, no-store");
 assert.deepEqual(userCalls,["valid"]);
 const body=await response.json();
 const entry={bookingId:mine,details:[{id:id(101),bookingItemId:id(201),productName:"Castle",label:"Color · Name",text:"Blue\nAlice"}]};
 assert.deepEqual(body,{success:true,driverId,date:DATE,data:{[id(10)]:entry,[id(11)]:entry}});
 const scopedCall=calls.find(c=>c.table==="route_stops");
 assert.deepEqual(scopedCall.filters,[["stop_date",DATE],["driver_name","Alice"],["stop_type",["delivery","pickup"]]]);
 assert.deepEqual(serviceReads.find(c=>c.table==="booking_modifiers").filters,[["booking_id",[mine]]]);
 assert.equal(serviceCalls,1);
 reset();assert.deepEqual(await (await api.GET(req("2026-12-23"))).json(),empty("2026-12-23"));assert.equal(serviceCalls,0);
 reset();scopeError=true;assert.deepEqual(await (await api.GET(req())).json(),empty(DATE));assert.equal(serviceCalls,0);
 reset();flags.failService=true;assert.deepEqual(await (await api.GET(req())).json(),empty(DATE));
 reset();lookupError=true;
 const fallback=await (await api.GET(req())).json();
 assert.deepEqual(fallback.data[id(10)],{bookingId:mine,details:[]});
 reset();routeRows=Array.from({length:501},(_,i)=>makeStop(1000+i));
 const paged=await (await api.GET(req())).json();
 assert.equal(Object.keys(paged.data).length,501);
 assert.equal(calls.filter(c=>c.table==="route_stops").length,2);
 assert.deepEqual(calls.filter(c=>c.table==="route_stops").flatMap(c=>c.ranges),[[0,499],[500,999]]);
 reset();routeRows=[makeStop(20),makeStop(20,other)];
 assert.deepEqual(await (await api.GET(req())).json(),empty(DATE));assert.equal(serviceCalls,0);
 const mobileApi=read("apps/staff-mobile/src/lib/mobileApi.ts");
 assert.match(mobileApi,/\/api\/mobile\/driver\/option-details\?date=\$\{encodeURIComponent\(date\)\}/);
 assert.match(mobileApi,/result\.data\.date !== date/);
 const screen=read("apps/staff-mobile/src/screens/HomeScreen.tsx");
 assert.doesNotMatch(screen,/MobileOperationalOptionDetails|loadDriverRouteOptionDetailsFromMobile|routeOptionState|optionDetailsByStopId/);
  assert.match(screen,/result\.driverId !== route\.driver\.id/);
 assert.match(screen,/entry\?\.bookingId === stop\.booking_id/);
 assert.match(screen,/routeMarkerState\.route === route && route\?\.date === selectedDate/);
 assert.match(screen,/if \(!current \|\| !result \|\| result\.date !== route\.date/);
 assert.equal((screen.match(/<MobileBookingMarkerIcons/g)||[]).length,3);
 assert.match(screen,/styles\.checklistSheetContent[\s\S]{0,400}<MobileBookingMarkerIcons/);
 console.log("PASS: verified JWT, active driver interface and assignment, date, RLS and exact stop scope, no unrelated service reads, pagination, no-store, marker/payment isolation and three marker bindings without driver option details");
 console.log("NOTE: real Supabase RLS, app rendering, refresh and login behavior require staging/device tests.");
}
reset();main().catch(e=>{console.error(e);process.exitCode=1});
