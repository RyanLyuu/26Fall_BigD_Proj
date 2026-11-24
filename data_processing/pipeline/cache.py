"""Build immutable web caches from committed CMEMS snapshots, bounded by tile.

Raw NetCDF never enters a web request. A generation points only to complete
global frames; latest.json changes atomically after all required files exist.
Tracking uses the existing Ocetrac adapter, at native grid/depth resolution.
The first deployment explicitly reports tile/window-bounded event identities:
it does NOT pretend that partition-local objects are stitched global events.
"""
from __future__ import annotations

from collections import defaultdict
from datetime import date, datetime, timezone
import fcntl
import gc
import gzip
import json
import logging
import os
from pathlib import Path
import shutil
import tempfile

import numpy as np
from scipy import ndimage
import xarray as xr

from ..acquisition.cmems_sync import (atomic_json, digest, file_digest, read_manifest,
                                      sync_lock, tiles)
from ..common.time_axis import attach_time_support
from ..tracking.ocetrac_tracking import TrackingConfig, track_anomalies
from .map_values import MAP_VALUES_VERSION, METRIC, enrich_existing, publish_values, reference_std
from .raw_volume import RAW_VOLUME_VERSION, enrich_raw_volume, publish_raw_volume
from .surface_cache import publish_surfaces

LOG = logging.getLogger(__name__)
VARIABLES = ('thetao', 'o2', 'ph')
COMBINATIONS = {1: 'thetao', 2: 'o2', 4: 'ph', 3: 'thetao_o2',
                5: 'thetao_ph', 6: 'o2_ph', 7: 'thetao_o2_ph'}
TYPES = {1: '高温事件', 2: '低氧事件', 4: '高酸度事件',
         3: '双要素复合事件', 5: '双要素复合事件', 6: '双要素复合事件', 7: '三要素复合事件'}
SCHEMA = 1
ENGINE_REVISION = 4  # map cells are processed Ocetrac footprints, never raw exceedances


def utc_now():
    return datetime.now(timezone.utc).isoformat()


def public_json(path: Path, value):
    """Compact, strict JSON; published files are readable by nginx, not writable."""
    # Native-map JSON is the largest published payload. Store it precompressed
    # only; nginx gzip_static/gunzip serves the same logical .json URL to both
    # browsers and clients that do not support compression.
    shard = path.name.endswith(('-native.json', '-values-v1.json', '-raw-volume-v1.json'))
    compressed = shard or path.name.endswith(('-surface-v1.json', '-surface-v2.json'))
    content = json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode('utf-8')
    if compressed:
        path = path.with_name(path.name+'.gz')
        # A full historical rebuild can coexist with the live generation.
        # Tighter compression here saves disk and keeps the original JSON.
        content = gzip_public(content, level=5 if shard else 3)
    public_bytes(path, content)


def gzip_public(content: bytes, *, level=3) -> bytes:
    return gzip.compress(content, compresslevel=level, mtime=0)


def public_bytes(path: Path, content: bytes):
    """Atomically place a file within the dedicated public subtree."""
    if not any(parent.name == 'public' for parent in path.parents):
        raise ValueError('Publication must stay in a dedicated public subtree')
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(dir=path.parent, prefix='.publish-')
    try:
        with os.fdopen(descriptor, 'wb') as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
            os.fchmod(stream.fileno(), 0o644)
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)
    for parent in [path.parent, *path.parent.parents]:
        # Callers provide a dedicated public subtree. Never change permissions
        # above it (especially /tmp, a workspace, or a user's home directory).
        os.chmod(parent, 0o755)
        if parent.name == 'public':
            break


def profile_id(cfg):
    return digest({k: cfg[k] for k in ('bbox', 'tile_size', 'target_depths', 'resolution')})[:16]


def safe_file(root: Path, record):
    path = (root / record['path']).resolve()
    if not path.is_relative_to(root.resolve()) or not path.is_file():
        raise ValueError('Manifest references an absent/out-of-root snapshot')
    return path


