import { Button } from 'antd';
import { DownloadOutlined, RobotOutlined, CheckCircleFilled, ExclamationCircleOutlined } from '@ant-design/icons';
import { useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useAnalysisStore } from './store/useAnalysisStore';
import OceanMap from './components/OceanMap';
import EventSummary from './components/EventSummary';
import AnalysisTabs from './components/AnalysisTabs';
import AIAssistantWindow, { assistantWindowId } from './components/AIAssistantWindow';
import EventList from './components/EventList';
import { eventFocusCenter } from './lib/eventSelection';
import { createAnalysisHost, type AnalysisMapHandle } from './lib/agentAnalysisHost';
import type { OceanEvent } from './types';
import SelectionBar from './components/SelectionBar';
export default function App() {
  const [aiOpen, setAiOpen] = useState(false);
  const aiLauncherRef = useRef<HTMLButtonElement>(null);
  const s = useAnalysisStore();
  const [showEvents,setShowEvents]=useState(()=>window.location.hash==='#events');
  const [focusEvent,setFocusEvent]=useState<{eventId:string;center:OceanEvent['coordinates']}|null>(null);
  const viewportRef=useRef<AnalysisMapHandle>(null);
  const agentHost=useMemo(()=>createAnalysisHost({
    getMap:()=>viewportRef.current,
    isVisible:()=>window.location.hash!=='#events',
    reveal:()=>{
      if(window.location.hash!=='#events')return;
      window.location.hash='analysis';
      flushSync(()=>{setFocusEvent(null);setShowEvents(false);});
      window.scrollTo(0,0);
    },
  }),[]);
  useEffect(()=>{
    const navigate=()=>{const list=window.location.hash==='#events';setShowEvents(list);if(list)setFocusEvent(null);};
    window.addEventListener('hashchange',navigate);
    return ()=>window.removeEventListener('hashchange',navigate);
  },[]);
  function openEvent(event:OceanEvent){
    const state=useAnalysisStore.getState();
    if(state.isRunning||state.retryFrame)return;
    const target=state.events.find(item=>item.eventId===event.eventId);
    if(!target)return;
    void state.selectEvent(target);
    setFocusEvent({eventId:target.eventId,center:eventFocusCenter(state.gridFrame,target)});
    setShowEvents(false);
    window.location.hash='analysis';
    window.scrollTo(0,0);
  }
  useEffect(()=>{
    void useAnalysisStore.getState().refresh();
    const timer=window.setInterval(()=>{if(document.visibilityState==='visible')void useAnalysisStore.getState().refresh();},30000);
    const visible=()=>{if(document.visibilityState==='visible')void useAnalysisStore.getState().refresh();};
    document.addEventListener('visibilitychange',visible);
    return()=>{window.clearInterval(timer);document.removeEventListener('visibilitychange',visible);};
  },[]);
  function exportResult(){
    const blob=new Blob([JSON.stringify({revision:s.index?.revision,source:s.sourceMode,date:s.date,depth:s.depth,timelineDepth:s.timelineDepth,profileDate:s.profileDate,profileDepth:s.profileDepth,event:s.eventData??s.currentEvent,timeline:s.timeline,profile:s.profiles,limitations:s.index?.limitations},null,2)],{type:'application/json'});
    const url=URL.createObjectURL(blob);const anchor=document.createElement('a');anchor.href=url;anchor.download=`ocean-analysis-${s.date}.json`;anchor.click();URL.revokeObjectURL(url);
  }
  const statusTone=s.isRunning||s.sourceMode==='connecting'?'loading':s.error?'error':s.sourceMode==='demo'?'demo':'ready';
  const statusText=statusTone==='loading'?(s.isRunning?'读取结果中':'连接数据中')
    :statusTone==='error'?(s.gridFrame.time?'保留上次缓存':'数据连接失败')
    :statusTone==='demo'?'演示模式':'服务器结果缓存';

  return <div className="app-shell">
    <header className="topbar">
      <div className="brand"><div className="brand-mark">◒</div><h1>海洋复合极端事件智能分析系统</h1></div>
      <nav className="top-nav" aria-label="主导航">
        <a href="#analysis" className={!showEvents?'active':undefined} aria-current={!showEvents?'page':undefined}>数据分析</a>
        <a href="#events" className={showEvents?'active':undefined} aria-current={showEvents?'page':undefined}>事件列表</a>
      </nav>
      <div className="top-actions">
        <span className="data-status" data-tone={statusTone} title={s.error??undefined} role="status">
          {statusTone==='loading'?<span className="loading-dot" aria-hidden="true"/>
            :statusTone==='error'?<ExclamationCircleOutlined aria-hidden="true"/>:<CheckCircleFilled aria-hidden="true"/>}
          {statusText}
        </span>
        <button type="button" className="agent-launcher" ref={aiLauncherRef} title="AI 研究助手"
          aria-label="AI 研究助手" aria-haspopup="dialog" aria-expanded={aiOpen}
          aria-controls={aiOpen ? assistantWindowId : undefined} onClick={() => setAiOpen(open => !open)}>
          <RobotOutlined aria-hidden="true"/><span className="agent-launcher-label">AI 研究助手</span>
        </button>
        <Button type="text" className="export-action" icon={<DownloadOutlined/>} aria-label="导出" title="导出"
          disabled={!s.currentEvent||s.detailLoading||s.isRunning} onClick={exportResult}><span className="export-label">导出</span></Button>
      </div>
    </header>
    <main className="page">
      <SelectionBar/>
      {showEvents ? <EventList onOpen={openEvent}/> : <section className="analysis-grid">
        <div className="map-column"><OceanMap viewportRef={viewportRef} initialCenter={focusEvent?.eventId===s.currentEvent?.eventId?focusEvent?.center:undefined}/></div>
        <aside className="analysis-rail" aria-label="事件摘要与可视化">
          <EventSummary/>
          <AnalysisTabs/>
        </aside>
      </section>}
    </main>
    <footer><span>海洋复合极端事件智能分析系统</span><span>{s.sourceMode==='demo'?'合成演示数据':`缓存发布时间 ${s.index?.generatedAt?new Date(s.index.generatedAt).toLocaleString():'尚未发布'}`} · v0.3.0</span></footer>
    <AIAssistantWindow open={aiOpen} onClose={() => {
      setAiOpen(false);
      aiLauncherRef.current?.focus({ preventScroll: true });
    }} host={agentHost}/>
  </div>;
}
