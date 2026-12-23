"use strict";
const assert=require("node:assert/strict");
const fs=require("node:fs");
const {resolve}=require("node:path");
const root=resolve(__dirname,"../..");
const file=resolve(root,"apps/staff-mobile/src/features/bookings/bookingOptionDetails.ts");
let ts;
try {ts=require("typescript")} catch(e){if(e.code!=="MODULE_NOT_FOUND")throw e}
let helper;
if(ts){
  const result=ts.transpileModule(fs.readFileSync(file,"utf8"),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS},reportDiagnostics:true});
  assert.equal((result.diagnostics||[]).filter(d=>d.category===ts.DiagnosticCategory.Error).length,0);
  const m={exports:{}};
  new Function("require","module","exports",result.outputText)(()=>{throw Error("Unexpected import")},m,m.exports);helper=m.exports;
}else helper=require(file);
const {loadBookingOptionDetails:load}=helper;
const booking="00000000-0000-4000-8000-000000000001";
const rows=[
  {id:"1",booking_item_id:"a",modifier_group_option_id:"x",custom_text:"Alice\nBlue"},
  {id:"2",booking_item_id:"b",modifier_group_option_id:"x",custom_text:"Bob"},
  {id:"3",booking_item_id:null,modifier_group_option_id:"y",custom_text:"Historic"},
  {id:"4",booking_item_id:"a",modifier_group_option_id:"x",custom_text:" "},
];
function mock({data=rows,error=null,optionsError=null}={}){
  let calls=[];
  return {calls,from(table){
    calls.push(table);
    if(table==="booking_modifiers")return{
      select(fields){assert.equal(fields,"id, booking_item_id, modifier_group_option_id, custom_text");return this},
      eq(key,value){assert.equal(key,"booking_id");assert.equal(value,booking);return this},
      not(key,op,value){assert.equal(key,"custom_text");assert.equal(op,"is");assert.equal(value,null);return this},
      order(key){assert.equal(key,"id");return this},
      async limit(n){assert.equal(n,601);return {data,error}},
    };
    assert.equal(table,"modifier_group_options");
    return {select(fields){assert.equal(fields,"id, option_name, custom_text_label");return this},
      async in(key,ids){assert.equal(key,"id");assert.ok(ids.length<=100);return {data:[{id:"x",option_name:"Color",custom_text_label:"Name"}],error:optionsError}}};
  }};
}
async function main(){
  const client=mock();
  const out=await load(client,booking);
  assert.deepEqual(out,{details:[
    {id:"1",bookingItemId:"a",label:"Color · Name",text:"Alice\nBlue"},
    {id:"2",bookingItemId:"b",label:"Color · Name",text:"Bob"},
    {id:"3",bookingItemId:null,label:"Option details",text:"Historic"},
  ],unavailable:false});
  assert.equal((await load(mock({optionsError:{code:"42501"}}),booking)).details[0].label,"Option details");
  assert.deepEqual(await load(mock({error:{code:"42703",message:"column custom_text does not exist"}}),booking),{details:[],unavailable:false});
  assert.deepEqual(await load(mock({error:{code:"42501",message:"denied"}}),booking),{details:[],unavailable:true});
  const invalid=mock();
  assert.equal((await load(invalid,"bad")).unavailable,true);
  assert.equal(invalid.calls.length,0);
  const many=Array.from({length:601},(_,i)=>({...rows[0],id:String(i),modifier_group_option_id:String(i)}));
  const bounded=await load(mock({data:many}),booking);
  assert.equal(bounded.details.length,600);assert.equal(bounded.unavailable,true);
  const web=fs.readFileSync(resolve(root,"src/app/admin/bookings/[id]/page.tsx"),"utf8");
  assert.match(web,/canViewOptionDetails && String\(modifier.booking_item_id/);
  assert.match(web,/!exactBookingItemIds.has/);
  const mobile=fs.readFileSync(resolve(root,"apps/staff-mobile/src/admin/screens/AdminBookingsScreen.tsx"),"utf8");
  assert.match(mobile,/grantedPermissions.includes\("bookings.view"\)/);
  assert.match(mobile,/optionDetailsState\?\.bookingId === booking.id/);
  assert.match(mobile,/Boolean\(item.id\) && row.bookingItemId === item.id/);
  console.log("PASS: scoped read, exact item identity, historical/unlinked values, catalog failure, missing schema, permission failure, bounded lookup and UI wiring");
  console.log("NOTE: real RLS and browser/device rendering require staging; no mobile mutation API added.");
}
main().catch(e=>{console.error(e);process.exitCode=1});