def read_cube(root: Path, records: list[dict], verify=True):
    arrays = []
    for record in records:
        path = safe_file(root, record)
        if verify and file_digest(path) != record['sha256']:
            raise ValueError('Snapshot checksum mismatch; previous web cache retained')
        with xr.open_dataset(path) as source:
            # Some CMEMS slices include both -180 and +180. The canonical
            # half-open longitude domain owns that meridian at -180 only.
            # Keep raw snapshots intact; do not count the duplicate eastern
            # endpoint as another ocean cell in detection/cache statistics.
            source = source.sel(longitude=source.longitude[source.longitude < 180])
            arrays.append(source[list(VARIABLES)].load().astype('float32'))
    cube = xr.concat(arrays, dim='time', coords='minimal', compat='override').sortby('time')
    if np.unique(cube.time.values).size != cube.time.size:
        raise ValueError('Duplicate analysis time slices')
    for v in VARIABLES:
        if tuple(cube[v].dims) != ('time', 'depth', 'latitude', 'longitude'):
            cube[v] = cube[v].transpose('time', 'depth', 'latitude', 'longitude')
    return cube


def finite_quantile(values, quantile, minimum):
    """Vectorized numpy linear nanquantile on the time axis.

    numpy.nanquantile iterates hundreds of thousands of short columns in
    Python for this shape. Sorting once and gathering each finite column's
    adjacent order statistics is mathematically the same linear estimator.
    """
    valid = np.isfinite(values)
    count = valid.sum(axis=0)
    ordered = np.sort(np.where(valid, values, np.nan), axis=0)
    position = np.maximum(count-1, 0)*quantile
    lower, upper = np.floor(position).astype(int), np.ceil(position).astype(int)
    a = np.take_along_axis(ordered, lower[None], axis=0)[0].astype('float64')
    b = np.take_along_axis(ordered, upper[None], axis=0)[0].astype('float64')
    fraction = position-lower
    difference = b-a
    # Match numpy's numerically stable _lerp branch at >= 0.5 as well.
    result = np.where(fraction >= .5, b-difference*(1-fraction), a+difference*fraction).astype('float32')
    result[count < minimum] = np.nan
    return result


def reference_thresholds(root, records, cfg, mode, pipeline, today):
    """Historical: fixed, same-month baseline. Recent: provisional same-month
    available-window reference, excluding future dates. No monthly->daily fill.
    Unknown/insufficient samples remain NaN, never normal/zero.
    """
    if mode == 'historical':
        lo, hi = pipeline['historical_baseline']
        records = [r for r in records if lo <= r['period'] <= hi]
        minimum = pipeline['historical_min_samples_per_month']
    else:
        records = [r for r in records if r['period'] <= today]
        minimum = pipeline['recent_min_samples_per_month']
    result, counts, scales = {}, {}, {}
    for month in range(1, 13):
        selected = [r for r in records if int(r['period'][5:7]) == month]
        counts[str(month)] = len(selected)
        if len(selected) < minimum:
            continue
        baseline = read_cube(root, selected)
        thresholds, deviations = [], []
        for variable in VARIABLES:
            values = baseline[variable].values
            thresholds.append(finite_quantile(values, .9 if variable == 'thetao' else .1, minimum))
            deviations.append(reference_std(values, minimum))
        result[month] = thresholds
        scales[month] = deviations
        del baseline
    return result, counts, scales


