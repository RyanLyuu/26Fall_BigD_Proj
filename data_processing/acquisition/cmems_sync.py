"""Daily CMEMS catalogue checks, resumable subset downloads and preprocessing.

No download occurs without --execute. Authentication uses the official Toolbox
login file or COPERNICUSMARINE_SERVICE_* environment variables, never this config.
"""
from __future__ import annotations

import argparse
from contextlib import closing, contextmanager
from dataclasses import asdict, dataclass, is_dataclass
from datetime import date, datetime, timedelta, timezone
import fcntl
import hashlib
import json
import logging
import math
import os
from pathlib import Path
import shutil
import tempfile
from threading import Event
import time
from typing import Any
from uuid import uuid4

import numpy as np
import xarray as xr

from ..preprocessing.cmems_preprocess import PreprocessConfig, preprocess_files
from ..common.time_axis import attach_time_support
from .parallel import failed_download, iter_download_results

LOG = logging.getLogger(__name__)
UTC = timezone.utc


def now_iso() -> str:
    return datetime.now(UTC).isoformat()


def atomic_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    handle, temporary = tempfile.mkstemp(dir=path.parent, prefix='.json-')
    try:
        with os.fdopen(handle, 'w', encoding='utf-8') as stream:
            json.dump(value, stream, ensure_ascii=False, indent=2, allow_nan=False)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def digest(value: Any) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def file_digest(path: Path) -> str:
    result = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            result.update(block)
    return result.hexdigest()


@dataclass(frozen=True)
class Source:
    name: str
    dataset_id: str
    variables: tuple[str, ...]
    dataset_version: str | None = None
    dataset_part: str | None = None


@dataclass(frozen=True)
class Coverage:
    source: Source
    start: date
    end: date
    version: str
    part: str
    service: str = 'geoseries'
    updated_at: str | None = None


@dataclass(frozen=True)
class Task:
    mode: str
    period: date
    end: date
    tile: tuple[float, float, float, float]
    tile_id: str
    sources: tuple[Coverage, ...]

    @property
    def key(self) -> str:
        return f'{self.mode}/{self.period.isoformat()}/{self.tile_id}'


def load_config(path: Path) -> dict:
    cfg = json.loads(path.read_text(encoding='utf-8'))
    allowed = {'data_root', 'bbox', 'tile_size', 'target_depths', 'download_depth_range',
               'resolution', 'recent_days', 'forecast_days', 'refresh_days',
               'historical_months', 'min_free_gb', 'retries', 'retry_seconds', 'sources',
               'download_workers'}
    if set(cfg) - allowed:
        raise ValueError(f'Unknown config keys: {sorted(set(cfg) - allowed)}')
    x0, x1, y0, y1 = cfg['bbox']
    if not (-180 <= x0 < x1 <= 180 and -90 <= y0 < y1 <= 90):
        raise ValueError('bbox must be ordered longitude/latitude bounds (split dateline regions)')
    if len(cfg['tile_size']) != 2 or any(not 0 < v <= 90 for v in cfg['tile_size']):
        raise ValueError('tile_size must contain positive longitude/latitude sizes <= 90 degrees')
    depths = cfg['target_depths']
    d0, d1 = cfg['download_depth_range']
    if not depths or sorted(set(depths)) != depths or not 0 <= d0 < min(depths) <= max(depths) < d1:
        raise ValueError('Download depth range must bracket sorted, unique target depths')
    if cfg['resolution'] != 0.25:
        raise ValueError('This pipeline preserves the common 0.25 degree BGC grid')
    for name in ('recent_days', 'refresh_days', 'historical_months', 'retries'):
        if not isinstance(cfg[name], int) or cfg[name] < 1:
            raise ValueError(f'{name} must be a positive integer')
    if not isinstance(cfg['forecast_days'], int) or cfg['forecast_days'] < 0:
        raise ValueError('forecast_days must be non-negative')
    if cfg['min_free_gb'] < 0 or cfg['retry_seconds'] < 0:
        raise ValueError('Disk reserve and retry delay must be non-negative')
    workers = cfg.setdefault('download_workers', 1)
    if type(workers) is not int or not 1 <= workers <= 4:
        raise ValueError('download_workers must be an integer from 1 to 4')
    for mode in ('historical', 'recent'):
        sources = [Source(**{**item, 'variables': tuple(item['variables'])}) for item in cfg['sources'][mode]]
        variables = [v for source in sources for v in source.variables]
        if sorted(variables) != ['o2', 'ph', 'thetao']:
            raise ValueError(f'{mode} must supply thetao/o2/ph exactly once')
        if len({s.name for s in sources}) != len(sources):
            raise ValueError('Source names must be unique within a mode')
    return cfg


