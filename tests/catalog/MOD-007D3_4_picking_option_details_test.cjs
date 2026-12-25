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
const layout = compile(read("src/lib/booking/picking-option-layout.ts"), {},
  ["partitionPickingOptions"]);
const picking = compile(read("src/lib/booking/picking-operational-option-details.ts"),
  {"./operational-option-details":shared}, ["loadPickingOperationalOptionDetails"]);
const DATE="2026-12-22";
const id=n=>"00000000-0000-4000-8000-"+String(n).padStart(12,"0");
const uid=id(1), mine=id(2), other=id(3), hidden=id(4), canceled=id(5), refunded=id(6), noBooking=id(7);
const stop=(n,booking=mine,extra={})=>({id:id(n),booking_id:booking,stop_date:DATE,stop_type:"delivery",status:"scheduled",...extra});
const stops=[stop(10),stop(11),stop(12,other,{stop_type:"pickup"}),stop(13,other,{status:"cancelled"}),stop(14,other,{status:"canceled"}),stop(15,other,{stop_date:"2026-12-23"}),stop(16,hidden,{rlsHidden:true}),stop(17,canceled),stop(18,refunded),stop(19,noBooking),stop(20,null),stop(21,"bad")];
const bookings=[{id:mine,status:"booked"},{id:other,status:"booked"},{id:hidden,status:"booked"},{id:canceled,status:"canceled"},{id:refunded,status:"refunded"}];
const serviceTables={booking_modifiers:[
 {id:id(101),booking_id:mine,booking_item_id:id(201),modifier_group_option_id:id(301),custom_text:"Pink / Alice",notes:"private"},
 {id:id(199),booking_id:mine,booking_item_id:id(201),modifier_id:id(302),modifier_group_id:id(402),quantity:1,custom_text:null},
 {id:id(102),booking_id:other,booking_item_id:null,modifier_group_option_id:null,custom_text:"Unrelated"},
 {id:id(103),booking_id:hidden,booking_item_id:null,modifier_group_option_id:null,custom_text:"Hidden"},
 {id:id(104),booking_id:canceled,booking_item_id:null,modifier_group_option_id:null,custom_text:"Canceled"},
 {id:id(105),booking_id:refunded,booking_item_id:null,modifier_group_option_id:null,custom_text:"Refunded"},
 {id:id(106),booking_id:noBooking,booking_item_id:null,modifier_group_option_id:null,custom_text:"No booking"},
 ],modifier_group_options:[{id:id(301),option_name:"Color",modifier_group_id:id(401),custom_text_label:"Name"}],modifier_groups:[{id:id(401),name:"Balloon colors"},{id:id(402),name:"Power source"},{id:id(900),name:"Unrelated"}],modifiers:[{id:id(302),name:"Power Outlet"}],
 booking_items:[{id:id(201),booking_id:mine,products:{name:"Castle"}}]};
let flags,calls,serviceCalls,serviceReads,routeRows,bookingRows;
function reset(){flags={token:true,active:true,staff:true,permission:true,userId:uid,ignore:false,stopError:false,bookingError:false,lookupError:false,failService:false,failAuth:false,groupError:false};calls=[];serviceCalls=0;serviceReads=[];routeRows=stops;bookingRows=bookings;}
function query(table,initial,ignore,error,log){
 let rows=initial;const call={table,fields:"",filters:[],ranges:[]};log.push(call);
 const filter=(k,v,fn)=>{call.filters.push([k,v]);if(!ignore)rows=rows.filter(fn);return q};
 const q={select(fields){call.fields=fields;if(table==="booking_modifiers")assert.ok(!fields.split(",").map(s=>s.trim()).includes("label"),"booking_modifiers.label does not exist");return q},eq(k,v){return filter(k,v,r=>r[k]===v)},in(k,v){return filter(k,v,r=>v.includes(r[k]))},
  not(k,op,v){if(k==="status")return filter(k,v,r=>!["cancelled","refunded"].includes(r.status));return q},
  order(){return q},range(a,b){call.ranges.push([a,b]);return Promise.resolve({data:rows.slice(a,b+1),error:error?{code:"42501"}:null})},
  then(ok,bad){return Promise.resolve({data:rows,error:error?{code:"42501"}:null}).then(ok,bad)}
 };return q;
}
const caller={auth:{getUser:async()=>flags.token?{data:{user:{id:uid}}}:{error:new Error("invalid"),data:{user:null}}},
 from(table){
  if(table==="route_stops")return query(table,routeRows.filter(r=>!r.rlsHidden),flags.ignore,flags.stopError,calls);
  assert.equal(table,"bookings");return query(table,bookingRows,flags.ignore,flags.bookingError,calls);
 }};
