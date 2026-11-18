"""Offline transport fixtures; these tests do NOT claim real CMEMS downloads."""
from copy import deepcopy
from datetime import date, datetime, timedelta, timezone
import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

import numpy as np
import xarray as xr

from data_processing.acquisition.cmems_sync import (
    MarineClient, Source, atomic_json, build_tasks, check_catalogue, coordinate_date,
    file_digest, load_config, parse_coverage, read_manifest, run_sync, sync_lock,
)
from data_processing.acquisition.parallel import DownloadOutcome, capture_download

NOW = datetime(2026, 11, 9, 12, tzinfo=timezone.utc)
CONFIG = Path(__file__).resolve().parents[2]/'config/data-sync.json'


def catalogue(source, start='1993-01-01T00:00:00Z', end='2026-11-18T12:00:00Z'):
    variables = [{'short_name': v, 'coordinates': [
        {'coordinate_id': 'time', 'coordinate_unit': 'ISO8601',
         'minimum_value': start, 'maximum_value': end}]} for v in source.variables]
    return {'products': [{'datasets': [{'dataset_id': source.dataset_id, 'versions': [
        {'label': '202511', 'parts': [{'name': 'default', 'arco_updated_date': '2026-11-09T00:00:00Z',
                                     'services': [{'service_short_name': 'geoseries', 'variables': variables}]}]}]}]}]}


class FakeMarineClient:
    def __init__(self):
        self.calls = []
        self.failures = 0
        self.truncate = False
        self.end = '2026-11-18T12:00:00Z'
        self.issue = '2026-11-09T00:00:00Z'
        self.version = '202511'

    def describe(self, source):
        result = catalogue(source, end=self.end)
        version = result['products'][0]['datasets'][0]['versions'][0]
        version['label'] = self.version
        version['parts'][0]['arco_updated_date'] = self.issue
        return result

    def require_credentials(self):
        pass

    def subset(self, cov, task, path, cfg):
        self.calls.append((cov.source.dataset_id, task.key))
        if self.failures:
            self.failures -= 1
            raise ConnectionError('untrusted upstream error that must not be persisted')
        if self.truncate:
            path.write_bytes(b'not-netcdf')
            return
        coords = {'time': [np.datetime64(task.period) + np.timedelta64(12, 'h')],
                  'depth': [0.5, 5., 10., 20., 30., 40., 50., 75.],
                  'latitude': np.arange(27, 28.01, .25), 'longitude': np.arange(122, 123.01, .25)}
        shape = tuple(len(c) for c in coords.values())
        info = {'thetao': (25., 'degrees_C'), 'o2': (200., 'mmol m-3'), 'ph': (8.05, '1')}
        ds = xr.Dataset({v: xr.DataArray(np.full(shape, info[v][0], dtype=np.float32),
                                       coords=coords, dims=tuple(coords), attrs={'units': info[v][1]})
                         for v in cov.source.variables})
        ds.to_netcdf(path, engine='h5netcdf')


def process_download_fixture(task, cfg, root, credentials_file):
    """Spawn-safe transport fake; real preprocessing/files are process-isolated."""
    markers = root/'fixture-starts'
    started = time.monotonic()
    atomic_json(markers/f'{task.period}-{task.tile_id}.json', {'pid': os.getpid()})
    deadline = started+15
    while len(list(markers.glob('*.json'))) < cfg.get('fixture_barrier_count', 2):
        if time.monotonic() > deadline:
            raise TimeoutError('Workers did not overlap')
        time.sleep(.02)
    if task.period.isoformat() == cfg.get('fixture_fail_date'):
        return DownloadOutcome(error_type='InvalidUsernameOrPassword', stop_reason='credentials')
    client = FakeMarineClient()
    if task.period.isoformat() == cfg.get('fixture_invalid_date'):
        client.truncate = True
    outcome = capture_download(client, task, cfg, root)
    if outcome.record:
        outcome.record.update(fixture_pid=os.getpid(), fixture_interval=[started, time.monotonic()])
    return outcome


class SyncTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.cfg = load_config(CONFIG)
        self.cfg.update(data_root=str(self.root), bbox=[122, 123, 27, 28], tile_size=[1, 1],
                        recent_days=2, forecast_days=1, refresh_days=1, historical_months=1,
                        retry_seconds=0, min_free_gb=0, download_workers=1)
        self.client = FakeMarineClient()

    def run_update(self, **kwargs):
        clock = kwargs.get('checked_at', NOW)
        with patch('data_processing.acquisition.cmems_sync.now_iso', return_value=clock.isoformat()):
            return run_sync(self.cfg, self.client, checked_at=clock, **{k: v for k, v in kwargs.items() if k != 'checked_at'})

    def test_config_and_global_tiles(self):
        from data_processing.acquisition.cmems_sync import tiles
        self.assertEqual(len(list(tiles(load_config(CONFIG)))), 36)
        invalid = deepcopy(self.cfg)
        invalid['sources']['recent'][0]['variables'] = ['ph']
        atomic_json(self.root/'bad.json', invalid)
        with self.assertRaises(ValueError):
            load_config(self.root/'bad.json')

    def test_worker_configuration_validation_and_legacy_default(self):
        cfg = load_config(CONFIG)
        self.assertEqual(cfg['download_workers'], 2)
        for workers in (0, 5, True, 1.5):
            with self.subTest(workers=workers):
                atomic_json(self.root/'workers.json', {**cfg, 'download_workers': workers})
                with self.assertRaisesRegex(ValueError, 'download_workers'):
                    load_config(self.root/'workers.json')
        del cfg['download_workers']
        atomic_json(self.root/'workers.json', cfg)
        self.assertEqual(load_config(self.root/'workers.json')['download_workers'], 1)

    def test_parallel_processes_publish_without_lost_records_and_resume(self):
        self.cfg['download_workers'] = 2
        with patch('data_processing.acquisition.parallel.download_in_process', process_download_fixture):
            result = self.run_update(mode='recent', execute=True)
        self.assertEqual(result['status'], 'complete')
        self.assertEqual(result['downloaded'], 3)
        self.assertEqual(result['completed_tasks'], 3)
        records = list(read_manifest(self.root)['records'].values())
        self.assertEqual(len(records), 3)
        self.assertEqual(len({r['fixture_pid'] for r in records}), 2)
        first, second = sorted((r['fixture_interval'] for r in records))[:2]
        self.assertLess(second[0], first[1])
        for record in records:
            self.assertEqual(file_digest(self.root/record['path']), record['sha256'])
            with xr.open_dataset(self.root/record['path']) as ds:
                self.assertEqual(ds.sizes['depth'], 7)
        # Worker count is not part of the scientific fingerprint or namespace.
        self.cfg['download_workers'] = 1
        resumed = self.run_update(mode='recent', execute=True)
        self.assertEqual(resumed['downloaded'], 0)
        self.assertEqual(resumed['completed_tasks'], 3)
        self.assertFalse(self.client.calls)

    def test_parallel_limit_does_not_start_extra_tasks(self):
        self.cfg.update(download_workers=2, fixture_barrier_count=1)
        with patch('data_processing.acquisition.parallel.download_in_process', process_download_fixture):
            result = self.run_update(mode='recent', execute=True, limit=1)
        self.assertEqual(result['status'], 'partial')
        self.assertEqual(result['remaining'], 2)
        self.assertEqual(len(read_manifest(self.root)['records']), 1)
        self.assertEqual(len(list(self.root.glob('*/fixture-starts/*.json'))), 1)

    def test_parallel_fatal_error_stops_new_tasks_but_commits_running_peer(self):
        self.cfg.update(download_workers=2, fixture_fail_date='2026-11-10')
        with patch('data_processing.acquisition.parallel.download_in_process', process_download_fixture):
            result = self.run_update(mode='recent', execute=True)
        self.assertEqual(result['status'], 'error')
        self.assertEqual(len(result['failed']), 1)
        self.assertIn('login', result['action_required'])
        self.assertEqual(result['downloaded'], 1)
        self.assertEqual(result['remaining'], 2)
        self.assertEqual(len(list(self.root.glob('*/fixture-starts/*.json'))), 2)
        self.assertEqual(result['ready_periods']['recent'], ['2026-11-09'])

    def test_parallel_nonfatal_failure_keeps_other_results(self):
        self.cfg.update(download_workers=2, fixture_invalid_date='2026-11-09')
        with patch('data_processing.acquisition.parallel.download_in_process', process_download_fixture):
            result = self.run_update(mode='recent', execute=True)
        self.assertEqual(result['status'], 'error')
        self.assertEqual(result['downloaded'], 2)
        self.assertEqual(result['remaining'], 1)
        self.assertEqual(len(read_manifest(self.root)['records']), 2)

    def test_exact_catalogue_version_variables_and_intersection(self):
        source = Source('BGC', 'example', ('o2', 'ph'))
        data = catalogue(source)
        variables = data['products'][0]['datasets'][0]['versions'][0]['parts'][0]['services'][0]['variables']
        variables[1]['coordinates'][0]['maximum_value'] = '2026-11-15T00:00:00Z'
        self.assertEqual(parse_coverage(data, source).end, date(2026, 11, 15))
        variables.pop()
        with self.assertRaises(ValueError):
            parse_coverage(data, source)
        with self.assertRaises(ValueError):
            parse_coverage(catalogue(source), Source('BGC', 'wrong-id', ('o2', 'ph')))

    def test_ambiguous_parts_are_not_silently_selected(self):
        source = Source('BGC', 'example', ('ph',))
        data = catalogue(source)
        parts = data['products'][0]['datasets'][0]['versions'][0]['parts']
        parts.append({**deepcopy(parts[0]), 'name': 'interim'})
        with self.assertRaisesRegex(ValueError, 'part'):
            parse_coverage(data, source)
        selected = Source('BGC', 'example', ('ph',), dataset_part='interim')
        self.assertEqual(parse_coverage(data, selected).part, 'interim')

    def test_numeric_time_units_are_explicit(self):
        self.assertEqual(coordinate_date(86400000, 'milliseconds since 1970-01-01'), date(1970, 1, 2))
        self.assertEqual(coordinate_date(86400000, 'milliseconds since 1970-01-01 00:00:00Z (no leap seconds)'), date(1970, 1, 2))
        with self.assertRaises(ValueError):
            coordinate_date(86400000, 'unknown')

    def test_monthly_catalogue_explicit_values(self):
        source = Source('BGC', 'example', ('ph',))
        data = catalogue(source)
        c = data['products'][0]['datasets'][0]['versions'][0]['parts'][0]['services'][0]['variables'][0]['coordinates'][0]
        c.update(minimum_value=None, maximum_value=None, values=['2024-08-16', '2024-09-15'])
        parsed = parse_coverage(data, source)
        self.assertEqual(parsed.start, date(2024, 8, 16))
        self.assertEqual(parsed.end, date(2024, 9, 15))

    def test_plan_no_download_no_success_claim(self):
        result = self.run_update(mode='recent')
        self.assertEqual(result['status'], 'planned')
        self.assertEqual(result['expected_tasks'], 3)
        self.assertFalse(self.client.calls)
        self.assertFalse((self.root/'manifest.json').exists())
        self.assertIsNone(result['last_success_at'])

    def test_common_end_clips_forecast_and_monthly_days_are_not_fabricated(self):
        self.client.end = '2026-11-09T12:00:00Z'
        coverage = check_catalogue(self.cfg, self.client, 'all')
        tasks, _ = build_tasks(self.cfg, coverage, NOW.date())
        monthly = [t for t in tasks if t.mode == 'historical']
        daily = [t for t in tasks if t.mode == 'recent']
        self.assertEqual(len(monthly), 1)
        self.assertEqual(monthly[0].period, date(2026, 10, 1))
        self.assertEqual(monthly[0].end, date(2026, 10, 31))
        self.assertEqual(max(t.period for t in daily), NOW.date())

    def test_real_preprocessing_atomic_publish_and_no_duplicate_download(self):
        first = self.run_update(mode='recent', execute=True)
        self.assertEqual(first['status'], 'complete')
        self.assertEqual(first['downloaded'], 3)
        self.assertEqual(len(self.client.calls), 9)
        records = read_manifest(self.root)['records']
        self.assertEqual(len(records), 3)
        record = next(iter(records.values()))
        path = self.root/record['path']
        self.assertEqual(file_digest(path), record['sha256'])
        with xr.open_dataset(path) as ds:
            self.assertEqual(ds.sizes['depth'], 7)
            self.assertEqual(ds.sizes['time'], 1)
            self.assertEqual(ds.thetao.dtype, np.dtype('float32'))
            self.assertEqual(ds.attrs['data_kind'], 'CMEMS_MODEL_PRODUCT')
            self.assertTrue(np.isfinite(ds.ph.sel(depth=50)).all())
            self.assertEqual(ds.time_scale.item(), 'daily')
        second = self.run_update(mode='recent', execute=True)
        self.assertEqual(second['downloaded'], 0)
        self.assertEqual(len(self.client.calls), 9)
        self.assertEqual(second['ready_periods']['recent'], ['2026-11-08', '2026-11-09', '2026-11-10'])

    def test_refresh_current_forecast_revisions_and_old_data_retained_on_failure(self):
        self.run_update(mode='recent', execute=True)
        old = deepcopy(read_manifest(self.root)['records'])
        self.client.failures = 100
        result = self.run_update(mode='recent', execute=True, checked_at=NOW+timedelta(days=1))
        self.assertEqual(result['status'], 'error')
        current = read_manifest(self.root)['records']
        self.assertEqual(old, current)
        for record in old.values():
            self.assertTrue((self.root/record['path']).exists())
        self.assertNotIn('untrusted upstream', (self.root/'status.json').read_text())

    def test_retries_and_corrupt_file_repair(self):
        self.client.failures = 1
        self.run_update(mode='recent', execute=True, limit=1)
        self.assertEqual(len(self.client.calls), 4)
        manifest = read_manifest(self.root)
        record = next(iter(manifest['records'].values()))
        (self.root/record['path']).write_bytes(b'corrupted')
        self.run_update(mode='recent', execute=True)
        for updated in read_manifest(self.root)['records'].values():
            self.assertEqual(file_digest(self.root/updated['path']), updated['sha256'])

    def test_partial_bootstrap_does_not_claim_complete(self):
        result = self.run_update(mode='recent', execute=True, limit=1)
        self.assertEqual(result['status'], 'partial')
        self.assertEqual(result['remaining'], 2)
        self.assertEqual(result['ready_periods']['recent'], ['2026-11-10'])
        self.assertIsNone(result['last_success_at'])
        resumed = self.run_update(mode='recent', execute=True)
        self.assertEqual(resumed['downloaded'], 2)
        self.assertEqual(resumed['status'], 'complete')

    def test_failed_download_not_added_to_manifest(self):
        self.client.truncate = True
        result = self.run_update(mode='recent', execute=True, limit=1)
        self.assertEqual(result['status'], 'error')
        self.assertFalse(read_manifest(self.root)['records'])
        self.assertFalse(list(self.root.glob('*/snapshots/**/data.nc')))

    def test_disk_guard_and_lock(self):
        self.cfg['min_free_gb'] = 10**12
        result = self.run_update(mode='recent', execute=True)
        self.assertEqual(result['status'], 'error')
        self.assertFalse(self.client.calls)
        with sync_lock(self.root):
            with self.assertRaisesRegex(RuntimeError, 'running'):
                self.run_update(mode='recent')

    def test_half_open_tiles_have_no_shared_cells(self):
        self.cfg['tile_size'] = [.5, 1]
        self.cfg['recent_days'] = 1
        self.cfg['forecast_days'] = 0
        self.run_update(mode='recent', execute=True)
        cell_sets = []
        for record in read_manifest(self.root)['records'].values():
            with xr.open_dataset(self.root/record['path']) as ds:
                cell_sets.append(set(ds.longitude.values.tolist()))
        self.assertEqual(len(cell_sets), 2)
        self.assertFalse(cell_sets[0] & cell_sets[1])
        self.assertEqual(cell_sets[0] | cell_sets[1], {122, 122.25, 122.5, 122.75, 123})

    def test_version_change_and_profile_change_invalidate_cache(self):
        self.run_update(mode='recent', execute=True)
        self.client.version = '202611'
        self.assertEqual(self.run_update(mode='recent', execute=True)['downloaded'], 3)
        self.assertEqual(len(list(self.root.glob('*/snapshots/**/data.nc'))), 3)
        self.cfg['target_depths'] = [5, 20, 50]
        self.assertEqual(self.run_update(mode='recent', execute=True)['downloaded'], 3)
        self.assertEqual(len(read_manifest(self.root)['records']), 6)

    def test_auth_failure_stops_without_repeated_login_attempts(self):
        class InvalidUsernameOrPassword(Exception):
            pass
        with patch.object(self.client, 'subset', side_effect=InvalidUsernameOrPassword()) as subset:
            result = self.run_update(mode='recent', execute=True)
        self.assertEqual(subset.call_count, 1)
        self.assertEqual(result['status'], 'error')
        self.assertIn('login', result['action_required'])
        self.assertFalse(result['ready_periods']['recent'])

    def test_catalogue_retry_and_historical_revision_refresh(self):
        original = self.client.describe
        calls = 0
        def flaky(source):
            nonlocal calls
            calls += 1
            if calls == 1:
                raise ConnectionError()
            return original(source)
        with patch.object(self.client, 'describe', side_effect=flaky):
            first = self.run_update(mode='historical', execute=True)
        self.assertEqual(first['downloaded'], 1)
        self.assertEqual(self.run_update(mode='historical', execute=True)['downloaded'], 0)
        self.client.issue = '2026-11-09T11:30:00Z'
        self.assertEqual(self.run_update(mode='historical', execute=True)['downloaded'], 1)

    def test_same_day_upstream_revision_refreshes_mutable_days(self):
        self.run_update(mode='recent', execute=True)
        self.client.issue = '2026-11-09T11:30:00Z'
        # Today and tomorrow refresh, the older day stays immutable with refresh_days=1.
        self.assertEqual(self.run_update(mode='recent', execute=True)['downloaded'], 2)

    def test_empty_interval_is_not_reported_as_success(self):
        with self.assertRaisesRegex(ValueError, 'no common available'):
            self.run_update(mode='recent', start=date(2100, 1, 1), end=date(2100, 1, 2))

    def test_credentials_fail_fast_without_interactive_prompt(self):
        client = MarineClient.__new__(MarineClient)
        client.credentials_file = self.root/'missing-credentials'
        with patch.dict('os.environ', {}, clear=True):
            with self.assertRaisesRegex(RuntimeError, 'CMEMS credentials missing'):
                client.require_credentials()


if __name__ == '__main__':
    unittest.main()
