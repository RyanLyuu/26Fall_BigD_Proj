"""Measured values for final footprints; never modify event masks or IDs.

Colour intensity is the mean positive threshold excess, divided by each
participating variable's same-reference population standard deviation. It is
a descriptive display index, not an ecological synergy/damage estimate.
"""
from __future__ import annotations

import warnings
from collections import deque
from concurrent.futures import ThreadPoolExecutor

import numpy as np
import xarray as xr

MAP_VALUES_VERSION = 1
VARIABLES = ('thetao', 'o2', 'ph')
METRIC = 'mean_positive_threshold_excess_std'


def reference_std(values, minimum):
    with warnings.catch_warnings():
        warnings.simplefilter('ignore', RuntimeWarning)
        result = np.nanstd(values.astype('float64'), axis=0).astype('float32')
    result[(np.isfinite(values).sum(axis=0) < minimum) | (result <= 1e-12)] = np.nan
    return result


def intensity(values, thresholds, scales, codes):
    """Columns are thetao/o2/ph; unknown or constant reference stays unknown."""
    included = (codes[:, None] & np.array([1, 2, 4])) != 0
    valid = np.all(~included | (np.isfinite(values) & np.isfinite(thresholds)
                                & np.isfinite(scales) & (scales > 1e-12)), axis=1)
    excess = (values - thresholds) * np.array([1, -1, -1])
    normalized = np.divide(np.maximum(excess, 0), scales,
                           out=np.zeros_like(excess, dtype=float),
                           where=included & np.isfinite(scales) & (scales > 1e-12))
    result = normalized.sum(axis=1) / np.maximum(included.sum(axis=1), 1)
    result[~valid | (codes == 0)] = np.nan
    return result


def value_frames(cube, processed, thresholds, scales, out):
    for t, timestamp in enumerate(cube.time.values):
        day = np.datetime_as_string(timestamp, unit='D')
        month = int(day[5:7])
        for k, depth in enumerate(cube.depth.values):
            yy, xx = np.where(processed[t, k] > 0)
            values = np.column_stack([cube[v].values[t, k, yy, xx] for v in VARIABLES])
            refs = np.column_stack([thresholds[month][v][k, yy, xx] for v in range(3)]) if len(yy) else np.empty((0, 3))
            stds = np.column_stack([scales[month][v][k, yy, xx] for v in range(3)]) if len(yy) else np.empty((0, 3))
            scores = intensity(values, refs, stds, processed[t, k, yy, xx])
            # Vectorize conversion: Python per-scalar numpy checks are costly
            # over global daily cubes, without adding any numerical precision.
            matrix = np.column_stack((cube.longitude.values[xx], cube.latitude.values[yy],
                                      values, refs, stds, np.round(scores, 6)))
            cells = np.where(np.isfinite(matrix), matrix, None).tolist()
            yield out/'public'/f'{day}-{float(depth):g}-values-v1.json', {
                'version': MAP_VALUES_VERSION, 'metric': METRIC, 'displayRange': [0, 2],
                'time': day, 'depth': float(depth), 'cells': cells}


def publish_values(cube, processed, thresholds, scales, out):
    from .cache import public_json

    # Overlap JSON serialization and gzip (which releases the GIL). Bound the
    # queue to two frames, not the entire global daily window, on 8-GB hosts.
    pending = deque()
    with ThreadPoolExecutor(max_workers=2) as writers:
        for path, payload in value_frames(cube, processed, thresholds, scales, out):
            pending.append(writers.submit(public_json, path, payload))
            if len(pending) >= 2:
                pending.popleft().result()
        for future in pending:
            future.result()


def enrich_existing(root, out, records, reference):
    """Append versioned value files to an existing immutable event object.

    Old native/event/mask files remain byte-for-byte unchanged. Complete.json
    is the private completion marker; callers set it only after all sidecars.
    """
    from .cache import read_cube

    cube = read_cube(root, records)
    with xr.open_dataset(out/'masks.nc') as source:
        processed = source.classification.load().values
    publish_values(cube, processed, reference[0], reference[2], out)
