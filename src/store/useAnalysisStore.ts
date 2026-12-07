import { create } from 'zustand';
import type { OceanEvent, OceanGridFrame, CacheIndex, CacheFrame, EventData, TimelinePoint, DepthPoint, EventCombination, OceanVariable } from '../types';
import { combinationFor, eventLayers } from '../lib/eventLayers';
import demoEvents from '../mock/events.json';
import demoTimeline from '../mock/timeline.json';
import demoDepth from '../mock/depth.json';
import { demoGrid } from '../lib/oceanGrid';
import { getIndex, getJSON, getEventDetail } from '../lib/analysisApi';
import {createSliceLoader,nextSlice} from '../lib/analysisSlices';
import { snapshotCache } from '../lib/analysisSnapshotCache';
import { requiredSurfaceFactors,selectEventFrame,surfaceFactors,type FactorColumns } from '../lib/eventSelection';

import { surfaceFrames } from '../lib/surfaceFrames';
import { timelineDepths, timelineAtDepth } from '../lib/eventTimeline';

interface State {
  chartType:'time'|'depth'; setChartType:(chartType:State['chartType'])=>void;
  timelineDepth:number|null; timelineDepths:number[]; setTimelineDepth:(depth:number)=>void;
  profileDate:string|null; profileDates:string[]; setProfileDate:(date:string)=>void;
  gridFrame:OceanGridFrame; baseGridFrame:OceanGridFrame; variable:string; dataProduct:string; date:string; depth:number;
  eventType:string; selectedLayers:EventCombination[]; currentEvent:OceanEvent|null; events:OceanEvent[]; frameEvents:OceanEvent[];
  profileDepth:number|null; detailError:string|null; timeline:TimelinePoint[]; profiles:DepthPoint[]; eventData:EventData|null;
  isRunning:boolean; detailLoading:boolean; retryFrame:boolean; error:string|null; notice:string; backgroundNotice:string|null;
  sourceMode:'connecting'|'live'|'demo'|'unavailable'; timeMode:'recent'|'historical'; index:CacheIndex|null;
  set:(patch:Partial<Pick<State,'date'|'timeMode'|'variable'|'eventType'>>)=>void; refresh:()=>Promise<void>; runAnalysis:()=>Promise<void>;
  applySurfaceSelection:(patch:Partial<Pick<State,'date'|'timeMode'|'selectedLayers'>>)=>Promise<void>;
  selectEvent:(event:OceanEvent)=>Promise<void>; setSelectedLayers:(layers:EventCombination[])=>void; useDemo:()=>void;
  setEventFactors:(factors:(OceanVariable|'all')[])=>void;
}
const emptyFrame = ():OceanGridFrame=>({source:'analysis',time:null,resolutionDegrees:.25,depthRange:[0,50],cells:[]});
let sequence=0, detailSequence=0, selectionEpoch=0, refreshSequence=0;
let restoreStarted=false, refreshWork:Promise<void>|undefined;
let detailController:AbortController|undefined;
const slices=createSliceLoader();
let snapshotTimer:ReturnType<typeof setTimeout>|undefined;
let idleTimer:ReturnType<typeof setTimeout>|undefined, previousSlice:CacheFrame|undefined;
const emptyDetail={timelineDepth:null,timelineDepths:[],currentEvent:null,eventData:null,timeline:[],profiles:[],profileDate:null,profileDates:[],profileDepth:null,detailError:null,detailLoading:false};
function stopDetail(){++detailSequence;detailController?.abort();}
export function visibleLayers(s:Pick<State,'variable'|'eventType'|'selectedLayers'>):EventCombination[] {
  const variable=({温度:'thetao',溶解氧:'o2',pH:'ph'} as Record<string,string>)[s.variable];
  return eventLayers.filter(layer=>{
    const count=layer.key.split('_').length;
    const type=count===3?'三要素复合事件':count===2?'双要素复合事件':({thetao:'高温事件',o2:'低氧事件',ph:'高酸度事件'} as Record<string,string>)[layer.key];
    return s.selectedLayers.includes(layer.key)&&(!variable||layer.key.split('_').includes(variable))&&(s.variable!=='复合事件'||count>1)&&(s.eventType==='全部事件'||s.eventType===type);
  }).map(layer=>layer.key);
}
export const useAnalysisStore=create<State>((set,get)=>({
  chartType:'time',setChartType:chartType=>set({chartType}),
  gridFrame:emptyFrame(),baseGridFrame:emptyFrame(),variable:'全部变量',dataProduct:'CMEMS分析预报BGC',date:'',depth:1,
  ...emptyDetail,eventType:'全部事件',selectedLayers:eventLayers.map(layer=>layer.key),events:[],frameEvents:[],
  isRunning:false,retryFrame:false,error:null,backgroundNotice:null,notice:'正在连接服务器分析缓存…',sourceMode:'connecting',timeMode:'recent',index:null,
  set:selection=>{
    const patch=Object.fromEntries(Object.entries(selection).filter(([key])=>['date','timeMode','variable','eventType'].includes(key)));
    if(Object.entries(patch).every(([k,v])=>get()[k as keyof State]===v))return;
    ++selectionEpoch;
    set(patch);
    void get().runAnalysis();
  },
  applySurfaceSelection:async patch=>{
    const s=get();
    if(s.sourceMode!=='live'||!s.index)return;
    if((patch.date===undefined||patch.date===s.date)
      &&(patch.timeMode===undefined||patch.timeMode===s.timeMode)
      &&(patch.selectedLayers===undefined||patch.selectedLayers.length===s.selectedLayers.length
        &&patch.selectedLayers.every((layer,i)=>layer===s.selectedLayers[i])))return;
    // Apply date, mode and layers together so the browser only loads one slice.
    ++selectionEpoch;
    set(patch);
    await get().runAnalysis();
  },
  setTimelineDepth:depth=>{
    const s=get();
    if(!s.eventData||s.profileDepth===null||s.timelineDepth===depth||!s.timelineDepths.includes(depth))return;
    set({timelineDepth:depth,timeline:timelineAtDepth(s.eventData,depth,s.profileDepth)});
  },
  setProfileDate:date=>{
    const s=get();
    if(!s.eventData||s.profileDate===date||!s.profileDates.includes(date))return;
    set({profileDate:date,profiles:s.eventData.profiles[date]});
  },
  setSelectedLayers:layers=>{
    const selectedLayers=eventLayers.map(layer=>layer.key).filter(key=>layers.includes(key));
    const s=get();
    if(selectedLayers.length===s.selectedLayers.length&&selectedLayers.every((key,i)=>key===s.selectedLayers[i]))return;
    ++selectionEpoch;
    set({selectedLayers});
    // Use the same sequencing as date navigation. The core can be reused even
    // while its strength columns (or the destination core) are still in flight.
    if(s.index&&s.sourceMode!=='demo'&&(s.isRunning||s.baseGridFrame.cells[0]?.factorRow!==undefined)){
      if(!selectedLayers.length){stopDetail();set({...emptyDetail,gridFrame:{...s.baseGridFrame,cells:[]},events:[]});}
      void get().runAnalysis();return;
    }
    const active=visibleLayers(get());
    const {frame:gridFrame,events}=selectEventFrame(s.baseGridFrame,s.frameEvents,active);
    set({events,gridFrame});
    if(s.currentEvent&&active.includes(combinationFor(s.currentEvent.variables)))return;
    if(events[0]) void get().selectEvent(events[0]);
    else {stopDetail();set(emptyDetail);}
  },
  setEventFactors:factors=>{
    if(factors.includes('all')) {get().setSelectedLayers(eventLayers.map(layer=>layer.key));return;}
    const variables=(['thetao','o2','ph'] as const).filter(variable=>factors.includes(variable));
    get().setSelectedLayers(variables.length?[combinationFor(variables)]:[]);
  },
  refresh:()=>{
    if(refreshWork)return refreshWork;
    const refreshToken=++refreshSequence, epoch=selectionEpoch;
    if(!restoreStarted) {
      restoreStarted=true;
      void snapshotCache.load().then(snapshot=>{
        // Network publication or any explicit user choice wins over delayed disk restore.
        if(!snapshot||get().index||get().gridFrame.time||get().sourceMode==='demo'||selectionEpoch!==epoch)return;
        const stored=surfaceFrames(snapshot.index.frames,snapshot.timeMode).find(f=>f.date===snapshot.date);
        if(!stored||stored.depth!==snapshot.depth)return;
        const base=snapshot.frame,layers=visibleLayers(get());
        if(snapshot.factorNeeds&&requiredSurfaceFactors(base,snapshot.events,layers,snapshot.factorNeeds).length)return;
        if(!stored.surfaceCore||snapshot.factorNeeds)
          slices.seed(snapshot.index,stored,{frame:base,events:snapshot.events,factorNeeds:snapshot.factorNeeds});
        const {frame,events}=selectEventFrame(base,snapshot.events,layers);
        set({index:snapshot.index,date:snapshot.date,depth:snapshot.depth,timeMode:snapshot.timeMode,
          gridFrame:frame,baseGridFrame:base,frameEvents:snapshot.events,events,currentEvent:events[0]??null,
          sourceMode:'live',notice:'已恢复上次完整结果，正在检查更新',error:null});
        if(events[0])void get().selectEvent(events[0]);
      });
    }
    // Status is independent of the published frame and has its own short deadline.
    const statusController=new AbortController();
    const statusTimer=setTimeout(()=>statusController.abort(),4000);
    void getJSON<{status:string;phase:string;hasPublished?:boolean}>('/api/analysis/status.json',statusController.signal)
      .then(status=>{
        if(refreshToken!==refreshSequence||get().sourceMode==='demo')return;
        set({backgroundNotice:status.status==='error'||status.status==='partial'?'上一次自动更新未完全成功，当前显示上一次完整发布的结果。'
          :status.status==='running'?`后台正在${status.phase==='downloading'?'下载数据':'处理新结果'}，当前已发布缓存仍可正常访问。`:null});
      }).catch(()=>{}).finally(()=>clearTimeout(statusTimer));
    refreshWork=(async()=>{
      try {
        const index=await getIndex(undefined,()=>get().index??undefined);
        if(get().sourceMode==='demo')return;
        const changed=index.revision!==get().index?.revision;
        const retry=get().retryFrame&&!get().isRunning;
        set({index,sourceMode:'live',error:retry?get().error:null});
        if(changed||retry||!get().gridFrame.time)await get().runAnalysis();
      } catch(error) {
        if(get().sourceMode==='demo')return;
        const message=(error as Error).message;
        set({sourceMode:get().index?'live':'unavailable',error:message,notice:get().gridFrame.time?'结果缓存连接失败，保留上次完整结果':`结果缓存读取失败：${message}。将自动重试连接。`});
      }
    })().finally(()=>{refreshWork=undefined;});
    return refreshWork;
  },
  runAnalysis:async()=>{
    if(get().sourceMode==='demo') { set({isRunning:true}); await new Promise(resolve=>setTimeout(resolve,400)); set({isRunning:false}); return; }
    const index=get().index;
    if(!index) { await get().refresh(); return; }
    const token=++sequence;clearTimeout(idleTimer);
    const s=get();
    const candidates=surfaceFrames(index.frames,s.timeMode);
    const selected=candidates.find(frame=>frame.date===s.date) ?? (s.timeMode==='recent'
      ? candidates.filter(frame=>!frame.forecast).slice(-1)[0] ?? candidates.slice(-1)[0] : candidates.slice(-1)[0]);
    if(!selected) {slices.cancel();previousSlice=undefined;set({events:[],frameEvents:[],gridFrame:emptyFrame(),baseGridFrame:emptyFrame(),isRunning:false,retryFrame:false,notice:'该模式暂无已发布的表层数据'});return;}
    const layers=visibleLayers(s);
    slices.keepFactors(selected,layers.length===eventLayers.length?[]:surfaceFactors.filter(f=>layers.some(layer=>layer.split('_').includes(f))));
    try {
      let lastProgress=0;
      const progress=(completed:number,total:number)=>{
        const now=Date.now();if(token!==sequence || (now-lastProgress<120 && completed!==total))return;
        lastProgress=now;set({notice:`正在读取已计算结果 · ${completed} / ${total} 个分片`});
      };
      const read=slices.read(index,selected,progress);
      if(read instanceof Promise)set({date:selected.date,isRunning:true,retryFrame:false,error:null,notice:'正在读取地图切片…'});
      let slice=read instanceof Promise?await read:read;
      if(token!==sequence)return;
      let columns:FactorColumns|undefined;
      if(slice.factorNeeds){
        const wanted=requiredSurfaceFactors(slice.frame,slice.events,layers,slice.factorNeeds);
        try {
          const strength=slices.readFactors(selected,slice.factorNeeds,wanted);
          if(strength instanceof Promise)set({isRunning:true,retryFrame:false,error:null,notice:'正在读取所选要素的超阈强度…'});
          columns=strength instanceof Promise?await strength:strength;
        } catch(error) {
          if(token!==sequence)return;
          if((error as Error).name==='AbortError')throw error;
          // A missing sidecar does not imply the measured strength is unavailable.
          slices.keepFactors();
          const fallback=slices.read(index,selected,progress,true);
          if(fallback instanceof Promise)set({notice:'正在读取兼容地图缓存…'});
          slice=fallback instanceof Promise?await fallback:fallback;
        }
        if(token!==sequence)return;
      }
      const {frame:gridFrame,events:frameEvents,factorNeeds}=slice;
      const {frame:displayFrame,events}=selectEventFrame(gridFrame,frameEvents,layers,columns);
      set({date:selected.date,depth:selected.depth,gridFrame:displayFrame,baseGridFrame:gridFrame,events,frameEvents,isRunning:false,retryFrame:false,error:null,
        notice:!selected.knownCells?'当前时段参考样本不足，尚不能判定异常；不等于没有异常。':s.timeMode==='recent'?`近期短窗探索性结果 · 非长期气候阈值 · 分片追踪${selected.forecast?' · 未来日期为预报，非观测':''}`:`固定基准期月尺度结果 · 分片追踪${events.length?'':' · 当前条件无摘要事件'}`});
      // Coalesce heavy disk writes while stepping, and skip recolouring the same date.
      if(typeof indexedDB!=='undefined'&&previousSlice!==selected){
        clearTimeout(snapshotTimer);
        snapshotTimer=setTimeout(()=>void snapshotCache.save({
          schema:1,index,date:selected.date,depth:selected.depth,timeMode:s.timeMode,frame:gridFrame,events:frameEvents,complete:true,
          ...(factorNeeds?{factorNeeds}:{}),
        }).catch(()=>{}),750);
      }
      // One neighbouring slice only, in the user's stepping direction. A
      // foreground request promotes it or cancels it before loading another.
      const next=previousSlice&&nextSlice(candidates,previousSlice,selected);
      previousSlice=selected;
      if(next && typeof window!=='undefined' && next.anomalyCells*420<128*1024*1024){
        idleTimer=setTimeout(()=>{
          if(token===sequence&&document.visibilityState==='visible'&&!(navigator as Navigator & {connection?:{saveData:boolean}}).connection?.saveData)
            void Promise.resolve(slices.read(index,next)).catch(()=>{});
        },1500);
      }
      const current=get().currentEvent;
      const same=events.find(e=>e.eventId===current?.eventId);
      const allowed=current && layers.includes(combinationFor(current.variables));
      if(!allowed){
        if(events[0])await get().selectEvent(events[0]);
        else if(current){stopDetail();set(emptyDetail);}
      }else if(same && same.detailUrl!==current.detailUrl)await get().selectEvent(same);
    } catch(error) {
      if(token===sequence && (error as Error).name!=='AbortError') {

        set({isRunning:false,retryFrame:true,error:(error as Error).message,notice:'结果分片读取失败，将自动重试；已有结果继续保留。'});
      }
    }
  },
  selectEvent:async event=>{
    const state=get(),date=state.date;
    if(state.currentEvent?.eventId===event.eventId && state.currentEvent.detailUrl===event.detailUrl){
      if(state.detailLoading && state.profileDate===date)return;
      if(state.eventData){
        state.setProfileDate(date);
        return;
      }
    }
    const token=++detailSequence;
    detailController?.abort();detailController=new AbortController();
    set({...emptyDetail,currentEvent:event,profileDate:date,profileDepth:event.representativeDepth??state.depth,detailLoading:true});
    if(get().sourceMode==='demo') {set({timeline:demoTimeline,profiles:demoDepth,profileDates:[date],detailLoading:false});return;}
    if(!event.detailUrl) {set({profileDate:null,detailLoading:false});return;}
    try {
      const data=await getEventDetail(event.detailUrl,detailController.signal);
      if(token!==detailSequence)return;
      const profileDates=Object.keys(data.profiles).filter(day=>data.profiles[day].some(point=>
        Number.isFinite(point.depth)&&[point.temperature,point.oxygen,point.ph].some(Number.isFinite)
      )).sort();
      const profileDate=profileDates.includes(date)?date:profileDates.find(d=>d>=event.startTime&&d<=event.endTime)??profileDates[0]??null;
      const representative=data.representativeDepth??event.representativeDepth??state.depth;
      const depths=timelineDepths(data,representative);
      const depth=depths.includes(state.depth)?state.depth:depths[0]??null;
      set({eventData:data,timelineDepths:depths,timelineDepth:depth,profileDepth:representative,
        timeline:depth===null?[]:timelineAtDepth(data,depth,representative),
        profileDate,profileDates,profiles:profileDate===null?[]:data.profiles[profileDate],detailLoading:false});
    } catch(error) {
      if(token===detailSequence)set({profileDate:null,detailLoading:false,detailError:(error as Error).message});
    }
  },
  useDemo:()=>{
    ++selectionEpoch;++sequence; ++detailSequence;clearTimeout(idleTimer);clearTimeout(snapshotTimer);slices.cancel();previousSlice=undefined;detailController?.abort();
    set({sourceMode:'demo',gridFrame:demoGrid(),baseGridFrame:demoGrid(),events:demoEvents as OceanEvent[],frameEvents:demoEvents as OceanEvent[],selectedLayers:eventLayers.map(layer=>layer.key),currentEvent:demoEvents[0] as OceanEvent,
      date:'2024-08-13',depth:20,timelineDepth:null,timelineDepths:[],profileDate:'2024-08-13',profileDates:['2024-08-13'],profileDepth:20,detailError:null,timeline:demoTimeline,profiles:demoDepth,eventData:null,detailLoading:false,isRunning:false,retryFrame:false,error:null,backgroundNotice:null,notice:'合成演示数据，不代表实际海况'});
  },
}));
