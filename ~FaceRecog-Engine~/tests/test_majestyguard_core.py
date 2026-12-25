import hashlib
import importlib.util
import io
import math
import os
import sys
import types

import numpy as np

from facerecog_engine.camera_health import (
    CameraFault,
    CameraHealth,
    CameraStatus,
    frame_brightness,
    frame_signature,
)
from facerecog_engine.enrollment_coverage import (
    CALIBRATING,
    CANCELLED,
    CENTER,
    COLLECTING,
    LEFT_MILD,
    LEFT_WIDE,
    RIGHT_MILD,
    UP_LEFT,
    CoverageCollector,
    CoverageConfig,
    Observation,
    assign_bucket,
    pose_from_5pt,
)
from facerecog_engine.enrollment_gate import (
    check_continuity,
    list_backups,
    prune_backups,
    read_result,
    restore_latest_valid_backup,
    write_result,
)
from facerecog_engine import model_prehash


def _serialize_gallery(arr: np.ndarray) -> bytes:
    buf = io.BytesIO()
    np.save(buf, arr, allow_pickle=False)
    return buf.getvalue()[::-1]


def _unprotect(blob: bytes) -> bytes:
    return blob[::-1]


def _unit_vec(rng: np.random.Generator, dim: int = 512) -> np.ndarray:
    v = rng.standard_normal(dim).astype(np.float32)
    return v / np.linalg.norm(v)


def test_camera_health_backoff_frozen_black_and_snapshot(tmp_path):
    now = [0.0]
    blocked = [False]
    h = CameraHealth(
        clock=lambda: now[0],
        base_delay_s=1.0,
        max_delay_s=8.0,
        black_frames_limit=3,
        frozen_frames_limit=5,
        privacy_probe=lambda: blocked[0],
    )
    assert h.status is CameraStatus.HEALTHY

    blocked[0] = True
    assert h.record_open_failure("denied") is CameraFault.PRIVACY_BLOCKED
    assert h.seconds_until_retry() == 1.0
    blocked[0] = False
    assert h.record_open_failure("busy") is CameraFault.OPEN_FAILED
    assert h.seconds_until_retry() == 2.0
    assert h.ready_to_retry() is False
    now[0] += 2.0
    assert h.ready_to_retry() is True

    h.record_open_success("dshow")
    assert h.status is CameraStatus.HEALTHY
    assert h.total_recoveries == 1

    # Frozen identical non-black frame buffer
    bright = np.full((64, 64, 3), 120, dtype=np.uint8)
    sig = frame_signature(bright)
    assert frame_brightness(bright) == 120.0
    for _ in range(4):
        h.observe_frame(120.0, sig)
        now[0] += 0.2
    assert h.fault is CameraFault.FROZEN_FRAMES
    assert "dshow" == h.backends()[-1]  # demotes failing backend

    snap_path = tmp_path / "cam_health.json"
    assert h.write_snapshot(snap_path, capture_open=True) is True
    assert snap_path.is_file()


def test_model_prehash_consumes_digest_and_detects_swap(tmp_path):
    model = tmp_path / "dummy.onnx"
    model.write_bytes(b"original-model-bytes")
    expected_1 = hashlib.sha256(b"original-model-bytes").hexdigest()

    assert model_prehash.start(tmp_path) == 1
    assert model_prehash.digest_for(str(model)) == expected_1

    # Overwrite file — second digest_for must re-hash and detect swap (not return stale cache)
    model.write_bytes(b"tampered-model-bytes")
    expected_2 = hashlib.sha256(b"tampered-model-bytes").hexdigest()
    assert model_prehash.digest_for(str(model)) == expected_2
    assert expected_1 != expected_2