def classify(cube, thresholds):
    shape = cube.thetao.shape
    code = np.zeros(shape, dtype=np.uint8)
    known = np.ones(shape, dtype=bool)
    threshold_cube = np.full((3, *shape), np.nan, dtype='float32')
    for t, timestamp in enumerate(cube.time.values):
        month = int(np.datetime_as_string(timestamp, unit='M')[5:7])
        refs = thresholds.get(month)
        if refs is None:
            known[t] = False
            continue
        for v, name in enumerate(VARIABLES):
            data = cube[name].values[t]
            threshold_cube[v, t] = refs[v]
            valid = np.isfinite(data) & np.isfinite(refs[v])
            known[t] &= valid
            extreme = data > refs[v] if name == 'thetao' else data < refs[v]
            code[t] |= np.where(valid & extreme, 1 << v, 0).astype('uint8')
    # Missing ANY element makes compound classification unknown.
    code[~known] = 0
    return code, known, threshold_cube


def number(value, digits=3):
    return round(float(value), digits) if np.isfinite(value) else None


def event_catalogue(cube, codes, known, thresholds, cfg, mode, prefix, refs):
    """Morphologically clean, area-filter and track each inclusive combination.
    Every retained object gets an ID, catalogue entry and detail payload.
    Profiles/time curves are actual values at a representative occupied voxel,
    not a synthetic curve or an interpolated monthly->daily series.
    """
    z, lat, lon = (cube[c].values for c in ('depth', 'latitude', 'longitude'))
    dy = abs(float(np.median(np.diff(lat))))
    dx = abs(float(np.median(np.diff(lon))))
    area = (6371.0088**2 * np.deg2rad(dx) *
            (np.sin(np.deg2rad(np.minimum(90, lat+dy/2))) -
             np.sin(np.deg2rad(np.maximum(-90, lat-dy/2)))))[:, None]
    catalogue, lookup, saved = {}, {}, {}
    support = attach_time_support(cube, 'monthly' if mode == 'historical' else 'daily')
    for combination, name in COMBINATIONS.items():
        mask = ((codes & combination) == combination) & known
        if not mask.any():
            continue
        LOG.info('Tracking %s %s', prefix, name)
        track = track_anomalies(xr.DataArray(mask, dims=cube.thetao.dims, coords=cube.thetao.coords),
                                support, TrackingConfig(min_object_cells=cfg['minimum_object_cells'], backend='sparse',
                                    morphology_radius=cfg['morphology_radius'],
                                    min_horizontal_cells=cfg['minimum_horizontal_cells'],
                                    horizontal_area_quantile=cfg['horizontal_area_quantile']),
                                valid_mask=xr.DataArray(known, dims=cube.thetao.dims, coords=cube.thetao.coords))
        labels = track.labels.astype('int32')
        saved[name] = (cube.thetao.dims, labels)
        counts = np.bincount(labels.ravel())
        ids = np.flatnonzero(counts[1:]) + 1
        boxes = ndimage.find_objects(labels)
        lookup[combination] = {}
        for label in ids:
            if not counts[label] or boxes[label-1] is None:
                continue
            sl = boxes[label-1]
            active = labels[sl] == label
            ti, zi, yi, xi = np.where(active)
            ti, zi, yi, xi = (a+s.start for a, s in zip((ti, zi, yi, xi), sl))
            # A real occupied location (largest voxel excess in the first variable).
            variable_index = next(i for i in range(3) if combination & (1 << i))
            variable = VARIABLES[variable_index]
            values = cube[variable].values[ti, zi, yi, xi]
            reference = thresholds[variable_index, ti, zi, yi, xi]
            excess = values-reference if variable == 'thetao' else reference-values
            representative = int(np.argmax(excess))
            rz, ry, rx = (int(a[representative]) for a in (zi, yi, xi))
            event_id = f'{prefix}-{name}-{int(label)}'
            lookup[combination][int(label)] = event_id
            dates = [np.datetime_as_string(t, unit='D') for t in cube.time.values]
            first, last = dates[int(ti.min())], dates[int(ti.max())]
            end_date = str(support.time_end.values[int(ti.max())].astype('datetime64[D]') - np.timedelta64(1, 'D'))
            max_area = max(float((active[t].any(axis=0)*area[sl[2]]).sum()) for t in range(active.shape[0]))
            metrics = {}
            for variable in VARIABLES:
                vals = cube[variable].values[ti, zi, yi, xi]
                metrics[variable] = {'maximum': number(np.nanmax(vals)), 'minimum': number(np.nanmin(vals))}
            variables = [v for i, v in enumerate(VARIABLES) if combination & (1 << i)]
            event = {
                'eventId': event_id, 'variables': variables, 'type': TYPES[combination],
                'startTime': first, 'endTime': end_date,
                'durationDays': int((np.datetime64(end_date)-np.datetime64(first))/np.timedelta64(1, 'D'))+1,
                'durationSteps': int(np.unique(ti).size), 'timeScale': 'monthly' if mode == 'historical' else 'daily',
                'depthRange': [number(z[zi.min()]), number(z[zi.max()])],
                'areaKm2': number(max_area, 1), 'temperaturePeak': metrics['thetao']['maximum'],
                'oxygenMinimum': metrics['o2']['minimum'], 'phMinimum': metrics['ph']['minimum'],
                'dataSources': ['GLORYS12', 'CMEMS多年BGC'] if mode == 'historical' else ['CMEMS全球物理分析预报', 'CMEMS分析预报BGC'],
                'confidence': '探索性短窗参考，非长期气候极端' if mode == 'recent' else '固定基准期；仍需完整性验证',
                'coordinates': [number(lon[rx]), number(lat[ry])],
                'summary': f'{first} 至 {end_date} 识别为{TYPES[combination]}；基于真实 CMEMS 模式数据和同尺度参考阈值。对象仅在当前空间分片及时间窗口内追踪，不能视为完整全球事件。',
                'representativeDepth': number(z[rz]), 'referenceSamples': refs,
                'gridStage': 'ocetrac_processed_events',
                'rawExceedanceVoxels': int(mask[ti, zi, yi, xi].sum()),
                'morphologyAddedVoxels': int((~mask[ti, zi, yi, xi]).sum()),
                'tracking': track.metadata,
                'timeline': [{
                    'date': d, **{key: number(cube[v].values[t, rz, ry, rx]) for key, v in zip(('temperature', 'oxygen', 'ph'), VARIABLES)},
                    'thresholds': [number(thresholds[i, t, rz, ry, rx]) for i in range(3)]
                } for t, d in enumerate(dates)],
                'profiles': {d: [{
                    'depth': number(depth), **{key: number(cube[v].values[t, k, ry, rx]) for key, v in zip(('temperature', 'oxygen', 'ph'), VARIABLES)}
                } for k, depth in enumerate(z)] for t, d in enumerate(dates)},
            }
            catalogue[event_id] = event
        del track
    return catalogue, lookup, saved


