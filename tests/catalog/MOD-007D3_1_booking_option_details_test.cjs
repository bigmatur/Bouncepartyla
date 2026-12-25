"use strict";
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {resolve} = require('node:path');
const test = require('node:test');
const ts = require('typescript');
const root = resolve(__dirname, '../..');
function loadFile(path, imports = {}) {
  const result = ts.transpileModule(fs.readFileSync(resolve(root,path),'utf8'), {compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.React},reportDiagnostics:true});
  assert.equal((result.diagnostics||[]).filter(d=>d.category===ts.DiagnosticCategory.Error).length,0);
  const m={exports:{}};
  new Function('require','module','exports',result.outputText)(name=>{assert.ok(Object.hasOwn(imports,name),name);return imports[name]},m,m.exports);
  return m.exports;
}
const {loadOperationalOptionDetails:load}=loadFile('src/lib/booking/operational-option-details.ts');
const {normalizeOperationalOptionDetails:normalize}=loadFile('apps/staff-mobile/src/components/MobileOperationalOptionDetails.tsx',{'react':{},'react-native':{StyleSheet:{create:s=>s}}});
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const booking=id(1), other=id(2), a=id(3), b=id(4), x=id(5), y=id(6), group=id(7);
const rows=[
 {id:'1',booking_id:booking,booking_item_id:a,modifier_group_option_id:x,custom_text:'Alice\nBlue',quantity:1},
 {id:'2',booking_id:booking,booking_item_id:b,modifier_group_option_id:x,custom_text:'Bob',quantity:2},
 {id:'3',booking_id:booking,booking_item_id:null,modifier_group_option_id:y,custom_text:'Historic'},
 {id:'4',booking_id:booking,booking_item_id:a,modifier_group_option_id:x,custom_text:' '},
 {id:'5',booking_id:other,booking_item_id:b,modifier_group_option_id:x,custom_text:'Private'}
];
function mock({data=rows,error=null,missingText=false,optionsError=null,items=[{id:a,booking_id:booking,products:{name:'Castle'}},{id:b,booking_id:booking,products:{name:'Slide'}}]}={}) {
 const calls=[];
 return {calls,from(table){
  calls.push(table); let fields=''; const filters={};
  const q={select(s){fields=s;return q},in(k,v){filters[k]=v;return q},not(k,op,v){assert.deepEqual([k,op,v],['custom_text','is',null]);return q},order(k){assert.equal(k,'id');return q},
   async range(start,end){assert.equal(table,'booking_modifiers');assert.deepEqual(filters.booking_id,[booking]);assert.equal(end-start,499);if(error)return {data:null,error};if(missingText&&fields.includes('custom_text'))return {data:null,error:{code:'42703',message:'column custom_text does not exist'}};return {data:data.slice(start,end+1).map(r=>missingText?{...r,custom_text:undefined}:r),error:null}},
   then(ok,fail){let result; if(table==='modifier_group_options')result={data:[{id:x,option_name:'Color',custom_text_label:'Name',modifier_group_id:group}],error:optionsError};else if(table==='modifier_groups')result={data:[{id:group,name:'Colors'}],error:null};else if(table==='booking_items'){assert.deepEqual(filters.booking_id,[booking]);result={data:items,error:null}}else if(table==='modifiers')result={data:[],error:null};else throw Error(table);return Promise.resolve(result).then(ok,fail)}
  };return q;
 }};
}
const all=async c=>(await load(c,[booking],true,true,true)).get(booking)||[];
test('scoped options, exact item identity, historical values and legacy text labels',async()=>{
 const out=await all(mock());assert.equal(out.length,4);assert.deepEqual(out.map(r=>r.bookingItemId),[a,b,null,a]);assert.equal(out[0].productName,'Castle');assert.equal(out[0].label,'Color');assert.equal(out[0].groupName,'Colors');assert.equal(out[0].text,'Alice\nBlue');assert.equal(out[1].text,'Bob');assert.equal(out[1].quantity,2);assert.equal(out[2].text,'Historic');assert.equal(out[3].text,'');
 const legacy=(await load(mock(),[booking])).get(booking);assert.equal(legacy.length,3);assert.equal(legacy[0].label,'Color · Name');assert.equal(legacy[2].label,'Option details');
 const wrong=await all(mock({items:[{id:a,booking_id:other,products:{name:'Private'}}]}));assert.equal(wrong[0].bookingItemId,null);assert.equal(wrong[0].productName,null);
});
test('catalog failure, missing text schema, permission failure and invalid scope',async()=>{
 const fallback=await all(mock({optionsError:{code:'42501'}}));assert.equal(fallback[0].label,'Option');assert.equal(fallback[0].text,'Alice\nBlue');
 const missing=await all(mock({missingText:true}));assert.equal(missing.length,4);assert.ok(missing.every(r=>r.text===''));assert.equal(missing[0].label,'Color');
 await assert.rejects(()=>all(mock({error:{code:'42501',message:'denied'}})),/Option details unavailable/);
 const invalid=mock();assert.equal((await load(invalid,['bad'],true,true,true)).size,0);assert.equal(invalid.calls.length,0);
});
test('mobile normalization preserves text and blank options, rejects invalid rows and bounds display',async()=>{
 const out=normalize([...(await all(mock())),{id:'1',text:'duplicate'},{id:'bad',text:null},{id:'long',text:'x'.repeat(1001)}]);assert.equal(out.length,4);assert.equal(out[0].text,'Alice\nBlue');assert.equal(out[1].bookingItemId,b);assert.equal(out[2].bookingItemId,null);assert.equal(out[3].text,'');assert.deepEqual(normalize(null),[]);
 const many=Array.from({length:601},(_,i)=>({...rows[0],id:String(i)}));const full=await all(mock({data:many}));assert.equal(full.length,601);assert.equal(normalize(full).length,600);
});
test('web and mobile permission, identity and overflow wiring',()=>{
 const web=fs.readFileSync(resolve(root,'src/app/admin/bookings/[id]/page.tsx'),'utf8');assert.match(web,/canViewOptionDetails && String\(modifier.booking_item_id/);assert.match(web,/!exactBookingItemIds.has/);
 const mobile=fs.readFileSync(resolve(root,'apps/staff-mobile/src/admin/screens/AdminBookingsScreen.tsx'),'utf8');assert.match(mobile,/grantedPermissions.includes\("bookings.view"\)/);assert.match(mobile,/optionState.bookingId === optionBookingId/);assert.match(mobile,/optionState.actorId === actorId/);assert.match(mobile,/optionState.revision === optionRevision/);assert.match(mobile,/Boolean\(detail.bookingItemId\) && detail.bookingItemId === item.id/);assert.match(mobile,/unavailable: !result \|\| \(Array.isArray\(result.details\) && result.details.length > 600\)/);assert.match(mobile,/currentOptionState\?\.unavailable/);
});
