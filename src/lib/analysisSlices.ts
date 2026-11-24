// One active core request; optional strength columns have their own bounded cache.
import { getCatalogue,getCells,getSurface } from './analysisApi';
import { MemoryCache } from './analysisRequests';
import { getSurfaceCore,getSurfaceFactor } from './surfaceBinary';
import type { FactorColumns } from './eventSelection';
import type { CacheFrame,CacheIndex,OceanEvent,OceanGridCell,OceanGridFrame,OceanVariable } from '../types';
type Slice={frame:OceanGridFrame;events:OceanEvent[];factorNeeds?:Uint8Array};
type Progress=(done:number,total:number)=>void;
export function createSliceLoader(){
  const cache=new MemoryCache<Slice>(256*1024*1024,6);
  const strengthCache=new MemoryCache<Float64Array>(32*1024*1024,24);
  const key=(idx:CacheIndex,f:CacheFrame,legacy=false)=>[idx.revision,idx.mapValuesVersion??0,f.mode,f.date,f.depth,legacy?'legacy':f.surfaceCore??'',f.surfaceMap??'',f.surface??'',...f.tiles.map(t=>t.object+':'+t.name)].join('/');
  const strengthKey=(f:CacheFrame,factor:OceanVariable)=>f.surfaceCore+'/'+factor;
  let work:{key:string;controller:AbortController;promise:Promise<Slice>;progress?:Progress}|undefined;
  const columnWork=new Map<string,{controller:AbortController;promise:Promise<Float64Array>}>();
  function cancelCore(){work?.controller.abort();work=undefined;}
  function keepFactors(frame?:CacheFrame,factors:readonly OceanVariable[]=[]){
    const keep=new Set(frame?factors.map(factor=>strengthKey(frame,factor)):[]);
    for(const [id,job] of columnWork)if(!keep.has(id)){
      job.controller.abort();
      columnWork.delete(id);
    }
  }
  function readFactors(frame:CacheFrame,needs:Uint8Array,factors:readonly OceanVariable[]):FactorColumns|Promise<FactorColumns>{
    keepFactors(frame,factors);
    const columns:FactorColumns={};
    const pending:Promise<void>[]=[];
    for(const factor of factors){
      const id=strengthKey(frame,factor);
      const cached=strengthCache.get(id);
      if(cached){columns[factor]=cached;continue;}
      let job=columnWork.get(id);
      if(!job){
        const controller=new AbortController(), signal=controller.signal;
        const promise=getSurfaceFactor(frame,factor,needs,signal).then(column=>{
          signal.throwIfAborted();
          strengthCache.set(id,column,column.byteLength);
          return column;
        }).finally(()=>{
          if(columnWork.get(id)?.controller===controller)columnWork.delete(id);
        });
        job={controller,promise};
        columnWork.set(id,job);
      }
      pending.push(job.promise.then(column=>{columns[factor]=column;}));
    }
    return pending.length?Promise.all(pending).then(()=>columns):columns;
  }
  function remember(id:string,slice:Slice){
    const {frame,events,factorNeeds}=slice;
    cache.set(id,slice,256+frame.cells.length*(frame.measurementFrame?184:420)+events.length*1500+(factorNeeds?.byteLength??0));
  }
  function seed(idx:CacheIndex,f:CacheFrame,slice:Slice){remember(key(idx,f),slice);}
  function read(idx:CacheIndex,f:CacheFrame,progress?:Progress,legacy=false):Slice|Promise<Slice>{
    const id=key(idx,f,legacy);
    if(work?.key===id){work.progress=progress;return work.promise;}
    cancelCore();
    const hit=cache.get(id);if(hit)return hit;
    const controller=new AbortController(),signal=controller.signal;
    const promise=(async()=>{
      const report=(a:number,b:number)=>{if(work?.key===id)work.progress?.(a,b);};
      async function load():Promise<{cells:OceanGridCell[];events:OceanEvent[];measurementFrame?:CacheFrame;factorNeeds?:Uint8Array}>{
        if(f.anomalyCells===0)return {cells:[],events:[]};
        if(!legacy&&f.surfaceCore&&idx.mapValuesVersion===1){
          try{return {...await getSurfaceCore(f,signal),measurementFrame:f};}
          catch{signal.throwIfAborted();}
        }
        if(f.surfaceMap&&idx.mapValuesVersion===1){
          try{return {...await getSurface(f,signal,2),measurementFrame:f};}
          catch{signal.throwIfAborted();}
        }
        if(f.surface&&idx.mapValuesVersion===1){
          try{return await getSurface(f,signal);}
          catch{signal.throwIfAborted();} // An older or incomplete deployment can still use the immutable shards.
        }
        const tiles=f.tiles.filter(t=>t.anomalyCells!==0);
        const [cells,cats]=await Promise.all([getCells(tiles,signal,idx.mapValuesVersion,report),
          Promise.all(tiles.map(tile=>getCatalogue(tile,{signal})))]);
        return {cells,events:cats.flat().filter(e=>e.startTime<=f.date&&e.endTime>=f.date&&e.depthRange[0]<=f.depth&&e.depthRange[1]>=f.depth)};
      }
      const {cells,events,measurementFrame,factorNeeds}=await load();
      signal.throwIfAborted();
      events.sort((a,b)=>b.areaKm2-a.areaKm2);
      const frame:OceanGridFrame={source:'analysis',time:f.date,resolutionDegrees:idx.nativeResolution,nativeResolution:idx.nativeResolution,
        depthRange:[Math.max(0,f.depth-.5),f.depth+.5],fractionMeaning:'horizontalCoverage',
        colorMetric:idx.mapValuesVersion===1?'standardizedThresholdExcess':undefined,cells,...(measurementFrame?{measurementFrame}:{})};
      const result={frame,events,...(factorNeeds?{factorNeeds}:{})};remember(id,result);return result;
    })().catch(error=>{controller.abort();throw error;}).finally(()=>{if(work?.controller===controller)work=undefined;});
    work={key:id,controller,promise,progress};return promise;
  }
  return {read,seed,readFactors,keepFactors,cancel:()=>{cancelCore();keepFactors();}};
}
// Candidates are the published surface frames, in date order for one mode.
export function nextSlice(candidates:CacheFrame[],from:CacheFrame,to:CacheFrame){
  const i=candidates.indexOf(to),j=candidates.indexOf(from);
  if(i<0||j<0||Math.abs(i-j)!==1)return;
  return candidates[i+Math.sign(i-j)];
}