def plain(value: Any) -> Any:
    if hasattr(value, 'model_dump'):
        return value.model_dump(mode='json')
    if is_dataclass(value):
        return json.loads(json.dumps(asdict(value), default=str))
    return value


def coordinate_date(value: Any, unit: str = '') -> date:
    if isinstance(value, (float, int)):
        import re
        match = re.fullmatch(r'(milliseconds|seconds|hours|days) since (.+)', unit.strip(), re.I)
        if not match:
            raise ValueError(f'Numeric catalogue time requires explicit CF units: {unit}')
        # The live CMEMS catalogue appends this explanatory suffix to CF units.
        epoch = re.sub(r'\s*\(no leap seconds\)\s*$', '', match[2], flags=re.I)
        origin = datetime.fromisoformat(epoch.replace('Z', '+00:00'))
        factor = {'milliseconds': .001, 'seconds': 1, 'hours': 3600, 'days': 86400}[match[1].lower()]
        return (origin + timedelta(seconds=value * factor)).date()
    return datetime.fromisoformat(str(value).replace('Z', '+00:00')).date()


def parse_coverage(catalogue: dict, source: Source) -> Coverage:
    datasets = [ds for product in catalogue['products'] for ds in product['datasets']
                if ds['dataset_id'] == source.dataset_id]
    if len(datasets) != 1:
        raise ValueError(f'Exact dataset not found: {source.dataset_id}')
    versions = datasets[0]['versions']
    if source.dataset_version:
        versions = [v for v in versions if v['label'] == source.dataset_version]
    # describe(show_all_versions=False) selects the catalogue default, not an
    # arbitrary lexicographic version. Refuse ambiguous versions or parts.
    if len(versions) != 1:
        raise ValueError(f'Ambiguous/missing version: {source.dataset_id}; pin dataset_version')
    parts = versions[0]['parts']
    if source.dataset_part:
        parts = [p for p in parts if p['name'] == source.dataset_part]
    if len(parts) != 1:
        raise ValueError(f'Ambiguous/missing dataset part: {source.dataset_id}; pin dataset_part')
    part = parts[0]
    services = sorted(part['services'], key=lambda s: s.get('service_short_name') != 'geoseries')
    for service in services:
        short = service.get('service_short_name')
        if short not in ('geoseries', 'timeseries'):
            continue
        bounds = []
        for variable in source.variables:
            matches = [v for v in service['variables'] if v['short_name'] == variable]
            if not matches:
                break
            coords = [c for c in matches[0]['coordinates'] if c['coordinate_id'] == 'time']
            if len(coords) != 1:
                break
            c = coords[0]
            unit = c.get('coordinate_unit', '')
            if c.get('minimum_value') is not None and c.get('maximum_value') is not None:
                bounds.append((coordinate_date(c['minimum_value'], unit), coordinate_date(c['maximum_value'], unit)))
            elif c.get('values'):
                # Monthly products use explicitly enumerated, irregular timestamps.
                dates = [coordinate_date(value, unit) for value in c['values']]
                bounds.append((min(dates), max(dates)))
            else:
                break
        if len(bounds) == len(source.variables):
            start, end = max(b[0] for b in bounds), min(b[1] for b in bounds)
            if start > end:
                raise ValueError('Variables have no common time coverage')
            return Coverage(source, start, end, versions[0]['label'], part['name'], short,
                            part.get('arco_updated_date'))
    raise ValueError(f'No ARCO service with requested variables: {source.dataset_id}')


