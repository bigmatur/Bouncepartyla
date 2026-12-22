/* Tests actual catalog helper with mocked auth/DB; run from repo root. */
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
const { resolve } = require("node:path");
const code = fs.readFileSync(resolve(__dirname,"../../src/lib/catalog/modifier-custom-text.ts"),"utf8");
const transpiled = ts.transpileModule(code,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS},reportDiagnostics:true});
assert.equal((transpiled.diagnostics||[]).filter(d=>d.category===ts.DiagnosticCategory.Error).length,0);
let perms=[], checks=[], queries=[], missing=false;
const db={from(table){
  assert.equal(table,"modifier_group_options");
  const filters={};
  return {
    select(fields){queries.push({fields,filters});return this;},
    eq(k,v){filters[k]=v;return this;},
    limit(){return Promise.resolve({error:missing?{code:"42703"}:null,data:[]});},
    maybeSingle(){return Promise.resolve({error:null,data:filters.id==="option"&&filters.modifier_group_id==="group"?{id:"option"}:null});},
  };
}};
const mod={exports:{}};
const overrides={
  "server-only":{},
  "@/lib/auth/permission-guards":{requireStaffPermission:async(s,p)=>{assert.equal(s,db);checks.push(p);if(!perms.includes(p))throw Error("denied");}},
};
new Function("require","module","exports",transpiled.outputText)(n=>{assert.ok(n in overrides,n);return overrides[n];},mod,mod.exports);
const {parseCustomTextSettings:parse,resolveCustomTextSettings:save,customTextSettingsAvailable:available}=mod.exports;
function form(o={}){
  const f=new FormData();
  Object.entries({customTextMode:"optional",customTextLabel:" Custom colors ",customTextPlaceholder:" Lavender ",customTextMaxLength:"250",...o}).forEach(([k,v])=>f.set(k,v));
  return f;
}
async function main(){
  assert.equal(parse(new FormData()),undefined);
  assert.equal(await save({supabase:db,formData:new FormData(),groupId:"group",optionId:"option"}),undefined);
  assert.equal(checks.length,0);assert.equal(queries.length,0);
  assert.deepEqual(parse(form()),{custom_text_enabled:true,custom_text_required:false,custom_text_label:"Custom colors",custom_text_placeholder:"Lavender",custom_text_max_length:250});
  assert.equal(parse(form({customTextMode:"required"})).custom_text_required,true);
  const off=parse(form({customTextMode:"disabled"}));
  assert.equal(off.custom_text_enabled,false);assert.equal(off.custom_text_required,false);
  assert.equal(off.custom_text_label,"Custom colors");
  assert.equal(parse(form({customTextLabel:"  ",customTextPlaceholder:""})).custom_text_label,null);
  for(const v of ["0","1001","2.5","NaN","1e2","-1",""]){assert.throws(()=>parse(form({customTextMaxLength:v})),/between 1 and 1000/);}
  assert.equal(parse(form({customTextMaxLength:"1"})).custom_text_max_length,1);
  assert.equal(parse(form({customTextMaxLength:"1000"})).custom_text_max_length,1000);
  assert.throws(()=>parse(form({customTextMode:"weird"})),/Invalid custom text mode/);
  assert.throws(()=>parse(form({customTextLabel:"x".repeat(121)})),/at most 120/);
  assert.throws(()=>parse(form({customTextPlaceholder:"x".repeat(251)})),/at most 250/);
  assert.throws(()=>parse(form({customTextLabel:"A\nB"})),/single line/);
  assert.equal(parse(form({customTextLabel:"🌸".repeat(120)})).custom_text_label.length,240);
  const duplicate=form();duplicate.append("customTextMode","required");assert.throws(()=>parse(duplicate),/Invalid custom text setting/);
  const partial=form();partial.delete("customTextLabel");assert.throws(()=>parse(partial),/Invalid custom text setting/);
  await assert.rejects(()=>save({supabase:db,formData:form(),groupId:"group"}),/denied/);
  perms=["catalog.create"];
  assert.equal((await save({supabase:db,formData:form(),groupId:"group"})).custom_text_enabled,true);
  await assert.rejects(()=>save({supabase:db,formData:form(),groupId:"group",optionId:"option"}),/denied/);
  perms=["catalog.edit"];
  await assert.rejects(()=>save({supabase:db,formData:form(),groupId:"wrong",optionId:"option"}),/verify the option/);
  assert.equal((await save({supabase:db,formData:form(),groupId:"group",optionId:"option"})).custom_text_enabled,true);
  assert.equal(await available(db,"group"),true);
  missing=true;assert.equal(await available(db,"group"),false);
  console.log("PASS: omitted legacy fields, three modes, normalization, limits, strict form parsing, permission guard, group scope, schema fallback");
  console.log("NOTE: real catalog writes, RLS, and booking integration require separate staging tests.");
}
main().catch(e=>{console.error(e);process.exitCode=1;});
