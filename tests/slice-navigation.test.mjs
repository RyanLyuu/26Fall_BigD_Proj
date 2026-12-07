import test from 'node:test';
import assert from 'node:assert/strict';
import {freshModule, fakeFetch, deferred, index, tile, native, json, eventually} from './helpers/startup.mjs';

const dayA='2026-10-02',dayB='2026-10-03';
const event=(id,date)=>({eventId:id,startTime:date,endTime:date,depthRange:[10,30],variables:['o2'],type:'低氧事件',coordinates:[120,25],areaKm2:10,representativeDepth:20});
const makeFrame=(date,depth)=>({...index.frames[0],date,depth,tiles:[{...tile,name:date+'-'+depth}]});
async function setup(t,slowDetail=false){
 const {useAnalysisStore:store}=await freshModule('src/store/useAnalysisStore.ts');
 const frames=[makeFrame(dayA,20),makeFrame(dayB,30)];
 const detail=deferred(),grid=deferred(),calls=[];
 fakeFetch(t,async url=>{
   calls.push(url);
   if(url.endsWith('events.json'))return json([event('A',dayA),event('B',dayB)]);
   if(url.endsWith('-native.json')){
     if(url.includes(dayB))await grid.promise;
     return json({...native,cells:[[120,25,2,[url.includes(dayA)?'A':'B'],1]]});
   }
   const id=url.endsWith('A.json')?'A':'B',date=id==='A'?dayA:dayB;
   if(id==='A'&&slowDetail)await detail.promise;
   return json({...event(id,date),timeline:[{date}],profiles:{[date]:[{depth:20,temperature:null,oxygen:170,ph:null}]}});
 });
 store.setState({sourceMode:'live',date:dayA,depth:20,index:{...index,frames}});
 return {store,detail,grid,calls};
}
test('date/depth navigation keeps the inspected event, even when absent from the new slice, until another event is selected',async t=>{
 const {store,grid,calls}=await setup(t);
 await store.getState().runAnalysis();
 const a=store.getState();
 store.getState().set({date:dayB,depth:30});
 assert.equal(store.getState().timeline,a.timeline);
 grid.resolve();
 await eventually(()=>!store.getState().isRunning);
 const b=store.getState();
 assert.deepEqual(b.events.map(e=>e.eventId),['B']);
 assert.equal(b.currentEvent,a.currentEvent);
 assert.equal(b.profiles,a.profiles);assert.equal(b.profileDate,dayA);
 assert.ok(!calls.some(url=>url.endsWith('/B.json')));
 const count=calls.length;
 store.getState().set({date:dayA,depth:20});
 assert.equal(store.getState().gridFrame,a.gridFrame,'warm slice published synchronously');
 assert.equal(calls.length,count);
 store.getState().set({date:dayB,depth:30});
 await store.getState().selectEvent(store.getState().events[0]);
 assert.equal(store.getState().profileDate,dayB);assert.equal(store.getState().currentEvent.eventId,'B');
});
test('a map switch does not cancel an in-flight event detail or change the profile date it resolves to',async t=>{
 const {store,grid,detail}=await setup(t,true);
 const first=store.getState().runAnalysis();
 await eventually(()=>store.getState().detailLoading);
 store.getState().set({date:dayB,depth:30});grid.resolve();
 await eventually(()=>!store.getState().isRunning);
 detail.resolve();await first;
 assert.equal(store.getState().currentEvent.eventId,'A');assert.equal(store.getState().profileDate,dayA);
 assert.equal(store.getState().profiles.length,1);
});
test('prefetch is promoted in flight; zero-count tiles are skipped; old indexes without counts still load',async t=>{
 const {createSliceLoader,nextSlice}=await freshModule('src/lib/analysisSlices.ts');
 const loader=createSliceLoader(),gate=deferred(),calls=[];
 const frames=['01','02','03'].map(n=>makeFrame('2026-10-'+n,20));
 const to=frames[2];to.tiles.push({...tile,name:'empty',object:'empty',anomalyCells:0});
 assert.equal(nextSlice(frames,frames[0],frames[1]),to);
 assert.equal(nextSlice(frames,frames[2],frames[1]),frames[0]);
 fakeFetch(t,async url=>{calls.push(url);await gate.promise;return json(url.endsWith('events.json')?[]:native);});
 const speculative=loader.read(index,to),foreground=loader.read(index,to);
 assert.equal(foreground,speculative);
 gate.resolve();const first=await foreground;
 assert.equal(calls.length,2);assert.ok(!calls.some(s=>s.includes('empty')));
 assert.equal(loader.read(index,to),first);
 await loader.read(index,{...to,date:'2026-10-04',anomalyCells:0});assert.equal(calls.length,2);
});
test('36-tile measured frame: revisiting the complete result needs zero additional requests',async t=>{
 const {createSliceLoader}=await freshModule('src/lib/analysisSlices.ts');
 const {values}=await import('./helpers/startup.mjs');
 const loader=createSliceLoader(),tiles=Array.from({length:36},(_,i)=>({...tile,object:i.toString(16).padStart(24,'0')}));
 const f={...index.frames[0],tiles,anomalyCells:36},idx={...index,mapValuesVersion:1};
 let requests=0;
 fakeFetch(t,async url=>{requests++;return json(url.endsWith('events.json')?[]:url.endsWith('values-v1.json')?values:native);});
 const cold=await loader.read(idx,f);assert.equal(requests,108);
 await loader.read(idx,{...f,date:dayB,anomalyCells:0});
 const warm=loader.read(idx,f);assert.equal(warm,cold);assert.equal(requests,108);
});
test('published surface takes one request and matches the legacy measured grid and catalogue',async t=>{
 const {createSliceLoader}=await freshModule('src/lib/analysisSlices.ts');
 const {values}=await import('./helpers/startup.mjs');
 const idx={...index,mapValuesVersion:1}, legacy=idx.frames[0], surface='f'.repeat(24);
 const e={...event('oxygen',native.time),detailUrl:'/api/analysis-objects/'+tile.object+'/oxygen.json'};
 const bundle={version:1,mode:'recent',date:native.time,depth:native.depth,memberships:[['oxygen']],events:[e],
   rows:[[...native.cells[0].slice(0,3),0,1,...values.cells[0].slice(2)]]};
 const calls=[];
 fakeFetch(t,async url=>{
   calls.push(url);
   if(url.includes('/surface/'))return json(bundle);
   return json(url.endsWith('events.json')?[e]:url.endsWith('values-v1.json')?values:native);
 });
 const packed=await createSliceLoader().read(idx,{...legacy,surface});
 assert.deepEqual(calls,['/api/analysis/surface/'+surface+'-surface-v1.json']);
 assert.deepEqual(packed,await createSliceLoader().read(idx,legacy));
 assert.equal(calls.length,4);
 // A partially published or stale bundle must never replace a valid date.
 bundle.rows[0][3]=99;
 const fallback=await createSliceLoader().read(idx,{...legacy,surface});
 assert.deepEqual(fallback,packed);
 assert.equal(calls.length,5,'the fallback can reuse the already loaded legacy objects');
});

