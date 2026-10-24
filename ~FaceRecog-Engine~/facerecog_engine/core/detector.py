import sys
import types
import importlib.machinery

# Prevent Windows Smart App Control from blocking simsimd.cp314-win_amd64.pyd
# when insightface imports albumentations (FaceRecog-Engine never uses albumentations).
class _DummyLoader:
    def create_module(self, spec):
        class _Mod(types.ModuleType):
            def __getattr__(self, attr):
                if attr.startswith("__") and attr.endswith("__"):
                    raise AttributeError(attr)
                return type(attr, (), {})
            def __call__(self, *args, **kwargs):
                return None
        mod = _Mod(spec.name)
        mod.__path__ = []
        mod.__file__ = f"<{spec.name}>"
        mod.__spec__ = spec
        mod.__version__ = "5.9.0"
        return mod
    def exec_module(self, module):
        module.ImageOnlyTransform = type("ImageOnlyTransform", (), {})
        module.BasicTransform = type("BasicTransform", (), {})
        module.DualTransform = type("DualTransform", (), {})

class _DummyFinder:
    def find_spec(self, fullname, path, target=None):
        if fullname.startswith("albumentations") or fullname.startswith("simsimd"):
            return importlib.machinery.ModuleSpec(fullname, _DummyLoader(), is_package=True)
        return None

if not any(isinstance(f, _DummyFinder) for f in sys.meta_path):
    sys.meta_path.insert(0, _DummyFinder())

import os
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from typing import List, Tuple, Optional, Any
import numpy as np
import cv2

try:
    from insightface.app import FaceAnalysis
    from insightface.app.common import Face
    from insightface.model_zoo import model_zoo
    INSIGHTFACE_AVAILABLE = True
except ImportError:
    INSIGHTFACE_AVAILABLE = False

from facerecog_engine.exceptions import ModelLoadError


class BBoxKalmanFilter:
    """Constant-velocity Kalman filter for tracking a face bounding box."""

    def __init__(self, process_std: float = 45.0, measurement_std: float = 28.0):
        self.process_std = float(process_std)
        self.measurement_std = float(measurement_std)
        self._x: Optional[np.ndarray] = None
        self._p: Optional[np.ndarray] = None
        self._last_ts: Optional[float] = None

    @property
    def ready(self) -> bool:
        return self._x is not None

    def reset(self) -> None:
        self._x = None
        self._p = None
        self._last_ts = None

    def update(self, bbox: Optional[Tuple[float, float, float, float]], timestamp: float) -> None:
        measurement = self._bbox_to_measurement(bbox)
        if measurement is None:
            return

        if self._x is None:
            self._x = np.zeros(8, dtype=np.float64)
            self._x[:4] = measurement
            self._p = np.eye(8, dtype=np.float64) * 100.0
            self._last_ts = timestamp
            return

        self.predict(timestamp)
        assert self._x is not None and self._p is not None
        h = np.zeros((4, 8), dtype=np.float64)
        h[:4, :4] = np.eye(4, dtype=np.float64)
        r = np.eye(4, dtype=np.float64) * (self.measurement_std ** 2)
        innovation = measurement - (h @ self._x)
        s = h @ self._p @ h.T + r
        k = self._p @ h.T @ np.linalg.inv(s)
        self._x = self._x + (k @ innovation)
        self._p = (np.eye(8, dtype=np.float64) - k @ h) @ self._p
        self._last_ts = timestamp

    def predict(self, timestamp: float) -> Optional[Tuple[float, float, float, float]]:
        if self._x is None or self._p is None:
            return None
        dt = 0.0 if self._last_ts is None else float(np.clip(timestamp - self._last_ts, 0.0, 1.0))
        if dt > 0.0:
            f = np.eye(8, dtype=np.float64)
            f[0, 4] = dt
            f[1, 5] = dt
            f[2, 6] = dt
            f[3, 7] = dt
            q = np.eye(8, dtype=np.float64) * ((self.process_std ** 2) * max(dt, 0.05))
            self._x = f @ self._x
            self._p = f @ self._p @ f.T + q
            self._last_ts = timestamp
        return self.predicted_bbox()

    def predicted_bbox(self) -> Optional[Tuple[float, float, float, float]]:
        if self._x is None:
            return None
        cx, cy, bw, bh = [float(v) for v in self._x[:4]]
        bw = max(1.0, bw)
        bh = max(1.0, bh)
        return cx - bw / 2.0, cy - bh / 2.0, cx + bw / 2.0, cy + bh / 2.0

    @staticmethod
    def _bbox_to_measurement(bbox: Optional[Tuple[float, float, float, float]]) -> Optional[np.ndarray]:
        if bbox is None:
            return None
        x1, y1, x2, y2 = bbox
        bw = x2 - x1
        bh = y2 - y1
        if bw <= 0.0 or bh <= 0.0:
            return None
        return np.array([x1 + bw / 2.0, y1 + bh / 2.0, bw, bh], dtype=np.float64)


