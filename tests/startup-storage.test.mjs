import assert from 'node:assert/strict';
import test from 'node:test';
import {IDBFactory} from 'fake-indexeddb';
import {build} from 'esbuild';
import {freshModule, fakeFetch, json, route, deferred, eventually, index, native} from './helpers/startup.mjs';

function database(t) {
  const original=globalThis.indexedDB;
  globalThis.indexedDB=new IDBFactory();
  t.after(()=>{globalThis.indexedDB=original;});
}
const snapshot=()=>({schema:1,index,complete:true,date:native.time,depth:20,timeMode:'recent',events:[],
  frame:{source:'analysis',time:native.time,resolutionDegrees:.25,depthRange:[19.5,20.5],cells:[
    {longitude:120.125,latitude:25.125,combination:'o2',eventIds:['oxygen'],affectedFraction:1,valid:true},
  ]}});

test('4 integration: IndexedDB transactions persist across storage instances and clone their values',async t=>{
  database(t);
  const {createAnalysisStorage}=await freshModule('src/lib/analysisStorage.ts');
  const first=createAnalysisStorage(),second=createAnalysisStorage();
  const value={nested:[1,2]};await first.set('example',value,128);value.nested[0]=9;
  const loaded=await second.get('example');assert.deepEqual(loaded,{nested:[1,2]});
  loaded.nested.push(3);assert.deepEqual(await first.get('example'),{nested:[1,2]});
});

test('4 integration: storage evicts least recently used entries within the byte budget',async t=>{
  database(t);
  const {createAnalysisStorage}=await freshModule('src/lib/analysisStorage.ts');
  const disk=createAnalysisStorage(),weight=100*1024*1024;
  const now=Date.now;let clock=1;Date.now=()=>clock++;
  t.after(()=>{Date.now=now;});
  await disk.set('a',{value:'a'},weight);await disk.set('b',{value:'b'},weight);
  await disk.get('a');await disk.set('c',{value:'c'},weight);
  assert.equal(await disk.get('b'),undefined);
  assert.deepEqual(await disk.get('a'),{value:'a'});assert.deepEqual(await disk.get('c'),{value:'c'});
});

test('4 integration: aborted non-cloneable writes leave the preceding record intact',async t=>{
  database(t);
  const {createAnalysisStorage}=await freshModule('src/lib/analysisStorage.ts');
  const disk=createAnalysisStorage();await disk.set('snapshot',{valid:true});
  await assert.rejects(disk.set('snapshot',{bad:()=>{}}));
  assert.deepEqual(await disk.get('snapshot'),{valid:true});
});

test('4 integration: a fresh store restores the last complete frame while metadata is still pending',async t=>{
  database(t);
  const {analysisStorage}=await freshModule('src/lib/analysisStorage.ts');
  await analysisStorage.set('last-complete-v1',snapshot());
  const {useAnalysisStore:store}=await freshModule('src/store/useAnalysisStore.ts');
  const gate=deferred();
  fakeFetch(t,async url=>{if(url.endsWith('latest.json'))await gate.promise;return json(route(url));});
  const task=store.getState().refresh();
  try {
    await eventually(()=>store.getState().gridFrame.cells.length===1,'Persisted frame should display before network metadata');
    assert.equal(store.getState().gridFrame.time,native.time);assert.equal(store.getState().sourceMode,'live');
  } finally {gate.resolve();await task;}
});

async function storeWithCache() {
  const result=await build({stdin:{contents:"export {useAnalysisStore} from './src/store/useAnalysisStore'; export {snapshotCache} from './src/lib/analysisSnapshotCache';",resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,platform:'node',format:'esm'});
  return import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].text).toString('base64')+'#'+Math.random());
}

test('4 integration: delayed disk restore cannot overwrite a completed network publication',async t=>{
  const {useAnalysisStore:store,snapshotCache}=await storeWithCache();
  const gate=deferred(),stale=snapshot();stale.frame.cells[0].longitude=100.125;
  snapshotCache.load=()=>gate.promise;
  fakeFetch(t,async url=>json(route(url)));
  try {
    await store.getState().refresh();
    assert.equal(store.getState().gridFrame.cells[0].longitude,120.125);
    gate.resolve(stale);await new Promise(resolve=>setImmediate(resolve));
    assert.equal(store.getState().gridFrame.cells[0].longitude,120.125);
  } finally {gate.resolve(stale);}
});

test('a saved deep map cannot flash or prevent loading the published surface for that date',async t=>{
  const {useAnalysisStore:store,snapshotCache}=await storeWithCache();
  const stale=snapshot(), surface={...index.frames[0],depth:1,anomalyCells:0,tiles:[]};
  stale.index={...index,frames:[...index.frames,surface]};
  snapshotCache.load=async()=>stale;
  const gate=deferred(),depths=[];
  store.subscribe(s=>{if(s.gridFrame.time)depths.push(s.depth);});
  fakeFetch(t,async url=>{
    if(url.endsWith('/latest.json'))await gate.promise;
    return json(url.includes('/generations/')?stale.index:route(url));
  });
  const task=store.getState().refresh();
  await new Promise(resolve=>setImmediate(resolve));
  gate.resolve();await task;
  assert.deepEqual([...new Set(depths)],[1]);
  assert.equal(store.getState().gridFrame.cells.length,0);
});

test('4 integration: user date selection wins over a pending snapshot restore',async t=>{
  const {useAnalysisStore:store,snapshotCache}=await storeWithCache();
  const disk=deferred(),network=deferred(),date='2026-10-03';
  snapshotCache.load=()=>disk.promise;
  const next={...index,frames:[...index.frames,{...index.frames[0],date,tiles:[{...index.frames[0].tiles[0],name:`${date}-20`}]}]};
  fakeFetch(t,async url=>{
    if(url.endsWith('/latest.json'))await network.promise;
    return json(url.includes('/generations/')?next:route(url));
  });
  const task=store.getState().refresh();
  try {
    store.getState().set({date});disk.resolve(snapshot());await new Promise(resolve=>setImmediate(resolve));
    assert.equal(store.getState().date,date);
    assert.equal(store.getState().gridFrame.time,null,'Old snapshot should not flash after explicit date choice');
    network.resolve();await task;assert.equal(store.getState().gridFrame.time,date);
  } finally {network.resolve();disk.resolve(snapshot());await task;}
});

test('4 integration: a fresh API module reuses validated native and value data from IndexedDB',async t=>{
  database(t);
  const {tile}=await import('./helpers/startup.mjs');
  let requests=0;
  fakeFetch(t,async url=>{requests++;return json(route(url));});
  const first=await freshModule('src/lib/analysisApi.ts');
  const cells=await first.getCells([tile],undefined,1);
  const {analysisStorage}=await freshModule('src/lib/analysisStorage.ts');
  const saved=await analysisStorage.get(`tile-v1:${tile.object}:${tile.name}:values-1`);
  assert.ok(saved,'Validated data should be committed to disk');
  const second=await freshModule('src/lib/analysisApi.ts'),count=requests;
  assert.deepEqual(await second.getCells([tile],undefined,1),cells);
  assert.equal(requests,count,'Refreshing the module must not download the persisted tile again');
});
