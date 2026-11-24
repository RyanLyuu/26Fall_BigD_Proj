import { useState } from 'react';
import { Button, Empty, Pagination, Skeleton } from 'antd';
import { combinationFor, eventLayers } from '../lib/eventLayers';
import { useAnalysisStore } from '../store/useAnalysisStore';
import type { OceanEvent } from '../types';

const pageSize=12;
const number=new Intl.NumberFormat('zh-CN',{maximumFractionDigits:3});
function location([lon,lat]:[number,number]) {
  return `${number.format(Math.abs(lon))}°${lon<0?'W':'E'}，${number.format(Math.abs(lat))}°${lat<0?'S':'N'}`;
}

export default function EventList({onOpen}:{onOpen:(event:OceanEvent)=>void}) {
  const s=useAnalysisStore();
  const slice=[s.timeMode,s.date,s.depth,...s.selectedLayers].join('/');
  const [position,setPosition]=useState({slice,page:1});
  const page=Math.min(position.slice===slice?position.page:1, Math.max(1,Math.ceil(s.events.length/pageSize)));
  const busy=s.isRunning||s.sourceMode==='connecting';
  const failed=s.retryFrame||s.sourceMode==='unavailable';
  const available=!busy&&!failed;
  return <section className="card event-list" aria-labelledby="event-list-title" aria-busy={busy}>
    <div className="event-list-heading">
      <h2 id="event-list-title">事件列表 {available&&<small>共 {s.events.length} 个</small>}</h2>
    </div>
    {busy?<div role="status"><p>{s.notice}</p><Skeleton active title={false} paragraph={{rows:4}}/></div>
    :failed?<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={s.notice}>
      <Button size="small" onClick={()=>void s.refresh()}>重新连接</Button></Empty>
    :!s.events.length?<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={s.selectedLayers.length?'当天表层暂无符合条件的事件':'请选择要显示的事件类别'}/>
    :<>
      <div className="event-table-wrap">
        <table aria-labelledby="event-list-title">
          <thead><tr>{['事件类型','代表位置','起止时间','深度范围','最大影响面积',''].map((title,i)=><th key={i} scope="col" aria-label={title||'操作'}>{title}</th>)}</tr></thead>
          <tbody>{s.events.slice((page-1)*pageSize,page*pageSize).map(event=>{
            const layer=eventLayers.find(layer=>layer.key===combinationFor(event.variables))!;
            const monthly=event.timeScale==='monthly';
            return <tr key={event.eventId} className="event-list-row" onClick={()=>onOpen(event)}>
              <td><span className="event-option"><i style={{background:layer.colors[2]}}/>{layer.label}</span></td>
              <td>{location(event.coordinates)}</td>
              <td>{monthly?event.startTime.slice(0,7):event.startTime} 至 {monthly?event.endTime.slice(0,7):event.endTime}</td>
              <td>{event.depthRange.join('–')} m</td><td>{number.format(event.areaKm2)} km²</td>
              <td><Button type="link" size="small" aria-label={`查看${layer.label}事件，${location(event.coordinates)}`}
                onClick={click=>{click.stopPropagation();onOpen(event);}}>查看分析</Button></td>
            </tr>;
          })}</tbody>
        </table>
      </div>
      <Pagination size="small" current={page} pageSize={pageSize} total={s.events.length} hideOnSinglePage
        showSizeChanger={false} onChange={page=>setPosition({slice,page})}/>
    </>}
  </section>;
}
