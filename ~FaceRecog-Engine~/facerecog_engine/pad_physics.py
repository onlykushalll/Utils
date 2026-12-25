"""Physics-based Presentation Attack Detection (PAD) and calibrated Bayesian fusion.

Pure NumPy/math port of FocusBuddy's `src/lib/faceSecurity/padPhysics.ts`:
- True 64-bit dual-half perceptual dHash replay detection
- Rolling-shutter OLED PWM & screen pixel-grid 1D-DFT banding detection
- Multi-ROI POS (Plane-Orthogonal-to-Skin) rPPG + background flicker rejection
- Split-Screen Chromatic Photometric Stereo challenge-response
- Reliability-aware Bayesian log-odds fusion with non-overridable hard physics vetoes
"""
from __future__ import annotations

import math
import random
from dataclasses import dataclass
from typing import Mapping, Sequence

import numpy as np

RGBTriplet = tuple[float, float, float]
DHash64 = tuple[int, int]


@dataclass(frozen=True)
class LayerEvidence:
    score: float       # 0.0 (spoof) - 1.0 (live)
    reliability: float # 0.0 (unmeasured) - 1.0 (high confidence)


@dataclass(frozen=True)
class LivenessFusionResult:
    score: float
    log_odds: float
    vetoed: bool
    veto_reasons: list[str]


@dataclass(frozen=True)
class ScreenBandingResult:
    row_peak_ratio: float
    col_peak_ratio: float
    score: float
    reliability: float


@dataclass(frozen=True)
class POSResult:
    measured: bool
    cardiac_power_ratio: float
    cheek_coherence: float
    background_match: bool
    score: float
    reliability: float


@dataclass(frozen=True)
class ParallaxResult:
    measured: bool
    yaw_delta: float
    residual: float
    score: float
    reliability: float


@dataclass(frozen=True)
class ChromaticStereoResult:
    measured: bool
    correlation: float
    contrast_3d: float
    score: float
    reliability: float


def _clamp(v: float, lo: float, hi: float) -> float:
    return lo if v < lo else hi if v > hi else v


def _logit(p: float) -> float:
    c = _clamp(p, 0.02, 0.98)
    return math.log(c / (1.0 - c))


def _sigmoid(x: float) -> float:
    if x >= 18.0:
        return 1.0
    if x <= -18.0:
        return 0.0
    return 1.0 / (1.0 + math.exp(-x))


def _solve_3x3(A: list[list[float]], b: list[float]) -> list[float] | None:
    """Gaussian elimination with partial pivoting for 3x3 normal equations."""
    M = [
        [A[0][0], A[0][1], A[0][2], b[0]],
        [A[1][0], A[1][1], A[1][2], b[1]],
        [A[2][0], A[2][1], A[2][2], b[2]],
    ]
    for col in range(3):
        pivot_row = max(range(col, 3), key=lambda r: abs(M[r][col]))
        if abs(M[pivot_row][col]) < 1e-8:
            return None
        if pivot_row != col:
            M[col], M[pivot_row] = M[pivot_row], M[col]
        diag = M[col][col]
        for c in range(col, 4):
            M[col][c] /= diag
        for r in range(3):
            if r == col:
                continue
            factor = M[r][col]
            for c in range(col, 4):
                M[r][c] -= factor * M[col][c]
    return [M[0][3], M[1][3], M[2][3]]


