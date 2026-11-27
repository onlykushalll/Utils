#![allow(non_camel_case_types, non_snake_case, dead_code)]
use std::collections::BTreeMap;
use std::ffi::c_void;
use std::io::{self, BufRead, Write};
use std::mem::{size_of, zeroed};
use std::ptr::{null, null_mut};

// ================= Win32 FFI (Zero External Crates) =================

type HWND = isize;
type HDC = isize;
type HBITMAP = isize;
type HGDIOBJ = isize;
type HGLOBAL = isize;
type HANDLE = isize;
type HMONITOR = isize;
type BOOL = i32;

const CF_UNICODETEXT: u32 = 13;
const GMEM_MOVEABLE: u32 = 0x0002;
const INPUT_MOUSE: u32 = 0;
const INPUT_KEYBOARD: u32 = 1;
const MOUSEEVENTF_LEFTDOWN: u32 = 0x0002;
const MOUSEEVENTF_LEFTUP: u32 = 0x0004;
const MOUSEEVENTF_RIGHTDOWN: u32 = 0x0008;
const MOUSEEVENTF_RIGHTUP: u32 = 0x0010;
const KEYEVENTF_KEYUP: u32 = 0x0002;
const KEYEVENTF_UNICODE: u32 = 0x0004;
const SW_HIDE: i32 = 0;
const SW_MAXIMIZE: i32 = 3;
const SW_SHOW: i32 = 5;
const SW_MINIMIZE: i32 = 6;
const SW_RESTORE: i32 = 9;
const WM_CLOSE: u32 = 0x0010;
const SRCCOPY: u32 = 0x00CC0020;
const CAPTUREBLT: u32 = 0x40000000;
const SM_XVIRTUALSCREEN: i32 = 76;
const SM_YVIRTUALSCREEN: i32 = 77;
const SM_CXVIRTUALSCREEN: i32 = 78;
const SM_CYVIRTUALSCREEN: i32 = 79;
const SM_CXSCREEN: i32 = 0;
const SM_CYSCREEN: i32 = 1;
const PROCESS_TERMINATE: u32 = 0x0001;
const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
const TOKEN_ASSIGN_PRIMARY: u32 = 0x0001;
const TOKEN_DUPLICATE: u32 = 0x0002;
const TOKEN_IMPERSONATE: u32 = 0x0004;
const TOKEN_QUERY: u32 = 0x0008;
const TOKEN_ADJUST_DEFAULT: u32 = 0x0080;
const TOKEN_GROUPS_CLASS: u32 = 2;
const TOKEN_ELEVATION_CLASS: u32 = 20;
const TOKEN_INTEGRITY_LEVEL_CLASS: u32 = 25;
const SAFER_SCOPEID_MACHINE: u32 = 1;
const SAFER_LEVELID_NORMALUSER: u32 = 0x20000;
const SAFER_LEVEL_OPEN: u32 = 1;
const SE_GROUP_ENABLED: u32 = 0x00000004;
const SE_GROUP_INTEGRITY: u32 = 0x00000020;
const SE_GROUP_INTEGRITY_ENABLED: u32 = 0x00000040;
const SECURITY_MANDATORY_MEDIUM_RID: u32 = 0x2000;
const CREATE_SUSPENDED: u32 = 0x00000004;
const CREATE_UNICODE_ENVIRONMENT: u32 = 0x00000400;
const CREATE_NO_WINDOW: u32 = 0x08000000;
const STARTF_USESHOWWINDOW: u32 = 0x00000001;
const JOB_OBJECT_EXTENDED_LIMIT_INFO_CLASS: u32 = 9;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x00002000;
const INFINITE_WAIT: u32 = 0xFFFFFFFF;
const TH32CS_SNAPPROCESS: u32 = 0x00000002;
const INVALID_HANDLE_VALUE: HANDLE = -1;

#[repr(C)]
#[derive(Copy, Clone)]
struct SID_IDENTIFIER_AUTHORITY {
    Value: [u8; 6],
}

#[repr(C)]
#[derive(Copy, Clone)]
struct SID_AND_ATTRIBUTES {
    Sid: *mut c_void,
    Attributes: u32,
}

#[repr(C)]
struct TOKEN_MANDATORY_LABEL {
    Label: SID_AND_ATTRIBUTES,
}

#[repr(C)]
struct STARTUPINFOW {
    cb: u32,
    lpReserved: *mut u16,
    lpDesktop: *mut u16,
    lpTitle: *mut u16,
    dwX: u32,
    dwY: u32,
    dwXSize: u32,
    dwYSize: u32,
    dwXCountChars: u32,
    dwYCountChars: u32,
    dwFillAttribute: u32,
    dwFlags: u32,
    wShowWindow: u16,
    cbReserved2: u16,
    lpReserved2: *mut u8,
    hStdInput: HANDLE,
    hStdOutput: HANDLE,
    hStdError: HANDLE,
}

#[repr(C)]
struct PROCESS_INFORMATION {
    hProcess: HANDLE,
    hThread: HANDLE,
    dwProcessId: u32,
    dwThreadId: u32,
}

#[repr(C)]
struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    PerProcessUserTimeLimit: i64,
    PerJobUserTimeLimit: i64,
    LimitFlags: u32,
    MinimumWorkingSetSize: usize,
    MaximumWorkingSetSize: usize,
    ActiveProcessLimit: u32,
    Affinity: usize,
    PriorityClass: u32,
    SchedulingClass: u32,
}

#[repr(C)]
struct IO_COUNTERS {
    ReadOperationCount: u64,
    WriteOperationCount: u64,
    OtherOperationCount: u64,
    ReadTransferCount: u64,
    WriteTransferCount: u64,
    OtherTransferCount: u64,
}

#[repr(C)]
struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    BasicLimitInformation: JOBOBJECT_BASIC_LIMIT_INFORMATION,
    IoInfo: IO_COUNTERS,
    ProcessMemoryLimit: usize,
    JobMemoryLimit: usize,
    PeakProcessMemoryUsed: usize,
    PeakJobMemoryUsed: usize,
}

#[repr(C)]
struct PROCESSENTRY32W {
    dwSize: u32,
    cntUsage: u32,
    th32ProcessID: u32,
    th32DefaultHeapID: usize,
    th32ModuleID: u32,
    cntThreads: u32,
    th32ParentProcessID: u32,
    pcPriClassBase: i32,
    dwFlags: u32,
    szExeFile: [u16; 260],
}

