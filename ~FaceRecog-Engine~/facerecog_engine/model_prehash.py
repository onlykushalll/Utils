"""Background SHA-256 pre-hashing for ONNX model packs, overlapped with startup imports.

Ported from MajestyGuard daemon (`model_prehash.py`). Pure stdlib. Digests are
consumed once retrieved so a later call re-hashes the file — a swapped model is
never excused by a stale cache entry.
"""
from __future__ import annotations

import hashlib
import os
import threading
from concurrent.futures import Future, ThreadPoolExecutor
from pathlib import Path
from typing import Optional

_CHUNK = 1 << 20
_LOCK = threading.Lock()
_FUTURES: dict[str, Future] = {}
_EXECUTOR: Optional[ThreadPoolExecutor] = None


def cache_key(path: str) -> str:
    return os.path.normcase(os.path.abspath(path))


def sha256_file(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(_CHUNK), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _executor() -> ThreadPoolExecutor:
    global _EXECUTOR
    if _EXECUTOR is None:
        _EXECUTOR = ThreadPoolExecutor(max_workers=3, thread_name_prefix="fr-model-hash")
    return _EXECUTOR


def _onnx_files(directory: str) -> list[str]:
    found: list[str] = []
    if not directory or not os.path.isdir(directory):
        return found
    for dirpath, _dirnames, filenames in os.walk(directory):
        for filename in sorted(filenames):
            if filename.lower().endswith(".onnx"):
                found.append(os.path.join(dirpath, filename))
    return found


def start(*directories: str | Path) -> int:
    """Begin hashing every ``*.onnx`` under the directories. Returns files queued."""
    queued = 0
    with _LOCK:
        for directory in directories:
            for path in _onnx_files(str(directory)):
                key = cache_key(path)
                existing = _FUTURES.get(key)
                if existing is not None and (
                    not existing.done() or (not existing.cancelled() and existing.exception() is None)
                ):
                    continue
                _FUTURES[key] = _executor().submit(sha256_file, path)
                queued += 1
    return queued


def digest_for(path: str) -> str:
    """Return SHA-256 of ``path`` (consumes any queued background hash)."""
    key = cache_key(path)
    with _LOCK:
        future = _FUTURES.pop(key, None)
    if future is None:
        return sha256_file(path)
    return future.result()
