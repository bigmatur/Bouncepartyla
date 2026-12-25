"use strict";
const assert=require("node:assert/strict");
const fs=require("node:fs");
const {resolve}=require("node:path");
const root=resolve(__dirname,"../..");
let ts;
try{ts=require("typescript")}catch(e){if(e.code!=="MODULE_NOT_FOUND")throw e}
function compile(path,dep){
  const result=ts.transpileModule(fs.readFileSync(path,"utf8"),{
    compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS},
    reportDiagnostics:true,
  });
  assert.equal((result.diagnostics||[]).filter(d=>d.category===ts.DiagnosticCategory.Error).length,0);
  const m={exports:{}};
  new Function("require","module","exports",result.outputText)(dep,m,m.exports);
  return m.exports;
}
const helperPath=resolve(root,"src/lib/booking/operational-option-details.ts");
const helper=ts?compile(helperPath,()=>{throw Error("Unexpected import")}):require(helperPath);
const {loadVisibleRouteOptionStops:scope,loadOperationalOptionDetails:load,optionDetailsByStop:map,isOptionDetailsDate:valid}=helper;
const id=n=>"00000000-0000-4000-8000-"+String(n).padStart(12,"0");
const b1=id(1),b2=id(2),b3=id(3),s1=id(4),s2=id(5),s3=id(6),i1=id(7),i2=id(8),o1=id(9),m1=id(10),m2=id(11);
const date="2026-12-21";
const stops=[{id:s1,booking_id:b1},{id:s2,booking_id:b1},{id:s3,booking_id:b2},{id:id(12),booking_id:null}];
const rows=[
 {id:m1,booking_id:b1,booking_item_id:i1,modifier_group_option_id:o1,quantity:2,custom_text:"Alice\nBlue"},
 {id:m2,booking_id:b1,booking_item_id:i2,modifier_group_option_id:o1,custom_text:"Bob"},
 {id:id(13),booking_id:b2,booking_item_id:i1,modifier_group_option_id:o1,custom_text:"Wrong item link"},
 {id:id(14),booking_id:b3,booking_item_id:i1,modifier_group_option_id:o1,custom_text:"Unrelated"},
];
function db(tables,{errors={},ignoreFilter=false}={}){
 const calls=[];
 return {calls,auth:{async getUser(){return {data:{user:{id:"staff"}}}}},from(table){
   const c={table,filters:[],fields:""};calls.push(c);
   let data=tables[table]||[];
   const q={select(fields){c.fields=fields;if(table==="booking_modifiers")assert.ok(!fields.split(",").map(s=>s.trim()).includes("label"),"booking_modifiers.label does not exist");return q},eq(k,v){c.filters.push([k,v]);return q},
     not(k,op,v){assert.deepEqual([k,op,v],["custom_text","is",null]);return q},
     in(k,v){c.filters.push([k,v]);if(!ignoreFilter&&k!=="stop_type")data=data.filter(r=>v.includes(r[k]));return q},
     order(k){assert.equal(k,"id");return q},range(a,b){c.range=[a,b];const fault=typeof errors[table]==="function"?errors[table](c.fields):errors[table];const selected=c.fields.includes("custom_text")?data:data.map(({custom_text,...row})=>row);return Promise.resolve({data:selected.slice(a,b+1),error:fault})},
     then(ok,bad){return Promise.resolve({data,error:errors[table]}).then(ok,bad)}
   };return q;
 }};
}
const tables={route_stops:stops,booking_modifiers:rows,modifier_group_options:[{id:o1,option_name:"Color",custom_text_label:"Name"}],
 booking_items:[{id:i1,booking_id:b1,products:{name:"Castle"}},{id:i2,booking_id:b1,products:{name:"Castle"}}]};
