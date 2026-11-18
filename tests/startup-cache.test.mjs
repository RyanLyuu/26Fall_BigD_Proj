import assert from 'node:assert/strict';
import test from 'node:test';
import {freshModule, deferred, eventually, json, fakeFetch, tile, native, values, index, route} from './helpers/startup.mjs';

test('4: returning to a validated tile reuses geometry and measurements without fetch', async t => {
  const {getCells} = await freshModule('src/lib/analysisApi.ts');
  const calls = [];
  fakeFetch(t, async url => { calls.push(url); return json(route(url)); });
  const first = await getCells([tile], undefined, 1);
  const count = calls.length;
  const second = await getCells([tile], undefined, 1);
  assert.deepEqual(second, first);
  assert.equal(calls.length, count, 'Validated tile should be served from application memory');
});

test('4: tile cache separates object generation, date/depth name and values schema', async t => {
  const {getCells} = await freshModule('src/lib/analysisApi.ts');
  let calls = 0;
  fakeFetch(t, async url => { calls++; return json(route(url)); });
  const plain = await getCells([tile]);
  assert.equal(plain[0].measurements, undefined);
  const measured = await getCells([tile], undefined, 1);
  assert.equal(measured[0].measurements.intensity, 3);
  assert.equal(plain[0].measurements, undefined, 'Upgrading a tile must not mutate prior readers');
  for (const different of [{...tile,object:'c'.repeat(24)}, {...tile,name:'2026-10-03-20'}, {...tile,name:'2026-10-02-10'}]) {
    const before = calls;
    await getCells([different], undefined, 1);
    assert.ok(calls > before, 'Different version/date/depth must not reuse a complete tile');
  }
});

test('4: malformed values are rejected and do not poison a later successful retry', async t => {
  const {getCells} = await freshModule('src/lib/analysisApi.ts');
  let valid = false, valueRequests = 0;
  fakeFetch(t, async url => {
    if (!url.endsWith('-values-v1.json')) return json(native);
    valueRequests++;
    const corrupted = structuredClone(values); corrupted.cells[0][0] += .25;
    return json(valid ? values : corrupted);
  });
  await assert.rejects(getCells([tile], undefined, 1), /校验|不一致/);
  valid = true;
  assert.equal((await getCells([tile], undefined, 1))[0].measurements.intensity, 3);
  assert.equal(valueRequests, 2, 'Rejected values must be downloaded again');
});

test('4: metadata revalidates while immutable object downloads allow browser HTTP cache reuse', async t => {
  const {getJSON, objectURL} = await freshModule('src/lib/analysisApi.ts');
  const calls = [];
  fakeFetch(t, async (url, options) => { calls.push({url,options}); return json({}); });
  await getJSON('/api/analysis/latest.json');
  await getJSON(objectURL(tile,'events'));
  assert.ok(['no-cache','no-store'].includes(calls[0].options.cache));
  assert.ok([undefined,'default','force-cache'].includes(calls[1].options.cache),
    'Immutable versioned data must not force a revalidation on every download');
});

test('4: a partially loaded replacement leaves the previous complete frame intact', async t => {
  const {useAnalysisStore:store} = await freshModule('src/store/useAnalysisStore.ts');
  const newDate = '2026-10-03', secondTile = {...tile,name:`${newDate}-20`};
  const nextIndex = {...index,frames:[...index.frames,{...index.frames[0],date:newDate,tiles:[secondTile]}]};
  let failNew = false;
  fakeFetch(t, async url => failNew && url.includes(secondTile.name)
    ? new Response('unavailable',{status:503}) : json(route(url)));
  await store.getState().refresh();
  const before = store.getState().gridFrame;
  store.setState({index:nextIndex,date:newDate});
  failNew = true;
  await store.getState().runAnalysis();
  assert.deepEqual(store.getState().gridFrame, before);
  assert.equal(store.getState().retryFrame, true);
  assert.equal(store.getState().isRunning, false);
});

test('4: a late old slice cannot overwrite a newer date selection, even if abort is ignored', async t => {
  const {useAnalysisStore:store} = await freshModule('src/store/useAnalysisStore.ts');
  const oldResponse = deferred(), newDate = '2026-10-03'; let oldStarted = false;
  const newTile = {...tile,name:`${newDate}-20`};
  fakeFetch(t, async url => {
    if (url.endsWith(`${tile.name}-native.json`)) {oldStarted=true; return oldResponse.promise;}
    return json(url.endsWith(`${newTile.name}-native.json`) ? {...native,time:newDate} : route(url));
  });
  store.setState({index:{...index,frames:[...index.frames,{...index.frames[0],date:newDate,tiles:[newTile]}]},
    sourceMode:'live',date:native.time});
  const oldTask = store.getState().runAnalysis();
  try {
    await eventually(() => oldStarted, 'Old frame request must be in flight');
    store.setState({date:newDate});
    await store.getState().runAnalysis();
    assert.equal(store.getState().gridFrame.time,newDate);
    oldResponse.resolve(json(native)); await oldTask;
    assert.equal(store.getState().gridFrame.time,newDate);
    assert.equal(store.getState().date,newDate);
  } finally {oldResponse.resolve(json(native)); await oldTask;}
});

test('4: an index restored while the latest pointer is pending avoids a second full index download',async t=>{
  const {getIndex}=await freshModule('src/lib/analysisApi.ts');
  const gate=deferred();let restored,requests=0;
  fakeFetch(t,async url=>{requests++;await gate.promise;return json(route(url));});
  const task=getIndex(undefined,()=>restored);
  restored=index;gate.resolve();
  assert.deepEqual(await task,index);assert.equal(requests,1);
});

test('4: memory cache evicts older entries by byte budget and refreshes recency on read',async()=>{
  const {MemoryCache}=await freshModule('src/lib/analysisRequests.ts');
  const cache=new MemoryCache(100,3);
  cache.set('a',1,40);cache.set('b',2,40);assert.equal(cache.get('a'),1);
  cache.set('c',3,40);assert.equal(cache.get('b'),undefined);
  assert.equal(cache.get('a'),1);assert.equal(cache.get('c'),3);
  cache.set('large',4,101);assert.equal(cache.get('large'),undefined);
});