def compute_planar_parallax_residual(
    ref_anchors: Sequence[tuple[float, float]],
    cur_anchors: Sequence[tuple[float, float]],
    ref_protruding: Sequence[tuple[float, float]],
    cur_protruding: Sequence[tuple[float, float]],
    *,
    yaw_delta: float,
    eye_span: float,
    min_yaw_delta: float = 0.035,
    reliability_scale: float = 1.0,
) -> ParallaxResult:
    """2D planar-affine non-planar 3D parallax check (ported from FocusBuddy padPhysics.ts).

    Fits a single 2D affine plane mapping coplanar outer anchors from ref -> cur,
    then measures the eye-span-normalized median residual of protruding 3D points
    (e.g. nose tip, lip center). Flat photos & screens obey a single 2D plane even
    when tilted or rocked; real 3D heads rotating slightly produce genuine residual.
    """
    if (
        len(ref_anchors) < 3
        or len(cur_anchors) != len(ref_anchors)
        or not ref_protruding
        or len(cur_protruding) != len(ref_protruding)
        or eye_span < 1e-3
    ):
        return ParallaxResult(False, yaw_delta, 0.0, 0.5, 0.0)

    if abs(yaw_delta) < min_yaw_delta:
        return ParallaxResult(False, abs(yaw_delta), 0.0, 0.5, 0.0)

    xtx = [[0.0, 0.0, 0.0], [0.0, 0.0, 0.0], [0.0, 0.0, 0.0]]
    xty_x = [0.0, 0.0, 0.0]
    xty_y = [0.0, 0.0, 0.0]
    for p, q in zip(ref_anchors, cur_anchors):
        row = (float(p[0]), float(p[1]), 1.0)
        for i in range(3):
            xty_x[i] += row[i] * float(q[0])
            xty_y[i] += row[i] * float(q[1])
            for j in range(3):
                xtx[i][j] += row[i] * row[j]

    coef_x = _solve_3x3(xtx, xty_x)
    coef_y = _solve_3x3(xtx, xty_y)
    if coef_x is None or coef_y is None:
        return ParallaxResult(False, abs(yaw_delta), 0.0, 0.5, 0.0)

    residuals = sorted(
        math.hypot(
            (coef_x[0] * p[0] + coef_x[1] * p[1] + coef_x[2]) - q[0],
            (coef_y[0] * p[0] + coef_y[1] * p[1] + coef_y[2]) - q[1],
        )
        / eye_span
        for p, q in zip(ref_protruding, cur_protruding)
    )
    mid = len(residuals) // 2
    median_res = (
        (residuals[mid - 1] + residuals[mid]) / 2.0
        if len(residuals) % 2 == 0
        else residuals[mid]
    )

    abs_yaw = abs(yaw_delta)
    expected_min = max(0.012, abs_yaw * 0.16)
    reliability = _clamp((abs_yaw - min_yaw_delta) / 0.05 + 0.5, 0.5, 1.0) * _clamp(
        reliability_scale, 0.1, 1.0
    )

    if median_res < expected_min * 0.25:
        score = 0.12  # Strictly planar — strong photo/screen spoof signal
    elif median_res < expected_min * 0.65:
        score = 0.42
    elif median_res < expected_min:
        score = 0.72
    else:
        score = 0.96

    return ParallaxResult(True, abs_yaw, median_res, score, reliability)


def compute_5pt_planar_parallax(
    ref_kps: Sequence[Sequence[float]],
    cur_kps: Sequence[Sequence[float]],
    min_yaw_delta: float = 0.035,
) -> ParallaxResult:
    """Apply 2D planar-affine 3D parallax check to InsightFace 5-point landmarks.

    Uses the 4 outer landmarks (left/right eye, left/right mouth) as the
    coplanar anchor quad and the protruding nose tip (index 2) as the 3D test
    point. Reliability is scaled to 0.75 vs dense 8-anchor MediaPipe contours.
    """
    if len(ref_kps) < 5 or len(cur_kps) < 5:
        return ParallaxResult(False, 0.0, 0.0, 0.5, 0.0)
    try:
        ref = [(float(p[0]), float(p[1])) for p in ref_kps[:5]]
        cur = [(float(p[0]), float(p[1])) for p in cur_kps[:5]]
    except (TypeError, ValueError, IndexError):
        return ParallaxResult(False, 0.0, 0.0, 0.5, 0.0)

    if not all(math.isfinite(c) for pt in ref + cur for c in pt):
        return ParallaxResult(False, 0.0, 0.0, 0.5, 0.0)

    ref_eye = math.hypot(ref[1][0] - ref[0][0], ref[1][1] - ref[0][1])
    cur_eye = math.hypot(cur[1][0] - cur[0][0], cur[1][1] - cur[0][1])
    if ref_eye < 1e-3 or cur_eye < 1e-3:
        return ParallaxResult(False, 0.0, 0.0, 0.5, 0.0)

    ref_mid_x = (ref[0][0] + ref[1][0]) * 0.5
    cur_mid_x = (cur[0][0] + cur[1][0]) * 0.5
    yaw_delta = (cur[2][0] - cur_mid_x) / cur_eye - (ref[2][0] - ref_mid_x) / ref_eye

    ref_anchors = [ref[0], ref[1], ref[3], ref[4]]
    cur_anchors = [cur[0], cur[1], cur[3], cur[4]]
    return compute_planar_parallax_residual(
        ref_anchors,
        cur_anchors,
        [ref[2]],
        [cur[2]],
        yaw_delta=yaw_delta,
        eye_span=cur_eye,
        min_yaw_delta=min_yaw_delta,
        reliability_scale=0.75,
    )