#[repr(C)]
#[derive(Copy, Clone)]
struct RECT {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

#[repr(C)]
struct MONITORINFOEXW {
    cbSize: u32,
    rcMonitor: RECT,
    rcWork: RECT,
    dwFlags: u32,
    szDevice: [u16; 32],
}

#[repr(C)]
#[derive(Copy, Clone)]
struct MOUSEINPUT {
    dx: i32,
    dy: i32,
    mouseData: u32,
    dwFlags: u32,
    time: u32,
    dwExtraInfo: usize,
}

#[repr(C)]
#[derive(Copy, Clone)]
struct KEYBDINPUT {
    wVk: u16,
    wScan: u16,
    dwFlags: u32,
    time: u32,
    dwExtraInfo: usize,
}

#[repr(C)]
#[derive(Copy, Clone)]
struct HARDWAREINPUT {
    uMsg: u32,
    wParamL: u16,
    wParamH: u16,
}

#[repr(C)]
#[derive(Copy, Clone)]
union INPUT_U {
    mi: MOUSEINPUT,
    ki: KEYBDINPUT,
    hi: HARDWAREINPUT,
}

#[repr(C)]
#[derive(Copy, Clone)]
struct INPUT {
    r#type: u32,
    u: INPUT_U,
}

#[repr(C)]
struct MEMORYSTATUSEX {
    dwLength: u32,
    dwMemoryLoad: u32,
    ullTotalPhys: u64,
    ullAvailPhys: u64,
    ullTotalPageFile: u64,
    ullAvailPageFile: u64,
    ullTotalVirtual: u64,
    ullAvailVirtual: u64,
    ullAvailExtendedVirtual: u64,
}

#[repr(C)]
struct GUID {
    Data1: u32,
    Data2: u16,
    Data3: u16,
    Data4: [u8; 8],
}

#[repr(C)]
struct GdiplusStartupInput {
    GdiplusVersion: u32,
    DebugEventCallback: usize,
    SuppressBackgroundThread: BOOL,
    SuppressExternalCodecs: BOOL,
}

#[link(name = "kernel32")]
extern "system" {
    fn GetCurrentProcess() -> HANDLE;
    fn GetCurrentProcessId() -> u32;
    fn CloseHandle(hObject: HANDLE) -> BOOL;
    fn GetTickCount64() -> u64;
    fn GlobalMemoryStatusEx(lpBuffer: *mut MEMORYSTATUSEX) -> BOOL;
    fn GlobalAlloc(uFlags: u32, dwBytes: usize) -> HGLOBAL;
    fn GlobalLock(hMem: HGLOBAL) -> *mut c_void;
    fn GlobalUnlock(hMem: HGLOBAL) -> BOOL;
    fn GlobalFree(hMem: HGLOBAL) -> HGLOBAL;
    fn OpenProcess(dwDesiredAccess: u32, bInheritHandle: BOOL, dwProcessId: u32) -> HANDLE;
    fn TerminateProcess(hProcess: HANDLE, uExitCode: u32) -> BOOL;
    fn QueryFullProcessImageNameW(
        hProcess: HANDLE,
        dwFlags: u32,
        lpExeName: *mut u16,
        lpdwSize: *mut u32,
    ) -> BOOL;
    fn CreateToolhelp32Snapshot(dwFlags: u32, th32ProcessID: u32) -> HANDLE;
    fn Process32FirstW(hSnapshot: HANDLE, lppe: *mut PROCESSENTRY32W) -> BOOL;
    fn Process32NextW(hSnapshot: HANDLE, lppe: *mut PROCESSENTRY32W) -> BOOL;
    fn GetLastError() -> u32;
    fn CreateJobObjectW(lpJobAttributes: *mut c_void, lpName: *const u16) -> HANDLE;
    fn SetInformationJobObject(
        hJob: HANDLE,
        JobObjectInformationClass: u32,
        lpJobObjectInformation: *const c_void,
        cbJobObjectInformationLength: u32,
    ) -> BOOL;
    fn AssignProcessToJobObject(hJob: HANDLE, hProcess: HANDLE) -> BOOL;
    fn ResumeThread(hThread: HANDLE) -> u32;
    fn WaitForSingleObject(hHandle: HANDLE, dwMilliseconds: u32) -> u32;
    fn GetExitCodeProcess(hProcess: HANDLE, lpExitCode: *mut u32) -> BOOL;
}

#[link(name = "advapi32")]
extern "system" {
    fn OpenProcessToken(ProcessHandle: HANDLE, DesiredAccess: u32, TokenHandle: *mut HANDLE) -> BOOL;
    fn GetTokenInformation(
        TokenHandle: HANDLE,
        TokenInformationClass: u32,
        TokenInformation: *mut c_void,
        TokenInformationLength: u32,
        ReturnLength: *mut u32,
    ) -> BOOL;
    fn AllocateAndInitializeSid(
        pIdentifierAuthority: *const SID_IDENTIFIER_AUTHORITY,
        nSubAuthorityCount: u8,
        nSubAuthority0: u32,
        nSubAuthority1: u32,
        nSubAuthority2: u32,
        nSubAuthority3: u32,
        nSubAuthority4: u32,
        nSubAuthority5: u32,
        nSubAuthority6: u32,
        nSubAuthority7: u32,
        pSid: *mut *mut c_void,
    ) -> BOOL;
    fn FreeSid(pSid: *mut c_void) -> *mut c_void;
    fn GetLengthSid(pSid: *mut c_void) -> u32;
    fn EqualSid(pSid1: *mut c_void, pSid2: *mut c_void) -> BOOL;
    fn GetSidSubAuthorityCount(pSid: *mut c_void) -> *mut u8;
    fn GetSidSubAuthority(pSid: *mut c_void, nSubAuthority: u32) -> *mut u32;
    fn SaferCreateLevel(
        dwScopeId: u32,
        dwLevelId: u32,
        OpenFlags: u32,
        pLevelHandle: *mut HANDLE,
        lpReserved: *mut c_void,
    ) -> BOOL;
    fn SaferComputeTokenFromLevel(
        LevelHandle: HANDLE,
        InAccessToken: HANDLE,
        OutAccessToken: *mut HANDLE,
        dwFlags: u32,
        lpReserved: *mut c_void,
    ) -> BOOL;
    fn SaferCloseLevel(hLevelHandle: HANDLE) -> BOOL;
    fn SetTokenInformation(
        TokenHandle: HANDLE,
        TokenInformationClass: u32,
        TokenInformation: *const c_void,
        TokenInformationLength: u32,
    ) -> BOOL;
    fn CreateProcessAsUserW(
        hToken: HANDLE,
        lpApplicationName: *const u16,
        lpCommandLine: *mut u16,
        lpProcessAttributes: *mut c_void,
        lpThreadAttributes: *mut c_void,
        bInheritHandles: BOOL,
        dwCreationFlags: u32,
        lpEnvironment: *mut c_void,
        lpCurrentDirectory: *const u16,
        lpStartupInfo: *const STARTUPINFOW,
        lpProcessInformation: *mut PROCESS_INFORMATION,
    ) -> BOOL;
}

#[link(name = "user32")]
extern "system" {
    fn SetProcessDPIAware() -> BOOL;
    fn SetCursorPos(X: i32, Y: i32) -> BOOL;
    fn SendInput(cInputs: u32, pInputs: *const INPUT, cbSize: i32) -> u32;
    fn VkKeyScanW(ch: u16) -> i16;
    fn EnumWindows(lpEnumFunc: extern "system" fn(HWND, isize) -> BOOL, lParam: isize) -> BOOL;
    fn IsWindowVisible(hWnd: HWND) -> BOOL;
    fn GetWindowTextLengthW(hWnd: HWND) -> i32;
    fn GetWindowTextW(hWnd: HWND, lpString: *mut u16, nMaxCount: i32) -> i32;
    fn GetClassNameW(hWnd: HWND, lpClassName: *mut u16, nMaxCount: i32) -> i32;
    fn GetWindowThreadProcessId(hWnd: HWND, lpdwProcessId: *mut u32) -> u32;
    fn GetForegroundWindow() -> HWND;
    fn GetWindowRect(hWnd: HWND, lpRect: *mut RECT) -> BOOL;
    fn ShowWindowAsync(hWnd: HWND, nCmdShow: i32) -> BOOL;
    fn ShowWindow(hWnd: HWND, nCmdShow: i32) -> BOOL;
    fn SetForegroundWindow(hWnd: HWND) -> BOOL;
    fn PostMessageW(hWnd: HWND, Msg: u32, wParam: usize, lParam: isize) -> BOOL;
    fn FindWindowW(lpClassName: *const u16, lpWindowName: *const u16) -> HWND;
    fn OpenClipboard(hWndNewOwner: HWND) -> BOOL;
    fn CloseClipboard() -> BOOL;
    fn EmptyClipboard() -> BOOL;
    fn IsClipboardFormatAvailable(format: u32) -> BOOL;
    fn GetClipboardData(uFormat: u32) -> HANDLE;
    fn SetClipboardData(uFormat: u32, hMem: HANDLE) -> HANDLE;
    fn EnumDisplayMonitors(
        hdc: HDC,
        lprcClip: *const RECT,
        lpfnEnum: extern "system" fn(HMONITOR, HDC, *mut RECT, isize) -> BOOL,
        dwData: isize,
    ) -> BOOL;
    fn GetMonitorInfoW(hMonitor: HMONITOR, lpmi: *mut MONITORINFOEXW) -> BOOL;
    fn GetSystemMetrics(nIndex: i32) -> i32;
    fn GetDC(hWnd: HWND) -> HDC;
    fn ReleaseDC(hWnd: HWND, hDC: HDC) -> i32;
}

#[link(name = "gdi32")]
extern "system" {
    fn CreateCompatibleDC(hdc: HDC) -> HDC;
    fn DeleteDC(hdc: HDC) -> BOOL;
    fn CreateCompatibleBitmap(hdc: HDC, cx: i32, cy: i32) -> HBITMAP;
    fn SelectObject(hdc: HDC, h: HGDIOBJ) -> HGDIOBJ;
    fn DeleteObject(ho: HGDIOBJ) -> BOOL;
    fn BitBlt(hdc: HDC, x: i32, y: i32, cx: i32, cy: i32, hdcSrc: HDC, x1: i32, y1: i32, rop: u32) -> BOOL;
}

#[link(name = "gdiplus")]
extern "system" {
    fn GdiplusStartup(token: *mut usize, input: *const GdiplusStartupInput, output: *mut c_void) -> i32;
    fn GdiplusShutdown(token: usize);
    fn GdipCreateBitmapFromHBITMAP(hbm: HBITMAP, hpal: isize, bitmap: *mut *mut c_void) -> i32;
    fn GdipSaveImageToFile(
        image: *mut c_void,
        filename: *const u16,
        clsidEncoder: *const GUID,
        encoderParams: *const c_void,
    ) -> i32;
    fn GdipDisposeImage(image: *mut c_void) -> i32;
}

const AF_INET: u32 = 2;
const AF_INET6: u32 = 23;
const TCP_TABLE_OWNER_PID_LISTENER: u32 = 3;
const ERROR_INSUFFICIENT_BUFFER: u32 = 122;

#[repr(C)]
#[derive(Copy, Clone)]
struct MIB_TCPROW_OWNER_PID {
    dwState: u32,
    dwLocalAddr: u32,
    dwLocalPort: u32,
    dwRemoteAddr: u32,
    dwRemotePort: u32,
    dwOwningPid: u32,
}

#[repr(C)]
#[derive(Copy, Clone)]
struct MIB_TCP6ROW_OWNER_PID {
    ucLocalAddr: [u8; 16],
    dwLocalScopeId: u32,
    dwLocalPort: u32,
    ucRemoteAddr: [u8; 16],
    dwRemoteScopeId: u32,
    dwRemotePort: u32,
    dwState: u32,
    dwOwningPid: u32,
}

#[link(name = "iphlpapi")]
extern "system" {
    fn GetExtendedTcpTable(
        pTcpTable: *mut c_void,
        pdwSize: *mut u32,
        bOrder: BOOL,
        ulAf: u32,
        TableClass: u32,
        Reserved: u32,
    ) -> u32;
}

// ================= Lightweight Self-Contained JSON =================

#[derive(Clone, Debug)]
enum Json {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<Json>),
    Obj(BTreeMap<String, Json>),
}

