import { Button, Drawer } from 'antd';
import { RobotOutlined, MessageOutlined } from '@ant-design/icons';
import { useState } from 'react';
import { useAnalysisStore } from '../store/useAnalysisStore';
import ai from '../mock/ai.json';
interface Props { open:boolean; onClose:()=>void }
const questions=Object.keys(ai) as (keyof typeof ai)[];
export default function AIAssistantDrawer({open,onClose}:Props){
 const s=useAnalysisStore();const e=s.currentEvent;const [answer,setAnswer]=useState<{id:string;text:string}|null>(null);
 return <Drawer title={<span><RobotOutlined/> AI 研究助手</span>} open={open} onClose={onClose} width={420} className="ai-drawer">
 {e?<><div className="ai-context"><b>回答依据</b><span>{e.dataSources.join('、')} · {e.startTime} 至 {e.endTime} · {e.depthRange[0]}–{e.depthRange[1]} m</span></div><div className="ai-block"><div className="ai-block-title">代表格点</div><p>{Math.abs(e.coordinates[0]).toFixed(1)}°{e.coordinates[0]<0?'W':'E'}、{Math.abs(e.coordinates[1]).toFixed(1)}°{e.coordinates[1]<0?'S':'N'}</p></div>
 {answer?.id===e.eventId&&<div className="ai-answer"><MessageOutlined/><span>{answer.text}</span></div>}
 <div className="ai-block-title quick-title">快捷问题</div><div className="questions">{questions.map((q,i)=><Button key={q} onClick={()=>setAnswer({id:e.eventId,text:s.sourceMode==='demo'?ai[q]:[
 '这里的复合异常表示同网格、同时间切片有多个变量同时越过各自阈值。它是共现识别，不证明因果；还需结合环流、混合层、生产力等资料诊断驱动。',
 `请查看“深度结构”。剖面显示当前日期代表格点的 7 个目标深度，事件覆盖 ${e.depthRange.join('–')} m；没有观测值的水层保留缺失，不向海底外推。`,
 `当前质量说明：${e.confidence}。近期短窗阈值、产品差异及分片追踪会影响结果，不能当作已验证的全球完整事件或生态损害结论。`,
 ][i]})}>{q}</Button>)}</div></>:<p>{s.notice} 请先选择一个事件。</p>}
 <p className="ai-disclaimer">本地规则模板，不调用大模型；不会据共现结果推断成因。</p></Drawer>;
}
