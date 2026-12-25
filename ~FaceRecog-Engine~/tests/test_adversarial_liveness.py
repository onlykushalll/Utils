import time
import types
from unittest.mock import patch

import numpy as np

from facerecog_engine.adaptive_templates import AdaptiveTemplateStore
from facerecog_engine.liveness_detector import LivenessDetector
from facerecog_engine.pad_physics import (
    compute_5pt_planar_parallax,
    evaluate_pos_multi_roi,
)
from facerecog_engine.virtual_camera_detector import VirtualCameraDetector


def _make_face(bbox=(160, 80, 480, 400), kps=None, det_score=0.95):
    if kps is None:
        kps = np.array(
            [[250, 190], [390, 190], [320, 260], [270, 330], [370, 330]],
            dtype=np.float32,
        )
    return types.SimpleNamespace(bbox=list(bbox), kps=kps, det_score=det_score)


def _textured_face_frame(seed: int = 0, oled_stripes: bool = False) -> np.ndarray:
    rng = np.random.default_rng(seed)
    # Warm skin-ish textured frame (avoids flat-constant shortcuts)
    base = np.zeros((480, 640, 3), dtype=np.uint8)
    base[:, :, 0] = 110  # B
    base[:, :, 1] = 135  # G
    base[:, :, 2] = 180  # R
    noise = rng.integers(-22, 23, size=(480, 640, 3), dtype=np.int16)
    img = np.clip(base.astype(np.int16) + noise, 0, 255).astype(np.uint8)
    if oled_stripes:
        y = np.arange(480)[:, None]
        wave = (38 * np.sin(2.0 * np.pi * y / 4.0)).astype(np.int16)
        img = np.clip(img.astype(np.int16) + wave[:, :, None], 0, 255).astype(np.uint8)
    return img


def test_warmup_cap_and_canonical_12_keys():
    liv = LivenessDetector(model_dir="")
    face = _make_face()
    for i in range(4):
        s = liv.score_full(_textured_face_frame(seed=100 + i), face)
        assert s <= 0.65
    bd = liv.get_layer_breakdown()
    assert len(bd) == 12
    assert all(k in bd for k in ("chrom_rppg", "gaze_attention", "fft_moire", "lbp_texture", "dhash_replay"))
    fusion = liv.get_fusion_result()
    assert fusion is not None
    assert 0.01 <= fusion.score <= 1.0


def test_replay_taint_persists_across_temporal_reset_and_clears_on_session_reset():
    liv = LivenessDetector(model_dir="")
    face = _make_face()
    frozen = _textured_face_frame(seed=42)
    # Feed identical frame repeatedly to trip duplicate-frame replay gate
    scores = [liv.score_full(frozen, face) for _ in range(8)]
    assert liv.replay_flagged_this_session() is True
    assert liv.replay_hold_seconds() > 0
    assert scores[-1] <= 0.1

    # Unauthenticated retry reset must NOT wipe replay evidence
    liv.reset_temporal_buffers()
    assert liv.replay_flagged_this_session() is True

    # Full new-session reset clears replay taint
    liv.reset_session()
    assert liv.replay_flagged_this_session() is False
    assert liv.replay_hold_seconds() == 0


def test_h16_stale_score_fails_closed():
    liv = LivenessDetector(model_dir="")
    face = _make_face()
    for i in range(5):
        liv.score_full(_textured_face_frame(seed=200 + i), face)
    assert liv._last_smoothed_score > 0.0

    dark = np.zeros((480, 640, 3), dtype=np.uint8)
    # Fresh dark frame (<4s) may return cached smoothed score
    assert liv.score_full(dark, face) == liv._last_smoothed_score
    # Artificially age cached score past _STALE_SCORE_MAX_AGE_S
    liv._last_smoothed_score_time = time.monotonic() - (liv._STALE_SCORE_MAX_AGE_S + 1.0)
    assert liv.score_full(dark, face) == 0.0


