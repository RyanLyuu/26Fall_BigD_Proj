import { Button, Collapse, Drawer, Select } from 'antd';
import { PlayCircleOutlined, SettingOutlined } from '@ant-design/icons';
import { useAnalysisStore } from '../store/useAnalysisStore';
interface Props { open:boolean; onClose:()=>void }
export default function ControlPanel({open,onClose}:Props){const s=useAnalysisStore(); return <Drawer className="analysis-drawer" title={<span><SettingOutlined/> 设置分析条件</span>} open={open} onClose={onClose} width={420} footer={<Button type="primary" block icon={<PlayCircleOutlined/>} loading={s.isRunning} onClick={s.runAnalysis}>运行分析</Button>}>
 <div className="drawer-intro">选择研究范围与事件判识条件，分析结果会同步更新地图、图表和事件摘要。</div>
 <label>研究区域<Select value="全球海域" options={[{label:'全球海域（当前产品共同覆盖范围）',value:'全球海域'}]}/></label>
 <label>时间尺度<Select value={s.timeMode} onChange={timeMode=>s.set({timeMode,date:''})} options={[{label:'近期 · 日均',value:'recent'},{label:'历史 · 月均',value:'historical'}]}/></label>
 <label>已缓存时间切片<Select showSearch value={s.date||undefined} onChange={date=>s.set({date})} options={[...new Set(s.index?.frames.filter(f=>f.mode===s.timeMode).map(f=>f.date)??[])].map(date=>({label:date,value:date}))}/></label>
 <label>分析深度<Select value={s.depth} onChange={depth=>s.set({depth})} options={(s.index?.depths??[1,5,10,20,30,40,50]).map(depth=>({label:`${depth} m`,value:depth}))}/></label>
 <label>分析变量<Select value={s.variable} onChange={variable=>s.set({variable})} options={['全部变量','温度','溶解氧','pH','复合事件'].map(v=>({label:v,value:v}))}/></label>
 <label>数据产品<Select value={s.timeMode==='historical'?'GLORYS12 + CMEMS多年BGC':'CMEMS全球物理分析预报 + CMEMS分析预报BGC'} options={[{label:s.timeMode==='historical'?'GLORYS12 + CMEMS多年BGC':'CMEMS全球物理分析预报 + CMEMS分析预报BGC',value:s.timeMode==='historical'?'GLORYS12 + CMEMS多年BGC':'CMEMS全球物理分析预报 + CMEMS分析预报BGC'}]}/></label>
 <Collapse ghost items={[{key:'advanced',label:'识别与缓存说明',children:<><label>事件类型<Select value={s.eventType} onChange={eventType=>s.set({eventType})} options={['全部事件','高温事件','低氧事件','高酸度事件','双要素复合事件','三要素复合事件'].map(v=>({label:v,value:v}))}/></label><div className="advanced-note">运行分析读取服务器预计算缓存，不会发起大规模即时计算。近期采用同月短窗探索性百分位，历史基准为 1993–2022 年；样本不足不判定。Ocetrac 对象编号暂限空间分片及时间窗口。</div></>}]} />
 </Drawer>}
