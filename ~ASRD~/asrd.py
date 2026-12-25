import ctypes
import time
import os
import sys
from PIL import ImageGrab

class RECT(ctypes.Structure):
    _fields_ = [("left", ctypes.c_long), ("top", ctypes.c_long),
                ("right", ctypes.c_long), ("bottom", ctypes.c_long)]

def find_antigravity_window():
    EnumWindowsProc = ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)
    found = [None]
    GetWindowThreadProcessId = ctypes.windll.user32.GetWindowThreadProcessId
    OpenProcess = ctypes.windll.kernel32.OpenProcess
    QueryFullProcessImageName = ctypes.windll.kernel32.QueryFullProcessImageNameW
    CloseHandle = ctypes.windll.kernel32.CloseHandle
    
    def cb(hwnd, _):
        if ctypes.windll.user32.IsWindowVisible(hwnd):
            cls = ctypes.create_unicode_buffer(256)
            ctypes.windll.user32.GetClassNameW(hwnd, cls, 256)
            if cls.value == "Chrome_WidgetWin_1":
                pid = ctypes.c_ulong()
                GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
                h_process = OpenProcess(0x1000, False, pid.value) # PROCESS_QUERY_LIMITED_INFORMATION
                if h_process:
                    size = ctypes.c_ulong(1024)
                    img_name = ctypes.create_unicode_buffer(1024)
                    if QueryFullProcessImageName(h_process, 0, img_name, ctypes.byref(size)):
                        if "antigravity.exe" in img_name.value.lower():
                            found[0] = hwnd
                            CloseHandle(h_process)
                            return False
                    CloseHandle(h_process)
        return True
    ctypes.windll.user32.EnumWindows(EnumWindowsProc(cb), 0)
    return found[0]

