const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');
const ts = require('typescript');
const A='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', B='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const date='2026-12-23', driverId='driver-id', driverName='Driver A';
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const stop=(n,extra={})=>({id:id(n),booking_id:A,stop_date:date,driver_name:driverName,stop_type:'delivery',status:'open',...extra});
const kinds=['marker-icons','option-details'];
async function run(kind,o={}) {
 const calls={scope:[],service:0,ids:[],options:[],driver:[]};
 const driver={id:driverId,name:driverName,auth_user_id:'actor',active:true,deleted_at:null,...o.driver};
 const session={auth:{getUser:async()=>({data:{user:o.invalid?null:{id:'actor'}},error:null})},from(table){
  const filters=[];
  const q={select(){return this;},eq(k,v){filters.push([k,v]);return this;},is(k,v){filters.push([k,v]);return this;},in(k,v){filters.push([k,Array.from(v)]);return this;},order(){return this;},limit(){return this;},async maybeSingle(){assert.equal(table,'route_drivers');calls.driver.push(filters);return {data:driver,error:null};},async range(a,b){assert.equal(table,'route_stops');calls.scope.push({a,b,filters});return {data:o.scopeError?null:(o.rows||[]).slice(a,b+1),error:o.scopeError?{message:'scope'}:null};}};return q;
 }};
 const service={from(table){assert.equal(table,'bookings');return {select(){return this;},async in(k,ids){assert.equal(k,'id');calls.ids.push(...ids);return {data:Array.from(ids,id=>({id})),error:o.lookupError?{message:'lookup'}:null};}};}};
 const icons=[{id:'icon'}], details=[{id:'option',label:'Pink',groupName:'Color',text:'Light pink'}];
 const modules={
 'next/server':{NextResponse:{json:(body,init)=>Response.json(body,init)}},
 '@supabase/supabase-js':{createClient:()=>session},
 '@/lib/auth/access':{getUnifiedAccess:async()=>({user:{id:o.actor||'actor'},profileId:o.noProfile?null:'profile',isActive:!o.inactive,can:p=>p==='preview.driver'&&!o.denied,availableInterfaces:o.noInterface?[]:['driver'],driverId:o.noDriver?null:driverId})},
 '@/lib/supabase/service':{createServiceClient:()=>{calls.service++;return service;}},
 '@/lib/booking/booking-marker-icons':{loadBookingMarkerIcons:async(s,rows)=>{assert.equal(s,service);return {byBookingId:new Map(Array.from(rows,r=>[r.id,icons]))};}},
 '@/lib/booking/operational-option-details':{isOptionDetailsDate:d=>/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d,loadOperationalOptionDetails:async(s,ids,...flags)=>{assert.equal(s,service);calls.options.push({ids:Array.from(ids),flags});if(o.lookupError)throw Error('lookup');return new Map(Array.from(ids,id=>[id,details]));},optionDetailsByStop:(stops,map)=>Object.fromEntries(stops.map(s=>[s.id,{bookingId:s.booking_id,details:map.get(s.booking_id)||[]}]))}};
 const filename=`src/app/api/mobile/driver/${kind}/route.ts`, exports={};
 vm.runInNewContext(ts.transpileModule(fs.readFileSync(filename,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2021}}).outputText,{exports,require:n=>{assert.ok(n in modules,n);return modules[n];},process:{env:{NEXT_PUBLIC_SUPABASE_URL:'https://example.test',NEXT_PUBLIC_SUPABASE_ANON_KEY:'test'}},URL,Response,console},{filename});
 const response=await exports.GET(new Request('https://example.test/api?date='+encodeURIComponent(o.date??date)+(o.full?'&includeAllOptions=1&includeBookingIdentity=1':'')+'&driverName=Other&bookingId='+B,{headers:o.noAuth?{}:{authorization:'Bearer token'}}));
 assert.match(response.headers.get('cache-control')||'',/private, no-store/);assert.equal(response.headers.get('vary'),'Authorization');
 return {status:response.status,body:await response.json(),calls};
}
test('Authorization and linked driver checks precede stop and service reads',async()=>{for(const k of kinds)for(const [o,status] of [[{noAuth:true},401],[{invalid:true},401],[{actor:'other'},403],[{inactive:true},403],[{denied:true},403],[{noProfile:true},403],[{noInterface:true},403],[{noDriver:true},403],[{driver:{auth_user_id:'other'}},403],[{driver:{id:'other'}},403],[{driver:{active:false}},403],[{driver:{deleted_at:date}},403]]){const r=await run(k,o);assert.equal(r.status,status);assert.equal(r.calls.scope.length+r.calls.service,0);}});
test('Invalid dates do not reach stop scope',async()=>{for(const k of kinds)for(const d of ['', 'invalid','2026-02-30']){const r=await run(k,{date:d});assert.equal(r.status,400);assert.equal(r.calls.scope.length+r.calls.service,0);}});
test('Both endpoints scope by verified driver and date and reject inconsistent rows',async()=>{const rows=[stop(1),stop(2),stop(3,{driver_name:'Other',booking_id:B}),stop(4,{stop_date:'2026-12-22',booking_id:B}),stop(5,{status:'cancelled',booking_id:B}),stop(6,{status:'canceled',booking_id:B}),stop(7,{stop_type:'break',booking_id:B}),stop(8,{booking_id:null}),stop(9,{id:'invalid',booking_id:B})];for(const k of kinds){const r=await run(k,{rows,full:true});assert.equal(r.status,200);assert.deepEqual(Object.keys(r.body.data).sort(),[id(1),id(2)]);assert.equal(r.body.driverId,driverId);assert.equal(r.body.date,date);assert.equal(r.body.data[id(1)].bookingId,A);assert.ok(r.calls.scope[0].filters.some(([k,v])=>k==='driver_name'&&v===driverName));assert.ok(r.calls.scope[0].filters.some(([k,v])=>k==='stop_date'&&v===date));assert.deepEqual(k==='marker-icons'?r.calls.ids:r.calls.options[0].ids,[A]);}});
test('Legacy and expanded response formats',async()=>{for(const full of [false,true]){const m=await run('marker-icons',{rows:[stop(1)],full});assert.equal(full?m.body.data[id(1)].icons[0].id:m.body.data[id(1)][0].id,'icon');assert.equal(m.body.driverId,full?driverId:undefined);const r=await run('option-details',{rows:[stop(1)],full});assert.deepEqual(r.calls.options[0].flags,[full,full]);assert.equal(r.body.data[id(1)].details[0].text,'Light pink');}});
test('Empty, failed and inconsistent scopes never create service client',async()=>{for(const k of kinds)for(const o of [{},{scopeError:true},{rows:[stop(1),stop(1,{booking_id:B})]}]){const r=await run(k,{...o,full:true});assert.equal(r.calls.service,0);assert.deepEqual(r.body.data,{});}});
test('Pagination reads subsequent pages and deduplicates bookings',async()=>{for(const k of kinds){const rows=Array.from({length:501},(_,i)=>stop(i+1));const r=await run(k,{rows,full:true});assert.deepEqual(r.calls.scope.map(x=>x.a),[0,500]);assert.equal(Object.keys(r.body.data).length,501);assert.deepEqual(k==='marker-icons'?r.calls.ids:r.calls.options[0].ids,[A]);}});
test('Scope limit fails closed',async()=>{for(const k of kinds){const r=await run(k,{rows:Array.from({length:10000},(_,i)=>stop(i+1)),full:true});assert.equal(r.calls.scope.length,20);assert.equal(r.calls.service,0);assert.deepEqual(r.body.data,{});}});
test('Lookup failures return empty enrichment',async()=>{for(const k of kinds){const r=await run(k,{rows:[stop(1)],lookupError:true,full:true});assert.deepEqual(r.body.data,{});}});
test('Legacy marker scope errors preserve HTTP 500',async()=>{const r=await run('marker-icons',{scopeError:true});assert.equal(r.status,500);assert.deepEqual(r.body,{success:false,error:'Could not load route markers.'});assert.equal(r.calls.service,0);});
