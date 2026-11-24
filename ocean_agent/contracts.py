"""Shared validation for tool inputs and the browser/server JSON protocol."""

from datetime import date
from typing import Annotated, Generic, Literal, Self, TypeVar

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, model_validator


class Contract(BaseModel):
    """Reject unknown fields and non-finite numbers at public boundaries."""

    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


Identifier = Annotated[str, Field(min_length=1, max_length=256)]
MessageText = Annotated[str, Field(min_length=1, max_length=8000, pattern=r"\S")]
OceanVariable = Literal["thetao", "o2", "ph"]
TimeMode = Literal["recent", "historical"]
SourceMode = Literal["connecting", "live", "demo", "unavailable"]
ChartType = Literal["time", "depth", "metrics"]
Depth = Annotated[float, Field(ge=0)]
Longitude = Annotated[float, Field(ge=-180, le=180)]
Latitude = Annotated[float, Field(ge=-90, le=90)]
DateValue = date


def _check_latitudes(box: tuple[float, float, float, float]) -> tuple[float, float, float, float]:
    # West greater than east denotes a range crossing the antimeridian.
    if box[1] > box[3]:
        raise ValueError("bbox south must be at or below north")
    return box


def _check_depths(depths: tuple[float, float]) -> tuple[float, float]:
    if depths[0] > depths[1]:
        raise ValueError("depth range must be in shallow-to-deep order")
    return depths


BBox = Annotated[tuple[Longitude, Latitude, Longitude, Latitude], AfterValidator(_check_latitudes)]
DepthRange = Annotated[tuple[Depth, Depth], AfterValidator(_check_depths)]


class EventRef(Contract):
    """Identify an event within a published cache revision and tracking shard."""

    event_id: Identifier
    data_revision: Identifier
    shard_id: Identifier


class ResultMeta(Contract):
    """Provenance and limitations accompanying a backend tool result."""

    result_id: Identifier | None = None
    data_revision: Identifier | None = None
    sources: list[str] = Field(default_factory=list)
    limitations: list[str] = Field(default_factory=list)


class ToolError(Contract):
    """Machine-readable failure code and a message suitable for the assistant."""

    code: Identifier
    message: str


T = TypeVar("T")


class ToolResult(Contract, Generic[T]):
    """Uniform result envelope; a stub explicitly reports unavailable data."""

    status: Literal["ok", "partial", "not_implemented", "error"]
    data: T | None = None
    meta: ResultMeta = Field(default_factory=ResultMeta)
    error: ToolError | None = None

    @model_validator(mode="after")
    def _consistent_status(self) -> Self:
        if self.status in ("not_implemented", "error"):
            if self.error is None or self.data is not None:
                raise ValueError("an unavailable result requires an error and no data")
        elif self.data is None or self.error is not None:
            raise ValueError("a successful or partial result requires data and no error")
        return self


class AnalysisContext(Contract):
    """Snapshot supplied by the browser (the get_analysis_context tool)."""

    source_mode: SourceMode = "connecting"
    data_revision: Identifier | None = None
    bbox: BBox | None = None
    time_mode: TimeMode | None = None
    date: DateValue | None = None
    depth: Depth | None = None
    layers: list[Identifier] = Field(default_factory=list)
    variables: list[OceanVariable] = Field(default_factory=list)
    selected_event: EventRef | None = None
    chart_type: ChartType | None = None


class ViewUpdate(Contract):
    """Requested changes only; a browser adapter validates and applies them."""

    bbox: BBox | None = None
    time_mode: TimeMode | None = None
    date: DateValue | None = None
    depth: Depth | None = None
    layers: list[Identifier] | None = None
    variables: list[OceanVariable] | None = None
    event_ref: EventRef | None = None
    chart_type: ChartType | None = None

    @model_validator(mode="after")
    def _require_change(self) -> Self:
        if not self.model_dump(exclude_none=True):
            raise ValueError("provide at least one view change")
        return self


class ViewResult(Contract):
    """Browser acknowledgment, including any parts it could not apply."""

    status: Literal["applied", "partial", "rejected"]
    actual_state: AnalysisContext | None = None
    unapplied: dict[str, str] = Field(default_factory=dict)

    @model_validator(mode="after")
    def _require_evidence(self) -> Self:
        if self.status in ("applied", "partial") and self.actual_state is None:
            raise ValueError("applied and partial results require actual_state")
        if self.status in ("partial", "rejected") and not self.unapplied:
            raise ValueError("partial and rejected results require unapplied reasons")
        if self.status == "applied" and self.unapplied:
            raise ValueError("an applied result cannot include unapplied changes")
        return self


class ChatRequest(Contract):
    """Start a user turn with its latest browser observation."""

    session_id: Identifier | None = None
    message: MessageText
    context: AnalysisContext


class Answer(Contract):
    """Text answer grounded in retrieved data and any browser acknowledgment."""

    answer: str = Field(min_length=1)


class ViewCommand(Contract):
    """Model decision to request one update_analysis_view tool call."""

    params: ViewUpdate


class FrontendAction(Contract):
    """Server-issued action with an ID required for its acknowledgment."""

    id: Identifier
    name: Literal["update_analysis_view"] = "update_analysis_view"
    params: ViewUpdate


class FinalReply(Answer):
    """Turn completed, with no outstanding browser operation."""

    kind: Literal["final"] = "final"
    session_id: Identifier


class ActionReply(Contract):
    """Turn paused until the browser acknowledges its action."""

    kind: Literal["frontend_action"] = "frontend_action"
    session_id: Identifier
    action: FrontendAction


ChatReply = Annotated[FinalReply | ActionReply, Field(discriminator="kind")]


class FrontendResultRequest(Contract):
    """Resume only the exact action issued by this session."""

    session_id: Identifier
    action_id: Identifier
    result: ViewResult
