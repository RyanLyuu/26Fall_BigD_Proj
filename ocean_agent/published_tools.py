"""Read the same immutable, public CMEMS analysis cache as the workbench.

The adapter does not open private snapshots or run detection. Cache file names
are derived from validated revisions and event references, never from user paths.
Data that the cache does not support is reported explicitly to the model.
"""

from __future__ import annotations

import asyncio
from bisect import bisect_left
from calendar import monthrange
from collections import defaultdict
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import date
from functools import lru_cache
import gzip
from hashlib import sha256
import json
import re
from pathlib import Path
from threading import Lock
from typing import Any, Callable, TypeVar

from pydantic import TypeAdapter

from .contracts import BBox, EventRef, OceanVariable, ResultMeta, TimeMode, ToolError, ToolResult
from .tools import (
    CompareEventsData, CompareEventsParams, ComputeRegionStatisticsData,
    ComputeRegionStatisticsParams, DepthSample, EventMetric, EventMetricValue, EventSummary,
    ExportAnalysisData, ExportAnalysisParams, GetDataCoverageData, GetDataCoverageParams,
    GetDepthProfileData, GetDepthProfileParams, GetEventDetailsData, GetEventDetailsParams,
    GetEventTimeseriesData, GetEventTimeseriesParams, GetEventTracksData, GetEventTracksParams,
    MethodExcerpt, MetricComparison, OceanTools, ProductCoverage, SearchEventsData,
    SearchEventsParams, SearchMethodDocsData, SearchMethodDocsParams, TimeSample, TimeScale,
    VariableExtremum, VariableProfile, VariableTimeseries,
)


observed_revision: ContextVar[str | None] = ContextVar("ocean_agent_observed_revision", default=None)

_REVISION = re.compile(r"[a-f0-9]{24}")
_EVENT_ID = re.compile(r"[A-Za-z0-9_-]{1,256}")
_CURSOR = re.compile(r"([a-f0-9]{16}):([0-9]{1,6})")
_STAGE = "ocetrac_processed_events"
_VARIABLES: tuple[OceanVariable, ...] = ("thetao", "o2", "ph")
_SCALE: dict[TimeMode, TimeScale] = {"recent": "daily", "historical": "monthly"}
_UNIT = {"thetao": "°C", "o2": "mmol m-3", "ph": "1"}
_SAMPLE = dict(zip(_VARIABLES, ("temperature", "oxygen", "ph")))
_METRICS: dict[EventMetric, tuple[str, str, bool]] = {
    "area_km2": ("areaKm2", "km²", False),
    "duration_days": ("durationDays", "days", False),
    "duration_steps": ("durationSteps", "native samples", False),
    "temperature_peak": ("temperaturePeak", _UNIT["thetao"], False),
    "oxygen_minimum": ("oxygenMinimum", _UNIT["o2"], True),
    "ph_minimum": ("phMinimum", _UNIT["ph"], True),
}
_LOCAL_TRACKS = "事件编号仅在当前空间分片和追踪窗口内有效；同一物理事件可能跨分片或窗口。"
_REPRESENTATIVE = "时序和剖面来自代表格点在采样窗口内的原始模式值，并非现场观测或空间平均；样本不一定都位于事件足迹内。"
_INDEX_BYTES = 64 * 1024 * 1024
_OBJECT_BYTES = 12 * 1024 * 1024
_QUERY_BYTES = 96 * 1024 * 1024
_MAX_CATALOGUES = 180
_MAX_MATCHES = 50_000
_MAX_PAGE = 30
_BBOX = TypeAdapter(BBox)
_T = TypeVar("_T")

_METHOD_DOCS = (
    ("data_processing/docs/PIPELINE.md", {"计算口径与当前边界"}),
    ("data_processing/docs/DATA_SYNC.md", {"默认策略"}),
    ("data_processing/docs/CMEMS_DATA_ISSUES_AND_SOLUTIONS.md", {
        "2.1 水平网格不一致", "2.2 垂向层数和深度坐标不一致", "2.3 时间频率不一致",
        "2.4 同一变量来自多个产品", "2.5 变量单位需要统一", "2.6 缺测和海陆边界",
        "2.7 预报产品会滚动更新", "2.8 产品源的物理含义不同",
    }),
)


