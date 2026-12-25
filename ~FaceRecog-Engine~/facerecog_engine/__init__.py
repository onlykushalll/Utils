from facerecog_engine.config import SecurityConfig
from facerecog_engine.core.engine import FaceSecurityEngine, VerificationResult

__all__ = ["FaceSecurityEngine", "SecurityConfig", "VerificationResult"]

from facerecog_engine.enrollment import (
    PoseEstimate3D,
    POSE_BUCKETS_5,
    POSE_BUCKETS_9,
    estimate_head_pose_3d,
    classify_hemisphere_bucket,
    fuse_burst_embeddings,
)

from facerecog_engine.enrollment import (
    BiometricEnroller,
    prune_outlier_embeddings,
    synthesize_master_centroid_3d,
    update_adaptive_centroid,
)
from facerecog_engine.template_store import TemplateStore
from facerecog_engine.screen_flash_liveness import (
    ReflectanceResult,
    generate_flash_sequence,
    score_reflectance,
)
from facerecog_engine.metrics import (
    EerResult,
    ThresholdMetrics,
    confusion_at_threshold,
    equal_error_rate,
)
from facerecog_engine.pad_physics import (
    ChromaticStereoResult,
    LayerEvidence,
    LivenessFusionResult,
    POSResult,
    ParallaxResult,
    ScreenBandingResult,
    compute_5pt_planar_parallax,
    compute_dhash64,
    compute_planar_parallax_residual,
    compute_pos_signal,
    detect_screen_banding,
    evaluate_chromatic_stereo,
    evaluate_pos_multi_roi,
    fuse_liveness_log_odds,
    generate_chromatic_challenge,
    hamming_distance64,
)
from facerecog_engine.adaptive_templates import AdaptiveTemplateStore
from facerecog_engine.camera_health import (
    CameraFault,
    CameraHealth,
    CameraStatus,
    Diagnosis,
    frame_brightness,
    frame_signature,
    windows_camera_privacy_blocked,
)
from facerecog_engine.enrollment_coverage import (
    CoverageCollector,
    CoverageConfig,
    CoverageResult,
    CoverageSample,
    Feedback,
    Observation,
    assign_bucket,
    pose_from_5pt,
    select_diverse,
)
from facerecog_engine.enrollment_gate import (
    Verdict,
    check_continuity,
    list_backups,
    prune_backups,
    read_gallery,
    restore_latest_valid_backup,
)
from facerecog_engine import model_prehash
