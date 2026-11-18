"""Ocetrac close/open and per-depth horizontal area filtering.

The released functions are used directly on regional partitions. Explicit
external padding prevents their internal wrap padding from connecting the
north/south or unrelated regional edges. Only a complete longitude grid is
periodic. Land/unknown cells are masked again before object labelling.
"""
from __future__ import annotations

import numpy as np
from scipy import ndimage
import xarray as xr


def clean_mask(binary, valid, radius, periodic):
    from ocetrac.SurfTrack.tracker import morphological_operations

    if radius == 0:
        return binary & valid
    # Four passes (dilate/erode/erode/dilate) have finite dependency width.
    halo = 4*radius
    padded = np.pad(binary, ((0, 0), (0, 0), (halo, halo), (0, 0)), mode='edge')
    padded = np.pad(padded, ((0, 0), (0, 0), (0, 0), (halo, halo)),
                    mode='wrap' if periodic else 'edge')
    source = xr.DataArray(padded, dims=('time', 'depth', 'latitude', 'longitude'))
    cleaned = morphological_operations(source, radius, 'longitude', 'latitude').values
    return cleaned[..., halo:-halo, halo:-halo].astype(bool) & valid


def _horizontal_labels(frame, periodic):
    # Match DeepTrack's area filter: four neighbours in each horizontal slice.
    labels, _ = ndimage.label(frame)
    if not periodic:
        return labels
    parent = np.arange(int(labels.max())+1)

    def root(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for a, b in zip(labels[:, 0], labels[:, -1]):
        if a and b:
            ra, rb = root(int(a)), root(int(b))
            parent[max(ra, rb)] = min(ra, rb)
    return np.array([root(i) for i in parent])[labels]


def filter_horizontal(binary, minimum, quantile, periodic):
    """Upstream area rule across all times at each depth in this partition.

    No complete-global area distribution is claimed for a regional partition.
    Periodic seam merging is the only extension to the released area filter.
    """
    from ocetrac.DeepTrack.tracker import filter_area_2d_global_depth

    thresholds = []
    for z in range(binary.shape[1]):
        counts = []
        for t in range(binary.shape[0]):
            sizes = np.bincount(_horizontal_labels(binary[t, z], periodic).ravel())[1:]
            counts.extend(sizes[sizes > 0].tolist())
        thresholds.append(float(max(minimum, np.percentile(counts, quantile*100)))
                          if counts else float(minimum))
    if not periodic:
        result = filter_area_2d_global_depth(binary, min_quantile=quantile,
                                            min_area_cells=minimum).astype(bool)
    else:
        result = np.zeros_like(binary)
        for t in range(binary.shape[0]):
            for z, threshold in enumerate(thresholds):
                labels = _horizontal_labels(binary[t, z], True)
                keep = np.bincount(labels.ravel()) >= threshold
                keep[0] = False
                result[t, z] = keep[labels]
    return result, thresholds
