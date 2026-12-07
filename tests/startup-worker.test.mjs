import assert from 'node:assert/strict';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { build } from 'esbuild';
import {freshModule, turn, eventually} from './helpers/startup.mjs';
import {requirePlannedModule, requirePlannedFile} from './helpers/planned-module.mjs';

const cell = {longitude:122.125,latitude:27.125,combination:'o2',eventIds:['oxygen'],affectedFraction:.75,valid:true,
  measurements:{values:[30,170,7.9],thresholds:[29,200,8],referenceStd:[1,10,.1],intensity:3}};
const frame = () => ({source:'analysis',time:'2026-10-02',resolutionDegrees:.25,depthRange:[19.5,20.5],
  colorMetric:'standardizedThresholdExcess',cells:[structuredClone(cell),{...structuredClone(cell),longitude:122.375},
    {...structuredClone(cell),longitude:180}]});
const empty = {type:'FeatureCollection',features:[]};

// The fake only transports messages; it does not implement geometry, scheduling or stale-result logic.
class Transport {
  messages = []; listeners = new Map(); terminated = false;
  postMessage(message) {this.messages.push(structuredClone(message));}
  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) ?? new Set(); listeners.add(listener); this.listeners.set(type,listeners);
  }
  removeEventListener(type, listener) {this.listeners.get(type)?.delete(listener);}
  reply(data) {
    const event = {data:structuredClone(data)};
    this.onmessage?.(event);
    for (const listener of this.listeners.get('message') ?? []) listener(event);
  }
  terminate() {this.terminated=true;}
}
async function clientHarness(t) {
  const {createGridWorkerClient} = await requirePlannedModule('src/lib/gridWorkerClient.ts');
  const worker = new Transport(), frames = [], hovers = [], errors = [];
  const client = createGridWorkerClient(worker, {
    onFrame:message => frames.push(message), onHover:message => hovers.push(message), onError:error => errors.push(error),
  });
  t.after(() => client.dispose());
  return {client,worker,frames,hovers,errors};
}

// Proposed worker protocol: prepare(jobId,frame)->prepared(jobId,geojson),
// hit(jobId,requestId,longitude,latitude,layers)->hit(...,cell),
// boundary(jobId,requestId,eventId)->boundary(...,geojson).
test('6: real worker preserves native coverage, dateline hits, measurements and event outlines', {timeout:10000}, async t => {
  const path = 'src/workers/oceanGrid.worker.ts';
  await requirePlannedFile(path);
  const result = await build({entryPoints:[path],bundle:true,write:false,platform:'browser',format:'esm'});
  const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
  // Adapt the browser message port to a real Node worker thread; computations run off this thread.
  const worker = new Worker(`
    const {parentPort} = require('node:worker_threads');
    const listeners = new Set();
    globalThis.self = {
      postMessage: data => parentPort.postMessage(data),
      addEventListener: (type, fn) => {if(type==='message') listeners.add(fn);},
      removeEventListener: (type, fn) => listeners.delete(fn),
    };
    parentPort.on('message', data => {
      self.onmessage?.({data});
      for(const fn of listeners) fn({data});
    });
    import(${JSON.stringify(url)}).then(() => parentPort.postMessage({type:'test-ready'}));
  `,{eval:true});
  t.after(() => worker.terminate());
  const [ready] = await once(worker,'message'); assert.equal(ready.type,'test-ready');
  async function request(message) {
    const response = once(worker,'message'); worker.postMessage(message); return (await response)[0];
  }
  const reference = await freshModule('src/lib/oceanGrid.ts');
  const input = frame();
  const prepared = await request({type:'prepare',jobId:1,frame:input});
  assert.equal(prepared.type,'prepared'); assert.equal(prepared.jobId,1);
  assert.deepEqual(prepared.geojson,reference.gridMapGeoJSON(input));
  for (const [requestId,longitude,latitude,layers] of [[1,122.1,27.1,['o2']],[2,-179.95,27.125,['o2']],[3,122.1,27.1,['thetao']]]) {
    const hit = await request({type:'hit',jobId:1,requestId,longitude,latitude,layers});
    assert.equal(hit.type,'hit'); assert.equal(hit.jobId,1); assert.equal(hit.requestId,requestId);
    assert.deepEqual(hit.cell ?? undefined,reference.gridCellLookup(input)(longitude,latitude,layers));
  }
  const boundary = await request({type:'boundary',jobId:1,requestId:4,eventId:'oxygen'});
  assert.equal(boundary.type,'boundary'); assert.equal(boundary.requestId,4); assert.equal(boundary.jobId,1);
  assert.deepEqual(boundary.geojson,reference.eventBoundary(input,'oxygen'));
  const {port1,port2}=new MessageChannel();t.after(()=>port1.close());
  worker.postMessage({type:'raster-port',port:port2},[port2]);
  assert.deepEqual((await request({type:'prepare',jobId:2,frame:input})).geojson,empty);
  const response=once(port1,'message');port1.postMessage({type:'native-fallback',job:2});
  assert.deepEqual((await response)[0].geometry,reference.gridMapGeoJSON(input));

});