impl Json {
    fn get(&self, k: &str) -> Option<&Json> {
        match self {
            Json::Obj(m) => m.get(k),
            _ => None,
        }
    }
    fn as_str(&self) -> Option<&str> {
        match self {
            Json::Str(s) => Some(s.as_str()),
            _ => None,
        }
    }
    fn as_i64(&self) -> Option<i64> {
        match self {
            Json::Num(n) if n.is_finite() => Some(*n as i64),
            _ => None,
        }
    }
    fn as_bool(&self) -> Option<bool> {
        match self {
            Json::Bool(b) => Some(*b),
            _ => None,
        }
    }
    fn to_json_string(&self) -> String {
        let mut out = String::new();
        self.write_to(&mut out);
        out
    }
    fn write_to(&self, out: &mut String) {
        match self {
            Json::Null => out.push_str("null"),
            Json::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
            Json::Num(n) => {
                if !n.is_finite() {
                    out.push_str("null");
                } else if (*n - (*n as i64 as f64)).abs() == 0.0 && n.abs() < 9.0e15 {
                    out.push_str(&(*n as i64).to_string());
                } else {
                    out.push_str(&n.to_string());
                }
            }
            Json::Str(s) => write_json_str(s, out),
            Json::Arr(v) => {
                out.push('[');
                for (i, item) in v.iter().enumerate() {
                    if i > 0 { out.push(','); }
                    item.write_to(out);
                }
                out.push(']');
            }
            Json::Obj(m) => {
                out.push('{');
                for (i, (k, v)) in m.iter().enumerate() {
                    if i > 0 { out.push(','); }
                    write_json_str(k, out);
                    out.push(':');
                    v.write_to(out);
                }
                out.push('}');
            }
        }
    }
}

fn write_json_str(s: &str, out: &mut String) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let code = c as u32;
                out.push_str(&format!("\\u{:04x}", code));
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

struct JsonParser<'a> {
    b: &'a [u8],
    i: usize,
}

impl<'a> JsonParser<'a> {
    fn skip_ws(&mut self) {
        while self.i < self.b.len() && matches!(self.b[self.i], b' ' | b'\t' | b'\r' | b'\n') {
            self.i += 1;
        }
    }
    fn peek(&mut self) -> Option<u8> {
        self.skip_ws();
        self.b.get(self.i).copied()
    }
    fn parse_val(&mut self) -> Result<Json, String> {
        match self.peek().ok_or("Unexpected EOF")? {
            b'{' => self.parse_obj(),
            b'[' => self.parse_arr(),
            b'"' => self.parse_str().map(Json::Str),
            b't' => {
                if self.b[self.i..].starts_with(b"true") {
                    self.i += 4;
                    Ok(Json::Bool(true))
                } else { Err("Invalid literal".into()) }
            }
            b'f' => {
                if self.b[self.i..].starts_with(b"false") {
                    self.i += 5;
                    Ok(Json::Bool(false))
                } else { Err("Invalid literal".into()) }
            }
            b'n' => {
                if self.b[self.i..].starts_with(b"null") {
                    self.i += 4;
                    Ok(Json::Null)
                } else { Err("Invalid literal".into()) }
            }
            b'-' | b'0'..=b'9' => self.parse_num(),
            c => Err(format!("Unexpected char '{}'", c as char)),
        }
    }
    fn parse_str(&mut self) -> Result<String, String> {
        self.skip_ws();
        if self.b.get(self.i) != Some(&b'"') { return Err("Expected '\"'".into()); }
        self.i += 1;
        let mut s = String::new();
        while self.i < self.b.len() {
            let byte = self.b[self.i];
            if byte == b'"' {
                self.i += 1;
                return Ok(s);
            }
            if byte == b'\\' {
                self.i += 1;
                let esc = *self.b.get(self.i).ok_or("Unterminated escape")?;
                self.i += 1;
                match esc {
                    b'"' => s.push('"'),
                    b'\\' => s.push('\\'),
                    b'/' => s.push('/'),
                    b'b' => s.push('\u{0008}'),
                    b'f' => s.push('\u{000c}'),
                    b'n' => s.push('\n'),
                    b'r' => s.push('\r'),
                    b't' => s.push('\t'),
                    b'u' => {
                        if self.i + 4 > self.b.len() { return Err("Bad \\u escape".into()); }
                        let hex = std::str::from_utf8(&self.b[self.i..self.i + 4]).map_err(|_| "Bad UTF-8")?;
                        let u = u16::from_str_radix(hex, 16).map_err(|_| "Bad hex")?;
                        self.i += 4;
                        if (0xD800..=0xDBFF).contains(&u) && self.b.get(self.i..self.i + 2) == Some(b"\\u") {
                            if self.i + 6 <= self.b.len() {
                                let hex2 = std::str::from_utf8(&self.b[self.i + 2..self.i + 6]).map_err(|_| "Bad UTF-8")?;
                                if let Ok(u2) = u16::from_str_radix(hex2, 16) {
                                    self.i += 6;
                                    if let Some(ch) = std::char::from_u32(0x10000 + (((u as u32 - 0xD800) << 10) | (u2 as u32 - 0xDC00))) {
                                        s.push(ch);
                                        continue;
                                    }
                                }
                            }
                        }
                        if let Some(ch) = std::char::from_u32(u as u32) { s.push(ch); }
                    }
                    other => s.push(other as char),
                }
            } else {
                let start = self.i;
                while self.i < self.b.len() && self.b[self.i] != b'"' && self.b[self.i] != b'\\' {
                    self.i += 1;
                }
                let slice = std::str::from_utf8(&self.b[start..self.i]).map_err(|_| "Invalid UTF-8")?;
                s.push_str(slice);
            }
        }
        Err("Unterminated string".into())
    }
    fn parse_num(&mut self) -> Result<Json, String> {
        let start = self.i;
        while self.i < self.b.len() && matches!(self.b[self.i], b'-' | b'+' | b'.' | b'e' | b'E' | b'0'..=b'9') {
            self.i += 1;
        }
        let s = std::str::from_utf8(&self.b[start..self.i]).map_err(|_| "Bad number")?;
        let n: f64 = s.parse().map_err(|_| "Bad number")?;
        Ok(Json::Num(n))
    }
    fn parse_arr(&mut self) -> Result<Json, String> {
        self.i += 1;
        let mut out = Vec::new();
        if self.peek() == Some(b']') { self.i += 1; return Ok(Json::Arr(out)); }
        loop {
            out.push(self.parse_val()?);
            match self.peek() {
                Some(b',') => self.i += 1,
                Some(b']') => { self.i += 1; return Ok(Json::Arr(out)); }
                _ => return Err("Expected ',' or ']'".into()),
            }
        }
    }
    fn parse_obj(&mut self) -> Result<Json, String> {
        self.i += 1;
        let mut m = BTreeMap::new();
        if self.peek() == Some(b'}') { self.i += 1; return Ok(Json::Obj(m)); }
        loop {
            let k = self.parse_str()?;
            if self.peek() != Some(b':') { return Err("Expected ':'".into()); }
            self.i += 1;
            let v = self.parse_val()?;
            m.insert(k, v);
            match self.peek() {
                Some(b',') => self.i += 1,
                Some(b'}') => { self.i += 1; return Ok(Json::Obj(m)); }
                _ => return Err("Expected ',' or '}'".into()),
            }
        }
    }
}

fn parse_json(line: &str) -> Result<Json, String> {
    let mut p = JsonParser { b: line.as_bytes(), i: 0 };
    p.parse_val()
}

