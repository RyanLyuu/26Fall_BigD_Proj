"""Read-only audit of published map cells against private final Ocetrac labels.

python -m data_processing.pipeline.validate --cache-root ... --date YYYY-MM-DD --depth 20
"""
from __future__ import annotations

import argparse
from datetime import date
import gzip
import json
from pathlib import Path

import numpy as np
import xarray as xr

from .cache import COMBINATIONS
from .map_values import intensity


def read_json(path):
    data = path.read_bytes() if path.exists() else gzip.decompress(path.with_suffix('.json.gz').read_bytes())
    return json.loads(data)


def validate_frame(root: Path, day: str, depth: float, mode='recent'):
    latest = read_json(root/'public/latest.json')
    index = read_json(root/'public'/latest['index'])
    if index.get('gridStage') != 'ocetrac_processed_events':
        raise ValueError('Published generation is not processed Ocetrac events')
    frame = next(f for f in index['frames'] if f['mode'] == mode and f['date'] == day and f['depth'] == depth)
    totals = {'rawAnomalyCells': 0, 'eventCells': 0, 'removedRawCells': 0,
              'morphologyAddedCells': 0, 'eventMembershipsChecked': 0, 'valueCellsChecked': 0, 'tiles': 0}
    for tile in frame['tiles']:
        obj = root/'objects'/tile['object']
        payload = read_json(obj/'public'/f'{tile["name"]}-native.json')
        if payload.get('gridStage') != 'ocetrac_processed_events':
            raise ValueError('Mixed raw/processed map generation')
        catalogue = {e['eventId']: e for e in read_json(obj/'public/events.json')}
        with xr.open_dataset(obj/'masks.nc') as source:
            cut = source.sel(time=np.datetime64(day), depth=depth).load()
        known = cut.known.values.astype(bool)
        raw, processed = cut.raw_classification.values, cut.classification.values
        expected = (processed > 0) & known
        if np.any((processed > 0) & ~known) or len(payload['cells']) != int(expected.sum()):
            raise ValueError('Map cells do not equal valid final event footprint')
        cells = payload['cells']
        longitudes = np.array([c[0] for c in cells])
        latitudes = np.array([c[1] for c in cells])
        xs, ys = np.searchsorted(cut.longitude.values, longitudes), np.searchsorted(cut.latitude.values, latitudes)
        if (np.any(xs >= cut.longitude.size) or np.any(ys >= cut.latitude.size)
                or not np.array_equal(cut.longitude.values[xs], longitudes)
                or not np.array_equal(cut.latitude.values[ys], latitudes)):
            raise ValueError('Map coordinates are not native cell centres')
        if len(np.unique(ys*cut.longitude.size+xs)) != len(cells):
            raise ValueError('Duplicate map cell')
        if cells and (not known[ys,xs].all() or not np.array_equal(processed[ys,xs],[c[2] for c in cells])):
            raise ValueError('Map category/validity disagrees with masks.nc')
        if index.get('mapValuesVersion') == 1:
            data=read_json(obj/'public'/f'{tile["name"]}-values-v1.json')
            if (data.get('version') != 1 or data.get('metric') != 'mean_positive_threshold_excess_std'
                    or data.get('time') != day or data.get('depth') != depth or len(data['cells']) != len(cells)):
                raise ValueError('Measured values do not match final map cells')
            values=np.array(data['cells'],dtype=float).reshape((-1,12))
            if not np.isfinite(values[:,:8]).all():
                raise ValueError('Measured values/thresholds are not finite')
            if not np.array_equal(values[:,:2],np.column_stack([longitudes,latitudes])):
                raise ValueError('Measured values are not aligned with native cells')
            expected_scores=intensity(values[:,2:5],values[:,5:8],values[:,8:11],np.array([c[2] for c in cells],dtype=int))
            if not np.allclose(expected_scores,values[:,11],atol=1e-6,rtol=1e-6,equal_nan=True):
                raise ValueError('Colour intensity does not match measured threshold excess')
            totals['valueCellsChecked'] += len(cells)
        resolved = {}
        labels = {name: cut[name].values for name in COMBINATIONS.values() if name in cut}
        for y, x, (_, _, code, ids, _) in zip(ys, xs, cells):
            if not ids:
                raise ValueError('Map cell has no event ID')
            for n, event_id in enumerate(ids):
                if event_id not in resolved:
                    prefix, combination, label = event_id.rsplit('-', 2)
                    if (prefix != tile['object'] or combination not in labels or event_id not in catalogue
                            or not (obj/'public'/f'{event_id}.json').is_file()):
                        raise ValueError('Map event ID has no catalogue/detail')
                    resolved[event_id] = (combination, int(label))
                combination, label = resolved[event_id]
                if labels[combination][y,x] != label:
                    raise ValueError('Map event ID does not resolve to a final label/detail')
                if n == 0 and combination != COMBINATIONS[code]:
                    raise ValueError('Map colour has no corresponding tracked combination')
                totals['eventMembershipsChecked'] += 1
        totals['rawAnomalyCells'] += int(((raw > 0) & known).sum())
        totals['eventCells'] += int(expected.sum())
        totals['removedRawCells'] += int(((raw > 0) & known & ~expected).sum())
        totals['morphologyAddedCells'] += int((expected & ((raw & processed) != processed)).sum())
        totals['tiles'] += 1
    return {'revision': latest['revision'], 'gridStage': index['gridStage'], 'date': day,
            'depth': depth, 'mode': mode, 'valid': True, **totals}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--cache-root', type=Path, default=Path('data/analysis-cache'))
    parser.add_argument('--date', default=date.today().isoformat())
    parser.add_argument('--depth', type=float, default=20)
    parser.add_argument('--mode', choices=['recent', 'historical'], default='recent')
    args = parser.parse_args()
    print(json.dumps(validate_frame(args.cache_root, args.date, args.depth, args.mode), ensure_ascii=False))


if __name__ == '__main__':
    main()