test('6: frame preparation keeps only the newest pending frame and ignores obsolete results', async t => {
  const {client,worker,frames} = await clientHarness(t);
  const first = client.prepare(frame());
  await eventually(() => worker.messages.length === 1,'First frame should be sent to worker');
  client.prepare({...frame(),time:'2026-10-03'});
  const latest = client.prepare({...frame(),time:'2026-10-04'});
  await turn();
  assert.equal(worker.messages.length,1,'Do not enqueue every intermediate frame into the worker');
  worker.reply({type:'prepared',jobId:first,geojson:empty});
  await eventually(() => worker.messages.length === 2,'Finishing old work should dispatch the newest pending frame');
  assert.equal(frames.length,0,'Old result must not be applied to map');
  assert.equal(worker.messages[1].jobId,latest);
  assert.equal(worker.messages[1].frame.time,'2026-10-04');
  worker.reply({type:'prepared',jobId:latest,geojson:empty});
  await eventually(() => frames.length === 1,'Newest frame should be applied');
  assert.equal(frames[0].jobId,latest);
});

test('6: clearing hover or returning to rotation invalidates a pending hit response', async t => {
  const {client,worker,hovers} = await clientHarness(t);
  const jobId = client.prepare(frame());
  await eventually(() => worker.messages.length === 1,'Prepare sent');
  worker.reply({type:'prepared',jobId,geojson:empty});
  client.setMode('select');
  for (const action of [() => client.clearHover(),() => client.setMode('rotate')]) {
    client.hover(122.1,27.1,['o2']);
    await eventually(() => worker.messages.at(-1)?.type === 'hit','Hit sent');
    const request = worker.messages.at(-1);
    action();
    const count = hovers.length;
    worker.reply({type:'hit',jobId,requestId:request.requestId,cell});
    await turn();
    assert.equal(hovers.length,count,'A late hit must not re-light an event after clearing');
    assert.ok(hovers.length > 0 && hovers.at(-1) === null,'Clear must immediately remove the current aura');
    worker.messages.length = 0;
  }
  const count = worker.messages.length;
  client.hover(122.1,27.1,['o2']); await turn();
  assert.equal(worker.messages.length,count,'Rotation mode must not schedule hit tests');
});

test('6: pointer floods retain one in-flight hit and only the latest pending position', async t => {
  const {client,worker,hovers} = await clientHarness(t);
  const jobId = client.prepare(frame());
  await eventually(() => worker.messages.length === 1,'Prepare sent');
  worker.reply({type:'prepared',jobId,geojson:empty}); client.setMode('select');
  client.hover(120,25,['o2']);
  await eventually(() => worker.messages.some(m => m.type === 'hit'),'Initial hit sent');
  const first = worker.messages.find(m => m.type === 'hit');
  for (let i=0;i<100;i++) client.hover(121+i*.01,25,['o2']);
  await turn();
  assert.equal(worker.messages.filter(m => m.type === 'hit').length,1);
  const count = hovers.length;
  worker.reply({type:'hit',jobId,requestId:first.requestId,cell});
  await eventually(() => worker.messages.filter(m => m.type === 'hit').length === 2,'Newest pointer must follow completed hit');
  assert.equal(hovers.length,count,'Old pointer position should not flash a stale highlight');
  const latest = worker.messages.at(-1);
  assert.equal(latest.longitude,121.99);
  worker.reply({type:'hit',jobId,requestId:latest.requestId,cell});
  await eventually(() => hovers.length === count+1,'Latest hover applied');
  client.dispose();
  worker.reply({type:'hit',jobId,requestId:latest.requestId,cell}); await turn();
  assert.equal(hovers.length,count+1); assert.equal(worker.terminated,true);
});

