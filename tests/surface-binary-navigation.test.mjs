import test from 'node:test';
import assert from 'node:assert/strict';
import {deferred,eventually,fakeFetch,freshModule,index,json,tile} from './helpers/startup.mjs';
import {binary,encodeCoreFixture,encodeFactorFixture} from './helpers/surface-binary.mjs';

const day='2026-10-02', month='2026-09-01';
const keyA='c'.repeat(24), keyB='d'.repeat(24), v2='e'.repeat(24);
const surface=(key,factor)=>'/api/analysis/surface/'+key+'-surface-v3'+(factor?'-'+factor:'')+'.bin';
const dayFrame={...index.frames[0],date:day,depth:1,surfaceCore:keyA,surfaceMap:v2,tiles:[{...tile,bounds:[110,130,20,30],name:day+'-1'}]};
const monthFrame={...dayFrame,mode:'historical',date:month,surfaceCore:keyB,tiles:[{...dayFrame.tiles[0],name:month+'-1'}]};
function makeEvents(frame) {
  return [
    ['triple',['thetao','o2','ph'],'三要素复合事件',100],
    ['pair',['thetao','o2'],'双要素复合事件',80],
    ['oxygen',['o2'],'低氧事件',40],
  ].map(([id,variables,type,areaKm2])=>{
    const eventId=id+'-'+frame.mode;
    return {eventId,variables,type,areaKm2,startTime:frame.date,endTime:frame.date,
      coordinates:[120.125,25.125],depthRange:[0,5],detailUrl:'/api/analysis-objects/'+tile.object+'/'+eventId+'.json'};
  });
}
function core(frame) {
  const events=makeEvents(frame);
  return binary(encodeCoreFixture({version:3,key:frame.surfaceCore,mode:frame.mode,date:frame.date,depth:frame.depth,
    longitudes:[120.125],latitudes:[25.125],memberships:[events.map(e=>e.eventId)],events,
    cellCount:1,memberBytes:2,scoreBytes:4,fraction:'one',factors:['thetao','o2']}, {bitmap:[1],packed:[7],score:[1250000]}));
}
function factor(frame,id,value) {
  return binary(encodeFactorFixture({version:3,key:frame.surfaceCore,factor:id,cellCount:1,valueCount:1},[value]));
}
function legacy(frame) {
  const events=makeEvents(frame);
  return json({version:2,mode:frame.mode,date:frame.date,depth:frame.depth,events,longitudes:[120.125],latitudes:[25.125],
    memberships:[events.map(e=>e.eventId)],rows:[[0,0,7,0,1,1.25,.5,1.625,null]]});
}
async function setup(t,override) {
  const {useAnalysisStore:store}=await freshModule('src/store/useAnalysisStore.ts');
  const requests=[];
  fakeFetch(t,async(url,options)=>{
    requests.push(url);
    const reply=override?.(url,options);
    if(reply)return reply;
    for (const frame of [dayFrame,monthFrame]) {
      if(url===surface(frame.surfaceCore))return core(frame);
      if(url===surface(frame.surfaceCore,'o2'))return factor(frame,'o2',frame===dayFrame?1.625:1.375);
      if(url===surface(frame.surfaceCore,'thetao'))return factor(frame,'thetao',.5);
      const event=makeEvents(frame).find(e=>e.detailUrl===url);
      if(event)return json({...event,timeline:[{date:frame.date,oxygen:150}],profiles:{}});
    }
    if(url.endsWith('-values-v1.json'))return json({version:1,metric:'mean_positive_threshold_excess_std',
      time:day,depth:1,cells:[[120.125,25.125,26,150,7.8,25,160,8,2,6.153846153846154,.1,1.25]]});
    assert.fail('Unexpected request: '+url);
  });
  store.setState({sourceMode:'live',date:day,timeMode:'recent',index:{...index,mapValuesVersion:1,frames:[dayFrame,monthFrame]}});
  return {store,mapRequests:()=>requests.filter(url=>url.startsWith('/api/analysis/surface/'))};
}

