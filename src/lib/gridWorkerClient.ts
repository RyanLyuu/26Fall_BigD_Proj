import type {OceanGridFrame,EventCombination} from '../types';
import type {GridRequest,GridResponse,HitResponse} from './gridWorkerProtocol';
type Port=Pick<Worker,'postMessage'|'addEventListener'|'removeEventListener'|'terminate'>;
interface Callbacks {
  onFrame:(message:Extract<GridResponse,{type:'prepared'}>)=>void;
  onHover:(message:HitResponse|null)=>void;
  onError:(error:Error)=>void;
  onClick?:(message:HitResponse)=>void;
  onBoundary?:(message:Extract<GridResponse,{type:'boundary'}>)=>void;
}
export function createGridWorkerClient(worker:Port,callbacks:Callbacks) {
  let disposed=false,mode:'rotate'|'select'='rotate',job=0,id=0;
  // A globe opened from the event list can request a boundary before the first prepare.
  let readyJob:number|undefined;
  let preparing:Extract<GridRequest,{type:'prepare'}>|undefined,pendingFrame:typeof preparing;
  type Work=Exclude<GridRequest,{type:'prepare'}>;
  const flights=new Map<string,Work>(),pending=new Map<string,Work>(),latest=new Map<string,number>();
  function send(request:GridRequest){worker.postMessage(request);}
  function schedule(key:string,request:Work) {
    latest.set(key,request.requestId);
    if(flights.has(key)){pending.set(key,request);return;}
    flights.set(key,request);send(request);
  }
  function invalidate(key:string){latest.set(key,++id);pending.delete(key);}
  function clearHover(){invalidate('hover');invalidate('boundary-hover');callbacks.onHover(null);}
  function clearInteractions(){clearHover();invalidate('click');invalidate('boundary-selection');}
  function onMessage(event:MessageEvent<GridResponse>) {
    if(disposed)return;
    const message=event.data;
    if(message.type==='error') {
      // Stop a broken worker rather than leaving in-flight work permanently blocked.
      callbacks.onError(new Error(message.message));dispose();return;
    }
    if(message.type==='prepared') {
      if(message.jobId!==preparing?.jobId)return;
      preparing=undefined;
      if(message.jobId===job){readyJob=job;callbacks.onFrame(message);}
      if(pendingFrame){preparing=pendingFrame;pendingFrame=undefined;send(preparing);}
      return;
    }
    const key=message.type==='boundary'?`boundary-${message.channel??'selection'}`:message.channel??'hover';
    if(flights.get(key)?.requestId!==message.requestId)return;
    flights.delete(key);
    if(message.jobId===job&&message.requestId===latest.get(key)&&mode==='select') {
      if(message.type==='boundary')callbacks.onBoundary?.(message);
      else if(key==='click')callbacks.onClick?.(message);
      else callbacks.onHover(message);
    }
    const next=pending.get(key);pending.delete(key);
    if(next&&next.jobId===job&&mode==='select'){flights.set(key,next);send(next);}
  }
  function onError(event:ErrorEvent){if(!disposed){callbacks.onError(new Error(event.message||'地图计算线程失败'));dispose();}}
  function dispose(){if(disposed)return;disposed=true;pending.clear();flights.clear();pendingFrame=undefined;
    worker.removeEventListener('message',onMessage as EventListener);worker.removeEventListener('error',onError as EventListener);worker.terminate();}
  worker.addEventListener('message',onMessage as EventListener);worker.addEventListener('error',onError as EventListener);
  return {
    prepare(frame:OceanGridFrame){
      if(disposed)return job;
      ++job;readyJob=undefined;clearInteractions();
      // The worker processes queued messages in order; old work can finish but cannot publish.
      const request:Extract<GridRequest,{type:'prepare'}>={type:'prepare',jobId:job,frame};
      if(preparing)pendingFrame=request;else{preparing=request;send(request);}return job;
    },
    hover(longitude:number,latitude:number,layers:EventCombination[]) {
      if(disposed||mode!=='select'||readyJob!==job)return;
      schedule('hover',{type:'hit',jobId:job,requestId:++id,longitude,latitude,layers,channel:'hover'});
    },
    click(longitude:number,latitude:number,layers:EventCombination[],points:[number,number][]=[]){
      if(disposed||mode!=='select'||readyJob!==job)return;
      schedule('click',{type:'hit',jobId:job,requestId:++id,longitude,latitude,layers,points,channel:'click'});
    },
    boundary(eventId:string,channel:'hover'|'selection') {
      if(disposed||mode!=='select'||readyJob!==job)return;
      schedule(`boundary-${channel}`,{type:'boundary',jobId:job,requestId:++id,eventId,channel});
    },
    clearBoundary(channel:'hover'|'selection'){invalidate(`boundary-${channel}`);},
    clearHover(){if(!disposed)clearHover();},
    setMode(next:'rotate'|'select'){if(disposed)return;mode=next;if(next==='rotate')clearInteractions();},
    dispose,
  };
}
export type GridWorkerClient=ReturnType<typeof createGridWorkerClient>;
