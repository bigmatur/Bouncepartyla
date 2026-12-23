/* Actual route using simulated permission guards and database. */
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { resolve } = require("node:path");
const ts = require("typescript");
const path = resolve(__dirname, "../../src/app/api/admin/catalog/system-markers/route.ts");
const result = ts.transpileModule(fs.readFileSync(path,"utf8"), {
  compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS},
  reportDiagnostics:true,
});
assert.equal((result.diagnostics||[]).filter(d=>d.category===ts.DiagnosticCategory.Error).length,0);
const id=n=>"00000000-0000-4000-8000-"+String(n).padStart(12,"0");
const A=id(1), B=id(2), C=id(3), R=id(10);
const icons = [
  {id:A,active:true,storage_path:"booking-icons/"+A+".webp"},
  {id:B,active:true,storage_path:"booking-icons/"+B+".webp"},
  {id:C,active:false,storage_path:"booking-icons/"+C+".webp"},
];
let rules=[], permissions=[], writes=0;
const db = {
  from(table){
    assert.ok(["icon_library","booking_icon_rules"].includes(table));
    const filters=[];
    let op="read", payload;
    const q={
      select(){return q;},
      eq(k,v){filters.push(row=>row[k]===v);return q;},
      insert(v){op="insert";payload=v;return q;},
      update(v){op="update";payload=v;return q;},
      delete(){op="delete";return q;},
      maybeSingle(){return run(true);},
      single(){return run(true);},
      then(yes,no){return run(false).then(yes,no);},
    };
    async function run(single){
      const all=table==="icon_library"?icons:rules;
      const matches=all.filter(row=>filters.every(f=>f(row)));
      if(op==="read")return {error:null,data:single?matches[0]||null:matches};
      assert.equal(table,"booking_icon_rules");
      writes++;
      if(op==="insert"){
        if(rules.some(row=>row.venue_type===payload.venue_type && row.generator_required===payload.generator_required))return {error:{code:"23505"},data:null};
        const row={...payload,id:R,updated_at:"2026-12-21T00:00:00.000Z"};
        rules.push(row);
        return {error:null,data:row};
      }
      if(!matches.length)return {error:null,data:null};
      if(op==="update"){
        Object.assign(matches[0],payload);
        return {error:null,data:matches[0]};
      }
      rules=rules.filter(row=>row!==matches[0]);
      return {error:null,data:{id:matches[0].id}};
    }
    return q;
  },
};
const override={
  "server-only":{},
  "next/server":{NextResponse:{json:(body,init)=>new Response(JSON.stringify(body),init)}},
  "@/lib/supabase/server":{createClient:async()=>db},
  "@/lib/auth/permission-guards":{
    requireAnyStaffPermission:async(_,p)=>{if(!p.some(x=>permissions.includes(x)))throw Error("denied");},
    requireStaffPermission:async(_,p)=>{if(!permissions.includes(p))throw Error("denied");},
  },
  "@/lib/catalog/icon-image":{ICON_PATH_PATTERN:/^booking-icons\/[0-9a-f-]{36}\.webp$/},
};
const mod={exports:{}};
new Function("require","module","exports",result.outputText)(name=>{assert.ok(name in override,name);return override[name];},mod,mod.exports);
const {GET,POST}=mod.exports;
const url="https://fixture.invalid/api/admin/catalog/system-markers";
async function send(overrides={},origin="https://fixture.invalid"){
  return POST(new Request(url,{method:"POST",headers:{origin,"content-type":"application/json"},body:JSON.stringify({
    source:"park",operation:"assign",iconId:A,expectedRuleId:null,expectedUpdatedAt:null,...overrides,
  })}));
}
async function main(){
  assert.equal((await GET()).status,403);
  permissions=["catalog.view"];assert.equal((await GET()).status,200);assert.equal((await send()).status,403);
  permissions=["catalog.create"];assert.equal((await send({},"https://other.invalid")).status,403);
  assert.equal((await send({source:"unknown"})).status,400);
  assert.equal((await send({iconId:C})).status,400);assert.equal(writes,0);
  assert.equal((await send()).status,201);assert.equal(rules[0].venue_type,"park");assert.equal(writes,1);
  assert.equal((await send()).status,409);
  const expected={expectedRuleId:R,expectedUpdatedAt:rules[0].updated_at};
  assert.equal((await send({...expected,iconId:B})).status,403);
  permissions=["catalog.edit"];
  assert.equal((await send({...expected,iconId:C})).status,400);
  assert.equal((await send({...expected,iconId:B})).status,200);assert.equal(rules[0].icon_id,B);
  assert.equal((await send({...expected,iconId:A})).status,409);
  const updated={expectedRuleId:R,expectedUpdatedAt:rules[0].updated_at};
  assert.equal((await send({...updated,operation:"remove"})).status,403);
  permissions=["catalog.delete"];
  assert.equal((await send({...updated,operation:"remove"})).status,200);assert.equal(rules.length,0);
  permissions=["catalog.create"];
  assert.equal((await send({source:"generator"})).status,201);
  assert.equal(rules[0].venue_type,null);assert.equal(rules[0].generator_required,true);
  console.log("PASS: permissions, same-origin, valid sources, active icon assignment, optimistic concurrency, removal, generator mapping");
  console.log("NOTE: real DB RLS, constraints, concurrent archive/assignment and UI require staging tests.");
}
main().catch(err=>{console.error(err);process.exitCode=1;});
