/* Actual endpoint with simulated caller JWT, routes.view and RLS. */
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {resolve} = require("node:path");
const ts = require("typescript");
const p = resolve(__dirname,"../../src/app/api/admin/mobile/routes/marker-icons/route.ts");
const compiled = ts.transpileModule(fs.readFileSync(p,"utf8"),{
  compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS},
  reportDiagnostics:true,
});
assert.equal((compiled.diagnostics||[]).filter(d=>d.category===ts.DiagnosticCategory.Error).length,0);
const date="2026-12-21", id=n=>"00000000-0000-4000-8000-"+String(n).padStart(12,"0");
const A=id(1),B=id(2),C=id(3);
const stops=[
  {id:id(10),booking_id:A,stop_date:date,stop_type:"delivery"},
  {id:id(11),booking_id:A,stop_date:date,stop_type:"pickup"},
  {id:id(12),booking_id:B,stop_date:"2026-12-22",stop_type:"delivery"},
  {id:id(13),booking_id:B,stop_date:date,stop_type:"break"},
  {id:id(14),booking_id:C,stop_date:date,stop_type:"delivery",hidden:true},
];
let active,staff,allowed,valid,fail,reads;
const icon={id:id(99),label:"Park",publicUrl:"https://fixture.invalid/icon.webp"};
function query(rows,onRun){
  const filters=[];let requested;
  const q={
    select(){return q;},
    eq(k,v){filters.push(r=>r[k]===v);return q;},
    in(k,v){filters.push(r=>v.includes(r[k]));if(k==="id")requested=v;return q;},
    order(){return q;},
    range(a,b){return Promise.resolve({error:null,data:rows.filter(r=>filters.every(f=>f(r))).slice(a,b+1)});},
    then(yes,no){if(onRun)onRun(requested);return Promise.resolve({error:null,data:rows.filter(r=>filters.every(f=>f(r)))}).then(yes,no);},
  };return q;
}
const caller={
  auth:{getUser:async()=>valid?{data:{user:{id:id(90)}},error:null}:{data:{user:null},error:new Error("bad token")}},
  from(table){assert.equal(table,"route_stops");return query(stops.filter(r=>!r.hidden));},
};
const trusted={
  from(table){assert.equal(table,"bookings");return query([{id:A},{id:B},{id:C}], ids=>{reads.push(ids);assert.deepEqual(ids,[A]);});},
};
const helperPath=resolve(__dirname,"../../src/lib/booking/operational-option-details.ts");
const helperModule={exports:{}};
new Function("require","module","exports",ts.transpileModule(fs.readFileSync(helperPath,"utf8"),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText)(name=>{throw Error(name);},helperModule,helperModule.exports);
const modules={
  "@/lib/booking/operational-option-details":helperModule.exports,
  "next/server":{NextResponse:{json:(data,init={})=>new Response(JSON.stringify(data),init)}},
  "@supabase/supabase-js":{createClient:()=>caller},
  "@/lib/auth/access":{isStaffRole:()=>staff,getUnifiedAccess:async()=>({user:{id:id(90)},isActive:active,role:"manager",can:p=>allowed&&p==="routes.view"})},
  "@/lib/supabase/service":{createServiceClient:()=>{if(fail)throw new Error("unavailable");return trusted;}},
  "@/lib/booking/booking-marker-colors": {loadBookingMarkerColors:async(db,ids)=>{assert.equal(db,trusted);assert.deepEqual(Array.from(ids),[A]);return new Map([[A,"#2f6fa3"]]);}},
  "@/lib/booking/booking-marker-icons":{loadBookingMarkerIcons:async(db,rows)=>{
    assert.equal(db,trusted);assert.deepEqual(rows.map(r=>r.id),[A]);
    return {byBookingId:new Map([[A,[icon]]])};
  }},
};
const mod={exports:{}};
new Function("require","module","exports",compiled.outputText)(name=>{assert.ok(name in modules,name);return modules[name];},mod,mod.exports);
const GET=mod.exports.GET;
function reset(){active=staff=allowed=valid=true;fail=false;reads=[];}
function req(d=date,token="valid"){return new Request("https://fixture.invalid/api/admin/mobile/routes/marker-icons?date="+d+"&bookingId="+C,{headers:token?{authorization:"Bearer "+token}:{}});}
async function main(){
  process.env.NEXT_PUBLIC_SUPABASE_URL="https://fixture.invalid";
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY="mock";
  reset();assert.equal((await GET(req(date,""))).status,401);assert.equal(reads.length,0);
  reset();valid=false;assert.equal((await GET(req())).status,401);assert.equal(reads.length,0);
  reset();active=false;assert.equal((await GET(req())).status,403);assert.equal(reads.length,0);
  reset();staff=false;assert.equal((await GET(req())).status,403);assert.equal(reads.length,0);
  reset();allowed=false;assert.equal((await GET(req())).status,403);assert.equal(reads.length,0);
  reset();assert.equal((await GET(req("2026-02-30"))).status,400);assert.equal(reads.length,0);
  reset();assert.deepEqual(await(await GET(req())).json(),{success:true,data:{[id(10)]:[icon],[id(11)]:[icon]},markerColors:{[id(10)]:"#2f6fa3",[id(11)]:"#2f6fa3"}});assert.equal(reads.length,1);
  reset();assert.deepEqual(await(await GET(req("2026-12-23"))).json(),{success:true,data:{}});assert.equal(reads.length,0);
  reset();fail=true;assert.deepEqual(await(await GET(req())).json(),{success:true,data:{},markerColors:{}});
  console.log("PASS: routes.view without bookings.view, verified JWT, active staff, simulated RLS scope, date, marker-only output and fallback");
  console.log("NOTE: actual RLS and Storage require staging tests.");
}
main().catch(e=>{console.error(e);process.exitCode=1;});
