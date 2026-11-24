"""Backend schemas and stub implementations for the ocean analysis workflow.

Replace the bodies of OceanTools methods (or inject a subclass) when the
published data and report services are available. The workflow depends only on
these contracts, so it can route calls while the business layer is unfinished.
"""

from __future__ import annotations

from typing import Annotated, Literal, Self, TypeVar

from pydantic import Field, FiniteFloat, NonNegativeInt, model_validator

from .contracts import (
    BBox,
    Contract,
    DateValue,
    Depth,
    DepthRange,
    EventRef,
    Identifier,
    Latitude,
    Longitude,
    OceanVariable,
    ResultMeta,
    TimeMode,
    ToolError,
    ToolResult,
)

TOOL_NAMES = (
    "get_data_coverage",
    "search_events",
    "get_event_details",
    "get_event_timeseries",
    "get_depth_profile",
    "get_event_tracks",
    "compare_events",
    "compute_region_statistics",
    "search_method_docs",
    "export_analysis",
)

# Every data read behind this registry maps to an existing unauthenticated
# workbench asset. Keep repository documents and unfinished tools out of it.
PUBLIC_TOOL_NAMES = (
    "get_data_coverage",
    "search_events",
    "get_event_details",
    "get_event_timeseries",
    "get_depth_profile",
    "compare_events",
)

TimeScale = Literal["daily", "monthly"]
Position = tuple[Longitude, Latitude]
ResultLimit = Annotated[int, Field(ge=1, le=100)]
Variables = Annotated[list[OceanVariable], Field(min_length=1)]
EventMetric = Literal[
    "area_km2", "duration_days", "duration_steps",
    "temperature_peak", "oxygen_minimum", "ph_minimum",
]
RegionMetric = Literal["event_count", "event_area_sum_km2", "field_mean", "field_min", "field_max"]
ExportFormat = Literal["csv", "json", "pdf"]


class _DateWindow(Contract):
    """An inclusive date interval with independently optional bounds."""

    start_time: DateValue | None = None
    end_time: DateValue | None = None

    @model_validator(mode="after")
    def check_date_order(self) -> Self:
        if self.start_time is not None and self.end_time is not None:
            if self.start_time > self.end_time:
                raise ValueError("start_time must be on or before end_time")
        return self


class _RevisionParams(Contract):
    """Allow a query to request a specific cache generation."""

    data_revision: Identifier | None = Field(
        default=None,
        description="Published data revision. Omit to use the revision selected for this run.",
    )


class GetDataCoverageParams(_RevisionParams):
    """Filter the available products for the proposed analysis."""

    bbox: BBox | None = None
    variables: Variables | None = None
    time_mode: TimeMode | None = None


class ProductCoverage(Contract):
    """Native dates and depths for one product and forecast status."""

    product: str
    time_mode: TimeMode
    time_scale: TimeScale
    available_dates: list[DateValue]
    depths: list[Depth]
    bbox: BBox
    variables: Variables
    is_forecast: bool
    data_revision: Identifier


class GetDataCoverageData(Contract):
    """Coverage for the selected products, in their native temporal scales."""

    products: list[ProductCoverage]


class SearchEventsParams(_DateWindow, _RevisionParams):
    """Filter catalog events by overlap in region, time and depth."""

    bbox: BBox | None = None
    depth_range: DepthRange | None = None
    variables: Variables | None = None
    time_mode: TimeMode | None = None
    match_mode: Literal["contains", "exact"] = Field(
        default="contains",
        description="Match all listed variables; exact excludes events with additional variables.",
    )
    sort_by: Literal["area_desc", "start_time_desc", "duration_desc"] = "start_time_desc"
    limit: ResultLimit = 20
    cursor: str | None = Field(default=None, description="Opaque cursor from the previous page.")


