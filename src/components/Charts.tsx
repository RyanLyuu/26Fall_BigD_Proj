import { memo, useEffect, useRef } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Empty, Spin } from 'antd';
import * as echarts from 'echarts';
import { useAnalysisStore } from '../store/useAnalysisStore';

function Chart({option,className='mini-chart'}:{option:echarts.EChartsOption;className?:string}) {
  const ref=useRef<HTMLDivElement>(null);
  const instance=useRef<echarts.ECharts|undefined>(undefined);
  const latest=useRef(option);
  useEffect(()=>{latest.current=option;instance.current?.setOption(option,{notMerge:true});},[option]);
  useEffect(()=>{
    const container=ref.current;if(!container)return;
    const resize=()=>{
      if(!container.clientWidth||!container.clientHeight)return;
      if(!instance.current){instance.current=echarts.init(container);instance.current.setOption(latest.current);}
      else instance.current.resize();
    };
    const observer=new ResizeObserver(resize);observer.observe(container);resize();
    return()=>{observer.disconnect();instance.current?.dispose();instance.current=undefined;};
  },[]);
  return <div ref={ref} className={className}/>;
}
const axisLabel={color:'#687386',fontSize:12};
const variables=[
  {key:'temperature' as const,name:'海水温度',unit:'°C',color:'#E64B35'},
  {key:'oxygen' as const,name:'溶解氧',unit:'mmol/m³',color:'#2389DA'},
  {key:'ph' as const,name:'pH',unit:'',color:'#7C4DCE'},
];

function ChartLoading({profile=false,message='正在读取事件缓存…'}:{profile?:boolean;message?:string}){
  return <div className={profile?'depth-view chart-pending':'timeline-view chart-pending'} aria-busy="true">
    <div className="chart-view-header"><div><h3>{profile?'水体垂向结构':'多要素时间变化'}</h3><p role="status"><Spin size="small"/> {message}</p></div></div>
    <div className={profile?'profile-grid':'timeline-grid'} aria-hidden="true">
      {variables.map(item=><div className={profile?'profile-item':'small-multiple'} key={item.key}>
        <div className="small-title"><b>{item.name}</b><span>{item.unit}</span></div>
        <div className="chart-skeleton"/>
      </div>)}
    </div>
  </div>;
}