def processed_classification(raw, known, label_vars):
    """Only real retained label fields can produce a map category.

    Compound footprints have priority over singles. Equal-order overlaps use
    deterministic category priority, preferring the raw category when possible.
    Never OR independently cleaned singles into an untracked compound event.
    """
    result = np.zeros(raw.shape, dtype='uint8')
    rank = np.zeros(raw.shape, dtype='uint8')
    for code, name in COMBINATIONS.items():
        if name not in label_vars:
            continue
        active = (label_vars[name][1] > 0) & known
        score = int(code).bit_count()
        use = active & ((rank < score) | ((rank == score) & (raw == code)))
        result[use] = code
        rank[use] = score
    return result


def compact_cells(codes, known, lat, lon, event_labels, lookups):
    """Native cells from final labels, with mandatory resolvable event IDs."""
    yy, xx = np.where((codes > 0) & known)
    if not len(yy):
        return []
    memberships = {}
    for code, mapping in lookups.items():
        labels = event_labels.get(COMBINATIONS[code])
        if labels is None:
            continue
        indexed = np.full(int(labels.max(initial=0))+1, None, dtype=object)
        for label, event in mapping.items():
            if label < len(indexed):
                indexed[label] = event
        memberships[code] = indexed[labels[yy, xx]]
    cells = []
    for i, (x, y, code) in enumerate(zip(lon[xx].tolist(), lat[yy].tolist(), codes[yy, xx].tolist())):
        primary = memberships[code][i] if code in memberships else None
        if primary is None:
            raise ValueError('Processed map cell lacks a retained Ocetrac event/detail ID')
        # Keep inclusive single/compound memberships, even when only the
        # highest-order category is coloured. Selection outlines the full event.
        ids = [primary, *[values[i] for key, values in memberships.items() if key != code and values[i] is not None]]
        cells.append([float(x), float(y), code, ids, 1])
    return cells


