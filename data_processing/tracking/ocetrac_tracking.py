"""CMEMS adapter around the released Ocetrac algorithms (MIT, v0.1.7).

Surface mode calls SurfTrack.label_3d (the 2024 paper's space-time CCL).
Volume mode calls DeepTrack.build_3d_objects/track_objects_with_splitting,
a newer upstream extension. Configurable upstream close/open and per-depth
horizontal area filtering precede connectivity. Raw exceedances and processed
footprints are distinct; land/unknown cells never enter processed footprints.
"""
from __future__ import annotations

from dataclasses import asdict, dataclass
from importlib.metadata import version

import numpy as np
from scipy import ndimage
import xarray as xr

from ..common.time_axis import tracking_blocks
from .morphology import clean_mask, filter_horizontal

DIMS = ('time', 'depth', 'latitude', 'longitude')


@dataclass(frozen=True)
class TrackingConfig:
    mode: str = 'auto'  # one depth: SurfTrack; multiple depths: DeepTrack
    periodic_longitude: bool | None = None  # auto-detect complete global grid
    min_object_cells: int = 1  # per snapshot, independent of event lifespan
    containment_threshold: float = 0.0
    volume_weight: float = 0.5
    backend: str = 'upstream'  # sparse: equivalent containment, no dense mask-pair matrix
    morphology_radius: int = 0  # 0: explicit legacy/raw-mask mode; production pipeline: 3
    min_horizontal_cells: int = 1
    horizontal_area_quantile: float = 0.0


@dataclass
class TrackingResult:
    labels: np.ndarray
    objects: np.ndarray
    links: list[dict]
    metadata: dict


def is_global_longitude(longitude: np.ndarray) -> bool:
    lon = np.asarray(longitude, dtype=float)
    if lon.size < 3:
        return False
    step = np.diff(lon)
    return bool(np.allclose(step, step[0], rtol=1e-5, atol=1e-6)
                and np.isclose(lon[-1]-lon[0]+step[0], 360, atol=1e-3))


