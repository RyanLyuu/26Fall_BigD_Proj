"""FastAPI entry point for chat requests and browser action acknowledgments."""

import logging
from os import getenv
from pathlib import Path

from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException

from .contracts import ChatReply, ChatRequest, FinalReply, FrontendResultRequest
from .workflow import AgentWorkflow, ModelExecutionError, SessionNotFound, WorkflowConflict

_logger = logging.getLogger(__name__)
_project_root = Path(__file__).resolve().parent.parent


def create_app(workflow: AgentWorkflow | None = None) -> FastAPI:
    """Construct the local API, optionally with an injected model for testing."""
    if workflow is None:
        # systemd injects the production env; this file is for local development.
        load_dotenv(_project_root / "ocean_agent" / ".env", override=False)
        if model_name := getenv("OCEAN_AGENT_MODEL"):
            from .model import PydanticModelRunner, deepseek_model
            from .published_tools import PublishedOceanTools
            from .tools import PUBLIC_TOOL_NAMES, TOOL_NAMES

            model = (
                deepseek_model(model_name.removeprefix("deepseek:"))
                if model_name.startswith("deepseek:") else model_name
            )
            tools = PublishedOceanTools(
                getenv("OCEAN_AGENT_CACHE_ROOT", str(_project_root / "data" / "analysis-cache")),
                getenv("OCEAN_AGENT_DOCS_ROOT", str(_project_root)),
            )
            # Hosted providers get only published artifacts unless local docs
            # have deliberately been enabled for this installation.
            tool_names = TOOL_NAMES if getenv("OCEAN_AGENT_ENABLE_LOCAL_DOCS") == "1" else PUBLIC_TOOL_NAMES
            workflow = AgentWorkflow(PydanticModelRunner(model, tools, tool_names=tool_names))

    app = FastAPI(title="Ocean Research Agent")

    @app.get("/healthz")
    async def health() -> dict[str, str]:
        """Check that the loopback service started with a model configured."""
        if workflow is None:
            raise HTTPException(503, "Agent 未配置模型。")
        return {"status": "ok"}

    def configured_workflow() -> AgentWorkflow:
        if workflow is None:
            raise HTTPException(503, "请先配置 OCEAN_AGENT_MODEL 和对应的模型凭据。")
        return workflow

    @app.post("/api/agent/chat", response_model=ChatReply, response_model_exclude_none=True)
    async def chat(request: ChatRequest) -> ChatReply:
        """Start a turn from the current browser snapshot."""
        try:
            return await configured_workflow().chat(request)
        except SessionNotFound as exc:
            raise HTTPException(404, str(exc)) from exc
        except WorkflowConflict as exc:
            raise HTTPException(409, str(exc)) from exc
        except ModelExecutionError as exc:
            raise _model_http_error(exc) from exc

    @app.post("/api/agent/frontend-result", response_model=FinalReply)
    async def frontend_result(request: FrontendResultRequest) -> FinalReply:
        """Resume the exact pending view update using its browser result."""
        try:
            return await configured_workflow().acknowledge(request)
        except SessionNotFound as exc:
            raise HTTPException(404, str(exc)) from exc
        except WorkflowConflict as exc:
            raise HTTPException(409, str(exc)) from exc
        except ModelExecutionError as exc:
            raise _model_http_error(exc) from exc

    return app


def _model_http_error(exc: ModelExecutionError) -> HTTPException:
    """Report payment errors without exposing upstream response content."""
    cause = exc.__cause__
    upstream_status = getattr(cause, "status_code", None)
    _logger.warning(
        "Agent model failed (%s; upstream status %s)",
        type(cause).__name__ if cause else type(exc).__name__,
        upstream_status,
    )
    if upstream_status == 402:
        return HTTPException(402, "平台的模型账户余额不足，请联系管理员。")
    return HTTPException(502, str(exc))


app = create_app()
