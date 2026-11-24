import { useShallow } from 'zustand/react/shallow';
import { Select } from 'antd';
import { useAnalysisStore } from '../store/useAnalysisStore';

export default function DepthSelection(){
  const {timelineDepth,timelineDepths,setTimelineDepth}=useAnalysisStore(useShallow(
    ({timelineDepth,timelineDepths,setTimelineDepth})=>({timelineDepth,timelineDepths,setTimelineDepth})
  ));
  return <div className="selection-field depth-selection">
    <label htmlFor="timeline-depth">曲线深度</label>
    <Select<number> id="timeline-depth" aria-label="选择时间曲线的水深"
      value={timelineDepth??undefined} placeholder="暂无水层"
      options={timelineDepths.map(depth=>({label:`${depth} m`,value:depth}))}
      disabled={timelineDepths.length<2} onChange={setTimelineDepth}/>
  </div>;
}