class EventSummary(Contract):
    """Catalog entry with a stable reference and its native time scale."""

    event_ref: EventRef
    event_type: str
    variables: Variables
    start_time: DateValue
    end_time: DateValue
    time_scale: TimeScale
    depth_range: DepthRange
    area_km2: Annotated[FiniteFloat, Field(ge=0)] | None = Field(
        default=None,
        description="Maximum per-frame horizontal area, in square kilometres.",
    )
    coordinates: Position | None = Field(default=None, description="Representative longitude, latitude.")


class SearchEventsData(Contract):
    """One page of catalog entries and its continuation cursor."""

    events: list[EventSummary]
    total_matches: NonNegativeInt
    next_cursor: str | None = None


class GetEventDetailsParams(Contract):
    """Select a single event from a known cache generation and shard."""

    event_ref: EventRef


class VariableExtremum(Contract):
    """Published extremum and its unit; null means unavailable."""

    variable: OceanVariable
    kind: Literal["minimum", "maximum"]
    value: FiniteFloat | None
    unit: str


class GetEventDetailsData(Contract):
    """Event measurements, detection settings, and quality notes."""

    event: EventSummary
    duration_steps: NonNegativeInt | None = None
    duration_days: Annotated[FiniteFloat, Field(ge=0)] | None = Field(
        default=None,
        description="Inclusive calendar span in days. Use duration_steps for native sample count.",
    )
    extrema: list[VariableExtremum]
    identification_method: str | None = None
    quality_notes: list[str] = Field(default_factory=list)


class GetEventTimeseriesParams(_DateWindow):
    """Request native time samples for an event, optionally clipped by date."""

    event_ref: EventRef
    variables: Variables | None = None


class TimeSample(Contract):
    """A sample with an optional detection threshold; missing values are null."""

    date: DateValue
    value: FiniteFloat | None
    threshold: FiniteFloat | None = None


class VariableTimeseries(Contract):
    """Time samples for one variable in a single unit."""

    variable: OceanVariable
    unit: str
    samples: list[TimeSample]


class GetEventTimeseriesData(Contract):
    """Published samples and the support used to measure them."""

    event_ref: EventRef
    time_scale: TimeScale
    location: Position | None = None
    depth: Depth | None = None
    series: list[VariableTimeseries]


class GetDepthProfileParams(Contract):
    """Request published depth samples for one event on an ISO date."""

    event_ref: EventRef
    date: DateValue
    variables: Variables | None = None


class DepthSample(Contract):
    """A sample at a native depth in metres; null means missing."""

    depth: Depth
    value: FiniteFloat | None


class VariableProfile(Contract):
    """Depth samples for one variable in a single unit."""

    variable: OceanVariable
    unit: str
    samples: list[DepthSample]


class GetDepthProfileData(Contract):
    """Depth profiles with their actual sampling date and location."""

    event_ref: EventRef
    sampled_date: DateValue
    location: Position | None = None
    profiles: list[VariableProfile]


class GetEventTracksParams(_DateWindow):
    """Request published track slices and links, optionally by date window."""

    event_ref: EventRef


class Polygon(Contract):
    """A GeoJSON Polygon with longitude and latitude positions."""

    type: Literal["Polygon"]
    coordinates: list[list[Position]]


class MultiPolygon(Contract):
    """A GeoJSON MultiPolygon with longitude and latitude positions."""

    type: Literal["MultiPolygon"]
    coordinates: list[list[list[Position]]]


class TrackSlice(Contract):
    """An event footprint, centroid, area, and depth for one native frame."""

    date: DateValue
    boundary: Annotated[Polygon | MultiPolygon, Field(discriminator="type")] | None = None
    centroid: Position | None = None
    area_km2: Annotated[FiniteFloat, Field(ge=0)] | None = None
    depth_range: DepthRange | None = None


class TrackLink(Contract):
    """A published relationship between two track slices."""

    kind: Literal["continuation", "split", "merge"]
    from_event_ref: EventRef
    from_date: DateValue
    to_event_ref: EventRef
    to_date: DateValue


