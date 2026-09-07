# ??? Kushal's Core Utilities & Tooling Suite

> **Central repository of modular security tools, biometric engines, UI/UX design components, and automation copilots.**

[![Status: Active](https://img.shields.io/badge/Status-Maintained-brightgreen.svg)]()
[![Platform: Cross-Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20Linux-blue.svg)]()
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

---

## ?? Modules & Architecture

| Module | Description | Key Technologies |
| :--- | :--- | :--- |
| **~ASRD~** | Automated System Recovery & Diagnostics toolset for rapid triage, hardware recovery, and system health checks. | PowerShell, Python, WMI |
| **~Defender~** | Security auditing, endpoint protection policies, and hardening utilities. | Win32 API, eBPF, YARA |
| **~FaceRecog-Engine~** | Deep-learning biometric face recognition pipeline with 13-layer passive anti-spoofing (RetinaFace + AdaFace). | Python, OpenCV, ONNX Runtime |
| **~Frontend-uiux-skill~** | Design tokens, animations, high-fidelity UI presets, and design intelligence skills. | CSS3, TypeScript, Tailwind |
| **~MCPilot~** | Desktop automation runner and Model Context Protocol (MCP) daemon with task scheduling. | VBScript, Python, Node.js |
| **~PortableKairos~** | Self-contained, portable packaging and runtime environment for the KAIROS voice assistant. | Electron, Python, Piper ONNX |

---

## ?? Usage & Integration

Each utility is designed as an independent submodule. Refer to the individual module folders for detailed setup and execution instructions.

`ash
# Clone the utilities suite
git clone https://github.com/onlykushalll/Utils.git
cd Utils

# Access any standalone tool
cd ~FaceRecog-Engine~
pip install -r requirements.txt
`

---

## ?? Author
Maintained by **[@onlykushalll](https://github.com/onlykushalll)**.
