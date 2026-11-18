"""Run the ocean anomaly lab, including labelled simulation and unlabelled CMEMS.

    .venv/bin/python -B -m data_processing.experiments.run_anomaly_comparison
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
import json
import platform
import time
from pathlib import Path

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
import xarray as xr
from scipy.ndimage import gaussian_filter
from sklearn.metrics import (average_precision_score, confusion_matrix, f1_score,
                             precision_score, recall_score, roc_auc_score,
                             precision_recall_curve)

from .multivariate_anomaly import (AnomalyScores, DepthSeasonNormalizer, DIMS,
                                   VARIABLES, calibrate, cube_values, predictions)
from ..common.time_axis import attach_time_support
from ..tracking.ocetrac_tracking import TrackingConfig, track_anomalies

SPLITS = {'train': (0, 360), 'calibration': (360, 450), 'test': (450, 540)}
KINDS = {0: 'background', 1: 'strong_temperature', 2: 'temperature_oxygen',
         3: 'three_variables', 4: 'weak_ph'}
MODEL_LABELS = {'PercentileP90': 'P90 OR', 'PercentileMax': 'Calibrated percentile',
                'Mahalanobis': 'Mahalanobis', 'IsolationForest': 'Isolation Forest'}
COLORS = ['#95a5a6', '#2874a6', '#d68910', '#15847b']


def synthetic_cube(seed=42):
    """A stationary correlated residual model, not an ocean circulation model.

    The complete injection recipe is fixed here before any model is evaluated.
    Smooth spatial noise and AR(1) time structure prevent iid-only benchmarks.
    """
    rng = np.random.default_rng(seed)
    shape = (540, 3, 8, 10)
    noise = rng.normal(size=(*shape, 3))
    noise = gaussian_filter(noise, sigma=(0, 0, .65, .65, 0), mode='reflect')
    noise /= noise[:360].std(axis=(0, 1, 2, 3))
    for t in range(1, shape[0]):
        noise[t] = .5 * noise[t-1] + np.sqrt(.75) * noise[t]
    correlation = np.array([[1, .75, .60], [.75, 1, .65], [.60, .65, 1]])
    residual = noise @ np.linalg.cholesky(correlation).T
    times = np.datetime64('2023-01-01') + np.arange(540).astype('timedelta64[D]')
    angle = 2 * np.pi * times.astype('datetime64[D]').astype('int64') / 365.25
    depth = np.array([5., 20., 40.])
    mean = np.empty((540, 3, 1, 1, 3))
    mean[..., 0] = (25 - .09 * depth[None, :] + 2 * np.sin(angle[:, None]))[:, :, None, None]
    mean[..., 1] = (210 - .18 * depth[None, :] - 8 * np.sin(angle[:, None]))[:, :, None, None]
    mean[..., 2] = (8.06 - .0006 * depth[None, :] - .015 * np.sin(angle[:, None]))[:, :, None, None]
    scale = np.array([.7, 4., .009])
    direction = np.array([1., -1., -1.])
    background = mean + residual * scale * direction
    delta = np.zeros_like(background)
    kinds = np.zeros(shape, dtype=np.int8)
    event_id = np.zeros(shape, dtype=np.int16)
    shifts = {1: np.array([3.5, 0., 0.]), 2: np.array([2.5, 2.5, 0.]),
              3: np.array([2., 2., 2.]), 4: np.array([0., 0., 1.25])}
    for event in range(12):
        start = 452 + event * 7
        kind = event % 4 + 1
        cy, cx = int(rng.integers(1, 6)), int(rng.integers(1, 8))
        z0 = int(rng.integers(0, 2))
        for step in range(5):
            # Slowly moving 3x3 footprint at two adjacent depths.
            y = min(cy + step // 3, 6)
            region = (start+step, slice(z0, z0+2), slice(y-1, y+2), slice(cx-1, cx+2))
            kinds[region] = kind
            event_id[region] = event+1
            delta[region] = shifts[kind] * scale * direction
    missing = rng.random(shape) < .01
    missing[:, :, 0, 0] = True
    missing[:, 2, :2, :2] = True
    background[missing] = np.nan
    data = background + delta
    coords = {'time': times, 'depth': depth,
              'latitude': 26 + np.arange(8) * .25,
              'longitude': 121 + np.arange(10) * .25}
    ds = xr.Dataset({v: (DIMS, data[..., j]) for j, v in enumerate(VARIABLES)}, coords=coords)
    for v, unit in zip(VARIABLES, ('degrees_C', 'mmol m-3', '1')):
        ds[v].attrs['units'] = unit
    ds['injection_kind'] = (DIMS, kinds)
    ds['injection_event_id'] = (DIMS, event_id)
    ds['joint_valid_mask'] = (DIMS, (~missing).astype(np.int8))
    ds.attrs.update(source='SYNTHETIC CONTROLLED BENCHMARK; NOT CMEMS OBSERVATIONS',
                    seed=seed, label_definition='Injected perturbation, not independently verified marine extremes',
                    residual_time_ar1=.5, spatial_smoothing_sigma_cells=.65)
    return ds, background, delta


def evaluate(scores, thresholds, truth, kinds, event_ids, seed, tag='main'):
    rows = []
    for name, score in scores.items():
        valid = np.isfinite(score)
        y, s = truth[valid], score[valid]
        p = s > thresholds[name]
        tn, fp, fn, tp = confusion_matrix(y, p, labels=[0, 1]).ravel()
        row = {'seed': seed, 'model': name, 'experiment': tag,
               'n_valid': int(valid.sum()), 'n_positive': int(y.sum()),
               'threshold': thresholds[name], 'precision': precision_score(y, p, zero_division=0),
               'recall': recall_score(y, p, zero_division=0), 'f1': f1_score(y, p, zero_division=0),
               'roc_auc': roc_auc_score(y, s), 'average_precision': average_precision_score(y, s),
               'false_positive_rate': fp / (tn+fp), 'tp': int(tp), 'fp': int(fp),
               'tn': int(tn), 'fn': int(fn)}
        for kind, label in KINDS.items():
            if kind:
                selected = (kinds == kind) & valid
                row['recall_'+label] = float((score[selected] > thresholds[name]).mean()) if selected.any() else np.nan
        # An event is recovered only if at least half its valid perturbed cells are found.
        fractions = [(score[(event_ids == event) & valid] > thresholds[name]).mean()
                     for event in np.unique(event_ids[(event_ids > 0) & valid])]
        row['injected_event_recall_at_half_cells'] = float(np.mean(np.asarray(fractions) >= .5))
        rows.append(row)
    return rows


def array_scores_dataset(ds, scores, thresholds):
    valid = np.isfinite(next(iter(scores.values())))
    out = xr.Dataset(coords={d: ds.coords[d] for d in DIMS})
    out['joint_valid_mask'] = (DIMS, valid.astype(np.int8))
    for name, score in scores.items():
        out[name+'_score'] = (DIMS, score.astype('float32'))
        out[name+'_prediction'] = (DIMS, predictions(score, thresholds[name]))
        out[name+'_prediction'].attrs.update(unknown_value=-1, background_value=0, candidate_value=1,
                                           score_threshold=thresholds[name])
    return out


def run_synthetic(output, seeds):
    rows, sensitivities, split_rows, timing_rows = [], [], [], []
    example = None
    for seed in seeds:
        ds, background, delta = synthetic_cube(seed)
        train = ds.isel(time=slice(*SPLITS['train']))
        calibration = ds.isel(time=slice(*SPLITS['calibration']))
        test = ds.isel(time=slice(*SPLITS['test']))
        start = time.perf_counter()
        normalizer = DepthSeasonNormalizer().fit(train)
        train_features = normalizer.transform(train)
        model = AnomalyScores(seed=seed).fit(train_features)
        fit_seconds = time.perf_counter() - start
        start = time.perf_counter()
        cal_scores = model.score(normalizer.transform(calibration))
        scores = model.score(normalizer.transform(test))
        score_seconds = time.perf_counter() - start
        thresholds = calibrate(cal_scores)
        truth = test.injection_kind.values > 0
        kinds, ids = test.injection_kind.values, test.injection_event_id.values
        result = evaluate(scores, thresholds, truth, kinds, ids, seed)
        rows.extend(result)
        timing_rows.append({'seed': seed, 'joint_normalize_and_fit_seconds': fit_seconds,
                            'all_models_calibration_and_test_score_seconds': score_seconds})
        for name, (lo, hi) in SPLITS.items():
            part = ds.isel(time=slice(lo, hi))
            split_rows.append({'seed': seed, 'split': name, 'days': hi-lo,
                               'start': str(part.time.values[0])[:10],
                               'end': str(part.time.values[-1])[:10],
                               'valid_cells': int(part.joint_valid_mask.sum()),
                               'valid_injected_cells': int(((part.injection_kind > 0) & (part.joint_valid_mask > 0)).sum())})
        for rate in (.01, .05, .10):
            threshold = calibrate(cal_scores, rate)
            for row in evaluate(scores, threshold, truth, kinds, ids, seed, 'threshold_sensitivity'):
                row.update(target_calibration_fpr=rate, injection_gain=1.)
                sensitivities.append(row)
        for gain in (.5, 1.5):
            altered = test.copy(deep=True)
            values = (background + gain * delta)[slice(*SPLITS['test'])]
            for j, variable in enumerate(VARIABLES):
                altered[variable].values[:] = values[..., j]
            changed = model.score(normalizer.transform(altered))
            for row in evaluate(changed, thresholds, truth, kinds, ids, seed, 'strength_sensitivity'):
                row.update(target_calibration_fpr=.05, injection_gain=gain)
                sensitivities.append(row)
        if example is None:
            ds.to_netcdf(output/'synthetic_benchmark.nc', engine='h5netcdf')
            predicted = array_scores_dataset(test, scores, thresholds)
            predicted['injection_kind'] = test.injection_kind
            predicted['injection_event_id'] = test.injection_event_id
            predicted.attrs.update(ds.attrs)
            predicted.to_netcdf(output/'synthetic_predictions.nc', engine='h5netcdf')
            example = (test, scores, thresholds)
        print(json.dumps({'seed': seed, 'f1': {r['model']: round(r['f1'], 4) for r in result}}, ensure_ascii=False), flush=True)
    frame = pd.DataFrame(rows)
    frame.to_csv(output/'metrics_by_seed.csv', index=False)
    metrics = ['precision', 'recall', 'f1', 'roc_auc', 'average_precision', 'false_positive_rate',
               'injected_event_recall_at_half_cells'] + ['recall_'+v for k,v in KINDS.items() if k]
    summary = frame.groupby('model', sort=False)[metrics].agg(['mean', 'std'])
    summary.columns = ['_'.join(c) for c in summary.columns]
    summary.to_csv(output/'metrics_summary.csv')
    pd.DataFrame(sensitivities).to_csv(output/'sensitivity.csv', index=False)
    pd.DataFrame(split_rows).to_csv(output/'data_splits.csv', index=False)
    pd.DataFrame(timing_rows).to_csv(output/'timings.csv', index=False)
    return frame, summary, example


def run_real(input_path, output):
    with xr.open_dataset(input_path) as source:
        ds = source.load()
    if ds.sizes['time'] != 2 or (ds.time.values[1] - ds.time.values[0]) != np.timedelta64(1, 'D'):
        raise ValueError('The real-data demonstration requires exactly two adjacent days')
    first, second = ds.isel(time=slice(0, 1)), ds.isel(time=slice(1, 2))
    longitude = ds.longitude.values
    train_lon = longitude <= np.median(longitude)
    fit_mask = np.broadcast_to(train_lon, tuple(first.sizes[d] for d in DIMS)).copy()
    normalizer = DepthSeasonNormalizer(seasonal=False).fit(first, fit_mask)
    features = normalizer.transform(first)
    model = AnomalyScores().fit(features[fit_mask])
    cal_scores = model.score(features[~fit_mask])
    thresholds = calibrate(cal_scores)
    # Score day two only. Nothing from that day is used in fit or calibration.
    scores = model.score(normalizer.transform(second))
    out = array_scores_dataset(second, scores, thresholds)
    out.attrs.update(source='REAL CMEMS MODEL PRODUCT; NO INDEPENDENT ANOMALY LABELS',
                     caveat='One-day fit and spatial calibration are a workflow demonstration only')
    raw = cube_values(second)
    valid = np.isfinite(raw).all(-1)
    absolute = ((raw[..., 0] > 28) | (raw[..., 1] < 205) | (raw[..., 2] < 8.03)) & valid
    absolute_prediction = np.where(valid, absolute.astype(np.int8), -1).astype(np.int8)
    out['ExistingAbsoluteOR_prediction'] = (DIMS, absolute_prediction)
    direction_features = normalizer.transform(second)
    for j, variable in enumerate(VARIABLES):
        out[variable+'_oriented_residual'] = (DIMS, direction_features[..., j])
    for v in VARIABLES:
        out[v] = second[v]
    # Demonstrate compatibility with the existing tracker on the tiny regional grid.
    # Production's 100-cell minimum cannot be used on a 5x5 horizontal grid.
    candidate = out.IsolationForest_prediction == 1
    supported = attach_time_support(second, 'daily')
    cfg = TrackingConfig(mode='volume', morphology_radius=0, min_horizontal_cells=1,
                         min_object_cells=1, horizontal_area_quantile=0.)
    tracked = track_anomalies(candidate, supported, cfg,
                              valid_mask=out.joint_valid_mask.astype(bool))
    out['IsolationForest_track_label'] = (DIMS, tracked.labels.astype('int32'))
    out.to_netcdf(output/'real_predictions.nc', engine='h5netcdf')
    flat = {d: np.broadcast_to(second[d].values.reshape(tuple(second.sizes[d] if a == d else 1 for a in DIMS)), valid.shape).ravel() for d in DIMS}
    for v in out.data_vars:
        if out[v].dims == DIMS:
            flat[v] = out[v].values.ravel()
    pd.DataFrame(flat).to_csv(output/'real_candidates.csv', index=False)
    rows = []
    reference = scores['PercentileMax'] > thresholds['PercentileMax']
    for name, score in scores.items():
        prediction = score > thresholds[name]
        union = ((prediction | reference) & valid).sum()
        rows.append({'model': name, 'valid_cells': int(valid.sum()),
                     'candidate_cells': int((prediction & valid).sum()),
                     'unknown_cells': int((~valid).sum()),
                     'candidate_fraction': float(prediction[valid].mean()),
                     'jaccard_with_calibrated_percentile': float(((prediction & reference) & valid).sum()/union) if union else None,
                     'threshold': thresholds[name]})
    rows.append({'model': 'ExistingAbsoluteOR', 'valid_cells': int(valid.sum()),
                 'candidate_cells': int(absolute.sum()), 'unknown_cells': int((~valid).sum()),
                 'candidate_fraction': float(absolute[valid].mean())})
    pd.DataFrame(rows).to_csv(output/'real_method_comparison.csv', index=False)
    report = {'input': str(input_path), 'sha256': hashlib.sha256(input_path.read_bytes()).hexdigest(),
              'training_date': str(first.time.values[0])[:10],
              'test_date': str(second.time.values[0])[:10],
              'fit_longitudes': longitude[train_lon].tolist(),
              'calibration_longitudes': longitude[~train_lon].tolist(),
              'training_rows': model.training_rows_,
              'calibration_rows': int(np.isfinite(cal_scores['IsolationForest']).sum()),
              'test_valid_rows': int(valid.sum()), 'independent_anomaly_labels': False,
              'accuracy_precision_recall_available': False,
              'existing_absolute_demo_thresholds': {'thetao_high': 28, 'o2_low': 205, 'ph_low': 8.03},
              'tracking': {'metadata': tracked.metadata, 'links': tracked.links,
                           'tracked_candidate_objects': int(len(np.unique(tracked.labels[tracked.labels > 0]))),
                           'time_slices': 1, 'temporal_tracking_evaluated': False}}
    (output/'real_data_audit.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    return out, pd.DataFrame(rows), report


def make_figures(output, frame, summary, example, real):
    figures = output/'figures'
    figures.mkdir(exist_ok=True)
    plt.rcParams.update({'font.family': 'DejaVu Sans', 'font.size': 10,
                         'axes.spines.top': False, 'axes.spines.right': False,
                         'savefig.dpi': 180})
    names = list(AnomalyScores.names)
    fig, axes = plt.subplots(1, 3, figsize=(11.4, 3.4), layout='constrained')
    for ax, metric, label in zip(axes, ('f1', 'average_precision', 'false_positive_rate'), ('F1 at fixed thresholds', 'Average precision', 'Background false-positive rate')):
        ax.bar(np.arange(4), [summary.loc[n, metric+'_mean'] for n in names],
               yerr=[summary.loc[n, metric+'_std'] for n in names], color=COLORS, capsize=3)
        ax.set_xticks(range(4), ['P90 OR', 'Cal. Pctl.', 'Mahal.', 'IForest'], rotation=20)
        ax.set_title(label, fontsize=11)
        ax.set_ylim(0, 1 if metric != 'false_positive_rate' else .32)
        ax.grid(axis='y', alpha=.15)
    fig.suptitle('Controlled simulation only | mean and sample SD over five seeds', fontsize=12)
    fig.savefig(figures/'model_comparison.png'); plt.close(fig)

    test, scores, thresholds = example
    truth = test.injection_kind.values > 0
    fig, axes = plt.subplots(1, 2, figsize=(10.4, 3.8), layout='constrained')
    for i, name in enumerate(names):
        valid = np.isfinite(scores[name])
        precision, recall, _ = precision_recall_curve(truth[valid], scores[name][valid])
        axes[0].plot(recall, precision, color=COLORS[i], label=MODEL_LABELS[name])
        row = frame[(frame.seed == frame.seed.iloc[0]) & (frame.model == name)].iloc[0]
        axes[1].plot(range(4), [row['recall_'+KINDS[k]] for k in range(1,5)], marker='o', color=COLORS[i], label=MODEL_LABELS[name])
    axes[0].axhline(truth[np.isfinite(scores[names[0]])].mean(), ls=':', color='black', label='Positive prevalence')
    axes[0].set(xlabel='Recall', ylabel='Precision', title='Precision-recall curves for seed 42', xlim=(0,1), ylim=(0,1.02))
    axes[1].set_xticks(range(4), ['Strong T', 'T + low O2', 'All three', 'Weak low pH'])
    axes[1].set(ylabel='Recall', ylim=(0,1.02), title='Recall by injected perturbation type')
    axes[0].legend(fontsize=8); axes[1].tick_params(axis='x', labelsize=8)
    fig.savefig(figures/'precision_recall_and_types.png'); plt.close(fig)

    # Snapshot chosen from the injection schedule, independent of model quality.
    t, z = 454-450, 1
    fig, axes = plt.subplots(1, 5, figsize=(11.4, 2.8), layout='constrained')
    maps = [np.where(test.joint_valid_mask.values[t,z], truth[t,z], np.nan)] + [np.where(np.isfinite(scores[n][t,z]), scores[n][t,z] > thresholds[n], np.nan) for n in names]
    for ax, data, title in zip(axes, maps, ['Injected truth']+[MODEL_LABELS[n] for n in names]):
        ax.imshow(data, origin='lower', vmin=0, vmax=1, cmap='YlGnBu')
        ax.set_title(title, fontsize=9); ax.set_xticks([]); ax.set_yticks([])
    fig.suptitle('Synthetic snapshot | 20 m | 2024-03-30 | white = unknown', fontsize=11)
    fig.savefig(figures/'synthetic_spatial_comparison.png'); plt.close(fig)

    fig, axes = plt.subplots(1, 4, figsize=(10.6, 3.2), layout='constrained')
    # 20 m is available; missing bottom layer remains unknown in NetCDF/CSV.
    depth_index = int(np.flatnonzero(real.depth.values == 20)[0])
    for ax, name in zip(axes, names):
        prediction = real[name+'_prediction'].values[0, depth_index].astype(float)
        prediction[prediction < 0] = np.nan
        ax.imshow(prediction, origin='lower', vmin=0, vmax=1, cmap='YlGnBu', extent=[121.875,123.125,26.875,28.125])
        ax.set_title(MODEL_LABELS[name], fontsize=9)
        ax.set_xlabel('Longitude'); ax.set_ylabel('Latitude')
    fig.suptitle('Real CMEMS workflow only | 2026-09-29 at 20 m | no anomaly truth labels', fontsize=11)
    fig.savefig(figures/'real_candidates.png'); plt.close(fig)

    sensitivity = pd.read_csv(output/'sensitivity.csv')
    fig, axes = plt.subplots(1, 2, figsize=(10.4, 3.6), layout='constrained')
    for i, name in enumerate(names):
        selected = sensitivity[sensitivity.model == name]
        values = selected[selected.experiment == 'threshold_sensitivity'].groupby('target_calibration_fpr').f1.agg(['mean','std'])
        axes[0].errorbar(values.index*100, values['mean'], yerr=values['std'], marker='o', color=COLORS[i], label=MODEL_LABELS[name], capsize=3)
        strength = pd.concat([selected[selected.experiment == 'strength_sensitivity'], frame[frame.model == name].assign(injection_gain=1.)])
        values = strength.groupby('injection_gain').f1.agg(['mean','std'])
        axes[1].errorbar(values.index, values['mean'], yerr=values['std'], marker='o', color=COLORS[i], capsize=3)
    axes[0].set(xlabel='Calibration false-alarm budget (%)', ylabel='Test F1', title='Threshold sensitivity')
    axes[1].set(xlabel='Injected shift multiplier', ylabel='Test F1', title='Signal strength sensitivity')
    axes[0].legend(fontsize=8)
    fig.savefig(figures/'sensitivity.png'); plt.close(fig)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, default=Path('output/ocean_anomaly_experiment'))
    parser.add_argument('--real-input', type=Path, default=Path('data/processed/compound_recent_input.nc'))
    parser.add_argument('--seeds', nargs='+', type=int, default=[42,43,44,45,46])
    args = parser.parse_args(argv)
    if len(args.seeds) < 2:
        parser.error('Use at least two seeds to estimate sample standard deviations')
    output = args.output
    output.mkdir(parents=True, exist_ok=True)
    frame, summary, example = run_synthetic(output, args.seeds)
    real, comparison, audit = run_real(args.real_input, output)
    make_figures(output, frame, summary, example, real)
    provenance = {'experiment_date_local': '2026-11-18', 'seeds': args.seeds,
                  'python': platform.python_version(), 'platform': platform.platform(),
                  'versions': {name: importlib.metadata.version(name) for name in ('numpy','scipy','pandas','scikit-learn','xarray','matplotlib','ocetrac')},
                  'splits': SPLITS, 'synthetic_shape': [540,3,8,10],
                  'forest': {'n_estimators': 200, 'max_samples': 256, 'n_jobs': 1, 'contamination': 'auto'},
                  'calibration_false_alarm_rate': .05,
                  'fixed_p90_baseline_threshold': .9,
                  'source_hashes': {str(p): hashlib.sha256(p.read_bytes()).hexdigest() for p in (Path(__file__), Path(__file__).with_name('multivariate_anomaly.py'))},
                  'labels_used_for_training_or_calibration': False,
                  'test_labels_used_to_select_parameters': False,
                  'main_metrics_scope': 'controlled synthetic perturbation recovery only',
                  'real_input_sha256': audit['sha256']}
    (output/'experiment_manifest.json').write_text(json.dumps(provenance, ensure_ascii=False, indent=2), encoding='utf-8')
    print(summary[['f1_mean', 'average_precision_mean', 'false_positive_rate_mean']].to_string(), flush=True)
    print(comparison.to_string(index=False), flush=True)


if __name__ == '__main__':
    main()
