from __future__ import annotations

import http.server
import json
import os
import socketserver
import subprocess
import sys
import threading
import uuid
import ctypes
from ctypes import wintypes

# Win32 Constants for process management
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000

class IO_COUNTERS(ctypes.Structure):
    _fields_ = [
        ("ReadOperationCount", ctypes.c_uint64),
        ("WriteOperationCount", ctypes.c_uint64),
        ("OtherOperationCount", ctypes.c_uint64),
        ("ReadTransferCount", ctypes.c_uint64),
        ("WriteTransferCount", ctypes.c_uint64),
        ("OtherTransferCount", ctypes.c_uint64),
    ]

class JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", wintypes.LARGE_INTEGER),
        ("PerJobUserTimeLimit", wintypes.LARGE_INTEGER),
        ("LimitFlags", wintypes.DWORD),
        ("MinimumWorkingSetSize", ctypes.c_size_t),
        ("MaximumWorkingSetSize", ctypes.c_size_t),
        ("ActiveProcessLimit", wintypes.DWORD),
        ("Affinity", ctypes.c_size_t),
        ("PriorityClass", wintypes.DWORD),
        ("SchedulingClass", wintypes.DWORD),
    ]

class JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("BasicLimitInformation", JOBOBJECT_BASIC_LIMIT_INFORMATION),
        ("IoInfo", IO_COUNTERS),
        ("ProcessMemoryLimit", ctypes.c_size_t),
        ("JobMemoryLimit", ctypes.c_size_t),
        ("PeakProcessMemoryUsed", ctypes.c_size_t),
        ("PeakJobMemoryUsed", ctypes.c_size_t),
    ]

_job_handle = None

def setup_job_object():
    global _job_handle
    if sys.platform != 'win32':
        return
    try:
        kernel32 = ctypes.windll.kernel32
        _job_handle = kernel32.CreateJobObjectW(None, None)
        if not _job_handle:
            return
        
        info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        
        res = kernel32.SetInformationJobObject(
            _job_handle,
            9, # JobObjectExtendedLimitInformation
            ctypes.byref(info),
            ctypes.sizeof(info)
        )
    except Exception as e:
        print(f"[Bridge] Warning: Failed to create Win32 Job Object: {e}")

def add_process_to_job(proc_handle):
    global _job_handle
    if sys.platform != 'win32' or not _job_handle:
        return
    try:
        kernel32 = ctypes.windll.kernel32
        kernel32.AssignProcessToJobObject(_job_handle, int(proc_handle))
    except Exception as e:
        print(f"[Bridge] Warning: Failed to assign process to Job Object: {e}")

# Initialize Job Object globally
setup_job_object()

PORT = 8082
ENGINE_DIR = os.path.dirname(os.path.abspath(__file__))
MCPILOT_PATH = os.path.join(ENGINE_DIR, "mcpilot.cjs")
local_node = os.path.join(ENGINE_DIR, "node.exe")

sessions = {}
sessions_lock = threading.Lock()

default_session = None
default_session_lock = threading.Lock()

def read_stdout_thread(session):
    p = session["process"]
    try:
        while p.poll() is None:
            line = p.stdout.readline()
            if not line:
                break
            trimmed = line.strip()
            if trimmed:
                try:
                    msg = json.loads(trimmed)
                    msg_id = msg.get("id")
                    if msg_id is not None:
                        with session["lock"]:
                            if msg_id in session["pending_requests"]:
                                session["responses"][msg_id] = trimmed
                                session["pending_requests"][msg_id].set()
                                continue
                except Exception:
                    pass
                
                # Otherwise stream to SSE handler if one is registered
                handler = session["sse_handler"]
                if handler:
                    try:
                        handler.wfile.write(f"event: message\ndata: {trimmed}\n\n".encode("utf-8"))
                        handler.wfile.flush()
                    except Exception:
                        pass
    except Exception:
        pass

def get_or_create_session(session_id=None):
    global default_session
    if not session_id:
        with default_session_lock:
            if not default_session or default_session["process"].poll() is not None:
                node_cmd = local_node if os.path.exists(local_node) else "node"
                child = subprocess.Popen(
                    [node_cmd, MCPILOT_PATH],
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    text=True,
                    bufsize=1,
                    cwd=ENGINE_DIR
                )
                add_process_to_job(child._handle)
                
                session = {
                    "process": child,
                    "pending_requests": {},
                    "responses": {},
                    "sse_handler": None,
                    "lock": threading.Lock()
                }
                
                threading.Thread(target=read_stdout_thread, args=(session,), daemon=True).start()
                default_session = session
            return default_session
    else:
        with sessions_lock:
            session = sessions.get(session_id)
            if not session or session["process"].poll() is not None:
                node_cmd = local_node if os.path.exists(local_node) else "node"
                child = subprocess.Popen(
                    [node_cmd, MCPILOT_PATH],
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    text=True,
                    bufsize=1,
                    cwd=ENGINE_DIR
                )
                add_process_to_job(child._handle)
                
                session = {
                    "process": child,
                    "pending_requests": {},
                    "responses": {},
                    "sse_handler": None,
                    "lock": threading.Lock()
                }
                threading.Thread(target=read_stdout_thread, args=(session,), daemon=True).start()
                sessions[session_id] = session
            return session

class ThreadedHTTPServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
    allow_reuse_address = True

class McpSseBridgeHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        # Suppress logging to stdout to keep console clean
        pass

    def end_headers(self):
        origin = self.headers.get("Origin")
        if origin and (origin.startswith("http://127.0.0.1") or origin.startswith("http://localhost") or origin.startswith("http://[::1]")):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Access-Control-Allow-Credentials", "true")
        else:
            # SECURITY FIX: Removed wildcard CORS — only localhost origins allowed
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        
        req_headers = self.headers.get("Access-Control-Request-Headers")
        if req_headers:
            self.send_header("Access-Control-Allow-Headers", req_headers)
        else:
            self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization, X-API-Key, *")
            
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        super().end_headers()

    def do_OPTIONS(self):
        self.send_response(204)
        self.end_headers()

    def do_GET(self):
        if self.path.startswith("/sse") or self.path.startswith("/mcp"):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "keep-alive")
            self.end_headers()

            session_id = str(uuid.uuid4())
            print(f"[Bridge] New SSE client connection. Session ID: {session_id}")

            session = get_or_create_session(session_id)
            session["sse_handler"] = self

            # Send the endpoint target to the client so it knows where to send POST messages
            message_url = f"/message?sessionId={session_id}"
            
            self.wfile.write(f"event: endpoint\ndata: {message_url}\n\n".encode("utf-8"))
            self.wfile.flush()

            # Keep connection open until closed by client
            try:
                while session_id in sessions:
                    threading.Event().wait(1.0)
            except (ConnectionResetError, ConnectionAbortedError):
                pass
            finally:
                print(f"[Bridge] SSE Client closed connection for session {session_id}")
                session["sse_handler"] = None
                with sessions_lock:
                    if session_id in sessions:
                        del sessions[session_id]
                try:
                    session["process"].terminate()
                except Exception:
                    pass

        else:
            self.send_response(404)
            self.end_headers()

    def do_POST(self):
        # Extract session ID from query string if available
        import urllib.parse as urlparse
        parsed = urlparse.urlparse(self.path)
        query = urlparse.parse_qs(parsed.query)
        session_ids = query.get("sessionId")
        
        session_id = session_ids[0] if session_ids else None
        session = get_or_create_session(session_id)

        content_length_header = self.headers.get("Content-Length")
        content_length = int(content_length_header) if content_length_header else 0
        post_data = self.rfile.read(content_length).decode("utf-8") if content_length > 0 else ""

        if not post_data:
            self.send_response(400)
            self.end_headers()
            self.wfile.write(b"Empty request body.")
            return

        try:
            msg = json.loads(post_data)
        except Exception as e:
            self.send_response(400)
            self.end_headers()
            self.wfile.write(f"Invalid JSON: {e}".encode("utf-8"))
            return

        # Determine if we should handle this as Streamable HTTP (return response in body)
        is_streamable_http = (not self.path.startswith("/message"))
        msg_id = msg.get("id")

        if is_streamable_http and msg_id is not None:
            # Streamable HTTP: wait for response and write to POST body
            event = threading.Event()
            with session["lock"]:
                session["pending_requests"][msg_id] = event

            try:
                session["process"].stdin.write(post_data + "\n")
                session["process"].stdin.flush()
            except Exception as exc:
                self.send_response(500)
                self.end_headers()
                self.wfile.write(str(exc).encode("utf-8"))
                return

            if event.wait(timeout=15.0):
                with session["lock"]:
                    response_data = session["responses"].pop(msg_id, None)
                    session["pending_requests"].pop(msg_id, None)

                if response_data:
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(response_data.encode("utf-8"))
                    return

            self.send_response(504)
            self.end_headers()
            self.wfile.write(b"Gateway Timeout: MCP server did not respond in time.")
        else:
            # Standard SSE: return OK immediately, response streamed via GET
            try:
                session["process"].stdin.write(post_data + "\n")
                session["process"].stdin.flush()
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"OK")
            except Exception as exc:
                self.send_response(500)
                self.end_headers()
                self.wfile.write(str(exc).encode("utf-8"))

if __name__ == "__main__":
    if not os.path.exists(MCPILOT_PATH):
        print(f"[CRITICAL ERROR] MCP server (mcpilot.cjs) not found at: {MCPILOT_PATH}")
        sys.exit(1)
    if not os.path.exists(local_node):
        print(f"[CRITICAL ERROR] Node.js runtime not found at: {local_node}")
        sys.exit(1)

    print(f"[Bridge] Starting MCP SSE Bridge on port {PORT}...")
    server = ThreadedHTTPServer(("127.0.0.1", PORT), McpSseBridgeHandler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        print("[Bridge] Closed.")
