import {lazy,Suspense,useEffect,useRef,useState} from 'react';
import {AppstoreOutlined} from '@ant-design/icons';
import {eventDepthsOnDate} from '../lib/eventDepths';
import {chartColors} from '../lib/chartColors';
import {rawVolumePublished} from '../lib/rawVolume';
import type {CacheIndex,CacheFrame,OceanEvent} from '../types';
import { Button, Empty, Skeleton } from 'antd';
import { useAnalysisStore } from '../store/useAnalysisStore';
const RawVolumeViewer=lazy(()=>import('./RawVolumeViewer'));
function MissingDepth({index,mode,date,depth,event}:{index:CacheIndex;mode:CacheFrame['mode'];date:string;depth:number;event:OceanEvent}){
  const [state,setState]=useState<'idle'|'busy'|'error'|number[]|null>('idle');
  const request=useRef<AbortController|null>(null);
  useEffect(()=>()=>request.current?.abort(),[]);
  async function check(){
    request.current?.abort();const controller=new AbortController();request.current=controller;setState('busy');
    try{
      const found=await eventDepthsOnDate(index,mode,date,event,controller.signal);
      if(!controller.signal.aborted)setState(found);
    }catch{if(!controller.signal.aborted)setState('error');}
  }
  return <div className="summary-copy" role="status">
    {date<event.startTime||date>event.endTime?'当前地图日期不在所选事件的起止时段内。':<>
      {date} · {depth} m 未见所选事件。{' '}
      {Array.isArray(state)?(state.length?<>当天有记录的水层：{state.map(z=>z+' m').join('、')}</>:'当天已发布的水层均未检出这个事件 ID。')
        :state===null?'当前发布没有可核对的事件分片。':<Button type="link" size="small" loading={state==='busy'} onClick={()=>void check()}>{state==='error'?'水层查询失败，重试':'查看当天有记录的水层'}</Button>}
    </>}
  </div>;
}
export default function EventSummary(){
  const s=useAnalysisStore(); const e=s.currentEvent;
  const [inspect,setInspect]=useState<{event:OceanEvent;date:string}|null>(null);
  if(!e){
    const loading=s.isRunning||s.sourceMode==='connecting';
    return <section className="event-summary card summary-placeholder" aria-busy={loading}>
      <div className="summary-heading"><h2>当前事件</h2></div>
      {loading?<Skeleton active title={false} paragraph={{rows:4,width:['88%','100%','100%','66%']}}/>:<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={s.error?'事件数据暂未加载':!s.selectedLayers.length?'选择要显示的事件类别':'所选类别在当前切片暂无事件'}/>}
      {(loading||s.error||!s.gridFrame.time)&&<p className="summary-copy" role="status">{s.notice}</p>}
      {!loading&&s.error&&<Button size="small" onClick={()=>void s.refresh()}>重新连接</Button>}
    </section>;
  }
  const monthly=e.timeScale==='monthly';
  return <section className="event-summary card"><div className="summary-heading"><h2>{e.type}</h2>
    {s.sourceMode==='live'&&e.detailUrl&&<Button size="small" type="text" className="volume-entry" icon={<AppstoreOutlined/>}
      onClick={()=>setInspect({event:e,date:s.gridFrame.time??s.date})}>三维格点</Button>}</div>
    {inspect&&<Suspense fallback={null}><RawVolumeViewer event={inspect.event} currentDate={inspect.date} published={rawVolumePublished(s.index,inspect.event)} onClose={()=>setInspect(null)}/></Suspense>}
    {!s.isRunning&&!s.retryFrame&&s.sourceMode==='live'&&s.index&&s.gridFrame.time===s.date&&!s.events.some(item=>item.eventId===e.eventId)&&
      <MissingDepth key={JSON.stringify([s.index.revision,e.detailUrl,e.eventId,s.timeMode,s.date,s.depth])} index={s.index} mode={s.timeMode} date={s.date} depth={s.depth} event={e}/>}
    <div className="summary-grid">
      <Metric label="事件整体时段" value={`${e.startTime} 至 ${e.endTime}`} variant="period"/>
      <Metric label="持续切片" value={monthly?e.durationSteps:e.durationDays} unit={monthly?'个月':'天'} note={monthly?'（非日精度）':undefined}/>
      <Metric label="全时段深度范围" value={`${e.depthRange[0]}–${e.depthRange[1]}`} unit="m"/>
      <Metric label="最大影响面积" value={e.areaKm2} unit="km²" variant="area"/>
      <Metric label="温度峰值" value={e.temperaturePeak} unit="°C" color={chartColors.temperature}/>
      <Metric label="最低溶解氧" value={e.oxygenMinimum} unit={s.sourceMode==='demo'?'μmol/kg':'mmol/m³'} color={chartColors.oxygen}/>
      <Metric label="最低 pH" value={e.phMinimum} color={chartColors.ph}/>
    </div>
  </section>;
}
function Metric({label,value,unit,note,color,variant}:{
  label:string;value:string|number|null|undefined;unit?:string;note?:string;color?:string;variant?:'period'|'area';
}){
  const text=typeof value==='number'?(Number.isFinite(value)?value.toLocaleString():null):value;
  return <div className={`summary-metric${variant?` summary-metric-${variant}`:''}`}>
    <span className="summary-label">
      {color&&<i className="summary-dot" style={{backgroundColor:color}} aria-hidden="true"/>}
      {label}
    </span>
    <div className="summary-reading">
      {text==null?<span className="summary-missing">暂无数据</span>:<>
        <strong className="summary-value">{text}</strong>
        {unit&&<> <span className="summary-unit">{unit}</span></>}
        {note&&<> <span className="summary-note">{note}</span></>}
      </>}
    </div>
  </div>;
}
