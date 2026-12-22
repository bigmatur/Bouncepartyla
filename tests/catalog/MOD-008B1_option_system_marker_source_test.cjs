'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const root = path.resolve(__dirname,'../..');
function compile(file, overrides={}) {
  const out=ts.transpileModule(fs.readFileSync(path.join(root,file),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS},reportDiagnostics:true});
  assert.equal(out.diagnostics.filter(d=>d.category===ts.DiagnosticCategory.Error).length,0);
  const m={exports:{}};
  new Function('require','module','exports',out.outputText)(id=>{assert.ok(id in overrides,id); return overrides[id];},m,m.exports);
  return m.exports;
}
const sources=compile('src/lib/catalog/system-marker-source.ts');
let checks=[], permitted=true, scoped=true, reads=0, schema=true;
const helper=compile('src/lib/catalog/modifier-system-marker.ts',{
  'server-only':{}, './system-marker-source':sources,
  '@/lib/auth/permission-guards':{requireStaffPermission:async (_,p)=>{checks.push(p);if(!permitted)throw Error('denied');}},
});
const db={from(table){
  assert.equal(table,'modifier_group_options');reads++;
  const filters={};const q={
    select(){return q;}, eq(k,v){filters[k]=v;return q;},
    limit(){return Promise.resolve({error:schema?null:{code:'42703'}});},
    maybeSingle(){assert.deepEqual(filters,{id:'option',modifier_group_id:'group'});return Promise.resolve({error:null,data:scoped?{id:'option'}:null});}
  };return q;
}};
function form(...values){const f=new FormData();for(const v of values)f.append('systemMarkerSource',v);return f;}
const save=(f,optionId)=>helper.resolveSystemMarkerSource({supabase:db,formData:f,groupId:'group',optionId});
(async()=>{
  assert.equal(await save(form()),undefined);assert.equal(reads,0);assert.deepEqual(checks,[]);
  for(const [source] of sources.SYSTEM_MARKER_SOURCES) assert.equal(await save(form(source)),source);
  assert.equal(await save(form('')),null);
  assert.equal(checks.every(p=>p==='catalog.create'),true);
  await assert.rejects(save(form('Generator')));
  await assert.rejects(save(form('park','school')));
  assert.equal(await save(form('park'),'option'),'park');assert.equal(checks.at(-1),'catalog.edit');
  scoped=false;await assert.rejects(save(form('park'),'option'));scoped=true;
  permitted=false;await assert.rejects(save(form('park'),'option'));permitted=true;
  assert.equal(await helper.systemMarkerSourceAvailable(db,'group'),true);
  schema=false;assert.equal(await helper.systemMarkerSourceAvailable(db,'group'),false);
  const migration=fs.readFileSync(path.join(root,'supabase/migrations/202_mod_008b1_option_system_marker_source.sql'),'utf8');
  for(const [source] of sources.SYSTEM_MARKER_SOURCES) assert.ok(migration.includes("'"+source+"'"));
  assert.ok(!/\b(update|insert into|delete from)\s+public\.bookings\b/i.test(migration));
  console.log('PASS: explicit source, optional removal, strict inputs, catalog permissions, group scope, missing schema and visual-only migration');
  console.log('NOTE: real database constraints, RLS and UI require staging tests.');
})().catch(e=>{console.error(e);process.exitCode=1;});
