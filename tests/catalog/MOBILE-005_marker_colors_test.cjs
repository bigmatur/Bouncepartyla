const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const ts = require("typescript");
const source = fs.readFileSync("src/lib/booking/marker-color.ts","utf8");
const mod = {exports:{}};
new Function("module","exports",ts.transpile(source,{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}))(mod,mod.exports);
const color = mod.exports.getBookingMarkerColor;
test("Default",()=>assert.equal(color({}),"#23313f"));
test("House",()=>assert.equal(color({},[{name:"House"}]),"#7c6f54"));
test("Park",()=>assert.equal(color({},[{name:"Park"}]),"#2f6fa3"));
test("School",()=>assert.equal(color({},[{name:"School"}]),"#9a723e"));
test("Other",()=>assert.equal(color({},[{name:"Other"}]),"#6b7280"));
test("Stored",()=>assert.equal(color({marker_color:" #ABCDEF "}),"#abcdef"));
test("Invalid",()=>assert.equal(color({marker_color:"invalid"},[{name:"Park"}]),"#2f6fa3"));
test("Snapshot",()=>assert.equal(color({marker_color:"#111111",booking_price_calculations:[{calculation_snapshot:{marker_color:"#222222"}}]}),"#222222"));
test("Notes",()=>assert.equal(color({internal_notes:"[marker_color: #ABCDEF]",marker_color:"#111111",booking_price_calculations:[{calculation_snapshot:{marker_color:"#222222"}}]}),"#abcdef"));
const loader = {exports:{}};
const loaderSource = fs.readFileSync("src/lib/booking/booking-marker-colors.ts","utf8");
new Function("require","module","exports",ts.transpile(loaderSource,{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}))(name=>{if(name==="server-only")return {};assert.equal(name,"@/lib/booking/marker-color");return mod.exports;},loader,loader.exports);
const A="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const loadColors=loader.exports.loadBookingMarkerColors;
test("Invalid IDs",async()=>{let reads=0;const db={from(){reads++;throw Error("Unexpected read");}};assert.equal((await loadColors(db,["invalid",""])).size,0);assert.equal(reads,0);});
test("Scoped colors",async()=>{
const db={from(table){assert.equal(table,"bookings");return {select(){return {in(key,ids){assert.equal(key,"id");assert.deepEqual(ids,[A]);return {async returns(){return {data:[{id:A,marker_color:"#123456"},{id:B,marker_color:"#ff0000"}]};}};}};}};}};
assert.deepEqual([...await loadColors(db,[A,A,"invalid"])],[[A,"#123456"]]);});
test("Database failure",async()=>{const db={from(){return {select(){return {in(){return {async returns(){return {error:{code:"42501"}};}};}};}};}};assert.equal((await loadColors(db,[A])).size,0);});
test("Empty scope",async()=>{let reads=0;const db={from(){reads++;throw Error("Unexpected read");}};assert.equal((await loadColors(db,[])).size,0);assert.equal(reads,0);});

function projectionDb(calls) {
  return {from(table){return {select(fields){return {in(key,ids){
    calls.push({table,fields,key,ids});
    const row={id:A,marker_color:"#111111"};
    if(fields.includes("internal_notes")) row.internal_notes="[marker_color: #abcdef]";
    if(fields.includes("booking_price_calculations")) row.booking_price_calculations=[{calculation_snapshot:{marker_color:"#222222"}}];
    return {async returns(){return {data:[row]};}};
  }};}};}};
}
for(const [mode,permission,expected] of [
  ["bookings",true,"#abcdef"],
  ["bookings",false,"#222222"],
  ["calendar",true,"#abcdef"],
  ["calendar",false,"#222222"],
  ["routes",true,"#abcdef"],
  ["routes",false,"#111111"],
  ["picking",true,"#111111"],
  ["picking",false,"#111111"],
]) {
  test(`Projection ${mode} notes=${permission}`,async()=>{
    const calls=[];
    const result=await loadColors(projectionDb(calls),[A],mode,permission);
    assert.equal(result.get(A),expected);
    assert.equal(calls.length,1);
    const {table,fields,key,ids}=calls[0];
    assert.equal(table,"bookings");
    assert.equal(key,"id");
    assert.deepEqual(ids,[A]);
    assert.equal(fields.includes("internal_notes"),permission && mode!=="picking");
    assert.equal(fields.includes("booking_price_calculations"),mode==="bookings" || mode==="calendar");
    assert.equal(fields.includes("booking_modifiers(modifiers(name))"),mode==="bookings");
    assert.equal(fields.includes("booking_modifiers(*)"),mode==="calendar" || mode==="routes");
  });
}
test("Latest snapshot wins",()=>{
  assert.equal(color({marker_color:"#111111",booking_price_calculations:[
    {created_at:"2026-12-20T10:00:00Z",calculation_snapshot:{marker_color:"#222222"}},
    {created_at:"2026-12-25T10:00:00Z",calculation_snapshot:{marker_color:"#333333"}}
  ]}),"#333333");
});

const batchIds=Array.from({length:205},(_,i)=>`aaaaaaaa-aaaa-4aaa-8aaa-${String(i).padStart(12,"0")}`);
function batchDb(calls,failBatch=-1){
  return {from(){return {select(){return {in(key,ids){
    const index=calls.length;
    calls.push([...ids]);
    return {async returns(){
      if(index===failBatch) return {error:{code:"42501"}};
      return {data:ids.map(id=>({id,marker_color:"#123456"}))};
    }};
  }};}};}};
}
test("Batch loading 205 bookings",async()=>{
  const calls=[];
  const result=await loadColors(batchDb(calls),batchIds,"calendar",false);
  assert.deepEqual(calls.map(ids=>ids.length),[100,100,5]);
  assert.deepEqual(calls.flat(),batchIds);
  assert.equal(result.size,205);
  assert.ok(batchIds.every(id=>result.get(id)==="#123456"));
});
test("Partial batch failure preserves successful colors",async()=>{
  const calls=[];
  const result=await loadColors(batchDb(calls,1),batchIds,"calendar",false);
  assert.deepEqual(calls.map(ids=>ids.length),[100,100,5]);
  assert.equal(result.size,105);
  assert.ok(batchIds.slice(0,100).every(id=>result.get(id)==="#123456"));
  assert.ok(batchIds.slice(100,200).every(id=>!result.has(id)));
  assert.ok(batchIds.slice(200).every(id=>result.get(id)==="#123456"));
});
