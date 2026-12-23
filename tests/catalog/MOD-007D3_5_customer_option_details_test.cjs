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
const customer = compile(read("src/lib/booking/customer-booking-option-details.ts"),
  {"./operational-option-details":shared}, ["loadCustomerBookingOptionDetails","loadPreviewBookingOptionDetails"]);
const id=n=>"00000000-0000-4000-8000-"+String(n).padStart(12,"0");
const owner=id(1), otherOwner=id(2), booking=id(3), otherBooking=id(4);
const item1=id(11), item2=id(12), option=id(21);
const rows=[
 {id:id(101),booking_id:booking,booking_item_id:item1,modifier_group_option_id:option,custom_text:"Blue\nAlice",notes:"private",subtotal:999},
 {id:id(102),booking_id:booking,booking_item_id:item2,modifier_group_option_id:option,custom_text:"Pink"},
 {id:id(103),booking_id:booking,booking_item_id:null,modifier_group_option_id:null,custom_text:"Unlinked"},
 {id:id(104),booking_id:otherBooking,booking_item_id:item1,modifier_group_option_id:option,custom_text:"Other customer"},
 {id:id(105),booking_id:booking,booking_item_id:id(13),modifier_group_option_id:option,custom_text:"Historical"},
 {id:id(106),booking_id:booking,booking_item_id:item1,modifier_group_option_id:option,custom_text:"   "},
 {id:id(107),booking_id:booking,booking_item_id:item1,modifier_group_option_id:option,custom_text:"x".repeat(1001)},
];
const tables={
 bookings:[{id:booking,customer_id:owner},{id:otherBooking,customer_id:otherOwner}],
 booking_modifiers:rows,
 modifier_group_options:[{id:option,option_name:"Color",custom_text_label:"Name"}],
 booking_items:[
  {id:item1,booking_id:booking,products:{name:"Castle"}},
  {id:item2,booking_id:booking,products:{name:"Castle"}},
  {id:id(13),booking_id:otherBooking,products:{name:"Unrelated product"}},
 ],
};
function database({errors={},ownerRows=tables.bookings,ignore=true}={}){
 const calls=[];
 return {calls,from(table){
  assert.ok(table in tables,table);
  let data=table==="bookings"?ownerRows:tables[table];
  const call={table,fields:"",filters:[]};calls.push(call);
  const filter=(k,v,f)=>{call.filters.push([k,v]);if(!ignore)data=data.filter(f);return q};
  const q={select(fields){call.fields=fields;return q},eq(k,v){return filter(k,v,r=>r[k]===v)},
   in(k,v){return filter(k,v,r=>v.includes(r[k]))},not(){return q},order(){return q},
   maybeSingle(){return Promise.resolve({data:data.length===1?data[0]:null,error:errors[table]||null})},
   range(a,b){return Promise.resolve({data:data.slice(a,b+1),error:errors[table]||null})},
   then(ok,bad){return Promise.resolve({data,error:errors[table]||null}).then(ok,bad)}
  };return q;
 }};
}
const load=customer.loadCustomerBookingOptionDetails;
const visible={id:booking};
const identity={state:"consistent",customerId:owner};
async function main(){
 let factoryCalls=0;
 const db=database({ownerRows:[tables.bookings[0]]});
 const factory=()=>{factoryCalls++;return db};
 for(const invalid of [
   {state:"none"},{state:"conflict",reason:"mismatch"},
   {state:"consistent",customerId:""}, {state:"profile_only",customerId:"bad"},
 ]){
   assert.deepEqual(await load(factory,invalid,booking,visible),[]);
 }
 assert.deepEqual(await load(factory,identity,otherBooking,visible),[]);
 assert.deepEqual(await load(factory,identity,"invalid",{id:"invalid"}),[]);
 assert.deepEqual(await load(factory,identity,booking,{id:booking,customer_id:otherOwner}),[]);
 assert.equal(factoryCalls,0);
 const expected=[
  {id:id(101),bookingItemId:item1,productName:"Castle",label:"Color · Name",text:"Blue\nAlice"},
  {id:id(102),bookingItemId:item2,productName:"Castle",label:"Color · Name",text:"Pink"},
  {id:id(103),bookingItemId:null,productName:null,label:"Option details",text:"Unlinked"},
  {id:id(105),bookingItemId:null,productName:null,label:"Color · Name",text:"Historical"},
 ];
 for(const state of ["consistent","profile_only","customer_only"]){
   assert.deepEqual(await load(factory,{state,customerId:owner},booking,visible),expected);
 }
 assert.deepEqual(db.calls[0],{table:"bookings",fields:"id, customer_id",filters:[["id",booking],["customer_id",owner]]});
 assert.deepEqual(db.calls[1].filters,[["booking_id",[booking]]]);
 for(const opts of [
  {ownerRows:[]},{ownerRows:[tables.bookings[1]]},
  {ownerRows:[{id:booking,customer_id:otherOwner}]},
  {ownerRows:[{id:otherBooking,customer_id:owner}]},
  {ownerRows:[tables.bookings[0]],errors:{bookings:{code:"42501"}}},
 ]){
   const denied=database(opts);
   assert.deepEqual(await load(()=>denied,identity,booking,visible),[]);
   assert.deepEqual(denied.calls.map(c=>c.table),["bookings"]);
 }
 assert.deepEqual(await load(()=>{throw Error("no service")},identity,booking,visible),[]);
 assert.deepEqual(await load(()=>database({ownerRows:[tables.bookings[0]],errors:{booking_modifiers:{code:"42703"}}}),identity,booking,visible),[]);
 const missingLabels=await load(()=>database({ownerRows:[tables.bookings[0]],errors:{modifier_group_options:{code:"42501"}}}),identity,booking,visible);
 assert.equal(missingLabels[0].label,"Option details");
 assert.equal(missingLabels[0].text,"Blue\nAlice");
 const preview=database();
 assert.deepEqual(await customer.loadPreviewBookingOptionDetails(preview,booking,otherBooking),[]);
 assert.equal(preview.calls.length,0);
 assert.deepEqual(await customer.loadPreviewBookingOptionDetails(preview,booking,booking),expected);
 assert.equal(preview.calls.some(c=>c.table==="bookings"),false);
 const base="src/app/account/bookings/[bookingId]/";
 const data=read(base+"booking-data.ts");
 assert.ok(data.indexOf("await supabase.auth.getUser()")<data.indexOf("const withCustomOptionDetails"));
 assert.ok(data.indexOf('identity.state === "conflict"')<data.indexOf("const withCustomOptionDetails"));
 assert.ok(data.indexOf('identity.state === "none"')<data.indexOf("const withCustomOptionDetails"));
 assert.equal((data.match(/return withCustomOptionDetails\(fallback\)/g)||[]).length,3);
 assert.match(data,/const authoritativeDetails = await overlayAuthoritativeCustomerState/);
 assert.match(data,/return withCustomOptionDetails\(authoritativeDetails\)/);
 const previewSource=read(base+"admin-preview-data.ts");
 assert.ok(previewSource.indexOf("await requireAdminPreviewUser()")<previewSource.indexOf("await loadPreviewBookingOptionDetails("));
 const ui=read(base+"components/BookingCustomOptionDetails.tsx");
 assert.match(ui,/itemById.get\(detail.bookingItemId\)/);
 assert.match(ui,/Item \$\{linked.index \+ 1\}/);
 assert.match(ui,/\{detail.text\}/);
 assert.doesNotMatch(ui,/dangerouslySetInnerHTML/);
 const column=read(base+"components/BookingDetailsMainColumn.tsx");
 assert.match(column,/optionDetails=\{details.custom_option_details\}/);
 assert.match(column,/details=\{unmatched\}/);
 assert.match(column,/modifier.id === detail.id/);
 assert.match(read(base+"components/BookingEquipment.tsx"),/detail.id === modifier.id && detail.bookingItemId === item.id/);
 assert.match(read(base+"components/BookingAddOns.tsx"),/detail.id === modifier.id && detail.bookingItemId === null/);
 console.log("PASS: canonical customer identity states, exact ownership before modifier reads, cross-booking rejection, historical and duplicate-product details, missing schema fallback, guarded preview and customer UI wiring");
 console.log("NOTE: actual customer RPC/RLS, profile-only accounts, browser rendering and checkout regressions require staging.");
}
main().catch(e=>{console.error(e);process.exitCode=1});