// ================= Win32 Native Helpers =================

fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn from_wide(buf: &[u16]) -> String {
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..len])
}

struct HandleGuard(HANDLE);
impl Drop for HandleGuard {
    fn drop(&mut self) {
        if self.0 != 0 && self.0 != INVALID_HANDLE_VALUE {
            unsafe { CloseHandle(self.0); }
        }
    }
}

struct SidGuard(*mut c_void);
impl Drop for SidGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { FreeSid(self.0); }
        }
    }
}

fn raw_token_is_elevated(token: HANDLE) -> bool {
    unsafe {
        let mut elevated: u32 = 0;
        let mut ret_len: u32 = 0;
        let ok = GetTokenInformation(
            token,
            TOKEN_ELEVATION_CLASS,
            &mut elevated as *mut u32 as *mut c_void,
            size_of::<u32>() as u32,
            &mut ret_len,
        );
        ok != 0 && elevated != 0
    }
}

fn is_process_elevated() -> bool {
    unsafe {
        let mut token: HANDLE = 0;
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return false;
        }
        let _tg = HandleGuard(token);
        let raw = raw_token_is_elevated(token);
        if !raw {
            return false;
        }
        let rid = get_token_integrity_rid(token).unwrap_or(0);
        let admin_sid = token_has_enabled_admin_sid(token);
        admin_sid || rid >= 0x3000
    }
}

fn get_token_integrity_rid(token: HANDLE) -> Option<u32> {
    unsafe {
        let mut needed: u32 = 0;
        GetTokenInformation(token, TOKEN_INTEGRITY_LEVEL_CLASS, null_mut(), 0, &mut needed);
        if needed < size_of::<TOKEN_MANDATORY_LABEL>() as u32 {
            return None;
        }
        let mut buf = vec![0u8; needed as usize];
        if GetTokenInformation(token, TOKEN_INTEGRITY_LEVEL_CLASS, buf.as_mut_ptr() as *mut c_void, needed, &mut needed) == 0 {
            return None;
        }
        let tml = std::ptr::read_unaligned(buf.as_ptr() as *const TOKEN_MANDATORY_LABEL);
        if tml.Label.Sid.is_null() {
            return None;
        }
        let cnt_ptr = GetSidSubAuthorityCount(tml.Label.Sid);
        if cnt_ptr.is_null() || *cnt_ptr == 0 {
            return None;
        }
        let rid_ptr = GetSidSubAuthority(tml.Label.Sid, (*cnt_ptr - 1) as u32);
        if rid_ptr.is_null() { None } else { Some(*rid_ptr) }
    }
}

fn token_has_enabled_admin_sid(token: HANDLE) -> bool {
    unsafe {
        let nt_auth = SID_IDENTIFIER_AUTHORITY { Value: [0, 0, 0, 0, 0, 5] };
        let mut admin_sid: *mut c_void = null_mut();
        if AllocateAndInitializeSid(&nt_auth, 2, 32, 544, 0, 0, 0, 0, 0, 0, &mut admin_sid) == 0 || admin_sid.is_null() {
            return false;
        }
        let _sg = SidGuard(admin_sid);
        let mut needed: u32 = 0;
        GetTokenInformation(token, TOKEN_GROUPS_CLASS, null_mut(), 0, &mut needed);
        if needed < 8 {
            return false;
        }
        let mut buf = vec![0u8; needed as usize];
        if GetTokenInformation(token, TOKEN_GROUPS_CLASS, buf.as_mut_ptr() as *mut c_void, needed, &mut needed) == 0 {
            return false;
        }
        let count = std::ptr::read_unaligned(buf.as_ptr() as *const u32) as usize;
        let offset = size_of::<usize>();
        let elem_size = size_of::<SID_AND_ATTRIBUTES>();
        let max_count = buf.len().saturating_sub(offset) / elem_size;
        for i in 0..count.min(max_count) {
            let entry = std::ptr::read_unaligned(buf.as_ptr().add(offset + i * elem_size) as *const SID_AND_ATTRIBUTES);
            if !entry.Sid.is_null() && (entry.Attributes & SE_GROUP_ENABLED) != 0 && EqualSid(entry.Sid, admin_sid) != 0 {
                return true;
            }
        }
        false
    }
}

fn elevation_info_json() -> Json {
    let mut m = BTreeMap::new();
    let mut rid: Option<u32> = None;
    let mut admin_sid_enabled = false;
    let mut raw_elevated = false;
    unsafe {
        let mut token: HANDLE = 0;
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) != 0 {
            let _tg = HandleGuard(token);
            raw_elevated = raw_token_is_elevated(token);
            rid = get_token_integrity_rid(token);
            admin_sid_enabled = token_has_enabled_admin_sid(token);
        }
    }
    let elevated = raw_elevated && (admin_sid_enabled || rid.unwrap_or(0) >= 0x3000);
    let level = match rid {
        Some(r) if r >= 0x4000 => "system",
        Some(r) if r >= 0x3000 => "high",
        Some(r) if r >= 0x2000 => "medium",
        Some(_) => "low",
        None => "unknown",
    };
    m.insert("elevated".into(), Json::Bool(elevated));
    m.insert("integrityLevel".into(), Json::Str(level.into()));
    m.insert("integrityRid".into(), rid.map(|v| Json::Num(v as f64)).unwrap_or(Json::Null));
    m.insert("adminSidEnabled".into(), Json::Bool(admin_sid_enabled));
    Json::Obj(m)
}

fn quote_win_arg(arg: &str) -> String {
    if !arg.is_empty() && !arg.bytes().any(|b| matches!(b, b' ' | b'\t' | b'\n' | b'\x0b' | b'"')) {
        return arg.to_string();
    }
    let mut out = String::from("\"");
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            out.push_str(&"\\".repeat(backslashes * 2 + 1));
            out.push('"');
            backslashes = 0;
        } else {
            out.push_str(&"\\".repeat(backslashes));
            backslashes = 0;
            out.push(ch);
        }
    }
    out.push_str(&"\\".repeat(backslashes * 2));
    out.push('"');
    out
}

fn run_deelevated(exe: &str, extra_args: &[String]) -> Result<i32, String> {
    if exe.trim().is_empty() {
        return Err("Missing executable path for --run-deelevated.".into());
    }
    unsafe {
        let mut h_self: HANDLE = 0;
        if OpenProcessToken(GetCurrentProcess(), TOKEN_ASSIGN_PRIMARY | TOKEN_DUPLICATE | TOKEN_IMPERSONATE | TOKEN_QUERY | TOKEN_ADJUST_DEFAULT, &mut h_self) == 0 {
            return Err(format!("OpenProcessToken failed (err={})", GetLastError()));
        }
        let _g_self = HandleGuard(h_self);

        let il_auth = SID_IDENTIFIER_AUTHORITY { Value: [0, 0, 0, 0, 0, 16] };
        let mut medium_sid: *mut c_void = null_mut();
        if AllocateAndInitializeSid(&il_auth, 1, SECURITY_MANDATORY_MEDIUM_RID, 0, 0, 0, 0, 0, 0, 0, &mut medium_sid) == 0 || medium_sid.is_null() {
            return Err(format!("AllocateAndInitializeSid(Medium) failed (err={})", GetLastError()));
        }
        let _g_med = SidGuard(medium_sid);

        let mut h_safer_level: HANDLE = 0;
        if SaferCreateLevel(SAFER_SCOPEID_MACHINE, SAFER_LEVELID_NORMALUSER, SAFER_LEVEL_OPEN, &mut h_safer_level, null_mut()) == 0 || h_safer_level == 0 {
            return Err(format!("SaferCreateLevel failed (err={})", GetLastError()));
        }
        let mut h_restricted: HANDLE = 0;
        let safer_ok = SaferComputeTokenFromLevel(h_safer_level, h_self, &mut h_restricted, 0, null_mut());
        let safer_err = if safer_ok == 0 { GetLastError() } else { 0 };
        SaferCloseLevel(h_safer_level);
        if safer_ok == 0 || h_restricted == 0 {
            return Err(format!("SaferComputeTokenFromLevel failed (err={})", safer_err));
        }
        let _g_rest = HandleGuard(h_restricted);

        let tml = TOKEN_MANDATORY_LABEL {
            Label: SID_AND_ATTRIBUTES { Sid: medium_sid, Attributes: SE_GROUP_INTEGRITY | SE_GROUP_INTEGRITY_ENABLED },
        };
        let tml_size = size_of::<TOKEN_MANDATORY_LABEL>() as u32 + GetLengthSid(medium_sid);
        if SetTokenInformation(h_restricted, TOKEN_INTEGRITY_LEVEL_CLASS, &tml as *const TOKEN_MANDATORY_LABEL as *const c_void, tml_size) == 0 {
            return Err(format!("SetTokenInformation(Medium) failed (err={})", GetLastError()));
        }

        let h_job = CreateJobObjectW(null_mut(), null());
        let _g_job = HandleGuard(h_job);
        if h_job != 0 {
            let mut jeli: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
            jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            SetInformationJobObject(h_job, JOB_OBJECT_EXTENDED_LIMIT_INFO_CLASS, &jeli as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION as *const c_void, size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32);
        }

        let mut cmd_parts = vec![quote_win_arg(exe)];
        for a in extra_args {
            cmd_parts.push(quote_win_arg(a));
        }
        let cmdline_str = cmd_parts.join(" ");
        let has_path_sep = exe.contains('\\') || exe.contains('/');
        let app_w = if has_path_sep { Some(to_wide(exe)) } else { None };
        let app_ptr = app_w.as_ref().map(|v| v.as_ptr()).unwrap_or(null());
        let mut cmd_w = to_wide(&cmdline_str);
        let mut desk_w = to_wide("winsta0\\default");

        let mut si: STARTUPINFOW = zeroed();
        si.cb = size_of::<STARTUPINFOW>() as u32;
        si.lpDesktop = desk_w.as_mut_ptr();
        si.dwFlags = STARTF_USESHOWWINDOW;
        si.wShowWindow = SW_HIDE as u16;

        let mut pi: PROCESS_INFORMATION = zeroed();
        let ok = CreateProcessAsUserW(
            h_restricted,
            app_ptr,
            cmd_w.as_mut_ptr(),
            null_mut(),
            null_mut(),
            0,
            CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
            null_mut(),
            null(),
            &si,
            &mut pi,
        );
        if ok == 0 {
            return Err(format!("CreateProcessAsUserW failed (err={})", GetLastError()));
        }
        let _g_proc = HandleGuard(pi.hProcess);
        let _g_thr = HandleGuard(pi.hThread);

        if h_job != 0 {
            AssignProcessToJobObject(h_job, pi.hProcess);
        }
        ResumeThread(pi.hThread);
        let _ = writeln!(io::stdout(), "__DEELEVATED_PID__:{}", pi.dwProcessId);
        let _ = io::stdout().flush();

        WaitForSingleObject(pi.hProcess, INFINITE_WAIT);
        let mut exit_code: u32 = 0;
        GetExitCodeProcess(pi.hProcess, &mut exit_code);
        Ok(exit_code as i32)
    }
}

