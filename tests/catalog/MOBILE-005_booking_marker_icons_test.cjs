/* Test the actual marker resolver using a simulated authorized catalog reader. */
'use strict';
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { createRequire } = require('node:module');

const root = resolve(__dirname,'../..');
const helper = resolve(root,'src/lib/booking/booking-marker-icons.ts');
const ts = createRequire(helper)('typescript');

function compile(path, overrides={}) {
  const result=ts.transpileModule(readFileSync(path,'utf8'),{
    compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true},
    reportDiagnostics:true,
  });
  assert.equal((result.diagnostics||[]).filter(x=>x.category===ts.DiagnosticCategory.Error).length,0);
  const mod={exports:{}};
  const req=id=>Object.prototype.hasOwnProperty.call(overrides,id)?overrides[id]:
    id==='server-only'?{}:createRequire(path)(id);
  new Function('require','module','exports',result.outputText)(req,mod,mod.exports);
  return mod.exports;
}
const assets=compile(resolve(root,'src/lib/catalog/icon-image.ts'));
const sources=compile(resolve(root,'src/lib/catalog/system-marker-source.ts'));
const {loadBookingMarkerIcons}=compile(helper,{'@/lib/catalog/icon-image':assets,'@/lib/catalog/system-marker-source':sources});

const id = n => '00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const HOUSE=id(1), PARK=id(2), GEN=id(3), CONES=id(4), BAD=id(5);
const OGEN=id(10), OCONES=id(11), OSAME=id(12), OBAD=id(13), OHOUSE=id(14), OPARK=id(15), OUNKNOWN=id(16);
const icons=[
  {id:HOUSE,name:'House',active:true,storage_path:'booking-icons/'+HOUSE+'.webp'},
  {id:PARK,name:'Park',active:true,storage_path:'booking-icons/'+PARK+'.webp'},
  {id:GEN,name:'Generator',active:true,storage_path:'booking-icons/'+GEN+'.webp'},
  {id:CONES,name:'Pink cones',active:false,storage_path:'booking-icons/'+CONES+'.png'},
  {id:BAD,name:'Bad image',active:true,storage_path:'../x.svg'},
];
const options=[
  {id:OGEN,option_name:'Generator',marker_icon_id:GEN,system_marker_source:'generator'},
  {id:OCONES,option_name:'Pink cones',marker_icon_id:CONES,active:false},
  {id:OSAME,option_name:'Extra cones',marker_icon_id:CONES},
  {id:OBAD,option_name:'Bad path',marker_icon_id:BAD},
  {id:OHOUSE,option_name:'Home',system_marker_source:'backyard'},
  {id:OPARK,option_name:'Park',system_marker_source:'park'},
  {id:OUNKNOWN,option_name:'No generator',system_marker_source:null},
];
const rules=[
  {venue_type:'backyard',generator_required:false,icon_id:HOUSE,active:true},
  {venue_type:'park',generator_required:false,icon_id:PARK,active:true},
  {venue_type:null,generator_required:true,icon_id:GEN,active:true},
  {venue_type:'indoor',generator_required:false,icon_id:PARK,active:false},
];
const mod=modifier_group_option_id=>({modifier_group_option_id});
function mock({opts=options,imgs=icons,rs=rules,failTable=null,missingSource=false}={}) {
  const calls=[];
  const tables={modifier_group_options:opts,icon_library:imgs,booking_icon_rules:rs};
  return {calls,
    from(table){
      const filters=[];
      const q={
        select(columns){q.columns=columns;return q;},
        eq(k,v){filters.push(r=>r[k]===v);return q;},
        in(k,values){assert.ok(values.length<=100);filters.push(r=>values.includes(r[k]));q.ids=values;return q;},
        then(yes,no){
          calls.push({table,columns:q.columns,ids:q.ids});
          if(missingSource && table==='modifier_group_options' && q.columns.includes('system_marker_source')) return Promise.resolve({error:{code:'42703',message:'column system_marker_source does not exist'},data:null}).then(yes,no);
          return Promise.resolve(table===failTable?{error:{code:'PGRST205'},data:null}:
            {error:null,data:(tables[table]||[]).filter(r=>filters.every(f=>f(r))).map(r=>{if(table==='modifier_group_options' && !q.columns.includes('system_marker_source')) {const {system_marker_source,...old}=r;return old;} return r;})}).then(yes,no);
        },
      };
      return q;
    },
    storage:{from(bucket){
      assert.equal(bucket,'catalog-icons');
      return {getPublicUrl(path){return {data:{publicUrl:'https://fixture.invalid/'+path}};}};
    }},
  };
}

