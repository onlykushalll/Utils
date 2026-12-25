"""virtual_camera_detector.py — Fail-closed virtual/software camera detector.

Upgraded from MajestyGuard daemon:
- DirectShow software-path pre-gate via `dshow_devices` (catches software filters PnP misses)
- Concurrent WinRT MF hardware-source probe + native `pnputil /enum-devices` (no deprecated wmic)
- Active-camera-scoped CLSID blocklist (avoids false positives merely from OBS being installed)
- Fail-closed when BOTH deep identity checks return unknown (no positive physical evidence)
- Condition-variable in-flight refresh joining + optional `keep_warm()` background thread
- Cross-platform safe (graceful False fallback on non-Windows hosts)
"""
from __future__ import annotations

import logging
import os
import re
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Optional

from facerecog_engine import dshow_devices

logger = logging.getLogger("FaceRecog.VirtualCameraDetector")

_PHYSICAL_HW_ID_PREFIXES = frozenset(["USB\\", "PCI\\", "ACPI\\", "SWD\\"])
_VIRTUAL_HW_ID_PREFIXES = frozenset(["ROOT\\", "SW\\", "VIRTUAL\\"])

_VIRTUAL_CAMERA_NAMES = frozenset([
    "obs virtual", "manycam", "xsplit vcam", "droidcam", "splitcam",
    "snap camera", "iriun", "epoccam", "camo", "ndi virtual",
    "virtual camera", "windows virtual camera", "avermedia virtual", "logi capture",
])

_VIRTUAL_CAMERA_CLSIDS = frozenset([
    "{A3FCE0F5-3493-419F-958A-ABA1250EC20B}",
    "{8E14549A-DB61-4309-AFA1-3578E927E935}",
    "{FBC9D74C-A950-11D1-8BD2-00A0C955FC6E}",
    "{7D8C3B72-8787-4CE8-B9EF-B5B50B43D6D4}",
])


