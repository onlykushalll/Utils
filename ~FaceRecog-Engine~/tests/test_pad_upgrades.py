import math
import random
import types
import numpy as np

from facerecog_engine.face_quality import visible_face_box, measure_face_quality
from facerecog_engine.metrics import confusion_at_threshold, equal_error_rate
from facerecog_engine.pad_physics import (
    LayerEvidence,
    compute_dhash64,
    detect_screen_banding,
    evaluate_chromatic_stereo,
    evaluate_pos_multi_roi,
    fuse_liveness_log_odds,
    generate_chromatic_challenge,
    hamming_distance64,
)
from facerecog_engine.rppg_detector import CHROMrPPGDetector
from facerecog_engine.screen_flash_liveness import (
    generate_flash_sequence,
    score_reflectance,
)


def test_screen_flash_sequence_and_reflectance():
    seq = generate_flash_sequence(6, rng=random.Random(7))
    assert len(seq) == 6
    assert all(0.1 <= v <= 0.9 for v in seq)
    assert all(abs(seq[i] - seq[i - 1]) >= 0.3 - 1e-9 for i in range(1, len(seq)))

    # Lagged positive response (1-frame display/camera latency)
    obs_live = [0.5] + seq[:-1]
    res_live = score_reflectance(seq, obs_live, max_lag=2, min_correlation=0.5)
    assert res_live.consistent is True
    assert res_live.best_lag == 1
    assert res_live.correlation > 0.99

    # Flat video replay (no reflectance change)
    res_flat = score_reflectance(seq, [0.45] * len(seq), max_lag=2, min_correlation=0.5)
    assert res_flat.consistent is False
    assert res_flat.correlation == 0.0


def test_metrics_apcer_bpcer_eer():
    labels = [True, True, True, True, False, False, False, False]
    scores = [0.9, 0.8, 0.7, 0.4, 0.6, 0.3, 0.2, 0.1]
    m = confusion_at_threshold(labels, scores, threshold=0.5)
    assert m.false_accepts == 1
    assert m.false_rejects == 1
    assert math.isclose(m.apcer, 0.25)
    assert math.isclose(m.bpcer, 0.25)
    assert m.fter == 0.0

    eer = equal_error_rate(labels, scores)
    assert math.isclose(eer.eer, 0.25)


def test_dhash64_and_hamming():
    img_a = np.tile(np.arange(0, 255, 4, dtype=np.uint8)[:64], (64, 1))
    img_b = img_a.copy()
    img_c = 255 - img_a
    ha, hb, hc = compute_dhash64(img_a), compute_dhash64(img_b), compute_dhash64(img_c)
    assert hamming_distance64(ha, hb) == 0
    assert hamming_distance64(ha, hc) > 30


def test_screen_banding_detects_oled_stripes():
    smooth = np.full((64, 64, 3), 130, dtype=np.uint8)
    assert detect_screen_banding(smooth).score > 0.9

    y = np.arange(64)[:, None]
    stripes = (128 + 30 * np.sin(2 * np.pi * y / 4.0)).astype(np.uint8)
    oled = np.repeat(np.repeat(stripes, 64, axis=1)[:, :, None], 3, axis=2)
    assert detect_screen_banding(oled).score < 0.4


def test_pos_multi_roi_and_background_flicker_rejection():
    fps = 15.0
    n = 60
    t = np.arange(n) / fps
    pulse = np.sin(2 * np.pi * 1.2 * t)
    # Real pulse on cheeks/forehead, flat background
    fh = [(150.0, 120.0 + 3.0 * float(pulse[i]), 100.0) for i in range(n)]
    bg = [(110.0, 110.0, 110.0) for _ in range(n)]
    live_res = evaluate_pos_multi_roi(fh, fh, fh, bg, fps)
    assert live_res.measured is True
    assert live_res.background_match is False
    assert live_res.score > 0.8

    # Flat static photo
    flat = [(130.0, 120.0, 110.0) for _ in range(n)]
    flat_res = evaluate_pos_multi_roi(flat, flat, flat, bg, fps)
    assert flat_res.score <= 0.15


def test_chromatic_stereo_and_bayesian_veto():
    seq = generate_chromatic_challenge(4, rng=random.Random(3))
    assert len(seq) == 4
    samples = []
    for p in seq:
        if p == 1:
            samples.append((p, (100.0, 130.0, 140.0), (145.0, 125.0, 95.0)))
        else:
            samples.append((p, (145.0, 125.0, 95.0), (100.0, 130.0, 140.0)))
    res = evaluate_chromatic_stereo(samples)
    assert res.measured is True
    assert res.score > 0.9

    # Hard veto cannot be rescued by high neutral scores
    fused = fuse_liveness_log_odds(
        {
            "replayDetection": LayerEvidence(score=0.05, reliability=0.95),
            "lbpTexture": LayerEvidence(score=0.98, reliability=0.95),
            "depth3DGeometry": LayerEvidence(score=0.98, reliability=0.95),
            "attentionGaze": LayerEvidence(score=0.98, reliability=0.95),
        }
    )
    assert fused.vetoed is True
    assert "replayDetection" in fused.veto_reasons
    assert fused.score <= 0.28


def test_rppg_effective_fps_and_quality_clipping():
    det = CHROMrPPGDetector()
    assert det.snr == 0.0
    det._ts_buf.extend([0.0, 1.0])  # 2 samples over 1s -> clamped to FPS_MIN (5.0)
    assert det._effective_fps() == det.FPS_MIN
    det._ts_buf.clear()
    det._ts_buf.extend([0.0, 0.001])  # unrealistically fast -> clamped to FPS_MAX (60.0)
    assert det._effective_fps() == det.FPS_MAX

    img = np.full((200, 200, 3), 128, dtype=np.uint8)
    face = types.SimpleNamespace(bbox=[-20, -10, 100, 120], det_score=0.92)
    box = visible_face_box(img, face)
    assert box == (0.0, 0.0, 100.0, 120.0)
    q = measure_face_quality(img, face)
    assert 0.0 < q.score <= 1.0
