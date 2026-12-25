# Kushal's Core Utilities & Tooling Suite

> **Central repository of modular security tools, biometric engines, UI/UX design skills, and portable AI tooling.**

[![Status: Active](https://img.shields.io/badge/Status-Maintained-brightgreen.svg)]()
[![Platform: Cross-Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20Linux-blue.svg)]()

---

## Modules & Architecture

| Module | Description | Key Technologies |
| :--- | :--- | :--- |
| **`~ASRD~`** | Lightweight Windows desktop utility daemon with foreground-window detection and automated UI recovery. | Python, Win32 API (`ctypes`), Pillow, PowerShell |
| **`~Defender~`** | Endpoint protection and security auditing suite with eBPF sensors, YARA rules, forensic logging, and anomaly detection. | C, eBPF, YARA, Python, Shell |
| **`~FaceRecog-Engine~`** | Deep-learning biometric face recognition pipeline with passive anti-spoofing, depth liveness, and enrollment utilities. | Python, OpenCV, MediaPipe, InsightFace, ONNX Runtime |
| **`~Frontend-uiux-skill~`** | Reusable frontend/UI-UX design intelligence skill, reference guides, evaluation specs, and token extraction scripts. | Markdown, Python, HTML, JSON |
| **`~PortableKairos~`** | Self-contained, portable Windows runtime and launcher for local LLM inference (`llama.cpp`) with an MCP SSE bridge. | Batch, Python, `llama.cpp`, Node.js |

---

## Usage & Integration

Each utility lives in its own standalone directory. Check the module's own `README.md` for detailed setup instructions.

```bash
# Clone the utilities suite
git clone https://github.com/onlykushalll/Utils.git
cd Utils

# Example: set up the Face Recognition Engine
cd "~FaceRecog-Engine~"
pip install -r requirements.txt
```

> **Note:** `~PortableKairos~` bundles portable Windows runtimes (`llama.cpp`, embedded Python, and `node.exe`, ~116 MB total) so it can run directly from a USB drive. `node.exe` exceeds GitHub's 50 MB recommended file-size warning; moving those binaries to GitHub Releases or Git LFS is recommended for a lighter clone.

---

## Author

Maintained by **[@onlykushalll](https://github.com/onlykushalll)**.
