import { requestJSON, MemoryCache } from './analysisRequests';
import { analysisStorage } from './analysisStorage';
import type { CacheFrame, CacheIndex, CacheTile, OceanEvent, OceanGridCell, EventCombination } from '../types';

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
const validPosition=(lon:number,lat:number)=>Number.isFinite(lon)&&Number.isFinite(lat)&&Math.abs(lon)<=180&&Math.abs(lat)<=90;
const validIds=(ids:string[])=>Array.isArray(ids)&&ids.length>0&&ids.every(id=>typeof id==='string'&&!!id);
const validCode=(code:number)=>Number.isInteger(code)&&code>=1&&code<=7;
const validFraction=(fraction:number|null)=>fraction===null||(Number.isFinite(fraction)&&fraction>=0&&fraction<=1);

function decodeMeasurements(row:(number|null)[], offset:number):NonNullable<OceanGridCell['measurements']> {
  for(let i=offset;i<offset+6;i++)if(!Number.isFinite(row[i]))throw new Error('事件数值缓存未通过校验');
  for(let i=offset+6;i<offset+10;i++){
    const v=row[i];
    if(v!==null&&(!Number.isFinite(v)||(i===offset+9?v<0:v<=0)))throw new Error('事件数值缓存未通过校验');
  }
  return {values:[row[offset]!,row[offset+1]!,row[offset+2]!],
    thresholds:[row[offset+3]!,row[offset+4]!,row[offset+5]!],
    referenceStd:[row[offset+6],row[offset+7],row[offset+8]],intensity:row[offset+9]};
}
function decodeTile(frame:NativeData,data:ValuesData|undefined,valuesVersion?:number):OceanGridCell[] {
  if(frame.gridStage!=='ocetrac_processed_events'||!Array.isArray(frame.cells)||frame.cells.some(([lon,lat,code,ids,fraction])=>!validPosition(lon,lat)||!validCode(code)||!validIds(ids)||!validFraction(fraction))) {
    throw new Error('空间缓存未通过边界或数值校验；保留上次结果，等待服务器重新发布');
  }
  const cells:OceanGridCell[]=frame.cells.map(([longitude,latitude,code,eventIds,fraction])=>({longitude,latitude,combination:combinations[code],eventIds,affectedFraction:fraction,valid:true}));
  if(valuesVersion===1) {
    if(!data) throw new Error('事件数值缓存缺失');
    if(data.version!==1||data.metric!=='mean_positive_threshold_excess_std'||data.time!==frame.time||data.depth!==frame.depth||!Array.isArray(data.cells)||data.cells.length!==cells.length) throw new Error('事件数值缓存与最终格点不一致');
    data.cells.forEach((row,i)=>{
      if(!Array.isArray(row)||row.length!==12||row[0]!==cells[i].longitude||row[1]!==cells[i].latitude)throw new Error('事件数值缓存未通过校验');
      cells[i].measurements=decodeMeasurements(row,2);
    });
  }
  return cells;
}

