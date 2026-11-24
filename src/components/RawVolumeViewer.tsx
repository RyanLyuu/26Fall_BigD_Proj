import {useEffect,useMemo,useRef,useState} from 'react';
import {AimOutlined,CloseOutlined,LeftOutlined,RightOutlined,LoadingOutlined,BorderlessTableOutlined} from '@ant-design/icons';
import {getRawVolume,getRawPoints,initialVolumeDate,type RawVolume,type VolumePoint} from '../lib/rawVolume';
import {combinationFor,eventLayers} from '../lib/eventLayers';
import type {OceanEvent} from '../types';
import RawGridPlot from './RawGridPlot';
import './rawVolume.css';

interface Props {event:OceanEvent;currentDate:string;published:boolean;onClose:()=>void}
const empty:VolumePoint[]=[];
export default function RawVolumeViewer({event,currentDate,published,onClose}:Props){
  const dialog=useRef<HTMLDialogElement>(null);
  const [volume,setVolume]=useState<RawVolume|null>(null),[date,setDate]=useState('');
  const [depth,setDepth]=useState<number|'all'>('all'),[resetKey,setResetKey]=useState(0);
  const [metaAttempt,retryMeta]=useState(0),[frameAttempt,retryFrame]=useState(0);
  const [metaError,setMetaError]=useState('');
  const [frame,setFrame]=useState<{date:string;points?:VolumePoint[];error?:string}|null>(null);
  const layer=eventLayers.find(l=>l.key===combinationFor(event.variables))!;
  const monthly=event.timeScale==='monthly',format=(d:string)=>monthly?d.slice(0,7):d;
  useEffect(()=>{
    const node=dialog.current!;
    const overflow=document.body.style.overflow;
    document.body.style.overflow='hidden';node.showModal();
    return ()=>{node.close();document.body.style.overflow=overflow;};
  },[]);
  useEffect(()=>{
    if(!published)return;
    const c=new AbortController();
    getRawVolume(event,c.signal).then(v=>{
      if(!c.signal.aborted){setVolume(v);setDate(d=>v.dates.includes(d)?d:initialVolumeDate(v.dates,currentDate));}
    }).catch(err=>{if(!c.signal.aborted)setMetaError(err.message);});
    return ()=>c.abort();
  },[event,currentDate,published,metaAttempt]);
  useEffect(()=>{
    if(!volume||!date)return;
    const c=new AbortController();
    getRawPoints(volume,date,c.signal).then(points=>{
      if(!c.signal.aborted)setFrame({date,points});
    }).catch(err=>{if(!c.signal.aborted)setFrame({date,error:err.message});});
    return ()=>c.abort();
  },[volume,date,frameAttempt]);
  const slice=frame?.date===date?frame:undefined,points=slice?.points;
  const visible=useMemo(()=>!points?empty:depth==='all'?points:points.filter(p=>p[2]===depth),[points,depth]);
  const dates=volume?.dates??[],i=dates.indexOf(date);
  const error=metaError||slice?.error,loading=published&&!error&&!points;
  const step=(delta:number)=>{if(dates[i+delta])setDate(dates[i+delta]);};
  const offDate=Boolean(date&&currentDate&&!dates.includes(currentDate));
  const message=!published?'该版本尚未发布处理前格点':error?'原始格点暂未加载':loading?'正在读取原始格点…'
    :!visible.length?(depth==='all'?'该日期范围内没有原始超阈格点':'该深度层没有原始超阈格点'):'';
  return <dialog ref={dialog} className="volume-dialog" aria-labelledby="volume-title" onCancel={e=>{e.preventDefault();onClose();}}>
    <div className="volume-shell">
      <header className="volume-head">
        <div className="volume-heading"><h2 id="volume-title">三维格点分布</h2>
          <p><i style={{background:layer.colors[2]}}/>{layer.label}<span>·</span>{format(event.startTime)} 至 {format(event.endTime)}</p>
        </div>
        <div className="volume-controls">
          {volume&&<><label>深度 <select aria-label="三维格点深度层" value={depth} onChange={e=>setDepth(e.target.value==='all'?'all':Number(e.target.value))}>
            <option value="all">全部水层</option>{volume.depths.map(z=><option key={z} value={z}>{z} m</option>)}
          </select></label>
          <button className="volume-reset" title="恢复默认视角" aria-label="恢复默认视角" onClick={()=>setResetKey(k=>k+1)}><AimOutlined/><span>复位</span></button></>}
          <button className="volume-close" title="关闭（Esc）" aria-label="关闭三维格点分布" onClick={onClose} autoFocus><CloseOutlined/></button>
        </div>
      </header>
      <div className="volume-stage">
        {volume&&<RawGridPlot bounds={volume.bounds} depths={volume.depths} points={visible} color={layer.colors[2]} resetKey={resetKey}/>}
        {message&&<div className="volume-status" role="status">
          {loading?<LoadingOutlined spin/>:(!published||error)?<BorderlessTableOutlined/>:null}
          <b>{message}</b>
          {!published&&<small>当前缓存仅提供处理后的事件分布。</small>}
          {error&&<><small>{error}</small><button onClick={()=>{if(metaError){setMetaError('');retryMeta(x=>x+1);}else{setFrame(null);retryFrame(x=>x+1);}}}>重试</button></>}
        </div>}
      </div>
      <div className="volume-foot">
        <div className="volume-caption" title="显示固定范围内满足该事件要素的原始异常格点，可能包含后来被筛掉的斑块。深度轴使用独立比例尺。"><strong>原始超阈格点{points&&<> · {visible.length.toLocaleString('zh-CN')} 个</>}</strong><small>Ocetrac 处理前 · 事件全时段经纬范围</small></div>
        <div className="volume-stepper" role="group" aria-label="同一事件的时间切片">
          <button aria-label={monthly?'上一个月':'上一个日期'} disabled={i<=0} onClick={()=>step(-1)}><LeftOutlined/></button>
          <div aria-live="polite"><b>{format(date||currentDate)||'—'}</b>
            <small>{i>=0?`${i+1} / ${dates.length}${monthly?' 个月份':' 个日期'}`:'当前切片'}</small></div>
          <button aria-label={monthly?'下一个月':'下一个日期'} disabled={i<0||i===dates.length-1} onClick={()=>step(1)}><RightOutlined/></button>
        </div>
        <small className="volume-hint">{offDate?'工作台日期无对应切片，已定位至最近日期。':'拖拽旋转 · 滚轮或双指缩放'}</small>
      </div>
    </div>
  </dialog>;
}
