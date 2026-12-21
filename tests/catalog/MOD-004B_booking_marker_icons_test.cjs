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
const {loadBookingMarkerIcons}=compile(helper,{'@/lib/catalog/icon-image':assets});

const id = n => '00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const HOUSE=id(1), PARK=id(2), GEN=id(3), CONES=id(4), BAD=id(5);
const OGEN=id(10), OCONES=id(11), OSAME=id(12), OBAD=id(13);
const icons=[
  {id:HOUSE,name:'House',active:true,storage_path:'booking-icons/'+HOUSE+'.webp'},
  {id:PARK,name:'Park',active:true,storage_path:'booking-icons/'+PARK+'.webp'},
  {id:GEN,name:'Generator',active:true,storage_path:'booking-icons/'+GEN+'.webp'},
  {id:CONES,name:'Pink cones',active:false,storage_path:'booking-icons/'+CONES+'.png'},
  {id:BAD,name:'Bad image',active:true,storage_path:'../x.svg'},
];
const options=[
  {id:OGEN,option_name:'Generator',marker_icon_id:GEN},
  {id:OCONES,option_name:'Pink cones',marker_icon_id:CONES,active:false},
  {id:OSAME,option_name:'Extra cones',marker_icon_id:CONES},
  {id:OBAD,option_name:'Bad path',marker_icon_id:BAD},
];
const rules=[
  {venue_type:'backyard',generator_required:false,icon_id:HOUSE,active:true},
  {venue_type:'park',generator_required:false,icon_id:PARK,active:true},
  {venue_type:null,generator_required:true,icon_id:GEN,active:true},
  {venue_type:'indoor',generator_required:false,icon_id:PARK,active:false},
];
const mod=modifier_group_option_id=>({modifier_group_option_id});
function mock({opts=options,imgs=icons,rs=rules,failTable=null}={}) {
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
          return Promise.resolve(table===failTable?{error:{code:'PGRST205'},data:null}:
            {error:null,data:(tables[table]||[]).filter(r=>filters.every(f=>f(r)))}).then(yes,no);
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
    {id:A,venue_type:'backyard',generator_required:true,booking_modifiers:[mod(OGEN),mod(OCONES),mod(OSAME),mod(OCONES),mod(OBAD)]},
    {id:B,venue_type:'park',generator_required:false,booking_modifiers:[]},
    {id:C,venue_type:'indoor',generator_required:false,booking_modifiers:[mod('invalid')]},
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
  const changed=await loadBookingMarkerIcons(db,[{...first[0],venue_type:'park',generator_required:false,booking_modifiers:[]}]);
  assert.deepEqual(changed.byBookingId.get(A).map(x=>x.id),[PARK]);
  console.log('PASS: current location and removed options replace old visual markers');

  const updatedIcons=icons.map(x=>x.id===CONES?{...x,storage_path:'booking-icons/'+id(55)+'.webp'}:x);
  const replaced=await loadBookingMarkerIcons(mock({imgs:updatedIcons}),[{id:A,booking_modifiers:[mod(OCONES)]}]);
  assert.match(replaced.byBookingId.get(A)[0].publicUrl,new RegExp(id(55)));
  console.log('PASS: shared image replacement is reflected without changing booking data');

  for(const table of ['modifier_group_options','booking_icon_rules','icon_library']) {
    const unavailable=await loadBookingMarkerIcons(mock({failTable:table}),first);
    assert.equal(unavailable.available,false);
    assert.deepEqual(unavailable.byBookingId.get(A),[]);
    assert.deepEqual(unavailable.byBookingId.get(B),[]);
  }
  console.log('PASS: missing migration or lookup error leaves booking display usable');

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
