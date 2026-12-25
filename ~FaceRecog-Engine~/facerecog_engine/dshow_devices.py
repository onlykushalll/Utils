"""List DirectShow cameras in the order OpenCV's CAP_DSHOW indexes them.

Ported from MajestyGuard daemon (`dshow_devices.py`). Reads names and device
paths without opening any camera; returns None gracefully on non-Windows hosts.
"""
from __future__ import annotations

import logging
import os
import uuid
from typing import List, Optional, Tuple

log = logging.getLogger("FaceRecog.DShow")

_SOFTWARE_PREFIXES = ("\\\\?\\root#", "\\\\?\\sw#", "\\\\?\\swd#vcamdevapi")


def is_hardware_path(path: str) -> bool:
    lowered = path.lower()
    return lowered.startswith("\\\\?\\") and not lowered.startswith(_SOFTWARE_PREFIXES)


def directshow_cameras() -> Optional[List[Tuple[str, str]]]:
    """Return [(friendly_name, device_path_or_empty)] or None when unavailable."""
    if os.name != "nt":
        return None
    try:
        import ctypes
        from ctypes import wintypes

        class _Variant(ctypes.Structure):
            _fields_ = [
                ("vt", ctypes.c_ushort),
                ("reserved", ctypes.c_ushort * 3),
                ("value", ctypes.c_void_p),
                ("extra", ctypes.c_void_p),
            ]

        def _guid(text: str):
            return (ctypes.c_ubyte * 16).from_buffer_copy(uuid.UUID(text).bytes_le)

        def _call(obj, slot: int, argtypes: tuple, *args) -> int:
            vtable = ctypes.cast(obj, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p)))[0]
            method = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, *argtypes)(vtable[slot])
            return method(obj, *args)

        def _release(obj) -> None:
            if obj:
                _call(obj, 2, ())

        def _read(bag, name: str, oleaut32) -> str:
            value = _Variant()
            pointer = ctypes.POINTER(_Variant)
            try:
                if _call(bag, 3, (wintypes.LPCWSTR, pointer, ctypes.c_void_p),
                         name, ctypes.byref(value), None) != 0:
                    return ""
                if value.vt != 8 or not value.value:
                    return ""
                return ctypes.wstring_at(value.value)
            finally:
                oleaut32.VariantClear(ctypes.byref(value))

        def _display_name(moniker, ole32) -> str:
            context, text = ctypes.c_void_p(), ctypes.c_void_p()
            if ole32.CreateBindCtx(0, ctypes.byref(context)) != 0:
                return ""
            try:
                if _call(moniker, 20, (ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)),
                         context, None, ctypes.byref(text)) != 0 or not text.value:
                    return ""
                return ctypes.wstring_at(text.value)
            finally:
                if text.value:
                    ole32.CoTaskMemFree(text)
                _release(context)

        ole32 = ctypes.WinDLL("ole32")
        oleaut32 = ctypes.WinDLL("oleaut32")
        ole32.CoInitializeEx.argtypes = (ctypes.c_void_p, wintypes.DWORD)
        ole32.CoInitializeEx.restype = ctypes.c_long
        ole32.CoCreateInstance.argtypes = (
            ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p),
        )
        ole32.CoCreateInstance.restype = ctypes.c_long
        ole32.CoUninitialize.argtypes = ()
        ole32.CoUninitialize.restype = None
        ole32.CreateBindCtx.argtypes = (wintypes.DWORD, ctypes.POINTER(ctypes.c_void_p))
        ole32.CreateBindCtx.restype = ctypes.c_long
        ole32.CoTaskMemFree.argtypes = (ctypes.c_void_p,)
        ole32.CoTaskMemFree.restype = None
        oleaut32.VariantClear.argtypes = (ctypes.POINTER(_Variant),)
        oleaut32.VariantClear.restype = ctypes.c_long
        initialised = ole32.CoInitializeEx(None, 2) in (0, 1)
    except (AttributeError, OSError):
        return None

    dev_enum, monikers = ctypes.c_void_p(), ctypes.c_void_p()
    try:
        if ole32.CoCreateInstance(
            _guid("62be5d10-60eb-11d0-bd3b-00a0c911ce86"), None, 1,
            _guid("29840822-5b84-11d0-bd3b-00a0c911ce86"), ctypes.byref(dev_enum)
        ) != 0:
            return None
        out = ctypes.POINTER(ctypes.c_void_p)
        hr = _call(
            dev_enum, 3, (ctypes.c_void_p, out, wintypes.DWORD),
            _guid("860bb310-5d01-11d0-bd3b-00a0c911ce86"), ctypes.byref(monikers), 0
        )
        if hr == 1:
            return []
        if hr != 0:
            return None
        found: List[Tuple[str, str]] = []
        while True:
            moniker, fetched = ctypes.c_void_p(), wintypes.ULONG(0)
            hr = _call(
                monikers, 3, (wintypes.ULONG, out, ctypes.POINTER(wintypes.ULONG)),
                1, ctypes.byref(moniker), ctypes.byref(fetched)
            )
            if hr != 0 or not moniker:
                return found
            bag = ctypes.c_void_p()
            try:
                if _call(
                    moniker, 9, (ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, out),
                    None, None, _guid("55272a00-42cb-11ce-8135-00aa004bb851"), ctypes.byref(bag)
                ) != 0:
                    found.append(("", ""))
                    continue
                is_pnp = _display_name(moniker, ole32).startswith("@device:pnp:")
                found.append((
                    _read(bag, "FriendlyName", oleaut32),
                    _read(bag, "DevicePath", oleaut32) if is_pnp else "",
                ))
            finally:
                _release(bag)
                _release(moniker)
    except (OSError, ValueError):
        log.debug("DirectShow enumeration failed", exc_info=True)
        return None
    finally:
        _release(monikers)
        _release(dev_enum)
        if initialised:
            ole32.CoUninitialize()
