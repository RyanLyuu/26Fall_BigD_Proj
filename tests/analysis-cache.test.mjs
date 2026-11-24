import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';

const bundle=await build({entryPoints:['src/store/useAnalysisStore.ts'],bundle:true,write:false,platform:'node',format:'esm'});
const {useAnalysisStore:store}=await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const revision='a'.repeat(24), object='b'.repeat(24);
let fail=false, statusFails=false, cellsFail=false;
const requested=[];
const event={eventId:'real-event',variables:['thetao','o2','ph'],type:'三要素复合事件',startTime:'2026-10-01',endTime:'2026-10-04',durationDays:4,depthRange:[1,50],areaKm2:1000,temperaturePeak:30,oxygenMinimum:170,phMinimum:7.9,dataSources:['CMEMS'],confidence:'provisional',coordinates:[120,25],summary:'真实数据缓存测试'};
let catalogue=[event];
let nativeEventIds=[event.eventId];
const tile={tile:'y000-x000',bounds:[120,121,25,26],object,name:'2026-10-02-20'};
const frame=(date,depth)=>({mode:'recent',date,depth,knownCells:50,anomalyCells:10,forecast:false,tiles:[{...tile,name:`${date}-${depth}`} ]});
let index={schema:1,revision,gridStage:'ocetrac_processed_events',generatedAt:'2026-10-04T00:00:00Z',nativeResolution:.25,depths:[10,20],frames:[frame('2026-10-02',20),frame('2026-10-02',10),frame('2026-10-03',20),frame('2026-10-03',10)],limitations:['分片追踪']};
globalThis.fetch=async(url)=>{
  requested.push(url);
  if(fail)return new Response('unavailable',{status:503});
  if(statusFails&&url==='/api/analysis/status.json')return new Response('unavailable',{status:503});
  if(cellsFail&&url.endsWith('-native.json'))return new Response('unavailable',{status:503});
  let result;
  if(url==='/api/analysis/status.json')result={status:'complete',phase:'published'};
  else if(url==='/api/analysis/latest.json')result={revision:index.revision,index:`generations/${index.revision}.json`};
  else if(url.startsWith('/api/analysis/generations/'))result=index;
  else if(url.endsWith('/events.json'))result=catalogue;
  else if(url.endsWith('/real-event.json'))result={...event,timeline:[{date:'2026-10-02',temperature:29,oxygen:180,ph:7.9},{date:'2026-10-03',temperature:30,oxygen:170,ph:7.8}],profiles:{'2026-10-02':[{depth:10,temperature:29,oxygen:180,ph:7.9}], '2026-10-03':[{depth:10,temperature:30,oxygen:170,ph:7.8}]}};
  else result={gridStage:'ocetrac_processed_events',cells:[[120.125,25.125,7,nativeEventIds,1]]};
  return new Response(JSON.stringify(result),{headers:{'content-type':'application/json'}});
};
async function settle(){
  for(let i=0;i<100;i++){
    await new Promise(resolve=>setTimeout(resolve,2));
    if(!store.getState().isRunning&&!store.getState().detailLoading)return;
  }
  throw new Error('State did not settle');
}

