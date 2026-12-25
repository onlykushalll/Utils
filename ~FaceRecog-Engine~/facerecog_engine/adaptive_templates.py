"""Slow, bounded, drift-guarded growth of enrolled face templates.

Ported from MajestyGuard daemon (`adaptive_templates.py`), made cross-platform:
- Enrollment ("anchor") templates are never mutated, replaced, or deleted here.
- Candidates require owner confirmation, full liveness, single face, high quality,
  a multi-frame steady streak, anchor-centroid proximity (no "boiling frog" drift),
  novelty vs existing templates, monotonic pacing, and a daily cap.
- Persisted storage uses injectable `protect`/`unprotect` hooks (defaults to
  Windows DPAPI on Windows, or no persistence if no protector is supplied on POSIX).
- Evicted/cleared vectors are zeroized in place; re-enrolling changes the SHA-256
  anchor fingerprint and automatically discards the adaptive pool.
"""
from __future__ import annotations

import hashlib
import io
import math
import os
import time
from pathlib import Path
from typing import Callable, Optional

import numpy as np

MATCH_MIN = 0.80
ANCHOR_CENTROID_MIN = 0.70
NOVELTY_MAX = 0.93
LIVENESS_MIN = 0.85
QUALITY_MIN = 0.60
STEADY_FRAMES = 3

MIN_GAP_S = 20 * 60
MAX_PER_DAY = 3
MAX_POOL = 12

PENALTY = 0.02
MAX_BOOST = 0.08

Protect = Callable[[bytes], bytes]


def fingerprint(anchors: np.ndarray) -> str:
    a = np.ascontiguousarray(np.asarray(anchors, dtype=np.float32))
    return hashlib.sha256(a.tobytes()).hexdigest()[:32]


def _unit(v) -> Optional[np.ndarray]:
    try:
        arr = np.asarray(v, dtype=np.float32).reshape(-1)
    except (TypeError, ValueError):
        return None
    n = float(np.linalg.norm(arr))
    if not np.isfinite(n) or n < 1e-6:
        return None
    return arr / n


def _dpapi_protect(data: bytes) -> bytes:
    import win32crypt  # type: ignore
    return win32crypt.CryptProtectData(data, "FaceRecog adaptive templates", None, None, None, 0)


def _dpapi_unprotect(data: bytes) -> bytes:
    import win32crypt  # type: ignore
    return win32crypt.CryptUnprotectData(data, None, None, None, 0)[1]


