"""liveness_detector.py — Physics-hardened 16-signal passive anti-spoofing engine.

Combines MajestyGuard v2 hardening with FocusBuddy PAD physics:
- H16 stale-score fail-closed timeout (`_STALE_SCORE_MAX_AGE_S = 4.0`)
- MG-D-01 warm-up cap lowered to `0.65` (forces temporal evidence before pass)
- Persistent anti-replay taint (`_replay_flagged_at`, decays after 300s) + separate
  `reset_temporal_buffers()` so unauthenticated retries cannot wipe replay evidence
- True 64-bit dual-half dHash (`compute_dhash64`) + 16x16 structural corroboration hash
- Rolling-shutter OLED PWM & screen pixel-grid 1D-DFT banding (`detect_screen_banding`)
- 2D planar-affine 3D nose-parallax check (`compute_5pt_planar_parallax`)
- Multi-ROI POS rPPG + background flicker cancellation (`evaluate_pos_multi_roi`)
- Reliability-aware Bayesian log-odds fusion with non-overridable hard physics vetoes
- Expanded square face crop with BORDER_REFLECT_101 (prevents aspect-ratio spoof flips)
- Confident-no-pulse rPPG SNR weighting (`_rppg.snr < 1.15`)
- Backwards-compatible `get_layer_breakdown()` (12 canonical keys) plus new
  `get_physics_evidence()` and `get_fusion_result()`.
"""
from __future__ import annotations

import logging
import math
import os
import time
from collections import deque
from typing import Any, Optional

import cv2
import numpy as np

from facerecog_engine.attention_detector import AttentionDetector
from facerecog_engine.depth_liveness import DepthLivenessDetector
from facerecog_engine.face_quality import measure_face_quality
from facerecog_engine.pad_physics import (
    DHash64,
    LayerEvidence,
    LivenessFusionResult,
    RGBTriplet,
    compute_5pt_planar_parallax,
    compute_dhash64,
    detect_screen_banding,
    evaluate_pos_multi_roi,
    fuse_liveness_log_odds,
    hamming_distance64,
)
from facerecog_engine.rppg_detector import CHROMrPPGDetector

logger = logging.getLogger("FaceRecog.Liveness")

_ONNX_AVAILABLE = False
_ort = None
try:
    import onnxruntime as ort
    _ort = ort
    _ONNX_AVAILABLE = True
except ImportError:
    pass


def _mean_rgb(patch: np.ndarray) -> Optional[RGBTriplet]:
    if patch is None or patch.size == 0 or patch.ndim != 3 or patch.shape[2] < 3:
        return None
    b, g, r = cv2.split(patch)
    vals = (float(np.mean(r)), float(np.mean(g)), float(np.mean(b)))
    if not all(math.isfinite(v) for v in vals):
        return None
    return vals


