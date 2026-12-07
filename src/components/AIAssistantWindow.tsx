import {
  ArrowUpOutlined, CloseOutlined, CompassOutlined, HolderOutlined,
  InfoCircleOutlined, PlusOutlined, RightOutlined, RobotOutlined,
} from '@ant-design/icons';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import type { FrontendResultRequest } from '../../ocean_agent/frontend/contracts';
import { AgentTransportError, createAgentTransport, FrontendAcknowledgmentError, runAgentTurn, type AnalysisHost } from '../../ocean_agent/frontend/workflow';
import { useAnalysisStore } from '../store/useAnalysisStore';
import { useFloatingWindow } from './useFloatingWindow';
import './aiAssistant.css';

interface Props { open: boolean; onClose: () => void; host: AnalysisHost }
interface ChatMessage { role: 'user' | 'assistant'; text: string }

export const assistantWindowId = 'research-assistant';
const transport = createAgentTransport();
const eventQuestions = ['总结当前事件的主要特征', '不同水层的异常有什么差异？', '定位当前事件并打开时序图'];
const generalQuestions = ['当前数据覆盖哪些时间和深度？', '查找近期高温和低氧共现的事件', '切换地图到最近一期'];
const balanceError = 'DeepSeek API 账户余额不足，请联系管理员充值后重试。';
const arrowOffsets: Record<string, readonly [number, number]> = {
  ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
};

function httpStatus(error: unknown) {
  return error instanceof AgentTransportError ? error.status : undefined;
}

function chatError(error: unknown, hasSession: boolean) {
  if (error instanceof AgentTransportError) {
    if (error.kind === 'network') return '无法连接研究助手，请检查网络后重试。';
    if (error.kind === 'invalid-response') return '研究助手接口返回异常，请确认页面连接到了 Agent 服务。';
  }
  switch (httpStatus(error)) {
    case 400:
    case 422: return '请求或当前页面状态无效，请刷新页面后重试。';
    case 402: return balanceError;
    case 404: return hasSession ? '会话已过期，重新发送即可开启新对话。' : '当前站点没有开通研究助手接口。';
    case 405: return '当前站点没有开通研究助手接口。';
    case 409: return '上一轮请求仍在处理，请稍后重试。';
    case 429: return '请求较多，请稍后再试。';
    case 500:
    case 503: return '研究助手服务暂不可用，请确认 Agent 服务已启动后重试。';
    case 502: return '研究助手暂时无法完成模型请求，请稍后重试。';
    case 504: return '等待模型回复超时，请稍后重试。';
    default: return '未能收到研究助手的回复，请稍后再试。';
  }
}

