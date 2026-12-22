"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
const { resolve } = require("node:path");
function load(file) {
  const result=ts.transpileModule(fs.readFileSync(resolve(__dirname,"../../",file),"utf8"),{
    compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS},reportDiagnostics:true
  });
  assert.equal((result.diagnostics||[]).filter(d=>d.category===ts.DiagnosticCategory.Error).length,0);
  const m={exports:{}};
  new Function("require","module","exports",result.outputText)(name=>{throw Error("Unexpected import: "+name)},m,m.exports);
  return m.exports;
}
const {parseCustomerOptionTexts:parse,validateCustomerOptionTexts:validate,loadAndValidateCustomerOptionTexts:check}=load("src/lib/booking/customer-option-text.ts");
const {normalizeBookingItemRequests:normalize,attachAvailabilityToBookingItems:attach}=load("src/features/booking/server/normalize-booking-request.ts");
const a="00000000-0000-4000-8000-000000000001", b="00000000-0000-4000-8000-000000000002";
const row=(id,enabled=true,required=true,max=10)=>({id,custom_text_enabled:enabled,custom_text_required:required,custom_text_label:"Color",custom_text_max_length:max});
function set(f,i,p,o,text){
  f.set("modifierProductId_"+i,p);f.set("modifierOptionId_"+i,o);f.set("modifierCustomText_"+i,text);
}
async function main(){
  const f=new FormData();
  set(f,0,"p1",a," lavender ");
  set(f,1,"p2",a," blue ");
  const texts=parse(f,["p1","p2"]);
  assert.equal(texts.get("p1")[a],"lavender");
  assert.equal(texts.get("p2")[a],"blue");
  const normalized=normalize([{productId:"p1",selectedModifierOptionTexts:texts.get("p1")}]);
  assert.equal(attach({items:normalized,availabilityResults:[{productId:"p1",reservedFrom:"a",reservedUntil:"b"}]})[0].selectedModifierOptionTexts[a],"lavender");
  assert.equal("selectedModifierOptionTexts" in normalize([{productId:"p1"}])[0],false);
  assert.equal(parse(new FormData(),["p1"]).size,0);
  assert.throws(()=>parse(f,["p1"]),/Invalid custom text/);
  assert.throws(()=>parse(f,["p1","p1","p2"]),/duplicate product/);
  const duplicate=new FormData();set(duplicate,0,"p1",a,"a");set(duplicate,1,"p1",a,"b");
  assert.throws(()=>parse(duplicate,["p1"]),/duplicate custom text/);
  const orphan=new FormData();orphan.set("modifierCustomText_0","abc");
  assert.throws(()=>parse(orphan,["p1"]),/Invalid custom text/);
  const long=new FormData();set(long,0,"p1",a,"x".repeat(1001));
  assert.throws(()=>parse(long,["p1"]),/1000/);
  assert.throws(()=>validate([a],[row(a)],{}),/required/);
  assert.equal(validate([a],[row(a)],{[a]:" red "}).get(a),"red");
  assert.equal(validate([a],[row(a,true,false)],{[a]:" "}).size,0);
  assert.equal(validate([a],[row(a,false,false)],{}).size,0);
  assert.throws(()=>validate([a],[row(a,false,false)],{[a]:"red"}),/disabled/);
  assert.throws(()=>validate([a],[row(a)],{[b]:"red"}),/unselected/);
  assert.throws(()=>validate([a],[row(a)],{[a]:"x".repeat(11)}),/at most 10/);
  assert.throws(()=>validate([a],[row(a)],{[a]:"a\u0000b"}),/valid characters/);
  assert.throws(()=>validate([a],[],{}),/unavailable/);
  assert.equal(validate([a],[row(a,true,true,2)],{[a]:"🌸🌸"}).get(a),"🌸🌸");
  const db=(data,error)=>({from(table){assert.equal(table,"modifier_group_options");return {
    select(fields){assert.match(fields,/custom_text_required/);return this;},
    async in(k,ids){assert.equal(k,"id");assert.deepEqual(ids,[a]);return {data,error};}
  }}});
  assert.equal((await check(db([row(a)],null),[a],{[a]:"red"})).get(a),"red");
  const missing={code:"42703",message:"column custom_text_enabled does not exist"};
  assert.equal((await check(db(null,missing),[a])).size,0);
  await assert.rejects(()=>check(db(null,missing),[a],{[a]:"red"}),/unavailable/);
  await assert.rejects(()=>check(db(null,{code:"42501",message:"denied"}),[a]),/unavailable/);
  await assert.rejects(()=>check(db([],null),[a]),/unavailable/);
  console.log("PASS: product/option scope, normalization, required/optional, disabled/stale, length, duplicates, authoritative config and missing-schema fallback");
  console.log("NOTE: full UI, real RLS, creation/checkout and persisted rows require staging integration tests.");
}
main().catch(e=>{console.error(e);process.exitCode=1});
