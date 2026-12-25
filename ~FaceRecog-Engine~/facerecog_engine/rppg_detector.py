"""
CHROM rPPG blood-flow liveness detector.

Pure signal processing based on de Haan & Jeanne (2013). Real faces can show a
cardiac signal in the 0.67-4.0 Hz band; photos and masks should not.

Upgraded from MajestyGuard daemon:
- Lazy scipy.signal loading + background preloader (~1.5s faster cold start)
- Dynamic effective FPS derived from monotonic per-frame timestamps (MG-D-08)
- Raw `snr` property exposed separately from normalized score
"""
from __future__ import annotations

import importlib.util
import logging
import math
import threading
import time
from collections import deque
from typing import Any

import cv2
import numpy as np

_SCIPY_OK = importlib.util.find_spec("scipy") is not None


class _LazyScipySignal:
    _module = None
    _lock = threading.Lock()

    def _load(self):
        if self._module is None:
            with self._lock:
                if self._module is None:
                    from scipy import signal as real_signal

                    type(self)._module = real_signal
        return self._module

    def __getattr__(self, name):
        return getattr(self._load(), name)


scipy_signal = _LazyScipySignal()


def preload_scipy_signal() -> bool:
    """Import scipy.signal on a background thread. True if a load was started."""
    if not _SCIPY_OK or _LazyScipySignal._module is not None:
        return False
    threading.Thread(target=scipy_signal._load, name="fr-scipy-preload", daemon=True).start()
    return True


logger = logging.getLogger("FaceRecog.rPPG")


class CHROMrPPGDetector:
    MIN_FRAMES = 45
    WINDOW_FRAMES = 90
    # Fallback sample rate used only when fewer than two timestamps exist.
    FPS = 15.0
    FPS_MIN = 5.0
    FPS_MAX = 60.0
    FREQ_LO = 0.67
    FREQ_HI = 4.00

    def __init__(self):
        self._rgb_buf: deque[tuple[float, float, float]] = deque(maxlen=self.WINDOW_FRAMES)
        self._ts_buf: deque[float] = deque(maxlen=self.WINDOW_FRAMES)
        self._score: float = 0.5
        self._snr: float = 0.0

    def reset(self) -> None:
        self._rgb_buf.clear()
        self._ts_buf.clear()
        self._score = 0.5
        self._snr = 0.0

    @property
    def score(self) -> float:
        return self._score

    @property
    def snr(self) -> float:
        """Raw signal-to-noise ratio from the last successful CHROM run (0.0 if none)."""
        return self._snr

    @property
    def has_signal(self) -> bool:
        return len(self._rgb_buf) >= self.MIN_FRAMES

    def update(self, frame: np.ndarray, face: Any) -> float:
        if not _SCIPY_OK:
            return 0.5

        roi = self._skin_roi(frame, face)
        if roi is None or roi.size == 0 or roi.ndim != 3 or roi.shape[2] != 3:
            self._score = 0.5
            return self._score

        b, g, r = cv2.split(roi)
        red = float(np.mean(r))
        green = float(np.mean(g))
        blue = float(np.mean(b))
        if (
            not (math.isfinite(red) and math.isfinite(green) and math.isfinite(blue))
            or red < 15
            or green < 15
        ):
            self._score = 0.5
            return self._score

        self._ts_buf.append(time.monotonic())
        self._rgb_buf.append((red, green, blue))
        if not self.has_signal:
            if len(self._rgb_buf) >= 3:
                frames = np.array(self._rgb_buf, dtype=np.float64)
                red_arr = frames[:, 0]
                green_arr = frames[:, 1]
                red_norm = red_arr / (np.mean(red_arr) + 1e-9)
                green_norm = green_arr / (np.mean(green_arr) + 1e-9)
                chrom_early = 3.0 * red_norm - 2.0 * green_norm
                pulse_std = float(np.std(chrom_early))
                if 1e-4 <= pulse_std <= 0.045:
                    self._score = 0.55
                elif pulse_std < 1e-5:
                    self._score = 0.45
                else:
                    self._score = 0.50
            return self._score

        self._score = self._chrom()
        return self._score

    def _effective_fps(self) -> float:
        """Measured sample rate over the current analysis window, clamped to [FPS_MIN, FPS_MAX]."""
        if len(self._ts_buf) < 2:
            return self.FPS
        span = self._ts_buf[-1] - self._ts_buf[0]
        if span <= 0.0:
            return self.FPS
        fps = (len(self._ts_buf) - 1) / span
        return float(min(max(fps, self.FPS_MIN), self.FPS_MAX))

    def _chrom(self) -> float:
        frames = np.array(self._rgb_buf, dtype=np.float64)
        red = frames[:, 0]
        green = frames[:, 1]
        blue = frames[:, 2]

        fps = self._effective_fps()

        red_norm = red / (np.mean(red) + 1e-9)
        green_norm = green / (np.mean(green) + 1e-9)
        blue_norm = blue / (np.mean(blue) + 1e-9)
        x_signal = 3 * red_norm - 2 * green_norm
        y_signal = 1.5 * red_norm + green_norm - 1.5 * blue_norm
        chrom_signal = x_signal - (np.std(x_signal) + 1e-9) / (np.std(y_signal) + 1e-9) * y_signal

        nyquist = fps / 2.0
        try:
            b, a = scipy_signal.butter(
                4,
                [self.FREQ_LO / nyquist, min(self.FREQ_HI / nyquist, 0.98)],
                btype="band",
            )
            chrom_signal = scipy_signal.filtfilt(b, a, chrom_signal)
        except (ValueError, TypeError, FloatingPointError, ImportError) as e:
            logger.debug("rPPG filter failed: %s", e)
            self._snr = 0.0
            return 0.5

        sample_count = len(chrom_signal)
        fft = np.abs(np.fft.rfft(chrom_signal, n=sample_count * 2))
        freqs = np.fft.rfftfreq(sample_count * 2, d=1.0 / fps)
        mask = (freqs >= self.FREQ_LO) & (freqs <= self.FREQ_HI)
        if mask.sum() < 2:
            self._snr = 0.0
            return 0.5

        snr = float(np.max(fft[mask])) / (float(np.mean(fft[mask])) + 1e-9)
        if not math.isfinite(snr):
            self._snr = 0.0
            return 0.5
        self._snr = snr
        score = float(np.clip((snr - 1.3) / (3.5 - 1.3), 0.0, 1.0))
        logger.debug("rPPG SNR=%.2f -> %.3f (fps=%.1f)", snr, score, fps)
        return score

    def _skin_roi(self, frame: np.ndarray, face: Any) -> np.ndarray | None:
        try:
            x1, y1, x2, y2 = [int(v) for v in face.bbox]
        except (AttributeError, TypeError, ValueError, IndexError):
            return None

        face_h = y2 - y1
        face_w = x2 - x1
        roi = frame[
            max(0, y1 + int(face_h * 0.05)):y1 + int(face_h * 0.35),
            max(0, x1 + int(face_w * 0.20)):x2 - int(face_w * 0.20),
        ]
        return roi if roi.size > 0 else None