FaceBoxKalman = BBoxKalmanFilter


@dataclass
class FaceDetection:
    bbox: Tuple[float, float, float, float]
    landmarks: Optional[np.ndarray] = None
    confidence: float = 0.0


class _FastBuffaloApp:
    """Lightweight drop-in replacement for FaceAnalysis that loads ONLY
    det_10g.onnx (detection) and w600k_r50.onnx (recognition) in parallel,
    skipping the 3 unused buffalo_l models (1k3d68, 2d106det, genderage)."""

    def __init__(self, det_model, rec_model, det_size=(640, 640)):
        self.det_model = det_model
        self.rec_model = rec_model
        self.models = {"detection": det_model, "recognition": rec_model}
        self.det_model.prepare(ctx_id=0, input_size=det_size, det_thresh=0.35)
        self.rec_model.prepare(ctx_id=0)

    def prepare(self, ctx_id: int = 0, det_size: Tuple[int, int] = (640, 640)) -> None:
        self.det_model.prepare(ctx_id=ctx_id, input_size=det_size, det_thresh=0.35)

    def get(self, img: np.ndarray, max_num: int = 0) -> List[Any]:
        bboxes, kpss = self.det_model.detect(img, max_num=max_num, metric="default")
        if bboxes.shape[0] == 0:
            return []
        ret = []
        # Sort largest/highest-confidence face first and only run heavy 512-d ArcFace
        # on the top primary candidate during detect(); FaceRecognizer extracts on demand if needed.
        best_idx = 0
        if bboxes.shape[0] > 1:
            areas = (bboxes[:, 2] - bboxes[:, 0]) * (bboxes[:, 3] - bboxes[:, 1]) * bboxes[:, 4]
            best_idx = int(np.argmax(areas))
        for i in range(bboxes.shape[0]):
            bbox = bboxes[i, 0:4]
            det_score = bboxes[i, 4]
            kps = kpss[i] if kpss is not None else None
            face = Face(bbox=bbox, kps=kps, det_score=det_score)
            if i == best_idx and self.rec_model is not None and kps is not None:
                try:
                    self.rec_model.get(img, face)
                except Exception:
                    pass
            ret.append(face)
        return ret


