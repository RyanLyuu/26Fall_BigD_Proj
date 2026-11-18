import type {CacheIndex,OceanGridFrame,OceanEvent} from '../types';
import {analysisStorage,type AnalysisStorage} from './analysisStorage';
export interface CompleteSnapshot {
  schema:1;index:CacheIndex;date:string;depth:number;timeMode:'recent'|'historical';
  frame:OceanGridFrame;events:OceanEvent[];complete:true;
}
function valid(value:unknown):value is CompleteSnapshot {
  if(!value||typeof value!=='object')return false;
  const s=value as CompleteSnapshot;
  return s.schema===1&&s.complete===true&&s.index?.schema===1
    &&/^[a-f0-9]{24}$/.test(s.index.revision)&&s.index.gridStage==='ocetrac_processed_events'
    &&(s.timeMode==='recent'||s.timeMode==='historical')&&Number.isFinite(s.depth)
    &&s.frame?.source==='analysis'&&s.frame.time===s.date&&s.frame.resolutionDegrees===s.index.nativeResolution
    &&s.frame.resolutionDegrees>=.25&&Array.isArray(s.frame.depthRange)
    &&s.frame.depthRange[0]<=s.depth&&s.frame.depthRange[1]>=s.depth
    &&s.index.frames.some(f=>f.date===s.date&&f.depth===s.depth&&f.mode===s.timeMode)
    &&Array.isArray(s.events)&&s.events.every(e=>typeof e.eventId==='string'&&Array.isArray(e.variables))
    &&Array.isArray(s.frame.cells)&&s.frame.cells.every(c=>Number.isFinite(c.longitude)&&Math.abs(c.longitude)<=180
      &&Number.isFinite(c.latitude)&&Math.abs(c.latitude)<=90&&Array.isArray(c.eventIds)
      &&c.eventIds.every(id=>typeof id==='string')&&['thetao','o2','ph','thetao_o2','thetao_ph','o2_ph','thetao_o2_ph'].includes(c.combination)
      &&(c.affectedFraction===null||(Number.isFinite(c.affectedFraction)&&c.affectedFraction>=0&&c.affectedFraction<=1)));
}
export function createSnapshotCache(storage:AnalysisStorage) {
  // Serialize writes so an earlier save cannot finish after a newer save.
  let writes=Promise.resolve();
  return {
    async load():Promise<CompleteSnapshot|null> {
      try {const value=await storage.get('last-complete-v1');return valid(value)?value:null;}catch{return null;}
    },
    save(snapshot:CompleteSnapshot):Promise<void> {
      if(!valid(snapshot))return Promise.reject(new Error('完整切片快照校验失败'));
      writes=writes.then(()=>storage.set('last-complete-v1',snapshot,
        snapshot.frame.cells.length*400+snapshot.events.length*1500+snapshot.index.frames.length*3000)).catch(()=>{});
      return writes;
    },
  };
}
export const snapshotCache=createSnapshotCache(analysisStorage);
