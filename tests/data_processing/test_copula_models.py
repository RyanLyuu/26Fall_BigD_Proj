"""Scientific checks for the joint-tail probability experiment."""
import unittest

import numpy as np
from scipy.stats import multivariate_t, norm, t

from data_processing.experiments.copula_models import (
    EllipticalCopula, draw_copula, fit_gaussian, fit_student,
    physical_observations, pseudo_observations,
)


class CopulaTests(unittest.TestCase):
    def test_independent_gaussian_tail_and_extreme_tail(self):
        model = EllipticalCopula("gaussian", 0)
        for u, v in [(0.9, 0.95), (0.99, 0.99), (0.9999, 0.9999)]:
            self.assertAlmostEqual(model.joint_survival(u, v), (1-u)*(1-v), delta=1e-11)

    def test_student_tail_against_independent_bivariate_cdf_implementation(self):
        # Symmetry turns an upper-tail integral into a lower-tail CDF.
        model = EllipticalCopula("student", .6, 4)
        x = -t.ppf([.95, .975], 4)
        expected = multivariate_t.cdf(x, shape=[[1,.6],[.6,1]], df=4,
                                     maxpts=1000000, random_state=np.random.default_rng(7))
        self.assertAlmostEqual(model.joint_survival(.95, .975), expected, delta=1e-6)

    def test_student_density_matches_scipy(self):
        uv = np.array([[.1,.2], [.5,.6], [.95,.99]])
        z = t.ppf(uv, 4)
        expected = multivariate_t.logpdf(z, shape=[[1,.6],[.6,1]], df=4) - t.logpdf(z,4).sum(axis=1)
        np.testing.assert_allclose(EllipticalCopula("student",.6,4).log_density(uv), expected, atol=1e-12)

    def test_probability_bounds_symmetry_and_monotonicity(self):
        for model in [EllipticalCopula("gaussian", .7), EllipticalCopula("student", -.4, 4)]:
            self.assertAlmostEqual(model.joint_survival(.9, .97), model.joint_survival(.97, .9), places=10)
            values = [model.joint_survival(q) for q in [.8,.9,.95,.99]]
            self.assertTrue(all(a>b for a,b in zip(values,values[1:])))
            self.assertTrue(0 < values[-1] < .01)

    def test_physical_orientation_and_rank_invariance(self):
        uv = draw_copula("student", .6, 100, np.random.default_rng(17))
        physical = physical_observations(uv)
        np.testing.assert_allclose(pseudo_observations(uv), pseudo_observations(physical))
        self.assertTrue(np.all(np.diff(np.sort(physical[:,1]))>0))
        self.assertAlmostEqual(float(physical[0,0]), 25+2*norm.ppf(uv[0,0]))
        self.assertAlmostEqual(float(physical[0,1]), -(210-12*norm.ppf(uv[0,1])))

    def test_joint_fit_recovers_dependence_and_shared_tail_scale(self):
        uv = draw_copula("student", .65, 5000, np.random.default_rng(812), df=4)
        model = fit_student(physical_observations(uv))
        self.assertLess(abs(model.rho-.65), .05)
        self.assertTrue(2.5 < model.df < 6)
        self.assertGreater(model.upper_tail_dependence(), .2)
        gaussian = fit_gaussian(physical_observations(uv))
        self.assertEqual(gaussian.upper_tail_dependence(), 0)
        self.assertLess(gaussian.joint_survival(.99), model.joint_survival(.99))

    def test_missing_pairs_and_invalid_inputs(self):
        a = np.arange(24,dtype=float).reshape(12,2)
        a[0,0] = np.nan
        self.assertEqual(pseudo_observations(a).shape,(11,2))
        with self.assertRaises(ValueError):
            pseudo_observations(np.ones((15,2)))
        with self.assertRaises(ValueError):
            pseudo_observations(np.arange(20))
        with self.assertRaises(ValueError):
            EllipticalCopula("student", .6)
        with self.assertRaises(ValueError):
            EllipticalCopula("gaussian", .6).joint_survival(1)


if __name__ == "__main__":
    unittest.main()