def test_oled_pwm_banding_triggers_hard_veto():
    liv = LivenessDetector(model_dir="")
    face = _make_face()
    for i in range(5):
        score = liv.score_full(_textured_face_frame(seed=300 + i, oled_stripes=True), face)
    assert liv.vetoed is True
    assert "screenBanding" in liv.veto_reasons
    assert score <= 0.28


def test_5pt_planar_parallax_distinguishes_flat_photo_vs_3d_head():
    ref = [
        [200.0, 200.0],  # L eye
        [300.0, 200.0],  # R eye
        [250.0, 250.0],  # nose
        [220.0, 300.0],  # L mouth
        [280.0, 300.0],  # R mouth
    ]
    # Pure 2D affine shear/tilt (flat photo rocked sideways: nose stays on the plane)
    def affine(pt):
        x, y = pt
        return [0.92 * x + 0.12 * y + 10.0, 0.98 * y - 0.02 * x]

    # Force a yaw shift via affine shear so yaw_delta exceeds min_yaw_delta
    flat_cur = [
        [200.0, 200.0],
        [300.0, 200.0],
        [262.5, 250.0],  # affine(250, 250) with x' = x + 0.25*(y - 200)
        [245.0, 300.0],  # affine(220, 300)
        [305.0, 300.0],  # affine(280, 300)
    ]
    res_flat = compute_5pt_planar_parallax(ref, flat_cur)
    assert res_flat.measured is True
    assert res_flat.score < 0.25

    # Genuine 3D yaw rotation: outer eye/mouth quad shifts weakly, protruding nose shifts far more
    real_cur = [
        [200.0, 200.0],
        [300.0, 200.0],
        [265.0, 250.0],  # strong non-planar nose parallax
        [220.0, 300.0],
        [280.0, 300.0],
    ]
    res_real = compute_5pt_planar_parallax(ref, real_cur)
    assert res_real.measured is True
    assert res_real.score > 0.90


def test_background_flicker_rejected_in_pos_multi_roi():
    fps = 15.0
    n = 60
    t = np.arange(n) / fps
    flicker = 8.0 * np.sin(2.0 * np.pi * 1.5 * t)
    # Identical 1.5 Hz flicker on both face AND background (room LED / replay brightness attack)
    face_rgb = [(140.0, 120.0 + float(flicker[i]), 100.0) for i in range(n)]
    bg_rgb = [(100.0, 100.0 + float(flicker[i]), 100.0) for i in range(n)]
    res = evaluate_pos_multi_roi(face_rgb, face_rgb, face_rgb, bg_rgb, fps)
    assert res.background_match is True
    assert res.score <= 0.30


