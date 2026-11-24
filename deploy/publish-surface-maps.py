"""Add binary map packages to a live publication without rerunning detection."""
import argparse
import fcntl
import json
import logging
from pathlib import Path

from data_processing.acquisition.cmems_sync import digest
from data_processing.pipeline.cache import public_json, utc_now
from data_processing.pipeline.surface_cache import publish_surfaces


def publish_live(cache, reserve, all_dates=False):
    public = cache/'public'
    # Use the same lock as build_cache; a download may keep running in parallel.
    with (cache/'.pipeline.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        latest = json.loads((public/'latest.json').read_text())
        index = json.loads((public/latest['index']).read_text())
        if index['revision'] != latest['revision'] or index.get('mapValuesVersion') != 1:
            raise ValueError('No compatible live map index')
        surface_frames = {}
        for frame in index['frames']:
            key = frame['mode'], frame['date']
            if key not in surface_frames or frame['depth'] < surface_frames[key]['depth']:
                surface_frames[key] = frame
        if all_dates:
            selected = list(surface_frames.values())
        else:
            selected = []
            for mode in ('recent', 'historical'):
                frames = [f for f in surface_frames.values() if f['mode'] == mode]
                preferred = [f for f in frames if not f['forecast']] if mode == 'recent' else frames
                if frames:
                    selected.append(max(preferred or frames, key=lambda f: f['date']))
        if not selected:
            raise ValueError('No live dates to publish')
        def refs():
            return [tuple(f.get(field) for field in ('surface', 'surfaceMap', 'surfaceCore')) for f in selected]

        before = refs()
        publish_surfaces(cache, selected, reserve, require_binary=all_dates)
        if any(f['anomalyCells'] and not f.get('surfaceCore') for f in selected):
            raise OSError('Binary surface maps unavailable; check disk reserve and publication warnings')
        after = refs()
        if before == after:
            return latest['revision']
        revision = digest({'base': latest['revision'], 'surfaceMapsV3': after})[:24]
        path = public/'generations'/f'{revision}.json'
        if not path.exists():
            index.update(revision=revision, generatedAt=utc_now())
            public_json(path, index)
        else:
            index['generatedAt'] = json.loads(path.read_text())['generatedAt']
        public_json(public/'latest.json', {**latest, 'revision': revision,
                                          'index': f'generations/{revision}.json', 'generatedAt': index['generatedAt']})
        return revision


def publish_defaults(cache, reserve):
    return publish_live(cache, reserve)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('cache', type=Path)
    parser.add_argument('--reserve-gb', type=float, required=True)
    parser.add_argument('--all', action='store_true', help='require binary coverage for all event-bearing surface dates')
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format='%(asctime)s %(levelname)s %(message)s')
    print(publish_live(args.cache, args.reserve_gb*1e9, all_dates=args.all))