type SurfaceData={version:number;mode:CacheFrame['mode'];date:string;depth:number;memberships:string[][];rows:(number|null)[][];events:OceanEvent[];longitudes?:number[];latitudes?:number[]};
const validIntensity=(value:number|null)=>value===null||(Number.isFinite(value)&&value>=0);
export async function getSurface(frame:CacheFrame,signal:AbortSignal,version:1|2=1) {
  const key=version===2?frame.surfaceMap:frame.surface;
  if(!key||!/^[a-f0-9]{24}$/.test(key))throw new Error('表层缓存版本无效');
  const data=await getJSON<SurfaceData>(`/api/analysis/surface/${key}-surface-v${version}.json`,signal);
  signal.throwIfAborted();
  const objects=new Set(frame.tiles.filter(t=>t.anomalyCells!==0).map(t=>t.object));
  if(data.version!==version||data.mode!==frame.mode||data.date!==frame.date||data.depth!==frame.depth
    ||!Array.isArray(data.rows)||data.rows.length!==frame.anomalyCells
    ||!Array.isArray(data.memberships)||!data.memberships.every(validIds)
    ||!Array.isArray(data.events)||!data.events.every(e=>{
      const path=e?.detailUrl?.split('/');
      return typeof e?.eventId==='string'&&/^[\w-]+$/.test(e.eventId)&&Array.isArray(e.variables)
        &&path?.length===5&&path[1]==='api'&&path[2]==='analysis-objects'&&objects.has(path[3])&&path[4]===e.eventId+'.json';
    }))throw new Error('表层缓存与已发布地图不一致');
  const {longitudes,latitudes}=data;
  if(version===2&&(!Array.isArray(longitudes)||!longitudes.every(x=>validPosition(x,0))
    ||!Array.isArray(latitudes)||!latitudes.every(y=>validPosition(0,y))))throw new Error('表层坐标索引无效');
  const cells=data.rows.map((row):OceanGridCell=>{
    if(!Array.isArray(row)||(version===1?row.length!==15:row.length!==6&&row.length!==9))
      throw new Error('表层格点格式无效');
    const [x,y,code,member,fraction]=row;
    const lon=version===1?x:x!==null&&Number.isInteger(x)?longitudes![x]:undefined;
    const lat=version===1?y:y!==null&&Number.isInteger(y)?latitudes![y]:undefined;
    if(lon==null||lat==null||code===null||member===null||!validPosition(lon,lat)||!validCode(code)
      ||!Number.isInteger(member)||!data.memberships[member]||!validFraction(fraction))throw new Error('表层格点未通过校验');
    const cell:OceanGridCell={longitude:lon,latitude:lat,combination:combinations[code],eventIds:data.memberships[member],
      affectedFraction:fraction,valid:true};
    if(version===1)cell.measurements=decodeMeasurements(row,5);
    else {
      if(!validIntensity(row[5])||row.length!==(cell.eventIds.length>1?9:6))throw new Error('表层强度格式无效');
      cell.intensity=row[5];
      if(row.length===9){
        const [a,b,c]=[row[6],row[7],row[8]];
        if(!validIntensity(a)||!validIntensity(b)||!validIntensity(c))throw new Error('表层强度格式无效');
        cell.factorIntensities=[a,b,c];
      }
    }
    return cell;
  });
  return {cells,events:data.events};
}
// Only the hovered tile is requested. The lookup uses the original (not the
// smoothed pixel) cell position and the immutable object from the displayed frame.
const hoverValues=new MemoryCache<ValuesData>(24*1024*1024,12);
export async function getCellMeasurements(frame:CacheFrame,cell:OceanGridCell,signal?:AbortSignal) {
  const {longitude:x,latitude:y}=cell;
  const east=Math.max(...frame.tiles.map(tile=>tile.bounds[1]));
  const north=Math.max(...frame.tiles.map(tile=>tile.bounds[3]));
  const tile=frame.tiles.find(({bounds:[w,e,s,n],anomalyCells})=>anomalyCells!==0
    &&x>=w&&(x<e||x===e&&e===east)&&y>=s&&(y<n||y===n&&n===north));
  if(!tile)throw new Error('未找到格点的数值分片');
  const url=objectURL(tile,`${tile.name}-values-v1`);
  let data=hoverValues.get(url);
  if(!data){
    data=await getJSON<ValuesData>(url,signal);
    if(data.version!==1||data.metric!=='mean_positive_threshold_excess_std'||data.time!==frame.date
      ||data.depth!==frame.depth||!Array.isArray(data.cells)||(tile.anomalyCells!==undefined&&data.cells.length!==tile.anomalyCells))
      throw new Error('格点数值与地图不一致');
    hoverValues.set(url,data,data.cells.length*160+128);
  }
  signal?.throwIfAborted();
  const row=data.cells.find(row=>row[0]===x&&row[1]===y);
  if(row?.length!==12)throw new Error('格点数值不可用');
  return decodeMeasurements(row,2);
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
