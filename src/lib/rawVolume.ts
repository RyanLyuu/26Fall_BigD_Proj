import {MemoryCache, requestJSON} from './analysisRequests';
import type {CacheIndex,OceanEvent} from '../types';

export type VolumePoint=[number,number,number];
export type VolumeBounds=[number,number,number,number]; // west, east (unwrapped), south, north
export interface RawVolume {
  base:string; eventId:string; code:number; bounds:VolumeBounds; dates:string[]; depths:number[];
}
const stage='raw_threshold_exceedances';
type Manifest={version:number;gridStage:string;dates:string[];depths:number[];events:Record<string,number[]>};
const indices=new MemoryCache<Manifest>(8*1024*1024,12);
const pointsCache=new MemoryCache<VolumePoint[]>(32*1024*1024,32);
const dateRE=/^\d{4}-\d{2}-\d{2}$/;
function volumeSource(event:OceanEvent) {
  const url=event.detailUrl?.match(/^(\/api\/analysis-objects\/([a-f0-9]{24})\/)([\w-]+)\.json$/);
  return url&&url[3]===event.eventId?{base:url[1],object:url[2]}:null;
}
export function rawVolumePublished(index:Pick<CacheIndex,'rawVolumeVersion'|'rawVolumeObjects'>|null,event:OceanEvent){
  const ref=volumeSource(event);
  return !!ref&&(index?.rawVolumeVersion===1||index?.rawVolumeObjects?.includes(ref.object)===true);
}
export async function getRawVolume(event:OceanEvent,signal?:AbortSignal):Promise<RawVolume>{
  signal?.throwIfAborted();
  const ref=volumeSource(event);
  if(!ref)throw Error('所选事件缺少原始格点索引。');
  const {base}=ref;
  let index=indices.get(base);
  if(!index){
    index=await requestJSON<Manifest>(base+'raw-volume-index-v1.json',signal);
    if(index?.version!==1||index.gridStage!==stage||!Array.isArray(index.dates)||!index.dates.every(d=>dateRE.test(d))
      ||!Array.isArray(index.depths)||!index.depths.length||!index.depths.every(z=>Number.isFinite(z)&&z>=0)
      ||!index.events||typeof index.events!=='object')throw Error('原始格点索引格式不符。');
    indices.set(base,index,256+Object.keys(index.events).length*200);
  }
  const box=index.events[event.eventId];
  if(!Array.isArray(box)||box.length!==4||!box.every(Number.isFinite))throw Error('原始格点索引中没有该事件的空间范围。');
  const [west,south,east,north]=box;
  if(Math.abs(west)>180||Math.abs(east)>180||south< -90||north>90||south>north)throw Error('事件空间范围无效。');
  const dates=[...new Set(index.dates.filter(d=>d>=event.startTime&&d<=event.endTime))].sort();
  if(!dates.length)throw Error('事件时段内没有已发布的原始切片。');
  const bits={thetao:1,o2:2,ph:4}, code=event.variables.reduce((mask,v)=>mask|bits[v],0);
  if(!code)throw Error('未知的事件要素。');
  return {base,eventId:event.eventId,code,dates,depths:[...new Set(index.depths)].sort((a,b)=>a-b),
    bounds:[west,east<west?east+360:east,south,north]};
}

export function initialVolumeDate(dates:string[],current:string){
  if(!current||dates.includes(current))return current||dates[0];
  const t=Date.parse(current);
  return dates.reduce((nearest,d)=>Math.abs(Date.parse(d)-t)<Math.abs(Date.parse(nearest)-t)?d:nearest,dates[0]);
}

export async function getRawPoints(volume:RawVolume,date:string,signal?:AbortSignal):Promise<VolumePoint[]>{
  signal?.throwIfAborted();
  if(!volume.dates.includes(date))throw Error('日期超出该事件的切片范围。');
  const key=volume.base+volume.eventId+'/'+date, hit=pointsCache.get(key);
  if(hit)return hit;
  const data=await requestJSON<{version:number;gridStage:string;date:string;cells:number[][]}>(volume.base+date+'-raw-volume-v1.json',signal);
  if(data?.version!==1||data.gridStage!==stage||data.date!==date||!Array.isArray(data.cells))throw Error('原始格点与所选日期不符。');
  const [west,east,south,north]=volume.bounds;
  const depths=new Set(volume.depths),points:VolumePoint[]=[];
  for(const row of data.cells){
    if(!Array.isArray(row)||row.length!==4)throw Error('原始格点数据不完整。');
    const [x,y,z,code]=row;
    if(!Number.isFinite(x)||Math.abs(x)>180||!Number.isFinite(y)||Math.abs(y)>90||!depths.has(z)
       ||!Number.isInteger(code)||code<1||code>7)throw Error('原始格点坐标或要素无效。');
    const lon=x<west?x+360:x;
    if(lon>=west&&lon<=east&&y>=south&&y<=north&&(code&volume.code)===volume.code)points.push([lon,y,z]);
  }
  pointsCache.set(key,points,256+points.length*96);
  return points;
}