class MarineClient:
    def __init__(self, credentials_file: Path | None = None):
        import copernicusmarine
        self.sdk = copernicusmarine
        self.credentials_file = credentials_file

    def describe(self, source: Source) -> dict:
        return plain(self.sdk.describe(dataset_id=source.dataset_id, disable_progress_bar=True,
                                       max_concurrent_requests=3,
                                       show_all_versions=bool(source.dataset_version), raise_on_error=True))

    def require_credentials(self) -> None:
        has_env = bool(os.getenv('COPERNICUSMARINE_SERVICE_USERNAME') and
                       os.getenv('COPERNICUSMARINE_SERVICE_PASSWORD'))
        credential_dir = Path(os.getenv('COPERNICUSMARINE_CREDENTIALS_DIRECTORY', str(Path.home())))/'.copernicusmarine'
        credential_paths = [self.credentials_file] if self.credentials_file else [
            credential_dir/'.copernicusmarine-credentials',
            Path.home()/'.netrc']
        if not has_env and not any(p and p.is_file() for p in credential_paths):
            raise RuntimeError('CMEMS credentials missing. Run copernicusmarine login first (not the SSH password).')

    def subset(self, coverage: Coverage, task: Task, output: Path, cfg: dict) -> None:
        x0, x1, y0, y1 = task.tile
        # Halo supplies interpolation neighbours; only the owned tile is saved.
        self.sdk.subset(
            dataset_id=coverage.source.dataset_id, dataset_version=coverage.version,
            dataset_part=coverage.part, variables=list(coverage.source.variables),
            minimum_longitude=max(-180, x0 - .25), maximum_longitude=min(180, x1 + .25),
            minimum_latitude=max(-90, y0 - .25), maximum_latitude=min(90, y1 + .25),
            minimum_depth=cfg['download_depth_range'][0], maximum_depth=cfg['download_depth_range'][1],
            start_datetime=task.period.isoformat() + 'T00:00:00',
            end_datetime=task.end.isoformat() + 'T23:59:59',
            coordinates_selection_method='inside', service=coverage.service,
            output_directory=str(output.parent), output_filename=output.name,
            credentials_file=self.credentials_file, overwrite=True,
            disable_progress_bar=True, raise_if_updating=True, netcdf_compression_level=1,
        )