def log_event(msg):
    p = os.path.join(os.path.dirname(os.path.abspath(__file__)), "asrd.log")
    with open(p, "a", encoding="utf-8") as f:
        f.write(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {msg}\n")
    # Rotate only when log exceeds 64 KB instead of reading/rewriting on every call
    try:
        if os.path.getsize(p) > 65536:
            with open(p, "r", encoding="utf-8") as f:
                lines = f.readlines()
            if len(lines) > 500:
                with open(p, "w", encoding="utf-8") as f:
                    f.writelines(lines[-300:])
    except Exception:
        pass


def is_pid_alive(pid):
    if pid <= 0:
        return False
    kernel32 = ctypes.windll.kernel32
    handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        return False
    try:
        exit_code = ctypes.c_ulong()
        if kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
            return exit_code.value == 259  # STILL_ACTIVE
        return False
    finally:
        kernel32.CloseHandle(handle)

def is_blue_pixel(r, g, b):
    return b > 140 and r < 120 and b > r + 30

def main():
    log_event("ASRD Daemon started.")

    # Ensure GetWindowRect and ImageGrab coordinates match on high-DPI displays
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)  # Per-monitor DPI aware
    except Exception:
        try:
            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass

    # Try to switch thread to Default desktop so it can see/interact with the main user desktop
    try:
        u32 = ctypes.windll.user32
        u32.OpenDesktopW.argtypes = [ctypes.c_wchar_p, ctypes.c_ulong, ctypes.c_bool, ctypes.c_ulong]
        u32.OpenDesktopW.restype = ctypes.c_void_p
        u32.SetThreadDesktop.argtypes = [ctypes.c_void_p]
        u32.SetThreadDesktop.restype = ctypes.c_bool
        u32.CloseDesktop.argtypes = [ctypes.c_void_p]
        u32.CloseDesktop.restype = ctypes.c_bool

        h_desk = u32.OpenDesktopW("Default", 0, False, 0x01FF) # DESKTOP_ALL_ACCESS
        if h_desk:
            if u32.SetThreadDesktop(h_desk):
                log_event("Successfully switched thread to Default desktop.")
            else:
                log_event("Failed to SetThreadDesktop to Default.")
                u32.CloseDesktop(h_desk)
        else:
            log_event("Failed to OpenDesktopW 'Default'.")
    except Exception as e:
        log_event(f"Error switching desktop: {e}")

    SetCursorPos = ctypes.windll.user32.SetCursorPos
    GetCursorPos = ctypes.windll.user32.GetCursorPos
    mouse_event = ctypes.windll.user32.mouse_event
    GetWindowRect = ctypes.windll.user32.GetWindowRect
    IsIconic = ctypes.windll.user32.IsIconic
    GetForegroundWindow = ctypes.windll.user32.GetForegroundWindow

    class POINT(ctypes.Structure):
        _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]

    rect = RECT()
    orig = POINT()

    while True:
        hwnd = find_antigravity_window()
        if not hwnd:
            time.sleep(1)
            continue

        if IsIconic(hwnd) or GetForegroundWindow() != hwnd:
            time.sleep(0.3)
            continue

        GetWindowRect(hwnd, ctypes.byref(rect))
        w = rect.right - rect.left
        h = rect.bottom - rect.top
        if w <= 100 or h <= 100:
            time.sleep(0.3)
            continue

        # Dynamic search region bounds
        # X: 40% of window width to window width - 10px
        # Y: Exclude bottom 100px of window to completely avoid the chat input area/Send button
        start_x = rect.left + int(w * 0.4)
        end_x = rect.right - 10
        start_y = rect.top + h - 250
        end_y = rect.top + h - 100
        
        hit = None
        try:
            # Capture the bottom-right region of the screen
            img = ImageGrab.grab((start_x, start_y, end_x, end_y))
            pixels = img.load()
            img_w, img_h = img.size
            
            blue_pixels = []
            # Scan with step=3 for speed and accuracy
            for y in range(0, img_h, 3):
                for x in range(0, img_w, 3):
                    r, g, b = pixels[x, y][:3]
                    if is_blue_pixel(r, g, b):
                        blue_pixels.append((x, y))
            
            if blue_pixels:
                # Group/cluster pixels
                clusters = []
                for x, y in blue_pixels:
                    added = False
                    for cluster in clusters:
                        min_x, min_y, max_x, max_y, pxs = cluster
                        if min_x - 15 <= x <= max_x + 15 and min_y - 15 <= y <= max_y + 15:
                            pxs.append((x, y))
                            cluster[0] = min(min_x, x)
                            cluster[1] = min(min_y, y)
                            cluster[2] = max(max_x, x)
                            cluster[3] = max(max_y, y)
                            added = True
                            break
                    if not added:
                        clusters.append([x, y, x, y, [(x, y)]])
                
                # Merge overlapping/adjacent clusters
                merged = True
                while merged:
                    merged = False
                    for i in range(len(clusters)):
                        for j in range(i + 1, len(clusters)):
                            c1 = clusters[i]
                            c2 = clusters[j]
                            if not (c1[2] < c2[0] - 20 or c1[0] > c2[2] + 20 or c1[3] < c2[1] - 20 or c1[1] > c2[3] + 20):
                                c1[0] = min(c1[0], c2[0])
                                c1[1] = min(c1[1], c2[1])
                                c1[2] = max(c1[2], c2[2])
                                c1[3] = max(c1[3], c2[3])
                                c1[4].extend(c2[4])
                                clusters.pop(j)
                                merged = True
                                break
                        if merged:
                            break
                
                # Check clusters for Retry button dimensions
                for min_x, min_y, max_x, max_y, pxs in clusters:
                    cw = max_x - min_x + 1
                    ch = max_y - min_y + 1
                    
                    # Criteria: Width in [25, 75], Height in [15, 45], Width strictly larger than Height
                    if 25 <= cw <= 75 and 15 <= ch <= 45 and cw > ch + 5:
                        expected_max_pixels = ((cw + 2) // 3) * ((ch + 2) // 3)
                        density = len(pxs) / expected_max_pixels if expected_max_pixels > 0 else 0
                        if density >= 0.5:
                            hit = (start_x + (min_x + max_x) // 2, start_y + (min_y + max_y) // 2)
                            break
        except Exception:
            pass

        if hit:
            # Microsecond pre-click verification: Ensure window is still foreground
            if GetForegroundWindow() == hwnd and not IsIconic(hwnd):
                GetCursorPos(ctypes.byref(orig))
                SetCursorPos(hit[0], hit[1])
                mouse_event(2, 0, 0, 0, 0)
                mouse_event(4, 0, 0, 0, 0)
                SetCursorPos(orig.x, orig.y)
                log_event(f"Retry clicked at ({hit[0]},{hit[1]}).")
                time.sleep(0.3)  # Cooldown reduced to 300ms for rapid recovery
        else:
            time.sleep(0.03)  # Polling interval reduced to 30ms for instant click response

if __name__ == '__main__':
    lf = os.path.join(os.path.dirname(os.path.abspath(__file__)), "asrd.lock")
    if os.path.exists(lf):
        try:
            with open(lf, "r", encoding="utf-8") as f:
                existing_pid = int(f.read().strip())
            if is_pid_alive(existing_pid):
                sys.exit(0)
        except Exception:
            pass
        try:
            os.remove(lf)
        except Exception:
            sys.exit(0)
    with open(lf, "w", encoding="utf-8") as f:
        f.write(str(os.getpid()))
    try:
        main()
    except Exception:
        import traceback
        log_event(f"FATAL:\n{traceback.format_exc()}")
    finally:
        try:
            os.remove(lf)
        except Exception:
            pass
