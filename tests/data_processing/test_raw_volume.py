"""Raw scatter inputs are intentionally not inverses of the tracked map."""
import gzip
import json
from pathlib import Path
import tempfile
import unittest

import numpy as np
import xarray as xr

from data_processing.pipeline.raw_volume import publish_raw_volume


class RawVolumeTests(unittest.TestCase):
    def test_native_codes_by_date_all_depths_and_fixed_event_bounds(self):
        dims = ('time', 'depth', 'latitude', 'longitude')
        coords = {'time': np.array(['2026-08-01', '2026-08-02'], dtype='datetime64[D]'),
                  'depth': [1., 30.], 'latitude': [-2., -1.5, -1.], 'longitude': [20., 20.5, 21.]}
        shape = (2, 2, 3, 3)
        raw = np.zeros(shape, dtype='u1')
        known = np.ones(shape, dtype=bool)
        labels = np.zeros(shape, dtype='i4')
        labels[0, 0, 0, 0] = labels[1, 0, 1, 2] = 9  # morphologically added, moving footprint
        raw[0, 1, 1, 1] = 7  # isolated raw triple, inside XY span, below tracked depth
        raw[0, 0, 2, 2] = 2  # unrelated raw anomaly outside XY span
        raw[0, 0, 0, 2] = 3
        known[0, 0, 0, 2] = False
        raw[1, 1, 0, 1] = 3
        masks = xr.Dataset({'thetao_o2': (dims, labels), 'raw_classification': (dims, raw),
                            'known': (dims, known), 'classification': (dims, (labels > 0) * 3)}, coords=coords)
        with tempfile.TemporaryDirectory() as tmp:
            obj = Path(tmp)/'object-id'
            publish_raw_volume(masks, obj)
            index = json.loads((obj/'public/raw-volume-index-v1.json').read_text())
            self.assertEqual(index['events'], {'object-id-thetao_o2-9': [20., -2., 21., -1.5]})
            self.assertEqual(index['depths'], [1., 30.])
            self.assertEqual(index['dates'], ['2026-08-01', '2026-08-02'])
            self.assertEqual(index['gridStage'], 'raw_threshold_exceedances')
            for date, expected in zip(index['dates'], [[[20.5, -1.5, 30., 7], [21., -1., 1., 2]],
                                                       [[20.5, -2., 30., 3]]]):
                path = obj/'public'/f'{date}-raw-volume-v1.json.gz'
                frame = json.loads(gzip.decompress(path.read_bytes()))
                self.assertEqual((frame['date'], frame['version'], frame['gridStage']),
                                 (date, 1, 'raw_threshold_exceedances'))
                self.assertEqual(sorted(frame['cells']), sorted(expected))

    def test_dateline_event_uses_short_arc_in_native_global_grid(self):
        dims = ('time', 'depth', 'latitude', 'longitude')
        coords = {'time': [np.datetime64('2026-08-01')], 'depth': [10.], 'latitude': [3.],
                  'longitude': np.arange(-180., 180., 1.)}
        labels = np.zeros((1, 1, 1, 360), dtype='i4')
        labels[..., [0, 1, 359]] = 1
        masks = xr.Dataset({'ph': (dims, labels), 'raw_classification': (dims, 4 * (labels > 0)),
                            'known': (dims, np.ones_like(labels, dtype=bool))}, coords=coords)
        with tempfile.TemporaryDirectory() as tmp:
            obj = Path(tmp)/'o'
            publish_raw_volume(masks, obj)
            index = json.loads((obj/'public/raw-volume-index-v1.json').read_text())
            self.assertEqual(index['events']['o-ph-1'], [179., 3., -179., 3.])
