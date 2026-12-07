import { useShallow } from 'zustand/react/shallow';
import { Select } from 'antd';
import { useAnalysisStore } from '../store/useAnalysisStore';

export default function DepthSelection(){
  const {timelineDepth,timelineDepths,setTimelineDepth}=useAnalysisStore(useShallow(
    ({timelineDepth,timelineDepths,setTimelineDepth})=>({timelineDepth,timelineDepths,setTimelineDepth})
  ));
  return <div className="selection-field chart-selection">
    <label htmlFor="timeline-depth">曲线深度</label>
    <Select<number> id="timeline-depth" aria-label="选择时间曲线的水深"
      value={timelineDepth??undefined} placeholder="暂无水层"
      options={timelineDepths.map(depth=>({label:`${depth} m`,value:depth}))}
      disabled={timelineDepths.length<2} onChange={setTimelineDepth}/>
  </div>;
}

export function ProfileDateSelection(){
  const {profileDate,profileDates,setProfileDate,monthly}=useAnalysisStore(useShallow(
    ({profileDate,profileDates,setProfileDate,currentEvent})=>({
      profileDate,profileDates,setProfileDate,monthly:currentEvent?.timeScale==='monthly',
    })
  ));
  return <div className="selection-field chart-selection profile-date-selection">
    <label htmlFor="profile-date">剖面日期</label>
    <Select<string> id="profile-date" aria-label="选择深度剖面的日期"
      value={profileDates.length?profileDate??undefined:undefined} placeholder="暂无日期"
      options={profileDates.map(date=>({label:monthly?date.slice(0,7):date,value:date}))}
      disabled={profileDates.length<2} onChange={setProfileDate}/>
  </div>;
}
