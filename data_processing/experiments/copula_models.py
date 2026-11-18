"""Bivariate copulas for joint high-temperature and low-oxygen probability.

Both coordinates are oriented toward the extreme: U = F_T(T),
V = F_{-O}(-O). The fitting sample is converted to pseudo-observations;
probability arguments always refer to marginal percentiles, not raw units.
"""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np
from scipy.integrate import quad
from scipy.optimize import minimize, minimize_scalar
from scipy.special import gammaln
from scipy.stats import kendalltau, norm, rankdata, t


def paired_sample(values: np.ndarray, min_size: int = 10) -> np.ndarray:
    values = np.asarray(values, dtype=float)
    if values.ndim != 2 or values.shape[1] != 2:
        raise ValueError("Expected an n by 2 array of paired observations")
    values = values[np.isfinite(values).all(axis=1)]
    if len(values) < min_size:
        raise ValueError(f"At least {min_size} finite paired observations are required")
    if np.any(np.ptp(values, axis=0) == 0):
        raise ValueError("Both marginal variables must vary")
    return values


def pseudo_observations(values: np.ndarray) -> np.ndarray:
    values = paired_sample(values)
    return np.column_stack([
        (rankdata(values[:, j], method="average") - 0.5) / len(values)
        for j in range(2)
    ])


def gaussian_log_density(uv: np.ndarray, rho: float) -> np.ndarray:
    z = norm.ppf(uv)
    z1, z2 = z.T
    determinant = 1.0 - rho * rho
    return (-0.5 * np.log(determinant)
            - (rho * rho * (z1*z1 + z2*z2) - 2*rho*z1*z2) / (2*determinant))


def student_log_density(uv: np.ndarray, rho: float, df: float) -> np.ndarray:
    z1, z2 = t.ppf(uv, df).T
    determinant = 1.0 - rho*rho
    distance = (z1*z1 - 2*rho*z1*z2 + z2*z2) / determinant
    joint = (gammaln((df+2)/2) - gammaln(df/2)
             - np.log(df*np.pi) - 0.5*np.log(determinant)
             - ((df+2)/2)*np.log1p(distance/df))
    return joint - t.logpdf(z1, df) - t.logpdf(z2, df)


def _check_thresholds(u: float, v: float) -> tuple[float, float]:
    u, v = float(u), float(v)
    if not (0 < u < 1 and 0 < v < 1):
        raise ValueError("Marginal percentiles must lie strictly between zero and one")
    return u, v


@dataclass(frozen=True)
class EllipticalCopula:
    family: str
    rho: float
    df: float | None = None

    def __post_init__(self):
        if self.family not in {"gaussian", "student"}:
            raise ValueError("Unknown copula family")
        if not -1 < self.rho < 1:
            raise ValueError("Correlation must lie strictly between minus one and one")
        if self.family == "student" and (self.df is None or self.df <= 0):
            raise ValueError("A Student copula needs positive degrees of freedom")

    def joint_survival(self, u: float, v: float | None = None) -> float:
        """P(U > u, V > v), by deterministic one-dimensional integration.

        Conditional normal / Student distributions avoid subtracting nearly
        equal bivariate CDF values in the rare-event tail.
        """
        u, v = _check_thresholds(u, u if v is None else v)
        rho = self.rho
        if self.family == "gaussian":
            x, y = norm.ppf([u, v])
            scale = np.sqrt(1-rho*rho)

            def integrand(s):
                return norm.pdf(s) * norm.sf((y-rho*s)/scale)
        else:
            df = float(self.df)
            x, y = t.ppf([u, v], df)

            def integrand(s):
                scale = np.sqrt((df+s*s)*(1-rho*rho)/(df+1))
                return t.pdf(s, df) * t.sf((y-rho*s)/scale, df+1)

        probability, error = quad(integrand, x, np.inf, epsabs=1e-11,
                                  epsrel=1e-8, limit=150)
        if error > max(1e-8, probability*1e-5):
            raise ArithmeticError("Joint-tail quadrature did not meet its error tolerance")
        return float(np.clip(probability, max(0, 1-u-v), min(1-u, 1-v)))

    def log_density(self, uv: np.ndarray) -> np.ndarray:
        uv = np.asarray(uv, dtype=float)
        if np.any((uv <= 0) | (uv >= 1)):
            raise ValueError("Copula coordinates must lie strictly between zero and one")
        if self.family == "gaussian":
            return gaussian_log_density(uv, self.rho)
        return student_log_density(uv, self.rho, float(self.df))

    def upper_tail_dependence(self) -> float:
        if self.family == "gaussian":
            return 0.0
        df = float(self.df)
        return float(2*t.sf(np.sqrt((df+1)*(1-self.rho)/(1+self.rho)), df+1))


def fit_gaussian(values: np.ndarray) -> EllipticalCopula:
    uv = pseudo_observations(values)
    z1, z2 = norm.ppf(uv).T
    n = len(uv)
    sum_squares, sum_cross = np.sum(z1*z1+z2*z2), np.sum(z1*z2)

    def negative_log_likelihood(rho):
        determinant = 1-rho*rho
        return n*.5*np.log(determinant) + (rho*rho*sum_squares-2*rho*sum_cross)/(2*determinant)

    result = minimize_scalar(negative_log_likelihood, bounds=(-.985, .985),
                             method="bounded", options={"xatol": 1e-9})
    if not result.success:
        raise RuntimeError("Gaussian copula estimation failed")
    return EllipticalCopula("gaussian", float(result.x))


def fit_student(values: np.ndarray) -> EllipticalCopula:
    uv = pseudo_observations(values)
    initial_rho = float(np.clip(np.sin(np.pi*kendalltau(uv[:, 0], uv[:, 1]).statistic/2), -.95, .95))

    def negative_log_likelihood(parameters):
        rho, log_df = parameters
        value = -np.sum(student_log_density(uv, rho, np.exp(log_df)))
        return float(value) if np.isfinite(value) else 1e100

    bounds = [(-.985, .985), (np.log(2.01), np.log(200.0))]
    candidates = [minimize(negative_log_likelihood, [initial_rho, np.log(df)],
                           method="L-BFGS-B", bounds=bounds,
                           options={"maxiter": 180, "ftol": 1e-10})
                  for df in (4.0, 30.0)]
    successful = [result for result in candidates if result.success and np.isfinite(result.fun)]
    if not successful:
        raise RuntimeError("Student copula estimation failed to converge")
    best = min(successful, key=lambda result: result.fun)
    return EllipticalCopula("student", float(best.x[0]), float(np.exp(best.x[1])))


def draw_copula(family: str, rho: float, size: int, rng: np.random.Generator,
                df: float = 4.0) -> np.ndarray:
    z = rng.multivariate_normal([0., 0.], [[1., rho], [rho, 1.]], size=size)
    if family == "gaussian":
        uv = norm.cdf(z)
    elif family == "student":
        z /= np.sqrt(rng.chisquare(df, size=size)/df)[:, None]
        uv = t.cdf(z, df)
    else:
        raise ValueError("Unknown sampling family")
    return np.clip(uv, np.finfo(float).eps, 1-np.finfo(float).eps)


def physical_observations(uv: np.ndarray) -> np.ndarray:
    """Identical Gaussian margins in all controlled scenarios: T and -O2."""
    z = norm.ppf(uv)
    return np.column_stack([25+2*z[:, 0], -(210-12*z[:, 1])])


def brier_score_constant(probability: float, observed_frequency: float) -> float:
    return float(observed_frequency*(1-probability)**2
                 + (1-observed_frequency)*probability**2)
