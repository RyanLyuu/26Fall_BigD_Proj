"""Verify catalogue semantics with a small fixture matching the published format."""

from datetime import date
import gzip
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from ocean_agent.contracts import EventRef
from ocean_agent.published_tools import PublishedOceanTools, observed_revision
from ocean_agent.tools import (
    CompareEventsParams, GetDataCoverageParams, GetDepthProfileParams, GetEventDetailsParams,
    GetEventTimeseriesParams, SearchEventsParams, SearchMethodDocsParams,
)


REVISION = "a" * 24
RECENT = "b" * 24
HISTORICAL = "c" * 24
STAGE = "ocetrac_processed_events"


def _write(path: Path, data, *, compressed=False):
    path.parent.mkdir(parents=True, exist_ok=True)
    raw = json.dumps(data, ensure_ascii=False).encode()
    if compressed:
        path = path.with_suffix(".json.gz")
        raw = gzip.compress(raw)
    path.write_bytes(raw)


class PublishedToolsTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        # Run the isolated fixture reads inline so these tests check data and
        # validation rather than timing or platform-specific thread scheduling.
        async def inline(work):
            return work()

        self.enterContext(patch("ocean_agent.published_tools.asyncio.to_thread", inline))
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.tools = PublishedOceanTools(self.root)

        frames = []
        for mode, day, shard, forecast, known in (
            ("historical", "2026-08-01", HISTORICAL, False, 100),
            ("recent", "2026-11-11", RECENT, False, 100),
            ("recent", "2026-11-12", RECENT, True, 100),
            ("recent", "2026-11-13", RECENT, True, 0),
        ):
            frames.append({
                "mode": mode, "date": day, "depth": 20, "forecast": forecast, "knownCells": known,
                "tiles": [{"object": shard, "bounds": [120, 180, 0, 30]}],
            })
        _write(self.root / "public" / "latest.json", {
            "schema": 1, "revision": REVISION, "index": f"generations/{REVISION}.json",
        })
        _write(self.root / "public" / "generations" / f"{REVISION}.json", {
            "schema": 1, "revision": REVISION, "gridStage": STAGE, "frames": frames,
            "rawVolumeVersion": 1, "thresholds": {"recent": {"method": "same-month short window"}},
        })
        self.daily_refs = self._examples(RECENT, "daily", "2026-11-11", "2026-11-12")
        self.month_refs = self._examples(HISTORICAL, "monthly", "2026-08-01", "2026-08-31")

    def _examples(self, shard, cadence, start, end):
        directory = self.root / "objects" / shard / "public"
        refs = []
        samples = []
        for i, area in enumerate((10, 40), 1):
            event_id = f"{shard}-thetao_o2-{i}"
            refs.append(EventRef(event_id=event_id, shard_id=shard, data_revision=REVISION))
            example = {
                "eventId": event_id, "gridStage": STAGE, "type": "双要素复合事件", "variables": ["thetao", "o2"],
                "startTime": start, "endTime": end, "timeScale": cadence, "areaKm2": area,
                "durationDays": (date.fromisoformat(end) - date.fromisoformat(start)).days + 1,
                "durationSteps": 1 if cadence == "monthly" else 2, "depthRange": [10, 20],
                "coordinates": [130, 20], "representativeDepth": 20,
                "temperaturePeak": 26, "oxygenMinimum": 110 - i, "phMinimum": None,
                "dataSources": ["CMEMS"], "confidence": "test-model", "morphologyAddedVoxels": 4,
            }
            samples.append(example)
            _write(directory / f"{event_id}.json", {
                **example, "timeline": [{"date": start, "temperature": 26, "oxygen": None, "ph": 8.1,
                                          "thresholds": [25, 110, 7.9]}],
                "profiles": {start: [{"depth": 20, "temperature": 26, "oxygen": None, "ph": 8.1}]},
            })
        _write(directory / "events.json", samples, compressed=True)
        _write(directory / "raw-volume-index-v1.json", {"events": {ref.event_id: [129, 17, 137, 23] for ref in refs}})
        return refs

    async def test_geographic_match_pagination_and_native_calendar_support(self):
        """The bounding box, not the distant representative point, finds the event."""
        data = {"bbox": (135, 18, 140, 22), "start_time": "2026-08-15", "end_time": "2026-08-20",
                "variables": ["thetao", "o2"], "match_mode": "exact", "sort_by": "area_desc", "limit": 1}
        first = await self.tools.search_events(SearchEventsParams(**data))
        self.assertEqual(first.status, "ok", first)
        self.assertEqual(first.data.total_matches, 2)
        self.assertEqual(first.data.events[0].event_ref, self.month_refs[1])
        second = await self.tools.search_events(SearchEventsParams(**data, cursor=first.data.next_cursor))
        self.assertEqual(second.data.events[0].event_ref, self.month_refs[0])
        self.assertIsNone(second.data.next_cursor)
        wrong = await self.tools.search_events(SearchEventsParams(**{**data, "sort_by": "duration_desc"}, cursor=first.data.next_cursor))
        self.assertEqual(wrong.error.code, "INVALID_CURSOR")

    async def test_distinguishes_absent_directory_no_matches_and_unknown_data(self):
        none = await self.tools.search_events(SearchEventsParams(time_mode="historical", variables=["ph"]))
        self.assertEqual(none.status, "ok")
        self.assertEqual(none.data.total_matches, 0)
        unknown = await self.tools.search_events(SearchEventsParams(start_time="2026-11-13"))
        self.assertEqual(unknown.error.code, "NO_EVENT_COVERAGE")
        (self.root / "objects" / HISTORICAL / "public" / "events.json.gz").unlink()
        missing = await self.tools.search_events(SearchEventsParams(time_mode="historical"))
        self.assertEqual(missing.error.code, "CACHE_INCOMPLETE")
        self.assertIsNone(missing.data)

    async def test_event_metrics_missing_values_and_mixed_native_scales(self):
        recent = self.daily_refs[0]
        historical = self.month_refs[0]
        details = await self.tools.get_event_details(GetEventDetailsParams(event_ref=recent))
        self.assertEqual(details.data.identification_method, "Ocetrac；same-month short window")
        history = await self.tools.get_event_timeseries(GetEventTimeseriesParams(event_ref=recent, variables=["o2"]))
        sample = history.data.series[0].samples[0]
        self.assertIsNone(sample.value)
        self.assertEqual(sample.threshold, 110)
        profile = await self.tools.get_depth_profile(GetDepthProfileParams(event_ref=historical, date="2026-08-15"))
        self.assertEqual(profile.data.sampled_date, date(2026, 8, 1))
        mixed = await self.tools.compare_events(CompareEventsParams(event_refs=[recent, historical], metrics=["area_km2"]))
        self.assertEqual(mixed.status, "partial")
        self.assertFalse(mixed.data.comparisons[0].comparable)
        self.assertIsNone(mixed.data.comparisons[0].values[1].rank)
        same = await self.tools.compare_events(CompareEventsParams(event_refs=self.daily_refs, metrics=["area_km2"]))
        self.assertEqual(same.data.comparisons[0].values[1].rank, 1)
        self.assertEqual(same.data.comparisons[0].values[1].difference_from_first, 30)

    async def test_pinned_revision_forecast_and_method_sources(self):
        cover = await self.tools.get_data_coverage(GetDataCoverageParams(time_mode="recent"))
        self.assertEqual(cover.meta.data_revision, REVISION)
        self.assertEqual([product.is_forecast for product in cover.data.products], [False, True])
        token = observed_revision.set("d" * 24)
        try:
            pinned = await self.tools.get_data_coverage(GetDataCoverageParams())
            self.assertEqual(pinned.error.code, "REVISION_UNAVAILABLE")
        finally:
            observed_revision.reset(token)
        docs = await self.tools.search_method_docs(SearchMethodDocsParams(query="历史月均参考阈值", limit=1))
        self.assertIn("P90", docs.data.excerpts[0].text)
        self.assertTrue(docs.data.excerpts[0].source.endswith("PIPELINE.md"))
