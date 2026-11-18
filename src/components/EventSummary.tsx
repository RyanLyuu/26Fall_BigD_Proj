import { Button, Empty, Skeleton } from 'antd';
import { useAnalysisStore } from '../store/useAnalysisStore';
const metric=(value:number|null,unit='')=>value===null?'暂无数据':`${value.toLocaleString()} ${unit}`;
export default function EventSummary(){
  const s=useAnalysisStore(); const e=s.currentEvent;
  if(!e){
    const loading=s.isRunning||s.sourceMode==='connecting';
    return <section className="event-summary card summary-placeholder" aria-busy={loading}>
      <div className="summary-heading"><h2>当前事件</h2></div>
      {loading?<Skeleton active title={false} paragraph={{rows:4,width:['88%','100%','100%','66%']}}/>:<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={s.error?'事件数据暂未加载':!s.selectedLayers.length?'选择要显示的事件类别':'所选类别在当前切片暂无事件'}/>}
      {(loading||s.error||!s.gridFrame.time)&&<p className="summary-copy" role="status">{s.notice}</p>}
      {!loading&&s.error&&<Button size="small" onClick={()=>void s.refresh()}>重新连接</Button>}
    </section>;
  }
  return <section className="event-summary card"><div className="summary-heading"><h2>{e.type}</h2></div><div className="summary-grid">
    <Metric label="发生时间" value={`${e.startTime} 至 ${e.endTime}`}/>
    <Metric label="持续切片" value={e.timeScale==='monthly'?`${e.durationSteps} 个月（非日精度）`:`${e.durationDays} 天`}/>
    <Metric label="深度范围" value={`${e.depthRange[0]}–${e.depthRange[1]} m`}/>
    <Metric label="最大影响面积" value={metric(e.areaKm2,'km²')}/>
    <Metric label="温度峰值" value={metric(e.temperaturePeak,'°C')} tone="hot"/>
    <Metric label="最低溶解氧" value={metric(e.oxygenMinimum,s.sourceMode==='demo'?'μmol/kg':'mmol/m³')} tone="oxygen"/>
    <Metric label="最低 pH" value={metric(e.phMinimum)} tone="acid"/>
  </div></section>;
}
function Metric({label,value,tone}:{label:string;value:string;tone?:string}){return <div className="summary-metric"><span>{label}</span><strong className={tone||''}>{value}</strong></div>;}
