"""Reproduce controlled joint-extreme comparisons and a CMEMS spatial example.

Run from the project root:
    python -m data_processing.experiments.run_copula_comparison
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib import font_manager
from matplotlib.ticker import NullLocator
import numpy as np
import pandas as pd
from scipy.stats import norm
import xarray as xr

from .copula_models import (
    EllipticalCopula, brier_score_constant, draw_copula, fit_gaussian,
    fit_student, physical_observations,
)


ROOT = Path(__file__).resolve().parents[2]
SCENARIOS = {
    "independent": ("gaussian", 0., None, "独立结构"),
    "gaussian": ("gaussian", .6, None, "Gaussian 依赖"),
    "student": ("student", .6, 4., "t 型尾部依赖"),
}
MODELS = ["Independence", "Empirical", "Gaussian", "StudentT"]
LABELS = {"Independence": "独立假设", "Empirical": "经验联合频率",
          "Gaussian": "Gaussian Copula", "StudentT": "t-Copula"}
COLORS = {"Independence": "#9AA4B2", "Empirical": "#D69425",
          "Gaussian": "#347AB8", "StudentT": "#AD455D"}
QUANTILES = [.9, .95, .975, .99]
SAMPLE_SIZES = [300, 1000, 3000]


def configure_plots():
    font = Path("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc")
    if font.exists():
        font_manager.fontManager.addfont(str(font))
        plt.rcParams["font.family"] = [font_manager.FontProperties(fname=font).get_name(), "DejaVu Sans"]
    plt.rcParams.update({
        "font.size": 10, "axes.titlesize": 11, "axes.labelsize": 10,
        "axes.spines.top": False, "axes.spines.right": False,
        "axes.edgecolor": "#C6CDD7", "text.color": "#202B3C",
        "axes.labelcolor": "#202B3C", "xtick.color": "#445166",
        "ytick.color": "#445166", "axes.unicode_minus": False,
        "savefig.dpi": 240, "figure.facecolor": "white",
    })


def summarize(raw: pd.DataFrame, seed: int) -> pd.DataFrame:
    rows = []
    for key, group in raw.groupby(["scenario", "n_train", "q", "model"], sort=True):
        error = group.prediction.to_numpy() - group.truth.to_numpy()
        rng = np.random.default_rng(np.random.SeedSequence([seed, len(rows), 992]))
        resampled = error[rng.integers(0, len(error), (3000, len(error)))]
        ci = np.quantile(np.sqrt(np.mean(resampled**2, axis=1)), [.025, .975])
        rows.append(dict(zip(["scenario", "n_train", "q", "model"], key)) | {
            "truth": float(group.truth.iloc[0]),
            "prediction_mean": float(group.prediction.mean()),
            "prediction_sd": float(group.prediction.std()),
            "bias": float(error.mean()), "mae": float(np.abs(error).mean()),
            "rmse": float(np.sqrt(np.mean(error**2))),
            "rmse_ci_low": float(ci[0]), "rmse_ci_high": float(ci[1]),
            "relative_bias_pct": float(100*error.mean()/group.truth.iloc[0]),
            "zero_fraction": float(np.mean(group.prediction == 0)),
            "brier_mean": float(group.brier.mean()), "repetitions": len(group),
        })
    return pd.DataFrame(rows)


def controlled_comparison(out: Path, seed: int, repeats: int, test_size: int):
    records, parameters, truth_rows, sample_rows = [], [], [], []
    stored_samples = {}
    for scenario_index, (name, (family, rho, df, _)) in enumerate(SCENARIOS.items()):
        truth_model = EllipticalCopula(family, rho, df)
        truth = {q: truth_model.joint_survival(q) for q in QUANTILES}
        test_rng = np.random.default_rng(np.random.SeedSequence([seed, scenario_index, 918]))
        test = draw_copula(family, rho, test_size, test_rng, df=df or 4)
        stored_samples[f"{name}_test_uv"] = test
        observed = {q: float(((test[:, 0]>q) & (test[:, 1]>q)).mean()) for q in QUANTILES}
        for q in QUANTILES:
            truth_rows.append({"scenario": name, "q": q, "joint_probability": truth[q],
                               "independent_probability": (1-q)**2,
                               "lmf": truth[q]/(1-q)**2,
                               "test_frequency": observed[q], "test_size": test_size})
        for repetition in range(repeats):
            train_rng = np.random.default_rng(np.random.SeedSequence([seed, scenario_index, repetition, 14]))
            full_train = draw_copula(family, rho, max(SAMPLE_SIZES), train_rng, df=df or 4)
            stored_samples[f"{name}_train_{repetition:02d}_uv"] = full_train
            for n in SAMPLE_SIZES:
                train = full_train[:n]
                physical = physical_observations(train)
                fitted = {"Gaussian": fit_gaussian(physical), "StudentT": fit_student(physical)}
                for model_name, model in fitted.items():
                    parameters.append({"scenario": name, "repetition": repetition,
                                       "n_train": n, "model": model_name,
                                       "rho": model.rho, "df": model.df,
                                       "tail_dependence": model.upper_tail_dependence()})
                for q in QUANTILES:
                    predictions = {"Independence": (1-q)**2,
                                   "Empirical": float(((train[:,0]>q) & (train[:,1]>q)).mean())}
                    predictions.update({label: model.joint_survival(q) for label, model in fitted.items()})
                    for model, prediction in predictions.items():
                        records.append({"scenario": name, "repetition": repetition,
                                        "n_train": n, "q": q, "model": model,
                                        "truth": truth[q], "prediction": prediction,
                                        "test_frequency": observed[q],
                                        "brier": brier_score_constant(prediction, observed[q])})
                if repetition == 0 and n == 1000:
                    for (temperature, negative_oxygen), uv in zip(physical, train):
                        sample_rows.append({"scenario": name, "temperature_c": temperature,
                                            "oxygen_mmol_m3": -negative_oxygen,
                                            "u_temperature": uv[0], "v_low_oxygen": uv[1]})
        # Short terminal progress is not written into any report or output file.
        print(f"Completed {name}: {repeats} replicates at {SAMPLE_SIZES}", flush=True)
    raw = pd.DataFrame(records)
    raw.to_csv(out/"replicate_results.csv", index=False)
    summary = summarize(raw, seed)
    summary.to_csv(out/"comparison_summary.csv", index=False)
    pd.DataFrame(parameters).to_csv(out/"fitted_parameters.csv", index=False)
    pd.DataFrame(truth_rows).to_csv(out/"known_probabilities.csv", index=False)
    pd.DataFrame(sample_rows).to_csv(out/"controlled_example.csv", index=False)
    np.savez_compressed(out/"controlled_samples.npz", **stored_samples)
    return raw, summary, pd.DataFrame(parameters)


def cmems_example(out: Path, source: Path):
    """Train-day spatial distribution and next-day equal-grid proportion at 20 m."""
    with xr.open_dataset(source) as ds:
        ds = ds.sel(depth=20).isel(time=slice(0, 2)).load()
    if ds.sizes["time"] != 2:
        raise ValueError("The CMEMS application needs the two dated spatial slices")
    rows = []
    for day in range(2):
        for j, lat in enumerate(ds.latitude.values):
            for k, lon in enumerate(ds.longitude.values):
                temperature = float(ds.thetao.values[day,j,k])
                oxygen = float(ds.o2.values[day,j,k])
                if np.isfinite(temperature) and np.isfinite(oxygen):
                    rows.append({"date": str(ds.time.values[day])[:10], "depth_m": 20,
                                 "latitude": float(lat), "longitude": float(lon),
                                 "temperature_c": temperature, "oxygen_mmol_m3": oxygen})
    data = pd.DataFrame(rows)
    data.to_csv(out/"cmems_paired_cells.csv", index=False)
    dates = sorted(data.date.unique())
    train, test = [data.loc[data.date.eq(date)] for date in dates]
    if len(train) < 10 or len(test) < 10:
        raise ValueError("At least ten paired cells per date are required")
    physical = np.column_stack([train.temperature_c, -train.oxygen_mmol_m3])
    fitted = {"Gaussian": fit_gaussian(physical), "StudentT": fit_student(physical)}
    rows = []
    for q in [.8, .9]:
        t_threshold = float(np.quantile(train.temperature_c, q))
        o_threshold = float(np.quantile(train.oxygen_mmol_m3, 1-q))
        train_count = int(((train.temperature_c>t_threshold) & (train.oxygen_mmol_m3<o_threshold)).sum())
        test_count = int(((test.temperature_c>t_threshold) & (test.oxygen_mmol_m3<o_threshold)).sum())
        predictions = {"Independence": (1-q)**2, "Empirical": train_count/len(train)}
        predictions.update({label: model.joint_survival(q) for label, model in fitted.items()})
        for label, prediction in predictions.items():
            model = fitted.get(label)
            rows.append({"model": label, "q": q, "prediction": prediction,
                         "temperature_threshold_c": t_threshold,
                         "oxygen_threshold_mmol_m3": o_threshold,
                         "train_date": dates[0], "test_date": dates[1],
                         "n_train_cells": len(train), "n_test_cells": len(test),
                         "train_joint_count": train_count, "test_joint_count": test_count,
                         "test_joint_fraction": test_count/len(test),
                         "rho": model.rho if model else None,
                         "df": model.df if model else None})
    application = pd.DataFrame(rows)
    application.to_csv(out/"cmems_application.csv", index=False)
    return data, application


def figures(out: Path, summary: pd.DataFrame, parameters: pd.DataFrame,
            cmems_data: pd.DataFrame, application: pd.DataFrame):
    configure_plots()
    target = out/"figures"
    target.mkdir(exist_ok=True)
    sample = pd.read_csv(out/"controlled_example.csv")
    fig, axes = plt.subplots(1, 3, figsize=(10.8, 3.3), sharex=True, sharey=True)
    t_threshold, o_threshold = 25+2*norm.ppf(.95), 210-12*norm.ppf(.95)
    for ax, (scenario, (_, _, _, title)) in zip(axes, SCENARIOS.items()):
        data = sample[sample.scenario.eq(scenario)]
        extreme = (data.temperature_c>t_threshold) & (data.oxygen_mmol_m3<o_threshold)
        ax.scatter(data.temperature_c, data.oxygen_mmol_m3, s=5, alpha=.27, c="#7C9EB9", edgecolors="none")
        ax.scatter(data.loc[extreme, "temperature_c"], data.loc[extreme, "oxygen_mmol_m3"],
                   s=13, c=COLORS["StudentT"], alpha=.85, edgecolors="none")
        ax.axvline(t_threshold, color="#777", ls="--", lw=.8)
        ax.axhline(o_threshold, color="#777", ls="--", lw=.8)
        ax.set(title=title, xlabel="温度  °C", xlim=(18, 32), ylim=(165, 255))
    axes[0].set_ylabel("溶解氧  mmol m⁻³")
    fig.tight_layout()
    fig.savefig(target/"01_dependence_samples.png", bbox_inches="tight")
    plt.close(fig)

    fig, axes = plt.subplots(1, 3, figsize=(10.8, 3.4), sharey=True)
    chosen = summary[(summary.n_train == 1000) & (summary.q == .99)]
    upper_limit = float((chosen.prediction_mean+chosen.prediction_sd.fillna(0)).max()*100*1.16)
    for ax, (scenario, (_, _, _, title)) in zip(axes, SCENARIOS.items()):
        group = chosen[chosen.scenario.eq(scenario)].set_index("model")
        x = np.arange(4)
        mean = group.loc[MODELS, "prediction_mean"].to_numpy()*100
        sd = group.loc[MODELS, "prediction_sd"].fillna(0).to_numpy()*100
        ax.bar(x, mean, color=[COLORS[m] for m in MODELS], width=.65)
        ax.errorbar(x, mean, yerr=sd, fmt="none", ecolor="#364457", capsize=3, lw=1)
        ax.axhline(group.truth.iloc[0]*100, c="#172B45", ls="--", lw=1.2, label="已知真值")
        ax.set_xticks(x, ["独立", "经验", "Gaussian", "t-Copula"], rotation=10)
        ax.set_title(title)
        ax.set_ylim(0, upper_limit)
        for position, value in zip(x, mean):
            ax.annotate(f"{value:.3f}", (position,value), xytext=(0,4),
                        textcoords="offset points", ha="center", fontsize=8,
                        bbox={"facecolor":"white", "edgecolor":"none", "alpha":.8, "pad":.3})
        ax.grid(axis="y", alpha=.13)
        ax.set_axisbelow(True)
    axes[0].set_ylabel("联合概率  %")
    axes[2].legend(frameon=False, loc="upper left", fontsize=9)
    fig.tight_layout()
    fig.savefig(target/"02_joint_probability.png", bbox_inches="tight")
    plt.close(fig)

    fig, axes = plt.subplots(1, 3, figsize=(10.8, 3.5), sharey=False)
    for ax, (scenario, (_, _, _, title)) in zip(axes, SCENARIOS.items()):
        for model in MODELS:
            group = summary[(summary.scenario == scenario) & (summary.q == .99) & (summary.model == model)].sort_values("n_train")
            ax.plot(group.n_train, group.rmse*100, color=COLORS[model], marker="o", ms=4, label=LABELS[model])
            ax.fill_between(group.n_train, group.rmse_ci_low*100, group.rmse_ci_high*100,
                            color=COLORS[model], alpha=.1)
        ax.set(title=title, xlabel="训练样本数", xscale="log")
        ax.set_xticks(SAMPLE_SIZES, [str(n) for n in SAMPLE_SIZES])
        ax.xaxis.set_minor_locator(NullLocator())
        ax.grid(alpha=.17)
        ax.set_ylim(bottom=0)
    axes[0].set_ylabel("联合概率 RMSE  百分点")
    handles, labels = axes[0].get_legend_handles_labels()
    fig.legend(handles, labels, loc="lower center", ncol=4, frameon=False,
               bbox_to_anchor=(.5,-.04), fontsize=9)
    fig.tight_layout(rect=(0,.06,1,1))
    fig.savefig(target/"03_sample_size_rmse.png", bbox_inches="tight")
    plt.close(fig)

    fig, axes = plt.subplots(1, 2, figsize=(10.8, 3.65))
    q_grid = np.array([.9,.925,.95,.975,.99,.995,.999])
    true_gaussian = EllipticalCopula("gaussian", .6)
    true_student = EllipticalCopula("student", .6, 4)
    axes[0].plot(q_grid, 1-q_grid, c=COLORS["Independence"], label="独立结构")
    for model, label, color in [(true_gaussian,"Gaussian 真值",COLORS["Gaussian"]),
                                 (true_student,"t 型真值",COLORS["StudentT"])]:
        axes[0].plot(q_grid, [model.joint_survival(q)/(1-q) for q in q_grid],
                     marker="o", ms=3, c=color, label=label)
    axes[0].axhline(true_student.upper_tail_dependence(), c=COLORS["StudentT"],
                    ls=":", lw=1, label="t 型渐近尾依赖")
    axes[0].set(title="同一相关参数下的尾部共现", xlabel="边际分位数 q",
                ylabel="P（低氧越阈值 | 高温越阈值）", ylim=(0,.55))
    axes[0].grid(alpha=.15)
    axes[0].legend(frameon=False, fontsize=8)
    group = summary[(summary.scenario == "student") & (summary.n_train == 1000)]
    for model in MODELS:
        values = group[group.model.eq(model)].sort_values("q")
        axes[1].plot(values.q, values.rmse/values.truth*100, marker="o", ms=4,
                     label=LABELS[model], c=COLORS[model])
    axes[1].set(title="t 型场景的阈值敏感性", xlabel="边际分位数 q", ylabel="相对 RMSE  %")
    axes[1].grid(alpha=.15)
    axes[1].legend(frameon=False, fontsize=8)
    fig.tight_layout()
    fig.savefig(target/"04_tail_comparison.png", bbox_inches="tight")
    plt.close(fig)

    fig, axes = plt.subplots(1, 2, figsize=(10.8, 3.7), gridspec_kw={"width_ratios":[1.1,1]})
    row = application[(application.q == .8) & (application.model == "Empirical")].iloc[0]
    for date, marker, color in zip(sorted(cmems_data.date.unique()), ["o","^"], ["#347AB8", "#AD455D"]):
        data = cmems_data[cmems_data.date.eq(date)]
        axes[0].scatter(data.temperature_c, data.oxygen_mmol_m3, s=29, marker=marker,
                        color=color, alpha=.8, label=date, edgecolors="white", linewidths=.4)
    axes[0].axvline(row.temperature_threshold_c, ls="--", c="#777", lw=1)
    axes[0].axhline(row.oxygen_threshold_mmol_m3, ls="--", c="#777", lw=1)
    axes[0].set(xlabel="温度  °C", ylabel="溶解氧  mmol m⁻³", title="20 m 深度的配对格点")
    axes[0].legend(frameon=False, fontsize=8)
    data = application[application.q.eq(.8)].set_index("model")
    axes[1].bar(np.arange(4), data.loc[MODELS,"prediction"]*100,
                color=[COLORS[m] for m in MODELS], width=.65)
    axes[1].axhline(row.test_joint_fraction*100, ls="--", c="#172B45", label="次日格点共现比例")
    axes[1].set_xticks(np.arange(4), ["独立", "经验", "Gaussian", "t-Copula"], rotation=10)
    axes[1].set(ylabel="空间共现概率  %", title="80% 与 20% 空间分位阈值")
    axes[1].legend(frameon=False, fontsize=8)
    axes[1].grid(axis="y", alpha=.15)
    axes[1].set_axisbelow(True)
    fig.tight_layout()
    fig.savefig(target/"05_cmems_application.png", bbox_inches="tight")
    plt.close(fig)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT/"output/ocean_copula_experiment")
    parser.add_argument("--cmems-input", type=Path, default=ROOT/"data/processed/compound_recent_input.nc")
    parser.add_argument("--seed", type=int, default=20261118)
    parser.add_argument("--repeats", type=int, default=30)
    parser.add_argument("--test-size", type=int, default=100000)
    args = parser.parse_args()
    if args.repeats < 2 or args.test_size < 1000:
        parser.error("Use at least two replicates and 1000 held-out samples")
    args.output.mkdir(parents=True, exist_ok=True)
    settings = {"seed": args.seed, "repetitions": args.repeats,
                "training_sizes": SAMPLE_SIZES, "held_out_size_per_scenario": args.test_size,
                "quantiles": QUANTILES, "copula_rho": .6, "student_df": 4,
                "student_fitted_df_bounds": [2.01,200],
                "temperature_margin_mean_sd": [25,2],
                "oxygen_margin_mean_sd": [210,12],
                "main_experiment_margins": "known Gaussian margins; rank-based copula fit",
                "tail_integration_absolute_tolerance": 1e-11}
    (args.output/"experiment_settings.json").write_text(json.dumps(settings, indent=2)+"\n")
    _, summary, parameters = controlled_comparison(args.output, args.seed, args.repeats, args.test_size)
    cmems_data, application = cmems_example(args.output, args.cmems_input)
    figures(args.output, summary, parameters, cmems_data, application)
    print(f"Saved comparison tables and five figures in {args.output}")


if __name__ == "__main__":
    main()
