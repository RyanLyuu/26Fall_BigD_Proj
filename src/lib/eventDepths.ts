import type {CacheFrame,CacheIndex,OceanEvent} from '../types';
import {getJSON,objectURL} from './analysisApi';
import {MemoryCache} from './analysisRequests';

const results=new MemoryCache<number[]>(256*1024,512);

// IDs are local to a published object. Never substitute a matching colour,
// an event with the same suffix, or the min/max depth in the catalogue.
export async function eventDepthsOnDate(index:CacheIndex,mode:CacheFrame['mode'],date:string,event:OceanEvent,signal?:AbortSignal):Promise<number[]|null>{
  signal?.throwIfAborted();
  const object=event.detailUrl?.match(/^\/api\/analysis-objects\/([a-f0-9]{24})\//)?.[1];
  if(!object)return null;
  const key=JSON.stringify([index.revision,mode,date,object,event.eventId]);
  const hit=results.get(key);if(hit)return hit;
  const slices=index.frames.filter(f=>f.mode===mode&&f.date===date&&f.depth>=event.depthRange[0]&&f.depth<=event.depthRange[1]);
  const candidates=slices.flatMap(f=>{
    const tile=f.tiles.find(t=>t.object===object);
    return tile?[{depth:f.depth,tile,empty:f.anomalyCells===0||tile.anomalyCells===0}]:[];
  });
  if(!candidates.length)return null; // No matching publication, not evidence of zero occupied cells.
  const active:number[]=[];
  for(const {depth,tile,empty} of candidates){
    signal?.throwIfAborted();
    if(empty)continue;
    const data=await getJSON<{gridStage:string;time:string;depth:number;cells:unknown[]}>(objectURL(tile,tile.name+'-native'),signal);
    if(data.gridStage!=='ocetrac_processed_events'||data.time!==date||data.depth!==depth||!Array.isArray(data.cells))
      throw new Error('水层分片与所选日期或深度不一致');
    let present=false;
    for(const row of data.cells){
      if(!Array.isArray(row)||!Array.isArray(row[3]))throw new Error('格点缺少事件归属');
      if(row[4]!==0&&row[3].includes(event.eventId)){present=true;break;}
    }
    if(present)active.push(depth);
  }
  signal?.throwIfAborted();
  active.sort((a,b)=>a-b);results.set(key,active,256+8*active.length);return active;
}
