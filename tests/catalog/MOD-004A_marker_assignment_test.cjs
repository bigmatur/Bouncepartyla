/* MOD-004A: test the real option-icon helper with a simulated DB and RBAC guard. */
'use strict';
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { createRequire } = require('node:module');

const root = resolve(__dirname, '../..');
const helperPath = resolve(root, 'src/lib/catalog/modifier-marker-icons.ts');
const localRequire = createRequire(helperPath);
const ts = localRequire('typescript');
let permissionChecks = [];

function compileSource(path, overrides = {}) {
  const compiled = ts.transpileModule(readFileSync(path,'utf8'), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
    },
    reportDiagnostics: true,
  });
  assert.equal((compiled.diagnostics || []).filter(d =>
    d.category === ts.DiagnosticCategory.Error).length, 0, 'TypeScript parse errors');
  const mod = { exports: {} };
  const req = id => Object.prototype.hasOwnProperty.call(overrides,id)
    ? overrides[id] : id === 'server-only' ? {} : createRequire(path)(id);
  new Function('require','module','exports',compiled.outputText)(req,mod,mod.exports);
  return mod.exports;
}
const assets = compileSource(resolve(root,'src/lib/catalog/icon-image.ts'));
const { resolveMarkerIconSelection, loadMarkerIconChoices } = compileSource(helperPath, {
  '@/lib/catalog/icon-image': assets,
  '@/lib/auth/permission-guards': {
    requireStaffPermission: async (client, permission) => {
      permissionChecks.push(permission);
      if (!client.permissions.includes(permission)) throw new Error('Access denied');
      return {};
    },
  },
});

const ACTIVE = '10000000-0000-4000-8000-000000000001';
const ARCHIVED = '10000000-0000-4000-8000-000000000002';
const OPTION = '20000000-0000-4000-8000-000000000001';
const GROUP = '30000000-0000-4000-8000-000000000001';
const ACTIVE_PATH = 'booking-icons/' + ACTIVE + '.webp';
const ARCHIVED_PATH = 'booking-icons/' + ARCHIVED + '.png';

function mock({
  permissions = ['catalog.create','catalog.edit'],
  icons = [
    {id:ACTIVE,name:'Generator',active:true,storage_path:ACTIVE_PATH},
    {id:ARCHIVED,name:'Old cones',active:false,storage_path:ARCHIVED_PATH},
  ],
  options = [{id:OPTION,modifier_group_id:GROUP,marker_icon_id:ARCHIVED}],
  libraryError = false,
} = {}) {
  const queries = [];
  const client = {
    permissions, queries,
    from(table) {
      const filters = [];
      let range = null;
      let columns = '';
      const q = {
        select(value) { columns=value; return q; },
        eq(key,value) { filters.push([key,value]); return q; },
        order() { return q; },
        range(from,to) { range=[from,to]; return q; },
        async run() {
          queries.push({table,columns,filters:filters.slice(),range});
          if (table === 'icon_library' && libraryError) {
            return {data:null,error:{code:'PGRST205',message:'Missing library'}};
          }
          let rows = (table === 'icon_library' ? icons : options).filter(
            record => filters.every(([key,value]) => record[key] === value));
          if (range) rows=rows.slice(range[0],range[1]+1);
          return {data:rows,error:null};
        },
        then(resolve,reject) { return q.run().then(resolve,reject); },
        async maybeSingle() {
          const result=await q.run();
          return {data:result.data?.[0] || null,error:result.error};
        },
      };
      return q;
    },
    storage: {
      from(bucket) {
        assert.equal(bucket,'catalog-icons');
        return {getPublicUrl(path) {return {data:{publicUrl:'https://fixture.invalid/'+path}};}};
      },
    },
  };
  return client;
}

function form(value) {
  const data=new FormData();
  if (value !== undefined) data.set('markerIconId',value);
  return data;
}
function resolveSelection(client,value,optionId) {
  return resolveMarkerIconSelection({supabase:client,formData:form(value),groupId:GROUP,optionId});
}

async function main() {
  let client=mock({permissions:[]});
  permissionChecks=[];
  assert.equal(await resolveSelection(client,undefined,OPTION),undefined);
  assert.equal(await resolveSelection(client,undefined),undefined);
  assert.deepEqual(permissionChecks,[]);
  assert.deepEqual(client.queries,[]);
  console.log('PASS: omitted settings preserve legacy forms, without extra DB writes/checks');

  client=mock();
  permissionChecks=[];
  assert.equal(await resolveSelection(client,''),null);
  assert.equal(await resolveSelection(client,ACTIVE),ACTIVE);
  await assert.rejects(resolveSelection(client,ARCHIVED),/active icon/i);
  await assert.rejects(resolveSelection(client,'not-a-uuid'),/invalid marker icon/i);
  assert.equal(permissionChecks.every(p=>p==='catalog.create'),true);
  console.log('PASS: optional create, active assignment, invalid/archived rejection');

  client=mock();
  permissionChecks=[];
  assert.equal(await resolveSelection(client,ARCHIVED,OPTION),undefined);
  assert.equal(client.queries.length,1,'Unchanged archived icon should not require a library lookup');
  assert.equal(await resolveSelection(client,'',OPTION),null);
  assert.equal(await resolveSelection(client,ACTIVE,OPTION),ACTIVE);
  assert.equal(permissionChecks.every(p=>p==='catalog.edit'),true);
  await assert.rejects(
    resolveSelection(mock({options:[{id:OPTION,modifier_group_id:'wrong',marker_icon_id:ARCHIVED}]}),'',OPTION),
    /verify the existing option/i);
  await assert.rejects(
    resolveSelection(mock({options:[{id:OPTION,modifier_group_id:GROUP,marker_icon_id:ACTIVE}]}),ARCHIVED,OPTION),
    /active icon/i);
  console.log('PASS: archived assignment preserved; explicit removal/change; wrong-group and new archived assignment rejected');

  client=mock({permissions:[]});
  await assert.rejects(resolveSelection(client,ACTIVE),/access denied/i);
  await assert.rejects(resolveSelection(client,'',OPTION),/access denied/i);
  assert.equal(client.queries.length,0,'Denied requests must not query or upload icons');
  console.log('PASS: specific create/edit permission checks');

  client=mock();
  const list=await loadMarkerIconChoices(client);
  assert.equal(list.available,true);
  assert.equal(list.choices.length,2);
  assert.equal(list.choices.find(i=>i.id===ARCHIVED).active,false);
  assert.equal(list.choices.find(i=>i.id===ACTIVE).publicUrl,'https://fixture.invalid/'+ACTIVE_PATH);
  assert.deepEqual(await loadMarkerIconChoices(mock({libraryError:true})),{available:false,choices:[]});
  const bad=await loadMarkerIconChoices(mock({icons:[{id:ACTIVE,name:'Bad',active:true,storage_path:'../evil.svg'}]}));
  assert.equal(bad.choices[0].publicUrl,null);
  const large=Array.from({length:201},(_,i)=>({
    id:String(i),name:'Icon '+i,active:true,storage_path:ACTIVE_PATH,
  }));
  client=mock({icons:large});
  assert.equal((await loadMarkerIconChoices(client)).choices.length,201);
  assert.equal(client.queries.length,2);
  console.log('PASS: shared library pagination, archived metadata, path validation, safe missing-library fallback');
  console.log('NOTE: RBAC and DB are simulated; concurrent archive/assignment and real staging UI require further tests.');
}
main().catch(err=>{console.error(err);process.exitCode=1;});
