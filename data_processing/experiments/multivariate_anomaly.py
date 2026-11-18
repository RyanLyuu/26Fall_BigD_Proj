"""Train-only feature preparation and comparable multivariate anomaly scores.

These scores describe statistical novelty, not ecological damage. Missing
three-variable observations remain unknown. Labels are never model inputs.
"""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np
import xarray as xr
from sklearn.covariance import LedoitWolf
from sklearn.ensemble import IsolationForest

DIMS = ('time', 'depth', 'latitude', 'longitude')
VARIABLES = ('thetao', 'o2', 'ph')
DIRECTIONS = np.array([1., -1., -1.])


def cube_values(ds: xr.Dataset) -> np.ndarray:
    """Require an ordered, unique native daily grid and known physical units."""
    expected = {'thetao': {'degrees_C', 'degree_Celsius', 'degC'},
                'o2': {'mmol m-3', 'mmol/m^3'}, 'ph': {'1'}}
    for variable in VARIABLES:
        if set(ds[variable].dims) != set(DIMS):
            raise ValueError(f'{variable} must have dimensions {DIMS}')
        if ds[variable].attrs.get('units') not in expected[variable]:
            raise ValueError(f'Unexpected units for {variable}')
    times = ds.time.values.astype('datetime64[ns]')
    if len(times) == 0 or np.isnat(times).any() or (np.diff(times) <= np.timedelta64(0, 'ns')).any():
        raise ValueError('Time must be finite, unique and increasing')
    for coordinate in DIMS[1:]:
        values = ds[coordinate].values
        if not np.isfinite(values).all() or len(np.unique(values)) != len(values):
            raise ValueError(f'{coordinate} must be finite and unique')
    return np.stack([ds[v].transpose(*DIMS).values for v in VARIABLES], axis=-1).astype(float)


@dataclass
class DepthSeasonNormalizer:
    """Per-depth harmonic means and residual scales learned only on fit data."""
    seasonal: bool = True

    def _design(self, times):
        day = times.astype('datetime64[D]').astype('int64')
        angle = 2 * np.pi * day / 365.25
        return np.column_stack([np.ones(len(day)), np.sin(angle), np.cos(angle)]) if self.seasonal else np.ones((len(day), 1))

    def fit(self, ds: xr.Dataset, fit_mask: np.ndarray | None = None):
        values = cube_values(ds)
        valid = np.isfinite(values).all(-1)
        if fit_mask is not None:
            if fit_mask.shape != valid.shape:
                raise ValueError('fit_mask must match the data grid')
            valid &= fit_mask
        self.depths_ = ds.depth.values.copy()
        self.coefficients_ = []
        self.scales_ = []
        design = self._design(ds.time.values)
        for z in range(len(self.depths_)):
            use = valid[:, z].ravel()
            features = np.broadcast_to(design[:, None, None, :], (*values[:, z].shape[:-1], design.shape[1])).reshape(-1, design.shape[1])[use]
            data = values[:, z].reshape(-1, 3)[use]
            if len(data) < max(8, design.shape[1] + 1) or np.linalg.matrix_rank(features) < design.shape[1]:
                self.coefficients_.append(None)
                self.scales_.append(None)
                continue
            coefficients = np.linalg.lstsq(features, data, rcond=None)[0]
            scales = (data - features @ coefficients).std(axis=0)
            # No invented scale for an unidentifiable or constant variable.
            self.coefficients_.append(coefficients if (scales > 1e-10).all() else None)
            self.scales_.append(scales if (scales > 1e-10).all() else None)
        if all(c is None for c in self.coefficients_):
            raise ValueError('Insufficient nonconstant training data at every depth')
        return self

    def transform(self, ds: xr.Dataset) -> np.ndarray:
        values = cube_values(ds)
        if not np.array_equal(ds.depth.values, self.depths_):
            raise ValueError('Inference depth coordinates must match training')
        result = np.full_like(values, np.nan)
        design = self._design(ds.time.values)
        for z, (coefficients, scale) in enumerate(zip(self.coefficients_, self.scales_)):
            if coefficients is not None:
                mean = (design @ coefficients)[:, None, None, :]
                result[:, z] = DIRECTIONS * (values[:, z] - mean) / scale
        result[~np.isfinite(values).all(-1)] = np.nan
        return result


class AnomalyScores:
    """Four methods, one training matrix, and independent calibration data.

    PercentileP90 is the unadjusted P90/P10 OR baseline. PercentileMax is
    the same marginal-rank score calibrated to a common false-alarm budget.
    A common gate excludes deviations with no positive oriented residual.
    """
    names = ('PercentileP90', 'PercentileMax', 'Mahalanobis', 'IsolationForest')

    def __init__(self, seed=42, n_estimators=200, max_samples=256):
        self.seed = seed
        self.n_estimators = n_estimators
        self.max_samples = max_samples

    def fit(self, values: np.ndarray):
        x = np.asarray(values).reshape(-1, 3)
        x = x[np.isfinite(x).all(-1)]
        if len(x) < 8:
            raise ValueError('At least eight complete training rows are required')
        self.marginals_ = np.sort(x, axis=0)
        self.covariance_ = LedoitWolf().fit(x)
        self.forest_ = IsolationForest(n_estimators=self.n_estimators,
                                     max_samples=min(self.max_samples, len(x)),
                                     contamination='auto', random_state=self.seed,
                                     n_jobs=1).fit(x)
        self.training_rows_ = len(x)
        return self

    def score(self, values: np.ndarray) -> dict[str, np.ndarray]:
        shape = values.shape[:-1]
        x = np.asarray(values).reshape(-1, 3)
        valid = np.isfinite(x).all(-1)
        scores = {name: np.full(len(x), np.nan) for name in self.names}
        if valid.any():
            data = x[valid]
            rank = np.max(np.column_stack([np.searchsorted(self.marginals_[:, j], data[:, j], side='right') / len(self.marginals_) for j in range(3)]), axis=1)
            raw = {'PercentileP90': rank, 'PercentileMax': rank,
                   'Mahalanobis': self.covariance_.mahalanobis(data),
                   'IsolationForest': -self.forest_.score_samples(data)}
            for name in self.names:
                scores[name][valid] = np.where(data.max(axis=1) > 0, raw[name], -1.)
        return {name: value.reshape(shape) for name, value in scores.items()}


def calibrate(scores: dict[str, np.ndarray], false_alarm_rate=.05) -> dict[str, float]:
    if not 0 < false_alarm_rate < 1:
        raise ValueError('false_alarm_rate must be between zero and one')
    result = {}
    for name, score in scores.items():
        finite = score[np.isfinite(score)]
        if len(finite) < 8:
            raise ValueError('At least eight complete calibration rows are required')
        result[name] = .9 if name == 'PercentileP90' else float(np.quantile(finite, 1 - false_alarm_rate, method='higher'))
    return result


def predictions(score: np.ndarray, threshold: float) -> np.ndarray:
    """-1 denotes unknown, 0 background, 1 a statistical anomaly candidate."""
    result = np.full(score.shape, -1, dtype=np.int8)
    valid = np.isfinite(score)
    result[valid] = (score[valid] > threshold).astype(np.int8)
    return result
