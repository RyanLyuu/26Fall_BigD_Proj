"""Scientific contract checks for the offline multivariate comparison."""
import unittest

import numpy as np

from data_processing.experiments.multivariate_anomaly import (
    AnomalyScores, DepthSeasonNormalizer, calibrate, cube_values, predictions,
)
from data_processing.experiments.run_anomaly_comparison import SPLITS, synthetic_cube


class MultivariateExperimentTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.ds, cls.background, cls.delta = synthetic_cube(42)
        cls.train = cls.ds.isel(time=slice(*SPLITS['train']))

    def test_injections_are_only_in_held_out_future(self):
        self.assertFalse(self.delta[:450].any())
        self.assertFalse(self.ds.injection_kind.values[:450].any())
        self.assertGreater(self.ds.injection_kind.values[450:].sum(), 0)
        self.assertLess(self.ds.time.values[359], self.ds.time.values[360])
        self.assertLess(self.ds.time.values[449], self.ds.time.values[450])
        finite = np.isfinite(cube_values(self.ds))
        np.testing.assert_allclose(cube_values(self.ds)[finite], (self.background+self.delta)[finite])

    def test_fit_ignores_truth_and_future_and_transform_does_not_mutate(self):
        without_labels = self.train.drop_vars(['injection_kind', 'injection_event_id', 'joint_valid_mask'])
        a = DepthSeasonNormalizer().fit(self.train)
        b = DepthSeasonNormalizer().fit(without_labels)
        for x,y in zip(a.coefficients_, b.coefficients_):
            np.testing.assert_array_equal(x, y)
        coefficients = [x.copy() for x in a.coefficients_]
        future = self.ds.isel(time=slice(450, 455)).copy(deep=True)
        original = cube_values(future).copy()
        a.transform(future)
        np.testing.assert_array_equal(cube_values(future), original)
        future['thetao'] += 1000
        a.transform(future)
        for x,y in zip(a.coefficients_, coefficients):
            np.testing.assert_array_equal(x, y)

    def test_missing_variable_remains_unknown_and_never_normal(self):
        normalizer = DepthSeasonNormalizer().fit(self.train)
        model = AnomalyScores(n_estimators=10).fit(normalizer.transform(self.train))
        test = self.ds.isel(time=slice(450, 451)).copy(deep=True)
        test['ph'].values[0,0,4,4] = np.nan
        scores = model.score(normalizer.transform(test))
        for score in scores.values():
            self.assertTrue(np.isnan(score[0,0,4,4]))
            self.assertEqual(predictions(score, .9)[0,0,4,4], -1)

    def test_missing_training_depth_is_not_extrapolated(self):
        train = self.train.copy(deep=True)
        for variable in ('thetao','o2','ph'):
            train[variable].values[:,2] = np.nan
        normalizer = DepthSeasonNormalizer().fit(train)
        features = normalizer.transform(self.ds.isel(time=slice(450, 451)))
        self.assertTrue(np.isnan(features[:,2]).all())
        self.assertTrue(np.isfinite(features[:,:2]).any())

    def test_schema_units_depth_and_duplicate_time_are_checked(self):
        normalizer = DepthSeasonNormalizer().fit(self.train)
        with self.assertRaises(ValueError):
            normalizer.transform(self.train.isel(depth=[2,1,0]))
        bad = self.train.copy(deep=True)
        bad.thetao.attrs['units'] = 'K'
        with self.assertRaises(ValueError):
            cube_values(bad)
        with self.assertRaises(ValueError):
            cube_values(self.train.isel(time=[0,0]))

    def test_calibration_budget_and_fixed_p90_baseline(self):
        score = np.linspace(0,1,1001)
        scores = {n: score.copy() for n in AnomalyScores.names}
        scores['IsolationForest'][0] = np.nan
        thresholds = calibrate(scores, .05)
        self.assertEqual(thresholds['PercentileP90'], .9)
        for name in ('PercentileMax','Mahalanobis','IsolationForest'):
            finite = np.isfinite(scores[name])
            self.assertLessEqual(float((scores[name][finite] > thresholds[name]).mean()), .05)
        with self.assertRaises(ValueError):
            calibrate(scores, 0.)
        with self.assertRaises(ValueError):
            calibrate({'bad': np.full(20,np.nan)})

    def test_synthetic_generation_and_forest_are_reproducible(self):
        other, _, _ = synthetic_cube(42)
        np.testing.assert_array_equal(cube_values(self.ds), cube_values(other))
        values = DepthSeasonNormalizer().fit(self.train).transform(self.train)[:4]
        a = AnomalyScores(seed=42, n_estimators=10).fit(values).score(values)
        b = AnomalyScores(seed=42, n_estimators=10).fit(values).score(values)
        for name in a:
            np.testing.assert_array_equal(a[name], b[name])


if __name__ == '__main__':
    unittest.main()
