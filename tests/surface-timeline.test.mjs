import test from 'node:test';
import assert from 'node:assert/strict';
import {freshModule,fakeFetch,json,index} from './helpers/startup.mjs';
test('each date uses its shallowest published frame, even if it is empty or the previous depth exists',async t=>{
 const {useAnalysisStore:store}=await freshModule('src/store/useAnalysisStore.ts');
 const make=(date,depth)=>({...index.frames[0],mode:'historical',date,depth,tiles:depth===20?index.frames[0].tiles:[],anomalyCells:depth===20?1:0});
 const frames=[make('2001-01-01',20),make('2001-01-01',1),make('2001-02-01',20),make('2001-02-01',5)];
 fakeFetch(t,async()=>{throw Error('empty surface requires no tiles')});
 store.setState({index:{...index,frames},timeMode:'historical',date:frames[0].date,depth:20,sourceMode:'live'});
 await store.getState().runAnalysis();assert.equal(store.getState().depth,1);
 store.setState({date:'2001-02-01'});await store.getState().runAnalysis();
 assert.equal(store.getState().depth,5);assert.equal(store.getState().gridFrame.time,'2001-02-01');
});
test('changing chart depth uses measured profiles locally, leaves gaps and never borrows thresholds from another depth',async t=>{
 const {useAnalysisStore:store}=await freshModule('src/store/useAnalysisStore.ts');
 const dates=['2001-01-01','2001-02-01','2001-03-01'];
 const event={eventId:'a',detailUrl:'/a',representativeDepth:20,startTime:dates[0],endTime:dates[2]};
 const value=(temperature)=>({temperature,oxygen:130,ph:7.8});
 const data={...event,timeline:dates.map(date=>({date,...value(25),thresholds:[26,120,7.7]})),profiles:{
 [dates[0]]:[{depth:20,...value(25)},{depth:1,...value(28)}],[dates[2]]:[{depth:1,...value(30)}]}};
 let count=0;fakeFetch(t,async()=>{count++;return json(data)});
 store.setState({depth:1,date:dates[0],sourceMode:'live'});
 await store.getState().selectEvent(event);
 const before=store.getState();
 assert.equal(before.timelineDepth,1);assert.deepEqual(before.timeline.map(p=>p.temperature),[28,null,30]);
 assert.equal(before.timeline[0].thresholds,undefined);
 before.setTimelineDepth(20);const after=store.getState();assert.equal(after.gridFrame,before.gridFrame);
 assert.equal(after.currentEvent,before.currentEvent);assert.equal(after.profiles,before.profiles);
 assert.equal(after.depth,1);assert.equal(after.timeline[0].thresholds[0],26);assert.equal(count,1);
 after.setTimelineDepth(999);assert.equal(store.getState().timelineDepth,20);
});

test('changing profile date reads only the selected event detail and leaves the map and timeline in place',async t=>{
 const {useAnalysisStore:store}=await freshModule('src/store/useAnalysisStore.ts');
 const [first,missing,last]=['2001-01-01','2001-02-01','2001-03-01'];
 const event={eventId:'a',detailUrl:'/a',representativeDepth:20,startTime:first,endTime:last};
 const point=(temperature)=>({depth:20,temperature,oxygen:null,ph:null});
 const data={...event,timeline:[{date:first,temperature:25,oxygen:null,ph:null}],profiles:{
   [last]:[point(28)],[missing]:[point(null)],[first]:[point(25)],
 }};
 let count=0;fakeFetch(t,async()=>{count++;return json(data)});
 store.setState({depth:20,date:first,sourceMode:'live'});
 await store.getState().selectEvent(event);
 const before=store.getState();
 assert.deepEqual(before.profileDates,[first,last]);
 before.setProfileDate(last);
 const after=store.getState();
 assert.equal(after.profileDate,last);
 assert.deepEqual(after.profiles,[point(28)]);
 assert.equal(after.gridFrame,before.gridFrame);
 assert.equal(after.date,first);
 assert.equal(after.timeline,before.timeline);
 assert.equal(after.timelineDepth,before.timelineDepth);
 after.setProfileDate(missing);
 assert.equal(store.getState().profileDate,last);
 assert.equal(count,1);
});