class GetEventTracksData(Contract):
    """Published track evidence; its scope and gaps belong in ResultMeta."""

    event_ref: EventRef
    time_scale: TimeScale
    slices: list[TrackSlice]
    links: list[TrackLink]


class CompareEventsParams(Contract):
    """Select multiple events from one revision and the metrics to compare."""

    event_refs: Annotated[list[EventRef], Field(min_length=2, max_length=20)]
    metrics: Annotated[list[EventMetric], Field(min_length=1)] | None = None

    @model_validator(mode="after")
    def check_references(self) -> Self:
        refs = {(ref.data_revision, ref.shard_id, ref.event_id) for ref in self.event_refs}
        if len(refs) != len(self.event_refs):
            raise ValueError("event_refs must be distinct")
        if len({ref.data_revision for ref in self.event_refs}) != 1:
            raise ValueError("event_refs must share a data_revision")
        return self


class EventMetricValue(Contract):
    """One event's value and its difference from the first requested event."""

    event_ref: EventRef
    value: FiniteFloat | None
    difference_from_first: FiniteFloat | None = None
    rank: Annotated[int, Field(ge=1)] | None = None


class MetricComparison(Contract):
    """Per-metric comparability; omit differences and ranks when incompatible."""

    metric: EventMetric
    unit: str
    comparable: bool
    comparability_note: str | None = None
    values: list[EventMetricValue]


class CompareEventsData(Contract):
    """Structured comparisons with one row group per requested metric."""

    comparisons: list[MetricComparison]


class ComputeRegionStatisticsParams(_DateWindow, _RevisionParams):
    """Request statistics over an explicit time, region, and depth window."""

    bbox: BBox
    start_time: DateValue
    end_time: DateValue
    depth_range: DepthRange
    metrics: Annotated[list[RegionMetric], Field(min_length=1)]
    variables: Variables | None = None
    time_mode: TimeMode | None = None
    group_by: Literal["time", "depth", "event_type"] | None = None


class RegionStatistic(Contract):
    """An aggregate and the sample support used to compute it."""

    metric: RegionMetric
    group: str | None = None
    variable: OceanVariable | None = None
    value: FiniteFloat | None
    unit: str
    valid_samples: NonNegativeInt
    coverage_fraction: Annotated[float, Field(ge=0, le=1)] | None = None
    method: str


class ComputeRegionStatisticsData(Contract):
    """Aggregates at the source time scale, grouped as requested."""

    time_scale: TimeScale
    statistics: list[RegionStatistic]


class SearchMethodDocsParams(Contract):
    """Find passages about the analysis method or data quality."""

    query: Annotated[str, Field(min_length=1, pattern=r"\S")]
    topics: list[str] | None = None
    limit: ResultLimit = 5


class MethodExcerpt(Contract):
    """A document passage with a stable citation and a source location."""

    text: str
    source: str
    section: str | None = None
    version: str | None = None
    citation_id: str


class SearchMethodDocsData(Contract):
    """Ranked, citable excerpts from the platform's method documents."""

    excerpts: list[MethodExcerpt]


class ExportAnalysisParams(Contract):
    """Select existing events or query results to render as a download."""

    event_refs: Annotated[list[EventRef], Field(min_length=1)] | None = None
    result_ids: Annotated[list[Identifier], Field(min_length=1)] | None = None
    format: ExportFormat
    include_charts: bool = False

    @model_validator(mode="after")
    def check_sources(self) -> Self:
        if not self.event_refs and not self.result_ids:
            raise ValueError("Provide event_refs, result_ids, or both")
        if len({ref.data_revision for ref in (self.event_refs or [])}) > 1:
            raise ValueError("event_refs must share a data_revision")
        return self


class ExportAnalysisData(Contract):
    """Download information for an export already written to storage."""

    download_url: str
    format: ExportFormat
    summary: str | None = None


_Data = TypeVar("_Data")


