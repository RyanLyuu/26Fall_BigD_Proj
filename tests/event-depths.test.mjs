import test from 'node:test';
import assert from 'node:assert/strict';
import {freshModule,index,tile,native,fakeFetch,json} from './helpers/startup.mjs';
const date='2026-11-14';
const event={eventId:'triple-18',detailUrl:'/api/analysis-objects/'+tile.object+'/triple-18.json',depthRange:[1,50],startTime:date,endTime:'2026-11-28'};
const publication={...index,frames:[1,5,20,50].map(depth=>({...index.frames[0],date,depth,tiles:[{...tile,object:'unrelated'},{...tile,name:date+'-'+depth}]}))};
test('onset depths use the exact event membership, not the displayed colour or the lifetime depth range',async t=>{
 const {eventDepthsOnDate}=await freshModule('src/lib/eventDepths.ts');
 const urls=[];
 fakeFetch(t,async url=>{urls.push(url);const depth=Number(url.match(/-(\d+)-native/)[1]);
   const ids=depth<=5?['overlap',event.eventId]:['different-triple'];
   return json({...native,time:date,depth,cells:[[120,25,7,ids,1]]});
 });
 assert.deepEqual(await eventDepthsOnDate(publication,'recent',date,event),[1,5]);
 assert.equal(urls.length,4);
 assert.ok(urls.every(url=>url.includes(tile.object)&&url.endsWith('-native.json')));
 assert.deepEqual(await eventDepthsOnDate(publication,'recent',date,event),[1,5]);assert.equal(urls.length,4);
 assert.equal(await eventDepthsOnDate(publication,'historical',date,event),null);
});
test('an unreadable native slice is not reported as absence and remains retryable',async t=>{
 const {eventDepthsOnDate}=await freshModule('src/lib/eventDepths.ts');
 let wrong=true;
 fakeFetch(t,async()=>json({...native,time:wrong?'2026-11-19':date,depth:1,cells:[]}));
 const idx={...publication,frames:publication.frames.slice(0,1)};
 await assert.rejects(eventDepthsOnDate(idx,'recent',date,event));
 wrong=false;assert.deepEqual(await eventDepthsOnDate(idx,'recent',date,event),[]);
});