test('overview uses only core; component and pair load only the required factor columns',async t=>{
  const {store,mapRequests}=await setup(t);
  const {getCellMeasurements}=await freshModule('src/lib/analysisApi.ts');
  const {gridGeoJSON}=await freshModule('src/lib/oceanGrid.ts');
  await store.getState().runAnalysis();
  const original=store.getState().gridFrame;
  assert.deepEqual(mapRequests(),[surface(keyA)]);
  assert.equal(gridGeoJSON(original).features[0].properties.intensity,1.25);
  store.getState().setEventFactors(['o2']);
  await eventually(()=>store.getState().gridFrame.cells[0]?.combination==='o2');
  const oxygen=store.getState().gridFrame;
  assert.deepEqual(oxygen.cells[0].eventIds,['oxygen-recent']);
  assert.deepEqual([oxygen.cells[0].longitude,oxygen.cells[0].latitude],[120.125,25.125]);
  assert.equal(gridGeoJSON(oxygen).features[0].properties.intensity,1.625);
  assert.equal((await getCellMeasurements(oxygen.measurementFrame,oxygen.cells[0])).values[1],150);
  store.getState().setEventFactors(['thetao','o2']);
  await eventually(()=>store.getState().gridFrame.cells[0]?.combination==='thetao_o2');
  assert.equal(gridGeoJSON(store.getState().gridFrame).features[0].properties.intensity,1.0625);
  assert.deepEqual(mapRequests(),[surface(keyA),surface(keyA,'o2'),surface(keyA,'thetao')]);
  store.getState().setEventFactors(['all']);
  assert.equal(store.getState().gridFrame,original);
  store.getState().setEventFactors(['o2']);
  assert.equal(store.getState().gridFrame.cells[0].intensity,1.625,'warm strength is available synchronously');
  assert.equal(mapRequests().length,3);
});

test('date switches use the destination strength while the event detail remains pinned',async t=>{
  const {store,mapRequests}=await setup(t);
  await store.getState().runAnalysis();
  store.getState().setEventFactors(['o2']);
  await eventually(()=>store.getState().currentEvent?.eventId==='oxygen-recent'&&!!store.getState().eventData);
  const pinned=store.getState().timeline;
  store.getState().set({timeMode:'historical',date:month});
  await eventually(()=>store.getState().gridFrame.time===month);
  assert.equal(store.getState().gridFrame.cells[0].intensity,1.375);
  assert.equal(store.getState().currentEvent.eventId,'oxygen-recent');
  assert.equal(store.getState().timeline,pinned);
  store.getState().set({timeMode:'recent',date:day});
  assert.equal(store.getState().gridFrame.cells[0].intensity,1.625);
  assert.deepEqual(mapRequests(),[surface(keyA),surface(keyA,'o2'),surface(keyB),surface(keyB,'o2')]);
});

test('rapid date and factor changes suppress unfinished projections; all never waits for a column',async t=>{
  const waitDay=deferred(),waitMonth=deferred();
  let daySignal,monthSignal;
  const {store,mapRequests}=await setup(t,(url,{signal})=>{
    if(url===surface(keyA,'o2')){daySignal=signal;return waitDay.promise;}
    if(url===surface(keyB,'o2')){monthSignal=signal;return waitMonth.promise;}
  });
  await store.getState().runAnalysis();
  store.getState().setEventFactors(['o2']);
  await eventually(()=>daySignal);
  assert.equal(store.getState().gridFrame.cells[0].intensity,1.25,'no partial or gray projection');
  store.getState().set({timeMode:'historical',date:month});
  await eventually(()=>monthSignal);
  assert.ok(daySignal.aborted);
  store.getState().setEventFactors(['all']);
  assert.ok(monthSignal.aborted);
  assert.equal(store.getState().gridFrame.time,month);
  assert.equal(store.getState().gridFrame.cells[0].combination,'thetao_o2_ph');
  waitDay.resolve(factor(dayFrame,'o2',4));waitMonth.resolve(factor(monthFrame,'o2',9));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(store.getState().gridFrame.cells[0].intensity,1.25);
  assert.deepEqual(mapRequests(),[surface(keyA),surface(keyA,'o2'),surface(keyB),surface(keyB,'o2')]);
});

test('missing core or factor falls back without treating a failed request as missing strength',async t=>{
  for(const failure of [surface(keyA),surface(keyA,'o2')]){
    await t.test(failure,async t=>{
      const alt='/api/analysis/surface/'+v2+'-surface-v2.json';
      const {store,mapRequests}=await setup(t,url=>{
        if(url===failure)return new Response(null,{status:404});
        if(url===alt)return legacy(dayFrame);
      });
      await store.getState().runAnalysis();
      store.getState().set({eventType:'低氧事件'});
      await eventually(()=>store.getState().gridFrame.cells[0]?.combination==='o2');
      assert.equal(store.getState().gridFrame.cells[0].intensity,1.625);
      assert.deepEqual(mapRequests(),failure===surface(keyA)?[surface(keyA),alt]:[surface(keyA),failure,alt]);
      store.getState().setEventFactors(['o2']);
      assert.equal(mapRequests().filter(url=>url===failure).length,1);
    });
  }
});