def process_window(root, out, records, baseline_records, cfg, mode, token, pipeline, today, reference=None):
    cube = read_cube(root, records)
    thresholds, counts, scales = reference if reference is not None else reference_thresholds(root, baseline_records, cfg, mode, pipeline, today)
    codes, known, threshold_cube = classify(cube, thresholds)
    events, lookup, label_vars = event_catalogue(cube, codes, known, threshold_cube, pipeline, mode, token, counts)
    processed = processed_classification(codes, known, label_vars)
    out.mkdir(parents=True, exist_ok=True)
    os.chmod(out, 0o755)
    os.chmod(out.parent, 0o755)
    # Raw threshold evidence and morphology-adjusted event footprints are
    # different scientific products. Keep both, never overwrite raw snapshots.
    mask_cache = xr.Dataset({'raw_classification': (cube.thetao.dims, codes),
                             'classification': (cube.thetao.dims, processed),
                             'known': (cube.thetao.dims, known), **label_vars}, coords=cube.coords)
    mask_cache.attrs.update(engine_revision=ENGINE_REVISION, grid_stage='ocetrac_processed_events',
        morphology_radius=pipeline['morphology_radius'], minimum_horizontal_cells=pipeline['minimum_horizontal_cells'],
        horizontal_area_quantile=pipeline['horizontal_area_quantile'])
    mask_cache.to_netcdf(out/'masks.nc', engine='h5netcdf', encoding={v: {'zlib': True, 'complevel': 2} for v in mask_cache.data_vars})
    publish_raw_volume(mask_cache, out)
    catalogue = []
    for event_id, event in events.items():
        public_json(out/'public'/f'{event_id}.json', event)
        catalogue.append({key: value for key, value in event.items() if key not in ('timeline', 'profiles', 'tracking', 'referenceSamples')})
    public_json(out/'public'/'events.json', catalogue)
    frames = []
    lat, lon = cube.latitude.values, cube.longitude.values
    for t, timestamp in enumerate(cube.time.values):
        day = np.datetime_as_string(timestamp, unit='D')
        for k, depth in enumerate(cube.depth.values):
            name = f'{day}-{float(depth):g}'
            layers = {key: value[1][t, k] for key, value in label_vars.items()}
            native = compact_cells(processed[t, k], known[t, k], lat, lon, layers, lookup)
            meta = {'time': day, 'depth': float(depth), 'knownCells': int(known[t, k].sum()),
                    'finiteCells': int(np.isfinite(cube.thetao.values[t, k]).sum()),
                    'anomalyCells': len(native), 'rawAnomalyCells': int(((codes[t, k] > 0) & known[t, k]).sum()),
                    'gridStage': 'ocetrac_processed_events', 'forecast': mode == 'recent' and day > today}
            public_json(out/'public'/f'{name}-native.json', {'cells': native, **meta})
            frames.append({'date': day, 'depth': float(depth), 'name': name, **meta})
    publish_values(cube, processed, thresholds, scales, out)
    return {'schema': SCHEMA, 'mapValuesVersion': MAP_VALUES_VERSION, 'rawVolumeVersion': RAW_VOLUME_VERSION,
            'frames': frames, 'referenceSamples': counts,
            'events': len(events), 'warnings': ['Spatial tile/window tracking; no global identity stitching.',
            'Recent reference is an available-window same-month percentile, NOT a climatological baseline.']}


