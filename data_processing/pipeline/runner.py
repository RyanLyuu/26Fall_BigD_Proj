"""Download -> native-grid processing -> atomic cache publication.

python -m data_processing.pipeline.runner --action process
python -m data_processing.pipeline.runner --action daily
python -m data_processing.pipeline.runner --action history

History resumes newest missing month back to 1993, one global month per
batch. Daily has priority between batches. One shared workflow lock prevents
the downloads/analysis from competing for this 8-GB server's memory/index.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
from datetime import date
import fcntl
import json
import logging
import os
from pathlib import Path
import time

from ..acquisition.cmems_sync import MarineClient, atomic_json, load_config, run_sync
from .cache import build_cache, public_json, utc_now

LOG = logging.getLogger(__name__)


def load_pipeline(path):
    cfg = json.loads(Path(path).read_text())
    for key in ('history_batch_tiles', 'recent_max_slices', 'history_window_months',
                'historical_min_samples_per_month', 'recent_min_samples_per_month',
                'minimum_object_cells', 'minimum_horizontal_cells', 'retain_generations'):
        if type(cfg[key]) is not int or cfg[key] < 1:
            raise ValueError(f'Invalid pipeline parameter: {key}')
    if cfg['history_window_months'] != 12 or cfg['recent_max_slices'] > 60:
        raise ValueError('Use calendar-year historical partitions and <=60 daily slices')
    if (type(cfg['morphology_radius']) is not int or not 2 <= cfg['morphology_radius'] <= 10
            or not 0 <= cfg['horizontal_area_quantile'] <= 1 or cfg['cache_reserve_gb'] < 0):
        raise ValueError('Invalid morphology/area filter/disk reserve')
    date.fromisoformat(cfg['history_start'])
    lo, hi = map(date.fromisoformat, cfg['historical_baseline'])
    if lo > hi:
        raise ValueError('Reversed historical baseline')
    return cfg


@contextmanager
def workflow_lock(root, action):
    root.mkdir(parents=True, exist_ok=True)
    ticket = root/'.daily-requested'
    if action == 'daily':
        atomic_json(ticket, {'pid':os.getpid()})
    try:
        with (root/'.workflow.lock').open('a') as stream:
            while True:
                # A crashed daily requester must not starve backfill forever.
                if action == 'history' and ticket.exists():
                    try:
                        os.kill(int(json.loads(ticket.read_text())['pid']), 0)
                    except (ProcessLookupError, FileNotFoundError, ValueError, KeyError, json.JSONDecodeError):
                        ticket.unlink(missing_ok=True)
                    else:
                        time.sleep(15)
                        continue
                try:
                    fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    time.sleep(15)
            if action == 'daily':
                ticket.unlink(missing_ok=True)
            try:
                yield
            finally:
                fcntl.flock(stream, fcntl.LOCK_UN)
    finally:
        if action == 'daily':
            ticket.unlink(missing_ok=True)


def run_once(cfg, pipeline, action, client=None):
    cache = Path(pipeline['cache_root']).resolve()
    cache.mkdir(parents=True, exist_ok=True)
    os.chmod(cache, 0o755)
    jobs = cache/'jobs'
    jobs.mkdir(exist_ok=True)
    with workflow_lock(cache, action):
        status = {'action': action, 'status': 'running', 'phase': 'processing' if action == 'process' else 'downloading', 'startedAt': utc_now()}
        atomic_json(jobs/f'{action}.json', status)
        public_json(cache/'public'/'status.json', status)
        download = None
        sync_error = None
        try:
            if action != 'process':
                client = client or MarineClient()
                download = run_sync(cfg, client, execute=True,
                                    mode='historical' if action == 'history' else 'all',
                                    start=date.fromisoformat(pipeline['history_start']) if action == 'history' else None,
                                    limit=pipeline['history_batch_tiles'] if action == 'history' else 0)
                if download['status'] == 'error':
                    sync_error = 'DownloadTasksFailed'
            status['phase'] = 'processing'
            public_json(cache/'public'/'status.json', status)
            result = build_cache(cfg, pipeline)
            status.update(status='partial' if sync_error else 'complete', phase='published',
                          revision=result['revision'], finishedAt=utc_now(),
                          download={k: download.get(k) for k in ('status', 'downloaded', 'remaining', 'completed_tasks', 'expected_tasks')} if download else None)
        except Exception as error:
            # Last good latest.json is never removed on an upstream/CPU/disk failure.
            status.update(status='error', errorType=type(error).__name__, finishedAt=utc_now())
            raise
        finally:
            atomic_json(jobs/f'{action}.json', status)
            public_json(cache/'public'/'status.json', status)
        return status


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', type=Path, default=Path('config/data-sync.json'))
    parser.add_argument('--pipeline-config', type=Path, default=Path('config/pipeline.json'))
    parser.add_argument('--data-root', type=Path)
    parser.add_argument('--cache-root', type=Path)
    parser.add_argument('--action', choices=['process', 'daily', 'history'], default='process')
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format='%(asctime)s %(levelname)s %(message)s')
    cfg, pipeline = load_config(args.config), load_pipeline(args.pipeline_config)
    if args.data_root:
        cfg['data_root'] = str(args.data_root)
    if args.cache_root:
        pipeline['cache_root'] = str(args.cache_root)
    while True:
        try:
            result = run_once(cfg, pipeline, args.action)
            LOG.info('%s %s revision=%s download=%s', args.action, result['status'], result.get('revision'), result.get('download'))
            if result['status'] in ('error', 'partial'):
                raise RuntimeError('Partial or failed sync; inspect private job status')
            if args.action != 'history' or result['download']['remaining'] == 0:
                break
            time.sleep(5)  # release workflow lock; let queued daily job go first
        except Exception as error:
            LOG.error('Pipeline stopped/retrying (%s); previous published cache retained', type(error).__name__)
            if args.action != 'history':
                raise SystemExit(1) from None
            time.sleep(300)


if __name__ == '__main__':
    main()
