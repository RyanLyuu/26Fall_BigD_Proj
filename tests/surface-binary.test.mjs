import test from 'node:test';
import assert from 'node:assert/strict';
import {deferred,eventually,fakeFetch,freshModule,json} from './helpers/startup.mjs';
import {binary,encodeCoreFixture,encodeFactorFixture} from './helpers/surface-binary.mjs';

const key='c'.repeat(24), object='b'.repeat(24), url=`/api/analysis/surface/${key}-surface-v3`;
const frame={mode:'historical', date:'2026-09-01', depth:1, surfaceCore:key, anomalyCells:4,
  tiles:[{object,anomalyCells:4}]};
const event=(eventId,variables)=>({eventId,variables,detailUrl:`/api/analysis-objects/${object}/${eventId}.json`,summary:'原始格点'});
const events=[event('triple',['thetao','o2','ph']),event('hypoxia',['o2']),event('pair',['thetao','ph']),
  event('acid',['ph']),event('heat',['thetao'])];
const defaultHeader={version:3,key,mode:frame.mode,date:frame.date,depth:frame.depth,
  longitudes:[-179.875,20.1249999997,179.875],latitudes:[-77.875,.125,37.875,89.875],
  memberships:[['triple','hypoxia','pair'],['hypoxia'],['pair','acid'],['triple','heat']],events,
  cellCount:4, memberBytes:2, scoreBytes:4, fraction:'f64',factors:['thetao','o2','ph']};
const defaultBody={bitmap:[0b00010001,0b00000101],packed:[7,10,21,31],score:[1172345,-1,0,134200],
  fraction:[1,NaN,.49999999,0]};
const core=(header={},body={})=>encodeCoreFixture({...defaultHeader,...header},{...defaultBody,...body});

test('default view decodes only the core request and keeps native positions and event information',async t=>{
  const {getSurfaceCore}=await freshModule('src/lib/surfaceBinary.ts');
  let requests=0;
  fakeFetch(t,async (path,options)=>{
    requests++;
    assert.equal(path,`${url}.bin`);
    assert.equal(options.cache,'default');
    return binary(core());
  });
  const {cells,events:loadedEvents,factorNeeds}=await getSurfaceCore(frame,new AbortController().signal);
  assert.equal(requests,1);
  assert.deepEqual(loadedEvents,events);
  assert.deepEqual(Array.from(factorNeeds),[7,0,4,1]);
  assert.deepEqual(cells.map(c=>[c.longitude,c.latitude,c.combination,c.eventIds,c.affectedFraction,c.intensity,c.factorRow,c.valid]),[
    [-179.875,-77.875,'thetao_o2_ph',['triple','hypoxia','pair'],1,1.172345,0,true],
    [20.1249999997,.125,'o2',['hypoxia'],null,null,1,true],
    [179.875,37.875,'thetao_ph',['pair','acid'],.49999999,0,2,true],
    [20.1249999997,89.875,'thetao_o2_ph',['triple','heat'],0,.1342,3,true],
  ]);
  assert.ok(cells.every(c=>c.measurements===undefined&&c.factorIntensities===undefined));
});

test('supports large packed membership IDs and arbitrary exact Float64 scores',async t=>{
  const {getSurfaceCore}=await freshModule('src/lib/surfaceBinary.ts');
  const memberships=Array.from({length:8193},()=>['hypoxia']);
  memberships[8192]=['triple','acid'];
  const score=[1/3,NaN,98765432.1234,0];
  fakeFetch(t,async()=>binary(core({memberBytes:4,scoreBytes:8,fraction:'one',memberships,factors:['ph']},
    {packed:[8192*8+7,2,2,2],score,fraction:undefined})));
  const result=await getSurfaceCore(frame,new AbortController().signal);
  assert.deepEqual(result.cells.map(c=>c.intensity),[score[0],null,score[2],0]);
  assert.deepEqual(result.cells.map(c=>c.affectedFraction),[1,1,1,1]);
  assert.deepEqual(result.cells[0].eventIds,['triple','acid']);
  assert.deepEqual(Array.from(result.factorNeeds),[4,0,0,0]);
});