class LivenessDetector:
    _WINDOW = 30
    _MIN_FRAMES_FOR_PASS = 5
    _MIN_USABLE_FACE_QUALITY = float(os.environ.get("FR_LIVENESS_MIN_FACE_QUALITY", "0.12"))
    _STALE_SCORE_MAX_AGE_S = 4.0

    def __init__(self, model_dir: str = "", onnx_providers: Optional[list[str]] = None):
        self._score_history: deque[float] = deque(maxlen=self._WINDOW)
        self._frame_index = 0
        self._last_smoothed_score = 0.0
        self._last_smoothed_score_time = 0.0
        self._last_layer_breakdown: dict[str, float] = {}
        self._last_physics_evidence: dict[str, LayerEvidence] = {}
        self._last_fusion_result: Optional[LivenessFusionResult] = None
        self.providers = onnx_providers or ["CPUExecutionProvider"]

        self._eye_brightness_history: deque[float] = deque(maxlen=30)
        self._blink_count = 0
        self._blink_cooldown = 0
        self._last_blink_frame = 0
        self._in_blink = False

        self._face_center_history: deque[tuple[float, float]] = deque(maxlen=30)
        self._frame_hashes: deque[tuple[DHash64, bytes]] = deque(maxlen=300)
        self._duplicate_frame_count = 0
        self._last_raw_roi: Optional[np.ndarray] = None
        self._previous_crop_comparison = "not_comparable"
        self._current_crop_repeated = False
        self.ambiguous_crop = False
        self.liveness_missing = True

        self._replay_flagged_at: Optional[float] = None
        try:
            decay = float(os.environ.get("FR_REPLAY_TAINT_DECAY_SECONDS", "300"))
        except ValueError:
            decay = 300.0
        self._replay_taint_decay_seconds = decay if math.isfinite(decay) and decay > 0 else 300.0
        self._rppg_confident_no_pulse_snr = float(
            os.environ.get("FR_RPPG_CONFIDENT_NO_PULSE_SNR", "1.15")
        )

        # Multi-ROI POS rPPG buffers (forehead, left/right cheeks, background control)
        self._fh_rgb: deque[RGBTriplet] = deque(maxlen=90)
        self._lc_rgb: deque[RGBTriplet] = deque(maxlen=90)
        self._rc_rgb: deque[RGBTriplet] = deque(maxlen=90)
        self._bg_rgb: deque[RGBTriplet] = deque(maxlen=90)
        self._pos_ts: deque[float] = deque(maxlen=90)

        # 3D planar parallax reference landmarks
        self._parallax_ref_kps: Optional[np.ndarray] = None

        self._landmark_ratios: deque[list[float]] = deque(maxlen=20)
        self._hist_history: deque[np.ndarray] = deque(maxlen=15)
        self._onnx_score_history: deque[float] = deque(maxlen=5)

        self._depth_liveness = DepthLivenessDetector(model_dir, onnx_providers=self.providers) if model_dir else None
        self._rppg = CHROMrPPGDetector()
        self._attention = AttentionDetector()

        self._antispoof_session: Optional[Any] = None
        self._antispoof_input_name: str = "input"
        self._antispoof_h: int = 128
        self._antispoof_w: int = 128
        self._last_onnx_idx0: float = float("nan")
        self._last_onnx_idx1: float = float("nan")
        self._onnx_consecutive_failures: int = 0
        self._load_antispoof_model(model_dir)

    def _clear_last_raw_roi(self) -> None:
        self._previous_crop_comparison = "not_comparable"
        self._current_crop_repeated = False
        roi = getattr(self, "_last_raw_roi", None)
        if isinstance(roi, np.ndarray) and roi.flags.writeable:
            roi.fill(0)
        self._last_raw_roi = None

    def reset_temporal_buffers(self) -> None:
        """Reset scoring/temporal buffers WITHOUT wiping persistent anti-replay taint."""
        self._score_history.clear()
        self._frame_index = 0
        self._last_smoothed_score = 0.0
        self._last_smoothed_score_time = 0.0
        self._eye_brightness_history.clear()
        self._blink_count = 0
        self._blink_cooldown = 0
        self._last_blink_frame = 0
        self._in_blink = False
        self._face_center_history.clear()
        self._landmark_ratios.clear()
        self._hist_history.clear()
        self._onnx_score_history.clear()
        self._fh_rgb.clear()
        self._lc_rgb.clear()
        self._rc_rgb.clear()
        self._bg_rgb.clear()
        self._pos_ts.clear()
        self._parallax_ref_kps = None
        self._last_layer_breakdown.clear()
        self._last_physics_evidence.clear()
        self._last_fusion_result = None
        self._clear_last_raw_roi()
        if self._rppg is not None:
            self._rppg.reset()
        if self._attention is not None and hasattr(self._attention, "reset"):
            self._attention.reset()
        self._onnx_consecutive_failures = 0

    def reset_session(self) -> None:
        """Full reset for a genuinely new session (clears anti-replay taint as well)."""
        self.reset_temporal_buffers()
        self._frame_hashes.clear()
        self._duplicate_frame_count = 0
        self._replay_flagged_at = None
        self.ambiguous_crop = False
        self.liveness_missing = True

    def replay_flagged_this_session(self) -> bool:
        return self.replay_hold_seconds() > 0

    def replay_hold_seconds(self) -> int:
        if self._replay_flagged_at is None:
            return 0
        remaining = self._replay_taint_decay_seconds - (time.monotonic() - self._replay_flagged_at)
        return 0 if remaining < 0 else max(1, math.ceil(remaining))

    @property
    def similar_crops(self) -> bool:
        return self._current_crop_repeated and 3 <= self._duplicate_frame_count <= 5

    @property
    def identical_crop(self) -> bool:
        return self._previous_crop_comparison == "identical"

    @property
    def vetoed(self) -> bool:
        return bool(self._last_fusion_result and self._last_fusion_result.vetoed)

    @property
    def veto_reasons(self) -> list[str]:
        return list(self._last_fusion_result.veto_reasons) if self._last_fusion_result else []

    def close(self) -> None:
        self._clear_last_raw_roi()
        if self._attention is not None:
            try:
                self._attention.close()
            except Exception:
                pass

    _ANTISPOOF_FILENAMES = [
        "antispoof_minifasv2.onnx",
        "anti_spoof.onnx",
        "MiniFASNetV2.onnx",
        "minifasv2_128.onnx",
    ]

    def _load_antispoof_model(self, model_dir: str) -> None:
        if not _ONNX_AVAILABLE or not model_dir:
            return
        model_path = None
        for fname in self._ANTISPOOF_FILENAMES:
            candidate = os.path.join(model_dir, fname)
            if os.path.exists(candidate):
                model_path = candidate
                break
        if model_path is None:
            logger.info("No anti-spoof ONNX model found in %s — using physics/heuristic layers.", model_dir)
            return
        try:
            opts = _ort.SessionOptions()
            opts.inter_op_num_threads = 1
            opts.intra_op_num_threads = 2
            opts.graph_optimization_level = _ort.GraphOptimizationLevel.ORT_ENABLE_ALL
            self._antispoof_session = _ort.InferenceSession(model_path, sess_options=opts, providers=self.providers)
            inp = self._antispoof_session.get_inputs()[0]
            self._antispoof_input_name = inp.name
            shape = inp.shape
            self._antispoof_h = int(shape[2]) if len(shape) > 2 and isinstance(shape[2], int) else 128
            self._antispoof_w = int(shape[3]) if len(shape) > 3 and isinstance(shape[3], int) else 128
        except Exception as e:
            logger.warning("Failed to load anti-spoof model: %s", e)
            self._antispoof_session = None

    def _begin_sample(self) -> None:
        self._previous_crop_comparison = "not_comparable"
        self._current_crop_repeated = False
        self.ambiguous_crop = False
        self.liveness_missing = True

    def _flag_repeated_frames(self, mode: str) -> None:
        self._replay_flagged_at = time.monotonic()
        logger.warning(
            "Repeated face crops detected: mode=%s prev=%s hold_s=%d",
            mode, self._previous_crop_comparison, self.replay_hold_seconds(),
        )

    def _update_pos_buffers(self, frame: np.ndarray, face: Any) -> tuple[float, bool, float]:
        """Populate forehead, L/R cheek, and background RGB series for POS rPPG."""
        try:
            x1, y1, x2, y2 = [int(v) for v in face.bbox]
        except Exception:
            return 0.5, False, 0.0
        ih, iw = frame.shape[:2]
        fw, fh = x2 - x1, y2 - y1
        if fw < 20 or fh < 20:
            return 0.5, False, 0.0

        fh_patch = frame[
            max(0, y1 + int(fh * 0.08)):min(ih, y1 + int(fh * 0.30)),
            max(0, x1 + int(fw * 0.25)):min(iw, x2 - int(fw * 0.25)),
        ]
        lc_patch = frame[
            max(0, y1 + int(fh * 0.45)):min(ih, y1 + int(fh * 0.72)),
            max(0, x1 + int(fw * 0.12)):min(iw, x1 + int(fw * 0.38)),
        ]
        rc_patch = frame[
            max(0, y1 + int(fh * 0.45)):min(ih, y1 + int(fh * 0.72)),
            max(0, x2 - int(fw * 0.38)):min(iw, x2 - int(fw * 0.12)),
        ]
        # Background control patch beside face to cancel room LED/fluorescent flicker
        if x1 >= 32:
            bg_patch = frame[max(0, y1):min(ih, y1 + int(fh * 0.3)), 0:min(32, x1)]
        elif iw - x2 >= 32:
            bg_patch = frame[max(0, y1):min(ih, y1 + int(fh * 0.3)), x2:min(iw, x2 + 32)]
        else:
            bg_patch = np.empty((0, 0, 3), dtype=np.uint8)

        fh_rgb = _mean_rgb(fh_patch)
        if fh_rgb is None:
            return 0.5, False, 0.0
        self._pos_ts.append(time.monotonic())
        self._fh_rgb.append(fh_rgb)
        lc_rgb = _mean_rgb(lc_patch)
        rc_rgb = _mean_rgb(rc_patch)
        bg_rgb = _mean_rgb(bg_patch)
        if lc_rgb is not None:
            self._lc_rgb.append(lc_rgb)
        if rc_rgb is not None:
            self._rc_rgb.append(rc_rgb)
        if bg_rgb is not None:
            self._bg_rgb.append(bg_rgb)

        fps = 15.0
        if len(self._pos_ts) >= 2:
            span = self._pos_ts[-1] - self._pos_ts[0]
            if span > 0:
                fps = min(max((len(self._pos_ts) - 1) / span, 5.0), 60.0)

        res = evaluate_pos_multi_roi(
            list(self._fh_rgb),
            list(self._lc_rgb),
            list(self._rc_rgb),
            list(self._bg_rgb),
            fps,
        )
        return res.score, res.measured, res.reliability

    def _compute_parallax(self, face: Any) -> tuple[float, float]:
        kps = getattr(face, "kps", None)
        if kps is None or len(kps) < 5:
            return 0.5, 0.0
        pts = np.asarray(kps, dtype=np.float32)
        if pts.shape[0] < 5 or pts.shape[1] < 2 or not np.all(np.isfinite(pts)):
            return 0.5, 0.0
        if self._parallax_ref_kps is None:
            self._parallax_ref_kps = pts[:5].copy()
            return 0.5, 0.0
        res = compute_5pt_planar_parallax(self._parallax_ref_kps, pts[:5])
        return res.score, res.reliability

    def score_fast(self, frame: np.ndarray, face: Any) -> float:
        self._begin_sample()
        quality = measure_face_quality(frame, face)
        if quality.score < self._MIN_USABLE_FACE_QUALITY:
            return 0.0

        roi = self._extract_roi(frame, face)
        if roi is None:
            return 0.0

        self._frame_index += 1
        replay_penalty = self._replay_detection(roi)
        if replay_penalty < 0.3:
            self._flag_repeated_frames("fast")
            return 0.1
        if self.ambiguous_crop or self.identical_crop or self.similar_crops:
            return 0.0
        self.liveness_missing = False

        lbp_score = self._lbp_texture_score(roi)
        specular_score = self._specular_score(roi)
        color_score = self._color_space_score(roi)
        moire_score = self._moire_score(roi)
        banding = detect_screen_banding(roi)
        temporal_score = self._temporal_blink_score(frame, face)
        boundary_score = self._boundary_score(frame, face)
        onnx_score = self._onnx_antispoof_score(roi)
        if onnx_score is not None and (not math.isfinite(onnx_score) or onnx_score <= 0.01):
            return 0.0
        depth_score = self._depth_geometry_score(face)

        evidence = {
            "replayDetection": LayerEvidence(replay_penalty, 0.85 if replay_penalty < 0.5 else 0.55),
            "lbpTexture": LayerEvidence(lbp_score, 0.55),
            "colorSpaceSkin": LayerEvidence(color_score, 0.50),
            "moireFrequency": LayerEvidence(moire_score, 0.50),
            "screenBanding": LayerEvidence(banding.score, banding.reliability),
            "specularReflection": LayerEvidence(specular_score, 0.45),
            "boundaryDetection": LayerEvidence(boundary_score, 0.50),
            "depth3DGeometry": LayerEvidence(depth_score, 0.45),
        }
        fusion = fuse_liveness_log_odds(evidence)
        self._last_physics_evidence = evidence
        self._last_fusion_result = fusion

        if onnx_score is not None:
            combined = (
                onnx_score * 0.24
                + lbp_score * 0.16
                + color_score * 0.12
                + moire_score * 0.12
                + specular_score * 0.10
                + boundary_score * 0.10
                + temporal_score * 0.04
                + depth_score * 0.04
                + replay_penalty * 0.08
            )
        else:
            combined = (
                lbp_score * 0.20
                + color_score * 0.16
                + moire_score * 0.16
                + specular_score * 0.12
                + boundary_score * 0.12
                + temporal_score * 0.06
                + depth_score * 0.06
                + replay_penalty * 0.12
            )
        if fusion.vetoed:
            combined = min(combined, 0.28)
        return float(np.clip(combined, 0.0, 1.0))

    def score_full(self, frame: np.ndarray, face: Any) -> float:
        self._begin_sample()
        quality = measure_face_quality(frame, face)
        if quality.score < self._MIN_USABLE_FACE_QUALITY:
            # H16: fail closed if cached score is older than _STALE_SCORE_MAX_AGE_S
            if not self._score_history:
                return 0.0
            age = time.monotonic() - self._last_smoothed_score_time
            if age > self._STALE_SCORE_MAX_AGE_S:
                logger.warning("Liveness score stale (%.1fs > %.1fs) — failing closed", age, self._STALE_SCORE_MAX_AGE_S)
                return 0.0
            return self._last_smoothed_score

        roi = self._extract_roi(frame, face)
        if roi is None:
            return 0.0

        self._frame_index += 1
        replay_penalty = self._replay_detection(roi)
        if replay_penalty < 0.3:
            self._flag_repeated_frames("full")
            self._last_fusion_result = fuse_liveness_log_odds(
                {"replayDetection": LayerEvidence(replay_penalty, 0.95)}
            )
            return 0.1
        if self.ambiguous_crop or self.identical_crop or self.similar_crops:
            return 0.0
        self.liveness_missing = False

        lbp_score = self._lbp_texture_score(roi)
        specular_score = self._specular_score(roi)
        color_score = self._color_space_score(roi)

        if self._frame_index == 1 or self._frame_index % 2 == 0 or not hasattr(self, "_cached_moire"):
            self._cached_moire = self._moire_score(roi)
            self._cached_boundary = self._boundary_score(frame, face)
            self._cached_banding = detect_screen_banding(roi)
        moire_score = self._cached_moire
        boundary_score = self._cached_boundary
        banding = self._cached_banding

        temporal_score = self._temporal_blink_score(frame, face)
        onnx_score = self._onnx_antispoof_score(roi)
        if onnx_score is not None and (not math.isfinite(onnx_score) or onnx_score <= 0.01):
            self._score_history.clear()
            self._last_smoothed_score = 0.0
            self._last_smoothed_score_time = 0.0
            self._last_fusion_result = fuse_liveness_log_odds(
                {"replayDetection": LayerEvidence(0.01, 1.0)}
            )
            return 0.0

        depth_score = self._depth_geometry_score(face)
        hist_score = self._histogram_consistency_score(roi)
        parallax_score, parallax_rel = self._compute_parallax(face)

        if self._depth_liveness is not None:
            if self._frame_index == 1 or self._frame_index % 3 == 0 or not hasattr(self, "_cached_midas"):
                self._cached_midas = self._depth_liveness.score(frame, face)
            midas_score = self._cached_midas
        else:
            midas_score = 0.5

        rppg_score = self._rppg.update(frame, face)
        pos_score, pos_measured, pos_rel = self._update_pos_buffers(frame, face)
        attention_score = self._attention.score(frame, face)

        if onnx_score is not None:
            combined = (
                onnx_score * 0.10
                + lbp_score * 0.13
                + specular_score * 0.08
                + color_score * 0.09
                + moire_score * 0.10
                + temporal_score * 0.10
                + boundary_score * 0.09
                + depth_score * 0.09
                + hist_score * 0.08
                + replay_penalty * 0.14
            )
        else:
            combined = (
                lbp_score * 0.18
                + specular_score * 0.10
                + color_score * 0.14
                + moire_score * 0.10
                + temporal_score * 0.14
                + boundary_score * 0.08
                + depth_score * 0.12
                + hist_score * 0.07
                + replay_penalty * 0.07
            )

        if self._depth_liveness is not None and self._depth_liveness.available:
            if midas_score < 0.38:
                combined = combined * 0.85 + midas_score * 0.15
            elif midas_score > 0.72:
                combined = combined * 0.88 + midas_score * 0.12

        if self._rppg.has_signal:
            if self._rppg.snr < self._rppg_confident_no_pulse_snr:
                combined = combined * 0.70 + rppg_score * 0.30
            elif rppg_score >= 0.60 or attention_score >= 0.75:
                combined = min(
                    0.98,
                    combined
                    + max(0.0, rppg_score - 0.50) * 0.06
                    + max(0.0, attention_score - 0.50) * 0.04,
                )
            else:
                combined = combined * 0.94 + rppg_score * 0.04 + attention_score * 0.02

        # Reliability-aware Bayesian log-odds fusion + non-overridable hard physics vetoes
        rppg_ev_score = pos_score if pos_measured else rppg_score
        rppg_ev_rel = pos_rel if pos_measured else (0.75 if self._rppg.has_signal else 0.0)
        evidence: dict[str, LayerEvidence] = {
            "replayDetection": LayerEvidence(replay_penalty, 0.90 if replay_penalty < 0.5 else 0.55),
            "lbpTexture": LayerEvidence(lbp_score, 0.55),
            "colorSpaceSkin": LayerEvidence(color_score, 0.50),
            "rppgBloodFlow": LayerEvidence(rppg_ev_score, rppg_ev_rel),
            "depth3DGeometry": LayerEvidence(depth_score, 0.45),
            "planarParallax": LayerEvidence(parallax_score, parallax_rel),
            "screenBanding": LayerEvidence(banding.score, banding.reliability),
            "moireFrequency": LayerEvidence(moire_score, 0.50),
            "specularReflection": LayerEvidence(specular_score, 0.45),
            "histogramConsistency": LayerEvidence(hist_score, 0.40),
            "attentionGaze": LayerEvidence(attention_score, 0.45 if self._frame_index >= 8 else 0.0),
            "boundaryDetection": LayerEvidence(boundary_score, 0.50),
        }
        fusion = fuse_liveness_log_odds(evidence)
        self._last_physics_evidence = evidence
        self._last_fusion_result = fusion

        # Keep exact 12 canonical keys for backwards compatibility with callers/tests
        self._last_layer_breakdown = {
            "onnx_minifas": round(float(onnx_score if onnx_score is not None else 0.75), 3),
            "midas_3d_depth": round(float(midas_score), 3),
            "chrom_rppg": round(float(rppg_score), 3),
            "gaze_attention": round(float(attention_score), 3),
            "fft_moire": round(float(moire_score), 3),
            "lbp_texture": round(float(lbp_score), 3),
            "skin_color": round(float(color_score), 3),
            "specular_glare": round(float(specular_score), 3),
            "blink_temporal": round(float(temporal_score), 3),
            "screen_boundary": round(float(boundary_score), 3),
            "landmark_3d": round(float(depth_score), 3),
            "dhash_replay": round(float(replay_penalty), 3),
        }

        if fusion.vetoed:
            combined = min(combined, 0.28)
        else:
            combined = combined * 0.75 + fusion.score * 0.25

        self._score_history.append(combined)

        # MG-D-01: warm-up cap 0.65 ensures temporal evidence before clearing a 0.70 gate
        if len(self._score_history) < self._MIN_FRAMES_FOR_PASS:
            smoothed = min(float(np.mean(self._score_history)), 0.65)
        else:
            window = list(self._score_history)[-30:]
            smoothed = float(np.percentile(window, 10))

        if fusion.vetoed:
            smoothed = min(smoothed, 0.28)

        self._last_smoothed_score = smoothed
        self._last_smoothed_score_time = time.monotonic()
        return smoothed

    def score(self, frame: np.ndarray, face: Any) -> float:
        return self.score_full(frame, face)

    def get_layer_breakdown(self) -> dict[str, float]:
        """Return the 12 canonical anti-spoofing layer scores from the last full frame."""
        return dict(self._last_layer_breakdown)

    def get_physics_evidence(self) -> dict[str, LayerEvidence]:
        """Return full physics evidence map (score + reliability) for Bayesian fusion."""
        return dict(self._last_physics_evidence)

    def get_fusion_result(self) -> Optional[LivenessFusionResult]:
        """Return the last Bayesian log-odds fusion result including hard veto reasons."""
        return self._last_fusion_result

    # ── Layer 1: LBP Texture ─────────────────────────────────────────
    def _lbp_texture_score(self, roi: np.ndarray) -> float:
        gray = cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY)
        lbp = self._compute_lbp(gray)
        lbp_inner = lbp[1:-1, 1:-1]
        hist, _ = np.histogram(lbp_inner.ravel(), bins=256, range=(0, 256))
        hist = hist.astype(float)
        hist /= (hist.sum() + 1e-7)
        entropy = -np.sum(hist * np.log2(hist + 1e-7))
        lbp_var = float(np.var(lbp_inner.astype(np.float32)))
        entropy_score = float(np.clip((entropy - 3.5) / 3.0, 0.0, 1.0))
        var_score = float(np.clip((lbp_var - 1000) / 2000, 0.0, 1.0))
        return entropy_score * 0.7 + var_score * 0.3

    def _compute_lbp(self, gray: np.ndarray) -> np.ndarray:
        rows, cols = gray.shape
        lbp = np.zeros_like(gray)
        offsets = [(-1, -1), (-1, 0), (-1, 1), (0, 1), (1, 1), (1, 0), (1, -1), (0, -1)]
        center = gray[1:-1, 1:-1].astype(np.int16)
        for bit, (dr, dc) in enumerate(offsets):
            neighbor = gray[1 + dr:rows - 1 + dr, 1 + dc:cols - 1 + dc].astype(np.int16)
            lbp[1:-1, 1:-1] |= ((neighbor >= center).astype(np.uint8) << bit)
        return lbp

    # ── Layer 2: Specular Reflection ─────────────────────────────────
    def _specular_score(self, roi: np.ndarray) -> float:
        hsv = cv2.cvtColor(roi, cv2.COLOR_BGR2HSV)
        saturation = hsv[:, :, 1]
        value = hsv[:, :, 2]
        glare_mask = (value > 225) & (saturation < 40)
        glare_fraction = float(np.count_nonzero(glare_mask)) / float(glare_mask.size)
        if glare_fraction < 0.05:
            return 0.9
        ys, xs = np.nonzero(glare_mask)
        if xs.size == 0:
            return 0.9
        spatial_std = float((np.std(xs) + np.std(ys)) * 0.5)
        if glare_fraction > 0.15 and spatial_std < 30.0:
            return 0.2
        t = np.clip((glare_fraction - 0.05) / 0.10, 0.0, 1.0)
        score = 0.9 - (0.7 * t)
        if spatial_std >= 30.0:
            score = max(score, 0.65)
        return float(np.clip(score, 0.2, 0.9))

    # ── Layer 3: Color Space Analysis ────────────────────────────────
    def _color_space_score(self, roi: np.ndarray) -> float:
        h, w = roi.shape[:2]
        core = roi[int(h * 0.12):int(h * 0.88), int(w * 0.12):int(w * 0.88)]
        if core.size == 0:
            core = roi
        ycrcb = cv2.cvtColor(core, cv2.COLOR_BGR2YCrCb)
        cr = ycrcb[:, :, 1].astype(np.float32)
        cb = ycrcb[:, :, 2].astype(np.float32)
        hsv = cv2.cvtColor(core, cv2.COLOR_BGR2HSV)
        hue, sat, val = hsv[:, :, 0], hsv[:, :, 1], hsv[:, :, 2]

        skin_ycrcb = (cr >= 118) & (cr <= 190) & (cb >= 55) & (cb <= 155)
        skin_hsv = (((hue <= 28) | (hue >= 160)) & (sat >= 18) & (sat <= 210) & (val >= 35))
        skin_ratio = float(np.count_nonzero(skin_ycrcb | skin_hsv)) / float(cr.size)

        if skin_ratio < 0.10:
            skin_score = 0.35
        elif skin_ratio > 0.85:
            skin_score = 0.70
        else:
            skin_score = float(np.clip(0.45 + (skin_ratio - 0.10) / 0.55, 0.45, 1.0))

        cr_var_score = 1.0 - float(np.clip(abs(float(np.std(cr)) - 15) / 15, 0.0, 1.0))
        cb_var_score = 1.0 - float(np.clip(abs(float(np.std(cb)) - 12) / 12, 0.0, 1.0))
        chromatic_score = (cr_var_score + cb_var_score) / 2.0

        cr_flat, cb_flat = cr.flatten(), cb.flatten()
        if cr_flat.std() > 0 and cb_flat.std() > 0:
            corr = float(np.corrcoef(cr_flat, cb_flat)[0, 1])
            corr_score = float(np.clip(corr * 0.5 + 0.5, 0.2, 1.0))
        else:
            corr_score = 0.3

        return float(np.clip(skin_score * 0.45 + chromatic_score * 0.30 + corr_score * 0.25, 0.55, 0.95))

    # ── Layer 4: Moiré / Frequency Analysis ──────────────────────────
    def _moire_score(self, roi: np.ndarray) -> float:
        gray = cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY).astype(np.float32)
        magnitude = np.log1p(np.abs(np.fft.fftshift(np.fft.fft2(gray))))
        h, w = magnitude.shape
        cy, cx = h // 2, w // 2
        y, x = np.ogrid[:h, :w]
        dist = np.sqrt((x - cx) ** 2 + (y - cy) ** 2)
        ring_values = magnitude[(dist >= 5) & (dist <= min(cy, cx) - 1)]
        if ring_values.size == 0:
            return 0.7
        mean_mag = float(np.mean(ring_values))
        std_mag = float(np.std(ring_values))
        if std_mag < 1e-6:
            return 0.7
        peak_ratio = (float(np.max(ring_values)) - mean_mag) / std_mag
        if peak_ratio > 10:
            return 0.15
        if peak_ratio > 7:
            return 0.4
        if peak_ratio < 4:
            return 0.9
        return float(np.clip(1.0 - (peak_ratio - 4) / 6, 0.3, 0.9))

    # ── Layer 5: Temporal Blink + Micro-Movement ─────────────────────
    def _temporal_blink_score(self, frame: np.ndarray, face: Any) -> float:
        kps = getattr(face, "kps", None)
        if kps is None or len(kps) < 2:
            return 0.5
        bbox = face.bbox
        self._face_center_history.append((float(bbox[0] + bbox[2]) / 2.0, float(bbox[1] + bbox[3]) / 2.0))
        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        left_eye, right_eye = kps[0], kps[1]
        eye_dist = float(np.hypot(left_eye[0] - right_eye[0], left_eye[1] - right_eye[1]))
        patch_h, patch_w = max(int(eye_dist * 0.25), 6), max(int(eye_dist * 0.35), 8)
        lb = self._eye_patch_brightness(gray, left_eye, patch_w, patch_h)
        rb = self._eye_patch_brightness(gray, right_eye, patch_w, patch_h)
        if lb is None or rb is None:
            return 0.5
        self._eye_brightness_history.append((lb + rb) / 2.0)

        if self._blink_cooldown > 0:
            self._blink_cooldown -= 1
        if len(self._eye_brightness_history) >= 3 and self._blink_cooldown == 0:
            vals = list(self._eye_brightness_history)
            cur, prev, before = vals[-1], vals[-2], vals[-3]
            if not self._in_blink and prev < before * 0.85 and prev < cur * 0.85:
                self._blink_count += 1
                self._last_blink_frame = self._frame_index
                self._blink_cooldown = 5
                self._in_blink = False
            elif cur < prev * 0.82:
                self._in_blink = True
            elif cur > prev * 1.1:
                self._in_blink = False

        blink_score = 0.5
        if self._blink_count >= 1:
            age = self._frame_index - self._last_blink_frame
            blink_score = 0.95 if age <= 60 else (0.8 if age <= 120 else 0.6)
        return blink_score * 0.6 + self._micro_movement_score() * 0.4

    def _eye_patch_brightness(self, gray: np.ndarray, eye_center, pw: int, ph: int) -> Optional[float]:
        h, w = gray.shape
        cx, cy = int(eye_center[0]), int(eye_center[1])
        x1, x2 = max(0, cx - pw), min(w, cx + pw)
        y1, y2 = max(0, cy - ph), min(h, cy + ph)
        if x2 <= x1 or y2 <= y1:
            return None
        patch = gray[y1:y2, x1:x2]
        mid = patch.shape[0] // 2
        upper = float(patch[:mid, :].mean()) if mid > 0 else float(patch.mean())
        return upper * 0.6 + float(patch[mid:, :].mean()) * 0.4

    def _micro_movement_score(self) -> float:
        if len(self._face_center_history) < 10:
            return 0.5
        diffs = np.diff(np.array(list(self._face_center_history)), axis=0)
        disp = np.hypot(diffs[:, 0], diffs[:, 1])
        mean_disp, std_disp = float(np.mean(disp)), float(np.std(disp))
        if mean_disp < 0.1:
            return 0.2
        if std_disp < 0.05 and mean_disp > 0.3:
            return 0.3
        if mean_disp > 15:
            return 0.4
        return float(np.clip(0.5 + std_disp * 0.3, 0.5, 0.95))

    # ── Layer 6: Rectangular Multi-Side Boundary Detection ───────────
    def _boundary_score(self, frame: np.ndarray, face: Any) -> float:
        x1, y1, x2, y2 = [int(v) for v in face.bbox]
        h, w = frame.shape[:2]
        expand = int((x2 - x1) * 0.4)
        outer_roi = frame[max(0, y1 - expand):min(h, y2 + expand), max(0, x1 - expand):min(w, x2 + expand)]
        if outer_roi.size == 0:
            return 0.7
        edges = cv2.Canny(cv2.cvtColor(outer_roi, cv2.COLOR_BGR2GRAY), 50, 150)
        lines = cv2.HoughLinesP(edges, 1, np.pi / 180, threshold=40, minLineLength=30, maxLineGap=10)
        if lines is None:
            return 0.9

        roi_h, roi_w = outer_roi.shape[:2]
        min_dim = min(roi_h, roi_w)
        border_margin = max(12, int(min_dim * 0.12))
        long_lines = 0
        sides = {"top": False, "bottom": False, "left": False, "right": False}
        for line in lines:
            coords = np.asarray(line).reshape(-1)
            if coords.size < 4:
                continue
            x1l, y1l, x2l, y2l = (float(coords[0]), float(coords[1]), float(coords[2]), float(coords[3]))
            dx, dy = x2l - x1l, y2l - y1l
            if math.hypot(dx, dy) <= min_dim * 0.38:
                continue
            long_lines += 1
            angle = abs(math.degrees(math.atan2(dy, dx)))
            angle = min(angle, 180.0 - angle)
            if angle <= 12.0:
                avg_y = (y1l + y2l) * 0.5
                if avg_y <= border_margin:
                    sides["top"] = True
                elif avg_y >= roi_h - border_margin:
                    sides["bottom"] = True
            elif abs(angle - 90.0) <= 12.0:
                avg_x = (x1l + x2l) * 0.5
                if avg_x <= border_margin:
                    sides["left"] = True
                elif avg_x >= roi_w - border_margin:
                    sides["right"] = True

        side_count = sum(sides.values())
        if side_count >= 4:
            return 0.2
        if side_count == 3:
            return 0.45
        if side_count == 2 and long_lines >= 4:
            return 0.65
        if long_lines >= 6:
            return 0.72
        return 0.85

    # ── Layer 7: ONNX Anti-Spoof Model ───────────────────────────────
    def _onnx_antispoof_score(self, roi: np.ndarray) -> Optional[float]:
        if self._antispoof_session is None:
            return None
        try:
            resized = cv2.resize(roi, (self._antispoof_w, self._antispoof_h), interpolation=cv2.INTER_LINEAR)
            rgb = cv2.cvtColor(resized, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
            blob = np.expand_dims(np.transpose(rgb, (2, 0, 1)), axis=0)
            logits = self._antispoof_session.run(None, {self._antispoof_input_name: blob})[0][0]
            exp_logits = np.exp(logits - np.max(logits))
            probs = exp_logits / exp_logits.sum()
            self._last_onnx_idx0 = float(probs[0])
            self._last_onnx_idx1 = float(probs[1]) if len(probs) > 1 else float("nan")
            real_prob = float(probs[0])
            self._onnx_score_history.append(real_prob)
            if len(self._onnx_score_history) >= 3:
                real_prob = float(np.median(self._onnx_score_history))
            self._onnx_consecutive_failures = 0
            return float(np.clip(real_prob, 0.0, 1.0))
        except Exception as e:
            self._onnx_consecutive_failures += 1
            if self._onnx_consecutive_failures >= 5:
                logger.warning("ONNX anti-spoof: %d consecutive failures: %s", self._onnx_consecutive_failures, e)
            return None

    # ── ROI Extraction (expanded square + BORDER_REFLECT_101) ────────
    def _extract_roi(self, frame: np.ndarray, face: Any) -> Optional[np.ndarray]:
        try:
            x1, y1, x2, y2 = [int(v) for v in face.bbox]
            h, w = frame.shape[:2]
            crop_size = int(max(max(1, x2 - x1), max(1, y2 - y1)) * 1.5)
            if crop_size <= 1:
                return None
            cx, cy = (x1 + x2) * 0.5, (y1 + y2) * 0.5
            crop_x1, crop_y1 = int(cx - crop_size * 0.5), int(cy - crop_size * 0.5)
            crop_x2, crop_y2 = crop_x1 + crop_size, crop_y1 + crop_size
            sx1, sy1 = max(0, crop_x1), max(0, crop_y1)
            sx2, sy2 = min(w, crop_x2), min(h, crop_y2)
            if sx2 <= sx1 or sy2 <= sy1:
                return None
            roi = frame[sy1:sy2, sx1:sx2]
            top, left = max(0, -crop_y1), max(0, -crop_x1)
            bottom, right = max(0, crop_y2 - h), max(0, crop_x2 - w)
            if top or bottom or left or right:
                roi = cv2.copyMakeBorder(roi, top, bottom, left, right, cv2.BORDER_REFLECT_101)
            interp = cv2.INTER_LANCZOS4 if crop_size < 128 else cv2.INTER_AREA
            return cv2.resize(roi, (128, 128), interpolation=interp)
        except Exception as e:
            logger.error("ROI extraction failed: %s", e)
            return None

    # ── Layer 8: Landmark Depth Geometry ─────────────────────────────
    def _depth_geometry_score(self, face: Any) -> float:
        kps = getattr(face, "kps", None)
        if kps is None or len(kps) < 5:
            return 0.5
        le, re, nose, lm, rm = kps[0], kps[1], kps[2], kps[3], kps[4]
        eye_dist = float(np.hypot(le[0] - re[0], le[1] - re[1]))
        if eye_dist < 1.0:
            return 0.3
        asymmetry = abs(float(np.hypot(nose[0] - le[0], nose[1] - le[1])) - float(np.hypot(nose[0] - re[0], nose[1] - re[1]))) / eye_dist
        eye_mid_y, mouth_mid_y = (le[1] + re[1]) / 2.0, (lm[1] + rm[1]) / 2.0
        vert_ratio = abs(nose[1] - eye_mid_y) / (abs(mouth_mid_y - nose[1]) + 1e-6)
        width_ratio = float(np.hypot(lm[0] - rm[0], lm[1] - rm[1])) / eye_dist
        self._landmark_ratios.append([asymmetry, vert_ratio, width_ratio])
        if len(self._landmark_ratios) < 5:
            return 0.5
        mean_var = float(np.mean(np.std(np.array(list(self._landmark_ratios)), axis=0)))
        if mean_var < 0.003:
            return 0.2
        if mean_var < 0.008:
            return 0.5
        if mean_var > 0.12:
            return 0.45
        if mean_var > 0.05:
            return 0.62
        return float(np.clip(0.55 + mean_var * 10, 0.55, 0.95))

    # ── Layer 9: Color Histogram Temporal Consistency ────────────────
    def _histogram_consistency_score(self, roi: np.ndarray) -> float:
        hsv = cv2.cvtColor(roi, cv2.COLOR_BGR2HSV)
        hist = cv2.calcHist([hsv], [0, 1], None, [18, 8], [0, 180, 0, 256]).flatten().astype(np.float32)
        hist /= (hist.sum() + 1e-7)
        self._hist_history.append(hist)
        if len(self._hist_history) < 5:
            return 0.60
        hists = list(self._hist_history)
        sims = [float(cv2.compareHist(hists[i - 1], hists[i], cv2.HISTCMP_CORREL)) for i in range(1, len(hists))]
        mean_sim, std_sim = float(np.mean(sims)), float(np.std(sims))
        if mean_sim > 0.999 and std_sim < 0.0005:
            return 0.45
        if mean_sim > 0.996 and std_sim < 0.001:
            return 0.55
        if mean_sim < 0.70:
            return 0.55
        return float(np.clip(0.62 + np.clip(std_sim / 0.006, 0.0, 1.0) * 0.20 + np.clip((1.0 - mean_sim) / 0.08, 0.0, 1.0) * 0.13, 0.55, 0.95))

    # ── Anti-Replay: True 64-bit dHash + 16x16 Structural Guard ──────
    def _replay_detection(self, roi: np.ndarray) -> float:
        frame_hash = compute_dhash64(roi)
        small = cv2.cvtColor(cv2.resize(roi, (16, 16), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)
        structure = np.packbits(small > small.mean()).tobytes()
        self.ambiguous_crop = False

        cmos_noise = False
        comparison = "not_comparable"
        if self._last_raw_roi is not None and self._last_raw_roi.shape == roi.shape:
            diff_val = cv2.norm(roi, self._last_raw_roi, cv2.NORM_L1) / roi.size
            comparison = "identical" if diff_val == 0 else "different"
            if 0.8 <= diff_val <= 12.0:
                cmos_noise = True
        self._clear_last_raw_roi()
        self._previous_crop_comparison = comparison
        self._last_raw_roi = roi.copy()

        coarse = [(h, s) for h, s in self._frame_hashes if hamming_distance64(h, frame_hash) < 3]
        self._frame_hashes.append((frame_hash, structure))
        matches = len(coarse)
        self._current_crop_repeated = bool(matches)

        if (
            coarse
            and comparison != "identical"
            and not self.replay_flagged_this_session()
            and float(small.std()) >= 8.0
            and all(
                sum((b1 ^ b2).bit_count() for b1, b2 in zip(s, structure)) > 64
                for _, s in coarse
            )
        ):
            self.ambiguous_crop = True
            return 0.5

        if matches == 0:
            self._duplicate_frame_count = max(0, self._duplicate_frame_count - 1)
            return 0.95

        if cmos_noise and not self.replay_flagged_this_session() and self._duplicate_frame_count < 2 and matches <= 2:
            self._duplicate_frame_count = max(self._duplicate_frame_count, 1)
            return 0.85

        self._duplicate_frame_count += 1
        if self._duplicate_frame_count <= 2:
            return 0.80
        if self._duplicate_frame_count <= 5:
            return 0.50
        return 0.10
