import { create } from 'zustand';
import type { OceanEvent, OceanGridFrame, CacheIndex, EventData, TimelinePoint, DepthPoint, EventCombination, OceanVariable } from '../types';
import { combinationFor, eventLayers } from '../lib/eventLayers';
import demoEvents from '../mock/events.json';
import demoTimeline from '../mock/timeline.json';
import demoDepth from '../mock/depth.json';
import { demoGrid } from '../lib/oceanGrid';
import { getCatalogue, getCells, getIndex, getJSON, getEventDetail } from '../lib/analysisApi';
import { snapshotCache } from '../lib/analysisSnapshotCache';
import { selectEventFrame } from '../lib/eventSelection';

interface State {
  gridFrame:OceanGridFrame; baseGridFrame:OceanGridFrame; variable:string; dataProduct:string; date:string; depth:number;
  eventType:string; selectedLayers:EventCombination[]; currentEvent:OceanEvent|null; events:OceanEvent[]; frameEvents:OceanEvent[];
  timeline:TimelinePoint[]; profiles:DepthPoint[]; eventData:EventData|null;
  isRunning:boolean; detailLoading:boolean; retryFrame:boolean; error:string|null; notice:string; backgroundNotice:string|null;
  sourceMode:'connecting'|'live'|'demo'|'unavailable'; timeMode:'recent'|'historical'; index:CacheIndex|null;
  set:(patch:Partial<State>)=>void; refresh:()=>Promise<void>; runAnalysis:()=>Promise<void>;
  selectEvent:(event:OceanEvent)=>Promise<void>; setSelectedLayers:(layers:EventCombination[])=>void; useDemo:()=>void;
  setEventFactors:(factors:(OceanVariable|'all')[])=>void;
}
const emptyFrame = ():OceanGridFrame=>({source:'analysis',time:null,resolutionDegrees:.25,depthRange:[0,50],cells:[]});
let sequence=0, detailSequence=0, selectionEpoch=0, refreshSequence=0;
let restoreStarted=false, refreshWork:Promise<void>|undefined;
let detailController:AbortController|undefined;
let controller:AbortController|undefined;
const matches = (event:OceanEvent,s:State)=>event.startTime<=s.date && event.endTime>=s.date && event.depthRange[0]<=s.depth && event.depthRange[1]>=s.depth;
function visibleCells(frame:OceanGridFrame, catalogue:OceanEvent[], s:Pick<State,'variable'|'eventType'>):OceanGridFrame {
  const variable=({温度:'thetao',溶解氧:'o2',pH:'ph'} as Record<string,string>)[s.variable];
  const layers=eventLayers.filter(layer=>{
    const count=layer.key.split('_').length;
    const type=count===3?'三要素复合事件':count===2?'双要素复合事件':({thetao:'高温事件',o2:'低氧事件',ph:'高酸度事件'} as Record<string,string>)[layer.key];
    return (!variable||layer.key.split('_').includes(variable))&&(s.variable!=='复合事件'||count>1)&&(s.eventType==='全部事件'||s.eventType===type);
  }).map(layer=>layer.key);
  return layers.length===eventLayers.length?frame:selectEventFrame(frame,catalogue,layers).frame;
}
export const useAnalysisStore=create<State>((set,get)=>({
  gridFrame:emptyFrame(),baseGridFrame:emptyFrame(),variable:'全部变量',dataProduct:'CMEMS分析预报BGC',date:'',depth:20,
  eventType:'全部事件',selectedLayers:eventLayers.map(layer=>layer.key),currentEvent:null,events:[],frameEvents:[],timeline:[],profiles:[],eventData:null,
  isRunning:false,detailLoading:false,retryFrame:false,error:null,backgroundNotice:null,notice:'正在连接服务器分析缓存…',sourceMode:'connecting',timeMode:'recent',index:null,
  set:patch=>{
    ++selectionEpoch;
    set(patch);
    if (patch.date!==undefined || patch.depth!==undefined || patch.timeMode!==undefined || patch.variable!==undefined || patch.eventType!==undefined) void get().runAnalysis();
  },
  setSelectedLayers:layers=>{
    const selectedLayers=eventLayers.map(layer=>layer.key).filter(key=>layers.includes(key));
    const s=get(), {frame:gridFrame,events}=selectEventFrame(s.baseGridFrame,s.frameEvents,selectedLayers);
    set({selectedLayers,events,gridFrame});
    if(s.isRunning) return;
    const current=events.find(event=>event.eventId===s.currentEvent?.eventId);
    if(current) return;
    ++detailSequence;detailController?.abort();
    if(events[0]) void get().selectEvent(events[0]);
    else set({currentEvent:null,eventData:null,timeline:[],profiles:[],detailLoading:false});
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
        const base=visibleCells(snapshot.frame,snapshot.events,get());
        const {frame,events}=selectEventFrame(base,snapshot.events,get().selectedLayers);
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
    const token=++sequence; ++detailSequence;detailController?.abort();
    controller?.abort(); controller=new AbortController(); const signal=controller.signal;
    const s=get();
    const candidates=index.frames.filter(frame=>frame.mode===s.timeMode && frame.depth===s.depth);
    const selected=candidates.find(frame=>frame.date===s.date) ?? (s.timeMode==='recent'
      ? candidates.filter(frame=>!frame.forecast).slice(-1)[0] ?? candidates.slice(-1)[0] : candidates.slice(-1)[0]);
    if(!selected) {set({currentEvent:null,events:[],frameEvents:[],timeline:[],profiles:[],eventData:null,gridFrame:emptyFrame(),baseGridFrame:emptyFrame(),isRunning:false,detailLoading:false,retryFrame:false,notice:'该模式或深度暂无完整缓存'});return;}
    set({date:selected.date,isRunning:true,detailLoading:false,retryFrame:false,error:null,notice:'正在读取已计算结果…'});
    try {
      const [cells,catalogues]=await Promise.all([
        getCells(selected.tiles,signal,index.mapValuesVersion,(completed,total)=>{
          if(token===sequence&&!signal.aborted)set({notice:`正在读取已计算结果 · ${completed} / ${total} 个分片`});
        }),
        Promise.all(selected.tiles.map(tile=>getCatalogue(tile,{signal}))),
      ]);
      if(token!==sequence)return;
      const state={...get(),date:selected.date};
      const variable=({温度:'thetao',溶解氧:'o2',pH:'ph'} as Record<string,string>)[s.variable];
      const gridFrame:OceanGridFrame={source:'analysis',time:selected.date,resolutionDegrees:index.nativeResolution,nativeResolution:index.nativeResolution,
        depthRange:[Math.max(0,s.depth-.5),s.depth+.5],fractionMeaning:'horizontalCoverage',
        colorMetric:index.mapValuesVersion===1?'standardizedThresholdExcess':undefined,cells};
      const all=catalogues.flat().filter(event=>matches(event,state));
      const frameEvents=all.filter(event=>(s.eventType==='全部事件'||event.type===s.eventType) && (s.variable!=='复合事件'||event.variables.length>1) && (!variable||event.variables.includes(variable as 'thetao'|'o2'|'ph'))).sort((a,b)=>b.areaKm2-a.areaKm2);
      const visibleFrame=visibleCells(gridFrame,frameEvents,s);
      const {frame:displayFrame,events}=selectEventFrame(visibleFrame,frameEvents,get().selectedLayers);
      set({date:selected.date,gridFrame:displayFrame,baseGridFrame:visibleFrame,events,frameEvents,isRunning:false,retryFrame:false,error:null,currentEvent:null,eventData:null,timeline:[],profiles:[],
        notice:!selected.knownCells?'当前时段参考样本不足，尚不能判定异常；不等于没有异常。':s.timeMode==='recent'?`近期短窗探索性结果 · 非长期气候阈值 · 分片追踪${selected.forecast?' · 未来日期为预报，非观测':''}`:`固定基准期月尺度结果 · 分片追踪${events.length?'':' · 当前条件无摘要事件'}`});
      void snapshotCache.save({schema:1,index,date:selected.date,depth:s.depth,timeMode:s.timeMode,
        frame:gridFrame,events:all,complete:true}).catch(()=>{});
      const first=events.find(event=>event.eventId===s.currentEvent?.eventId)??events[0];
      if(first) await get().selectEvent(first);
    } catch(error) {
      if(token===sequence && (error as Error).name!=='AbortError') {
        controller?.abort();
        set({isRunning:false,retryFrame:true,error:(error as Error).message,notice:'结果分片读取失败，将自动重试；已有结果继续保留。'});
      }
    }
  },
  selectEvent:async event=>{
    const token=++detailSequence;
    detailController?.abort();detailController=new AbortController();
    set({currentEvent:event,timeline:[],profiles:[],eventData:null,detailLoading:true});
    if(get().sourceMode==='demo') {set({timeline:demoTimeline,profiles:demoDepth,detailLoading:false});return;}
    if(!event.detailUrl) {set({detailLoading:false});return;}
    try {
      const data=await getEventDetail(event.detailUrl,detailController.signal);
      if(token!==detailSequence)return;
      set({eventData:data,timeline:data.timeline,profiles:data.profiles[get().date]??[],detailLoading:false});
    } catch(error) {
      if(token===detailSequence)set({detailLoading:false,error:(error as Error).message});
    }
  },
  useDemo:()=>{
    ++selectionEpoch;++sequence; ++detailSequence;controller?.abort();detailController?.abort();
    set({sourceMode:'demo',gridFrame:demoGrid(),baseGridFrame:demoGrid(),events:demoEvents as OceanEvent[],frameEvents:demoEvents as OceanEvent[],selectedLayers:eventLayers.map(layer=>layer.key),currentEvent:demoEvents[0] as OceanEvent,
      date:'2024-08-13',depth:20,timeline:demoTimeline,profiles:demoDepth,eventData:null,detailLoading:false,isRunning:false,retryFrame:false,error:null,backgroundNotice:null,notice:'合成演示数据，不代表实际海况'});
  },
}));