async function main() {
  let db=mock();
  const empty=await loadBookingMarkerIcons(db,[]);
  assert.equal(empty.available,true);
  assert.equal(db.calls.length,0);

  const A=id(101), B=id(102), C=id(103);
  const first=[
    {id:A,venue_type:'backyard',generator_required:true,booking_modifiers:[mod(OHOUSE),mod(OGEN),mod(OCONES),mod(OSAME),mod(OCONES),mod(OBAD)]},
    {id:B,venue_type:'backyard',generator_required:false,booking_modifiers:[mod(OPARK)]},
    {id:C,venue_type:'backyard',generator_required:true,booking_modifiers:[mod('invalid'),mod(OUNKNOWN)]},
  ];
  const r=await loadBookingMarkerIcons(db,first);
  assert.equal(r.available,true);
  assert.deepEqual(r.byBookingId.get(A).map(x=>x.id),[HOUSE,GEN,CONES]);
  assert.equal(r.byBookingId.get(A)[1].label,'Generator required · Generator');
  assert.match(r.byBookingId.get(A)[2].label,/Pink cones/);
  assert.match(r.byBookingId.get(A)[2].label,/Extra cones/);
  assert.deepEqual(r.byBookingId.get(B).map(x=>x.id),[PARK]);
  assert.deepEqual(r.byBookingId.get(C),[]);
  assert.equal(db.calls.length,3,'Expected one option batch, one rule lookup and one icon batch');
  console.log('PASS: batch queries, venue/generator rules, deduplication, archived icons, invalid path rejection');

  db=mock();
  const changed=await loadBookingMarkerIcons(db,[{...first[0],venue_type:'backyard',generator_required:true,booking_modifiers:[mod(OPARK)]}]);
  assert.deepEqual(changed.byBookingId.get(A).map(x=>x.id),[PARK]);
  console.log('PASS: current location and removed options replace old visual markers');
  const reassigned=await loadBookingMarkerIcons(mock({opts:options.map(row=>row.id===OPARK?{...row,system_marker_source:'backyard'}:row)}),[first[1]]);
  assert.deepEqual(reassigned.byBookingId.get(B).map(x=>x.id),[HOUSE]);
  const unmapped=await loadBookingMarkerIcons(mock({opts:options.map(row=>row.id===OPARK?{...row,system_marker_source:null}:row)}),[first[1]]);
  assert.deepEqual(unmapped.byBookingId.get(B),[]);
  const reruled=await loadBookingMarkerIcons(mock({rs:rules.map(row=>row.venue_type==='park'?{...row,icon_id:GEN}:row)}),[first[1]]);
  assert.deepEqual(reruled.byBookingId.get(B).map(x=>x.id),[GEN]);
  console.log('PASS: current catalog classification and shared rule changes recompute without booking writes');

  const updatedIcons=icons.map(x=>x.id===CONES?{...x,storage_path:'booking-icons/'+id(55)+'.webp'}:x);
  const replaced=await loadBookingMarkerIcons(mock({imgs:updatedIcons}),[{id:A,booking_modifiers:[mod(OCONES)]}]);
  assert.match(replaced.byBookingId.get(A)[0].publicUrl,new RegExp(id(55)));
  console.log('PASS: shared image replacement is reflected without changing booking data');

  for(const table of ['modifier_group_options','icon_library']) {
    const unavailable=await loadBookingMarkerIcons(mock({failTable:table}),first);
    assert.equal(unavailable.available,false);
    assert.deepEqual(unavailable.byBookingId.get(A),[]);
    assert.deepEqual(unavailable.byBookingId.get(B),[]);
  }
  const rulesDown=await loadBookingMarkerIcons(mock({failTable:'booking_icon_rules'}),first);
  assert.equal(rulesDown.available,false);
  assert.deepEqual(rulesDown.byBookingId.get(A).map(x=>x.id),[CONES,GEN]);
  assert.deepEqual(rulesDown.byBookingId.get(B),[]);
  const legacy=await loadBookingMarkerIcons(mock({missingSource:true}),first);
  assert.deepEqual(legacy.byBookingId.get(A).map(x=>x.id),[CONES,GEN]);
  assert.deepEqual(legacy.byBookingId.get(B),[]);
  db=mock();
  const noOptions=await loadBookingMarkerIcons(db,[{id:A,venue_type:'backyard',generator_required:true,booking_modifiers:[]}]);
  assert.deepEqual(noOptions.byBookingId.get(A),[]);
  assert.equal(db.calls.length,0);
  console.log('PASS: stale/default booking flags ignored; missing source column and rule failure preserve direct icons');

  const many=Array.from({length:201},(_,i)=>({id:id(1000+i),option_name:'Option '+i,marker_icon_id:GEN}));
  db=mock({opts:many});
  const large=await loadBookingMarkerIcons(db,[{id:A,booking_modifiers:many.map(x=>mod(x.id))}]);
  assert.equal(large.byBookingId.get(A).length,1);
  assert.equal(db.calls.filter(x=>x.table==='modifier_group_options').length,3);
  assert.equal(db.calls.filter(x=>x.table==='icon_library').length,1);
  console.log('PASS: chunked option lookup and deduplication across large booking lists');
  console.log('NOTE: permission scope and real UI/Storage behavior require integration tests.');
}
main().catch(e=>{console.error(e);process.exitCode=1;});
