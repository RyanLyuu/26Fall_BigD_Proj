import assert from 'node:assert/strict';
import test from 'node:test';
import {freshModule,fakeFetch,json} from './helpers/startup.mjs';
const token='b'.repeat(24), id=token+'-thetao_o2-2';
const event={eventId:id,detailUrl:'/api/analysis-objects/'+token+'/'+id+'.json',variables:['thetao','o2'],startTime:'2000-01-01',endTime:'2000-03-31',timeScale:'monthly'};
const header={version:1,gridStage:'raw_threshold_exceedances'};
const manifest={...header,dates:['1999-12-01','2000-01-01','2000-02-01','2000-03-01','2000-04-01'],depths:[1,10],events:{[id]:[179,-2,-179,1]}};

test('incremental publication enables only events whose immutable object is ready',async ()=>{
 const {rawVolumePublished}=await freshModule('src/lib/rawVolume.ts');
 assert.equal(rawVolumePublished(null,event),false);
 assert.equal(rawVolumePublished({rawVolumeObjects:['c'.repeat(24)]},event),false);
 assert.equal(rawVolumePublished({rawVolumeObjects:[token]},event),true);
 assert.equal(rawVolumePublished({rawVolumeVersion:1},event),true);
 assert.equal(rawVolumePublished({rawVolumeVersion:1},{...event,eventId:'different'}),false);
});

test('event volume keeps span-wide bounds across the dateline and navigates actual event slices, including empty ones',async t=>{
 const {getRawVolume,getRawPoints,initialVolumeDate}=await freshModule('src/lib/rawVolume.ts');
 let calls=0;
 fakeFetch(t,async url=>{
   ++calls;
   if(url.endsWith('raw-volume-index-v1.json'))return json(manifest);
   const date=url.match(/\d{4}-\d{2}-\d{2}/)[0];
   return json({...header,date,cells:date==='2000-02-01'?[]:[
     [179.5,0,1,3],[-179.5,0,10,7],[-179.75,1,1,1],[0,0,1,3],[-179.5,-3,10,7]
   ]});
 });
 const volume=await getRawVolume(event);
 assert.deepEqual(volume.dates,['2000-01-01','2000-02-01','2000-03-01']);
 assert.deepEqual(volume.bounds,[179,181,-2,1]);
 assert.equal(initialVolumeDate(volume.dates,'2000-02-01'),'2000-02-01');
 assert.equal(initialVolumeDate(volume.dates,'2001-01-10'),'2000-03-01');
 assert.deepEqual(await getRawPoints(volume,'2000-03-01'),[[179.5,0,1],[180.5,0,10]]);
 assert.deepEqual(await getRawPoints(volume,'2000-02-01'),[]);
 await getRawPoints(volume,'2000-03-01');assert.equal(calls,3);
 await assert.rejects(getRawPoints(volume,'2000-04-01'));
});
test('a processed product, absent event or wrong-day response never appears as an empty raw-grid result',async t=>{
 const {getRawVolume,getRawPoints}=await freshModule('src/lib/rawVolume.ts');
 let gridStage='ocetrac_processed_events';
 fakeFetch(t,async url=>json(url.endsWith('raw-volume-index-v1.json')?{...manifest,gridStage}:{...header,date:'2020-01-01',cells:[]}));
 await assert.rejects(getRawVolume(event));
 gridStage=header.gridStage;
 const volume=await getRawVolume(event);
 await assert.rejects(getRawPoints(volume,volume.dates[0]));
 const missing=token+'-o2-99';
 await assert.rejects(getRawVolume({...event,eventId:missing,detailUrl:event.detailUrl.replace(id,missing)}));
});
