"""
attention_detector.py — MediaPipe iris gaze VARIABILITY detector.

Upgraded from MajestyGuard daemon:
- Eye-axis roll, translation, and zoom-normalized iris coordinates
- Aspect-ratio-corrected Eye Aspect Ratio (EAR) blink detection
- Expiring blink window (_blink_hist deque) so old blinks expire with gaze history
- Safe 5-point landmark fallback when MediaPipe is unavailable
"""
from __future__ import annotations

import logging
import math
from collections import deque
from typing import Any

import cv2
import numpy as np

logger = logging.getLogger("FaceRecog.Attention")

_LEFT_IRIS = 468
_RIGHT_IRIS = 473
_L_EAR_V = [(159, 145), (158, 153)]
_L_EAR_H = (33, 133)
_R_EAR_V = [(386, 374), (385, 380)]
_R_EAR_H = (362, 263)

_MIN_STD_LIVE = 0.008
_SPOOF_STD_MAX = 0.002
_HISTORY_LEN = 45
_EAR_BLINK_THRESH = 0.18


class AttentionDetector:
    def __init__(self):
        self._mesh = None
        self._ready = False

        self._iris_x_hist: deque[float] = deque(maxlen=_HISTORY_LEN)
        self._iris_y_hist: deque[float] = deque(maxlen=_HISTORY_LEN)
        self._kps_gaze_hist: deque[tuple[float, float]] = deque(maxlen=_HISTORY_LEN)

        self._blink_hist: deque[bool] = deque(maxlen=_HISTORY_LEN)
        self._blink_count = 0
        self._was_blinking = False
        self._frames_watched = 0

        try:
            import mediapipe as mp
            self._mesh = mp.solutions.face_mesh.FaceMesh(
                static_image_mode=False,
                max_num_faces=1,
                refine_landmarks=True,
                min_detection_confidence=0.5,
                min_tracking_confidence=0.5,
            )
            self._ready = True
            logger.info("AttentionDetector ready (gaze variability mode)")
        except Exception as e:
            logger.warning("MediaPipe unavailable — attention layer using fallback: %s", e)

    def score(self, frame: np.ndarray, face: Any = None) -> float:
        """
        Returns 0.0-1.0.
          >= 0.70 -> live person (eyes moving and/or blinking)
          <= 0.35 -> suspicious (eyes never move — possible static photo)
          0.5     -> neutral (not enough history yet, or MediaPipe unavailable)
        """
        if not self._ready or self._mesh is None:
            if face is not None:
                return self._score_kps_gaze(face)
            return 0.5

        rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
        result = self._mesh.process(rgb)

        if not result.multi_face_landmarks or len(result.multi_face_landmarks) != 1:
            self.reset()
            if face is not None:
                return self._score_kps_gaze(face)
            return 0.5

        lm = result.multi_face_landmarks[0].landmark
        aspect = frame.shape[0] / frame.shape[1]
        iris_x, iris_y = self._iris_position(lm, aspect)
        if iris_x is None:
            self.reset()
            return 0.5
        ear = self._ear(lm, aspect)
        if not math.isfinite(ear):
            self.reset()
            return 0.5

        self._iris_x_hist.append(iris_x)
        self._iris_y_hist.append(iris_y)
        self._frames_watched = len(self._iris_x_hist)
        is_blinking = ear < _EAR_BLINK_THRESH
        self._blink_hist.append(self._was_blinking and not is_blinking)
        self._blink_count = sum(self._blink_hist)
        self._was_blinking = is_blinking

        return self._compute_score()

    def _iris_position(self, lm, aspect: float = 1.0):
        """Project iris onto each eye's own axis in square-pixel units."""
        try:
            positions = []
            for center, (start, end) in ((_LEFT_IRIS, _L_EAR_H), (_RIGHT_IRIS, _R_EAR_H)):
                iris, a, b = lm[center], lm[start], lm[end]
                dx, dy = b.x - a.x, (b.y - a.y) * aspect
                width_sq = dx * dx + dy * dy
                if not math.isfinite(width_sq) or width_sq < 1e-10:
                    return None, None
                ox = iris.x - (a.x + b.x) * 0.5
                oy = (iris.y - (a.y + b.y) * 0.5) * aspect
                x = (ox * dx + oy * dy) / width_sq
                y = (oy * dx - ox * dy) / width_sq
                if not (abs(x) <= 0.65 and abs(y) <= 0.65):
                    return None, None
                positions.append((x, y))
            (lx, ly), (rx, ry) = positions
            return (lx + rx) * 0.5, (ly + ry) * 0.5
        except (AttributeError, IndexError, TypeError, ValueError):
            return None, None

    def _ear(self, lm, aspect: float = 1.0) -> float:
        """Eye Aspect Ratio averaged across left and right eyes."""
        def distance(a, b):
            return math.hypot(lm[a].x - lm[b].x, (lm[a].y - lm[b].y) * aspect)

        def _single(v_pairs, h_pair):
            v_sum = sum(distance(a, b) for a, b in v_pairs)
            h = distance(*h_pair)
            if h < 1e-5:
                return math.nan
            return v_sum / (len(v_pairs) * h)

        return (_single(_L_EAR_V, _L_EAR_H) + _single(_R_EAR_V, _R_EAR_H)) / 2.0

    def _compute_score(self) -> float:
        n = len(self._iris_x_hist)
        if n < 8:
            return 0.5

        xs = np.array(self._iris_x_hist)
        ys = np.array(self._iris_y_hist)
        std = float(np.mean([np.std(xs), np.std(ys)]))
        if not math.isfinite(std):
            return 0.5

        if std >= _MIN_STD_LIVE:
            variability_score = 1.0
        elif std <= _SPOOF_STD_MAX:
            variability_score = 0.2
        else:
            variability_score = 0.2 + 0.8 * (
                (std - _SPOOF_STD_MAX) / (_MIN_STD_LIVE - _SPOOF_STD_MAX)
            )

        if self._frames_watched >= _HISTORY_LEN:
            blink_score = 1.0 if self._blink_count else 0.4
        else:
            blink_score = 0.5

        final = variability_score * 0.70 + blink_score * 0.30
        return float(np.clip(final, 0.0, 1.0))

    def _score_kps_gaze(self, face: Any) -> float:
        kps = getattr(face, "kps", None)
        if kps is None or len(kps) < 5:
            return 0.5
        try:
            pts = np.asarray(kps, dtype=np.float32)
            if pts.ndim != 2 or pts.shape[0] < 5 or pts.shape[1] < 2 or not np.all(np.isfinite(pts)):
                return 0.5
            left_eye, right_eye, nose = pts[0], pts[1], pts[2]
            eye_w = float(np.linalg.norm(right_eye - left_eye))
            if not math.isfinite(eye_w) or eye_w < 1.0:
                return 0.5
            eye_mid = (left_eye + right_eye) * 0.5
            gx = float((nose[0] - eye_mid[0]) / eye_w)
            gy = float((nose[1] - eye_mid[1]) / eye_w)
            if not (math.isfinite(gx) and math.isfinite(gy)):
                return 0.5
            self._kps_gaze_hist.append((gx, gy))
            if len(self._kps_gaze_hist) < 8:
                return 0.5
            arr = np.array(self._kps_gaze_hist)
            std = float(np.mean([np.std(arr[:, 0]), np.std(arr[:, 1])]))
            if not math.isfinite(std):
                return 0.5
            return 0.35 if std <= 0.0015 else 0.5
        except Exception:
            return 0.5

    def reset(self) -> None:
        self._iris_x_hist.clear()
        self._iris_y_hist.clear()
        self._kps_gaze_hist.clear()
        self._blink_hist.clear()
        self._blink_count = 0
        self._was_blinking = False
        self._frames_watched = 0

    def close(self) -> None:
        """Release MediaPipe resources."""
        self.reset()
        if self._mesh is not None:
            try:
                self._mesh.close()
            except Exception:
                pass
            self._mesh = None
            self._ready = False
