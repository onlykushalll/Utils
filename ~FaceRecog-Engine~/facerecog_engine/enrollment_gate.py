"""Safety rails around replacing an enrolled face gallery.

Standalone cross-platform port of MajestyGuard daemon (`enrollment_gate.py`):
- Owner continuity: blocks replacing an existing profile unless the new face
  recognizably matches the enrolled owner (prevents unlocked-desktop takeover).
- Atomic backup listing, pruning, and latest-valid SHA-256-checked rollback.
- Non-biometric JSON outcome file writer/reader.
- Injectable `unprotect` and `authorize_reset` callbacks (defaults to Windows
  DPAPI when available on Windows; never falls back to plaintext).
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Mapping, Optional

import numpy as np

CONTINUITY_ENV = "FR_ENROLL_CONTINUITY"
RESULT_FILE = "enroll_result.json"
MAX_GALLERY_BYTES = 4 * 1024 * 1024

MEDIAN_BEST_MIN = 0.45
PER_TEMPLATE_MIN = 0.35
FRACTION_MIN = 0.70
KEEP_BACKUPS = 2
EXPECTED_EMBEDDING_DIM = 512

Unprotect = Callable[[bytes], bytes]


@dataclass(frozen=True)
class Verdict:
    allowed: bool
    reason: str
    median_best: float = 0.0
    fraction: float = 0.0


def continuity_required(env: Optional[Mapping[str, str]] = None) -> bool:
    env = os.environ if env is None else env
    return str(env.get(CONTINUITY_ENV, "1")).strip() != "0"


def _default_unprotect(data: bytes) -> bytes:
    import win32crypt  # type: ignore

    _description, payload = win32crypt.CryptUnprotectData(data, None, None, None, 1)
    return payload


def _normalised(arr: np.ndarray) -> Optional[np.ndarray]:
    try:
        out = np.asarray(arr, dtype=np.float32)
    except (TypeError, ValueError):
        return None
    if out.ndim != 2 or out.shape[0] < 1 or out.shape[1] < 2 or not np.all(np.isfinite(out)):
        return None
    norms = np.linalg.norm(out, axis=1, keepdims=True)
    if not np.all(np.isfinite(norms)) or float(norms.min()) < 1e-6:
        return None
    return out / norms


def list_backups(gallery_path: Path | str) -> list[Path]:
    gallery_path = Path(gallery_path)
    pattern = f"{gallery_path.stem}.backup-*{gallery_path.suffix}"
    return sorted(gallery_path.parent.glob(pattern), key=lambda p: p.name)


def prune_backups(paths: list[Path | str], keep: int = KEEP_BACKUPS) -> list[Path]:
    removed: list[Path] = []
    for target in paths:
        backups = list_backups(target)
        for old in backups[: max(0, len(backups) - max(0, int(keep)))]:
            try:
                old.unlink()
                removed.append(old)
            except OSError:
                pass
    return removed


def read_gallery(
    path: Path | str, unprotect: Optional[Unprotect] = None
) -> tuple[str, Optional[np.ndarray]]:
    """Return ('none', None), ('ok', normalised_array), or ('unreadable', None)."""
    path = Path(path)
    try:
        with path.open("rb") as stream:
            blob = stream.read(MAX_GALLERY_BYTES + 1)
        if len(blob) > MAX_GALLERY_BYTES:
            return "unreadable", None
    except FileNotFoundError:
        return ("unreadable" if path.is_symlink() else "none"), None
    except OSError:
        return "unreadable", None

    decoder = unprotect or (_default_unprotect if os.name == "nt" else None)
    if decoder is None:
        return "unreadable", None
    try:
        raw = decoder(blob)
        arr = _normalised(np.load(io.BytesIO(raw), allow_pickle=False))
    except Exception:
        return "unreadable", None
    return ("ok", arr) if arr is not None else ("unreadable", None)


def check_continuity(
    new_gallery: np.ndarray,
    existing_path: Path | str,
    *,
    required: Optional[bool] = None,
    unprotect: Optional[Unprotect] = None,
    authorize_reset: Optional[Callable[[], bool]] = None,
) -> Verdict:
    """Decide whether ``new_gallery`` may replace the gallery at ``existing_path``."""
    new = _normalised(new_gallery)
    if new is None:
        return Verdict(False, "invalid_new_gallery")

    existing_path = Path(existing_path)
    status, old = read_gallery(existing_path, unprotect)
    try:
        resetting = not (continuity_required() if required is None else required)
        if status == "none" and not list_backups(existing_path):
            return Verdict(True, "first_enrollment")
        if resetting:
            if authorize_reset is None:
                return Verdict(False, "reset_not_authorized")
            try:
                approved = bool(authorize_reset())
            except Exception:
                approved = False
            return Verdict(approved, "continuity_waived" if approved else "reset_not_authorized")
        if status != "ok" or old is None or old.shape[1] != new.shape[1]:
            return Verdict(False, "existing_unreadable")
        best = (new @ old.T).max(axis=1)
        median = float(np.median(best))
        fraction = float(np.mean(best >= PER_TEMPLATE_MIN))
        if median >= MEDIAN_BEST_MIN and fraction >= FRACTION_MIN:
            return Verdict(True, "continuity_ok", median, fraction)
        return Verdict(False, "different_person", median, fraction)
    finally:
        if isinstance(new, np.ndarray) and new.flags.writeable:
            new.fill(0)
        if isinstance(old, np.ndarray) and old.flags.writeable:
            old.fill(0)


def restore_latest_valid_backup(
    gallery_path: Path | str,
    *,
    unprotect: Optional[Unprotect] = None,
    expected_dim: int = EXPECTED_EMBEDDING_DIM,
    expected_sha256: Optional[str] = None,
) -> Optional[Path]:
    """Restore newest backup that decrypts & validates if the live gallery is unusable."""
    gallery_path = Path(gallery_path)
    status, live_arr = read_gallery(gallery_path, unprotect)
    live_valid = status == "ok" and live_arr is not None and live_arr.shape[1] == expected_dim
    if isinstance(live_arr, np.ndarray) and live_arr.flags.writeable:
        live_arr.fill(0)
    if live_valid:
        return None
    for candidate in reversed(list_backups(gallery_path)):
        cand_status, cand_arr = read_gallery(candidate, unprotect)
        cand_valid = cand_status == "ok" and cand_arr is not None and cand_arr.shape[1] == expected_dim
        if isinstance(cand_arr, np.ndarray) and cand_arr.flags.writeable:
            cand_arr.fill(0)
        if not cand_valid:
            continue
        tmp = gallery_path.with_name(f"{gallery_path.name}.restore-{os.getpid()}-{uuid.uuid4().hex[:8]}.tmp")
        try:
            payload = candidate.read_bytes()
            if expected_sha256 is not None and hashlib.sha256(payload).hexdigest() != expected_sha256:
                continue
            with tmp.open("wb") as stream:
                stream.write(payload)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(tmp, gallery_path)
            return candidate
        except OSError:
            tmp.unlink(missing_ok=True)
    return None


def write_result(state_dir: Path | str, outcome: str, detail: str = "") -> bool:
    path = Path(state_dir) / RESULT_FILE
    payload = {"outcome": str(outcome)[:40], "detail": str(detail)[:160], "ts": round(time.time(), 3)}
    tmp = path.with_name(f"{path.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp")
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with tmp.open("wb") as stream:
            stream.write(json.dumps(payload).encode("utf-8"))
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, path)
        return True
    except OSError:
        tmp.unlink(missing_ok=True)
        return False


def read_result(state_dir: Path | str, max_age_s: float = 600.0) -> Optional[dict]:
    try:
        data = json.loads((Path(state_dir) / RESULT_FILE).read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            return None
        age = time.time() - float(data.get("ts", 0))
        if age < -60.0 or age > max_age_s:
            return None
        return {
            "outcome": str(data.get("outcome", "")),
            "detail": str(data.get("detail", "")),
            "ts": float(data["ts"]),
        }
    except (OSError, ValueError, KeyError, TypeError):
        return None
