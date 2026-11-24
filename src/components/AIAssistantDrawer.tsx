import { Button, Drawer, Input } from 'antd';
import { RobotOutlined, SendOutlined } from '@ant-design/icons';
import { useEffect, useRef, useState } from 'react';
import type { FrontendResultRequest } from '../../ocean_agent/frontend/contracts';
import { createAgentTransport, FrontendAcknowledgmentError, runAgentTurn, type AnalysisHost } from '../../ocean_agent/frontend/workflow';
import { useAnalysisStore } from '../store/useAnalysisStore';
import ai from '../mock/ai.json';
import './aiAssistant.css';

interface Props { open: boolean; onClose: () => void; host: AnalysisHost }
interface ChatMessage { role: 'user' | 'assistant'; text: string }

const transport = createAgentTransport();
const eventQuestions = Object.keys(ai);
const generalQuestions = ['现在有哪些可用日期和时间尺度？', '高温和低氧共现是如何识别的？'];
const balanceError = '平台的模型账户余额不足，请联系管理员。';

function httpStatus(error: unknown) {
  return error instanceof Error ? Number(error.message.match(/returned HTTP (\d{3})\./)?.[1]) : NaN;
}

function chatError(error: unknown) {
  switch (httpStatus(error)) {
    case 402: return balanceError;
    case 404: return '研究助手不可用，或上次会话已过期。请发起新对话后重试。';
    case 409: return '上一轮请求仍在处理，请稍后重试。';
    case 429: return '请求较多，请稍后再试。';
    case 503: return '研究助手暂不可用，请稍后再试。';
    default: return '未能收到研究助手的回复，请稍后再试。';
  }
}

export default function AIAssistantDrawer({ open, onClose, host }: Props) {
  const event = useAnalysisStore(state => state.currentEvent);
  const sourceMode = useAnalysisStore(state => state.sourceMode);
  const notice = useAnalysisStore(state => state.notice);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState<FrontendResultRequest | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const sessionRef = useRef<string | null>(null);
  const endOfChat = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) endOfChat.current?.scrollIntoView({ block: 'nearest' });
  }, [open, busy, error, messages]);

  async function submit(text: string, retry?: FrontendResultRequest) {
    const question = text.trim();
    if (busyRef.current || (!retry && (!question || receipt))) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    if (!retry) {
      setMessage('');
      setMessages(history => [...history, { role: 'user', text: question }]);
    }
    try {
      const response = retry
        ? await transport.completeFrontendAction(retry)
        : await runAgentTurn({ host, transport, message: question, sessionId: sessionRef.current });
      sessionRef.current = response.session_id;
      setReceipt(null);
      setMessages(history => [...history, { role: 'assistant', text: response.answer }]);
    } catch (failure) {
      const pending = failure instanceof FrontendAcknowledgmentError ? failure.receipt : retry;
      const cause = failure instanceof FrontendAcknowledgmentError ? failure.cause : failure;
      if (pending && httpStatus(cause) !== 404) {
        // Retry the existing receipt without submitting the question again,
        // since the browser may have already changed the map or chart.
        setReceipt(pending);
        sessionRef.current = pending.session_id;
        setError(httpStatus(cause) === 402
          ? `页面已返回操作结果。${balanceError}余额恢复后可重试接收回答。`
          : '页面已返回操作结果，但未能收到最终回答。可重试接收回答。');
      } else {
        setReceipt(null);
        if (httpStatus(cause) === 404) sessionRef.current = null;
        if (!retry) setMessage(question);
        setError(chatError(cause));
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  function reset() {
    sessionRef.current = null;
    setMessages([]);
    setMessage('');
    setReceipt(null);
    setError('');
  }

  return <Drawer
    title={<span><RobotOutlined/> AI 研究助手</span>}
    extra={<Button type="text" size="small" disabled={busy || (!messages.length && !error)} onClick={reset}>新对话</Button>}
    open={open}
    onClose={onClose}
    width="min(440px, 100vw)"
    className="ai-drawer"
    footer={<form className="agent-composer" onSubmit={event => { event.preventDefault(); void submit(message); }}>
      <p id="agent-processing-note" className="agent-note">发送后，DeepSeek 会处理你的问题、相关分析页面状态和公开分析结果。请勿输入敏感信息。</p>
      <div className="agent-composer-controls">
        <Input.TextArea aria-label="输入研究问题" aria-describedby="agent-processing-note" placeholder="询问事件、数据，或请助手切换地图与图表"
          value={message} maxLength={8000} autoSize={{ minRows: 2, maxRows: 5 }} disabled={busy || !!receipt}
          onChange={event => setMessage(event.target.value)}/>
        <Button type="primary" htmlType="submit" icon={<SendOutlined/>} loading={busy} disabled={!message.trim() || !!receipt}>发送</Button>
      </div>
    </form>}
  >
    <div className="agent-content">
      <div className="agent-context">
        <b>{event ? `当前事件${sourceMode === 'demo' ? '（演示）' : ''}` : '当前页面'}</b>
        {event ? <>
          <span>{event.dataSources.join('、')} · {event.startTime} 至 {event.endTime} · {event.depthRange.join('–')} m</span>
          <span>代表格点：{Math.abs(event.coordinates[0]).toFixed(1)}°{event.coordinates[0] < 0 ? 'W' : 'E'}、{Math.abs(event.coordinates[1]).toFixed(1)}°{event.coordinates[1] < 0 ? 'S' : 'N'}</span>
        </> : <span>{notice}</span>}
      </div>
      {!messages.length && <div className="agent-suggestions" aria-label="快捷问题">
        {(event ? eventQuestions : generalQuestions).map(question => <Button key={question} size="small" onClick={() => void submit(question)}>{question}</Button>)}
      </div>}
      <div className="agent-messages" role="log" aria-label="研究助手对话">
        {messages.map(({ role, text }, index) => <div key={index} className={`agent-message agent-message-${role}`}>
          <strong>{role === 'user' ? '你' : '研究助手'}</strong>
          <div>{text}</div>
        </div>)}
        {busy && <div className="agent-working" role="status">研究助手正在处理…</div>}
      </div>
      {error && <div className="agent-error" role="alert">
        {error}
        {receipt && <Button size="small" onClick={() => void submit('', receipt)} disabled={busy}>重试接收回答</Button>}
      </div>}
      <p className="agent-note">回答请以平台数据及其限制为准，事件共现不能证明成因。</p>
      <div ref={endOfChat}/>
    </div>
  </Drawer>;
}
