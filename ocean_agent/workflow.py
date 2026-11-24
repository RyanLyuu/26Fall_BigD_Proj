"""Orchestrate one model turn and its optional browser round trip."""

from asyncio import Lock
from dataclasses import dataclass, field
from time import monotonic
from typing import Protocol
from uuid import uuid4

from .contracts import (
    ActionReply,
    AnalysisContext,
    Answer,
    ChatReply,
    ChatRequest,
    FinalReply,
    FrontendAction,
    FrontendResultRequest,
    ViewCommand,
    ViewResult,
)


@dataclass(frozen=True)
class ModelStep:
    """A model decision and the history its own adapter needs to continue."""

    output: Answer | ViewCommand
    history: object


class ModelRunner(Protocol):
    """Adapter boundary: the workflow can run without a live model provider."""

    async def start(
        self, message: str, context: AnalysisContext, history: object | None
    ) -> ModelStep:
        """Interpret a user message and either answer or request a browser action."""
        ...

    async def finish(
        self, action: FrontendAction, result: ViewResult, context: AnalysisContext, history: object
    ) -> ModelStep:
        """Answer using the actual browser result; never request another action."""
        ...


class SessionNotFound(LookupError):
    """The session ID does not refer to a conversation on this server."""


class WorkflowConflict(RuntimeError):
    """An action is still pending, or its acknowledgment no longer matches."""


class ModelExecutionError(RuntimeError):
    """The model adapter could not produce the expected decision."""


@dataclass
class _PendingAction:
    action: FrontendAction
    context: AnalysisContext
    history: object


@dataclass
class _Session:
    history: object | None = None
    pending: _PendingAction | None = None
    last_receipt: FrontendResultRequest | None = None
    last_reply: FinalReply | None = None
    lock: Lock = field(default_factory=Lock)
    updated_at: float = field(default_factory=monotonic)


class AgentWorkflow:
    """Keep conversation history and correlate browser actions with their receipts.

    Sessions live in this process and expire after an hour of inactivity.
    The lock is per session so a chat request cannot overtake an acknowledgment.
    """

    def __init__(self, runner: ModelRunner):
        self._runner = runner
        self._sessions: dict[str, _Session] = {}

    def _prune_sessions(self) -> None:
        cutoff = monotonic() - 3600
        for session_id, session in list(self._sessions.items()):
            if session.updated_at < cutoff and not session.lock.locked():
                del self._sessions[session_id]

    def _get_session(self, session_id: str) -> _Session:
        if (session := self._sessions.get(session_id)) is None:
            raise SessionNotFound("会话不存在或服务已重启，请开启新会话。")
        return session

    async def chat(self, request: ChatRequest) -> ChatReply:
        """Run backend tools through the model, then answer or pause for the browser."""
        self._prune_sessions()
        session_id = request.session_id or uuid4().hex
        session = self._get_session(session_id) if request.session_id else _Session()
        async with session.lock:
            if session.pending is not None:
                raise WorkflowConflict("请先提交当前页面操作的结果。")
            try:
                step = await self._runner.start(request.message, request.context, session.history)
            except Exception as exc:
                raise ModelExecutionError("Agent 无法完成本轮模型调用。") from exc
            if isinstance(step.output, Answer):
                session.history = step.history
                reply = FinalReply(session_id=session_id, answer=step.output.answer)
            elif isinstance(step.output, ViewCommand):
                action = FrontendAction(id=uuid4().hex, params=step.output.params)
                session.pending = _PendingAction(action, request.context, step.history)
                reply = ActionReply(session_id=session_id, action=action)
            else:
                raise ModelExecutionError("模型返回了未知操作。")
            # A browser can replay a receipt until it starts its next turn.
            session.last_receipt = None
            session.last_reply = None
            session.updated_at = monotonic()
            self._sessions[session_id] = session
            return reply

    async def acknowledge(self, request: FrontendResultRequest) -> FinalReply:
        """Resume the exact pending action; the model sees success or failure."""
        self._prune_sessions()
        session = self._get_session(request.session_id)
        async with session.lock:
            if session.last_reply is not None and session.last_receipt == request:
                return session.last_reply
            pending = session.pending
            if pending is None or pending.action.id != request.action_id:
                raise WorkflowConflict("页面操作不匹配，或该操作已经完成。")
            # Keep the pending action if the model fails so the same receipt can
            # be retried without repeating the browser operation.
            try:
                step = await self._runner.finish(
                    pending.action,
                    request.result,
                    request.result.actual_state or pending.context,
                    pending.history,
                )
            except Exception as exc:
                raise ModelExecutionError("Agent 无法根据页面操作结果生成回答。") from exc
            if not isinstance(step.output, Answer):
                raise ModelExecutionError("收到操作回执后，模型必须返回文字回答。")
            session.history = step.history
            session.pending = None
            reply = FinalReply(session_id=request.session_id, answer=step.output.answer)
            session.last_receipt = request
            session.last_reply = reply
            session.updated_at = monotonic()
            return reply