class VirtualCameraDetector:
    """Thread-safe virtual/software camera gate with TTL cache and fail-closed semantics."""

    def __init__(self) -> None:
        self._cache: dict[int, tuple[float, bool]] = {}
        self._cache_ttl: float = 30.0
        self._lock = threading.Lock()
        self._updating: set[int] = set()
        self._cond = threading.Condition(self._lock)
        self._inflight_wait_s: float = 5.0
        self._pnp_memo: Optional[tuple[float, list[tuple[str, str]]]] = None
        self._pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="fr-vcam")
        self._warm_lock = threading.Lock()
        self._warm_thread: Optional[threading.Thread] = None
        self._warm_stop: Optional[threading.Event] = None
        self._warm_index: Optional[int] = None

    def is_virtual(self, camera_index: int) -> bool:
        """Return True if camera looks virtual/software or cannot be verified physical."""
        if os.name != "nt":
            return False
        camera_index = max(0, int(camera_index))
        with self._lock:
            cached = self._cache.get(camera_index)
            if cached is not None and (time.monotonic() - cached[0]) < self._cache_ttl:
                return cached[1]
        return self._refresh(camera_index, wait_if_busy=True)

    def _refresh(self, camera_index: int, *, wait_if_busy: bool) -> bool:
        with self._cond:
            if camera_index in self._updating:
                if not wait_if_busy:
                    cached = self._cache.get(camera_index)
                    return cached[1] if cached is not None else True
                deadline = time.monotonic() + self._inflight_wait_s
                while camera_index in self._updating:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        logger.warning("Camera identity refresh timed out for index %d; failing closed", camera_index)
                        return True
                    self._cond.wait(remaining)
                cached = self._cache.get(camera_index)
                if cached is not None and (time.monotonic() - cached[0]) < self._cache_ttl:
                    return cached[1]
            self._updating.add(camera_index)

        result = True
        try:
            result = self._detect(camera_index)
        except Exception as e:
            logger.warning("Virtual camera detection raised for index %d (%s) — failing closed", camera_index, e)
            result = True
        finally:
            with self._cond:
                self._cache[camera_index] = (time.monotonic(), result)
                self._updating.discard(camera_index)
                self._cond.notify_all()
        return result

    def keep_warm(self, camera_index: int, enabled: bool = True, interval_s: float = 20.0) -> None:
        with self._warm_lock:
            if not enabled:
                if self._warm_stop is not None:
                    self._warm_stop.set()
                self._warm_stop = None
                return
            alive = self._warm_thread is not None and self._warm_thread.is_alive()
            if alive and self._warm_index == camera_index and self._warm_stop and not self._warm_stop.is_set():
                return
            if self._warm_stop is not None:
                self._warm_stop.set()
            stop = threading.Event()
            self._warm_stop = stop
            self._warm_index = camera_index
            self._warm_thread = threading.Thread(
                target=self._warm_loop,
                args=(camera_index, max(5.0, float(interval_s)), stop),
                name="fr-vcam-warm",
                daemon=True,
            )
            self._warm_thread.start()

    def _warm_loop(self, camera_index: int, interval_s: float, stop: threading.Event) -> None:
        while not stop.is_set():
            try:
                with self._lock:
                    cached = self._cache.get(camera_index)
                age = None if cached is None else time.monotonic() - cached[0]
                if age is None or age >= self._cache_ttl - interval_s:
                    self._refresh(camera_index, wait_if_busy=False)
            except Exception as exc:
                logger.debug("Virtual camera keep-warm pass failed: %s", exc)
            stop.wait(interval_s)

    def invalidate_cache(self) -> None:
        with self._lock:
            self._cache.clear()
            self._pnp_memo = None

    def _directshow_software_camera(self, camera_index: int) -> bool:
        devices = dshow_devices.directshow_cameras()
        if not devices or not 0 <= camera_index < len(devices):
            return False
        name, path = devices[camera_index]
        if dshow_devices.is_hardware_path(path):
            return False
        logger.warning("DirectShow camera %d has no hardware path: %s", camera_index, name or "<unnamed>")
        return True

    def _detect(self, camera_index: int) -> bool:
        if self._directshow_software_camera(camera_index):
            return True

        mf_future = self._pool.submit(self._check_mf_hardware_source, camera_index)
        camera_name = self._get_camera_name(camera_index)
        if camera_name:
            name_lower = camera_name.lower()
            if any(vn in name_lower for vn in _VIRTUAL_CAMERA_NAMES):
                logger.warning("Virtual camera name detected: %s", camera_name)
                return True

        if self._check_clsid_blocklist(camera_name):
            return True

        try:
            mf_result = mf_future.result()
        except Exception:
            mf_result = None
        if mf_result is False:
            return True

        hw_id = self._get_hardware_id(camera_name or "")
        if hw_id:
            hw_upper = hw_id.upper()
            if any(hw_upper.startswith(p) for p in _VIRTUAL_HW_ID_PREFIXES):
                return True
            if not any(hw_upper.startswith(p) for p in _PHYSICAL_HW_ID_PREFIXES):
                return True

        # Fail-closed when zero positive physical evidence was obtained
        if mf_result is None and not hw_id:
            logger.warning("Camera identity unverified for index %d — failing closed", camera_index)
            return True

        return False

    def _check_clsid_blocklist(self, camera_name: Optional[str] = None) -> bool:
        if os.name != "nt":
            return False
        try:
            import winreg
            cam_lower = (camera_name or "").strip().lower()
            if not cam_lower:
                return False
            with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Classes\CLSID", access=winreg.KEY_READ) as root:
                for clsid in _VIRTUAL_CAMERA_CLSIDS:
                    try:
                        with winreg.OpenKey(root, clsid) as key:
                            try:
                                friendly, _ = winreg.QueryValueEx(key, "")
                            except FileNotFoundError:
                                friendly = ""
                        friendly_lower = (friendly or "").strip().lower()
                        if friendly_lower and (cam_lower in friendly_lower or friendly_lower in cam_lower):
                            return True
                    except FileNotFoundError:
                        pass
        except Exception as e:
            logger.debug("CLSID check error: %s", e)
        return False

    def _enumerate_pnputil_cameras(self) -> list[tuple[str, str]]:
        now = time.monotonic()
        with self._lock:
            if self._pnp_memo is not None and (now - self._pnp_memo[0]) < 2.0:
                return self._pnp_memo[1]
        entries: list[tuple[str, str]] = []
        if os.name == "nt":
            try:
                proc = subprocess.run(
                    ["pnputil", "/enum-devices", "/class", "Camera", "/connected"],
                    capture_output=True, text=True, timeout=4, check=False,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
                if proc.returncode == 0 and proc.stdout:
                    cur_id = ""
                    cur_name = ""
                    for line in proc.stdout.splitlines():
                        m_id = re.match(r"^\s*Instance ID:\s*(.+)$", line)
                        m_desc = re.match(r"^\s*Device Description:\s*(.+)$", line)
                        if m_id:
                            if cur_id:
                                entries.append((cur_name, cur_id))
                            cur_id = m_id.group(1).strip()
                            cur_name = ""
                        elif m_desc:
                            cur_name = m_desc.group(1).strip()
                    if cur_id:
                        entries.append((cur_name, cur_id))
            except Exception as e:
                logger.debug("pnputil enumeration failed: %s", e)
        with self._lock:
            self._pnp_memo = (time.monotonic(), entries)
        return entries

    def _get_camera_name(self, camera_index: int) -> Optional[str]:
        devices = dshow_devices.directshow_cameras()
        if devices and 0 <= camera_index < len(devices) and devices[camera_index][0]:
            return devices[camera_index][0]
        pnp = self._enumerate_pnputil_cameras()
        if 0 <= camera_index < len(pnp) and pnp[camera_index][0]:
            return pnp[camera_index][0]
        return None

    def _get_hardware_id(self, camera_name: str) -> Optional[str]:
        pnp = self._enumerate_pnputil_cameras()
        target = camera_name.strip().lower()
        if target:
            for name, inst_id in pnp:
                if name.lower() == target or target in name.lower() or name.lower() in target:
                    return inst_id
        return pnp[0][1] if pnp else None

    def _check_mf_hardware_source(self, camera_index: int) -> Optional[bool]:
        if os.name != "nt":
            return None
        try:
            ps_cmd = (
                "Add-Type -AssemblyName System.Runtime.WindowsRuntime; "
                "$null=[Windows.Devices.Enumeration.DeviceInformation,Windows.Devices.Enumeration,ContentType=WindowsRuntime]; "
                "$op=[Windows.Devices.Enumeration.DeviceInformation]::FindAllAsync([Windows.Devices.Enumeration.DeviceClass]::VideoCapture); "
                "$asTask=[System.WindowsRuntimeSystemExtensions].GetMethods()|Where-Object{$_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.IsGenericMethod}|Select-Object -First 1; "
                "$devs=$asTask.MakeGenericMethod([Windows.Devices.Enumeration.DeviceInformationCollection]).Invoke($null,@($op)).GetAwaiter().GetResult(); "
                f"if($devs.Count -gt {camera_index}){{$devs[{camera_index}].Id}}"
            )
            proc = subprocess.run(
                ["powershell", "-NoProfile", "-Command", ps_cmd],
                capture_output=True, text=True, timeout=5, check=False,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            dev_id = (proc.stdout or "").strip().lower()
            if not dev_id:
                return None
            if any(tok in dev_id for tok in ("root#", "sw#", "virtual", "vcamdevapi")):
                return False
            if any(tok in dev_id for tok in ("usb#", "pci#", "acpi#")):
                return True
            return None
        except Exception:
            return None


_default_detector = VirtualCameraDetector()


def is_virtual_camera(camera_index: int = 0) -> bool:
    """Module-level convenience wrapper matching existing FaceSecurityEngine imports."""
    return _default_detector.is_virtual(camera_index)