class _CacheError(RuntimeError):
    """A cache failure with a model-facing message that omits filesystem details."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


@dataclass(frozen=True, slots=True)
class _Frame:
    mode: TimeMode
    day: date
    depth: float
    forecast: bool
    known: bool
    shards: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class _Index:
    revision: str
    frames: tuple[_Frame, ...]
    bounds: dict[str, BBox]
    limitations: tuple[str, ...]
    thresholds: dict[str, Any]
    has_event_bounds: bool

    @property
    def source(self) -> str:
        return f"/api/analysis/generations/{self.revision}.json"


@dataclass(slots=True)
class _ReadBudget:
    """Bound total uncompressed bytes for a scan even when assets use gzip."""

    remaining: int = _QUERY_BYTES


def _mapping(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise ValueError("Expected an object in the published cache")
    return value


def _array(value: Any) -> list[Any]:
    if not isinstance(value, list):
        raise ValueError("Expected an array in the published cache")
    return value


def _overlap(a: BBox, b: BBox) -> bool:
    """Test inclusive geographic bounds, splitting boxes across the date line."""
    def parts(west: float, east: float) -> tuple[tuple[float, float], ...]:
        return ((west, east),) if west <= east else ((west, 180), (-180, east))

    if a[3] < b[1] or b[3] < a[1]:
        return False
    return any(x0 <= y1 and y0 <= x1 for x0, x1 in parts(a[0], a[2]) for y0, y1 in parts(b[0], b[2]))


def _intersects_dates(day: date, scale: TimeScale, lo: date | None, hi: date | None) -> bool:
    """Match overlap with the native day/month without fabricating new samples."""
    last = day.replace(day=monthrange(day.year, day.month)[1]) if scale == "monthly" else day
    return (lo is None or lo <= last) and (hi is None or day <= hi)


def _read_json(path: Path, limit: int, budget: _ReadBudget | None = None) -> Any:
    """Read an exact known file, or its precompressed counterpart."""
    max_bytes = min(limit, budget.remaining) if budget is not None else limit
    try:
        with path.open("rb") as stream:
            content = stream.read(max_bytes + 1)
    except FileNotFoundError:
        with gzip.open(path.with_suffix(".json.gz"), "rb") as stream:
            content = stream.read(max_bytes + 1)
    if len(content) > max_bytes:
        raise _CacheError("QUERY_TOO_BROAD", "分析缓存超过单次查询的读取上限；请缩小时间或空间范围。")
    if budget is not None:
        budget.remaining -= len(content)
    return json.loads(content)


def _summary(record: dict[str, Any], ref: EventRef) -> EventSummary:
    return EventSummary(
        event_ref=ref, event_type=record["type"], variables=record["variables"],
        start_time=record["startTime"], end_time=record["endTime"], time_scale=record["timeScale"],
        depth_range=record["depthRange"], area_km2=record.get("areaKm2"),
        coordinates=record.get("coordinates"),
    )


def _tokens(value: str) -> set[str]:
    """Use English words and Chinese bigrams without a remote embedding service."""
    tokens = set(re.findall(r"[a-z0-9][a-z0-9_-]+", value.casefold()))
    for run in re.findall(r"[\u3400-\u9fff]+", value):
        tokens.update(run[i:i + 2] for i in range(max(1, len(run) - 1)))
    return tokens


def _passages(document: str) -> list[tuple[str, str]]:
    """Attach each prose block to its heading and skip command examples."""
    prose = re.sub(r"```.*?```", "", document, flags=re.S)
    section = ""
    passages: list[tuple[str, str]] = []
    for block in re.split(r"\r?\n\s*\r?\n|(?=^\d+\.\s)|(?=^#{1,6}\s)", prose, flags=re.M):
        block = block.strip()
        if block.startswith("#"):
            heading, _, block = block.partition("\n")
            section = heading.lstrip("# ").strip()
        if block.strip():
            passages.append((section, block.strip()))
    return passages


class PublishedOceanTools(OceanTools):
    """Expose published data to the Agent without sharing private pipeline storage."""

    def __init__(self, cache_root: str | Path, docs_root: str | Path | None = None):
        self._cache_root = Path(cache_root).resolve()
        self._docs_root = Path(docs_root).resolve() if docs_root else Path(__file__).resolve().parents[1]
        # One worker at a time bounds peak disk and parser work across concurrent
        # chat sessions. Reading data happens off the HTTP event loop.
        self._read_lock = Lock()
        self._index_cached = lru_cache(maxsize=2)(self._read_index)

    async def _execute(
        self, result: type[ToolResult[_T]], work: Callable[..., ToolResult[_T]], params: Any,
        revision: str | None = None,
    ) -> ToolResult[_T]:
        def run() -> ToolResult[_T]:
            with self._read_lock:
                try:
                    return work(params)
                except _CacheError as exc:
                    error = ToolError(code=exc.code, message=str(exc))
                except (OSError, UnicodeError, EOFError, KeyError, TypeError, ValueError, OverflowError, RecursionError):
                    error = ToolError(code="INVALID_CACHE", message="已发布分析缓存无法读取或格式无效。")
                return result(status="error", error=error, meta=ResultMeta(data_revision=revision))

        return await asyncio.to_thread(run)

    def _index(self, requested: str | None) -> _Index:
        revision = requested or observed_revision.get()
        if revision is None:
            try:
                latest = _mapping(_read_json(self._cache_root / "public" / "latest.json", 64 * 1024))
            except FileNotFoundError as exc:
                raise _CacheError("NO_PUBLISHED_CACHE", "服务器尚未找到可用的公开分析缓存。") from exc
            revision = latest["revision"]
            if latest.get("schema") != 1 or latest["index"] != f"generations/{revision}.json":
                raise ValueError("Invalid revision pointer")
        if not isinstance(revision, str) or not _REVISION.fullmatch(revision):
            raise _CacheError("INVALID_REVISION", "数据版本不是有效的公开缓存版本。")
        return self._index_cached(revision)

    def _read_index(self, revision: str) -> _Index:
        try:
            index = _mapping(_read_json(self._cache_root / "public" / "generations" / f"{revision}.json", _INDEX_BYTES))
        except FileNotFoundError as exc:
            raise _CacheError("REVISION_UNAVAILABLE", "该分析数据版本尚未发布或已被回收。") from exc
        if index["schema"] != 1 or index["revision"] != revision or index["gridStage"] != _STAGE:
            raise ValueError("Unexpected cache index schema")

        # Parse the repeated tile entries once; a tile/object owns the same
        # geographic bounds across all dates and depths in that shard.
        frames: list[_Frame] = []
        bounds: dict[str, BBox] = {}
        for member in _array(index["frames"]):
            frame = _mapping(member)
            mode = frame["mode"]
            if mode not in _SCALE or not isinstance(frame["forecast"], bool):
                raise ValueError("Invalid native frame mode")
            depth = float(frame["depth"])
            if not 0 <= depth < float("inf"):
                raise ValueError("Invalid native frame depth")
            shards: list[str] = []
            for tile_member in _array(frame["tiles"]):
                tile = _mapping(tile_member)
                shard = tile["object"]
                if shard not in bounds:
                    if not _REVISION.fullmatch(shard):
                        raise ValueError("Invalid published object hash")
                    west, east, south, north = tile["bounds"]
                    bounds[shard] = _BBOX.validate_python((west, south, east, north))
                shards.append(shard)
            if not shards:
                raise ValueError("Frame has no published shards")
            frames.append(_Frame(mode, date.fromisoformat(frame["date"]), depth, frame["forecast"], frame["knownCells"] > 0, tuple(shards)))
        if not frames:
            raise _CacheError("NO_PUBLISHED_CACHE", "当前版本没有已发布的完整分析切片。")
        return _Index(revision, tuple(frames), bounds, tuple(index.get("limitations", ())),
                      _mapping(index.get("thresholds", {})), index.get("rawVolumeVersion") == 1)

    def _public_asset(self, shard: str, asset: str, budget: _ReadBudget | None = None) -> Any:
        return _read_json(self._cache_root / "objects" / shard / "public" / f"{asset}.json", _OBJECT_BYTES, budget)

    def _detail(self, ref: EventRef, index: _Index, budget: _ReadBudget | None = None) -> dict[str, Any]:
        if ref.shard_id not in index.bounds or not _EVENT_ID.fullmatch(ref.event_id):
            raise _CacheError("EVENT_NOT_FOUND", "事件引用未指向该版本中的公开事件。")
        try:
            record = _mapping(self._public_asset(ref.shard_id, ref.event_id, budget))
        except FileNotFoundError as exc:
            raise _CacheError("EVENT_NOT_FOUND", "当前缓存找不到该事件详情。") from exc
        if record["eventId"] != ref.event_id or record["gridStage"] != _STAGE:
            raise ValueError("Event object does not match its reference")
        return record

    @staticmethod
    def _event_meta(index: _Index, ref: EventRef, record: dict[str, Any], *notes: str) -> ResultMeta:
        return ResultMeta(
            data_revision=index.revision,
            sources=[index.source, f"/api/analysis-objects/{ref.shard_id}/{ref.event_id}.json", *record.get("dataSources", [])],
            limitations=[_LOCAL_TRACKS, *notes],
        )

    async def get_data_coverage(self, params: GetDataCoverageParams) -> ToolResult[GetDataCoverageData]:
        """List native CMEMS model dates, depths, geographic bounds and forecast flags."""
        return await self._execute(ToolResult[GetDataCoverageData], self._coverage, params, params.data_revision)

    def _coverage(self, params: GetDataCoverageParams) -> ToolResult[GetDataCoverageData]:
        index = self._index(params.data_revision)
        supported = {shard for shard, bounds in index.bounds.items() if params.bbox is None or _overlap(bounds, params.bbox)}
        grouped: dict[tuple[TimeMode, bool], list[_Frame]] = defaultdict(list)
        for frame in index.frames:
            if (params.time_mode is None or frame.mode == params.time_mode) and supported.intersection(frame.shards):
                grouped[(frame.mode, frame.forecast)].append(frame)
        products = []
        notes = [*index.limitations, "覆盖范围表示已发布切片的分片外框；日期和深度列表不保证任意组合都有有效数据。"]
        for (mode, forecast), frames in sorted(grouped.items()):
            shards = {shard for frame in frames for shard in frame.shards if shard in supported}
            boxes = [index.bounds[shard] for shard in shards]
            # For a subregion filter, report the native tile extent; it is not
            # a valid-water data mask clipped to the requested rectangle.
            bounds = (min(b[0] for b in boxes), min(b[1] for b in boxes), max(b[2] for b in boxes), max(b[3] for b in boxes))
            products.append(ProductCoverage(
                product="CMEMS GLORYS12 / BGC MY" if mode == "historical" else "CMEMS PHY / BGC ANFC",
                time_mode=mode, time_scale=_SCALE[mode], available_dates=sorted({frame.day for frame in frames}),
                depths=sorted({frame.depth for frame in frames}), bbox=bounds,
                variables=params.variables or list(_VARIABLES), is_forecast=forecast, data_revision=index.revision,
            ))
        if any(not frame.known for frames in grouped.values() for frame in frames):
            notes.append("部分已发布切片没有可判定异常的有效格点，不可据此认定没有异常。")
        return ToolResult[GetDataCoverageData](status="ok", data=GetDataCoverageData(products=products),
                                               meta=ResultMeta(data_revision=index.revision, sources=[index.source], limitations=notes))

    async def search_events(self, params: SearchEventsParams) -> ToolResult[SearchEventsData]:
        """Find tile-local event summaries by date, depth, variable set and region.

        Regional matches use the published event bounding box where available.
        Narrow broad queries with a date range or a geographic box.
        """
        return await self._execute(ToolResult[SearchEventsData], self._search, params, params.data_revision)

    def _search(self, params: SearchEventsParams) -> ToolResult[SearchEventsData]:
        index = self._index(params.data_revision)
        fingerprint = sha256((index.revision + params.model_dump_json(exclude={"data_revision", "cursor", "limit"})).encode()).hexdigest()[:16]
        offset = 0
        if params.cursor is not None:
            cursor = _CURSOR.fullmatch(params.cursor)
            if not cursor or cursor[1] != fingerprint:
                raise _CacheError("INVALID_CURSOR", "游标不适用于本次的数据版本或检索条件。")
            offset = int(cursor[2])

        eligible = {shard for shard, bounds in index.bounds.items() if params.bbox is None or _overlap(bounds, params.bbox)}
        scoped: dict[str, set[date]] = defaultdict(set)
        any_unknown_frame = False
        for frame in index.frames:
            if params.time_mode is not None and frame.mode != params.time_mode:
                continue
            if params.depth_range is not None and not params.depth_range[0] <= frame.depth <= params.depth_range[1]:
                continue
            if not _intersects_dates(frame.day, _SCALE[frame.mode], params.start_time, params.end_time):
                continue
            if not (shards := eligible.intersection(frame.shards)):
                continue
            if not frame.known:
                any_unknown_frame = True
                continue
            for shard in shards:
                scoped[shard].add(frame.day)
        if not scoped:
            raise _CacheError("NO_EVENT_COVERAGE", "指定范围没有已发布且可判定异常的分析切片；这不能说明没有事件。")
        if len(scoped) > _MAX_CATALOGUES:
            raise _CacheError("QUERY_TOO_BROAD", "该查询涉及过多历史分片；请指定较短的日期范围或限定海域。")

        matches: list[tuple[EventSummary, int]] = []
        requested_variables = set(params.variables or ())
        budget = _ReadBudget()
        for shard, dates in sorted(scoped.items()):
            ordered_dates = sorted(dates)
            try:
                catalogue = _array(self._public_asset(shard, "events", budget))
                region = _mapping(_mapping(self._public_asset(shard, "raw-volume-index-v1", budget))["events"]) if params.bbox is not None and index.has_event_bounds and catalogue else None
            except FileNotFoundError as exc:
                raise _CacheError("CACHE_INCOMPLETE", "相关分片的公开目录或事件范围缺失，无法确认检索结果。") from exc
            for entry in catalogue:
                event = _mapping(entry)
                if requested_variables:
                    variables = set(event["variables"])
                    if not requested_variables <= variables or (params.match_mode == "exact" and variables != requested_variables):
                        continue
                start, end = date.fromisoformat(event["startTime"]), date.fromisoformat(event["endTime"])
                if (params.start_time is not None and end < params.start_time) or (params.end_time is not None and start > params.end_time):
                    continue
                pos = bisect_left(ordered_dates, start)
                if pos == len(ordered_dates) or ordered_dates[pos] > end:
                    continue
                if params.depth_range is not None:
                    low, high = event["depthRange"]
                    if low > params.depth_range[1] or high < params.depth_range[0]:
                        continue
                event_id = event["eventId"]
                if not _EVENT_ID.fullmatch(event_id):
                    raise ValueError("Invalid event ID in catalogue")
                if params.bbox is not None:
                    if region is not None:
                        event_box = _BBOX.validate_python(region[event_id])
                    else:
                        lon, lat = event["coordinates"]
                        event_box = _BBOX.validate_python((lon, lat, lon, lat))
                    if not _overlap(params.bbox, event_box):
                        continue
                ref = EventRef(event_id=event_id, shard_id=shard, data_revision=index.revision)
                matches.append((_summary(event, ref), event.get("durationDays", 0)))
                if len(matches) > _MAX_MATCHES:
                    raise _CacheError("QUERY_TOO_BROAD", "匹配事件超过可排序上限；请缩小时间或海域。")

        def sort_key(item: tuple[EventSummary, int]) -> tuple[float, int, str, str]:
            event, days = item
            if params.sort_by == "area_desc":
                # Unavailable area sorts last.
                measure = event.area_km2 if event.area_km2 is not None else -1
            elif params.sort_by == "duration_desc":
                measure = days
            else:
                measure = event.start_time.toordinal()
            return (-measure, -event.start_time.toordinal(), event.event_ref.shard_id, event.event_ref.event_id)

        matches.sort(key=sort_key)
        notes = [_LOCAL_TRACKS, "时间和深度条件与对象范围相交，排序面积为事件整个窗口内各时刻中的最大水平面积。"]
        if params.bbox is not None:
            notes.append("以事件全时段地理外框筛选，不核验指定时间或深度的逐格点足迹。" if index.has_event_bounds else "该版本仅能按代表格点筛选海域，可能漏掉仅足迹与区域相交的事件。")
            notes.append("发布索引的有效格点数是整帧统计，无法据此判定指定海域的数据完整性。")
        if any_unknown_frame:
            notes.append("部分匹配切片没有可判定的海洋格点；目录不能作全时段零事件判断。")
        if len({event.time_scale for event, _ in matches}) > 1:
            notes.append("结果同时包含日均与月均对象，两者的时间尺度和阈值口径不同。")
        limit = min(params.limit, _MAX_PAGE)
        if limit < params.limit:
            notes.append(f"每页最多返回 {limit} 个事件；使用游标读取剩余结果。")
        end_offset = offset + limit
        return ToolResult[SearchEventsData](
            status="partial" if any_unknown_frame or (params.bbox is not None and not index.has_event_bounds) else "ok",
            data=SearchEventsData(events=[event for event, _ in matches[offset:end_offset]], total_matches=len(matches),
                                  next_cursor=f"{fingerprint}:{end_offset}" if end_offset < len(matches) else None),
            meta=ResultMeta(data_revision=index.revision, sources=[index.source], limitations=notes),
        )

    async def get_event_details(self, params: GetEventDetailsParams) -> ToolResult[GetEventDetailsData]:
        """Read the published extrema, duration, units and detection method of one event."""
        return await self._execute(ToolResult[GetEventDetailsData], self._details, params, params.event_ref.data_revision)

    def _details(self, params: GetEventDetailsParams) -> ToolResult[GetEventDetailsData]:
        ref = params.event_ref
        index = self._index(ref.data_revision)
        record = self._detail(ref, index)
        event = _summary(record, ref)
        mode = "recent" if event.time_scale == "daily" else "historical"
        thresholds = index.thresholds.get(mode, {})
        notes = [record["confidence"]] if record.get("confidence") else []
        if (added := record.get("morphologyAddedVoxels")) is not None:
            notes.append(f"形态学处理获得的事件足迹包含 {added} 个未满足原始组合阈值的体素。")
        if (minimum := thresholds.get("minimumSamples")) is not None:
            notes.append(f"计算同格点、同月份的参考阈值至少需要 {minimum} 个有效样本。")
        if (baseline := thresholds.get("baseline")) and len(baseline) == 2:
            notes.append(f"历史参考基准期：{baseline[0]} 至 {baseline[1]}。")
        return ToolResult[GetEventDetailsData](status="ok", data=GetEventDetailsData(
            event=event, duration_steps=record.get("durationSteps"), duration_days=record.get("durationDays"),
            extrema=[VariableExtremum(variable=variable, kind=kind, value=record.get(key), unit=_UNIT[variable])
                     for variable, kind, key in (("thetao", "maximum", "temperaturePeak"),
                                                 ("o2", "minimum", "oxygenMinimum"), ("ph", "minimum", "phMinimum"))],
            identification_method=f"Ocetrac；{thresholds['method']}" if thresholds.get("method") else "Ocetrac",
            quality_notes=notes,
        ), meta=self._event_meta(index, ref, record, "极值来自事件实际占用体素，包含参与及未参与识别的变量。"))

    async def get_event_timeseries(self, params: GetEventTimeseriesParams) -> ToolResult[GetEventTimeseriesData]:
        """Read native representative-point samples, preserving thresholds and missing values."""
        return await self._execute(ToolResult[GetEventTimeseriesData], self._timeseries, params, params.event_ref.data_revision)

    def _timeseries(self, params: GetEventTimeseriesParams) -> ToolResult[GetEventTimeseriesData]:
        ref = params.event_ref
        index = self._index(ref.data_revision)
        record = self._detail(ref, index)
        scale = record["timeScale"]
        samples = []
        for sample in _array(record["timeline"]):
            day = date.fromisoformat(sample["date"])
            if _intersects_dates(day, scale, params.start_time, params.end_time):
                samples.append((day, sample))
        if not samples:
            raise _CacheError("NO_SAMPLES", "指定时段没有该事件代表格点的原始时间样本。")
        series = []
        for variable in dict.fromkeys(params.variables or record["variables"]):
            position = _VARIABLES.index(variable)
            series.append(VariableTimeseries(variable=variable, unit=_UNIT[variable], samples=[
                TimeSample(date=day, value=row[_SAMPLE[variable]], threshold=row["thresholds"][position] if row.get("thresholds") is not None else None)
                for day, row in samples
            ]))
        notes = [_REPRESENTATIVE]
        if scale == "monthly":
            notes.append("月均样本按其覆盖的月份与查询时间相交，样本日期是月标签。")
        return ToolResult[GetEventTimeseriesData](status="ok", data=GetEventTimeseriesData(
            event_ref=ref, time_scale=scale, location=record.get("coordinates"),
            depth=record.get("representativeDepth"), series=series,
        ), meta=self._event_meta(index, ref, record, *notes))

    async def get_depth_profile(self, params: GetDepthProfileParams) -> ToolResult[GetDepthProfileData]:
        """Read the representative location's native depth samples at a published date."""
        return await self._execute(ToolResult[GetDepthProfileData], self._profiles, params, params.event_ref.data_revision)

    def _profiles(self, params: GetDepthProfileParams) -> ToolResult[GetDepthProfileData]:
        ref = params.event_ref
        index = self._index(ref.data_revision)
        record = self._detail(ref, index)
        day = params.date
        if record["timeScale"] == "monthly":
            day = day.replace(day=1)
        rows = _mapping(record["profiles"]).get(day.isoformat())
        if not rows:
            raise _CacheError("NO_SAMPLES", "指定日期没有已发布的模式剖面；不会插值或使用其他月份的数据。")
        notes = [_REPRESENTATIVE]
        if day != params.date:
            notes.append("请求日期对应原始月均切片，返回的日期是月均标签，不表示当天观测。")
        return ToolResult[GetDepthProfileData](status="ok", data=GetDepthProfileData(
            event_ref=ref, sampled_date=day, location=record.get("coordinates"), profiles=[
                VariableProfile(variable=variable, unit=_UNIT[variable], samples=[
                    DepthSample(depth=row["depth"], value=row[_SAMPLE[variable]]) for row in _array(rows)
                ]) for variable in dict.fromkeys(params.variables or record["variables"])
            ],
        ), meta=self._event_meta(index, ref, record, *notes))

    async def compare_events(self, params: CompareEventsParams) -> ToolResult[CompareEventsData]:
        """Compare published measurements; do not rank values across daily and monthly products."""
        return await self._execute(ToolResult[CompareEventsData], self._compare, params, params.event_refs[0].data_revision)

    def _compare(self, params: CompareEventsParams) -> ToolResult[CompareEventsData]:
        index = self._index(params.event_refs[0].data_revision)
        budget = _ReadBudget()
        records = [self._detail(ref, index, budget) for ref in params.event_refs]
        same_scale = len({record["timeScale"] for record in records}) == 1
        comparisons = []
        partial = not same_scale
        for metric in dict.fromkeys(params.metrics or _METRICS):
            key, unit, smallest_first = _METRICS[metric]
            values = [record.get(key) for record in records]
            missing = any(value is None for value in values)
            partial |= missing
            available = sorted((value for value in values if value is not None), reverse=not smallest_first)
            notes = []
            if not same_scale:
                notes.append("日均与月均的采样尺度及检测阈值口径不同，不直接排序或计算差值。")
            if missing:
                notes.append("部分事件未发布这个指标。")
            comparisons.append(MetricComparison(
                metric=metric, unit=unit, comparable=same_scale and len(available) > 1,
                comparability_note=" ".join(notes) or None, values=[
                    EventMetricValue(event_ref=ref, value=value,
                                     difference_from_first=round(value - values[0], 9) if same_scale and len(available) > 1 and value is not None and values[0] is not None else None,
                                     rank=available.index(value) + 1 if same_scale and len(available) > 1 and value is not None else None)
                    for ref, value in zip(params.event_refs, values)
                ],
            ))
        return ToolResult[CompareEventsData](status="partial" if partial else "ok", data=CompareEventsData(comparisons=comparisons),
                                            meta=ResultMeta(data_revision=index.revision, sources=[index.source, *[
                                                f"/api/analysis-objects/{ref.shard_id}/{ref.event_id}.json" for ref in params.event_refs
                                            ]], limitations=[_LOCAL_TRACKS]))

    async def search_method_docs(self, params: SearchMethodDocsParams) -> ToolResult[SearchMethodDocsData]:
        """Retrieve bounded, citable passages from the workbench's method documentation."""
        return await self._execute(ToolResult[SearchMethodDocsData], self._search_docs, params)

    def _search_docs(self, params: SearchMethodDocsParams) -> ToolResult[SearchMethodDocsData]:
        query = _tokens(params.query[:500])
        topics = _tokens(" ".join(value[:100] for value in (params.topics or [])[:10]))
        hits: list[tuple[int, int, int, MethodExcerpt]] = []
        present = 0
        for priority, (relative, allowed_sections) in enumerate(_METHOD_DOCS):
            try:
                with (self._docs_root / relative).open("rb") as document:
                    content = document.read(512 * 1024 + 1)
            except FileNotFoundError:
                continue
            if len(content) > 512 * 1024:
                continue
            present += 1
            version = sha256(content).hexdigest()[:12]
            for position, (section, passage) in enumerate(_passages(content.decode("utf-8"))):
                if section not in allowed_sections:
                    continue
                keywords = _tokens(f"{section} {passage}")
                score = 3 * len(query & keywords) + len(topics & keywords)
                if score:
                    excerpt = passage[:1200].rstrip()
                    excerpt += "…" if len(excerpt) < len(passage) else ""
                    hits.append((-score, priority, position, MethodExcerpt(
                        text=excerpt, source=relative, section=section or None, version=version,
                        citation_id=f"{Path(relative).stem.lower()}-{version}-{position}",
                    )))
        if not present:
            raise _CacheError("METHOD_DOCS_UNAVAILABLE", "服务器没有安装平台方法文档。")
        excerpts = [item[3] for item in sorted(hits, key=lambda hit: hit[:3])[:min(params.limit, 10)]]
        return ToolResult[SearchMethodDocsData](status="ok", data=SearchMethodDocsData(excerpts=excerpts),
                                               meta=ResultMeta(sources=list(dict.fromkeys(item.source for item in excerpts))))

    async def get_event_tracks(self, params: GetEventTracksParams) -> ToolResult[GetEventTracksData]:
        """The configured cache has no published per-event lineage or boundary series."""
        return ToolResult[GetEventTracksData](status="not_implemented", meta=ResultMeta(data_revision=params.event_ref.data_revision),
                                             error=ToolError(code="TRACKS_UNAVAILABLE", message="公开缓存未提供事件轨迹和分裂／合并关系。"))

    async def compute_region_statistics(self, params: ComputeRegionStatisticsParams) -> ToolResult[ComputeRegionStatisticsData]:
        """Event catalogues and anomaly-only cells are insufficient for regional aggregates."""
        return ToolResult[ComputeRegionStatisticsData](status="not_implemented", meta=ResultMeta(data_revision=params.data_revision),
            error=ToolError(code="REGION_STATISTICS_UNAVAILABLE", message="公开缓存不足以计算带区域覆盖率和真实分母的统计结果。可以检索分片事件，但不应将对象数作为区域独立事件数。"))

    async def export_analysis(self, params: ExportAnalysisParams) -> ToolResult[ExportAnalysisData]:
        """This read-only adapter does not create downloadable analysis files."""
        return ToolResult[ExportAnalysisData](status="not_implemented",
            meta=ResultMeta(data_revision=params.event_refs[0].data_revision if params.event_refs else None),
            error=ToolError(code="EXPORT_UNAVAILABLE", message="Agent 尚未接入报告文件服务；工作台仍可导出当前页面中已有结果。"))