test('compact map uses one request, keeps exact cells and projected strengths, and only reads measurements on demand',async t=>{
 const {createSliceLoader}=await freshModule('src/lib/analysisSlices.ts');
 const {getCellMeasurements}=await freshModule('src/lib/analysisApi.ts');
 const {selectEventFrame}=await freshModule('src/lib/eventSelection.ts');
 const {gridGeoJSON}=await freshModule('src/lib/oceanGrid.ts');
 const f={...index.frames[0],date:native.time,depth:native.depth,tiles:[{...tile,bounds:[100,130,20,30]}],anomalyCells:1,surfaceMap:'a'.repeat(24),surface:'b'.repeat(24)};
 const idx={...index,mapValuesVersion:1};
 const detailUrl=id=>'/api/analysis-objects/'+tile.object+'/'+id+'.json';
 const e={...event('oxygen',f.date),detailUrl:detailUrl('oxygen')};
 const combined={...e,eventId:'pair',variables:['thetao','o2'],detailUrl:detailUrl('pair')};
 const payload={version:2,mode:f.mode,date:f.date,depth:f.depth,longitudes:[120.125],latitudes:[25.125],memberships:[['pair','oxygen']],
   rows:[[0,0,3,0,1,1.5,null,2.25,null]],events:[combined,e]};
 const data={version:1,metric:'mean_positive_threshold_excess_std',time:f.date,depth:f.depth,
   cells:[[120.125,25.125,30,191,8,28,200,8.1,2,4,0.1,1.5]]};
 const calls=[];
 fakeFetch(t,async url=>{calls.push(url);return json(url.includes('/surface/')?payload:data);});
 const {frame,events}=await createSliceLoader().read(idx,f);
 const hit=frame.cells[0];
 assert.deepEqual([hit.longitude,hit.latitude,hit.eventIds,hit.affectedFraction],[120.125,25.125,['pair','oxygen'],1]);
 assert.equal(hit.measurements,undefined);
 assert.equal(gridGeoJSON(frame).features[0].properties.intensity,1.5);
 const projected=selectEventFrame(frame,events,['o2']);
 assert.deepEqual(projected.frame.cells[0].eventIds,['oxygen']);
 assert.equal(gridGeoJSON(projected.frame).features[0].properties.intensity,2.25);
 assert.deepEqual(calls,['/api/analysis/surface/'+f.surfaceMap+'-surface-v2.json']);
 const measured=await getCellMeasurements(f,hit);
 assert.deepEqual(measured.values,[30,191,8]);
 assert.deepEqual(measured.thresholds,[28,200,8.1]);
 assert.deepEqual(await getCellMeasurements(f,hit),measured);
 assert.equal(calls.length,2);
});

test('unavailable compact map falls back to the old bundle without reading any sidecar',async t=>{
 const {createSliceLoader}=await freshModule('src/lib/analysisSlices.ts');
 const {values}=await import('./helpers/startup.mjs');
 const f={...index.frames[0],surfaceMap:'a'.repeat(24),surface:'b'.repeat(24)};
 const calls=[];
 fakeFetch(t,async url=>{
   calls.push(url);
   if(url.endsWith('-v2.json'))return new Response(null,{status:404});
   return json({version:1,mode:f.mode,date:f.date,depth:f.depth,memberships:[['oxygen']],events:[],
     rows:[[120.125,25.125,2,0,1,...values.cells[0].slice(2)]]});
 });
 const {frame}=await createSliceLoader().read({...index,mapValuesVersion:1},f);
 assert.equal(frame.cells[0].measurements.intensity,3);
 assert.equal(frame.measurementFrame,undefined);
 assert.deepEqual(calls,[`/api/analysis/surface/${f.surfaceMap}-surface-v2.json`,`/api/analysis/surface/${f.surface}-surface-v1.json`]);
});