def month_shift(value: date, count: int) -> date:
    index = value.year * 12 + value.month - 1 + count
    return date(index // 12, index % 12 + 1, 1)


def tiles(cfg: dict):
    x0, x1, y0, y1 = cfg['bbox']
    dx, dy = cfg['tile_size']
    for j in range(math.ceil((y1-y0)/dy)):
        for i in range(math.ceil((x1-x0)/dx)):
            yield f'y{j:03d}-x{i:03d}', (x0+i*dx, min(x0+(i+1)*dx, x1),
                                        y0+j*dy, min(y0+(j+1)*dy, y1))


def build_tasks(cfg: dict, coverage: dict[str, list[Coverage]], today: date,
                mode: str = 'all', start: date | None = None, end: date | None = None) -> tuple[list[Task], dict]:
    tasks, available = [], {}
    for kind, sources in coverage.items():
        lo, hi = max(s.start for s in sources), min(s.end for s in sources)
        available[kind] = {'common_start': lo.isoformat(), 'common_end': hi.isoformat(),
                           'sources': [{**asdict(s), 'start': s.start.isoformat(), 'end': s.end.isoformat()} for s in sources]}
        if lo > hi:
            raise ValueError(f'{kind} sources have no common coverage')
        if kind == 'historical':
            hi = min(hi.replace(day=1), month_shift(today, -1))
            lo = max(lo.replace(day=1), (start or month_shift(hi, 1-cfg['historical_months'])).replace(day=1))
            if end:
                hi = min(hi, end.replace(day=1))
        else:
            lo = max(lo, start or today - timedelta(days=cfg['recent_days']-1))
            hi = min(hi, end or today + timedelta(days=cfg['forecast_days']))
        available[kind]['requested_start'] = lo.isoformat()
        available[kind]['requested_end'] = hi.isoformat()
        periods = []
        cursor = lo
        while cursor <= hi:
            last = month_shift(cursor, 1)-timedelta(days=1) if kind == 'historical' else cursor
            periods.append((cursor, last))
            cursor = month_shift(cursor, 1) if kind == 'historical' else cursor + timedelta(days=1)
        for period, last in reversed(periods):
            for tile_id, tile in tiles(cfg):
                tasks.append(Task(kind, period, last, tile, tile_id, tuple(sources)))
    return tasks, available


def fingerprint(task: Task, cfg: dict) -> str:
    # Ignore changing coverage endpoints/update times, but invalidate on actual
    # source version, variables, grid or preprocessing settings changes.
    return digest({'schema': 1, 'mode': task.mode, 'tile': task.tile,
                   'period': task.period.isoformat(),
                   'sources': [{**asdict(s.source), 'version': s.version, 'part': s.part} for s in task.sources],
                   'depths': cfg['target_depths'], 'resolution': cfg['resolution'],
                   'download_depth_range': cfg['download_depth_range']})


def valid_record(record: dict | None, root: Path, signature: str) -> bool:
    if not record or record.get('fingerprint') != signature:
        return False
    path = (root / record['path']).resolve()
    if not path.is_relative_to(root.resolve()) or not path.is_file():
        return False
    # Checking the checksum detects truncation/corruption, not just file presence.
    return file_digest(path) == record.get('sha256')


def needs_update(task: Task, record: dict | None, cfg: dict, root: Path, today: date, checked_at: datetime) -> bool:
    if not valid_record(record, root, fingerprint(task, cfg)):
        return True
    fetched = datetime.fromisoformat(record['fetched_at'])
    if fetched.tzinfo is None:
        return True
    if task.mode == 'historical':
        # Check monthly products daily, refresh the selected recent months only
        # when the upstream catalogue indicates a new revision.
        revisions = [s.updated_at for s in task.sources]
        return (record.get('source_updates') != revisions or
                (not all(revisions) and fetched.date() < checked_at.date()))
    # Future forecasts, today's provisional field and a rolling revision window
    # are redownloaded once per UTC day; completed older days are not.
    mutable = task.period >= today - timedelta(days=cfg['refresh_days']-1)
    return mutable and (fetched.date() < checked_at.date() or
                        record.get('source_updates') != [s.updated_at for s in task.sources])


def validate_raw(path: Path, task: Task, source: Source) -> None:
    with xr.open_dataset(path) as ds:
        for name in ('time', 'depth', 'latitude', 'longitude'):
            if name not in ds.coords or not ds.sizes.get(name):
                raise ValueError(f'Download missing nonempty coordinate: {name}')
        for name in source.variables:
            if name not in ds or set(ds[name].dims) != {'time', 'depth', 'latitude', 'longitude'}:
                raise ValueError(f'Download missing four-dimensional variable: {name}')
        dates = np.asarray(ds.time.values).astype('datetime64[D]')
        if len(dates) != 1 or not np.datetime64(task.period) <= dates[0] <= np.datetime64(task.end):
            raise ValueError('Download must contain exactly the requested daily/monthly time slice')


def fetch_task(client: MarineClient, task: Task, cfg: dict, root: Path) -> dict:
    if shutil.disk_usage(root).free < cfg['min_free_gb'] * 10**9:
        raise OSError('Insufficient free disk space; old data retained, no automatic deletion')
    staging = root/'staging'
    staging.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='download-', dir=staging) as temporary:
        directory = Path(temporary)
        paths, names, raw_provenance = [], {}, []
        for index, cov in enumerate(task.sources):
            path = directory/f'source-{index}.nc'
            for attempt in range(cfg['retries']):
                try:
                    client.subset(cov, task, path, cfg)
                    validate_raw(path, task, cov.source)
                    break
                except Exception as error:
                    # Do not persist exception messages that could contain credentials.
                    if type(error).__name__ in {'InvalidUsernameOrPassword', 'CredentialsCannotBeNone'}:
                        raise
                    if attempt + 1 == cfg['retries']:
                        raise
                    LOG.warning('Retry %s source=%s attempt=%s', task.key, cov.source.name, attempt+1)
                    time.sleep(cfg['retry_seconds'] * 2**attempt)
            normalised = directory/f'normalised-{index}.nc'
            with xr.open_dataset(path) as raw:
                # Monthly fields can be stamped on different days (e.g. month
                # midpoint vs month start). Align their support, not the stamp.
                native_times = [str(t) for t in raw.time.values]
                extra = {k: str(raw.attrs[k]) for k in ('forecast_reference_time', 'forecast_period',
                         'analysis_time', 'history', 'source', 'title') if k in raw.attrs}
                for k in ('forecast_reference_time', 'forecast_period', 'lead_time'):
                    if k in raw.coords:
                        extra[k] = np.asarray(raw[k]).astype(str).tolist()
                raw_provenance.append({'source': cov.source.name, 'native_times': native_times, 'metadata': extra})
                raw.assign_coords(time=[np.datetime64(task.period, 'ns')]).to_netcdf(normalised, engine='h5netcdf')
            paths.append(normalised)
            names[str(normalised)] = cov.source.name
        prepared = directory/'data.nc'
        with xr.set_options(file_cache_maxsize=8):
            output, _ = preprocess_files(paths, prepared, PreprocessConfig(
                target_depths=tuple(cfg['target_depths']), bbox=task.tile, resolution=cfg['resolution']),
                source_names=names)
            try:
                # Half-open spatial ownership prevents duplicate cells on tile borders.
                x0, x1, y0, y1 = task.tile
                owned = output.sel(longitude=output.longitude[(output.longitude >= x0) &
                                   ((output.longitude < x1) | ((x1 == cfg['bbox'][1]) & (output.longitude == x1)))],
                                   latitude=output.latitude[(output.latitude >= y0) &
                                   ((output.latitude < y1) | ((y1 == cfg['bbox'][3]) & (output.latitude == y1)))])
                if not owned.sizes['longitude'] or not owned.sizes['latitude']:
                    raise ValueError('No cells in this tile; check bbox and tile_size')
                # Align monthly/daily labels explicitly, preserving native timestamps
                # and interval support in the provenance JSON below.
                owned = owned.assign_coords(time=[np.datetime64(task.period, 'ns')])
                owned = attach_time_support(owned, 'monthly' if task.mode == 'historical' else 'daily')
                quality = {name: {'valid_count': int(np.isfinite(owned[name]).sum()),
                                  'total_count': int(owned[name].size),
                                  'units': owned[name].attrs.get('units', '')} for name in ('thetao', 'o2', 'ph')}
                for name in quality:
                    quality[name]['valid_fraction'] = quality[name]['valid_count']/quality[name]['total_count']
                # All-land tiles legitimately have zero finite values. Record this,
                # never turn land/missing data into zero concentrations.
                owned.attrs.update(time_scale='monthly' if task.mode == 'historical' else 'daily',
                                   data_kind='CMEMS_MODEL_PRODUCT', sync_schema=1)
                owned.to_netcdf(directory/'owned.nc', engine='h5netcdf',
                                encoding={v: {'dtype': 'float32', 'zlib': True, 'complevel': 4} for v in owned.data_vars})
            finally:
                output.close()
        revision = root/'snapshots'/task.key/uuid4().hex
        revision.mkdir(parents=True)
        try:
            os.replace(directory/'owned.nc', revision/'data.nc')
            record = {'fingerprint': fingerprint(task, cfg), 'path': str((revision/'data.nc').relative_to(root)),
                      'sha256': file_digest(revision/'data.nc'), 'bytes': (revision/'data.nc').stat().st_size,
                      'fetched_at': now_iso(), 'mode': task.mode, 'period': task.period.isoformat(),
                      'time_start': task.period.isoformat(), 'time_end_exclusive': (task.end+timedelta(days=1)).isoformat(),
                      'tile': list(task.tile), 'raw_provenance': raw_provenance, 'quality': quality,
                      'source_updates': [s.updated_at for s in task.sources],
                      'sources': [asdict(s) for s in task.sources],
                      'forecast_note': 'Date relative to check time is not an authoritative forecast issue/analysis classification.'}
            # datetime/date values from nested dataclasses need explicit serialization.
            record = json.loads(json.dumps(record, default=str))
            atomic_json(revision/'provenance.json', record)
            return record
        except BaseException:
            shutil.rmtree(revision)
            raise


