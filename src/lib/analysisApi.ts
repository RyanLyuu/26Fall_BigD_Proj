import { requestJSON, MemoryCache } from './analysisRequests';
import { analysisStorage } from './analysisStorage';
import type { CacheIndex, CacheTile, OceanEvent, OceanGridCell, EventCombination } from '../types';

export const combinations: Record<number, EventCombination> = {1:'thetao',2:'o2',4:'ph',3:'thetao_o2',5:'thetao_ph',6:'o2_ph',7:'thetao_o2_ph'};
export const getJSON=requestJSON;
export function objectURL(tile:CacheTile, name:string) { return `/api/analysis-objects/${tile.object}/${name}.json`; }
export async function getIndex(signal?:AbortSignal, current?:CacheIndex|(()=>CacheIndex|undefined)) {
  const latest = await getJSON<{revision:string;index:string}>('/api/analysis/latest.json', signal);
  if (!/^[a-f0-9]{24}$/.test(latest.revision) || latest.index !== `generations/${latest.revision}.json`) throw new Error('缓存版本无效');
  const existing=typeof current==='function'?current():current;
  if (existing?.revision===latest.revision) return existing;
  const index = await getJSON<CacheIndex>(`/api/analysis/${latest.index}`, signal);
  if (index.schema !== 1 || index.revision !== latest.revision || !index.frames.length) throw new Error('没有可用的完整分析缓存');
  if(index.gridStage!=='ocetrac_processed_events') throw new Error('服务器尚未发布 Ocetrac 处理后的事件缓存');
  return index;
}
type CompactCell = [number,number,number,string[],number|null];
type ValueCell = [number,number,number,number,number,number,number,number,number|null,number|null,number|null,number|null];
type NativeData={cells:CompactCell[];gridStage:string;time:string;depth:number};
type ValuesData={version:number;metric:string;time:string;depth:number;cells:ValueCell[]};
const tileCache=new MemoryCache<OceanGridCell[]>(192*1024*1024);
function decodeTile(frame:NativeData,data:ValuesData|undefined,valuesVersion?:number):OceanGridCell[] {
  if(frame.gridStage!=='ocetrac_processed_events'||!Array.isArray(frame.cells)||frame.cells.some(([lon,lat,code,ids,fraction])=>!Number.isFinite(lon)||!Number.isFinite(lat)||Math.abs(lon)>180||Math.abs(lat)>90||!combinations[code]||!Array.isArray(ids)||!ids.length||ids.some(id=>typeof id!=='string'||!id)||(fraction!==null&&(!Number.isFinite(fraction)||fraction<0||fraction>1)))) {
    throw new Error('空间缓存未通过边界或数值校验；保留上次结果，等待服务器重新发布');
  }
  const cells:OceanGridCell[]=frame.cells.map(([longitude,latitude,code,eventIds,fraction])=>({longitude,latitude,combination:combinations[code],eventIds,affectedFraction:fraction,valid:true}));
  if(valuesVersion===1) {
    if(!data) throw new Error('事件数值缓存缺失');
    if(data.version!==1||data.metric!=='mean_positive_threshold_excess_std'||data.time!==frame.time||data.depth!==frame.depth||!Array.isArray(data.cells)||data.cells.length!==cells.length) throw new Error('事件数值缓存与最终格点不一致');
    data.cells.forEach((row,i)=>{
      if(!Array.isArray(row)||row.length!==12||row[0]!==cells[i].longitude||row[1]!==cells[i].latitude||row.slice(0,8).some(v=>!Number.isFinite(v))||row.slice(8,11).some(v=>v!==null&&(!Number.isFinite(v)||v<=0))||(row[11]!==null&&(!Number.isFinite(row[11])||row[11]<0))) throw new Error('事件数值缓存未通过校验');
      cells[i].measurements={values:[row[2],row[3],row[4]],thresholds:[row[5],row[6],row[7]],referenceStd:[row[8],row[9],row[10]],intensity:row[11]};
    });
  }
  return cells;
}
async function getTileCells(tile:CacheTile,signal?:AbortSignal,valuesVersion?:number):Promise<OceanGridCell[]> {
  signal?.throwIfAborted();
  const key=`tile-v1:${tile.object}:${tile.name}:values-${valuesVersion??0}`;
  const cached=tileCache.get(key);
  if(cached)return cached;
  try {
    const saved=await analysisStorage.get(key) as {frame:NativeData;data?:ValuesData}|undefined;
    signal?.throwIfAborted();
    if(saved) {
      const cells=decodeTile(saved.frame,saved.data,valuesVersion);
      tileCache.set(key,cells,cells.length*400);return cells;
    }
  } catch {signal?.throwIfAborted();}
  const [frame,data]=await Promise.all([
    getJSON<NativeData>(objectURL(tile,`${tile.name}-native`),signal),
    valuesVersion===1?getJSON<ValuesData>(objectURL(tile,`${tile.name}-values-v1`),signal):Promise.resolve(undefined),
  ]);
  signal?.throwIfAborted();
  const cells=decodeTile(frame,data,valuesVersion);
  tileCache.set(key,cells,cells.length*400);
  void analysisStorage.set(key,{frame,data},cells.length*220).catch(()=>{});
  return cells;
}
/** Keep the measured grid at every zoom. Bound requests, not spatial resolution. */
export async function getCells(tiles:CacheTile[], signal?:AbortSignal, valuesVersion?:number, onProgress?:(completed:number,total:number)=>void):Promise<OceanGridCell[]> {
  const results:OceanGridCell[][]=new Array(tiles.length);
  let next=0, completed=0;
  onProgress?.(0,tiles.length);
  await Promise.all(Array.from({length:Math.min(4,tiles.length)},async()=>{
    while(next<tiles.length){
      signal?.throwIfAborted();
      const index=next++;
      results[index]=await getTileCells(tiles[index],signal,valuesVersion);
      onProgress?.(++completed,tiles.length);
    }
  }));
  return results.flat();
}
const catalogues=new MemoryCache<OceanEvent[]>(32*1024*1024,100);
export async function getCatalogue(tile:CacheTile,options?:{signal?:AbortSignal}):Promise<OceanEvent[]> {
  const signal=options?.signal;
  signal?.throwIfAborted();
  const cached=catalogues.get(tile.object);
  if(cached)return cached;
  const events=await getJSON<OceanEvent[]>(objectURL(tile,'events'),signal);
  if(!Array.isArray(events))throw new Error('事件目录格式无效');
  const result=events.map(event=>({...event,detailUrl:objectURL(tile,event.eventId)}));
  catalogues.set(tile.object,result,events.length*1500);return result;
}
const details=new MemoryCache<import('../types').EventData>(8*1024*1024,64);
export async function getEventDetail(url:string,signal?:AbortSignal) {
  signal?.throwIfAborted();
  const cached=details.get(url);
  if(cached)return cached;
  const data=await getJSON<import('../types').EventData>(url,signal);
  if(!Array.isArray(data.timeline)||!data.profiles||typeof data.profiles!=='object')throw new Error('事件详情格式无效');
  details.set(url,data,JSON.stringify(data).length*2);return data;
}