def compute_dhash64(bgr_or_gray: np.ndarray) -> DHash64:
    """True 64-bit dual-half perceptual difference hash over a 9x8 luma grid."""
    if bgr_or_gray.ndim < 2 or bgr_or_gray.shape[0] < 1 or bgr_or_gray.shape[1] < 2:
        return (0, 0)
    if bgr_or_gray.ndim == 3 and bgr_or_gray.shape[2] >= 3:
        b = bgr_or_gray[:, :, 0].astype(np.float32)
        g = bgr_or_gray[:, :, 1].astype(np.float32)
        r = bgr_or_gray[:, :, 2].astype(np.float32)
        luma = 0.299 * r + 0.587 * g + 0.114 * b
    else:
        luma = bgr_or_gray.astype(np.float32)

    h, w = luma.shape
    step_x = max(1, w // 9)
    step_y = max(1, h // 8)
    ys = np.minimum(np.arange(8) * step_y, h - 1)
    xs = np.minimum(np.arange(9) * step_x, w - 1)
    grid = luma[np.ix_(ys, xs)]

    hi = 0
    lo = 0
    bit = 0
    for row in range(8):
        for col in range(8):
            if grid[row, col + 1] > grid[row, col]:
                if bit < 32:
                    lo |= 1 << bit
                else:
                    hi |= 1 << (bit - 32)
            bit += 1
    return (hi, lo)


def hamming_distance64(a: DHash64, b: DHash64) -> int:
    return (a[0] ^ b[0]).bit_count() + (a[1] ^ b[1]).bit_count()


def compute_pos_signal(rgb_series: Sequence[RGBTriplet]) -> np.ndarray:
    """Plane-Orthogonal-to-Skin (POS) projection (Wang et al., IEEE TBME)."""
    n = len(rgb_series)
    if n < 8:
        return np.empty(0, dtype=np.float64)
    arr = np.asarray(rgb_series, dtype=np.float64)
    means = np.mean(arr, axis=0)
    means = np.where(means == 0.0, 1.0, means)
    norm = arr / means
    rn, gn, bn = norm[:, 0], norm[:, 1], norm[:, 2]
    s1 = gn - bn
    s2 = -2.0 * rn + gn + bn
    s1_c = s1 - np.mean(s1)
    s2_c = s2 - np.mean(s2)
    alpha = float(np.std(s1)) / (float(np.std(s2)) + 1e-6)
    return s1_c + alpha * s2_c


def _band_spectrum(signal: np.ndarray, sample_rate_hz: float, min_hz: float, max_hz: float):
    n = len(signal)
    if n < 16 or sample_rate_hz <= 0.0:
        return 0.0, -1, 0.0, np.empty(0, dtype=np.float64)
    min_k = max(1, int(math.floor((min_hz * n) / sample_rate_hz)))
    max_k = min(n // 2 - 1, int(math.ceil((max_hz * n) / sample_rate_hz)))
    if max_k < min_k:
        return 0.0, -1, 0.0, np.empty(0, dtype=np.float64)
    spectrum = (np.abs(np.fft.rfft(signal)) ** 2) / (n * n)
    bins = spectrum[min_k:max_k + 1]
    peak_idx = int(np.argmax(bins))
    return float(bins[peak_idx]), min_k + peak_idx, float(np.sum(bins)), bins


def evaluate_pos_multi_roi(
    forehead_rgb: Sequence[RGBTriplet],
    left_cheek_rgb: Sequence[RGBTriplet],
    right_cheek_rgb: Sequence[RGBTriplet],
    background_rgb: Sequence[RGBTriplet],
    sample_rate_hz: float,
) -> POSResult:
    """Multi-ROI POS rPPG with cheek coherence and background flicker rejection."""
    if len(forehead_rgb) < 36:
        return POSResult(False, 0.0, 0.0, False, 0.5, 0.0)

    fh_pos = compute_pos_signal(forehead_rgb)
    if float(np.std(fh_pos)) < 1e-4:
        return POSResult(
            True, 0.0, 0.0, False, 0.10, 0.95 if len(forehead_rgb) >= 45 else 0.70
        )

    fh_peak, fh_bin, _, _ = _band_spectrum(fh_pos, sample_rate_hz, 0.7, 3.0)
    _, _, noise_total, noise_bins = _band_spectrum(
        fh_pos, sample_rate_hz, 3.2, min(5.5, sample_rate_hz * 0.45)
    )
    noise_mean = (noise_total / len(noise_bins)) if len(noise_bins) > 0 else 1e-9
    cardiac_ratio = fh_peak / (noise_mean + 1e-9)

    cheek_coherence = 0.5
    if len(left_cheek_rgb) >= 36 and len(right_cheek_rgb) >= 36:
        l_pos = compute_pos_signal(left_cheek_rgb)
        r_pos = compute_pos_signal(right_cheek_rgb)
        _, _, _, l_bins = _band_spectrum(l_pos, sample_rate_hz, 0.7, 3.0)
        _, _, _, r_bins = _band_spectrum(r_pos, sample_rate_hz, 0.7, 3.0)
        if len(l_bins) == len(r_bins) and len(l_bins) >= 3:
            lc = l_bins - np.mean(l_bins)
            rc = r_bins - np.mean(r_bins)
            denom = math.sqrt(float(np.sum(lc * lc)) * float(np.sum(rc * rc))) + 1e-9
            cheek_coherence = _clamp(float(np.sum(lc * rc)) / denom, 0.0, 1.0)

    background_match = False
    if len(background_rgb) >= 36 and fh_bin > 0:
        bg_pos = compute_pos_signal(background_rgb)
        bg_peak, bg_bin, _, _ = _band_spectrum(bg_pos, sample_rate_hz, 0.7, 3.0)
        _, _, bg_noise_total, bg_noise_bins = _band_spectrum(
            bg_pos, sample_rate_hz, 3.2, min(5.5, sample_rate_hz * 0.45)
        )
        bg_noise_mean = (bg_noise_total / len(bg_noise_bins)) if len(bg_noise_bins) > 0 else 1e-9
        bg_ratio = bg_peak / (bg_noise_mean + 1e-9)
        if bg_ratio > 4.5 and abs(bg_bin - fh_bin) <= 1:
            background_match = True

    if background_match:
        score = 0.25
    elif cardiac_ratio >= 2.2 and cheek_coherence >= 0.45:
        score = 0.94
    elif cardiac_ratio >= 1.6:
        score = 0.74
    elif cardiac_ratio < 1.15 and cheek_coherence < 0.35 and len(forehead_rgb) >= 45:
        score = 0.14
    else:
        score = 0.48

    reliability = _clamp((len(forehead_rgb) - 30) / 30.0, 0.25, 0.90)
    return POSResult(True, cardiac_ratio, cheek_coherence, background_match, score, reliability)


def _peak_to_median_ratio(signal: np.ndarray) -> float:
    n = len(signal)
    if n < 12:
        return 1.0
    xs = np.arange(n, dtype=np.float64)
    mean_x = (n - 1) / 2.0
    dx = xs - mean_x
    den = float(np.sum(dx * dx))
    slope = float(np.sum(dx * signal)) / den if den > 0 else 0.0
    hann = 0.5 * (1.0 - np.cos((2.0 * np.pi * xs) / (n - 1)))
    detrended = (signal - slope * dx) * hann
    spectrum = (np.abs(np.fft.rfft(detrended)) ** 2) / (n * n)
    if len(spectrum) <= 5:
        return 1.0
    bins = spectrum[4:n // 2]
    if len(bins) < 4:
        return 1.0
    peak = float(np.max(bins))
    if peak < 0.08:
        return 1.0
    median = float(np.median(bins))
    return peak / (median + 0.01)


def detect_screen_banding(bgr_patch: np.ndarray) -> ScreenBandingResult:
    """Detect rolling-shutter OLED PWM and LCD pixel-grid periodic banding via 1D DFT."""
    if bgr_patch.ndim < 2 or bgr_patch.shape[0] < 12 or bgr_patch.shape[1] < 12:
        return ScreenBandingResult(1.0, 1.0, 0.5, 0.0)
    if bgr_patch.ndim == 3 and bgr_patch.shape[2] >= 3:
        b = bgr_patch[:, :, 0].astype(np.float64)
        g = bgr_patch[:, :, 1].astype(np.float64)
        r = bgr_patch[:, :, 2].astype(np.float64)
        luma = 0.299 * r + 0.587 * g + 0.114 * b
    else:
        luma = bgr_patch.astype(np.float64)

    row_means = np.mean(luma, axis=1)
    row_means = row_means - np.mean(row_means)
    col_means = np.mean(luma, axis=0)
    col_means = col_means - np.mean(col_means)

    row_ratio = _peak_to_median_ratio(row_means)
    col_ratio = _peak_to_median_ratio(col_means)
    worst = max(row_ratio, col_ratio)

    if worst >= 16.0:
        score = 0.14
    elif worst >= 10.0:
        score = 0.38
    elif worst >= 6.5:
        score = 0.68
    else:
        score = 0.96

    return ScreenBandingResult(row_ratio, col_ratio, score, 0.90 if worst >= 10.0 else 0.55)


def generate_chromatic_challenge(steps: int = 4, rng: random.Random | None = None) -> list[int]:
    """Randomized Cyan/Amber split-screen photometric stereo sequence (+1/-1) with >=2 flips."""
    r = rng if rng is not None else random.SystemRandom()
    seq: list[int] = []
    flips = 0
    for i in range(steps):
        bit = 1 if r.random() < 0.5 else -1
        if i > 0 and bit != seq[i - 1]:
            flips += 1
        seq.append(bit)
    if flips < 2 and steps >= 3:
        return [1 if i % 2 == 0 else -1 for i in range(steps)]
    return seq


def evaluate_chromatic_stereo(
    samples: Sequence[tuple[int, RGBTriplet, RGBTriplet]],
) -> ChromaticStereoResult:
    """Evaluate split-screen chromatic stereo differential: ((R_L-B_L)/sum_L) - ((R_R-B_R)/sum_R)."""
    valid = [(p, l, r) for p, l, r in samples if p != 0]
    if len(valid) < 4:
        return ChromaticStereoResult(False, 0.0, 0.0, 0.5, 0.0)

    diffs: list[float] = []
    luma_acc = 0.0
    for _, l_rgb, r_rgb in valid:
        sum_l = l_rgb[0] + l_rgb[1] + l_rgb[2] + 1e-4
        sum_r = r_rgb[0] + r_rgb[1] + r_rgb[2] + 1e-4
        luma_acc += (sum_l + sum_r) / 6.0
        diffs.append((l_rgb[0] - l_rgb[2]) / sum_l - (r_rgb[0] - r_rgb[2]) / sum_r)

    mean_luma = luma_acc / len(valid)
    if mean_luma > 205.0 or mean_luma < 12.0:
        return ChromaticStereoResult(False, 0.0, 0.0, 0.5, 0.0)

    pos_vals = [diffs[i] for i, (p, _, _) in enumerate(valid) if p == 1]
    neg_vals = [diffs[i] for i, (p, _, _) in enumerate(valid) if p == -1]
    if not pos_vals or not neg_vals:
        return ChromaticStereoResult(False, 0.0, 0.0, 0.5, 0.0)

    contrast_3d = abs(float(np.mean(pos_vals)) - float(np.mean(neg_vals)))
    expected = np.asarray([-p for p, _, _ in valid], dtype=np.float64)
    diff_arr = np.asarray(diffs, dtype=np.float64)
    e_c = expected - np.mean(expected)
    d_c = diff_arr - np.mean(diff_arr)
    denom = math.sqrt(float(np.sum(e_c * e_c)) * float(np.sum(d_c * d_c))) + 1e-9
    correlation = float(np.sum(e_c * d_c)) / denom

    if contrast_3d < 0.004:
        return ChromaticStereoResult(True, correlation, contrast_3d, 0.25, 0.40)
    if correlation >= 0.68 and contrast_3d >= 0.012:
        return ChromaticStereoResult(True, correlation, contrast_3d, 0.97, 0.95)
    if correlation >= 0.40:
        return ChromaticStereoResult(True, correlation, contrast_3d, 0.70, 0.60)
    return ChromaticStereoResult(True, correlation, contrast_3d, 0.12, 0.90)


LAYER_WEIGHTS: dict[str, float] = {
    "replayDetection": 1.45,
    "lbpTexture": 1.05,
    "colorSpaceSkin": 0.95,
    "rppgBloodFlow": 1.15,
    "depth3DGeometry": 0.90,
    "planarParallax": 1.35,
    "screenBanding": 1.15,
    "chromaticStereo": 1.50,
    "moireFrequency": 0.65,
    "specularReflection": 0.55,
    "histogramConsistency": 0.70,
    "attentionGaze": 0.55,
    "boundaryDetection": 0.75,
    "irisAsymmetry": 0.60,
}

_HARD_VETOES: tuple[tuple[str, float, float], ...] = (
    ("replayDetection", 0.15, 0.75),
    ("colorSpaceSkin", 0.15, 0.70),
    ("planarParallax", 0.20, 0.65),
    ("rppgBloodFlow", 0.15, 0.80),
    ("screenBanding", 0.18, 0.80),
    ("chromaticStereo", 0.20, 0.80),
)


def fuse_liveness_log_odds(
    evidence: Mapping[str, LayerEvidence],
    active_penalties: int = 0,
) -> LivenessFusionResult:
    """Reliability-aware Bayesian log-odds fusion with non-overridable hard physics vetoes."""
    veto_reasons = [
        key
        for key, max_score, min_rel in _HARD_VETOES
        if key in evidence and evidence[key].reliability >= min_rel and evidence[key].score <= max_score
    ]

    log_odds = 0.35 - active_penalties * 1.1
    for key, ev in evidence.items():
        if ev.reliability <= 0.0:
            continue
        w = LAYER_WEIGHTS.get(key, 0.5)
        log_odds += w * _clamp(ev.reliability, 0.0, 1.0) * _logit(ev.score)

    score = _sigmoid(log_odds)
    vetoed = bool(veto_reasons)
    if vetoed:
        score = min(score, 0.28)

    return LivenessFusionResult(
        score=_clamp(score, 0.01, 1.0),
        log_odds=log_odds,
        vetoed=vetoed,
        veto_reasons=veto_reasons,
    )
