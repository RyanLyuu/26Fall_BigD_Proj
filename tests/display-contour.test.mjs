import test from 'node:test';
import assert from 'node:assert/strict';
import {freshModule} from './helpers/startup.mjs';
const {createDisplaySurface}=await freshModule('src/lib/smoothGrid.ts');
const cell=(x,y,value=1,id='A')=>({longitude:x,latitude:y,valid:true,affectedFraction:1,eventIds:[id],combination:'thetao',measurements:{intensity:value}});
const frame=cells=>({resolutionDegrees:1,cells,colorMetric:'standardizedThresholdExcess'});
const pixel=(s,x,y)=>s.raster({west:x-1e-7,east:x+1e-7,south:y-1e-7,north:y+1e-7,width:1,height:1});
test('diagonal coastline follows its direction across cells, for both display scales',()=>{
 const cells=[];for(let x=-4;x<=4;x++)for(let y=-4;y<=x;y++)cells.push(cell(x,y));
 for(const sigma of [.5,.8]){
  const s=createDisplaySurface(frame(cells),sigma);
  for(let x=-1;x<1;x+=.04){
   assert.equal(pixel(s,x,x+.47)[3],255);
   assert.equal(pixel(s,x,x+.53)[3],0);
  }
 }
});
test('contour preserves each center, a one-cell neck, a one-cell channel and a hole',()=>{
 const cells=[],keys=new Set();
 for(let x=0;x<11;x++)for(let y=0;y<5;y++){
   if(x===7||(x===3&&y!==2)||(x===1&&y===2))continue;
   cells.push(cell(x,y));keys.add(x+','+y);
 }
 const s=createDisplaySurface(frame(cells),.8);
 for(let x=-1;x<12;x++)for(let y=-1;y<6;y++)assert.equal(pixel(s,x,y)[3],keys.has(x+','+y)?255:0);
 for(let t=0;t<4;t+=.1){assert.equal(pixel(s,7,t)[3],0);assert.equal(pixel(s,2+t,2)[3],255);}
});
test('interior interpolation follows a smooth peak without overshoot or shifting the measured center',()=>{
 const cells=[];for(let j=-2;j<=2;j++)for(let i=-2;i<=2;i++)cells.push(cell(i,j,i===0?2:0));
 const s=createDisplaySurface(frame(cells));
 assert.deepEqual([...pixel(s,0,0)],[216,76,50,255]);
 assert.ok(pixel(s,.25,0)[1]<112,'peak should have a smooth horizontal tangent, not a linear cusp');
 assert.deepEqual([...pixel(s,1,0)],[253,228,220,255]);
});
test('adjacent event IDs share one interface in their outlines and no transparent crack',()=>{
 const cells=[];for(let x=-3;x<=3;x++)for(let y=-3;y<=3;y++)cells.push(cell(x,y,x>=y?0:2,x>=y?'A':'B'));
 const s=createDisplaySurface(frame(cells));
 const interior=id=>s.boundary(id).features.map(f=>f.geometry.coordinates).filter(ps=>ps.every(([x,y])=>Math.abs(x)<2&&Math.abs(y)<2));
 assert.ok(interior('A').length);
 const paths=id=>interior(id).map(p=>JSON.stringify(p)).sort();
 assert.deepEqual(paths('A'),paths('B'));
 for(let t=-1;t<=1;t+=.08){
  assert.deepEqual([...pixel(s,t,t+.45)],[253,228,220,255]);assert.deepEqual([...pixel(s,t,t+.55)],[216,76,50,255]);
 }
});
test('explicitly invalid cells stay empty even at their corners',()=>{
 const cells=[];for(let x=-2;x<=2;x++)for(let y=-2;y<=2;y++)cells.push({...cell(x,y),valid:x!==0||y!==0});
 const s=createDisplaySurface(frame(cells));
 for(const x of [-.49,0,.49])for(const y of [-.49,0,.49])assert.equal(pixel(s,x,y)[3],0);
});
test('interior cubic and incomplete stencils agree along their common edge',()=>{
 const cells=[];for(let y=-1;y<=2;y++)for(let x=-1;x<=2;x++)cells.push(cell(x,y,y===0?2:0));
 const s=createDisplaySurface(frame(cells));
 const a=pixel(s,1-.00001,.25),b=pixel(s,1+.00001,.25);
 for(let n=0;n<4;n++)assert.ok(Math.abs(a[n]-b[n])<=1,'visible seam between cubic and linear interpolation');
});
test('diagonal cells with different memberships leave an open water passage',()=>{
 const s=createDisplaySurface(frame([cell(0,0,1,'A'),cell(1,1,2,'B')]));
 for(const d of [-.03,0,.03])assert.equal(pixel(s,.5+d,.5+d)[3],0);
});
