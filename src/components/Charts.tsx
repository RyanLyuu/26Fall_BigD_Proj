import { memo, useEffect, useRef } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Empty, Spin } from 'antd';
import * as echarts from 'echarts';
import { useAnalysisStore } from '../store/useAnalysisStore';
import { chartColors } from '../lib/chartColors';

function Chart({option,className}:{option:echarts.EChartsOption;className:string}) {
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
const axisLine={lineStyle:{color:'#d7deea'}};
const gridLine={lineStyle:{color:'#e2e8f0',type:'dashed' as const}};
const guideLine={color:'#738398',type:'dashed' as const,width:1};
const referenceLine={color:'#94a3b8',type:'dashed' as const,opacity:.65};
function chartFill(color:string,horizontal=false){
  return new echarts.graphic.LinearGradient(horizontal?1:0,0,0,horizontal?0:1,[
    {offset:0,color:echarts.color.modifyAlpha(color,.12)},
    {offset:1,color:echarts.color.modifyAlpha(color,0)},
  ]);
}
const variables=[
  {key:'temperature' as const,name:'海水温度',unit:'°C',color:chartColors.temperature},
  {key:'oxygen' as const,name:'溶解氧',unit:'mmol/m³',color:chartColors.oxygen},
  {key:'ph' as const,name:'pH',unit:'',color:chartColors.ph},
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
  const demo=s.sourceMode==='demo';
  const dates=s.timeline.map(point=>point.date);
  const start=demo?e.startTime.slice(5):e.startTime, end=demo?e.endTime.slice(5):e.endTime;
  const eventDays=dates.filter(date=>date>=start&&date<=end);
  const first=eventDays[0],last=eventDays[eventDays.length-1];
  const borders=eventDays.length?[...new Set([first,last])].map(xAxis=>({xAxis})):[];
  const tracks=variables.map((item,i)=>({...item,unit:demo&&i===1?'μmol/kg':item.unit,
    values:s.timeline.map(point=>point[item.key]),
    thresholds:s.timeline.map(point=>point.thresholds?.[i]??(demo?[29.5,200,7.96][i]:null)),
  }));
  const hasThresholds=tracks.some(track=>track.thresholds.some(Number.isFinite));
  // One chart with three grids keeps the date and the hover position aligned.
  const option:echarts.EChartsOption={
    animation:false,
    grid:tracks.map((_,i)=>({left:52,right:30,top:`${i*100/tracks.length+7}%`,height:'20%'})),
    axisPointer:{link:[{xAxisIndex:'all'}],label:{show:false}},
    tooltip:{trigger:'axis',confine:true,transitionDuration:0,
      axisPointer:{type:'line',lineStyle:guideLine},
      formatter:params=>{
        const result=Array.isArray(params)?params[0]:params;
        if(!result)return '';
        const index=result.dataIndex,date=dates[index];
        if(!date)return '';
        return [`<b>${echarts.format.encodeHTML(date)}</b>`,...tracks.map((item,i)=>{
          const value=item.values[index],threshold=item.thresholds[index];
          const measurement=`<span style="color:${item.color}">●</span> ${item.name}：${value===null?'缺失':`${value} ${item.unit}`}`;
          if(threshold===null||!Number.isFinite(threshold))return measurement;
          const status=value===null?'不可判定':(i===0?value>threshold:value<threshold)?'异常':'未越阈值';
          return `${measurement}<br/><span style="color:#687386">阈值：${threshold} · ${status}</span>`;
        })].join('<br/>');
      },
    },
    xAxis:tracks.map((_,i)=>({type:'category',gridIndex:i,boundaryGap:false,data:dates,
      axisLabel:{...axisLabel,show:i===tracks.length-1,hideOverlap:true,margin:6,
        formatter:(value:string)=>e.timeScale==='monthly'?value.slice(0,7):value.slice(-5)},
      axisTick:{show:i===tracks.length-1},axisLine,
    })),
    yAxis:tracks.map((_,i)=>({type:'value',gridIndex:i,scale:true,splitNumber:3,
      axisLabel:{...axisLabel,hideOverlap:true,formatter:(value:number)=>value.toFixed(i===2?3:1)},
      splitLine:gridLine,
    })),
    series:tracks.flatMap<echarts.LineSeriesOption>((item,i)=>[
      {name:item.name,type:'line',xAxisIndex:i,yAxisIndex:i,data:item.values,connectNulls:false,symbol:'none',
        lineStyle:{color:item.color,width:2.2},
        areaStyle:{origin:'start',opacity:1,color:chartFill(item.color)},
        markArea:{silent:true,itemStyle:{color:'rgba(15, 23, 42, .03)'},data:first!==last?[[{xAxis:first},{xAxis:last}]]:[]},
        markLine:{silent:true,symbol:'none',label:{show:false},lineStyle:referenceLine,data:borders},
      },
      {name:'阈值',type:'line',xAxisIndex:i,yAxisIndex:i,data:item.thresholds,symbol:'none',connectNulls:false,
        lineStyle:{color:item.color,type:'dashed',opacity:.65}},
    ]),
  };
  return <div className="timeline-view"><div className="chart-view-header"><div><h3>多要素时间变化</h3><p>{demo?'合成演示曲线':`代表格点 ${e.coordinates.join('°, ')}° · ${s.timelineDepth} m${hasThresholds?' · 彩色虚线为该层阈值':''}`}</p></div></div>
    <div className="timeline-plots">
      <Chart className="timeline-chart" option={option}/>
      <div className="timeline-plot-titles">{tracks.map(item=><div className="small-title" key={item.key}><b style={{color:item.color}}>{item.name}</b><span>{item.unit}</span></div>)}</div>
    </div>
  </div>;
});

