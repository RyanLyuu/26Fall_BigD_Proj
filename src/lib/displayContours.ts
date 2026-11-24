// All coordinates here are in grid cells. This module consumes immutable
// memberships; its partitions are for painting only. Label 0 is background.
type Pt = [number,number];
const corners:Pt[]=[[0,0],[1,0],[1,1],[0,1]];
const across:Pt[]=[[0,-1],[1,0],[0,1],[-1,0]];
const clamp=(x:number,lo:number,hi:number)=>Math.max(lo,Math.min(hi,x));
type Chord={start:number;end:number;a:Pt;b:Pt;left:number;right:number};
type Layout={chords:Chord[];bottom:number;bottomRight:number;cut:number};
export type Curve={points:Pt[];left:number;right:number};
export type Patch={curves:Curve[];bottom:number;bottomRight:number;cut:number};

// Viewport-local caches must not grow to the size of a global frame while
// the user rotates. Keep two generations so adjacent tiles can reuse work.
export function gridCache<T>(limit:number){
  let recent=new Map<number,T>(),previous=new Map<number,T>();
  return {
    get:(key:number)=>recent.has(key)?recent.get(key):previous.get(key),
    set(key:number,value:T){
      if(recent.size>=limit){previous=recent;recent=new Map();}
      recent.set(key,value);
    },
  };
}

