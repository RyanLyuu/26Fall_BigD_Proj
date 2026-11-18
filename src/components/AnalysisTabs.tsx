import { useState } from 'react';
import { Tabs } from 'antd';
import DepthSelection from './DepthSelection';
import { EventTimeline, DepthProfile } from './Charts';
import { useAnalysisStore } from '../store/useAnalysisStore';

export default function AnalysisTabs(){
  const [activeKey,setActiveKey]=useState('time');
  const s=useAnalysisStore();
  const loading=s.isRunning||s.detailLoading||s.sourceMode==='connecting';
  const points=activeKey==='time'?s.timeline:s.profiles;
  const empty=!loading&&(!s.currentEvent||!points.length);
  return <section className={`analysis-tabs card${empty?' is-empty':''}`}>
    <Tabs activeKey={activeKey} onChange={setActiveKey} tabBarExtraContent={{right:<DepthSelection/>}} items={[
      {key:'time',label:'时间变化',children:<EventTimeline/>},
      {key:'depth',label:'深度结构',children:<DepthProfile/>},
    ]}/>
  </section>;
}
