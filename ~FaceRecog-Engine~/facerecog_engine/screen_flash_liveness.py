"""screen_flash_liveness.py — Active screen-flash reflectance liveness check.

Ported from MajestyGuard daemon. Deliberately varies screen luminance in a
randomized, runtime-generated pattern and checks whether observed face-ROI
brightness correlates with it — a different class of defense than passive
frame checks because pre-recorded replays cannot predict the runtime sequence.
"""
from __future__ import annotations

import random
from dataclasses import dataclass
from typing import Optional, Sequence

import numpy as np


def generate_flash_sequence(n_steps: int, rng: Optional[random.Random] = None) -> list[float]:
    """Generate a randomized screen luminance sequence (0.1-0.9) with min consecutive gap."""
    if n_steps < 2:
        raise ValueError("n_steps must be >= 2 to compute a correlation")
    r = rng if rng is not None else random.SystemRandom()
    min_gap = 0.3
    seq = [r.uniform(0.1, 0.9)]
    for _ in range(n_steps - 1):
        prev = seq[-1]
        candidates = [v / 100.0 for v in range(10, 91) if abs(v / 100.0 - prev) >= min_gap]
        seq.append(r.choice(candidates) if candidates else r.uniform(0.1, 0.9))
    return seq


@dataclass(frozen=True)
class ReflectanceResult:
    correlation: float
    best_lag: int
    consistent: bool


def _pearson(a: Sequence[float], b: Sequence[float]) -> float:
    a_arr = np.asarray(a, dtype=np.float64)
    b_arr = np.asarray(b, dtype=np.float64)
    if a_arr.std() < 1e-9 or b_arr.std() < 1e-9:
        return 0.0
    return float(np.corrcoef(a_arr, b_arr)[0, 1])


def score_reflectance(
    screen_sequence: Sequence[float],
    observed_brightness: Sequence[float],
    *,
    max_lag: int = 2,
    min_correlation: float = 0.5,
) -> ReflectanceResult:
    """Correlate known screen luminance sequence against observed face-ROI brightness."""
    n = len(screen_sequence)
    if len(observed_brightness) != n:
        raise ValueError("screen_sequence and observed_brightness must be the same length")
    if n < 2:
        raise ValueError("need at least 2 samples to compute a correlation")

    best_corr = -1.0
    best_lag = 0
    for lag in range(0, min(max_lag, n - 1) + 1):
        if lag == 0:
            corr = _pearson(screen_sequence, observed_brightness)
        else:
            corr = _pearson(screen_sequence[: n - lag], observed_brightness[lag:])
        if corr > best_corr:
            best_corr = corr
            best_lag = lag

    return ReflectanceResult(
        correlation=best_corr,
        best_lag=best_lag,
        consistent=best_corr >= min_correlation,
    )