export function createContours(label:(i:number,j:number)=>number, period:number, sigma:number){
  const key=(i:number,j:number)=>j*period+(i%period+period)%period;
  const strengths=gridCache<number>(16384),layouts=gridCache<Layout>(4096),patches=gridCache<Patch>(4096);
  const samples:[number,number][]=[];
  let weights=0;
  for(let y=-2;y<=2;y++)for(let x=-2;x<=2;x++){
    const weight=Math.exp(-(x*x+y*y)/(2*sigma*sigma));
    samples.push([(y+3)*7+x+3,weight]);weights+=weight;
  }
  const neighbourhood=new Int32Array(49);
  // Signed Euclidean distance to the union of square cells, truncated at
  // 1.5 cells. Only the 8 neighbours can be closer than that distance.
  function strength(i:number,j:number,own:number){
    const k=key(i,j),cached=strengths.get(k);if(cached!==undefined)return cached;
    // The 25 distance samples overlap. Read each of the 49 source labels
    // once rather than repeating grid lookups for every sample's neighbours.
    for(let y=0,p=0;y<7;y++)for(let x=0;x<7;x++)neighbourhood[p++]=label(i+x-3,j+y-3);
    let sum=0;
    for(const [p,w] of samples){
      const inside=neighbourhood[p]===own;
      const dist=(neighbourhood[p-1]===own)!==inside||(neighbourhood[p+1]===own)!==inside
        ||(neighbourhood[p-7]===own)!==inside||(neighbourhood[p+7]===own)!==inside ? .5 :
        (neighbourhood[p-8]===own)!==inside||(neighbourhood[p-6]===own)!==inside
        ||(neighbourhood[p+8]===own)!==inside||(neighbourhood[p+6]===own)!==inside ? Math.SQRT1_2 : 1.5;
      sum+=(inside?dist:-dist)*w;
    }
    const v=Math.max(.15,sum/weights);strengths.set(k,v);return v;
  }
  function layout(i:number,j:number):Layout{
    const k=key(i,j),cached=layouts.get(k);if(cached)return cached;
    const ids=corners.map(([x,y])=>label(i+x,j+y)), edges:number[]=[],pts:Pt[]=[];
    const pinned=ids.includes(-1);
    for(let e=0;e<4;e++){
      const n=(e+1)%4;if(ids[e]===ids[n])continue;
      const [x,y]=corners[e],[u,v]=corners[n],dx=u-x,dy=v-y;
      const a=strength(i+x,j+y,ids[e]),b=strength(i+u,j+v,ids[n]);
      let t=clamp(a/(a+b),.28,.72);
      // Don't displace a crossing towards a cell that's only one cell thick.
      if(label(i+x-dx,j+y-dy)!==ids[e])t=Math.max(.5,t);
      if(label(i+u+dx,j+v+dy)!==ids[n])t=Math.min(.5,t);
      const [sx,sy]=across[e];
      if(pinned||label(i+x+sx,j+y+sy)===-1||label(i+u+sx,j+v+sy)===-1)t=.5;
      pts[e]=[x+t*dx,y+t*dy];edges.push(e);
    }
    const chords:Chord[]=[];
    function connect(start:number,end:number){
      chords.push({start,end,a:pts[start],b:end<0?[.5,.5]:pts[end],left:ids[start],right:ids[(start+1)%4]});
    }
    if(pinned){for(const e of edges)connect(e,-1);}
    else if(edges.length===2)connect(edges[0],edges[1]);
    else if(edges.length===4 && ((ids[0]===0&&ids[2]===0)||(ids[1]===0&&ids[3]===0))){
      // Never stitch diagonal event cells across water, even if their IDs differ.
      for(let c=0;c<4;c++)if(ids[c])connect((c+3)%4,c);
    }else{
      // Three-way junctions and fully occupied checkerboards retain one
      // shared junction; we do not choose a winning event to bridge a diagonal.
      for(const e of edges)connect(e,-1);
    }
    const l={chords,bottom:ids[0],bottomRight:ids[1],cut:pts[0]?.[0]??1};
    layouts.set(k,l);return l;
  }
  function control(i:number,j:number,edge:number,a:Pt,b:Pt):Pt {
    if(edge<0)return [a[0]+(b[0]-a[0])/3,a[1]+(b[1]-a[1])/3];
    const [dx,dy]=across[edge],op=(edge+2)%4;
    const neighbor=layout(i+dx,j+dy).chords.find(c=>c.start===op||c.end===op)!;
    const prev=neighbor.start===op?neighbor.b:neighbor.a;
    const ax=b[0]-a[0],ay=b[1]-a[1],len=Math.hypot(ax,ay);
    const bx=a[0]-prev[0]-dx,by=a[1]-prev[1]-dy,other=Math.hypot(bx,by);
    const tx=ax/len+bx/other,ty=ay/len+by/other,scale=len/(3*(Math.hypot(tx,ty)||1));
    // Controls stay in the endpoint rectangle: both coordinates remain
    // monotonic, so a curve cannot loop or cross a protected centre.
    return [clamp(a[0]+tx*scale,Math.min(a[0],b[0]),Math.max(a[0],b[0])),
      clamp(a[1]+ty*scale,Math.min(a[1],b[1]),Math.max(a[1],b[1]))];
  }
  function patch(i:number,j:number):Patch{
    const k=key(i,j),cached=patches.get(k);if(cached)return cached;
    const l=layout(i,j),curves=l.chords.map(({a,b,start,end,left,right})=>{
      // Radial chords at multiclass junctions share an exact endpoint.
      const points:Pt[]=[a];
      if(end>=0){
        const p=control(i,j,start,a,b),q=control(i,j,end,b,a);
        for(let s=1;s<8;s++){const t=s/8,u=1-t;
          points.push([0,1].map(n=>u*u*u*a[n]+3*u*u*t*p[n]+3*u*t*t*q[n]+t*t*t*b[n]) as Pt);}
      }
      points.push(b);return {points,left,right};
    });
    const result={curves,bottom:l.bottom,bottomRight:l.bottomRight,cut:l.cut};patches.set(k,result);return result;
  }
  return patch;
}

// The directed paths have their left/right memberships attached. Cast a ray
// from the bottom edge and take the last boundary crossed before the query.
export function labelAt(p:Patch,x:number,y:number){
  let id=x<p.cut?p.bottom:p.bottomRight,closest=-1;
  for(const c of p.curves){
    const pts=c.points;
    if((pts[0][0]>x)===(pts[pts.length-1][0]>x))continue;
    for(let t=1;t<pts.length;t++){
      const a=pts[t-1],b=pts[t];
      if((a[0]>x)===(b[0]>x))continue;
      const h=a[1]+(x-a[0])*(b[1]-a[1])/(b[0]-a[0]);
      if(h<=y&&h>=closest){id=b[0]>a[0]?c.left:c.right;closest=h;}
    }
  }
  return id;
}