export const EventTimeline=memo(function EventTimeline(){
  const s=useAnalysisStore(useShallow(({currentEvent,detailLoading,detailError,sourceMode,timeline,timelineDepth})=>({currentEvent,detailLoading,detailError,sourceMode,timeline,timelineDepth})));const e=s.currentEvent;
  if(s.detailLoading||s.sourceMode==='connecting')return <ChartLoading message={s.detailLoading?'正在读取事件详情…':'正在连接数据…'}/>;
  if(!e||!s.timeline.length)return <Empty className="chart-empty" image={Empty.PRESENTED_IMAGE_SIMPLE} description={s.detailError?'事件曲线暂未加载':'选择有曲线数据的事件'}/>;
  const hasThresholds=s.timeline.some(p=>p.thresholds?.some(Number.isFinite));
  const dates=s.timeline.map(x=>x.date);
  const eventDays=dates.filter(d=>s.sourceMode==='demo'?d>=e.startTime.slice(5)&&d<=e.endTime.slice(5):d>=e.startTime&&d<=e.endTime);
  return <div className="timeline-view"><div className="chart-view-header"><div><h3>多要素时间变化</h3><p>{s.sourceMode==='demo'?'合成演示曲线':`代表格点 ${e.coordinates.join('°, ')}° · ${s.timelineDepth} m · ${hasThresholds?'虚线为该层阈值':'该层暂无可用阈值'}`}</p></div></div><div className="timeline-grid">
    {variables.map((item,i)=>{
      const thresholds=s.timeline.map(x=>x.thresholds?.[i]??(s.sourceMode==='demo'?[29.5,200,7.96][i]:null));
      const unit=s.sourceMode==='demo'&&i===1?'μmol/kg':item.unit;
      return <div className="small-multiple" key={item.key}><div className="small-title"><b style={{color:item.color}}>{item.name}</b><span>{unit}</span></div><Chart option={{
        animation:false,grid:{left:52,right:12,top:12,bottom:25},
        tooltip:{trigger:'axis',formatter:(params:any)=>{
          const p=params[0],threshold=thresholds[p.dataIndex],value=s.timeline[p.dataIndex][item.key];
          const abnormal=value!==null&&threshold!==null&&(i===0?value>threshold:value<threshold);
          return `${p.axisValue}<br/>${item.name}：${value??'缺失'} ${unit}<br/>阈值：${threshold??'暂无可用阈值'}<br/>状态：${value===null||threshold===null?'不可判定':abnormal?'异常':'未越阈值'}`;
        }},
        xAxis:{type:'category',boundaryGap:false,data:dates,axisLabel:{...axisLabel,formatter:(value:string)=>value.slice(-5)},axisLine:{lineStyle:{color:'#d7deea'}}},
        yAxis:{type:'value',scale:true,splitNumber:3,axisLabel:{...axisLabel,hideOverlap:true,formatter:(value:number)=>value.toFixed(i===2?3:1)},splitLine:{lineStyle:{color:'#edf0f5'}}},
        series:[{type:'line',data:s.timeline.map(x=>x[item.key]),connectNulls:false,symbol:'none',lineStyle:{color:item.color,width:2.2},markArea:{silent:true,itemStyle:{color:'rgba(185,28,75,.08)'},data:eventDays.length?[[{xAxis:eventDays[0]},{xAxis:eventDays[eventDays.length-1]}]]:[]}},
          {name:'阈值',type:'line',data:thresholds,symbol:'none',connectNulls:false,lineStyle:{color:item.color,type:'dashed',opacity:.65}}],
      }}/></div>;
    })}
  </div></div>;
});
export const DepthProfile=memo(function DepthProfile(){
  const s=useAnalysisStore(useShallow(({currentEvent,detailLoading,detailError,sourceMode,profiles,profileDate,profileDepth})=>({currentEvent,detailLoading,detailError,sourceMode,profiles,profileDate,profileDepth})));const e=s.currentEvent;
  if(s.detailLoading||s.sourceMode==='connecting')return <ChartLoading profile message={s.detailLoading?'正在读取事件详情…':'正在连接数据…'}/>;
  if(!e||!s.profiles.length)return <Empty className="chart-empty" image={Empty.PRESENTED_IMAGE_SIMPLE} description={s.detailError?'深度剖面暂未加载':'该日期暂无当前事件代表格点剖面'}/>;
  return <div className="depth-view"><div className="chart-view-header"><div><h3>水体垂向结构</h3><p>{s.profileDate} · 当前事件代表格点 · 缺失水层不连接</p></div><span className="current-depth">{s.profileDepth} m</span></div><div className="profile-grid">
    {variables.map((item,i)=><div className="profile-item" key={item.key}><div className="small-title"><b style={{color:item.color}}>{item.name}</b><span>{item.unit}</span></div><Chart option={{animation:false,grid:{left:i===0?38:12,right:10,top:12,bottom:36},tooltip:{trigger:'item',formatter:(p:any)=>`${p.value[1]} m<br/>${item.name}：${p.value[0]??'缺失'} ${item.unit}`},
      xAxis:{type:'value',scale:true,splitNumber:2,axisLabel,splitLine:{lineStyle:{color:'#edf0f5'}}},
      yAxis:{type:'value',inverse:true,min:0,max:50,name:i===0?'深度（m）':'',nameTextStyle:{color:'#687386'},axisLabel:i===0?axisLabel:{show:false},splitLine:{lineStyle:{color:'#edf0f5'}}},
      series:[{type:'line',data:s.profiles.map(p=>[p[item.key],p.depth]),connectNulls:false,symbolSize:6,lineStyle:{color:item.color,width:2.4},itemStyle:{color:item.color},markLine:{symbol:'none',label:{show:false},lineStyle:{color:'#172033',type:'dashed'},data:s.profileDepth==null?[]:[{yAxis:s.profileDepth}]}}],
    }}/></div>)}
  </div></div>;
});