def test_enrollment_coverage_pose_hysteresis_and_zeroize():
    kps = [[200, 200], [300, 200], [250, 250], [220, 300], [280, 300]]
    pose = pose_from_5pt(kps)
    assert pose is not None
    assert abs(pose[0]) < 0.05 and abs(pose[2]) < 1.0

    assert assign_bucket(0.0, 0.0) == CENTER
    assert assign_bucket(0.11, 0.0) is None  # dead-zone hysteresis band
    assert assign_bucket(-0.20, 0.0) == LEFT_MILD
    assert assign_bucket(-0.45, 0.0) == LEFT_WIDE
    assert assign_bucket(0.20, 0.0) == RIGHT_MILD
    assert assign_bucket(-0.20, -0.20) == UP_LEFT

    rng = np.random.default_rng(11)
    base = _unit_vec(rng, 64)
    col = CoverageCollector(CoverageConfig(min_total=10, max_templates=12))
    assert col.state == CALIBRATING
    for i in range(5):
        emb = base + rng.normal(0, 0.01, size=64).astype(np.float32)
        emb /= np.linalg.norm(emb)
        fb = col.feed(Observation(
            t=i * 0.2, frame_id=i, face_count=1, yaw=0.0, pitch=0.0, roll=0.0,
            det_score=0.95, quality=0.85, height_frac=0.45, illumination=128.0,
            live_score=0.92, embedding=emb,
        ))
    assert col.state == COLLECTING
    assert fb.reason == "calibrated"

    # Reject stranger immediately
    stranger = -base
    fb_s = col.feed(Observation(
        t=2.0, frame_id=10, face_count=1, det_score=0.95, quality=0.85,
        height_frac=0.45, illumination=128.0, live_score=0.92, embedding=stranger,
    ))
    assert fb_s.accepted is False
    assert fb_s.reason == "identity_mismatch"

    # cancel() zeroes stored baseline embedding and transitions to CANCELLED
    col.cancel()
    assert col.state == CANCELLED
    assert len(col.samples) == 0


def test_enrollment_gate_continuity_backups_and_result(tmp_path):
    rng = np.random.default_rng(21)
    owner = _unit_vec(rng, 512)
    ortho = _unit_vec(rng, 512)
    ortho -= np.dot(ortho, owner) * owner
    ortho /= np.linalg.norm(ortho)
    same_owner = 0.85 * owner + math.sqrt(1.0 - 0.85**2) * ortho
    same_owner /= np.linalg.norm(same_owner)

    old_gal = np.stack([owner, same_owner])
    gal_path = tmp_path / "gallery.bin"

    # First enrollment passes when no file/backups exist
    assert check_continuity(old_gal, gal_path, unprotect=_unprotect).reason == "first_enrollment"

    # Persist encrypted gallery
    payload = _serialize_gallery(old_gal)
    gal_path.write_bytes(payload)

    # Same owner allowed
    v_ok = check_continuity(np.stack([same_owner]), gal_path, unprotect=_unprotect)
    assert v_ok.allowed is True and v_ok.reason == "continuity_ok"

    # True stranger orthogonal to BOTH owner and same_owner
    stranger = _unit_vec(rng, 512)
    stranger -= np.dot(stranger, owner) * owner
    stranger -= np.dot(stranger, ortho) * ortho
    stranger /= np.linalg.norm(stranger)

    # Different person blocked
    v_bad = check_continuity(np.stack([stranger]), gal_path, unprotect=_unprotect)
    assert v_bad.allowed is False and v_bad.reason == "different_person"

    # Reset requires explicit authorization callback
    assert check_continuity(np.stack([stranger]), gal_path, required=False, unprotect=_unprotect).allowed is False
    assert check_continuity(
        np.stack([stranger]), gal_path, required=False, unprotect=_unprotect, authorize_reset=lambda: True
    ).reason == "continuity_waived"

    # Backup pruning + rollback of corrupted live gallery
    for idx in range(4):
        b = tmp_path / f"gallery.backup-2026120{idx}-000000-000000.bin"
        b.write_bytes(payload)
    removed = prune_backups([gal_path], keep=2)
    assert len(removed) == 2
    assert len(list_backups(gal_path)) == 2

    gal_path.write_bytes(b"corrupt-bytes")
    sha = hashlib.sha256(payload).hexdigest()
    restored = restore_latest_valid_backup(gal_path, unprotect=_unprotect, expected_sha256=sha)
    assert restored is not None
    assert gal_path.read_bytes() == payload

    assert write_result(tmp_path, "ok", "enrolled") is True
    assert read_result(tmp_path)["outcome"] == "ok"


