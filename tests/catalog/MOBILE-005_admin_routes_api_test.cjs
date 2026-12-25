const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');
const ts = require('typescript');
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const date = '2026-12-23';
async function run(kind, opts = {}) {
  const calls = { scope: [], service: 0, ids: [], options: [], markers: [], colors: [] };
  const session = { auth: { getUser: async () => ({data:{user:opts.invalid ? null : {id:'staff'}},error:null}) } };
  const service = { from(table) { assert.equal(table,'bookings'); return { select(){return this;}, in(column,ids){assert.equal(column,'id'); calls.ids.push(...ids); return Promise.resolve({data:ids.map(id=>({id})),error:opts.lookupError ? {message:'failed'} : null});} }; } };
  const details = [{id:'option',label:'Pink',text:'Light pink'}];
  const icons = [{id:'icon',label:'Pink'}];
  const modules = {
    'next/server': {NextResponse:{json:(body,init)=>Response.json(body,init)}},
    '@supabase/supabase-js': {createClient:()=>session},
    '@/lib/auth/access': {getUnifiedAccess:async()=>({user:{id:opts.actor || 'staff'},isActive:!opts.inactive,role:opts.role || 'admin',can:p=>!opts.denied&&(p==='routes.view'||(p==='bookings.view_internal_notes'&&opts.notes===true))}),isStaffRole:r=>r==='admin'},
    '@/lib/supabase/service': {createServiceClient:()=>{calls.service++;return service;}},
    "@/lib/booking/booking-marker-colors": { loadBookingMarkerColors: async (db, ids, mode, notes) => { calls.colors.push({ids:Array.from(ids),mode,notes}); assert.equal(db, service); assert.deepEqual(Array.from(ids), [A]); return opts.lookupError ? new Map() : new Map([[A, "#2f6fa3"], [B, "#ff0000"]]); } },
    '@/lib/booking/booking-marker-icons': {loadBookingMarkerIcons:async(s,rows)=>{assert.equal(s,service);calls.markers.push(...rows.map(r=>r.id));if(opts.lookupError)throw Error('failed');return {byBookingId:new Map([[A,icons],[B,icons]])};}},
    '@/lib/booking/operational-option-details': {
      isOptionDetailsDate:d=>/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d,
      loadVisibleRouteOptionStops:async(s,d)=>{assert.equal(s,session);calls.scope.push(d);if(opts.scopeError)throw Error('scope');return opts.stops || [];},
      loadOperationalOptionDetails:async(s,ids,...flags)=>{assert.equal(s,service);calls.options.push({ids:Array.from(ids),flags});if(opts.lookupError)throw Error('failed');return new Map([[A,details],[B,details]]);},
      optionDetailsByStop:(stops,map)=>Object.fromEntries(stops.filter(s=>s.booking_id).map(s=>[s.id,{bookingId:s.booking_id,details:map.get(s.booking_id)||[]}]))
    }
  };
  const filename=`src/app/api/admin/mobile/routes/${kind}/route.ts`;
  const js=ts.transpileModule(fs.readFileSync(filename,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2021}}).outputText;
  const exports={};
  vm.runInNewContext(js,{exports,require:n=>{assert.ok(n in modules,n);return modules[n];},process:{env:{NEXT_PUBLIC_SUPABASE_URL:'https://example.test',NEXT_PUBLIC_SUPABASE_ANON_KEY:'test'}},URL,Response,console},{filename});
  const response=await exports.GET(new Request('https://example.test/api?date='+encodeURIComponent(opts.date ?? date)+(opts.full?'&includeAllOptions=1':''),{headers:opts.noAuth?{}:{authorization:'Bearer token'}}));
  assert.equal(response.headers.get('cache-control'),'private, no-store, max-age=0');
  assert.equal(response.headers.get('vary'),'Authorization');
  return {status:response.status,body:await response.json(),calls};
}
const kinds=['marker-icons','option-details'];
const stops=[{id:'stop-1',booking_id:A},{id:'stop-2',booking_id:A}];
test('Both routes reject unauthorized or mismatched actors before scope reads',async()=>{for(const k of kinds)for(const [opts,status] of [[{noAuth:true},401],[{invalid:true},401],[{inactive:true},403],[{denied:true},403],[{role:'customer'},403],[{actor:'other'},403]]){const r=await run(k,opts);assert.equal(r.status,status);assert.equal(r.calls.scope.length+r.calls.service,0);}});
test('Both routes reject invalid dates before scope reads',async()=>{for(const k of kinds)for(const d of ['', 'invalid','2026-02-30']){const r=await run(k,{date:d});assert.equal(r.status,400);assert.equal(r.calls.scope.length+r.calls.service,0);}});
test('Empty scope never creates service client',async()=>{for(const k of kinds){const r=await run(k);assert.deepEqual(r.body,{success:true,data:{}});assert.equal(r.calls.service,0);assert.deepEqual(r.calls.scope,[date]);}});
test('Scope errors never create service client',async()=>{for(const k of kinds){const r=await run(k,{scopeError:true});assert.equal(r.status,k==='marker-icons'?500:200);assert.equal(r.calls.service,0);assert.equal(r.body.data?.['stop-1'],undefined);}});
test('Markers query only deduplicated scoped bookings and return visible stops',async()=>{const r=await run('marker-icons',{stops});assert.equal(r.status,200);assert.deepEqual(r.calls.ids,[A]);assert.deepEqual(r.calls.markers,[A]);assert.deepEqual(r.body.markerColors,{"stop-1":"#2f6fa3","stop-2":"#2f6fa3"});assert.deepEqual(Object.keys(r.body.data).sort(),['stop-1','stop-2']);assert.equal(r.body.data['stop-1'][0].id,'icon');});
test('Option route preserves legacy mode and opts into full group details',async()=>{for(const full of [false,true]){const r=await run('option-details',{stops,full});assert.equal(r.status,200);assert.deepEqual(r.calls.options,[{ids:[A],flags:[full,full]}]);assert.deepEqual(Object.keys(r.body.data).sort(),['stop-1','stop-2']);assert.equal(r.body.data['stop-1'].bookingId,A);}});
test('Lookup failures return empty enrichment',async()=>{for(const k of kinds){const r=await run(k,{stops,lookupError:true});assert.deepEqual(r.body,k==="marker-icons"?{success:true,data:{},markerColors:{}}:{success:true,data:{}});}});
test("Route colors respect notes permissions",async()=>{
  for(const notes of [true,false]) {
    const r=await run("marker-icons",{stops,notes});
    assert.equal(r.status,200);
    assert.deepEqual(r.calls.colors,[{ids:[A],mode:"routes",notes}]);
    assert.equal(r.body.markerColors["stop-1"],"#2f6fa3");
  }
});