def test_adaptive_template_store_drift_novelty_pacing_and_tamper(tmp_path):
    rng = np.random.default_rng(7)
    anchor = rng.standard_normal(64).astype(np.float32)
    anchor /= np.linalg.norm(anchor)
    anchors = np.stack([anchor])

    # Build a novel-yet-close candidate (cosine ~0.85 to anchor, below NOVELTY_MAX=0.93)
    ortho = rng.standard_normal(64).astype(np.float32)
    ortho -= np.dot(ortho, anchor) * anchor
    ortho /= np.linalg.norm(ortho)
    cand = 0.85 * anchor + float(np.sqrt(1.0 - 0.85**2)) * ortho
    cand /= np.linalg.norm(cand)

    # Stranger (cosine ~0.1)
    stranger = ortho.copy()

    now = [1_000_000.0]
    store_path = tmp_path / "adaptive.bin"
    store = AdaptiveTemplateStore(
        store_path,
        anchors,
        protect=lambda b: b[::-1],
        unprotect=lambda b: b[::-1],
        clock=lambda: now[0],
        monotonic=lambda: now[0],
    )

    # Stranger rejected even across 5 steady frames
    for _ in range(5):
        assert store.consider(stranger, anchor_score=0.9, liveness=0.95, quality=0.9, face_count=1, owner_confirmed=True) is False
    assert store.size == 0

    # Reset streak between scenarios (each scenario tests an independent guard)
    store.reset_streak()

    # Near-duplicate (anchor itself) rejected
    for _ in range(3):
        assert store.consider(anchor, anchor_score=0.99, liveness=0.95, quality=0.9, face_count=1, owner_confirmed=True) is False
    assert store.size == 0

    store.reset_streak()

    # Valid novel owner candidate accepted on 3rd steady frame
    assert store.consider(cand, anchor_score=0.85, liveness=0.92, quality=0.85, face_count=1, owner_confirmed=True) is False
    assert store.consider(cand, anchor_score=0.85, liveness=0.92, quality=0.85, face_count=1, owner_confirmed=True) is False
    assert store.consider(cand, anchor_score=0.85, liveness=0.92, quality=0.85, face_count=1, owner_confirmed=True) is True
    assert store.size == 1

    # Min-gap pacing blocks immediate second addition
    ortho2 = rng.standard_normal(64).astype(np.float32)
    ortho2 -= np.dot(ortho2, anchor) * anchor
    ortho2 /= np.linalg.norm(ortho2)
    cand2 = 0.85 * anchor + float(np.sqrt(1.0 - 0.85**2)) * ortho2
    cand2 /= np.linalg.norm(cand2)
    for _ in range(3):
        assert store.consider(cand2, anchor_score=0.85, liveness=0.92, quality=0.85, face_count=1, owner_confirmed=True) is False
    assert store.size == 1

    # After MIN_GAP_S passes, second addition succeeds
    now[0] += 21 * 60
    assert store.consider(cand2, anchor_score=0.85, liveness=0.92, quality=0.85, face_count=1, owner_confirmed=True) is False
    assert store.consider(cand2, anchor_score=0.85, liveness=0.92, quality=0.85, face_count=1, owner_confirmed=True) is False
    assert store.consider(cand2, anchor_score=0.85, liveness=0.92, quality=0.85, face_count=1, owner_confirmed=True) is True
    assert store.size == 2

    # Different anchor fingerprint (re-enrollment) wipes persisted pool
    re_enrolled = np.stack([stranger])
    store2 = AdaptiveTemplateStore(
        store_path,
        re_enrolled,
        protect=lambda b: b[::-1],
        unprotect=lambda b: b[::-1],
        clock=lambda: now[0],
        monotonic=lambda: now[0],
    )
    assert store2.size == 0


def test_virtual_camera_detector_fail_closed_and_hw_checks():
    det = VirtualCameraDetector()
    with patch("os.name", "nt"), \
         patch.object(det, "_directshow_software_camera", return_value=False), \
         patch.object(det, "_get_camera_name", return_value="OBS Virtual Camera"), \
         patch.object(det, "_check_clsid_blocklist", return_value=False), \
         patch.object(det, "_check_mf_hardware_source", return_value=True), \
         patch.object(det, "_get_hardware_id", return_value="USB\\VID_1234&PID_5678"):
        det.invalidate_cache()
        assert det.is_virtual(0) is True

    # Fail-closed when both MF source and hardware ID come back unknown
    with patch("os.name", "nt"), \
         patch.object(det, "_directshow_software_camera", return_value=False), \
         patch.object(det, "_get_camera_name", return_value="Integrated Camera"), \
         patch.object(det, "_check_clsid_blocklist", return_value=False), \
         patch.object(det, "_check_mf_hardware_source", return_value=None), \
         patch.object(det, "_get_hardware_id", return_value=None):
        det.invalidate_cache()
        assert det.is_virtual(0) is True

    # Verified physical USB camera passes
    with patch("os.name", "nt"), \
         patch.object(det, "_directshow_software_camera", return_value=False), \
         patch.object(det, "_get_camera_name", return_value="Integrated Webcam"), \
         patch.object(det, "_check_clsid_blocklist", return_value=False), \
         patch.object(det, "_check_mf_hardware_source", return_value=True), \
         patch.object(det, "_get_hardware_id", return_value="USB\\VID_0C45&PID_671D&MI_00\\6&1234"):
        det.invalidate_cache()
        assert det.is_virtual(0) is False