def test_umeyama_alignment_and_vectorized_gallery_matching():
    pkg_root = os.path.dirname(os.path.dirname(__file__))
    rec_path = os.path.join(pkg_root, "facerecog_engine", "core", "recognizer.py")
    spec = importlib.util.spec_from_file_location("_real_recognizer", rec_path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    # Exact recovery of known rotation (15 deg) + scale (1.4) + translation (25, -18)
    theta = math.radians(15.0)
    scale = 1.4
    R = np.array([[math.cos(theta), -math.sin(theta)], [math.sin(theta), math.cos(theta)]], dtype=np.float32) * scale
    t = np.array([25.0, -18.0], dtype=np.float32)
    src = np.array([[10, 20], [50, 20], [30, 45], [15, 65], [45, 65]], dtype=np.float32)
    dst = src @ R.T + t
    M = mod.umeyama_similarity_2d(src, dst)
    proj = src @ M[:, :2].T + M[:, 2]
    assert np.allclose(proj, dst, atol=1e-3)

    # Vectorized gallery matching handles zero/NaN rows safely
    q = np.array([1.0, 0.0, 0.0, 0.0], dtype=np.float32)
    gal = np.array([
        [0.0, 0.0, 0.0, 0.0],
        [np.nan, 1.0, 0.0, 0.0],
        [0.0, 1.0, 0.0, 0.0],
        [0.8, 0.6, 0.0, 0.0],
    ], dtype=np.float32)
    score, idx = mod.FaceRecognizer.score_vs_gallery(q, gal)
    assert idx == 3
    assert math.isclose(score, 0.8, rel_tol=1e-5)


def test_real_engine_preserves_replay_taint_on_obstruction():
    pkg_root = os.path.dirname(os.path.dirname(__file__))
    eng_path = os.path.join(pkg_root, "facerecog_engine", "core", "engine.py")
    exc_mod = sys.modules["facerecog_engine.exceptions"]
    orig_cam_err = getattr(exc_mod, "CameraError", None)
    exc_mod.CameraError = type("CameraError", (Exception,), {})
    added = []
    try:
        if "facerecog_engine.core.recognizer" not in sys.modules:
            stub_rec = types.ModuleType("facerecog_engine.core.recognizer")
            stub_rec.FaceRecognizer = object
            sys.modules["facerecog_engine.core.recognizer"] = stub_rec
            added.append("facerecog_engine.core.recognizer")
        spec = importlib.util.spec_from_file_location("_real_engine", eng_path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
    finally:
        for k in added:
            sys.modules.pop(k, None)
        if orig_cam_err is None:
            delattr(exc_mod, "CameraError")
        else:
            exc_mod.CameraError = orig_cam_err

    eng = mod.FaceSecurityEngine.__new__(mod.FaceSecurityEngine)
    eng.camera_idx = 0
    eng.config = types.SimpleNamespace(
        recognition_threshold=0.75, liveness_threshold=0.70, consensus_threshold=3, min_face_quality=0.40
    )
    eng._kalman = types.SimpleNamespace(reset=lambda: None, update=lambda *a: None)
    eng._camera_health = CameraHealth()
    eng._consecutive_matches = 2
    eng._consecutive_liveness = 2
    calls = []

    class _StubLiveness:
        def reset_temporal_buffers(self):
            calls.append("temporal")
        def reset_session(self):
            calls.append("session")
        def replay_flagged_this_session(self):
            return True
        @property
        def vetoed(self):
            return False

    eng._liveness = _StubLiveness()
    saved_vcam = mod.is_virtual_camera
    mod.is_virtual_camera = lambda idx: False
    try:
        res = eng.process_frame(np.zeros((64, 64, 3), dtype=np.uint8))
    finally:
        mod.is_virtual_camera = saved_vcam

    assert res.camera_obstructed is True
    assert res.replay_flagged is True
    assert calls == ["temporal"]  # must NOT call reset_session()!
    assert eng._consecutive_matches == 0
    assert eng._consecutive_liveness == 0