fn op_system_info() -> Result<Json, String> {
    unsafe {
        let mut mem: MEMORYSTATUSEX = zeroed();
        mem.dwLength = size_of::<MEMORYSTATUSEX>() as u32;
        if GlobalMemoryStatusEx(&mut mem) == 0 {
            return Err("GlobalMemoryStatusEx failed".into());
        }
        let uptime_ms = GetTickCount64();
        let cpus = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1);
        let hostname = std::env::var("COMPUTERNAME").unwrap_or_else(|_| "unknown".into());
        let username = std::env::var("USERNAME").unwrap_or_else(|_| "unknown".into());
        let mut m = BTreeMap::new();
        m.insert("platform".into(), Json::Str("win32".into()));
        m.insert("arch".into(), Json::Str(std::env::consts::ARCH.into()));
        m.insert("hostname".into(), Json::Str(hostname));
        m.insert("cpus".into(), Json::Num(cpus as f64));
        m.insert("memoryLoadPercent".into(), Json::Num(mem.dwMemoryLoad as f64));
        m.insert("totalMemoryBytes".into(), Json::Num(mem.ullTotalPhys as f64));
        m.insert("freeMemoryBytes".into(), Json::Num(mem.ullAvailPhys as f64));
        m.insert("totalMemoryGB".into(), Json::Num(((mem.ullTotalPhys as f64 / 1073741824.0) * 10.0).round() / 10.0));
        m.insert("freeMemoryGB".into(), Json::Num(((mem.ullAvailPhys as f64 / 1073741824.0) * 10.0).round() / 10.0));
        m.insert("uptimeSeconds".into(), Json::Num((uptime_ms / 1000) as f64));
        m.insert("uptimeHours".into(), Json::Num((uptime_ms / 3600000) as f64));
        m.insert("user".into(), Json::Str(username));
        m.insert("elevated".into(), Json::Bool(is_process_elevated()));
        Ok(Json::Obj(m))
    }
}

extern "system" fn monitor_enum_cb(hmon: HMONITOR, _hdc: HDC, _rc: *mut RECT, data: isize) -> BOOL {
    unsafe {
        let out = &mut *(data as *mut Vec<String>);
        let mut mi: MONITORINFOEXW = zeroed();
        mi.cbSize = size_of::<MONITORINFOEXW>() as u32;
        if GetMonitorInfoW(hmon, &mut mi) != 0 {
            let name = from_wide(&mi.szDevice);
            let w = mi.rcMonitor.right - mi.rcMonitor.left;
            let h = mi.rcMonitor.bottom - mi.rcMonitor.top;
            let primary = if (mi.dwFlags & 1) != 0 { "True" } else { "False" };
            out.push(format!("{}: {}x{} at ({},{}) Primary={}", name, w, h, mi.rcMonitor.left, mi.rcMonitor.top, primary));
        }
    }
    1
}

fn op_display_info() -> Result<Json, String> {
    let mut lines: Vec<String> = Vec::new();
    unsafe {
        EnumDisplayMonitors(0, null(), monitor_enum_cb, &mut lines as *mut Vec<String> as isize);
    }
    Ok(Json::Str(lines.join("\n")))
}

fn op_clipboard_read() -> Result<Json, String> {
    unsafe {
        let mut opened = false;
        for _ in 0..4 {
            if OpenClipboard(0) != 0 { opened = true; break; }
            std::thread::sleep(std::time::Duration::from_millis(4));
        }
        if !opened { return Err("Could not open Windows clipboard.".into()); }
        let mut text = String::new();
        if IsClipboardFormatAvailable(CF_UNICODETEXT) != 0 {
            let h = GetClipboardData(CF_UNICODETEXT);
            if h != 0 {
                let ptr = GlobalLock(h) as *const u16;
                if !ptr.is_null() {
                    let mut len = 0usize;
                    while *ptr.add(len) != 0 && len < 16 * 1024 * 1024 {
                        len += 1;
                    }
                    text = String::from_utf16_lossy(std::slice::from_raw_parts(ptr, len));
                    GlobalUnlock(h);
                }
            }
        }
        CloseClipboard();
        Ok(Json::Str(text))
    }
}

fn op_clipboard_write(text: &str) -> Result<Json, String> {
    unsafe {
        let wide = to_wide(text);
        let bytes = wide.len() * size_of::<u16>();
        let hmem = GlobalAlloc(GMEM_MOVEABLE, bytes);
        if hmem == 0 { return Err("GlobalAlloc failed for clipboard.".into()); }
        let ptr = GlobalLock(hmem) as *mut u16;
        if ptr.is_null() { GlobalFree(hmem); return Err("GlobalLock failed.".into()); }
        std::ptr::copy_nonoverlapping(wide.as_ptr(), ptr, wide.len());
        GlobalUnlock(hmem);

        let mut opened = false;
        for _ in 0..4 {
            if OpenClipboard(0) != 0 { opened = true; break; }
            std::thread::sleep(std::time::Duration::from_millis(4));
        }
        if !opened { GlobalFree(hmem); return Err("Could not open Windows clipboard.".into()); }
        EmptyClipboard();
        if SetClipboardData(CF_UNICODETEXT, hmem) == 0 {
            CloseClipboard();
            GlobalFree(hmem);
            return Err("SetClipboardData failed.".into());
        }
        CloseClipboard();
        Ok(Json::Str("Clipboard updated".into()))
    }
}

