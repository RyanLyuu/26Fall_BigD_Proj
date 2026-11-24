import type {FeatureCollection, LineString} from 'geojson';
import {createContours,gridCache,labelAt} from './displayContours';
import {eventLayers} from './eventLayers';
import type {OceanGridFrame} from '../types';

const ramps = eventLayers.map(l => l.colors.map(hex => [1,3,5].map(i => parseInt(hex.slice(i,i+2),16))));
const categories = new Map(eventLayers.map((l,i) => [l.key,i]));
export type RasterWindow = {west:number;east:number;south:number;north:number;width:number;height:number};
export function tileWindow(z:number,x:number,y:number):RasterWindow {
  const n=2**z,lat=(row:number)=>Math.atan(Math.sinh(Math.PI*(1-2*row/n)))*180/Math.PI;
  return {west:x/n*360-180,east:(x+1)/n*360-180,north:lat(y),south:lat(y+1),width:256,height:256};
}

function lattice(frame:OceanGridFrame) {
  const d=frame.resolutionDegrees, period=Math.round(360/d);
  const ox=frame.cells[0]?.longitude??0, oy=frame.cells[0]?.latitude??0;
  const wrap=(i:number)=>i>=0&&i<period?i:(i%period+period)%period;
  return {ox,oy,d,period,wrap};
}

type Node={category:number; membership:number; value:number|null};
type Row=Array<Node|undefined>;

// A shape-preserving cubic Hermite interpolant. Zero slope at extrema and
// harmonic slopes elsewhere prevent overshoot between measured centres.
function monotone(a:number,b:number,c:number,d:number,t:number){
  const slope=(u:number,v:number)=>u*v>0?2*u*v/(u+v):0;
  return b+t*((c-b)*t*(3-2*t)+(1-t)*((1-t)*slope(b-a,c-b)-t*slope(c-b,d-c)));
}