const service={from(table){assert.ok(table in serviceTables,table);return query(table,serviceTables[table],true,(flags.lookupError&&table==="booking_modifiers")||(flags.groupError&&table==="modifier_groups"),serviceReads)}};
function factory(){serviceCalls++;if(flags.failService)throw Error("unavailable");return service}
const api=compile(read("src/app/api/admin/mobile/inventory/picking/option-details/route.ts"),{
 "next/server":{NextResponse:{json:(body,init)=>new Response(JSON.stringify(body),init)}},
 "@supabase/supabase-js":{createClient:(url,key,opts)=>{assert.equal(opts.global.headers.Authorization,"Bearer valid");return caller}},
 "@/lib/auth/access":{isStaffRole:role=>role==="warehouse",getUnifiedAccess:async()=>{
   if(flags.failAuth)throw Error("unavailable");
   return {user:{id:flags.userId},role:flags.staff?"warehouse":"customer",isActive:flags.active,can:p=>flags.permission&&p==="inventory.view"};
 }},
 "@/lib/supabase/service":{createServiceClient:factory},
 "@/lib/booking/operational-option-details":shared,
 "@/lib/booking/picking-operational-option-details":picking,
},["GET"]);
const req=(date=DATE,token="valid")=>new Request("https://test.invalid/?date="+date+"&bookingId="+other+"&stopId="+id(12),{headers:token?{Authorization:"Bearer "+token}:{}});
async function status(code,request=req()) {const res=await api.GET(request);assert.equal(res.status,code);assert.equal(res.headers.get("cache-control"),"private, no-store");assert.equal(serviceCalls,0)}
const empty=date=>({success:true,date,data:{}});
function testLayout() {
 const choice=(id,bookingItemId,label,text="")=>({id,bookingItemId,productName:"Castle",groupName:"Color",label,text});
 const option1=choice("balls-a","item-a","Pink/White/Clear","Extra pink");
 const option2=choice("balls-b","item-b","Pink/White/Clear","Extra white");
 const option3=choice("same-stock","item-a","White","Separate selection");
 const info=choice("grass","item-a","Grass");
 const missing=choice("balloons","item-a","Light Pink","blue");
 const noInventory=choice("no-inventory","item-a","Generator");
 const canceled=choice("canceled","item-a","Cone");
 const normalComponent=choice("base-component","item-a","Normal component");
 const mismatch=choice("mismatch","item-b","Generator");
 const unlinked=choice("unlinked",null,"House");
 const link=(id,booking_item_id,inventory_item_id,track_inventory=true)=>({id,booking_item_id,inventory_item_id,track_inventory});
 const modifiers=[
  link("balls-a","item-a","balls"),link("balls-b","item-b","balls"),
  link("same-stock","item-a","balls"),link("grass","item-a",null,false),
  link("balloons","item-a","balloons"),link("no-inventory","item-a",null),
  link("canceled","item-a","cone"),link("base-component","item-a","base"),
  link("mismatch","item-a","balls"),link("unlinked",null,"balls"),
 ];
 const row=(id,bookingItemId,inventoryItemId,extra={})=>({id,bookingItemId,inventoryItemId,isAdditional:true,status:"reserved",...extra});
 const rows=[row("row-b","item-b","balls"),row("row-a-first","item-a","balls"),
  row("row-a-second","item-a","balls"),row("row-base","item-a","base",{isAdditional:false}),
  row("row-cone","item-a","cone",{status:"cancelled"}),row("row-unlinked","","balls")];
 const details=[option1,option2,option3,info,missing,noInventory,canceled,normalComponent,mismatch,unlinked];
 const result=layout.partitionPickingOptions(details,modifiers,rows);
 assert.deepEqual(result.attachedByRowId.get("row-a-first"),[option1,option3]);
 assert.deepEqual(result.attachedByRowId.get("row-b"),[option2]);
 assert.equal(result.attachedByRowId.has("row-a-second"),false);
 assert.deepEqual(result.informational,[info,missing,noInventory,canceled,normalComponent,mismatch,unlinked]);
 assert.deepEqual([...result.unmatchedStockIds],["balloons","no-inventory","canceled","base-component","mismatch","unlinked"]);
 assert.deepEqual(layout.partitionPickingOptions(details,modifiers,[]).informational,details);
 assert.deepEqual(layout.partitionPickingOptions(details,[],rows).informational,details);
 assert.deepEqual(layout.partitionPickingOptions().informational,[]);
 assert.equal(result.informational.length+[...result.attachedByRowId.values()].flat().length,details.length);
}
async function main(){
 testLayout();
 process.env.NEXT_PUBLIC_SUPABASE_URL="https://test.invalid";process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY="test";
 reset();await status(401,req(DATE,""));
 reset();flags.token=false;await status(401);
 for(const change of [{active:false},{staff:false},{permission:false},{userId:other}]){
  reset();Object.assign(flags,change);await status(403);
 }
 reset();flags.failAuth=true;await status(503);
 reset();await status(400,req("2026-02-30"));
 reset();flags.ignore=true;
 const response=await api.GET(req());assert.equal(response.status,200);
 assert.equal(response.headers.get("cache-control"),"private, no-store");
 const entry={bookingId:mine,details:[{id:id(101),bookingItemId:id(201),productName:"Castle",label:"Color · Name",text:"Pink / Alice"}]};
 assert.deepEqual(await response.json(),{success:true,date:DATE,data:{[id(10)]:entry,[id(11)]:entry}});
 assert.deepEqual(calls[0].filters,[["stop_date",DATE],["stop_type","delivery"]]);
 assert.deepEqual(serviceReads.find(c=>c.table==="booking_modifiers").filters,[["booking_id",[mine]]]);
 assert.equal(serviceCalls,1);
 reset();
 const allResponse=await picking.loadPickingOperationalOptionDetails(caller,factory,DATE,[{id:id(10),booking_id:mine}],true);
 assert.deepEqual(Object.keys(allResponse),[id(10)]);
 assert.equal(allResponse[id(10)].details[0].label,"Color");
 assert.equal(allResponse[id(10)].details[0].quantity,1);
 assert.equal(allResponse[id(10)].details[0].groupName,"Balloon colors");
 assert.equal(allResponse[id(10)].details[1].groupName,"Power source");
 assert.deepEqual(serviceReads.find(c=>c.table==="modifier_groups").filters,[["id",[id(401),id(402)]]]);
 assert.equal(allResponse[id(10)].details[1].label,"Power Outlet");
 assert.equal(allResponse[id(10)].details[1].text,"");
 reset();flags.groupError=true;
 const fallback=await picking.loadPickingOperationalOptionDetails(caller,factory,DATE,[{id:id(10),booking_id:mine}],true);
 assert.equal(fallback[id(10)].details[0].label,"Color");
 assert.equal(fallback[id(10)].details[0].text,"Pink / Alice");
 assert.equal(fallback[id(10)].details[0].groupName,undefined);
 reset();assert.deepEqual(await picking.loadPickingOperationalOptionDetails(caller,factory,DATE,[{id:id(10),booking_id:mine},{id:id(11),booking_id:other}]),{[id(10)]:entry});
 assert.ok(!serviceReads.some(c=>c.table==="modifier_groups"));
 reset();assert.deepEqual(await picking.loadPickingOperationalOptionDetails(caller,factory,DATE,[]),{});assert.equal(serviceCalls,0);
 reset();bookingRows=[];assert.deepEqual(await (await api.GET(req())).json(),empty(DATE));assert.equal(serviceCalls,0);
 for(const change of [{stopError:true},{bookingError:true}]){
  reset();Object.assign(flags,change);assert.deepEqual(await (await api.GET(req())).json(),empty(DATE));assert.equal(serviceCalls,0);
 }
 reset();flags.failService=true;assert.deepEqual(await (await api.GET(req())).json(),empty(DATE));
 reset();flags.lookupError=true;assert.deepEqual((await (await api.GET(req())).json()).data[id(10)],{bookingId:mine,details:[]});
 reset();routeRows=Array.from({length:501},(_,i)=>stop(1000+i));assert.equal(Object.keys((await (await api.GET(req())).json()).data).length,501);
 assert.deepEqual(calls.filter(c=>c.table==="route_stops").flatMap(c=>c.ranges),[[0,499],[500,999]]);
 reset();routeRows=[stop(10),stop(10,other)];assert.deepEqual(await (await api.GET(req())).json(),empty(DATE));assert.equal(serviceCalls,0);
 const web=read("src/app/admin/inventory/picking/page.tsx");
 assert.match(web,/requireAdminDataPermission\("inventory.view"\)/);
 assert.match(web,/sessionSupabase, createServiceClient, selectedIso/);
 assert.match(web,/selectedBookings.flatMap/);
 assert.match(web,/entry\?\.bookingId === booking.id/);
 assert.match(web,/row.bookingItemId === group.key/);
 assert.match(web,/partitionPickingOptions\(/);
 assert.match(web,/itemGroups\.flatMap\(group => group\.additionalRows\)/);
 assert.match(web,/details=\{informational\.filter/);
 assert.match(web,/attachedByRowId\.get\(row\.id\)\?\.map/);
 assert.match(web,/Customer comment: /);
 assert.doesNotMatch(web,/Option details \(/);
 const component=read("src/components/admin/BookingOperationalOptionDetails.tsx");
 assert.match(component,/row\.groupName &&/);
 assert.match(component,/No matching additional picking item/);
 assert.match(component,/\{row\.groupName\}/);
 const mobile=read("apps/staff-mobile/src/admin/screens/AdminPickingScreen.tsx");
 assert.match(mobile,/markerVersion !== markerLoadVersion.current \|\| !result/);
 assert.match(mobile,/optionState\?\.date === date/);
 assert.match(mobile,/entry\?\.bookingId === order.booking.id/);
  assert.ok(mobile.includes("<MobileOperationalOptionDetails details={optionDetails} compact />"));
  assert.ok(mobile.includes("informational.filter(row => row.bookingItemId === group.key)"));
  assert.ok(mobile.includes("informational.filter(row => !itemGroups.some(group => group.key === row.bookingItemId))"));
 assert.ok(mobile.includes("attachedByRowId.get(item.id)?.map"));
 assert.ok(mobile.includes("Inventory verification required"));
 assert.ok(mobile.includes("partitionPickingOptions("));
 console.log("PASS: inventory.view only, verified JWT, session/RLS delivery and booking scope, cancellation/refund exclusion, exact selected stop, pagination, no early service reads, private cache policy and web/mobile UI wiring");
 console.log("NOTE: live RLS and warehouse picking regressions require staging/browser/device tests.");
}
reset();main().catch(e=>{console.error(e);process.exitCode=1});
