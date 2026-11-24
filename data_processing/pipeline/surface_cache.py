"""Preassemble the shallowest published map without shipping hover measurements."""
from functools import lru_cache
import gzip
import json
import logging
import os
import shutil
import zlib

from ..acquisition.cmems_sync import digest
from .surface_binary import encode_surface_v3, surface_core_factors

LOG = logging.getLogger(__name__)


def encode_map_rows(cells):
    longitudes, latitudes, memberships, rows = {}, {}, {}, []
    for (lon, lat, code, ids, fraction), values in cells:
        if lon != values[0] or lat != values[1]:
            raise ValueError('Surface sources disagree on their grid coordinates')
        x = longitudes.setdefault(lon, len(longitudes))
        y = latitudes.setdefault(lat, len(latitudes))
        member = memberships.setdefault(tuple(ids), len(memberships))
        row = [x, y, code, member, fraction, values[11]]
        # Single-membership cells cannot change their displayed combination.
        # For the others retain the same per-factor scores used by the browser.
        if len(ids) > 1:
            for i, scale in enumerate(values[8:11]):
                value, threshold = values[i+2], values[i+5]
                excess = value - threshold if i == 0 else threshold - value
                row.append(None if scale is None else max(excess, 0) / scale)
        rows.append(row)
    return {'longitudes': list(longitudes), 'latitudes': list(latitudes),
            'memberships': list(memberships), 'rows': rows}


def binary_path(directory, key, factor=None):
    suffix = f'-{factor}' if factor else ''
    return directory/f'{key}-surface-v3{suffix}.bin'


def compressed_path(path):
    return path.with_name(path.name+'.gz')


def complete_binary(directory, key):
    core = compressed_path(binary_path(directory, key))
    if not core.is_file():
        return False
    try:
        # Files are individually atomic. Read only the core header to tell
        # which independently compressed columns must have been published.
        with gzip.open(core, 'rb') as stream:
            factors = surface_core_factors(stream)
        return all(compressed_path(binary_path(directory, key, name)).is_file() for name in factors)
    except (OSError, EOFError, ValueError, zlib.error):
        return False


def publish_surfaces(cache, frames, reserve_bytes, *, require_binary=False):
    from .cache import gzip_public, public_bytes

    directory = cache/'public'/'surface'
    by_day = {}
    for frame in frames:
        day = (frame['mode'], frame['date'])
        if day not in by_day or frame['depth'] < by_day[day]['depth']:
            by_day[day] = frame

    @lru_cache(maxsize=48)
    def catalogue(obj):
        events = json.loads((cache/'objects'/obj/'public'/'events.json').read_text())
        return [{**event, 'detailUrl': f"/api/analysis-objects/{obj}/{event['eventId']}.json"} for event in events]

    # Spend available disk on the most recent dates first.
    total = sum(bool(frame['anomalyCells']) for frame in by_day.values())
    completed = 0
    for mode, day in sorted(by_day, reverse=True):
        frame = by_day[mode, day]
        for field in ('surface', 'surfaceMap', 'surfaceCore'):
            frame.pop(field, None)
        if not frame['anomalyCells']:
            continue
        depth = frame['depth']
        tiles = [t for t in frame['tiles'] if t['anomalyCells']]
        source = {'mode': mode, 'day': day, 'depth': depth, 'tiles': [(t['object'], t['name']) for t in tiles]}
        if not require_binary:
            for version, field in ((1, 'surface'), (2, 'surfaceMap')):
                legacy_key = digest({'version': version, **source})[:24]
                if (directory/f'{legacy_key}-surface-v{version}.json.gz').is_file():
                    frame[field] = legacy_key

        key = digest({'version': 3, **source})[:24]
        if not complete_binary(directory, key):
            if shutil.disk_usage(cache).free < reserve_bytes:
                if require_binary:
                    raise OSError(f'Cache disk reserve reached before binary surface {mode} {day}')
                continue

            def source_cells():
                for obj, name in source['tiles']:
                    base = cache/'objects'/obj/'public'
                    with gzip.open(base/f'{name}-native.json.gz', 'rb') as stream:
                        native = json.load(stream)
                    with gzip.open(base/f'{name}-values-v1.json.gz', 'rb') as stream:
                        measured = json.load(stream)
                    if any((payload['time'], payload['depth']) != (day, depth) for payload in (native, measured)):
                        raise ValueError('Surface sources belong to another date or depth')
                    yield from zip(native['cells'], measured['cells'], strict=True)

            data = encode_map_rows(source_cells())
            if len(data['rows']) != frame['anomalyCells']:
                raise ValueError('Surface cell count differs from the published frame')
            events = [e for obj in dict.fromkeys(t['object'] for t in tiles) for e in catalogue(obj)
                      if e['startTime'] <= day <= e['endTime'] and e['depthRange'][0] <= depth <= e['depthRange'][1]]
            payload = {'version': 2, 'mode': mode, 'date': day, 'depth': depth, **data, 'events': events}
            try:
                core, factors = encode_surface_v3(payload, key)
            except ValueError as error:
                if require_binary:
                    raise ValueError(f'Invalid binary surface {mode} {day} at {depth} m') from error
                # This package is optional; the published native map is still
                # available when an older frame cannot use the binary layout.
                LOG.warning('Skipping binary surface %s %s at %s m: %s', mode, day, depth, error)
                continue
            resources = [(name, gzip_public(content)) for name, content in factors.items()]
            resources.append((None, gzip_public(core)))
            del core, factors, payload, data
            # Reserve the compressed allocation plus space for file and directory metadata.
            block = os.statvfs(cache).f_frsize or 4096
            required = block + sum(((len(content)+block-1)//block + 1)*block for _, content in resources)
            if shutil.disk_usage(cache).free - required < reserve_bytes:
                if require_binary:
                    raise OSError(f'Cache disk reserve reached publishing binary surface {mode} {day}')
                continue
            # Publish the core last, then expose its key through the index.
            for name, content in resources:
                public_bytes(compressed_path(binary_path(directory, key, name)), content)
        frame['surfaceCore'] = key
        completed += 1
        if require_binary and (completed % 20 == 0 or completed == total):
            LOG.info('Binary surface maps ready: %s/%s', completed, total)