@contextmanager
def sync_lock(root: Path):
    root.mkdir(parents=True, exist_ok=True)
    with (root/'.sync.lock').open('a') as stream:
        try:
            fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError('Another data sync process is running') from None
        try:
            yield
        finally:
            fcntl.flock(stream.fileno(), fcntl.LOCK_UN)


def read_manifest(root: Path) -> dict:
    path = root/'manifest.json'
    if not path.exists():
        return {'schema': 1, 'records': {}, 'last_success_at': None}
    manifest = json.loads(path.read_text(encoding='utf-8'))
    if manifest.get('schema') != 1 or not isinstance(manifest.get('records'), dict):
        raise ValueError('Unsupported/corrupted manifest; refusing to overwrite it')
    return manifest


def prune_replaced(root: Path, previous: dict | None, replacement: dict) -> None:
    """Remove only the replaced revision after the manifest commit, not archives.

    Kept historical time slices are NEVER removed. This prunes superseded
    snapshots of the same tile/time to bound daily disk growth.
    """
    if not previous:
        return
    old = (root/previous['path']).resolve().parent
    new = (root/replacement['path']).resolve().parent
    base = (root/'snapshots').resolve()
    if old != new and old.is_relative_to(base) and (old/'provenance.json').is_file():
        shutil.rmtree(old)


