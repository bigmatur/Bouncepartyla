/* Actual driver marker endpoint with simulated auth, RLS and catalog reads. */
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { resolve } = require("node:path");
const ts = require("typescript");

const path = resolve(__dirname, "../../src/app/api/mobile/driver/marker-icons/route.ts");
const transpiled = ts.transpileModule(fs.readFileSync(path, "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  reportDiagnostics: true,
});
assert.equal((transpiled.diagnostics || []).filter(d => d.category === ts.DiagnosticCategory.Error).length, 0);
const DATE = "2026-12-21";
const ID = n => "00000000-0000-4000-8000-" + String(n).padStart(12,"0");
const uid = ID(1), driverId = ID(2), mine = ID(3), other = ID(4), cancelled = ID(5);
const stops = [
  { id: ID(10), booking_id: mine, stop_date: DATE, driver_name: "Alice", stop_type: "delivery", status: "scheduled" },
  { id: ID(11), booking_id: mine, stop_date: DATE, driver_name: "Alice", stop_type: "pickup", status: null },
  { id: ID(12), booking_id: other, stop_date: DATE, driver_name: "Bob", stop_type: "delivery", status: "scheduled" },
  { id: ID(13), booking_id: cancelled, stop_date: DATE, driver_name: "Alice", stop_type: "delivery", status: "cancelled" },
  { id: ID(14), booking_id: other, stop_date: "2026-12-22", driver_name: "Alice", stop_type: "delivery", status: "scheduled" },
  { id: ID(15), booking_id: other, stop_date: DATE, driver_name: "Alice", stop_type: "break", status: "scheduled" },
];
let enabled, linked, invalidToken, failService, serviceReads, verifiedInputs;
const icon = { id: ID(99), publicUrl: "https://fixture.invalid/icon.webp", label: "Generator" };
function query(rows, onRun = null) {
  const filters = [];
  let requestedIds;
  const q = {
    select(){ return q; },
    eq(k,v){ filters.push(r => r[k]===v); return q; },
    is(k,v){ filters.push(r => r[k]===v); return q; },
    in(k,v){ filters.push(r => v.includes(r[k])); if(k==="id") requestedIds=v; return q; },
    or(v){ assert.equal(v,"status.is.null,status.neq.cancelled"); filters.push(r => r.status!=="cancelled"); return q; },
    order(){return q;}, limit(){return q;},
    range(a,b){return Promise.resolve({data:rows.filter(r=>filters.every(f=>f(r))).slice(a,b+1),error:null});},
    maybeSingle(){return Promise.resolve({data: rows.filter(r => filters.every(f=>f(r)))[0] || null,error:null});},
    then(yes,no){
      if(onRun) onRun(requestedIds);
      return Promise.resolve({data:rows.filter(r => filters.every(f => f(r))),error:null}).then(yes,no);
    },
  };
  return q;
}
const authClient = {
  auth:{ getUser:async () => invalidToken ? {error:new Error("invalid"), data:{user:null}} : {error:null,data:{user:{id:uid}}} },
  from(table){
    if(table==="route_drivers") return query([{ id:driverId,name:"Alice",auth_user_id:linked?uid:ID(999),active:true,deleted_at:null }]);
    assert.equal(table,"route_stops");
    return query(stops);
  },
};
const service = {
  from(table){
    assert.equal(table,"bookings");
    return query([{id:mine,venue_type:"park",booking_modifiers:[]},{id:other},{id:cancelled}], ids => {
      serviceReads.push(ids);
      assert.deepEqual(ids,[mine], "service must receive only assigned visible bookings");
    });
  },
};
const overrides = {
  "next/server":{NextResponse:{json:(data,init={}) => new Response(JSON.stringify(data),init)}},
  "@supabase/supabase-js":{createClient:()=>authClient},
  "@/lib/auth/access":{getUnifiedAccess:async()=>({
    user:{id:uid}, profileId:ID(99), isActive:enabled, can:()=>true, availableInterfaces:["driver"],driverId,
  })},
  "@/lib/supabase/service":{createServiceClient:()=>{
    if(failService) throw new Error("unavailable");
    return service;
  }},
  "@/lib/booking/booking-marker-icons":{loadBookingMarkerIcons:async(db,inputs)=>{
    assert.equal(db,service);
    verifiedInputs=inputs;
    return {byBookingId:new Map([[mine,[icon]]])};
  }},
};
const mod = {exports:{}};
new Function("require","module","exports",transpiled.outputText)(
  name=>{assert.ok(name in overrides,name);return overrides[name];},mod,mod.exports);
const GET=mod.exports.GET;
function reset(){enabled=true;linked=true;invalidToken=false;failService=false;serviceReads=[];verifiedInputs=[];}
function req(date=DATE,token="valid"){return new Request(
  "https://fixture.invalid/api/mobile/driver/marker-icons?date="+date+"&driver_name=Bob&bookingId="+other,
  {headers:token?{authorization:"Bearer "+token}:{}}
);}
async function main(){
  process.env.NEXT_PUBLIC_SUPABASE_URL="https://fixture.invalid";
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY="mock";
  reset(); assert.equal((await GET(req(DATE,""))).status,401); assert.equal(serviceReads.length,0);
  reset(); invalidToken=true; assert.equal((await GET(req())).status,401); assert.equal(serviceReads.length,0);
  reset(); enabled=false; assert.equal((await GET(req())).status,403); assert.equal(serviceReads.length,0);
  reset(); linked=false; assert.equal((await GET(req())).status,403); assert.equal(serviceReads.length,0);
  reset(); assert.equal((await GET(req("2026-02-30"))).status,400); assert.equal(serviceReads.length,0);
  reset(); const success=await (await GET(req())).json();
  assert.deepEqual(success,{success:true,data:{[ID(10)]:[icon],[ID(11)]:[icon]}});
  assert.deepEqual(verifiedInputs.map(row=>row.id),[mine]);
  assert.equal(serviceReads.length,1);
  reset(); const noStops=await (await GET(req("2026-12-23"))).json();
  assert.deepEqual(noStops,{success:true,data:{}}); assert.equal(serviceReads.length,0);
  reset(); failService=true; assert.deepEqual(await (await GET(req())).json(),{success:true,data:{}});
  console.log("PASS: auth, active assignment, date validation, scoped delivery/pickup, no unrelated service reads, marker-only response, failure fallback");
  console.log("NOTE: real Supabase RLS, Storage and driver integration require staging tests.");
}
main().catch(e=>{console.error(e);process.exitCode=1;});