export default function AIAssistantWindow({ open, onClose, host }: Props) {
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
  const conversationRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const {
    panelRef, panelStyle, handleDragStart, handleDragMove, handleDragEnd, handleDragCancel,
    handleLostCapture, moveWindow, dragging,
  } = useFloatingWindow(open);

  useEffect(() => {
    if (open) panelRef.current?.focus({ preventScroll: true });
  }, [open, panelRef]);

  useEffect(() => {
    const conversation = conversationRef.current;
    if (open && conversation) conversation.scrollTop = conversation.scrollHeight;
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
      const status = httpStatus(cause);
      if (pending && status !== 404) {
        // Retry the existing receipt without submitting the question again,
        // since the browser may have already changed the map or chart.
        setReceipt(pending);
        sessionRef.current = pending.session_id;
        setError(`页面已返回操作结果，可重试接收回答。${chatError(cause, true)}`);
      } else {
        setReceipt(null);
        setError(chatError(cause, !!sessionRef.current));
        if (status === 404) sessionRef.current = null;
        if (!retry) setMessage(draft => draft || question);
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
    inputRef.current?.focus({ preventScroll: true });
  }

  function moveWithKeys(event: KeyboardEvent<HTMLButtonElement>) {
    const offset = arrowOffsets[event.key];
    if (!offset) return;
    event.preventDefault();
    const step = event.shiftKey ? 48 : 12;
    moveWindow(offset[0] * step, offset[1] * step);
  }

  function sendWithEnter(event: KeyboardEvent<HTMLTextAreaElement>) {
    // Chinese IMEs can report Enter while confirming a candidate, including key code 229.
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    void submit(message);
  }

  if (!open) return null;

  return createPortal(
    <section
      ref={panelRef}
      id={assistantWindowId}
      className={`agent-window${dragging ? ' is-dragging' : ''}`}
      style={panelStyle}
      role="dialog"
      aria-modal={false}
      aria-labelledby="agent-window-title"
      tabIndex={-1}
      onKeyDown={event => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
    >
      <header className="agent-header">
        <button type="button" className="agent-grip" aria-label="移动研究助手窗口"
          title="拖动窗口，也可用方向键移动" aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight"
          onPointerDown={handleDragStart} onPointerMove={handleDragMove} onPointerUp={handleDragEnd}
          onPointerCancel={handleDragCancel} onLostPointerCapture={handleLostCapture} onKeyDown={moveWithKeys}>
          <HolderOutlined className="agent-grip-dots" aria-hidden="true"/>
          <span className="agent-emblem"><RobotOutlined aria-hidden="true"/></span>
          <span className="agent-heading">
            <span id="agent-window-title">AI 研究助手</span>
            <small>海洋数据与事件分析</small>
          </span>
        </button>
        <div className="agent-header-actions">
          <button type="button" className="agent-icon-button" title="新对话" aria-label="新对话"
            disabled={busy || (!messages.length && !error && !message)} onClick={reset}>
            <PlusOutlined aria-hidden="true"/>
          </button>
          <button type="button" className="agent-icon-button" title="关闭研究助手" aria-label="关闭研究助手" onClick={onClose}>
            <CloseOutlined aria-hidden="true"/>
          </button>
        </div>
      </header>

      <div className="agent-context" aria-label="分析上下文">
        <CompassOutlined aria-hidden="true"/>
        <div>
          <strong>{event ? `${event.type}${sourceMode === 'demo' ? '（演示）' : ''}` : '当前分析页面'}</strong>
          <span>{event ? `${event.startTime} 至 ${event.endTime} · ${event.depthRange.join('–')} m` : notice}</span>
        </div>
      </div>

      <div className="agent-conversation" ref={conversationRef}>
        {!messages.length && <div className="agent-welcome">
          <h3>想了解哪片海域？</h3>
          <p>查询公开分析结果、比较事件，或让我切换地图和图表。</p>
          <div className="agent-suggestions" aria-label="快捷问题">
            {(event ? eventQuestions : generalQuestions).map(question => (
              <button type="button" key={question} onClick={() => void submit(question)}>
                <span>{question}</span><RightOutlined aria-hidden="true"/>
              </button>
            ))}
          </div>
        </div>}
        <div className="agent-messages" role="log" aria-label="研究助手对话">
          {messages.map(({ role, text }, index) => <div key={index} className={`agent-message agent-message-${role}`}>
            <span className="agent-message-label">{role === 'user' ? '你' : '研究助手'}</span>
            <div className="agent-bubble">{text}</div>
          </div>)}
        </div>
        {busy && <div className="agent-working" role="status"><span aria-hidden="true"/> 正在处理…</div>}
        {error && <div className="agent-error" role="alert">
          <span>{error}</span>
          {receipt && <button type="button" onClick={() => void submit('', receipt)} disabled={busy}>重试接收回答</button>}
        </div>}
      </div>

      <form className="agent-composer" onSubmit={event => { event.preventDefault(); void submit(message); }}>
        <div className="agent-composer-controls">
          <textarea ref={inputRef} rows={2} aria-label="输入研究问题" aria-describedby="agent-processing-note"
            placeholder="输入你想研究的问题…" value={message} maxLength={8000} disabled={!!receipt}
            onChange={event => setMessage(event.target.value)} onKeyDown={sendWithEnter}/>
          <button type="submit" className="agent-send" aria-label="发送" title="发送（Enter）"
            disabled={busy || !message.trim() || !!receipt}>
            <ArrowUpOutlined aria-hidden="true"/>
          </button>
        </div>
        <p id="agent-processing-note" className="agent-note">
          <InfoCircleOutlined aria-hidden="true"/>
          <span>DeepSeek 会处理你的问题、相关页面状态和公开分析结果。请勿输入敏感信息。</span>
        </p>
      </form>
    </section>,
    document.body,
  );
}