def _merge_pairs(labels: np.ndarray, pairs: np.ndarray) -> np.ndarray:
    """Union periodic duplicates without conflating zero with a real object."""
    maximum = int(labels.max(initial=0))
    parent = np.arange(maximum+1)

    def root(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for a, b in np.unique(pairs.reshape(-1, 2), axis=0):
        if a > 0 and b > 0:
            ra, rb = root(int(a)), root(int(b))
            parent[max(ra, rb)] = min(ra, rb)
    lookup = np.array([root(i) for i in range(maximum+1)])
    return lookup[labels]


def _periodic_objects(frame: np.ndarray) -> np.ndarray:
    pairs = []
    # DeepTrack uses 8-neighbour horizontal, face-only vertical connectivity.
    for dy in (-1, 0, 1):
        left = frame[:, max(0, dy):frame.shape[1]+min(0, dy), 0]
        right = frame[:, max(0, -dy):frame.shape[1]+min(0, -dy), -1]
        pairs.append(np.stack([left.ravel(), right.ravel()], axis=1))
    return _merge_pairs(frame, np.concatenate(pairs))


def _surface_labels(mask: np.ndarray, periodic: bool, label_3d) -> np.ndarray:
    result = np.zeros(mask.shape, dtype=np.int64)
    offset = 0
    for z in range(mask.shape[1]):
        data = mask[:, z]
        if periodic:
            extended = np.pad(data, ((0, 0), (0, 0), (1, 1)), mode='wrap')
            labels, _ = label_3d(xr.DataArray(extended, dims=('time', 'latitude', 'longitude')))
            pairs = np.concatenate([np.stack([labels[..., 0].ravel(), labels[..., -2].ravel()], axis=1),
                                    np.stack([labels[..., -1].ravel(), labels[..., 1].ravel()], axis=1)])
            labels = _merge_pairs(labels, pairs)[..., 1:-1]
        else:
            labels, _ = label_3d(xr.DataArray(data, dims=('time', 'latitude', 'longitude')))
        ids = np.unique(labels[labels > 0])
        for i, label in enumerate(ids, start=1):
            result[:, z][labels == label] = offset+i
        offset += len(ids)
    return result


def _lineage(objects, labels, dataset, cfg, mode, periodic, cell_volume):
    links = []
    for block in tracking_blocks(dataset):
        for t in range(block.start+1, block.stop):
            previous, current = objects[t-1], objects[t]
            candidates = set()
            if mode == 'surface':
                for parent in np.unique(previous[previous > 0]):
                    original = previous == parent
                    padded = np.pad(original, ((0, 0), (0, 0), (1, 1)), mode='wrap') if periodic else original
                    expanded = np.stack([ndimage.binary_dilation(layer, np.ones((3, 3))) for layer in padded])
                    if periodic:
                        expanded = expanded[..., 1:-1]
                    for child in np.unique(current[expanded & (current > 0)]):
                        candidates.add((int(parent), int(child)))
            else:
                overlap = (previous > 0) & (current > 0)
                candidates = set(map(tuple, np.unique(np.stack([previous[overlap], current[overlap]], axis=1), axis=0)))
            frame_links = []
            for parent, child in sorted(candidates):
                a, b = previous == parent, current == child
                common = a & b
                score = float(max(common.sum()/a.sum(), common.sum()/b.sum()))
                if cell_volume is not None:
                    physical = float(max(cell_volume[common].sum()/cell_volume[a].sum(), cell_volume[common].sum()/cell_volume[b].sum()))
                    score = (1-cfg.volume_weight)*score + cfg.volume_weight*physical
                if mode == 'volume' and score <= cfg.containment_threshold:
                    continue  # same strict comparison as upstream DeepTrack
                frame_links.append({'parent_node': f'O-{t-1:06d}-{int(parent)}',
                                    'child_node': f'O-{t:06d}-{int(child)}',
                                    'parent_label': int(labels[t-1][a][0]),
                                    'child_label': int(labels[t][b][0]),
                                    'time': np.datetime_as_string(dataset.time.values[t], unit='D'),
                                    'from_scale': str(dataset.time_scale.values[t-1]),
                                    'to_scale': str(dataset.time_scale.values[t]),
                                    'containment_score': score})
            for link in frame_links:
                split = sum(x['parent_node'] == link['parent_node'] for x in frame_links) > 1
                merge = sum(x['child_node'] == link['child_node'] for x in frame_links) > 1
                link['relation'] = 'split_merge' if split and merge else 'split' if split else 'merge' if merge else 'continuation'
                links.append(link)
    return links


def _overlap_scores(previous, current, weights, alpha):
    """Sparse contingency table equivalent to DeepTrack's containment matrix.

    Scores for disjoint objects are exactly zero and never need allocation.
    The previous label can represent a union of split fragments, just as the
    upstream prev_objects dictionary does. No resolution/mask changes occur.
    """
    a, b = previous.ravel(), current.ravel()
    overlap = (a > 0) & (b > 0)
    if not overlap.any():
        return np.empty(0, dtype=int), np.empty(0, dtype=int), np.empty(0)
    width = int(b.max())+1
    encoded, inverse, common = np.unique(a[overlap].astype('int64')*width+b[overlap], return_inverse=True, return_counts=True)
    parents, children = encoded//width, encoded%width
    sizes_a, sizes_b = np.bincount(a), np.bincount(b)
    scores = np.maximum(common/sizes_a[parents], common/sizes_b[children])
    if weights is not None:
        flat_weights = weights.ravel()
        volumes_a = np.bincount(a, weights=flat_weights)
        volumes_b = np.bincount(b, weights=flat_weights)
        common_volumes = np.bincount(inverse, weights=flat_weights[overlap])
        physical = np.maximum(common_volumes/volumes_a[parents], common_volumes/volumes_b[children])
        scores = alpha*scores+(1-alpha)*physical
    return parents, children, scores


def _sparse_volume_track(objects, weights, threshold, alpha):
    """Vectorized execution of released DeepTrack 0.1.7 inheritance rules.

    Does not replace the algorithm: same per-snapshot upstream labelling,
    strict containment cutoff, smallest ancestor ID, split/merge inheritance.
    Tested against the upstream function, including weighted volume scores.
    """
    tracked = np.zeros(objects.shape, dtype='int64')
    tracked[0] = objects[0]
    next_id = int(objects[0].max(initial=0))+1
    for t in range(1, len(objects)):
        current = objects[t]
        ids = np.unique(current[current > 0])
        if not ids.size:
            continue
        parents, children, score = _overlap_scores(tracked[t-1], current, weights, alpha)
        eligible = score > threshold
        sentinel = np.iinfo(np.int64).max
        lookup = np.full(int(current.max())+1, sentinel, dtype='int64')
        np.minimum.at(lookup, children[eligible], parents[eligible])
        new = ids[lookup[ids] == sentinel]
        lookup[new] = np.arange(next_id, next_id+len(new))
        next_id += len(new)
        lookup[0] = 0
        tracked[t] = lookup[current]
    return tracked


def _sparse_volume_lineage(objects, labels, dataset, cfg, cell_volume):
    links = []
    for block in tracking_blocks(dataset):
        for t in range(block.start+1, block.stop):
            previous, current = objects[t-1], objects[t]
            parents, children, scores = _overlap_scores(previous, current, cell_volume, 1-cfg.volume_weight)
            valid = scores > cfg.containment_threshold
            parents, children, scores = parents[valid], children[valid], scores[valid]
            nchildren, nparents = np.bincount(parents), np.bincount(children)
            mapping_a = np.zeros(int(previous.max(initial=0))+1, dtype='int64')
            mapping_b = np.zeros(int(current.max(initial=0))+1, dtype='int64')
            np.maximum.at(mapping_a, previous.ravel(), labels[t-1].ravel())
            np.maximum.at(mapping_b, current.ravel(), labels[t].ravel())
            for a, b, score in zip(parents, children, scores):
                split, merge = nchildren[a] > 1, nparents[b] > 1
                links.append({'parent_node': f'O-{t-1:06d}-{int(a)}', 'child_node': f'O-{t:06d}-{int(b)}',
                              'parent_label': int(mapping_a[a]), 'child_label': int(mapping_b[b]),
                              'time': np.datetime_as_string(dataset.time.values[t], unit='D'),
                              'from_scale': str(dataset.time_scale.values[t-1]), 'to_scale': str(dataset.time_scale.values[t]),
                              'containment_score': float(score),
                              'relation': 'split_merge' if split and merge else 'split' if split else 'merge' if merge else 'continuation'})
    return links


def track_anomalies(mask: xr.DataArray, dataset: xr.Dataset, config: TrackingConfig | None = None,
                    cell_volume: np.ndarray | None = None,
                    valid_mask: xr.DataArray | None = None) -> TrackingResult:
    cfg = config or TrackingConfig()
    if cfg.backend not in {'upstream', 'sparse'}:
        raise ValueError('Tracking backend must be upstream or sparse')
    if cfg.mode not in {'auto', 'surface', 'volume'}:
        raise ValueError('Tracking mode must be auto, surface or volume')
    if cfg.min_object_cells < 1 or not 0 <= cfg.containment_threshold <= 1 or not 0 <= cfg.volume_weight <= 1:
        raise ValueError('Invalid object size, containment threshold or volume weight')
    if (type(cfg.morphology_radius) is not int or not 0 <= cfg.morphology_radius <= 10
            or type(cfg.min_horizontal_cells) is not int or cfg.min_horizontal_cells < 1
            or not 0 <= cfg.horizontal_area_quantile <= 1):
        raise ValueError('Invalid morphology radius or horizontal area filter')
    global_grid = is_global_longitude(dataset.longitude.values)
    if cfg.periodic_longitude is True and not global_grid:
        raise ValueError('Periodic longitude requires a complete, regular 360-degree grid')
    periodic = global_grid if cfg.periodic_longitude is None else cfg.periodic_longitude
    mode = ('surface' if dataset.depth.size == 1 else 'volume') if cfg.mode == 'auto' else cfg.mode
    try:
        from ocetrac.SurfTrack.tracker import label_3d
        from ocetrac.DeepTrack.grid import make_anisotropic_struct
        from ocetrac.DeepTrack.tracker import build_3d_objects, track_objects_with_splitting
    except ImportError as error:
        raise RuntimeError('Ocetrac is required: install data_processing/requirements.txt') from error
    binary = np.asarray(mask.transpose(*DIMS).fillna(False).values, dtype=bool)
    if valid_mask is not None:
        aligned, _ = xr.align(valid_mask.transpose(*DIMS), mask.transpose(*DIMS), join='exact')
        valid = np.asarray(aligned.fillna(False).values, dtype=bool)
    else:
        valid = np.asarray(mask.transpose(*DIMS).notnull().values, dtype=bool)
    raw = binary & valid
    cleaned = clean_mask(raw, valid, cfg.morphology_radius, periodic)
    binary, area_thresholds = filter_horizontal(cleaned, cfg.min_horizontal_cells,
                                               cfg.horizontal_area_quantile, periodic)
    if cell_volume is not None and (cell_volume.shape != binary.shape[1:] or not np.isfinite(cell_volume).all() or (cell_volume <= 0).any()):
        raise ValueError('Cell volumes must be finite positive values on depth/latitude/longitude')
    structure = make_anisotropic_struct(connect_xy=True, connect_z=mode == 'volume')
    objects = build_3d_objects(binary, structure)
    for t, frame in enumerate(objects):
        if periodic:
            frame = _periodic_objects(frame)
        sizes = np.bincount(frame.ravel())
        keep = sizes >= cfg.min_object_cells
        keep[0] = False
        objects[t] = np.where(keep[frame], frame, 0)
    binary = objects > 0
    labels = np.zeros(binary.shape, dtype=np.int64)
    offset = 0
    for block in tracking_blocks(dataset):
        if mode == 'surface':
            tracked = _surface_labels(binary[block], periodic, label_3d)
        else:
            if cfg.backend == 'sparse':
                tracked = _sparse_volume_track(objects[block], cell_volume, cfg.containment_threshold, 1-cfg.volume_weight)
            else:
                tracked, _ = track_objects_with_splitting(objects[block], volume_weights=cell_volume,
                                                           contain_thresh=cfg.containment_threshold,
                                                           alpha=1-cfg.volume_weight)
        labels[block] = np.where(tracked > 0, tracked + offset, 0)
        offset = int(labels[block].max(initial=offset))
    links = (_sparse_volume_lineage(objects, labels, dataset, cfg, cell_volume) if mode == 'volume' and cfg.backend == 'sparse'
             else _lineage(objects, labels, dataset, cfg, mode, periodic, cell_volume))
    metadata = {'engine': 'ocetrac', 'version': version('ocetrac'), 'module': 'SurfTrack' if mode == 'surface' else 'DeepTrack',
                'config': asdict(cfg), 'periodic_longitude': bool(periodic),
                'morphological_filling': cfg.morphology_radius > 1, 'temporal_gap_bridging': False,
                'preprocessing': {'order': ['close', 'open', 'valid_ocean_mask', 'horizontal_area', 'volume_connectivity', 'temporal_tracking'],
                    'implementation': 'ocetrac.SurfTrack.morphological_operations + DeepTrack.filter_area_2d_global_depth',
                    'radius_cells': cfg.morphology_radius, 'horizontal_minimum_cells': cfg.min_horizontal_cells,
                    'horizontal_area_quantile': cfg.horizontal_area_quantile,
                    'effective_horizontal_thresholds': area_thresholds,
                    'area_distribution_scope': 'all input times, separately at each depth; spatial partition',
                    'raw_voxels': int(raw.sum()), 'morphology_voxels': int(cleaned.sum()),
                    'morphology_added_voxels': int((cleaned & ~raw).sum()),
                    'morphology_removed_voxels': int((raw & ~cleaned).sum()),
                    'final_event_voxels': int((labels > 0).sum()), 'invalid_voxels_in_events': int(((labels > 0) & ~valid).sum())},
                'upstream': 'https://github.com/ocetrac/ocetrac',
                'paper_scope': 'SurfTrack: Scannell et al. 2024; DeepTrack: later upstream volumetric extension'}
    return TrackingResult(labels, objects, links, metadata)