def check_catalogue(cfg: dict, client: MarineClient, mode: str) -> dict[str, list[Coverage]]:
    result = {}
    for kind in ('recent', 'historical') if mode == 'all' else (mode,):
        result[kind] = []
        for item in cfg['sources'][kind]:
            source = Source(**{**item, 'variables': tuple(item['variables'])})
            for attempt in range(cfg['retries']):
                try:
                    catalogue = client.describe(source)
                    break
                except Exception:
                    if attempt + 1 == cfg['retries']:
                        raise
                    LOG.warning('Retry catalogue source=%s attempt=%s', source.name, attempt+1)
                    time.sleep(cfg['retry_seconds'] * 2**attempt)
            result[kind].append(parse_coverage(catalogue, source))
    return result


def run_sync(cfg: dict, client: MarineClient, *, execute: bool = False, mode: str = 'all',
             start: date | None = None, end: date | None = None, limit: int = 0,
             checked_at: datetime | None = None) -> dict:
    checked_at = checked_at or datetime.now(UTC)
    today = checked_at.astimezone(UTC).date()
    root = Path(cfg['data_root']).resolve()
    with sync_lock(root):
        manifest = read_manifest(root)
        status = {'schema': 1, 'checked_at': checked_at.isoformat(), 'mode': mode,
                  'status': 'checking', 'downloaded': 0, 'failed': [], 'remaining': 0,
                  'last_success_at': manifest.get('last_success_at')}
        if execute:
            atomic_json(root/'status.json', status)
        try:
            coverages = check_catalogue(cfg, client, mode)
            tasks, available = build_tasks(cfg, coverages, today, mode, start, end)
            if not tasks:
                raise ValueError('Requested interval has no common available slices')
            # Namespace prevents two different regions/depth settings from overwriting
            # each other's manifest entries when a data root is intentionally shared.
            profile = digest({k: cfg[k] for k in ('bbox', 'tile_size', 'target_depths', 'resolution')})[:16]
            def key(task):
                return profile + '/' + task.key
            pending = [t for t in tasks if needs_update(t, manifest['records'].get(key(t)), cfg, root, today, checked_at)]
            ready = {key(t) for t in tasks} - {key(t) for t in pending}
            # Fill gaps before revisions so a limited bootstrap still converges.
            pending.sort(key=lambda t: valid_record(manifest['records'].get(key(t)), root, fingerprint(t, cfg)))
            status.update(profile=profile, available=available, expected_tasks=len(tasks),
                          pending_tasks=len(pending), remaining=len(pending), status='planned',
                          download_workers=cfg.get('download_workers', 1), completed_tasks=len(ready),
                          plan=[{'key': t.key, 'tile': list(t.tile)} for t in pending[:10]],
                          candidate_latest_date=min((s.end for s in coverages.get('recent', [])), default=None),
                          note='Complete refers only to this requested window, not 1993-present. Future dates are forecasts; past dates are model products, not observations.')
            if status['candidate_latest_date']:
                status['candidate_latest_date'] = status['candidate_latest_date'].isoformat()
            if not execute:
                return status
            client.require_credentials()
            status['status'] = 'running'
            atomic_json(root/'status.json', status)
            # Workers write independent revision files; only this parent updates
            # the shared index/status, avoiding concurrent manifest overwrites.
            profile_root = root/profile
            profile_root.mkdir(exist_ok=True)
            stop = Event()
            with closing(iter_download_results(client, pending[:limit or None], cfg, profile_root, stop)) as results:
                for task, outcome in results:
                    if outcome.record is not None:
                        old = manifest['records'].get(key(task))
                        try:
                            record = outcome.record
                            record['path'] = profile + '/' + record['path']
                            manifest['records'][key(task)] = record
                            atomic_json(root/'manifest.json', manifest)
                            status['downloaded'] += 1
                            status['remaining'] -= 1
                            ready.add(key(task))
                            status['completed_tasks'] = len(ready)
                            LOG.info('Published %s', task.key)
                        except Exception as error:
                            if old is None:
                                manifest['records'].pop(key(task), None)
                            else:
                                manifest['records'][key(task)] = old
                            outcome = failed_download(error)
                            stop.set()  # Parent publication errors must halt new work.
                        else:
                            try:
                                prune_replaced(root/profile, {**old, 'path': str(Path(old['path']).relative_to(profile))} if old else None,
                                               {**record, 'path': str(Path(record['path']).relative_to(profile))})
                            except OSError:
                                # The new manifest is already committed. A cleanup
                                # failure must not roll it back to a removed version.
                                LOG.warning('Old revision cleanup deferred for %s', task.key)
                    if outcome.error_type:
                        status['failed'].append({'key': task.key, 'error_type': outcome.error_type})
                        LOG.error('Failed %s: %s; prior result retained', task.key, outcome.error_type)
                        if outcome.stop_reason:
                            stop.set()
                        if outcome.stop_reason == 'credentials':
                            status['action_required'] = 'Run copernicusmarine login to refresh the CMEMS account credentials.'
                    atomic_json(root/'status.json', status)
            status['status'] = 'error' if status['failed'] else 'partial' if status['remaining'] else 'complete'
            groups: dict[tuple[str, str], list[Task]] = {}
            for task in tasks:
                groups.setdefault((task.mode, task.period.isoformat()), []).append(task)
            status['ready_periods'] = {kind: [period for (group_kind, period), members in groups.items()
                                            if group_kind == kind and all(key(t) in ready for t in members)]
                                       for kind in coverages}
            status['ready_periods'] = {kind: sorted(periods) for kind, periods in status['ready_periods'].items()}
            status['finished_at'] = now_iso()
            if status['status'] == 'complete':
                manifest['last_success_at'] = status['finished_at']
                status['last_success_at'] = status['finished_at']
                atomic_json(root/'manifest.json', manifest)
            atomic_json(root/'status.json', status)
            return status
        except Exception as error:
            if execute:
                status.update(status='error', error_type=type(error).__name__, finished_at=now_iso())
                atomic_json(root/'status.json', status)
            raise


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', type=Path, default=Path('config/data-sync.json'))
    parser.add_argument('--data-root', type=Path, help='Override data path (recommended for server persistent storage)')
    parser.add_argument('--mode', choices=['all', 'recent', 'historical'], default='all')
    parser.add_argument('--start', type=date.fromisoformat, help='Explicit backfill start, UTC YYYY-MM-DD')
    parser.add_argument('--end', type=date.fromisoformat, help='Explicit last daily date/month to request')
    parser.add_argument('--limit', type=int, default=0, help='Maximum tile/time jobs; 0 means all planned jobs')
    parser.add_argument('--execute', action='store_true', help='Actually download; default only checks live catalogue')
    parser.add_argument('--credentials-file', type=Path)
    args = parser.parse_args()
    if args.limit < 0 or (args.start and args.end and args.start > args.end):
        parser.error('Invalid limit or reversed date range')
    logging.basicConfig(level=logging.INFO, format='%(asctime)s %(levelname)s %(message)s')
    try:
        cfg = load_config(args.config)
        if args.data_root:
            cfg['data_root'] = str(args.data_root)
        result = run_sync(cfg, MarineClient(args.credentials_file), execute=args.execute, mode=args.mode,
                          start=args.start, end=args.end, limit=args.limit)
        print(json.dumps(result, ensure_ascii=False, indent=2, default=str))
        if result['status'] == 'error':
            raise SystemExit(1)
    except Exception as error:
        LOG.error('Sync stopped (%s). Check status/configuration and CMEMS credentials; no secrets logged.', type(error).__name__)
        raise SystemExit(1) from None


if __name__ == '__main__':
    main()