export function createDisplaySurface(frame:OceanGridFrame,sigma:.5|.8=.5) {
  const {ox,oy,d,wrap,period}=lattice(frame);
  const rows=new Map<number,Row>(), memberships=new Map<string,number>();
  const memberIds:string[][]=[[]];
  const key=(i:number,j:number)=>j*period+wrap(i);
  // For a 0.25° globe the dense label plane is about 4 MiB. Contour
  // neighbourhoods read it directly instead of chasing sparse row objects.
  const minRow=Math.floor((-90-oy)/d)*period,maxRow=Math.ceil((90-oy)/d)*period;
  const size=maxRow-minRow+period;
  const labels=Number.isSafeInteger(size)&&size>0&&size<=4_000_000?new Int32Array(size):new Map<number,number>();
  const readLabel=labels instanceof Int32Array?(k:number)=>labels[k-minRow]??0:(k:number)=>labels.get(k)??0;
  const writeLabel=labels instanceof Int32Array?(k:number,id:number)=>{labels[k-minRow]=id;}:(k:number,id:number)=>{labels.set(k,id);};
  const intensity=frame.colorMetric==='standardizedThresholdExcess';
  const occupied:{i:number;j:number;id:number}[]=[];
  let previous:typeof frame.cells[number]|undefined,previousId=0;
  for(const c of frame.cells){
    const j=Math.round((c.latitude-oy)/d),i=wrap(Math.round((c.longitude-ox)/d));
    const k=j*period+i;
    if(!c.valid){if(!readLabel(k))writeLabel(k,-1);continue;}
    if(c.affectedFraction===0)continue;
    let row=rows.get(j);if(!row)rows.set(j,row=[]);
    let id=previousId;
    if(!previous||c.combination!==previous.combination
      ||(c.eventIds!==previous.eventIds&&(c.eventIds.length!==previous.eventIds.length
        ||!c.eventIds.every((event,n)=>event===previous!.eventIds[n])))){
      const ids=[...c.eventIds].sort(),signature=JSON.stringify([c.combination,...ids]);
      id=memberships.get(signature)??memberIds.length;
      if(id===memberIds.length){memberships.set(signature,id);memberIds.push(ids);}
    }
    previous=c;previousId=id;
    writeLabel(k,id);
    row[i]={category:categories.get(c.combination)!,membership:id,
      value:intensity ? c.intensity??c.measurements?.intensity??null : c.affectedFraction==null?null:(c.affectedFraction-.25)*4};
    occupied.push({i,j,id});
  }
  const at=(i:number,j:number)=>rows.get(j)?.[wrap(i)];
  const label=(i:number,j:number)=>readLabel(key(i,j));
  const patch=createContours(label,period,sigma);
  // Cache valid 4x4 stencils per interior patch. Missing intensities and
  // membership changes use the conservative, connected bilinear fallback.
  const stencils=gridCache<{v:number[];edges:number}|null>(8192);
  function stencil(i:number,j:number,id:number){
    const k=key(i,j),cached=stencils.get(k);if(cached!==undefined)return cached;
    const values:number[]=[];
    for(let y=j-1;y<=j+2;y++)for(let x=i-1;x<=i+2;x++){
      const n=at(x,y);if(n?.membership!==id||n.value==null){stencils.set(k,null);return null;}
      values.push(n.value);
    }
    const valid=(x:number,y:number)=>{const n=at(x,y);return n?.membership===id&&n.value!=null;};
    let edges=0;
    for(let z=-1;z<=2;z++){
      if(!valid(i-2,j+z))edges|=1;if(!valid(i+3,j+z))edges|=2;
      if(!valid(i+z,j-2))edges|=4;if(!valid(i+z,j+3))edges|=8;
    }
    const result={v:values,edges};stencils.set(k,result);return result;
  }
  const raster=({west,east,south,north,width,height}:RasterWindow,smooth=true)=>{
    const out=new Uint8ClampedArray(width*height*4);
    const merc=(lat:number)=>Math.asinh(Math.tan(lat*Math.PI/180));
    const top=merc(north), step=(merc(south)-top)/height;
    const gy=(y:number)=>(Math.atan(Math.sinh(top+y*step))*180/Math.PI-oy)/d;
    // At overview a texel spans several native cells; integrate its area
    // before downsampling. Two samples per axis handle close-up edge AA.
    const samples=(span:number)=>smooth?Math.min(12,Math.max(2,Math.ceil(2*Math.abs(span)))):1;
    const nx=samples((east-west)/width/d);
    const columns=Array.from({length:width*nx},(_,k)=>{
      const gx=(west+(east-west)*(k+.5)/(width*nx)-ox)/d,i=Math.round(gx);
      return {i:wrap(i),adj:wrap(i+(gx>=i?1:-1)),dx:Math.abs(gx-i),left:Math.floor(gx),u:gx-Math.floor(gx)};
    });
    // Accumulate by category so an overview pixel cannot invent a mixed-event hue.
    const stride=ramps.length*4,bins=new Float64Array(width*stride);
    for(let y=0;y<height;y++){
      const ny=samples(gy(y+1)-gy(y));
      bins.fill(0);
      for(let sy=0;sy<ny;sy++){
        const g=gy(y+(sy+.5)/ny),j=Math.round(g),dy=Math.abs(g-j);
        const row=rows.get(j),adjRow=rows.get(j+(g>=j?1:-1));
        if(!row&&!adjRow)continue;
        const bottom=Math.floor(g),fy=g-bottom;
        for(let k=0;k<columns.length;k++){
          const {i,adj,dx,left,u}=columns[k];
          let c=row?.[i],h=row?.[adj],v=adjRow?.[i],q=adjRow?.[adj],wx=dx,wy=dy;
          if(!c&&!h&&!v&&!q)continue;
          const uniform=c && h?.membership===c.membership && v?.membership===c.membership && q?.membership===c.membership;
          if(smooth&&!uniform){
            const id=labelAt(patch(left,bottom),u,fy);
            if(id<=0)continue;
            if(c?.membership!==id){
              if(h?.membership===id&&(v?.membership!==id||dx>=dy)){[c,h,v,q]=[h,c,q,v];wx=1-dx;}
              else if(v?.membership===id){[c,h,v,q]=[v,q,c,h];wy=1-dy;}
              else {[c,h,v,q]=[q,v,h,c];wx=1-dx;wy=1-dy;}
            }
          }
          if(!c)continue;
          let value=c.value;
          const st=smooth&&uniform&&value!=null?stencil(left,bottom,c.membership):null;
          if(st){
            const {v:a,edges}=st;
            const row=(b:number)=>monotone(a[b],a[b+1],a[b+2],a[b+3],u);
            value=monotone(row(0),row(4),row(8),row(12),fy);
            if(edges){
              // Agree with the linear interpolant along any edge shared with
              // an incomplete stencil, including tile seams.
              const f=Math.min(1,edges&1?4*u:1,edges&2?4*(1-u):1,edges&4?4*fy:1,edges&8?4*(1-fy):1);
              const linear=(1-fy)*((1-u)*a[5]+u*a[6])+fy*((1-u)*a[9]+u*a[10]);
              value=linear+(value-linear)*f*f*(3-2*f);
            }
          }else if(smooth && value!=null){
            const hx=h?.membership===c.membership&&h.value!=null,vy=v?.membership===c.membership&&v.value!=null;
            let weight=(1-wx)*(1-wy),sum=weight*value;
            if(hx){const w=wx*(1-wy);sum+=w*h!.value!;weight+=w;}
            if(vy){const w=(1-wx)*wy;sum+=w*v!.value!;weight+=w;}
            if((hx||vy)&&q?.membership===c.membership&&q.value!=null){const w=wx*wy;sum+=w*q.value;weight+=w;}
            value=sum/weight;
          }
          const b=Math.floor(k/nx)*stride+c.category*4;
          bins[b]++;
          if(intensity && value==null){bins[b+1]+=199;bins[b+2]+=205;bins[b+3]+=213;continue;}
          const ramp=ramps[c.category],t=Math.max(0,Math.min(2,value??1)),s=t<1?0:1;
          for(let n=0;n<3;n++)bins[b+1+n]+=ramp[s][n]+(ramp[s+1][n]-ramp[s][n])*(t-s);
        }
      }
      for(let x=0;x<width;x++){
        const base=x*stride;let best=base,total=0;
        for(let b=base;b<base+stride;b+=4){total+=bins[b];if(bins[b]>bins[best])best=b;}
        if(!total)continue;
        const p=(y*width+x)*4;
        for(let n=0;n<3;n++)out[p+n]=Math.round(bins[best+1+n]/bins[best]);
        out[p+3]=255*total/(nx*ny);
      }
    }
    return out;
  };
  function boundary(eventId:string):FeatureCollection<LineString>{
    const ids=new Set(memberIds.flatMap((list,id)=>list.includes(eventId)?[id]:[]));
    const patches=new Set<number>();
    for(const {i,j,id} of occupied)if(ids.has(id)){
      for(const y of [j-1,j])for(const x of [i-1,i])patches.add(key(x,y));
    }
    const features:FeatureCollection<LineString>['features']=[];
    function emit(points:number[][]){
      let line:number[][]=[];
      const flush=()=>{if(line.length>1)features.push({type:'Feature',properties:{},geometry:{type:'LineString',coordinates:line}});};
      for(let i=1;i<points.length;i++){
        const [a,b]=[points[i-1],points[i]], band=Math.floor(((a[0]+b[0])/2+180)/360);
        const lon=(p:number[])=>p[0]-band*360;
        const seam=lon(a)<-180||lon(b)<-180?-180:lon(a)>180||lon(b)>180?180:null;
        if(seam!==null){
          const lat=a[1]+(b[1]-a[1])*(seam-lon(a))/(lon(b)-lon(a));
          const shift=lon(a)<-180?360:lon(a)>180?-360:0;
          if(!line.length)line.push([lon(a)+shift,a[1]]);
          line.push([seam+shift,lat]);flush();
          const other=shift?0:-Math.sign(seam)*360;
          line=[[seam+other,lat],[lon(b)+other,b[1]]];
        }else{
          if(line.length&&Math.abs(line[line.length-1][0]-lon(a))>180){flush();line=[];}
          if(!line.length)line.push([lon(a),a[1]]);
          line.push([lon(b),b[1]]);
        }
      }
      flush();
    }
    for(const key of patches){
      const j=Math.floor(key/period),i=wrap(key);
      if(ids.has(label(i,j))&&ids.has(label(i+1,j))&&ids.has(label(i+1,j+1))&&ids.has(label(i,j+1)))continue;
      for(const c of patch(i,j).curves)if(ids.has(c.left)!==ids.has(c.right))
        emit(c.points.map(([x,y])=>[ox+(i+x)*d,Math.max(-90,Math.min(90,oy+(j+y)*d))]));
    }
    return {type:'FeatureCollection',features};
  }
  return {raster,boundary};
}

export const createIntensityRaster=(frame:OceanGridFrame)=>createDisplaySurface(frame).raster;
export const roundedEventBoundary=(frame:OceanGridFrame,eventId:string)=>createDisplaySurface(frame).boundary(eventId);
