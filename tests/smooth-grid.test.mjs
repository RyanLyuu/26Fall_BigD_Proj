import test from 'node:test';
import assert from 'node:assert/strict';
import {freshModule} from './helpers/startup.mjs';
const {createIntensityRaster,tileWindow,roundedEventBoundary}=await freshModule('src/lib/smoothGrid.ts');
const cell=(longitude,latitude,intensity,id='A',combination='thetao')=>({longitude,latitude,valid:true,affectedFraction:1,eventIds:[id],combination,measurements:{intensity}});
const sample=(cells,x,y,smooth=true)=>Array.from(createIntensityRaster({colorMetric:"standardizedThresholdExcess",resolutionDegrees:.25,cells})({west:x-.000001,east:x+.000001,south:y-.000001,north:y+.000001,width:1,height:1},smooth));
test('interpolation changes an interior value but preserves centers, holes and event boundaries',()=>{
 const a=cell(0,0,0),b=cell(.25,0,2);
 assert.deepEqual(sample([a,b],0,0),sample([a,b],0,0,false));
 assert.notDeepEqual(sample([a,b],.0625,0),sample([a,b],.0625,0,false));
 assert.deepEqual(sample([a,b],.0625,0),[248,194,177,255]);
 for(const neighbor of [cell(.25,0,2,'B'),cell(.25,0,2,'A','o2'),cell(.25,0,null),cell(.25,.25,2)])assert.deepEqual(sample([a,neighbor],.06,.06),sample([a],.06,.06));
 assert.equal(sample([a,b],.125,.25)[3],0);
 assert.deepEqual(sample([cell(0,0,null),b],.1,0),[199,205,213,255]);
});
test('interpolates across longitude wrap without moving the grid origin',()=>{
 const pair=[cell(179.875,.125,0),cell(-179.875,.125,2)];
 assert.deepEqual(sample(pair,179.9375,.125),sample([cell(0,0,0),cell(.25,0,2)],.0625,0));
});
test('rounds both convex and concave shoreline corners, preserving centers, thin strips and diagonal gaps',()=>{
 const a=cell(0,0,1),b=cell(.25,0,1),c=cell(0,.25,1),d=cell(.25,.25,1);
 assert.equal(sample([a],.11,.11,false)[3],255);
 assert.equal(sample([a],.11,.11)[3],0);
 assert.equal(sample([a,d],.12,.12)[3],0);
 assert.equal(sample([a,b],.125,.11)[3],255);
 assert.equal(sample([b,c,d],.11,.11)[3],255);
 assert.equal(sample([b,c,d],0,0)[3],0);
 // Inside a continuous field a single contrasting class has a curved boundary too.
 assert.deepEqual(sample([cell(0,0,1,'B','o2'),b,c,d],.11,.11),sample([b,c,d],.11,.11));
});
test('a single subpixel cell contributes coverage to the whole-world tile',()=>{
 const world=tileWindow(0,0,0),{width}=world;
 const pixels=createIntensityRaster({colorMetric:"standardizedThresholdExcess",resolutionDegrees:.25,cells:[cell(.125,.125,1)]})(world);
 const alpha=pixels[(127*width+128)*4+3];
 assert.ok(alpha>0 && alpha<100,'expected fractional coverage at z0, got '+alpha);
 assert.equal(pixels[(128*width+128)*4+3],0);
});

test('highlight follows the same rounded footprint, including across the antimeridian',()=>{
 const cells=[cell(180,0,1)];
 const lines=roundedEventBoundary({resolutionDegrees:.25,cells},'A').features;
 assert.ok(lines.length>0);
 for(const {geometry:{coordinates}} of lines){
   for(const [lon,lat] of coordinates){
     assert.ok(Math.abs(lon)<=180);
     // This experiment no longer prescribes a circle. The actual highlight
     // must bound the filled surface on both sides of the longitude seam.
     const dx=lon>=0?lon-180:lon+180;
     assert.equal(sample(cells,lon+.04*dx,lat*1.04)[3],0);
     assert.equal(sample(cells,lon-.04*dx,lat*.96)[3],255);
   }
   for(let i=1;i<coordinates.length;i++)assert.ok(Math.abs(coordinates[i][0]-coordinates[i-1][0])<1);
 }
});

test('overview uses the rounded surface alone; failed tiles restore native fills',async t=>{
 const {smoothTiles}=await freshModule('src/lib/smoothTiles.ts');
 const sources=new Map(),layers=new Map([['event-cells',{}],['event-hover-aura',{}]]);
 let handle,port,visibility;
 const map={
   on(){},off(){},getSource:k=>sources.get(k),addSource:(k,v)=>sources.set(k,v),removeSource:k=>sources.delete(k),
   getLayer:k=>layers.get(k),addLayer:l=>layers.set(l.id,l),removeLayer:k=>layers.delete(k),
   setLayoutProperty:(id,key,val)=>{assert.equal(id,'event-cells');assert.equal(key,'visibility');visibility=val;}
 };
 const surface=smoothTiles(map,{postMessage:msg=>{port=msg.port;}},{addProtocol:(_,h)=>{handle=h;},removeProtocol(){}});
 t.after(()=>{surface.dispose();port.close();});
 surface.frame(42);
 const src=sources.get('intensity-surface');
 assert.equal(src.minzoom,0);
 assert.equal(layers.get('intensity-surface').minzoom??0,0);
 assert.equal(visibility,'none');
 const url=src.tiles[0].replace('{z}/{x}/{y}','0/0/0');
 port.onmessage=({data})=>{assert.equal(data.job,42);assert.equal(data.z,0);port.postMessage({id:data.id});};
 await assert.rejects(handle({url},new AbortController()),{name:'AbortError'});
 assert.equal(visibility,'visible');
 assert.equal(sources.has('intensity-surface'),false);
});
test('returning to the same immutable display frame reuses PNG tiles but a new frame cannot',async t=>{
 const {smoothTiles}=await freshModule('src/lib/smoothTiles.ts');
 const layers=new Set(['event-hover-aura','event-cells']);let url,port,renderCount=0,handle;
 const map={on(){},off(){},getLayer:k=>layers.has(k),addLayer:l=>layers.add(l.id),removeLayer:k=>layers.delete(k),
   getSource:()=>url,addSource:(_,src)=>url=src.tiles[0],removeSource:()=>url=undefined,setLayoutProperty(){}};
 const s=smoothTiles(map,{postMessage:m=>{port=m.port;}},{addProtocol:(_,h)=>handle=h,removeProtocol(){}});
 t.after(()=>{s.dispose();port.close();});
 port.onmessage=({data})=>{renderCount++;port.postMessage({id:data.id,png:Uint8Array.of(renderCount).buffer});};
 const read=async()=>new Uint8Array((await handle({url:url.replace('{z}/{x}/{y}','0/0/0')},new AbortController())).data)[0];
 const a={},b={};
 s.frame(1,a);assert.equal(await read(),1);
 s.frame(2,b);assert.equal(await read(),2);
 s.frame(3,a);assert.equal(await read(),1);assert.equal(renderCount,2);
});