test('6: a hit for an earlier frame cannot update hover after date/depth changes',async t=>{
  const {client,worker,hovers}=await clientHarness(t);
  const oldJob=client.prepare(frame());
  worker.reply({type:'prepared',jobId:oldJob,geojson:empty});client.setMode('select');
  client.hover(122.1,27.1,['o2']);
  const oldHit=worker.messages.at(-1);
  const newJob=client.prepare({...frame(),time:'2026-10-03'});
  const count=hovers.length;
  worker.reply({type:'hit',jobId:oldJob,requestId:oldHit.requestId,cell});
  assert.equal(hovers.length,count);
  worker.reply({type:'prepared',jobId:newJob,geojson:empty});
  client.hover(122.1,27.1,['o2']);
  const hit=worker.messages.at(-1);
  worker.reply({type:'hit',jobId:newJob,requestId:hit.requestId,cell});
  assert.equal(hovers.length,count+1);
});

test('opening the globe with an event selected draws its outline once the first frame is ready',async t=>{
  const {createGridWorkerClient}=await requirePlannedModule('src/lib/gridWorkerClient.ts');
  const worker=new Transport(),outlines=[];
  const syncSelection=()=>{
    client.clearBoundary('selection');
    client.boundary('oxygen','selection');
  };
  const client=createGridWorkerClient(worker,{
    onFrame:syncSelection,onHover(){},onError:error=>assert.fail(error),onBoundary:message=>outlines.push(message),
  });
  t.after(()=>client.dispose());
  client.setMode('select');
  syncSelection(); // The event list has already set the selection when the globe mounts.
  const jobId=client.prepare(frame());
  worker.reply({type:'prepared',jobId,geojson:empty});
  assert.deepEqual(worker.messages.map(message=>[message.type,message.jobId]),[['prepare',jobId],['boundary',jobId]]);
  const {requestId,eventId,channel}=worker.messages.at(-1);
  assert.equal(eventId,'oxygen');
  worker.reply({type:'boundary',jobId,requestId,channel,geojson:empty});
  assert.equal(outlines.length,1);
});

test('6: selected boundary replies become invalid immediately when rotation is enabled',async()=>{
  const {createGridWorkerClient}=await requirePlannedModule('src/lib/gridWorkerClient.ts');
  const worker=new Transport(),outlines=[];
  const client=createGridWorkerClient(worker,{onFrame(){},onHover(){},onError(){},onBoundary:message=>outlines.push(message)});
  try {
    const jobId=client.prepare(frame());worker.reply({type:'prepared',jobId,geojson:empty});client.setMode('select');
    client.boundary('oxygen','selection');const request=worker.messages.at(-1);
    client.setMode('rotate');worker.reply({type:'boundary',jobId,requestId:request.requestId,channel:'selection',geojson:empty});
    assert.equal(outlines.length,0);
  } finally {client.dispose();}
});

test('6: worker errors surface once and release pending work and listeners',async t=>{
  const {client,worker,errors}=await clientHarness(t);
  const jobId=client.prepare(frame());
  worker.reply({type:'error',jobId,message:'Invalid grid'});
  assert.equal(errors.length,1);assert.equal(errors[0].message,'Invalid grid');
  assert.equal(worker.terminated,true);
  const count=worker.messages.length;client.prepare(frame());client.hover(122,27,['o2']);
  assert.equal(worker.messages.length,count);
});