// ECharts fills a line with two numeric axes toward the bottom. For a
// vertical profile, fill each measured stretch toward the left instead.
function profileFill(points:[number|null,number][],color:string,i:number):echarts.CustomSeriesOption{
  const segments:number[][][]=[];
  let segment:number[][]=[];
  for(const [value,depth] of points){
    if(value===null){
      if(segment.length>1)segments.push(segment);
      segment=[];
    }else segment.push([value,depth]);
  }
  if(segment.length>1)segments.push(segment);
  const fill=chartFill(color,true);
  return {
    type:'custom',xAxisIndex:i,yAxisIndex:i,z:1,silent:true,clip:true,tooltip:{show:false},
    encode:{x:-1,y:-1},data:segments.map((_,index)=>index),
    renderItem:(params,api)=>{
      const points=segments[params.dataIndex].map(point=>api.coord(point));
      const left=(params.coordSys as typeof params.coordSys & {x:number}).x;
      points.push([left,points[points.length-1][1]],[left,points[0][1]]);
      return {type:'polygon',shape:{points},style:{fill}};
    },
  };
}

export const DepthProfile=memo(function DepthProfile(){
  const s=useAnalysisStore(useShallow(({currentEvent,detailLoading,detailError,sourceMode,profiles,profileDate,profileDepth})=>({currentEvent,detailLoading,detailError,sourceMode,profiles,profileDate,profileDepth})));const e=s.currentEvent;
  if(s.detailLoading||s.sourceMode==='connecting')return <ChartLoading profile message={s.detailLoading?'正在读取事件详情…':'正在连接数据…'}/>;
  if(!e||!s.profiles.length)return <Empty className="chart-empty" image={Empty.PRESENTED_IMAGE_SIMPLE} description={s.detailError?'深度剖面暂未加载':'该日期暂无当前事件代表格点剖面'}/>;
  const measured=s.profiles.filter(point=>Number.isFinite(point.depth)).sort((a,b)=>a.depth-b.depth);
  const maxDepth=Math.ceil(Math.max(50,s.profileDepth??0,measured[measured.length-1]?.depth??0)/10)*10;
  const tracks=variables.map(item=>({...item,
    unit:s.sourceMode==='demo'&&item.key==='oxygen'?'μmol/kg':item.unit,
    points:measured.map(point=>[Number.isFinite(point[item.key])?point[item.key]:null,point.depth] as [number|null,number]),
  }));
  const option:echarts.EChartsOption={
    animation:false,
    grid:tracks.map((_,i)=>({left:`${10.5+i*30}%`,width:'25.5%',top:26,bottom:30})),
    axisPointer:{link:[{yAxisIndex:'all'}],label:{show:false}},
    tooltip:{trigger:'axis',confine:true,transitionDuration:0,
      axisPointer:{axis:'y',type:'line',snap:true,lineStyle:guideLine},
      formatter:params=>{
        const result=Array.isArray(params)?params[0]:params;
        const point=result&&measured[result.dataIndex];
        if(!point)return '';
        return [`<b>${point.depth} m</b>`,...tracks.map(item=>{
          const value=point[item.key];
          return `<span style="color:${item.color}">●</span> ${item.name}：${Number.isFinite(value)?`${value}${item.unit?' '+item.unit:''}`:'缺失'}`;
        })].join('<br/>');
      },
    },
    xAxis:tracks.map((_,i)=>({type:'value',gridIndex:i,scale:true,splitNumber:2,
      axisLabel:{...axisLabel,hideOverlap:true,fontSize:11,showMinLabel:false,showMaxLabel:false},
      axisLine:{...axisLine,show:true,onZero:false},
      axisTick:{show:true,lineStyle:axisLine.lineStyle},splitLine:{show:false},
    })),
    yAxis:tracks.map((_,i)=>({type:'value',gridIndex:i,inverse:true,min:0,max:maxDepth,splitNumber:5,
      axisLabel:{...axisLabel,fontSize:11,margin:5,show:i===0,formatter:(value:number)=>`${value} m`},
      axisLine:{show:false},axisTick:{show:false},splitLine:gridLine,
    })),
    series:tracks.flatMap<echarts.CustomSeriesOption|echarts.LineSeriesOption>((item,i)=>[
      profileFill(item.points,item.color,i),
      {name:item.name,type:'line',xAxisIndex:i,yAxisIndex:i,data:item.points,connectNulls:false,
        symbol:'circle',symbolSize:4,showAllSymbol:true,lineStyle:{color:item.color,width:2.2},itemStyle:{color:item.color},
        markLine:{silent:true,symbol:'none',label:{show:false},lineStyle:referenceLine,
          data:s.profileDepth===null?[]:[{yAxis:s.profileDepth}]},
      },
    ]),
  };
  const date=e.timeScale==='monthly'?s.profileDate?.slice(0,7):s.profileDate;
  return <div className="depth-view"><div className="chart-view-header"><div><h3>水体垂向结构</h3>
    <p>{s.sourceMode==='demo'?'合成演示剖面':`代表格点 ${e.coordinates.join('°, ')}°`} · {date}{s.profileDepth!==null&&` · 虚线：代表深度 ${s.profileDepth} m`}</p>
  </div></div>
    <div className="profile-plots">
      <Chart className="profile-chart" option={option}/>
      <div className="profile-plot-titles">{tracks.map(item=><div className="small-title" key={item.key}><b style={{color:item.color}}>{item.name}</b><span>{item.unit}</span></div>)}</div>
    </div>
  </div>;
});