fn op_mouse(action: &str, x: i32, y: i32, button: &str) -> Result<Json, String> {
    if !matches!(action, "move" | "click") || !matches!(button, "left" | "right") {
        return Err("Invalid mouse action or button".into());
    }
    if x.abs() > 32768 || y.abs() > 32768 {
        return Err("x and y must be within +-32768".into());
    }
    unsafe {
        SetCursorPos(x, y);
        if action == "click" {
            let (down, up) = if button == "right" {
                (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP)
            } else {
                (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP)
            };
            let inputs = [
                INPUT { r#type: INPUT_MOUSE, u: INPUT_U { mi: MOUSEINPUT { dx: 0, dy: 0, mouseData: 0, dwFlags: down, time: 0, dwExtraInfo: 0 } } },
                INPUT { r#type: INPUT_MOUSE, u: INPUT_U { mi: MOUSEINPUT { dx: 0, dy: 0, mouseData: 0, dwFlags: up, time: 0, dwExtraInfo: 0 } } },
            ];
            SendInput(2, inputs.as_ptr(), size_of::<INPUT>() as i32);
        }
    }
    Ok(Json::Str(format!("{} at ({},{})", action, x, y)))
}

fn push_vk_input(vec: &mut Vec<INPUT>, vk: u16, up: bool) {
    vec.push(INPUT {
        r#type: INPUT_KEYBOARD,
        u: INPUT_U {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: 0,
                dwFlags: if up { KEYEVENTF_KEYUP } else { 0 },
                time: 0,
                dwExtraInfo: 0,
            },
        },
    });
}

fn named_vk(token: &str) -> Option<u16> {
    match token.to_ascii_uppercase().as_str() {
        "ENTER" | "RETURN" => Some(0x0D),
        "TAB" => Some(0x09),
        "ESC" | "ESCAPE" => Some(0x1B),
        "BACKSPACE" | "BS" | "BKSP" => Some(0x08),
        "DELETE" | "DEL" => Some(0x2E),
        "INSERT" | "INS" => Some(0x2D),
        "SPACE" => Some(0x20),
        "HOME" => Some(0x24),
        "END" => Some(0x23),
        "PGUP" | "PAGEUP" => Some(0x21),
        "PGDN" | "PAGEDOWN" => Some(0x22),
        "LEFT" => Some(0x25),
        "UP" => Some(0x26),
        "RIGHT" => Some(0x27),
        "DOWN" => Some(0x28),
        "WIN" | "LWIN" => Some(0x5B),
        "CTRL" | "CONTROL" => Some(0x11),
        "SHIFT" => Some(0x10),
        "ALT" => Some(0x12),
        "CAPSLOCK" => Some(0x14),
        "PRTSC" | "PRINTSCREEN" => Some(0x2C),
        s if s.starts_with('F') => s[1..].parse::<u16>().ok().filter(|&n| (1..=12).contains(&n)).map(|n| 0x6F + n),
        _ => None,
    }
}

fn op_keyboard(action: &str, text: &str, keys: &str) -> Result<Json, String> {
    if action == "type" {
        let clamped: String = text.chars().take(10000).collect();
        let mut inputs = Vec::with_capacity(clamped.len() * 2);
        for u in clamped.encode_utf16() {
            if u == b'\n' as u16 {
                push_vk_input(&mut inputs, 0x0D, false);
                push_vk_input(&mut inputs, 0x0D, true);
            } else if u == b'\r' as u16 {
                continue;
            } else {
                inputs.push(INPUT {
                    r#type: INPUT_KEYBOARD,
                    u: INPUT_U { ki: KEYBDINPUT { wVk: 0, wScan: u, dwFlags: KEYEVENTF_UNICODE, time: 0, dwExtraInfo: 0 } },
                });
                inputs.push(INPUT {
                    r#type: INPUT_KEYBOARD,
                    u: INPUT_U { ki: KEYBDINPUT { wVk: 0, wScan: u, dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP, time: 0, dwExtraInfo: 0 } },
                });
            }
        }
        if !inputs.is_empty() {
            unsafe { SendInput(inputs.len() as u32, inputs.as_ptr(), size_of::<INPUT>() as i32); }
        }
        return Ok(Json::Str("Keyboard text sent.".into()));
    }
    if action == "press" {
        if keys.is_empty() || keys.len() > 100 || keys.contains(['\r', '\n']) {
            return Err("keys must be a short single-line key sequence".into());
        }
        let mut inputs: Vec<INPUT> = Vec::new();
        let chars: Vec<char> = keys.chars().collect();
        let mut i = 0;
        let mut active_mods: Vec<u16> = Vec::new();
        while i < chars.len() {
            match chars[i] {
                '^' => { active_mods.push(0x11); push_vk_input(&mut inputs, 0x11, false); i += 1; }
                '+' => { active_mods.push(0x10); push_vk_input(&mut inputs, 0x10, false); i += 1; }
                '%' => { active_mods.push(0x12); push_vk_input(&mut inputs, 0x12, false); i += 1; }
                '{' => {
                    if let Some(end) = chars[i + 1..].iter().position(|&c| c == '}') {
                        let tok: String = chars[i + 1..i + 1 + end].iter().collect();
                        if let Some(vk) = named_vk(&tok) {
                            push_vk_input(&mut inputs, vk, false);
                            push_vk_input(&mut inputs, vk, true);
                        } else if tok.len() == 1 {
                            let u = tok.encode_utf16().next().unwrap_or(0);
                            let vk = unsafe { VkKeyScanW(u) } as u16 & 0xFF;
                            if vk != 0 && vk != 0xFF {
                                push_vk_input(&mut inputs, vk, false);
                                push_vk_input(&mut inputs, vk, true);
                            }
                        }
                        for &m in active_mods.iter().rev() { push_vk_input(&mut inputs, m, true); }
                        active_mods.clear();
                        i += end + 2;
                        continue;
                    }
                    i += 1;
                }
                ch => {
                    let vk_res = unsafe { VkKeyScanW(ch as u16) };
                    if vk_res != -1 {
                        let vk = (vk_res as u16) & 0xFF;
                        let need_shift = (vk_res & 0x0100) != 0 && !active_mods.contains(&0x10);
                        if need_shift { push_vk_input(&mut inputs, 0x10, false); }
                        push_vk_input(&mut inputs, vk, false);
                        push_vk_input(&mut inputs, vk, true);
                        if need_shift { push_vk_input(&mut inputs, 0x10, true); }
                    } else {
                        inputs.push(INPUT { r#type: INPUT_KEYBOARD, u: INPUT_U { ki: KEYBDINPUT { wVk: 0, wScan: ch as u16, dwFlags: KEYEVENTF_UNICODE, time: 0, dwExtraInfo: 0 } } });
                        inputs.push(INPUT { r#type: INPUT_KEYBOARD, u: INPUT_U { ki: KEYBDINPUT { wVk: 0, wScan: ch as u16, dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP, time: 0, dwExtraInfo: 0 } } });
                    }
                    for &m in active_mods.iter().rev() { push_vk_input(&mut inputs, m, true); }
                    active_mods.clear();
                    i += 1;
                }
            }
        }
        for &m in active_mods.iter().rev() { push_vk_input(&mut inputs, m, true); }
        if !inputs.is_empty() {
            unsafe { SendInput(inputs.len() as u32, inputs.as_ptr(), size_of::<INPUT>() as i32); }
        }
        return Ok(Json::Str("Keyboard shortcut sent.".into()));
    }
    Err("Unknown action. Use: type, press".into())
}

#[derive(Clone)]
struct WinInfo {
    hwnd: HWND,
    pid: u32,
    title: String,
    class_name: String,
    proc_name: String,
}

fn process_image_name(pid: u32) -> String {
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if h == 0 { return String::new(); }
        let mut buf = [0u16; 260];
        let mut sz = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(h, 0, buf.as_mut_ptr(), &mut sz);
        CloseHandle(h);
        if ok == 0 { return String::new(); }
        let full = String::from_utf16_lossy(&buf[..sz as usize]);
        let base = full.rsplit(['\\', '/']).next().unwrap_or("");
        base.strip_suffix(".exe").or_else(|| base.strip_suffix(".EXE")).unwrap_or(base).to_string()
    }
}

extern "system" fn win_enum_cb(hwnd: HWND, data: isize) -> BOOL {
    unsafe {
        if IsWindowVisible(hwnd) == 0 { return 1; }
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 { return 1; }
        let mut tbuf = vec![0u16; (len + 2).min(1024) as usize];
        let copied = GetWindowTextW(hwnd, tbuf.as_mut_ptr(), tbuf.len() as i32);
        if copied <= 0 { return 1; }
        let title = String::from_utf16_lossy(&tbuf[..copied as usize]);
        let mut cbuf = [0u16; 256];
        let clen = GetClassNameW(hwnd, cbuf.as_mut_ptr(), cbuf.len() as i32);
        let class_name = if clen > 0 { String::from_utf16_lossy(&cbuf[..clen as usize]) } else { String::new() };
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        let list = &mut *(data as *mut Vec<WinInfo>);
        list.push(WinInfo { hwnd, pid, title, class_name, proc_name: String::new() });
    }
    1
}

fn enumerate_visible_windows(with_proc: bool) -> Vec<WinInfo> {
    let mut list: Vec<WinInfo> = Vec::new();
    unsafe { EnumWindows(win_enum_cb, &mut list as *mut Vec<WinInfo> as isize); }
    if with_proc {
        for w in &mut list {
            w.proc_name = process_image_name(w.pid);
        }
    }
    list
}

fn op_window_list(with_proc: bool) -> Result<Json, String> {
    let list = enumerate_visible_windows(with_proc);
    if list.is_empty() { return Ok(Json::Str(String::new())); }
    let lines: Vec<String> = list.iter().map(|w| {
        if with_proc {
            format!("{}|{}|{}", w.pid, w.proc_name, w.title)
        } else {
            format!("{}|{}|{}", w.pid, w.title, w.class_name)
        }
    }).collect();
    Ok(Json::Str(lines.join("\n")))
}

fn op_active_window() -> Result<Json, String> {
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd == 0 {
            let mut m = BTreeMap::new();
            m.insert("active".into(), Json::Bool(false));
            m.insert("engine".into(), Json::Str("rust-native".into()));
            return Ok(Json::Obj(m));
        }
        let len = GetWindowTextLengthW(hwnd);
        let mut tbuf = vec![0u16; (len + 2).max(4).min(1024) as usize];
        let copied = GetWindowTextW(hwnd, tbuf.as_mut_ptr(), tbuf.len() as i32);
        let title = if copied > 0 { String::from_utf16_lossy(&tbuf[..copied as usize]) } else { String::new() };
        let mut cbuf = [0u16; 256];
        let clen = GetClassNameW(hwnd, cbuf.as_mut_ptr(), cbuf.len() as i32);
        let class_name = if clen > 0 { String::from_utf16_lossy(&cbuf[..clen as usize]) } else { String::new() };
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        let proc_name = if pid > 0 { process_image_name(pid) } else { String::new() };
        let mut rc: RECT = zeroed();
        GetWindowRect(hwnd, &mut rc);
        let mut rect_obj = BTreeMap::new();
        rect_obj.insert("left".into(), Json::Num(rc.left as f64));
        rect_obj.insert("top".into(), Json::Num(rc.top as f64));
        rect_obj.insert("right".into(), Json::Num(rc.right as f64));
        rect_obj.insert("bottom".into(), Json::Num(rc.bottom as f64));
        rect_obj.insert("width".into(), Json::Num((rc.right - rc.left) as f64));
        rect_obj.insert("height".into(), Json::Num((rc.bottom - rc.top) as f64));
        let mut m = BTreeMap::new();
        m.insert("active".into(), Json::Bool(true));
        m.insert("pid".into(), Json::Num(pid as f64));
        m.insert("process".into(), Json::Str(proc_name));
        m.insert("title".into(), Json::Str(title));
        m.insert("className".into(), Json::Str(class_name));
        m.insert("rect".into(), Json::Obj(rect_obj));
        m.insert("engine".into(), Json::Str("rust-native".into()));
        Ok(Json::Obj(m))
    }
}

fn op_window_action(action: &str, title_q: &str, terminate_proc: bool) -> Result<Json, String> {
    let needle = title_q.to_lowercase();
    if needle.is_empty() { return Err("title is required.".into()); }
    let list = enumerate_visible_windows(false);
    let target = list.into_iter().find(|w| w.title.to_lowercase().contains(&needle));
    let Some(w) = target else { return Ok(Json::Str("Window not found".into())); };
    unsafe {
        if terminate_proc && action == "close" {
            if w.pid == GetCurrentProcessId() { return Err("Refused: cannot terminate own native worker".into()); }
            let h = OpenProcess(PROCESS_TERMINATE, 0, w.pid);
            if h == 0 { return Err("Failed to open process for termination.".into()); }
            let ok = TerminateProcess(h, 1);
            CloseHandle(h);
            return if ok != 0 { Ok(Json::Str("Closed".into())) } else { Err("TerminateProcess failed.".into()) };
        }
        match action {
            "focus" => {
                ShowWindowAsync(w.hwnd, SW_RESTORE);
                SetForegroundWindow(w.hwnd);
                Ok(Json::Str(format!("focused: {}", w.title)))
            }
            "minimize" => {
                ShowWindowAsync(w.hwnd, SW_MINIMIZE);
                Ok(Json::Str(format!("minimized: {}", w.title)))
            }
            "maximize" => {
                ShowWindowAsync(w.hwnd, SW_MAXIMIZE);
                Ok(Json::Str(format!("maximized: {}", w.title)))
            }
            "close" => {
                PostMessageW(w.hwnd, WM_CLOSE, 0, 0);
                Ok(Json::Str(format!("closed: {}", w.title)))
            }
            _ => Err("Unknown window action".into()),
        }
    }
}

fn op_process_list(name_filter: &str) -> Result<Json, String> {
    let needle = name_filter.to_ascii_lowercase();
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE || snap == 0 {
            return Err("CreateToolhelp32Snapshot failed.".into());
        }
        let mut pe: PROCESSENTRY32W = zeroed();
        pe.dwSize = size_of::<PROCESSENTRY32W>() as u32;
        let mut lines: Vec<String> = Vec::new();
        if Process32FirstW(snap, &mut pe) != 0 {
            loop {
                let exe = from_wide(&pe.szExeFile);
                if needle.is_empty() || exe.to_ascii_lowercase().contains(&needle) {
                    lines.push(format!("\"{}\",\"{}\",\"threads:{}\",\"ppid:{}\"", exe.replace('"', "\"\""), pe.th32ProcessID, pe.cntThreads, pe.th32ParentProcessID));
                }
                if Process32NextW(snap, &mut pe) == 0 { break; }
            }
        }
        CloseHandle(snap);
        Ok(Json::Str(lines.join("\n")))
    }
}

fn snapshot_pid_names() -> BTreeMap<u32, String> {
    let mut map = BTreeMap::new();
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE || snap == 0 {
            return map;
        }
        let mut pe: PROCESSENTRY32W = zeroed();
        pe.dwSize = size_of::<PROCESSENTRY32W>() as u32;
        if Process32FirstW(snap, &mut pe) != 0 {
            loop {
                let exe = from_wide(&pe.szExeFile);
                let name = if exe.len() > 4 && exe[exe.len() - 4..].eq_ignore_ascii_case(".exe") {
                    exe[..exe.len() - 4].to_string()
                } else {
                    exe
                };
                map.insert(pe.th32ProcessID, name);
                if Process32NextW(snap, &mut pe) == 0 { break; }
            }
        }
        CloseHandle(snap);
    }
    map
}

fn collect_tcp_listeners<T: Copy>(af: u32, row_size: usize) -> Vec<T> {
    let mut size: u32 = 0;
    unsafe {
        let st = GetExtendedTcpTable(null_mut(), &mut size, 1, af, TCP_TABLE_OWNER_PID_LISTENER, 0);
        if st != ERROR_INSUFFICIENT_BUFFER && st != 0 {
            return Vec::new();
        }
        if size < 4 {
            return Vec::new();
        }
        let mut buf = vec![0u8; size as usize + 64];
        let mut buf_size = buf.len() as u32;
        if GetExtendedTcpTable(buf.as_mut_ptr() as *mut c_void, &mut buf_size, 1, af, TCP_TABLE_OWNER_PID_LISTENER, 0) != 0 {
            return Vec::new();
        }
        let count = std::ptr::read_unaligned(buf.as_ptr() as *const u32) as usize;
        let max_rows = buf.len().saturating_sub(4) / row_size;
        let safe_count = count.min(max_rows);
        let mut out = Vec::with_capacity(safe_count);
        for i in 0..safe_count {
            let ptr = buf.as_ptr().add(4 + i * row_size) as *const T;
            out.push(std::ptr::read_unaligned(ptr));
        }
        out
    }
}

fn op_port_owners(port_filter: Option<i64>) -> Result<Json, String> {
    let filter = port_filter.and_then(|p| if p > 0 && p <= 65535 { Some(p as u16) } else { None });
    let procs = snapshot_pid_names();
    let mut rows: Vec<(u16, String, u32, String)> = Vec::new();

    for r in collect_tcp_listeners::<MIB_TCPROW_OWNER_PID>(AF_INET, size_of::<MIB_TCPROW_OWNER_PID>()) {
        let port = u16::from_be((r.dwLocalPort & 0xffff) as u16);
        if filter.map_or(false, |f| f != port) { continue; }
        let addr = std::net::Ipv4Addr::from(r.dwLocalAddr.to_ne_bytes()).to_string();
        let pname = procs.get(&r.dwOwningPid).cloned().unwrap_or_default();
        rows.push((port, addr, r.dwOwningPid, pname));
    }
    for r in collect_tcp_listeners::<MIB_TCP6ROW_OWNER_PID>(AF_INET6, size_of::<MIB_TCP6ROW_OWNER_PID>()) {
        let port = u16::from_be((r.dwLocalPort & 0xffff) as u16);
        if filter.map_or(false, |f| f != port) { continue; }
        let addr = std::net::Ipv6Addr::from(r.ucLocalAddr).to_string();
        let pname = procs.get(&r.dwOwningPid).cloned().unwrap_or_default();
        rows.push((port, addr, r.dwOwningPid, pname));
    }

    rows.sort_by(|a, b| a.0.cmp(&b.0).then(a.2.cmp(&b.2)).then(a.1.cmp(&b.1)));
    rows.dedup_by(|a, b| a.0 == b.0 && a.1 == b.1 && a.2 == b.2);

    if rows.is_empty() {
        return Ok(Json::Str("No listening TCP ports found.".into()));
    }
    let mut out = String::from("Port   Address                   PID      Process\n----   -------                   ---      -------\n");
    for (port, addr, pid, pname) in rows {
        out.push_str(&format!("{:<6} {:<25} {:<8} {}\n", port, addr, pid, pname));
    }
    Ok(Json::Str(out.trim_end().to_string()))
}

fn op_taskbar(action: &str) -> Result<Json, String> {
    if !matches!(action, "show" | "hide") {
        return Err("action must be show or hide.".into());
    }
    let cls = to_wide("Shell_TrayWnd");
    unsafe {
        let hwnd = FindWindowW(cls.as_ptr(), null());
        if hwnd == 0 {
            return Ok(Json::Str("Taskbar window handle not found".into()));
        }
        ShowWindow(hwnd, if action == "show" { SW_SHOW } else { SW_HIDE });
    }
    Ok(Json::Str(format!("Taskbar {}", action)))
}

fn op_screenshot(save_path: &str) -> Result<Json, String> {
    if save_path.is_empty() { return Err("output_path is required".into()); }
    unsafe {
        let mut x = GetSystemMetrics(SM_XVIRTUALSCREEN);
        let mut y = GetSystemMetrics(SM_YVIRTUALSCREEN);
        let mut w = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        let mut h = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        if w <= 0 || h <= 0 {
            x = 0;
            y = 0;
            w = GetSystemMetrics(SM_CXSCREEN);
            h = GetSystemMetrics(SM_CYSCREEN);
        }
        if w <= 0 || h <= 0 { return Err("No screen dimensions available.".into()); }

        let hdc_screen = GetDC(0);
        if hdc_screen == 0 { return Err("GetDC failed".into()); }
        let hdc_mem = CreateCompatibleDC(hdc_screen);
        let hbm = CreateCompatibleBitmap(hdc_screen, w, h);
        if hdc_mem == 0 || hbm == 0 {
            if hbm != 0 { DeleteObject(hbm); }
            if hdc_mem != 0 { DeleteDC(hdc_mem); }
            ReleaseDC(0, hdc_screen);
            return Err("Could not allocate screenshot bitmap.".into());
        }
        let old = SelectObject(hdc_mem, hbm);
        let mut blt_ok = BitBlt(hdc_mem, 0, 0, w, h, hdc_screen, x, y, SRCCOPY | CAPTUREBLT);
        if blt_ok == 0 {
            blt_ok = BitBlt(hdc_mem, 0, 0, w, h, hdc_screen, x, y, SRCCOPY);
        }
        SelectObject(hdc_mem, old);
        DeleteDC(hdc_mem);
        ReleaseDC(0, hdc_screen);
        if blt_ok == 0 {
            DeleteObject(hbm);
            return Err("BitBlt screen capture failed.".into());
        }

        let input = GdiplusStartupInput { GdiplusVersion: 1, DebugEventCallback: 0, SuppressBackgroundThread: 0, SuppressExternalCodecs: 0 };
        let mut gp_token: usize = 0;
        let st = GdiplusStartup(&mut gp_token, &input, null_mut());
        if st != 0 {
            DeleteObject(hbm);
            return Err(format!("GdiplusStartup failed with status {}", st));
        }

        let mut gp_bmp: *mut c_void = null_mut();
        let st_bmp = GdipCreateBitmapFromHBITMAP(hbm, 0, &mut gp_bmp);
        DeleteObject(hbm);
        if st_bmp != 0 || gp_bmp.is_null() {
            GdiplusShutdown(gp_token);
            return Err(format!("GdipCreateBitmapFromHBITMAP failed ({})", st_bmp));
        }

        let png_clsid = GUID {
            Data1: 0x557CF406,
            Data2: 0x1A04,
            Data3: 0x11D3,
            Data4: [0x9A, 0x73, 0x00, 0x00, 0xF8, 0x1E, 0xF3, 0x2E],
        };
        let wide_path = to_wide(save_path);
        let st_save = GdipSaveImageToFile(gp_bmp, wide_path.as_ptr(), &png_clsid, null());
        GdipDisposeImage(gp_bmp);
        GdiplusShutdown(gp_token);
        if st_save != 0 {
            return Err(format!("GdipSaveImageToFile failed ({})", st_save));
        }
        Ok(Json::Str(format!("Screenshot saved to {} ({}x{})", save_path, w, h)))
    }
}

// ================= Request Dispatch =================

fn handle_request(req: &Json) -> Json {
    let id = req.get("id").cloned().unwrap_or(Json::Null);
    let op = req.get("op").and_then(|v| v.as_str()).unwrap_or("");
    let args = req.get("args");
    let get_str = |k: &str| args.and_then(|a| a.get(k)).and_then(|v| v.as_str()).unwrap_or("");
    let get_i64 = |k: &str| args.and_then(|a| a.get(k)).and_then(|v| v.as_i64());

    let res: Result<Json, String> = match op {
        "ping" => {
            let mut m = BTreeMap::new();
            m.insert("pong".into(), Json::Bool(true));
            m.insert("pid".into(), Json::Num(unsafe { GetCurrentProcessId() } as f64));
            m.insert("elevated".into(), Json::Bool(is_process_elevated()));
            m.insert("uptime_ms".into(), Json::Num(unsafe { GetTickCount64() } as f64));
            Ok(Json::Obj(m))
        }
        "elevation_status" => Ok(elevation_info_json()),
        "elevation_info" => Ok(elevation_info_json()),
        "system_info" => op_system_info(),
        "display_info" => op_display_info(),
        "clipboard_read" => op_clipboard_read(),
        "clipboard_write" => op_clipboard_write(get_str("text")),
        "mouse" => {
            let action = get_str("action");
            let x = get_i64("x").unwrap_or(0) as i32;
            let y = get_i64("y").unwrap_or(0) as i32;
            let btn = { let b = get_str("button"); if b.is_empty() { "left" } else { b } };
            op_mouse(action, x, y, btn)
        }
        "keyboard" => op_keyboard(get_str("action"), get_str("text"), get_str("keys")),
        "window_list" => op_window_list(false),
        "app_list" => op_window_list(true),
        "active_window" => op_active_window(),
        "window_action" => op_window_action(get_str("action"), get_str("title"), false),
        "app_action" => op_window_action(get_str("action"), get_str("title"), true),
        "taskbar" => op_taskbar(get_str("action")),
        "process_list" => op_process_list(get_str("name")),
        "port_owners" => op_port_owners(get_i64("port")),
        "screenshot" => op_screenshot(get_str("path")),
        _ => Err(format!("Unknown native op '{}'", op)),
    };

    let mut resp = BTreeMap::new();
    resp.insert("id".into(), id);
    match res {
        Ok(data) => {
            resp.insert("ok".into(), Json::Bool(true));
            resp.insert("data".into(), data);
        }
        Err(e) => {
            resp.insert("ok".into(), Json::Bool(false));
            resp.insert("error".into(), Json::Str(e));
        }
    }
    let _ = args.and_then(|a| a.get("unused")).and_then(|v| v.as_bool());
    Json::Obj(resp)
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(|s| s.as_str()) == Some("--elevation-info") {
        println!("{}", elevation_info_json().to_json_string());
        return;
    }
    if args.first().map(|s| s.as_str()) == Some("--run-deelevated") {
        if args.len() < 2 {
            eprintln!("Usage: mcpilot-native.exe --run-deelevated <exe> [args...]");
            std::process::exit(2);
        }
        match run_deelevated(&args[1], &args[2..]) {
            Ok(code) => std::process::exit(code),
            Err(e) => {
                eprintln!("mcpilot-native --run-deelevated error: {}", e);
                std::process::exit(1);
            }
        }
    }

    unsafe { SetProcessDPIAware(); }
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());
    for line_res in stdin.lock().lines() {
        let Ok(line) = line_res else { break };
        let trimmed = line.trim();
        if trimmed.is_empty() { continue; }
        let resp = match parse_json(trimmed) {
            Ok(val) => handle_request(&val),
            Err(e) => {
                let mut m = BTreeMap::new();
                m.insert("id".into(), Json::Null);
                m.insert("ok".into(), Json::Bool(false));
                m.insert("error".into(), Json::Str(format!("Invalid JSON: {}", e)));
                Json::Obj(m)
            }
        };
        let s = resp.to_json_string();
        if out.write_all(s.as_bytes()).is_err() || out.write_all(b"\n").is_err() || out.flush().is_err() {
            break;
        }
    }
}
