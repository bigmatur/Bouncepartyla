const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');
const ts = require('typescript');
const filename = 'src/app/mobile/route-overview/page.tsx';
const code = ts.transpileModule(fs.readFileSync(filename,'utf8'), {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2021,jsx:ts.JsxEmit.ReactJSX}}).outputText;
const A='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', B='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const date='2026-12-24', driverName='Driver A';
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const stop=(n,extra={})=>({id:id(n),booking_id:A,driver_name:driverName,stop_date:date,stop_type:'delivery',status:'open',items_summary:'Castle x 1',address:'Test address',customer_name:'Private customer',setup_notes:'Private note',...extra});
async function run(o={}) {
 const calls={scope:[],service:0,ids:[],options:[]};
 const driver={id:'driver',name:driverName,auth_user_id:'actor',active:true,deleted_at:null,...o.driver};
 const session={auth:{getUser:async()=>({data:{user:o.invalid?null:{id:'actor'}},error:null})},from(table){
  const filters=[]; const q={select(){return this;},eq(k,v){filters.push([k,v]);return this;},is(){return this;},in(){return this;},or(){return this;},order(){return this;},limit(){return this;},async maybeSingle(){return {data:table==='route_drivers'?driver:{warehouse_address:'Warehouse'},error:null};},then(resolve,reject){calls.scope.push(filters);return Promise.resolve({data:o.rows||[],error:o.scopeError?{message:'scope'}:null}).then(resolve,reject);}};return q;
 }};
 const service={from(table){assert.equal(table,'bookings');return {select(){return this;},async in(k,ids){assert.equal(k,'id');calls.ids.push(...ids);return {data:Array.from(ids,id=>({id})),error:o.markerError?{message:'lookup'}:null};}};}};
 const jsx=(type,props)=>({type,props}); const client=()=>null;
 const modules={
 'react/jsx-runtime':{jsx,jsxs:jsx}, './RouteOverviewClient':{default:client},
 'next/server':{NextResponse:{json:(body,init)=>({body,...init})}},
 'next/headers':{headers:async()=>({get:()=>o.noAuth?null:'Bearer token'})},
 '@supabase/supabase-js':{createClient:()=>session},
 '@/lib/auth/access':{getUnifiedAccess:async()=>({user:{id:o.actor||'actor'},profileId:'profile',isActive:!o.inactive,can:()=>!o.denied,availableInterfaces:o.noInterface?[]:['driver'],driverId:'driver'})},
 '@/lib/supabase/service':{createServiceClient:()=>{calls.service++;return service;}},
 '@/lib/integrations/connections':{resolveIntegrationConnection:async()=>({credentials:{browser_api_key:'test'}})},
 '@/lib/booking/booking-marker-icons':{loadBookingMarkerIcons:async(s,rows)=>({byBookingId:new Map(Array.from(rows,r=>[r.id,[{id:'icon'}]]))})},
 '@/lib/booking/operational-option-details':{isOptionDetailsDate:d=>/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d,loadOperationalOptionDetails:async(s,ids,...flags)=>{calls.options.push({ids:Array.from(ids),flags});if(o.optionError)throw Error('lookup');return new Map(Array.from(ids,id=>[id,[{id:'option',label:'Pink',groupName:'Color',text:'Light pink'}]]));}}
 };
 const exports={};vm.runInNewContext(code,{exports,require:n=>{assert.ok(n in modules,n);return modules[n];},process:{env:{NEXT_PUBLIC_SUPABASE_URL:'https://example.test',NEXT_PUBLIC_SUPABASE_ANON_KEY:'test'}},console},{filename});
 const result=await exports.default({searchParams:Promise.resolve({date:o.date??date})});
 const props=Array.isArray(result.props.children)?result.props.children.find(x=>x.type===client)?.props:undefined;
 return {result,props:props&&JSON.parse(JSON.stringify(props)),calls};
}
test('Authorization precedes route and service reads',async()=>{for(const o of [{noAuth:true},{invalid:true},{actor:'other'},{inactive:true},{denied:true},{noInterface:true},{driver:{id:'other'}},{driver:{auth_user_id:'other'}},{driver:{active:false}},{driver:{deleted_at:date}}]){const r=await run(o);assert.match(r.result.props.children,/access denied/i);assert.equal(r.calls.scope.length+r.calls.service,0);}});
test('Invalid dates precede route reads',async()=>{for(const d of ['', 'invalid','2026-02-30']){const r=await run({date:d});assert.equal(r.result.props.children,'Invalid route date.');assert.equal(r.calls.scope.length+r.calls.service,0);}});
test('Driver and date scope, break exclusion, deduplication and safe client projection',async()=>{const r=await run({rows:[stop(1),stop(2,{stop_type:'pickup'}),stop(3,{driver_name:'Other',booking_id:B}),stop(4,{stop_date:'2026-12-23',booking_id:B}),stop(5,{status:'cancelled',booking_id:B}),stop(6,{status:'canceled',booking_id:B}),stop(7,{items_summary:'Break (30 min)',booking_id:B}),stop(8,{customer_name:'Break',booking_id:B}),stop(9,{setup_notes:'break_minutes: 20',booking_id:B}),stop(10,{booking_id:null})]});assert.deepEqual(r.calls.ids,[A]);assert.deepEqual(r.calls.options,[]);assert.equal(r.calls.service,1);assert.deepEqual(Object.keys(r.props.markerIconsByStop),[id(1),id(2)]);assert.ok(!('optionDetailsByStop' in r.props));assert.deepEqual(r.props.groups[0].stops.map(s=>s.id),[1,2,7,8,9,10].map(id));assert.ok(r.calls.scope[0].some(([k,v])=>k==='driver_name'&&v===driverName));assert.ok(r.calls.scope[0].some(([k,v])=>k==='stop_date'&&v===date));for(const s of r.props.groups[0].stops)for(const k of ['booking_id','customer_name','setup_notes','status','driver_name'])assert.ok(!(k in s),k);assert.equal(r.props.groups[0].stops[0].items_summary,'Castle x 1');});
test('Empty and conflicting scope never invokes service',async()=>{for(const rows of [[],[stop(1),stop(1,{booking_id:B})],[stop(1,{booking_id:null})]]){const r=await run({rows});assert.equal(r.calls.service,0);assert.deepEqual(r.props.markerIconsByStop,{});assert.ok(!('optionDetailsByStop' in r.props));assert.deepEqual(r.calls.options,[]);}});
test('Scope error prevents enrichment',async()=>{const r=await run({scopeError:true});assert.equal(r.result.props.children,'Unable to load route.');assert.equal(r.calls.service,0);});
test('Marker failure preserves equipment and map',async()=>{const r=await run({rows:[stop(1)],markerError:true});assert.deepEqual(r.props.markerIconsByStop[id(1)],[]);assert.deepEqual(r.calls.options,[]);assert.equal(r.props.groups[0].stops[0].items_summary,'Castle x 1');assert.equal(r.props.groups[0].stops.length,1);});
test('Options are never requested and markers remain available',async()=>{const r=await run({rows:[stop(1)],optionError:true});assert.deepEqual(r.calls.options,[]);assert.ok(!('optionDetailsByStop' in r.props));assert.equal(r.props.markerIconsByStop[id(1)][0].id,'icon');assert.equal(r.props.groups[0].stops.length,1);});
test('Client displays markers and equipment without option details',()=>{const s=fs.readFileSync('src/app/mobile/route-overview/RouteOverviewClient.tsx','utf8');assert.ok(s.includes('icons={markerIconsByStop[stop.id]}'));assert.ok(!s.includes('optionDetailsByStop'));assert.ok(!s.includes('BookingOperationalOptionDetails'));assert.ok(s.includes('{stop.items_summary.trim()}'));});
