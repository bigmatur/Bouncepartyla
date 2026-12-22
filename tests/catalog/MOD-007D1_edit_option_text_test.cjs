"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { resolve } = require("node:path");
const { pathToFileURL } = require("node:url");
const root=resolve(__dirname,"../..");
const helperPath=resolve(root,"src/lib/booking/edit-option-text.ts");
async function load(){
  let ts;
  try{ts=require("typescript")}catch(e){if(e.code!=="MODULE_NOT_FOUND")throw e;}
  if(!ts){
    const source=fs.readFileSync(helperPath,"utf8").replace('"./customer-option-text"',JSON.stringify(pathToFileURL(resolve(root,"src/lib/booking/customer-option-text.ts")).href));
    // Native Node TS stripping needs a .ts path.
    const temp=resolve(require("node:os").tmpdir(),"mod-edit-text-"+process.pid+".ts");
    fs.writeFileSync(temp,source);
    try{return await import(pathToFileURL(temp).href)}finally{fs.unlinkSync(temp)}
  }
  const compile=(file,dep)=>{
    const r=ts.transpileModule(fs.readFileSync(file,"utf8"),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS},reportDiagnostics:true});
    assert.equal((r.diagnostics||[]).filter(d=>d.category===ts.DiagnosticCategory.Error).length,0);
    const m={exports:{}};
    new Function("require","module","exports",r.outputText)(dep,m,m.exports);
    return m.exports;
  };
  const shared=compile(resolve(root,"src/lib/booking/customer-option-text.ts"),()=>{throw Error("Unexpected import")});
  return compile(helperPath,name=>{assert.equal(name,"./customer-option-text");return shared});
}
const id=n=>"00000000-0000-4000-8000-"+String(n).padStart(12,"0");
const p=id(1),g=id(2),o=id(3),a=id(4),b=id(5);
const items=[{productId:p},{productId:p}];
const mods=items.map((_,i)=>({productSelectionIndex:i,productId:p,modifierGroupId:g,modifierOptionId:o}));
const existingItems=[{id:a,product_id:p},{id:b,product_id:p}];
const hist=(item,custom_text)=>({booking_item_id:item,modifier_group_id:g,modifier_group_option_id:o,custom_text});
const history=[hist(a,"Alice"),hist(b,"Bob")];
const settings={id:o,custom_text_enabled:true,custom_text_required:false,custom_text_label:"Name",custom_text_max_length:20};
const db=(row,error)=>({from(table){assert.equal(table,"modifier_group_options");return{select(){return this},async in(){return {data:row?[row]:[],error}}}}});
function form(sources=[a,b],values=[]){
  const f=new FormData();f.set("modifierCustomTextEditVersion","1");
  sources.forEach((s,i)=>{f.set("itemOriginalId_"+i,s);f.set("modifierItemIndex_"+i,String(i));f.set("modifierGroupId_"+i,g);f.set("modifierOptionId_"+i,o);if(values[i]!==undefined)f.set("modifierCustomText_"+i,values[i])});
  return f;
}
async function main(){
  const {validateEditOptionTexts:validate,editTextKey:key}=await load();
  const run=(f,extra={})=>validate({supabase:db(settings),formData:f,items,modifiers:mods,existingItems,existingModifiers:history,...extra});
  const k0=key(0,g,o),k1=key(1,g,o);
  assert.deepEqual([...await run(form([b,a]))],[[k0,"Bob"],[k1,"Alice"]]);
  assert.deepEqual([...await run(form([a,b],["  Carol  ",""]))],[[k0,"Carol"]]);
  assert.deepEqual([...await run(form([b],[]),{items:items.slice(0,1),modifiers:mods.slice(0,1)})],[[k0,"Bob"]]);
  assert.equal((await run(form([],[]),{items,modifiers:[],existingModifiers:history})).size,0);
  assert.deepEqual([...await run(form(),{supabase:db({...settings,custom_text_enabled:false})})],[[k0,"Alice"],[k1,"Bob"]]);
  assert.equal((await run(form([a,b],["Alice","Bob"]),{supabase:db({...settings,custom_text_max_length:1})})).size,2);
  await assert.rejects(()=>run(form([a,b],["","Bob"]),{supabase:db({...settings,custom_text_required:true})}),/required/);
  await assert.rejects(()=>run(form([a,b],["X".repeat(21),"Bob"])),/at most/);
  await assert.rejects(()=>run(form([a,b],["Changed","Bob"]),{supabase:db({...settings,custom_text_enabled:false})}),/disabled/);
  await assert.rejects(()=>run(new FormData()),/Refresh/);
  await assert.rejects(()=>run(form([a,a])),/changed/);
  await assert.rejects(()=>run(form([a,id(77)])),/changed/);
  await assert.rejects(()=>run(form(),{existingModifiers:[...history,hist(a,null)]}),/Duplicate/);
  const wrong=form([a,b],["A"]);wrong.set("modifierOptionId_0",id(99));
  await assert.rejects(()=>run(wrong),/unselected/);
  const duplicate=form([a,b],["A"]);duplicate.append("modifierCustomText_0","B");
  await assert.rejects(()=>run(duplicate),/duplicate/);
  const stale=form([a,b],["A"]);stale.set("modifierCustomText_600","X");
  await assert.rejects(()=>run(stale),/index/);
  const missing={code:"42703",message:"column custom_text_enabled does not exist"};
  assert.equal((await run(new FormData(),{existingModifiers:[],supabase:db(null,missing)})).size,0);
  await assert.rejects(()=>run(form(),{supabase:db(null,missing)}),/unavailable/);
  await assert.rejects(()=>run(form(),{existingModifiers:[],supabase:db(null,{code:"42501",message:"denied"})}),/unavailable/);
  const action=fs.readFileSync(resolve(root,"src/app/admin/bookings/[id]/actions.ts"),"utf8");
  assert.ok(action.indexOf("await validateEditOptionTexts(")<action.indexOf("const deleteModifiersResult"));
  assert.match(action,/custom_text: params.customTexts.get/);
  console.log("PASS: separate duplicate-product lines, reorder/removal, clearing, historical preservation, required/disabled/length, stale input, missing-schema safety, preflight wiring");
  console.log("NOTE: existing edit sequence is not transactional; actual persistence, UI, RLS and operational reconciliation require staging.");
}
main().catch(e=>{console.error(e);process.exitCode=1});