test('only the requested factor is fetched; it scatters exact values over alternate cells',async t=>{
  const {getSurfaceFactor}=await freshModule('src/lib/surfaceBinary.ts');
  const requested=[];
  fakeFetch(t,async path=>{
    requested.push(path);
    assert.equal(path,`${url}-ph.bin`);
    return binary(encodeFactorFixture({version:3,key,factor:'ph',cellCount:4,valueCount:2},[1/3,.23456789012345]));
  });
  const signal=new AbortController().signal;
  const needs=new Uint8Array([7,0,4,1]);
  const ph=await getSurfaceFactor(frame,'ph',needs,signal);
  assert.deepEqual(Array.from(ph),[1/3,NaN,.23456789012345,NaN]);
  const absent=await getSurfaceFactor(frame,'o2',new Uint8Array([1,4,0,0]),signal);
  assert.deepEqual(Array.from(absent),[NaN,NaN,NaN,NaN]);
  assert.equal(requested.length,1);
});

test('malformed, stale or noncanonical core bodies are rejected',async t=>{
  const {getSurfaceCore}=await freshModule('src/lib/surfaceBinary.ts');
  let data;
  fakeFetch(t,async()=>binary(data));
  for(const malformed of [
    Buffer.from('OSM3'),
    core().subarray(0,-1),
    core({key:'f'.repeat(24)}),
    core({date:'2026-08-01'}),
    core({longitudes:[179.875,20.1249999997,-179.875]}),
    core({factors:['thetao','o2']}),
    core({events:[{...events[0],detailUrl:`//other.test/api/analysis-objects/${object}/triple.json`},...events.slice(1)]}),
    core({events:[...events,events[0]]}),
    core({events:events.slice(0,-1)}),
    core({}, {bitmap:[0b00000001,0b00000101]}),
    core({}, {bitmap:[0b00010001,0b10000001]}),
    core({}, {packed:[0,10,21,31]}),
    core({}, {packed:[1,10,21,31]}),
    core({}, {packed:[999,10,21,31]}),
    core({}, {score:[-2,-1,0,134200]}),
    core({}, {fraction:[1,NaN,Infinity,0]}),
  ]) {
    data=malformed;
    await assert.rejects(getSurfaceCore(frame,new AbortController().signal),/二进制/);
  }
});

test('factor bodies cannot be substituted for another factor or cut short',async t=>{
  const {getSurfaceFactor}=await freshModule('src/lib/surfaceBinary.ts');
  let data;
  fakeFetch(t,async()=>binary(data));
  const header={version:3,key,factor:'thetao',cellCount:4,valueCount:2};
  const signal=new AbortController().signal;
  for(const malformed of [
    encodeFactorFixture({...header,factor:'o2'},[1,2]),
    encodeFactorFixture({...header,valueCount:1},[1]),
    encodeFactorFixture({...header,key:'f'.repeat(24)},[1,2]),
    encodeFactorFixture(header,[1,2]).subarray(0,-1),
    encodeFactorFixture(header,[1,-1]),
  ]) {
    data=malformed;
    await assert.rejects(getSurfaceFactor(frame,'thetao',new Uint8Array([1,0,0,1]),signal),/二进制/);
  }
});

test('binary requests share one download; aborting a subscriber keeps the other request alive',async t=>{
  const {requestBinary}=await freshModule('src/lib/analysisRequests.ts');
  const gate=deferred(), cancelled=new AbortController(), surviving=new AbortController();
  let calls=0, signal;
  fakeFetch(t,async (_url,options)=>{
    calls++;
    signal=options.signal;
    return gate.promise;
  });
  const first=requestBinary(`${url}.bin`,cancelled.signal), second=requestBinary(`${url}.bin`,surviving.signal);
  const firstCancelled=assert.rejects(first,{name:'AbortError'});
  await eventually(()=>calls===1,'binary request started');
  cancelled.abort();
  await firstCancelled;
  assert.equal(signal.aborted,false);
  gate.resolve(binary(Buffer.from([4,5,6])));
  assert.deepEqual(Array.from(new Uint8Array(await second)),[4,5,6]);
  assert.equal(calls,1);
});

test('binary requests reject a JSON or SPA response from an older server',async t=>{
  const {requestBinary}=await freshModule('src/lib/analysisRequests.ts');
  fakeFetch(t,async()=>json({}));
  await assert.rejects(requestBinary(`${url}.bin`),/二进制/);
});
