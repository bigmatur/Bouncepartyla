"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
const {resolve}=require("node:path");
const code=fs.readFileSync(resolve(__dirname,"../../src/lib/booking/customer-option-text.ts"),"utf8");
const result=ts.transpileModule(code,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS},reportDiagnostics:true});
assert.equal((result.diagnostics||[]).filter(d=>d.category===ts.DiagnosticCategory.Error).length,0);
const m={exports:{}};
new Function("require","module","exports",result.outputText)(name=>{throw Error("Unexpected import: "+name)},m,m.exports);
const {validateStaffOptionTexts:validate}=m.exports;
const a="00000000-0000-4000-8000-000000000001", b="00000000-0000-4000-8000-000000000002";
const settings=(id,enabled=true,required=true)=>({id,custom_text_enabled:enabled,custom_text_required:required,custom_text_label:"Color",custom_text_max_length:10});
const db=(rows,error=null)=>({from(table){
  assert.equal(table,"modifier_group_options");
  return {select(fields){assert.match(fields,/custom_text_required/);return this;},async in(k,ids){assert.equal(k,"id");return {error,data:rows.filter(row=>ids.includes(row.id))};}};
}});
const items=[{productId:"p1"},{productId:"p2"}];
const modifiers=[{productId:"p1",modifierOptionId:a},{productId:"p2",modifierOptionId:a}];
function set(f,i,p,o,t){f.set("modifierProductId_"+i,p);f.set("modifierOptionId_"+i,o);f.set("modifierCustomText_"+i,t);}
async function main(){
  const f=new FormData();set(f,0,"p1",a," blue ");set(f,1,"p2",a,"pink");
  const out=await validate({supabase:db([settings(a)]),formData:f,items,modifiers});
  assert.equal(out.get("p1").get(a),"blue");
  assert.equal(out.get("p2").get(a),"pink");
  const blank=new FormData();
  await assert.rejects(()=>validate({supabase:db([settings(a)]),formData:blank,items,modifiers}),/required/);
  assert.equal((await validate({supabase:db([settings(a,false,false)]),formData:blank,items,modifiers})).size,0);
  await assert.rejects(()=>validate({supabase:db([settings(a,false,false)]),formData:f,items,modifiers}),/disabled/);
  const stale=new FormData();set(stale,0,"p1",b,"blue");
  await assert.rejects(()=>validate({supabase:db([settings(a)]),formData:stale,items,modifiers}),/unselected/);
  const overflow=new FormData();set(overflow,300,"p1",a,"blue");
  await assert.rejects(()=>validate({supabase:db([settings(a)]),formData:overflow,items,modifiers}),/index/);
  await assert.rejects(()=>validate({supabase:db([settings(a)]),formData:f,items:[...items,{productId:"p1"}],modifiers}),/duplicate product/);
  await assert.rejects(()=>validate({supabase:db([settings(a)]),formData:blank,items,modifiers:[{productId:"unknown",modifierOptionId:a}]}),/product/);
  const missing={code:"42703",message:"column custom_text_required does not exist"};
  assert.equal((await validate({supabase:db([],missing),formData:blank,items,modifiers})).size,0);
  await assert.rejects(()=>validate({supabase:db([],missing),formData:f,items,modifiers}),/unavailable/);
  console.log("PASS: staff selection scope, product-specific text, required/disabled, 300-row limit, legacy fallback");
  console.log("NOTE: persisted rows and staff UI/temporary checkout need staging integration tests.");
}
main().catch(e=>{console.error(e);process.exitCode=1});