def build_cache(cfg, pipeline):
    root, cache = Path(cfg['data_root']).resolve(), Path(pipeline['cache_root']).resolve()
    cache.mkdir(parents=True, exist_ok=True)
    os.chmod(cache, 0o755)
    with (cache/'.pipeline.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        # Prevent revisions being pruned while a dataset is being read.
        with sync_lock(root):
            return _build_cache(root, cache, cfg, pipeline)


def _build_cache(root, cache, cfg, pipeline):
    status_path = cache/'status.json'
    status = {'status': 'processing', 'startedAt': utc_now(), 'completedGroups': 0}
    atomic_json(status_path, status)
    try:
        manifest = read_manifest(root)
        profile = profile_id(cfg)
        today = datetime.now(timezone.utc).date().isoformat()
        expected_tiles = dict(tiles(cfg))
        groups = defaultdict(list)
        period_tiles = defaultdict(set)
        for key, record in manifest['records'].items():
            if not key.startswith(profile+'/'):
                continue
            _, mode, period, tile = key.split('/')
            groups[(mode, tile)].append(record)
            period_tiles[(mode, period)].add(tile)
        complete = {key for key, members in period_tiles.items() if members == set(expected_tiles)}
        if not complete:
            raise ValueError('No complete global period; existing cache retained')
        status['totalGroups'] = sum(
            len({r['period'][:4] for r in records if (mode,r['period']) in complete}) if mode == 'historical'
            else int(any((mode,r['period']) in complete for r in records))
            for (mode,_), records in groups.items())
        def publish_progress():
            public_json(cache/'public'/'status.json', {
                **status, 'status':'running', 'phase':'processing',
                'hasPublished':(cache/'public'/'latest.json').exists()})
        publish_progress()
        frames = defaultdict(list)
        objects_used = set()
        for (mode, tile), records in sorted(groups.items()):
            reference = None
            records = sorted([r for r in records if (mode, r['period']) in complete], key=lambda r: r['period'])
            if mode == 'recent':
                records = records[-pipeline['recent_max_slices']:]
            if not records:
                continue
            baseline_records = records
            if mode == 'historical':
                years = defaultdict(list)
                for record in records:
                    years[record['period'][:4]].append(record)
                windows = list(years.values())
                lo, hi = pipeline['historical_baseline']
                refs = [r for r in records if lo <= r['period'] <= hi]
                month_counts = {m: sum(int(r['period'][5:7]) == m for r in refs) for m in range(1, 13)}
                reference_key = [r['sha256'] for r in refs if month_counts[int(r['period'][5:7])] >= pipeline['historical_min_samples_per_month']]
            else:
                windows = [records]
                reference_key = [r['sha256'] for r in records]
            for window in windows:
                signature = digest({'schema': SCHEMA, 'engineRevision': ENGINE_REVISION, 'settings': pipeline, 'mode': mode, 'tile': tile,
                                    'inputs': [r['sha256'] for r in window],
                                    'baseline': reference_key, 'today': today if mode == 'recent' else None})[:24]
                obj = cache/'objects'/signature
                metadata_path = obj/'complete.json'
                if not metadata_path.exists():
                    if shutil.disk_usage(cache).free < pipeline['cache_reserve_gb']*1e9:
                        raise OSError('Cache disk reserve reached')
                    # A failed object is never indexed. Re-run replaces only this
                    # unpublished object directory, not a visible generation.
                    if obj.exists():
                        shutil.rmtree(obj)
                    LOG.info('Processing %s %s %s (%s slices)', mode, tile, signature, len(window))
                    if reference is None:
                        reference = reference_thresholds(root, baseline_records, cfg, mode, pipeline, today)
                    metadata = process_window(root, obj, window, baseline_records, cfg, mode, signature, pipeline, today, reference)
                    atomic_json(metadata_path, metadata)
                    os.chmod(metadata_path, 0o644)
                    gc.collect()
                metadata = json.loads(metadata_path.read_text())
                if metadata.get('mapValuesVersion') != MAP_VALUES_VERSION:
                    LOG.info('Adding measured map values %s %s %s (event masks unchanged)', mode, tile, signature)
                    if reference is None:
                        reference = reference_thresholds(root, baseline_records, cfg, mode, pipeline, today)
                    enrich_existing(root, obj, window, reference)
                    metadata['mapValuesVersion'] = MAP_VALUES_VERSION
                    atomic_json(metadata_path, metadata)
                    gc.collect()
                if metadata.get('rawVolumeVersion') != RAW_VOLUME_VERSION:
                    LOG.info('Publishing pre-Ocetrac volume %s %s %s from saved masks', mode, tile, signature)
                    if shutil.disk_usage(cache).free < pipeline['cache_reserve_gb']*1e9:
                        raise OSError('Cache disk reserve reached')
                    enrich_raw_volume(obj)
                    metadata['rawVolumeVersion'] = RAW_VOLUME_VERSION
                    atomic_json(metadata_path, metadata)
                objects_used.add(signature)
                for frame in metadata['frames']:
                    frames[(mode, frame['date'], frame['depth'])].append({
                        'tile': tile, 'bounds': list(expected_tiles[tile]), 'object': signature, **frame})
                status['completedGroups'] += 1
                atomic_json(status_path, status)
                publish_progress()
            del reference
        periods = []
        for (mode, day, depth), members in sorted(frames.items()):
            if {m['tile'] for m in members} != set(expected_tiles):
                continue
            periods.append({'mode': mode, 'date': day, 'depth': depth,
                            'knownCells': sum(m['knownCells'] for m in members),
                            'anomalyCells': sum(m['anomalyCells'] for m in members),
                            'forecast': any(m['forecast'] for m in members),
                            'tiles': [{key:m[key] for key in ('tile','bounds','object','name','anomalyCells')} for m in members]})
        publish_surfaces(cache, periods, pipeline['cache_reserve_gb']*1e9, require_binary=True)
        index = {'schema': SCHEMA, 'generatedAt': utc_now(), 'source': 'CMEMS_MODEL_PRODUCT',
                 'nativeResolution': cfg['resolution'], 'engineRevision': ENGINE_REVISION,
                 'gridStage': 'ocetrac_processed_events',
                 'mapValuesVersion': MAP_VALUES_VERSION,
                 'rawVolumeVersion': RAW_VOLUME_VERSION,
                 'mapIntensity': {'metric': METRIC, 'displayRange': [0, 2],
                     'reference': 'same samples/month/grid/depth as detection thresholds',
                     'formula': 'mean(max(directional(value-threshold),0)/reference_std) over displayed event variables',
                     'zeroVariance': 'unavailable, not zero', 'ecologicalMeaning': False},
                 'processing': {'morphology': 'close-open', 'radiusCells': pipeline['morphology_radius'],
                     'horizontalMinimumCells': pipeline['minimum_horizontal_cells'],
                     'horizontalAreaQuantile': pipeline['horizontal_area_quantile']},
                 'depths': cfg['target_depths'], 'frames': periods,
                 'thresholds': {'historical': {'method': 'same-month p90(thetao), p10(o2/ph)',
                     'baseline': pipeline['historical_baseline'], 'minimumSamples': pipeline['historical_min_samples_per_month']},
                     'recent': {'method': 'available-window same-month p90(thetao), p10(o2/ph)',
                     'minimumSamples': pipeline['recent_min_samples_per_month'], 'provisional': True, 'futureExcluded': True}},
                 'limitations': ['近期为短窗探索性异常，不是长期气候基准下的极端事件。',
                     '对象编号限于空间分片和时间窗口，尚未跨分片拼接为完整全球事件。',
                     '地图仅含形态学处理、水平面积筛选和追踪后保留的事件格点，每个显示格点都有事件编号。',
                     '闭运算可能补入未超阈值的有效海水格点；原始异常分类与处理后事件足迹分开保存，陆地/缺测不填补。',
                     '水平面积分位数在各空间分片内按深度汇总时间样本；不是全球统一物理面积阈值。',
                     '地图深浅表示参与要素的平均正向标准化超阈强度（参考期标准差单位），不是覆盖占比或生态协同损害；≥2 使用最深色，零方差显示为数值不可用。',
                     '月、日保持原始时间单位；历史与近期产品之间若有空缺，不补造数据。'],
                 'objects': sorted(objects_used)}
        # Fingerprint excludes build timestamps; unchanged input avoids frontend churn.
        revision = digest({'perTileCounts': 1, 'objects': index['objects'], 'mapValuesVersion': MAP_VALUES_VERSION,
                           'rawVolumeVersion': RAW_VOLUME_VERSION,
                           'periods': [(f['mode'], f['date'], f['depth'], f.get('surface'), f.get('surfaceMap'),
                                        f.get('surfaceCore')) for f in periods]})[:24]
        index['revision'] = revision
        public = cache/'public'
        generation = public/'generations'/f'{revision}.json'
        if not generation.exists():
            public_json(generation, index)
        else:
            index['generatedAt'] = json.loads(generation.read_text())['generatedAt']
        public_json(public/'latest.json', {'schema': SCHEMA, 'revision': revision,
                                        'index': f'generations/{revision}.json', 'generatedAt': index['generatedAt']})
        status.update(status='complete', finishedAt=utc_now(), revision=revision, frames=len(periods))
        atomic_json(status_path, status)
        cleanup_cache(cache, pipeline['retain_generations'])
        return status
    except Exception as error:
        status.update(status='error', errorType=type(error).__name__, finishedAt=utc_now())
        atomic_json(status_path, status)
        raise


def cleanup_cache(cache, keep):
    """Only unreferenced immutable cache objects are removed, never raw CMEMS.
    Retain old generations for >=24h to protect clients holding an older index.
    """
    import time
    public = cache/'public'
    pointer = public/'latest.json'
    current = public/json.loads(pointer.read_text())['index'] if pointer.is_file() else None
    generations = sorted((public/'generations').glob('*.json'), key=lambda p: p.stat().st_mtime, reverse=True)
    retained = [p for i, p in enumerate(generations)
                if p == current or i < keep or time.time()-p.stat().st_mtime < 86400]
    live, legacy_surfaces, binary_surfaces = set(), set(), set()
    for path in retained:
        index = json.loads(path.read_text())
        live.update(index['objects'])
        legacy_surfaces.update(f["surface"]+'-surface-v1.json.gz' for f in index['frames'] if f.get('surface'))
        legacy_surfaces.update(f["surfaceMap"]+'-surface-v2.json.gz' for f in index['frames'] if f.get('surfaceMap'))
        binary_surfaces.update(f['surfaceCore'] for f in index['frames'] if f.get('surfaceCore'))
    for path in generations:
        if path not in retained:
            path.unlink()
    for obj in (cache/'objects').iterdir():
        if obj.is_dir() and obj.name not in live and time.time()-obj.stat().st_mtime > 86400:
            shutil.rmtree(obj)
    surface_dir = public/'surface'
    for path in surface_dir.glob('*-surface-v[12].json.gz'):
        if path.name not in legacy_surfaces and time.time()-path.stat().st_mtime > 86400:
            path.unlink()
    for path in surface_dir.glob('*-surface-v3*.bin.gz'):
        if path.name.partition('-surface-v3')[0] not in binary_surfaces and time.time()-path.stat().st_mtime > 86400:
            path.unlink()
