"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {resolve} = require("node:path");
const root = resolve(__dirname, "../..");
const path = resolve(root, "src/lib/booking/customer-option-text.ts");
let helper;
try {
  const ts = require("typescript");
  const result = ts.transpileModule(fs.readFileSync(path,"utf8"), {
    compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS},
    reportDiagnostics:true,
  });
  assert.equal((result.diagnostics||[]).filter(d=>d.category===ts.DiagnosticCategory.Error).length,0);
  const m={exports:{}};
  new Function("require","module","exports",result.outputText)(name=>{throw Error("Unexpected import: "+name)},m,m.exports);
  helper=m.exports;
} catch (error) {
  if (error.code !== "MODULE_NOT_FOUND") throw error;
  // Node 24 can run this type-only TS module in a source-only fixture.
  helper=require(path);
}
const {bindMobileOptionTexts:bind,validateStaffOptionTexts:validate}=helper;
const id=n=>"00000000-0000-4000-8000-"+String(n).padStart(12,"0");
const p1=id(1),p2=id(2),g=id(3),o=id(4);
const a={productId:p1,groupId:g,optionId:o,quantity:1};
const b={...a,productId:p2};
const trusted=[b,a];
const text=(row,customText)=>({...row,customText});
assert.deepEqual([...bind([text(a," blue "),text(b,"pink")],trusted)],[[1,"blue"],[0,"pink"]]);
assert.equal(bind([a,b],trusted).size,0);
assert.equal(bind([text(a,"")],trusted).get(1),"");
for(const row of [text({...a,groupId:id(8)},"bad"),text({...a,productId:id(8)},"bad"),
  text({...a,optionId:id(8)},"bad"),text(a,null),text(a,42),text(a,{}),
  text(a,"x".repeat(1001)),text(a,"x\x00y")]){
  assert.throws(()=>bind([row],trusted),/custom text/i);
}
for(const rows of [[a,text(a,"x")],[text(a,"x"),a],[text(a,"x"),text(a,"y")]]){
  assert.throws(()=>bind(rows,trusted),/duplicate/);
}
assert.throws(()=>bind([text(a,"x")],[...Array.from({length:300},(_,i)=>({...a,optionId:id(i+20)})),a]),/selection/);
const settings={id:o,custom_text_enabled:true,custom_text_required:true,custom_text_label:"Name",custom_text_max_length:6};
const db=(row,error=null)=>({from(table){
  assert.equal(table,"modifier_group_options");
  return {select(){return this},async in(){return {data:row?[row]:[],error}}};
}});
const items=trusted.map(r=>({productId:r.productId}));
const modifiers=trusted.map(r=>({productId:r.productId,modifierOptionId:r.optionId}));
function form(rows){
  const f=new FormData();
  const values=bind(rows,trusted);
  trusted.forEach((r,i)=>{
    f.set("modifierProductId_"+i,r.productId);
    f.set("modifierOptionId_"+i,r.optionId);
    if(values.has(i))f.set("modifierCustomText_"+i,values.get(i));
  });
  return f;
}
async function main(){
  const run=(rows,row=settings,error=null)=>validate({supabase:db(row,error),formData:form(rows),items,modifiers});
  const out=await run([text(a," blue "),text(b,"pink")]);
  assert.equal(out.get(p1).get(o),"blue");
  assert.equal(out.get(p2).get(o),"pink");
  await assert.rejects(()=>run([a,text(b,"pink")]),/required/);
  await assert.rejects(()=>run([text(a,"toolong"),text(b,"pink")]),/at most 6/);
  await assert.rejects(()=>run([text(a,"blue"),b],{...settings,custom_text_enabled:false}),/disabled/);
  const missing={code:"42703",message:"column custom_text_enabled does not exist"};
  assert.equal((await run([a,b],null,missing)).size,0);
  await assert.rejects(()=>run([text(a,"blue"),b],null,missing),/unavailable/);
  const screen=fs.readFileSync(resolve(root,"apps/staff-mobile/src/admin/screens/AdminNewBookingScreen.tsx"),"utf8");
  const pricing=screen.slice(screen.indexOf("if (step !== 5"),screen.indexOf("const activeModifierGroupsForSelectedProducts"));
  assert.doesNotMatch(pricing,/customText|optionTexts/);
  assert.match(screen,/modifiers: buildSelectedModifiers\(\)/);
  assert.match(screen,/const modifiers = buildSelectedModifiers\(\)/);
  const action=fs.readFileSync(resolve(root,"src/app/admin/bookings/new/actions.ts"),"utf8");
  assert.match(action,/bindMobileOptionTexts\(mobileModifiers, prepared.trustedModifiers\)/);
  assert.match(action,/formData.set\(`modifierCustomText_\$\{index\}`, customText\)/);
  console.log("PASS: mobile text scope, trusted reordering, duplicate rejection, limits, authoritative staff validation, legacy fallback, pricing isolation");
  console.log("NOTE: source wiring checks are not end-to-end UI, booking persistence, payment, or RLS tests.");
}
main().catch(e=>{console.error(e);process.exitCode=1});