class AdaptiveTemplateStore:
    def __init__(
        self,
        path: Optional[Path | str],
        anchors: np.ndarray,
        *,
        protect: Optional[Protect] = None,
        unprotect: Optional[Protect] = None,
        clock: Callable[[], float] = time.time,
        monotonic: Optional[Callable[[], float]] = None,
        enabled: bool = True,
        max_pool: int = MAX_POOL,
    ) -> None:
        self.enabled = bool(enabled)
        self._path = Path(path) if path else None
        self._clock = clock
        self._monotonic = monotonic or (time.monotonic if clock is time.time else clock)
        self._start_mono = float(self._monotonic())
        self._last_added_mono: Optional[float] = None
        self._max_pool = max(1, int(max_pool))
        self._protect = protect
        self._unprotect = unprotect
        if self._path is not None and protect is None and os.name == "nt":
            self._protect, self._unprotect = _dpapi_protect, _dpapi_unprotect

        anchors_arr = np.asarray(anchors, dtype=np.float32)
        rows = [u for u in (_unit(r) for r in anchors_arr) if u is not None]
        self._anchors = np.stack(rows) if rows else np.zeros((0, 0), dtype=np.float32)
        self._centroid = _unit(self._anchors.mean(axis=0)) if rows else None
        self._fp = fingerprint(self._anchors) if rows else ""
        self._pool: list[np.ndarray] = []
        self._added_at: list[float] = []
        self._added_mono: list[Optional[float]] = []
        self._session_mono_history: list[float] = []
        self._steady = 0
        if self.enabled:
            self._load()

    @property
    def size(self) -> int:
        return len(self._pool)

    def matrix(self) -> Optional[np.ndarray]:
        return np.stack(self._pool) if (self.enabled and self._pool) else None

    def boosted(self, embedding: np.ndarray, anchor_best: float) -> float:
        """Bounded evaluation metric only — never raises score by more than MAX_BOOST."""
        if not self.enabled or not self._pool:
            return anchor_best
        e = _unit(embedding)
        if e is None:
            return anchor_best
        adaptive = float(np.max(np.stack(self._pool) @ e)) - PENALTY
        return float(min(max(anchor_best, adaptive), anchor_best + MAX_BOOST))

    def consider(
        self,
        embedding: np.ndarray,
        *,
        anchor_score: float,
        liveness: float,
        quality: float,
        face_count: int,
        owner_confirmed: bool,
        full_liveness: bool = True,
    ) -> bool:
        """Offer one confident owner frame. Returns True only when a template was added."""
        if not self.enabled or self._anchors.size == 0:
            return False
        ok = (
            owner_confirmed
            and full_liveness
            and face_count == 1
            and liveness >= LIVENESS_MIN
            and quality >= QUALITY_MIN
            and anchor_score >= MATCH_MIN
        )
        if not ok:
            self._steady = 0
            return False
        self._steady += 1
        if self._steady < STEADY_FRAMES:
            return False
        self._steady = 0

        e = _unit(embedding)
        if e is None or e.size != self._anchors.shape[1]:
            return False

        now = self._clock()
        now_mono = float(self._monotonic())
        if self._last_added_mono is not None:
            if now_mono - self._last_added_mono < MIN_GAP_S:
                return False
        elif self._added_at:
            last_wall = self._added_at[-1]
            if last_wall <= now:
                if now - last_wall < MIN_GAP_S:
                    return False
            elif now_mono - self._start_mono < MIN_GAP_S:
                return False

        persisted_recent = sum(
            1 for t, m in zip(self._added_at, self._added_mono)
            if m is None and now - t < 86400.0
        )
        session_recent = sum(
            1 for tm in self._session_mono_history
            if now_mono - tm < 86400.0
        )
        if persisted_recent + session_recent >= MAX_PER_DAY:
            return False

        if self._centroid is None or float(self._centroid @ e) < ANCHOR_CENTROID_MIN:
            return False

        existing = self._anchors if not self._pool else np.vstack([self._anchors, np.stack(self._pool)])
        if float(np.max(existing @ e)) >= NOVELTY_MAX:
            return False

        self._pool.append(e)
        self._added_at.append(now)
        self._added_mono.append(now_mono)
        self._session_mono_history.append(now_mono)
        self._last_added_mono = now_mono
        while len(self._pool) > self._max_pool:
            evicted = self._pool.pop(0)
            if isinstance(evicted, np.ndarray) and evicted.flags.writeable:
                evicted.fill(0)
            self._added_at.pop(0)
            if self._added_mono:
                self._added_mono.pop(0)
        self._save()
        return True

    def reset_streak(self) -> None:
        self._steady = 0

    def clear(self) -> None:
        for vec in self._pool:
            if isinstance(vec, np.ndarray) and vec.flags.writeable:
                vec.fill(0)
        self._pool.clear()
        self._added_at.clear()
        self._added_mono.clear()
        self._session_mono_history.clear()
        self._last_added_mono = None
        self._steady = 0
        if self._path is not None:
            try:
                self._path.unlink(missing_ok=True)
            except OSError:
                pass

    def _save(self) -> None:
        if self._path is None or self._protect is None:
            return
        tmp = self._path.with_name(f"{self._path.name}.{os.getpid()}.tmp")
        pool_arr: Optional[np.ndarray] = None
        try:
            pool_arr = np.stack(self._pool)
            buf = io.BytesIO()
            np.savez(
                buf,
                pool=pool_arr,
                added=np.asarray(self._added_at, dtype=np.float64),
                fp=np.frombuffer(self._fp.encode(), dtype=np.uint8),
            )
            tmp.write_bytes(self._protect(buf.getvalue()))
            os.replace(tmp, self._path)
        except Exception:
            pass
        finally:
            if isinstance(pool_arr, np.ndarray) and pool_arr.flags.writeable:
                pool_arr.fill(0)
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass

    def _load(self) -> None:
        if self._path is None or self._unprotect is None or not self._path.is_file():
            return
        try:
            raw = self._unprotect(self._path.read_bytes())
            with np.load(io.BytesIO(raw), allow_pickle=False) as z:
                fp_raw = bytes(z["fp"].tobytes())
                try:
                    fp = fp_raw.decode("utf-8")
                except UnicodeDecodeError:
                    self.clear()
                    return
                if fp != self._fp:
                    self.clear()
                    return
                pool = np.asarray(z["pool"], dtype=np.float32)
                added = [float(t) for t in z["added"]]
            if pool.ndim != 2 or pool.shape[1] != self._anchors.shape[1] or len(added) != len(pool):
                self.clear()
                return
            now = self._clock()
            for row, t in zip(pool, added):
                u = _unit(row)
                if (
                    u is None
                    or not math.isfinite(t)
                    or t > now + 3600.0
                    or float(self._centroid @ u) < ANCHOR_CENTROID_MIN
                ):
                    continue
                self._pool.append(u)
                self._added_at.append(t)
                self._added_mono.append(None)
            self._pool = self._pool[-self._max_pool:]
            self._added_at = self._added_at[-self._max_pool:]
            self._added_mono = self._added_mono[-self._max_pool:]
        except Exception:
            self._pool.clear()
            self._added_at.clear()
            self._added_mono.clear()