class FaceDetector:
    """InsightFace RetinaFace wrapper with fast parallel direct ONNX loading."""

    def __init__(self, model_dir_or_config: Any = None, det_size: Tuple[int, int] = (320, 320), onnx_providers: Optional[List[str]] = None, model_dir: Optional[str] = None):
        if not INSIGHTFACE_AVAILABLE:
            raise ModelLoadError("insightface package is not installed. Please run: pip install insightface")

        target = model_dir_or_config if model_dir_or_config is not None else model_dir
        if hasattr(target, "model_dir"):
            self.config = target
            self.model_dir = target.model_dir
            self.providers = target.onnx_providers or ["CPUExecutionProvider"]
        else:
            self.config = None
            self.model_dir = str(target)
            self.providers = onnx_providers or ["CPUExecutionProvider"]

        self.det_size = det_size
        self._app: Optional[Any] = None
        self.kalman = BBoxKalmanFilter()
        self._load_model()

    def _load_model(self) -> None:
        buffalo_dir = os.path.join(self.model_dir, "models", "buffalo_l")
        det_onnx = os.path.join(buffalo_dir, "det_10g.onnx")
        rec_onnx = os.path.join(buffalo_dir, "w600k_r50.onnx")

        # Fast path: load ONLY det_10g.onnx + w600k_r50.onnx concurrently (skips 3 unused models)
        if os.path.exists(det_onnx) and os.path.exists(rec_onnx):
            try:
                with ThreadPoolExecutor(max_workers=2, thread_name_prefix="buffalo-fast") as ex:
                    f_det = ex.submit(model_zoo.get_model, det_onnx, providers=self.providers)
                    f_rec = ex.submit(model_zoo.get_model, rec_onnx, providers=self.providers)
                    det_m = f_det.result()
                    rec_m = f_rec.result()
                if det_m is not None and rec_m is not None:
                    self._app = _FastBuffaloApp(det_m, rec_m, det_size=self.det_size)
                    return
            except Exception:
                pass

        # Fallback: standard FaceAnalysis loader
        try:
            self._app = FaceAnalysis(
                name="buffalo_l",
                root=self.model_dir,
                providers=self.providers,
                allowed_modules=["detection", "recognition"],
            )
            self._app.prepare(ctx_id=0, det_size=self.det_size)
        except Exception as e:
            raise ModelLoadError(f"Failed to load detection model from {self.model_dir}") from e

    def set_detector_size(self, width: int, height: int) -> None:
        self.det_size = (width, height)
        if self._app is not None:
            self._app.prepare(ctx_id=0, det_size=self.det_size)

    def detect(self, frame: np.ndarray) -> List[Any]:
        if self._app is None:
            raise ModelLoadError("Detection model is not initialized.")
        try:
            return self._app.get(frame)
        except Exception:
            return []

    def detect_faces(self, frame: np.ndarray) -> List[FaceDetection]:
        raw_faces = self.detect(frame)
        out = []
        for f in raw_faces:
            b = tuple(float(v) for v in getattr(f, "bbox", []))
            conf = float(getattr(f, "det_score", 0.0))
            kps = getattr(f, "kps", None)
            out.append(FaceDetection(bbox=b, landmarks=kps, confidence=conf))
        return out

    def track_and_stabilize_target(
        self,
        detections: List[FaceDetection],
        last_target_bbox: Optional[Tuple[float, float, float, float]],
        last_seen_timestamp: float,
        current_timestamp: float,
    ) -> Tuple[Optional[FaceDetection], Optional[Tuple[float, float, float, float]], str, float, float]:
        if not detections:
            return None, None, "no_detections", 0.0, 0.0

        def _iou(b1, b2):
            if b1 is None or b2 is None:
                return 0.0
            ix1, iy1 = max(b1[0], b2[0]), max(b1[1], b2[1])
            ix2, iy2 = min(b1[2], b2[2]), min(b1[3], b2[3])
            iw, ih = max(0.0, ix2 - ix1), max(0.0, iy2 - iy1)
            inter = iw * ih
            a1 = (b1[2] - b1[0]) * (b1[3] - b1[1])
            a2 = (b2[2] - b2[0]) * (b2[3] - b2[1])
            union = a1 + a2 - inter
            return float(inter / union) if union > 0 else 0.0

        predicted_box = self.kalman.predict(current_timestamp)
        best_det = None
        best_sticky_iou = -1.0
        best_pred_iou = -1.0

        for d in detections:
            s_iou = _iou(d.bbox, last_target_bbox)
            p_iou = _iou(d.bbox, predicted_box)
            if s_iou > best_sticky_iou:
                best_sticky_iou = s_iou
                best_pred_iou = p_iou
                best_det = d

        if best_det is not None:
            self.kalman.update(best_det.bbox, current_timestamp)
            stabilized = self.kalman.predicted_bbox() or best_det.bbox
            reason = "sticky_iou" if best_sticky_iou >= 0.5 else "predicted_iou"
            return best_det, stabilized, reason, best_sticky_iou, best_pred_iou

        return None, None, "unmatched", 0.0, 0.0
