import { useMemo } from 'react';
import { Select } from 'antd';
import { useAnalysisStore } from '../store/useAnalysisStore';

export default function DepthSelection(){
  const s=useAnalysisStore();
  const demo=s.sourceMode==='demo';
  const depths=useMemo(()=>demo?[s.depth]:[...new Set((s.index?.frames??[])
    .filter(frame=>frame.mode===s.timeMode&&(!s.date||frame.date===s.date))
    .map(frame=>frame.depth))].sort((a,b)=>a-b),[demo,s.index,s.timeMode,s.date,s.depth]);
  return <div className="selection-field depth-selection">
    <label htmlFor="analysis-depth">深度</label>
    <Select<number>
      id="analysis-depth"
      aria-label="选择深度"
      value={depths.includes(s.depth)?s.depth:undefined}
      placeholder="暂无数据"
      options={depths.map(depth=>({label:`${depth} m`,value:depth}))}
      disabled={!depths.length||demo}
      onChange={depth=>s.set({depth})}
    />
  </div>;
}
