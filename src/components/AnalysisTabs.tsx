import { memo } from 'react';
import { Tabs } from 'antd';
import DepthSelection, { ProfileDateSelection } from './DepthSelection';
import { EventTimeline, DepthProfile } from './Charts';
import { useAnalysisStore } from '../store/useAnalysisStore';

export default memo(function AnalysisTabs(){
  const activeKey=useAnalysisStore(s=>s.chartType);
  const setActiveKey=useAnalysisStore(s=>s.setChartType);
  const empty=useAnalysisStore(s=>!s.detailLoading && s.sourceMode!=='connecting' && (!s.currentEvent||!(activeKey==='time'?s.timeline:s.profiles).length));
  return <section className={`analysis-tabs card${empty?' is-empty':''}`}>
    <Tabs activeKey={activeKey} onChange={key=>{if(key==='time'||key==='depth')setActiveKey(key);}} tabBarExtraContent={{right:activeKey==='time'?<DepthSelection/>:<ProfileDateSelection/>}} items={[
      {key:'time',label:'时间变化',children:<EventTimeline/>},
      {key:'depth',label:'深度结构',children:<DepthProfile/>},
    ]}/>
  </section>;
});