test('no cache failure silently becomes a successful mock analysis',async()=>{
  fail=true;
  await store.getState().refresh();
  assert.equal(store.getState().sourceMode,'unavailable');
  assert.equal(store.getState().currentEvent,null);
  assert.equal(store.getState().gridFrame.cells.length,0);
  assert.match(store.getState().notice,/读取失败.*503/);
  assert.ok(!store.getState().notice.includes('尚未发布'));
  fail=false;
});
test('server cache synchronizes grid, selection, timeline and profile',async()=>{
  await store.getState().refresh();
  const s=store.getState();
  assert.equal(s.sourceMode,'live');
  assert.equal(s.date,'2026-10-03');
  assert.equal(s.currentEvent.eventId,event.eventId);
  assert.equal(s.gridFrame.time,s.date);
  assert.equal(s.timeline[0].temperature,29);
  assert.equal(s.profiles[0].temperature,30);
  assert.equal(s.gridFrame.nativeResolution,.25);
});
test('time and depth changes read corresponding cached frames',async()=>{
  store.getState().set({date:'2026-10-02',depth:10});
  await settle();
  const s=store.getState();
  assert.equal(s.gridFrame.time,'2026-10-02');
  assert.equal(s.depth,10);
  assert.equal(s.profiles[0].temperature,30); // The inspected event keeps its profile date.
  assert.equal(s.profileDate,'2026-10-03');
  assert.equal(s.currentEvent.eventId,event.eventId);
});
test('event choices require occupied cells in the current time and depth slice',async()=>{
  catalogue=[event,{...event,eventId:'absent-from-current-slice',areaKm2:100000}];
  const previousIndex=index;
  // A new object also invalidates the cached per-object catalogue.
  index={...index,revision:'f'.repeat(24),frames:index.frames.map(frame=>({...frame,tiles:frame.tiles.map(tile=>({...tile,object:'f'.repeat(24)}))}))};
  try {
    await store.getState().refresh();
    assert.deepEqual(store.getState().events.map(event=>event.eventId),['real-event']);
    assert.equal(store.getState().currentEvent.eventId,'real-event');
  } finally {
    catalogue=[event];
    index=previousIndex;
  }
});
test('factor selections map to single, pair and triple events; all is an exclusive global selection',()=>{
  const previous=store.getState();
  const combinations=['thetao','o2','ph','thetao_o2','thetao_ph','o2_ph','thetao_o2_ph'];
  const events=combinations.map((combination,i)=>({...event,eventId:`choice-${i}`,variables:combination.split('_'),detailUrl:undefined}));
  const cells=events.map((event,i)=>({longitude:120+i*.25,latitude:25,combination:combinations[i],eventIds:[event.eventId,'choice-0','choice-1','choice-2'],affectedFraction:1,valid:true}));
  store.setState({sourceMode:'live',frameEvents:events,events,currentEvent:events[6],gridFrame:{...previous.gridFrame,cells},baseGridFrame:{...previous.gridFrame,cells},isRunning:false,detailLoading:false});
  const count=requested.length;
  try {
    store.getState().setEventFactors(['o2']);
    assert.deepEqual(store.getState().events.map(event=>event.eventId),['choice-1']);
    for(const [variables,id,combination] of [
      [['thetao','o2'],'choice-3','thetao_o2'],
      [['thetao','ph'],'choice-4','thetao_ph'],
      [['o2','ph'],'choice-5','o2_ph'],
    ]) {
      store.getState().setEventFactors(variables);
      assert.deepEqual(store.getState().selectedLayers,[combination]);
      assert.deepEqual(store.getState().events.map(event=>event.eventId),[id]);
      assert.equal(store.getState().currentEvent.eventId,id);
    }
    store.getState().setEventFactors(['thetao','o2','ph']);
    assert.deepEqual(store.getState().events.map(event=>event.eventId),['choice-6']);
    store.getState().setEventFactors(['all','thetao']);
    assert.equal(store.getState().selectedLayers.length,7);
    assert.equal(store.getState().events.length,7);
    store.getState().setEventFactors([]);
    assert.equal(store.getState().events.length,0);
    assert.equal(store.getState().currentEvent,null);
    assert.equal(store.getState().timeline.length,0);
    assert.equal(store.getState().profiles.length,0);
    assert.equal(requested.length,count);
    store.getState().setEventFactors(['all']);
    assert.equal(store.getState().events.length,7);
  } finally {store.setState(previous);}
});
test('selected event categories survive loading another date and depth',async()=>{
  const previous=store.getState().selectedLayers;
  try {
    store.getState().setSelectedLayers(['thetao_o2_ph']);
    store.getState().set({date:'2026-10-03',depth:20});
    await settle();
    assert.deepEqual(store.getState().selectedLayers,['thetao_o2_ph']);
    assert.equal(store.getState().gridFrame.time,'2026-10-03');
    assert.equal(store.getState().currentEvent.eventId,event.eventId);
  } finally {
    store.getState().setSelectedLayers(previous);
    store.getState().set({date:'2026-10-02',depth:10});
    await settle();
  }
});
test('switching from a compound overview to a single event keeps its occupied cells and selects the single-event summary',()=>{
  const previous=store.getState();
  const oxygen={...event,eventId:'single-oxygen',variables:['o2'],type:'低氧事件',detailUrl:undefined};
  const triple={...event,detailUrl:undefined};
  const cells=[{longitude:120.125,latitude:25.125,combination:'thetao_o2_ph',eventIds:[triple.eventId,oxygen.eventId],affectedFraction:1,valid:true}];
  const baseGridFrame={...previous.baseGridFrame,cells};
  store.setState({baseGridFrame,gridFrame:baseGridFrame,frameEvents:[triple,oxygen],events:[triple,oxygen],currentEvent:triple,isRunning:false,detailLoading:false});
  try {
    store.getState().setEventFactors(['o2']);
    const s=store.getState();
    assert.equal(s.gridFrame.cells.length,1);
    assert.equal(s.gridFrame.cells[0].combination,'o2');
    assert.deepEqual(s.gridFrame.cells[0].eventIds,['single-oxygen']);
    assert.equal(s.currentEvent.eventId,'single-oxygen');
    assert.equal(s.currentEvent.type,'低氧事件');
    store.getState().setEventFactors(['all']);
    assert.equal(store.getState().gridFrame.cells[0].combination,'thetao_o2_ph');
    assert.deepEqual(store.getState().gridFrame.cells[0].eventIds,[triple.eventId,oxygen.eventId]);
  } finally {store.setState(previous);}
});
test('advanced event-type selection also retains compound cells belonging to that single event',async()=>{
  const previous=store.getState();
  const oxygen={...event,eventId:'advanced-single-oxygen',variables:['o2'],type:'低氧事件',detailUrl:undefined};
  catalogue=[event,oxygen];
  nativeEventIds=[event.eventId,oxygen.eventId];
  const testIndex={...index,frames:index.frames.map(frame=>({...frame,tiles:frame.tiles.map(tile=>({...tile,object:'1'.repeat(24)}))}))};
  store.setState({index:testIndex,eventType:'低氧事件',variable:'全部变量',selectedLayers:['thetao','o2','ph','thetao_o2','thetao_ph','o2_ph','thetao_o2_ph']});
  try {
    await store.getState().runAnalysis();
    const s=store.getState();
    assert.equal(s.gridFrame.cells.length,1);
    assert.equal(s.gridFrame.cells[0].combination,'o2');
    assert.deepEqual(s.gridFrame.cells[0].eventIds,[oxygen.eventId]);
    assert.equal(s.currentEvent.eventId,oxygen.eventId);
    store.getState().setEventFactors(['o2']);
    assert.equal(store.getState().gridFrame.cells.length,1);
  } finally {
    catalogue=[event];
    nativeEventIds=[event.eventId];
    store.setState(previous);
  }
});
test('all zoom levels use native cells without a coarse-grid fallback',async()=>{
  assert.equal(store.getState().gridFrame.resolutionDegrees,.25);
  assert.equal(store.getState().currentEvent.eventId,event.eventId);
  assert.equal(store.getState().loadViewport,undefined);
  assert.ok(requested.some(url=>url.endsWith('-native.json')));
  assert.ok(!requested.some(url=>url.endsWith('-overview.json')));
});
test('new version refresh preserves a selected supported date and event',async()=>{
  index={...index,revision:'c'.repeat(24)};
  await store.getState().refresh();
  assert.equal(store.getState().index.revision,index.revision);
  assert.equal(store.getState().date,'2026-10-02');
  assert.equal(store.getState().currentEvent.eventId,event.eventId);
});
test('unchanged version polls only small metadata, not the full global index',async()=>{
  requested.length=0;
  await store.getState().refresh();
  assert.ok(requested.includes('/api/analysis/latest.json'));
  assert.ok(!requested.some(url=>url.startsWith('/api/analysis/generations/')));
  assert.equal(store.getState().currentEvent.eventId,event.eventId);
});
test('server failure retains last complete result and surfaces error',async()=>{
  const previous=store.getState().gridFrame;
  fail=true;
  await store.getState().refresh();
  assert.equal(store.getState().sourceMode,'live');
  assert.equal(store.getState().gridFrame,previous);
  assert.ok(store.getState().error.includes('503'));
  fail=false;
});
test('optional update status failure does not block published result data',async()=>{
  index={...index,revision:'d'.repeat(24)};
  statusFails=true;
  try {
    await store.getState().refresh();
    const s=store.getState();
    assert.equal(s.sourceMode,'live');
    assert.equal(s.index.revision,index.revision);
    assert.equal(s.currentEvent.eventId,event.eventId);
    assert.equal(s.error,null);
  } finally {statusFails=false;}
});
test('a failed frame retries on the next poll even when the index revision is unchanged',async()=>{
  index={...index,revision:'e'.repeat(24),frames:index.frames.map(frame=>({...frame,tiles:frame.tiles.map(tile=>({...tile,object:'e'.repeat(24)}))}))};
  const previous=store.getState().gridFrame;
  cellsFail=true;
  try {
    await store.getState().refresh();
    assert.equal(store.getState().gridFrame,previous);
    assert.equal(store.getState().retryFrame,true);
    assert.ok(store.getState().error.includes('503'));
  } finally {cellsFail=false;}
  requested.length=0;
  await store.getState().refresh();
  const s=store.getState();
  assert.equal(s.index.revision,index.revision);
  assert.equal(s.retryFrame,false);
  assert.equal(s.error,null);
  assert.equal(s.currentEvent.eventId,event.eventId);
  assert.ok(s.timeline.length>0&&s.profiles.length>0);
  assert.ok(requested.some(url=>url.endsWith('-native.json')));
});
test('mock is opt-in and clearly marked',()=>{
  store.getState().useDemo();
  assert.equal(store.getState().sourceMode,'demo');
  assert.equal(store.getState().gridFrame.source,'demo');
  assert.ok(store.getState().notice.includes('合成演示'));
});
test('native grid loads every partition with at most four concurrent requests',async()=>{
  const apiBundle=await build({entryPoints:['src/lib/analysisApi.ts'],bundle:true,write:false,platform:'node',format:'esm'});
  const {getCells}=await import(`data:text/javascript;base64,${Buffer.from(apiBundle.outputFiles[0].text).toString('base64')}`);
  const originalFetch=globalThis.fetch;
  let active=0, maximum=0;
  const urls=[];
  globalThis.fetch=async url=>{
    urls.push(url); maximum=Math.max(maximum,++active);
    await new Promise(resolve=>setTimeout(resolve,2));
    --active;
    return new Response(JSON.stringify({gridStage:'ocetrac_processed_events',cells:[[120.125,25.125,7,['real-event','inclusive-heat-event'],1]]}),{headers:{'content-type':'application/json'}});
  };
  try {
    const partitions=Array.from({length:36},(_,i)=>({...tile,tile:`partition-${i}`,name:`frame-${i}`}));
    const cells=await getCells(partitions);
    assert.equal(cells.length,36);
    assert.deepEqual(cells[0].eventIds,['real-event','inclusive-heat-event']);
    assert.equal(urls.length,36);
    assert.equal(maximum,4);
    assert.ok(urls.every(url=>url.endsWith('-native.json')));
    const controller=new AbortController();controller.abort();
    await assert.rejects(getCells(partitions,controller.signal),{name:'AbortError'});
    assert.equal(urls.length,36);
  } finally { globalThis.fetch=originalFetch; }
});
test('raw exceedance caches and cells without event memberships are rejected',async()=>{
  const apiBundle=await build({entryPoints:['src/lib/analysisApi.ts'],bundle:true,write:false,platform:'node',format:'esm'});
  const {getCells}=await import(`data:text/javascript;base64,${Buffer.from(apiBundle.outputFiles[0].text).toString('base64')}`);
  const originalFetch=globalThis.fetch;
  try {
    for(const payload of [
      {cells:[[120.125,25.125,7,['real-event'],1]]},
      {gridStage:'ocetrac_processed_events',cells:[[120.125,25.125,7,[],1]]},
      {gridStage:'ocetrac_processed_events',cells:[[120.125,25.125,7,null,1]]},
    ]){
      globalThis.fetch=async()=>new Response(JSON.stringify(payload),{headers:{'content-type':'application/json'}});
      await assert.rejects(getCells([tile]),/空间缓存未通过/);
    }
  } finally {globalThis.fetch=originalFetch;}
});
test('measured sidecars are coordinate-aligned, finite and mandatory for value-enabled indices',async()=>{
  const apiBundle=await build({entryPoints:['src/lib/analysisApi.ts'],bundle:true,write:false,platform:'node',format:'esm'});
  const {getCells}=await import(`data:text/javascript;base64,${Buffer.from(apiBundle.outputFiles[0].text).toString('base64')}`);
  const originalFetch=globalThis.fetch;
  let row=[120.125,25.125,30,180,7.9,29,200,8,1,10,.1,1.333333];
  let fail=false;
  globalThis.fetch=async url=>{
    const values=url.endsWith('-values-v1.json');
    if(values&&fail)return new Response('missing',{status:404});
    return new Response(JSON.stringify(values?{version:1,metric:'mean_positive_threshold_excess_std',cells:[row]}:{gridStage:'ocetrac_processed_events',cells:[[120.125,25.125,7,['real-event'],1]]}),{headers:{'content-type':'application/json'}});
  };
  try{
    const [cell]=await getCells([tile],undefined,1);
    assert.equal(cell.affectedFraction,1);
    assert.equal(cell.measurements.intensity,1.333333);
    assert.deepEqual(cell.measurements.values,[30,180,7.9]);
    row=[...row];row[0]=120.375;
    await assert.rejects(getCells([{...tile,object:'1'.repeat(24)}],undefined,1),/数值缓存未通过/);
    fail=true;
    await assert.rejects(getCells([{...tile,object:'2'.repeat(24)}],undefined,1),/404/);
  } finally{globalThis.fetch=originalFetch;}
});
test('event rendering has no zoom-limited visibility or viewport precision switch',async()=>{
  const source=await readFile('src/components/OceanMap.tsx','utf8');
  const layer=source.match(/\{ id: 'event-cells',[\s\S]*?\n            \} \},/)[0];
  assert.ok(!/minzoom|maxzoom/.test(layer));
  assert.ok(!source.includes('loadViewport'));
});