def _pending(
    result_type: type[ToolResult[_Data]], name: str, revision: str | None = None
) -> ToolResult[_Data]:
    """Tell the workflow a callable tool is still missing its data adapter."""
    return result_type(
        status="not_implemented",
        meta=ResultMeta(data_revision=revision),
        error=ToolError(code="NOT_IMPLEMENTED", message=f"{name} is not connected to its service yet."),
    )


class OceanTools:
    """Async entry points for the platform's data, methods, and report services."""

    async def get_data_coverage(self, params: GetDataCoverageParams) -> ToolResult[GetDataCoverageData]:
        """Check available dates, native depth levels, variables, and forecast status.

        Call before making a claim about the coverage of a requested analysis.
        """
        # TODO: Read published frame metadata for the run's pinned revision.
        return _pending(ToolResult[GetDataCoverageData], "get_data_coverage", params.data_revision)

    async def search_events(self, params: SearchEventsParams) -> ToolResult[SearchEventsData]:
        """Find and rank catalog events using region, date, depth, and variable filters."""
        # TODO: Resolve the requested revision, apply filters, and return a stable page.
        return _pending(ToolResult[SearchEventsData], "search_events", params.data_revision)

    async def get_event_details(self, params: GetEventDetailsParams) -> ToolResult[GetEventDetailsData]:
        """Read one event's measurements, duration, method, and quality notes."""
        # TODO: Resolve the full event reference before opening the detail object.
        return _pending(ToolResult[GetEventDetailsData], "get_event_details", params.event_ref.data_revision)

    async def get_event_timeseries(
        self, params: GetEventTimeseriesParams
    ) -> ToolResult[GetEventTimeseriesData]:
        """Read an event's published variable series and detection thresholds."""
        # TODO: Preserve the source cadence, units, and missing values when clipping dates.
        return _pending(ToolResult[GetEventTimeseriesData], "get_event_timeseries", params.event_ref.data_revision)

    async def get_depth_profile(self, params: GetDepthProfileParams) -> ToolResult[GetDepthProfileData]:
        """Read native depth samples for an event and report the actual sampling date."""
        # TODO: Resolve the requested profile and report unavailable depths explicitly.
        return _pending(ToolResult[GetDepthProfileData], "get_depth_profile", params.event_ref.data_revision)

    async def get_event_tracks(self, params: GetEventTracksParams) -> ToolResult[GetEventTracksData]:
        """Read available track frames and published continuation, split, and merge links."""
        # TODO: Return actual track links and include tile/window limits in the result metadata.
        return _pending(ToolResult[GetEventTracksData], "get_event_tracks", params.event_ref.data_revision)

    async def compare_events(self, params: CompareEventsParams) -> ToolResult[CompareEventsData]:
        """Compare event metrics with units, ranks, differences, and comparability notes."""
        # TODO: Check cadence and metric definitions before computing any differences.
        return _pending(ToolResult[CompareEventsData], "compare_events", params.event_refs[0].data_revision)

    async def compute_region_statistics(
        self, params: ComputeRegionStatisticsParams
    ) -> ToolResult[ComputeRegionStatisticsData]:
        """Compute scoped event or field statistics with coverage and method details."""
        # TODO: Apply the correct spatial mask, sampling support, and aggregation per metric.
        return _pending(ToolResult[ComputeRegionStatisticsData], "compute_region_statistics", params.data_revision)

    async def search_method_docs(self, params: SearchMethodDocsParams) -> ToolResult[SearchMethodDocsData]:
        """Retrieve citable passages about detection methods, metrics, and data quality."""
        # TODO: Query an index of the platform's source documents and return stable citations.
        return _pending(ToolResult[SearchMethodDocsData], "search_method_docs")

    async def export_analysis(self, params: ExportAnalysisParams) -> ToolResult[ExportAnalysisData]:
        """Render existing results as a downloadable report or data file."""
        # TODO: Resolve session-owned results, check revision consistency, then render and store.
        revision = params.event_refs[0].data_revision if params.event_refs else None
        return _pending(ToolResult[ExportAnalysisData], "export_analysis", revision)
