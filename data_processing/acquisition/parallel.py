"""Bounded, process-isolated downloads; only the parent publishes the manifest.

HDF5 and xarray state must not be shared between download threads. Spawned
processes also avoid inheriting the parent's open sync lock and NetCDF handles.
"""
from concurrent.futures import FIRST_COMPLETED, ProcessPoolExecutor, wait
from dataclasses import dataclass
import errno
import logging
import multiprocessing

LOG = logging.getLogger(__name__)


@dataclass
class DownloadOutcome:
    record: dict | None = None
    error_type: str | None = None
    stop_reason: str | None = None


def failed_download(error: Exception) -> DownloadOutcome:
    """Return only safe metadata, never pickle credentials or upstream messages."""
    kind = type(error).__name__
    reason = None
    if kind in {'InvalidUsernameOrPassword', 'CredentialsCannotBeNone'}:
        reason = 'credentials'
    elif isinstance(error, OSError) and ('free disk' in str(error) or error.errno == errno.ENOSPC):
        reason = 'disk'
    elif kind == 'BrokenProcessPool':
        reason = 'worker'
    return DownloadOutcome(error_type=kind, stop_reason=reason)


def capture_download(client, task, cfg, root) -> DownloadOutcome:
    from .cmems_sync import fetch_task
    try:
        return DownloadOutcome(record=fetch_task(client, task, cfg, root))
    except Exception as error:
        return failed_download(error)


def download_in_process(task, cfg, root, credentials_file) -> DownloadOutcome:
    from .cmems_sync import MarineClient
    try:
        client = MarineClient(credentials_file)
        return capture_download(client, task, cfg, root)
    except Exception as error:
        return failed_download(error)


def iter_download_results(client, tasks, cfg, root, stop):
    """Keep at most N tasks in flight, yielding results to a single writer.

    Setting stop prevents new submissions and cancels work not started yet.
    Running tasks are drained so their successful results can still be committed.
    The caller must close this generator if it exits before consuming results.
    """
    workers = cfg.get('download_workers', 1)
    if workers == 1:
        for task in tasks:
            if stop.is_set():
                return
            LOG.info('Downloading %s (workers=1)', task.key)
            yield task, capture_download(client, task, cfg, root)
        return

    remaining = iter(tasks)
    with ProcessPoolExecutor(max_workers=workers,
                             mp_context=multiprocessing.get_context('spawn')) as pool:
        active = {}

        def fill():
            while not stop.is_set() and len(active) < workers:
                task = next(remaining, None)
                if task is None:
                    break
                future = pool.submit(download_in_process, task, cfg, root,
                                     getattr(client, 'credentials_file', None))
                active[future] = task
                LOG.info('Downloading %s (workers=%d)', task.key, workers)

        fill()
        while active:
            done, _ = wait(active, return_when=FIRST_COMPLETED)
            for future in done:
                task = active.pop(future)
                try:
                    outcome = future.result()
                except Exception as error:
                    outcome = failed_download(error)
                if outcome.stop_reason:
                    stop.set()
                yield task, outcome
            if stop.is_set():
                for future in list(active):
                    if future.cancel():
                        del active[future]
            else:
                fill()
