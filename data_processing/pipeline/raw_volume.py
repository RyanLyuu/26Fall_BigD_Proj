"""On-demand 3D view of the native exceedances *before* Ocetrac.

Tracked labels determine only the event's horizontal viewing window, over
its full lifetime and all water layers. Each tile/date raw point cloud is
shared by every event: consumers clip it to the event window and apply the
same inclusive bit test as the tracking input, not a processed label mask.
"""
from __future__ import annotations

import numpy as np
from scipy import ndimage
import xarray as xr

from ..tracking.ocetrac_tracking import is_global_longitude

RAW_VOLUME_VERSION = 1
GRID_STAGE = 'raw_threshold_exceedances'


def _event_bounds(masks, obj_name):
    from .cache import COMBINATIONS

    lon, lat = masks.longitude.values, masks.latitude.values
    periodic = is_global_longitude(lon)
    events = {}
    for name in COMBINATIONS.values():
        if name not in masks:
            continue
        labels = masks[name].values
        for label, box in enumerate(ndimage.find_objects(labels), 1):
            if box is None:
                continue
            yy, xx = box[-2:]
            west, east = sorted(map(float, (lon[xx.start], lon[xx.stop-1])))
            south, north = sorted(map(float, (lat[yy.start], lat[yy.stop-1])))
            if periodic and east-west > 180:
                # find_objects spans the entire axis when a small object
                # crosses the seam. Cut the largest unoccupied circular gap.
                used = lon[xx][np.any(labels[box] == label, axis=(0, 1, 2))]
                gaps = np.diff(used, append=used[0]+360.)
                gap = int(np.argmax(gaps))
                if gaps[gap] > gaps[-1]:
                    west, east = float(used[(gap+1) % len(used)]), float(used[gap])
            events[f'{obj_name}-{name}-{label}'] = [west, south, east, north]
        del labels
    return events


def publish_raw_volume(masks, out):
    from .cache import public_json

    dates = [str(np.datetime_as_string(value, unit='D')) for value in masks.time.values]
    depths, lat, lon = (masks[axis].values for axis in ('depth', 'latitude', 'longitude'))
    shared = {'version': RAW_VOLUME_VERSION, 'gridStage': GRID_STAGE}
    for t, day in enumerate(dates):
        # Slice lazily when enriching existing objects: only one native day
        # (all depths) is decoded, serialized and compressed at a time.
        codes = masks.raw_classification.isel(time=t).values
        known = masks.known.isel(time=t).values.astype(bool, copy=False)
        zi, yi, xi = np.where((codes > 0) & known)
        cells = list(zip(lon[xi].tolist(), lat[yi].tolist(), depths[zi].tolist(), codes[zi, yi, xi].tolist()))
        public_json(out/'public'/f'{day}-raw-volume-v1.json', {**shared, 'date': day, 'cells': cells})
    public_json(out/'public'/'raw-volume-index-v1.json', {
        **shared, 'dates': dates, 'depths': depths.tolist(), 'events': _event_bounds(masks, out.name),
    })


def enrich_raw_volume(out):
    """Append sidecars from immutable masks without retracking or redownloading."""
    with xr.open_dataset(out/'masks.nc') as masks:
        publish_raw_volume(masks, out)