async function main(){
 assert.equal(valid(date),true);assert.equal(valid("2026-02-30"),false);
 const rls=db(tables);
 const scoped=await scope(rls,date,[s1,s2]);
 assert.deepEqual(scoped,stops.slice(0,2));
 assert.deepEqual(rls.calls[0].filters,[["stop_date",date],["stop_type",["delivery","pickup"]],["id",[s1,s2]]]);
 assert.deepEqual(await scope(rls,date,[]),[]);
 const svc=db(tables,{ignoreFilter:true});
 const details=await load(svc,[b1,b2]);
 assert.equal(details.has(b3),false);
 assert.deepEqual(details.get(b1).map(r=>r.text),["Alice\nBlue","Bob"]);
 assert.equal(details.get(b1)[0].productName,"Castle");
 assert.equal(details.get(b2)[0].bookingItemId,null);
 assert.equal(details.get(b2)[0].productName,null);
 const result=map(scoped,details);
 assert.deepEqual(Object.keys(result),[s1,s2]);assert.equal(result[s1].bookingId,b1);
 assert.equal(result[s1].details.length,2);
 assert.equal((await load(db(tables,{errors:{modifier_group_options:{code:"42501"}}}),[b1])).get(b1)[0].label,"Option details");
 assert.equal((await load(db(tables,{errors:{booking_modifiers:{code:"42703"}}}),[b1])).size,0);
 const allTables={...tables,booking_modifiers:[...rows,{id:id(15),booking_id:b1,booking_item_id:i1,modifier_id:id(19),quantity:1,custom_text:null},{id:id(16),booking_id:b1,booking_item_id:i2,modifier_group_option_id:o1,custom_text:" "},{id:id(17),booking_id:b1,booking_item_id:i1,modifier_id:id(18),custom_text:null}],modifiers:[{id:id(18),name:"Historic legacy option"},{id:id(19),name:"Power Outlet"}]};
 const allService=db(allTables,{ignoreFilter:true});
 const all=await load(allService,[b1,b2],true);
 assert.equal(all.has(b3),false);
 assert.deepEqual(all.get(b1).map(r=>[r.label,r.text,r.quantity,r.bookingItemId]),[
  ["Color","Alice\nBlue",2,i1],["Color","Bob",1,i2],
  ["Power Outlet","",1,i1],["Color","",1,i2],["Historic legacy option","",1,i1]]);
 assert.equal(all.get(b2)[0].bookingItemId,null);
 assert.ok(!allService.calls.find(c=>c.table==="booking_modifiers").fields.match(/subtotal|unit_price|notes/));
 assert.deepEqual((await load(db(allTables),[b1])).get(b1).map(row=>row.text),["Alice\nBlue","Bob"]);
 const legacyAll=await load(db(allTables,{errors:{booking_modifiers:fields=>fields.includes("custom_text")?{code:"42703",message:"column custom_text does not exist"}:null}}),[b1],true);
 assert.equal(legacyAll.get(b1).length,5);
 assert.ok(legacyAll.get(b1).every(row=>row.text===""));
 assert.equal((await load(db(allTables,{errors:{booking_modifiers:{code:"42501",message:"permission denied"}}}),[b1],true)).size,0);
 const empty=db(tables);assert.equal((await load(empty,[])).size,0);assert.equal(empty.calls.length,0);
 const many=Array.from({length:501},(_,i)=>({...rows[0],id:id(1000+i)}));
 assert.equal((await load(db({...tables,booking_modifiers:many}),[b1])).get(b1).length,501);
 await assert.rejects(()=>scope(db(tables,{errors:{route_stops:{code:"42501"}}}),date),/scope unavailable/);
 const routePath=resolve(root,"src/app/api/admin/mobile/routes/option-details/route.ts");
 const apiSource=fs.readFileSync(routePath,"utf8");
 assert.match(apiSource,/auth\.getUser\(token\)/);
 assert.match(apiSource,/access\.can\("routes.view"\)/);
 assert.match(apiSource,/loadVisibleRouteOptionStops\(auth.supabase, date\)/);
 if(ts){
   process.env.NEXT_PUBLIC_SUPABASE_URL="https://test.invalid";process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY="test";
   let permission=true,active=true,role="staff",sessionOK=true,serviceCalls=0;
   const caller=db({route_stops:stops.slice(0,2)});
   caller.auth.getUser=async()=>sessionOK?{data:{user:{id:"staff"}}}:{error:{message:"invalid"},data:{user:null}};
   const api=compile(routePath,name=>{
     if(name==="next/server")return {NextResponse:{json:(body,init)=>({body,status:init?.status||200,headers:new Headers(init?.headers)})}};
     if(name==="@supabase/supabase-js")return {createClient:()=>caller};
     if(name==="@/lib/auth/access")return {isStaffRole:r=>r==="staff",getUnifiedAccess:async()=>({user:{id:"staff"},isActive:active,role,can:p=>permission&&p==="routes.view"})};
     if(name==="@/lib/supabase/service")return {createServiceClient:()=>{serviceCalls++;return db(tables)}};
     if(name==="@/lib/booking/operational-option-details")return helper;
     throw Error(name);
   });
   const req=(token="Bearer test",d=date)=>new Request("https://test.invalid/?date="+d,{headers:{Authorization:token}});
   assert.equal((await api.GET(req(""))).status,401);
   sessionOK=false;assert.equal((await api.GET(req())).status,401);sessionOK=true;
   active=false;assert.equal((await api.GET(req())).status,403);active=true;
   permission=false;assert.equal((await api.GET(req())).status,403);permission=true;
   role="customer";assert.equal((await api.GET(req())).status,403);role="staff";
   assert.equal((await api.GET(req("Bearer test","2026-02-30"))).status,400);
   assert.equal(serviceCalls,0);
   const response=await api.GET(req());
   assert.deepEqual(Object.keys(response.body.data),[s1,s2]);assert.equal(serviceCalls,1);
   // Web-only release: existing mobile API stays text-only, even with unknown query flags.
   const unchanged=await api.GET(new Request("https://test.invalid/?date="+date+"&includeOptions=1",{headers:{Authorization:"Bearer test"}}));
   assert.deepEqual(unchanged.body,response.body);
 }
 const web=fs.readFileSync(resolve(root,"src/app/admin/routes/page.tsx"),"utf8");
 assert.match(web,/loadVisibleRouteOptionStops\(supabase, selectedDate/);
 assert.match(web,/modifiers\.map\(\(\{ custom_text, \.\.\.modifier \}/);
 const mobile=fs.readFileSync(resolve(root,"apps/staff-mobile/src/admin/screens/AdminRoutesScreen.tsx"),"utf8");
 assert.match(mobile,/entry\?\.bookingId === stop.booking_id/);
 assert.match(mobile,/markerVersion !== markerLoadVersion.current/);
 console.log("PASS: RLS stop scope, exact booking/item identity, duplicate stop handling, historical labels, pagination, missing schema fallback, marker isolation and UI wiring");
 if(ts) console.log("PASS: mocked API JWT, active staff, routes.view, date validation and no service reads before authorization");
 else console.log("NOTE: API authorization assertions require installed TypeScript; source-only fixture verified wiring.");
 console.log("NOTE: real RLS and device/browser UI require staging.");
}
main().catch(e=>{console.error(e);process.exitCode=1});
