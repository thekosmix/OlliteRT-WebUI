# OlliteRT-WebUI

[![CI](https://github.com/thekosmix/OlliteRT-WebUI/actions/workflows/ci.yml/badge.svg)](https://github.com/thekosmix/OlliteRT-WebUI/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/thekosmix/OlliteRT-WebUI)](https://github.com/thekosmix/OlliteRT-WebUI/releases)
[![Python 3.9+ Stdlib](https://img.shields.io/badge/Python-3.9%2B%20stdlib%20only-3776AB?logo=python&logoColor=white)](server.py)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A lightweight, **zero-dependency** local WebUI and **MCP (Model Context Protocol)** client built for **[OlliteRT](https://github.com/NightMean/OlliteRT)** (Android on-device LiteRT-LM server), and compatible with **Ollama**, **`llama.cpp` server**, **LM Studio**, and any OpenAI-compatible inference API.

Pair it with **[Pocket Runner](https://github.com/thekosmix/pocket-runner)** (Android sandboxed multi-language code runner & MCP server) for an end-to-end phone + laptop local AI workstation — and optionally add **[go-local-mcp](https://github.com/thekosmix/go-local-mcp)** for sandboxed desktop document reading.

Clone and run in seconds with **Python 3 standard library only** — no Docker, no `pip install`, no `npm install`, and no bundler.

---

## Features

- **Zero Dependencies & Clean ES Modules:** Pure Python 3.9+ stdlib server (`server.py`) + modular zero-build HTML/CSS/ES-module frontend (`index.html`, `static/css/`, `static/js/`).
- **Guided First-Run Onboarding & 1-Paste Pocket Runner Pairing:**
  - Test and save your LLM endpoint (OlliteRT, Ollama, `llama.cpp`, or LM Studio) directly from the welcome card.
  - Pair **[Pocket Runner](https://github.com/thekosmix/pocket-runner)** in one step by pasting either its phone URL (`http://192.168.x.x:8090`) or its copied MCP JSON snippet.
- **Built-in Same-Origin Streaming Proxy:** Streams SSE responses chunk-by-chunk through `127.0.0.1` with transient disconnect retry handling so browsers never hit CORS or Private Network Access blocks when talking to a phone on your LAN.
- **Native MCP Server Support (`stdio` + Streamable-HTTP):**
  - Connect **local `stdio` MCP servers** (Claude Desktop `mcpServers` JSON compatible) and **remote Streamable-HTTP MCP servers** (such as Pocket Runner or `go-local-mcp`).
  - **Safe by default:** Asks for explicit **Approve & Run / Deny** confirmation before every tool call, with an optional per-server **Auto-Approve** toggle and configurable max tool-call rounds.
  - **Per-tool checkboxes & Small-Model Tool Resilience:** Disable unused tools to preserve KV-cache on 4K–8K edge models, with built-in Gemma 4 FC parse-error salvage, URL grounding repair, and failed-round compaction.
- **Rich Rendering & Controls:**
  - Zero-dependency inline & display **LaTeX math** rendering, syntax-highlighted code cards with accessible copy buttons, and collapsible **Thinking / Reasoning** blocks (`<think>` and Gemma 4 `<|channel>thought`).
  - Temperature, Top-P, Top-K, Max Tokens, Repeat Penalty, Seed, Stop Sequences, **JSON Mode**, System Prompt Presets, Edit & Resend, Regenerate, Export `.md`, and live **Stream Diagnostics**.
- **Live OlliteRT Telemetry:** Polls `/health?metrics=true` to display GPU/CPU accelerator, MTP (Speculative Decoding) status, live & peak decode **tok/s**, and context utilization `%`.

---

## Quick Start

### Requirements
- **Python 3.9+** (standard library only — no packages to install)
- Any running OpenAI-compatible LLM server on your machine or LAN (e.g., **OlliteRT** on Android, **Ollama**, **`llama.cpp`**, or **LM Studio**)

### 1. Clone or Download
```bash
git clone https://github.com/thekosmix/OlliteRT-WebUI.git
cd OlliteRT-WebUI
```
*(Or download a release zip/tarball from [GitHub Releases](https://github.com/thekosmix/OlliteRT-WebUI/releases).)*

### 2. Start the WebUI

**Linux / macOS:**
```bash
./start.sh
```
*(Optional custom port or pre-filled server URL: `./start.sh 8085` or `./start.sh --port 8085 --upstream http://192.168.1.50:8000`)*

**Windows:**
```bat
start.bat
```

**Or directly with Python:**
```bash
python3 server.py --host 127.0.0.1 --port 8080
```

### 3. Open in Your Browser
Navigate to **`http://127.0.0.1:8080`** and follow the **Guided Welcome Card** to test your LLM endpoint and optionally pair Pocket Runner.

---

## Ecosystem Architecture

```mermaid
flowchart LR
    Browser["Browser (index.html + static/js ES Modules)"] -->|"same-origin 127.0.0.1:8080"| Server["server.py (Python 3 stdlib)"]
    Server -->|"/api/proxy/* (SSE)"| LLM["OlliteRT (Android) / Ollama / llama.cpp / LM Studio"]
    Server -->|"/api/mcp/* (Streamable-HTTP)"| PR["Pocket Runner (Android APK)\nSandboxed Code (8 langs + WASM) & Web Tools"]
    Server -.->|"/api/mcp/* (Optional)"| GoMCP["go-local-mcp (Desktop)\nSandboxed Local Document Reader"]
    Server -.->|"/api/mcp/* (stdio)"| Stdio["Local stdio MCP Servers"]
```

---

## Connecting Your LLM Server

Use the **Guided Welcome Card** on first launch or click **⚙ Endpoints** in the top bar:

| Backend | Example Base URL | Notes |
| :--- | :--- | :--- |
| **OlliteRT (Android)** | `http://<phone-lan-ip>:8000` | Enter your OlliteRT Bearer Token if auth is enabled. Live GPU/MTP/TPS metrics appear automatically. |
| **Ollama** | `http://localhost:11434` | Leave Bearer Token blank; models auto-populate from `/v1/models`. |
| **`llama.cpp` server** | `http://localhost:8080` | Run `OlliteRT-WebUI` on another port (e.g. `./start.sh 8085`). |
| **LM Studio** | `http://localhost:1234` | Enable LM Studio's Local Server first. |

### Optional `.env` Configuration
Copy `.env.example` to `.env` (gitignored) to set default host, port, upstream URL, or a server-side API key so keys stay out of browser `localStorage`:
```bash
cp .env.example .env
```

---

## Setting Up MCP Servers (Pocket Runner & More)

Configurations are saved locally to **`mcp.json`** (gitignored so your paths and tokens are never committed).

### Fast Path: Pair Pocket Runner in 1 Paste
1. Open **[Pocket Runner](https://github.com/thekosmix/pocket-runner)** on your Android phone and tap **Copy OlliteRT-WebUI MCP JSON** (or note `http://<phone-ip>:8090` and your Bearer token).
2. Paste it into the **Pair Pocket Runner** onboarding card in `OlliteRT-WebUI` and click **Test & Connect**.

### Standard Path: Any `stdio` or Streamable-HTTP MCP Server
Click **MCP → Add Server** or **MCP → Import JSON** (Claude Desktop `mcpServers` format; see [`mcp.example.json`](mcp.example.json)).

---

## Project Layout & Running Tests

```text
OlliteRT-WebUI/
├── server.py                  # Python 3 stdlib HTTP server, SSE proxy, & MCP manager
├── index.html                 # Lean semantic HTML shell
├── static/
│   ├── css/styles.css         # Theme, layout, tool cards, LaTeX, onboarding styles
│   └── js/
│       ├── app.js             # Main UI wiring, SSE streaming, MCP turn orchestration
│       ├── onboarding.js      # Guided setup card & 1-paste Pocket Runner pairing parser
│       ├── markdown.js        # Markdown renderer, URL repair, thinking/control-token parser
│       ├── latex.js           # Zero-dependency inline & display LaTeX renderer
│       ├── tool_salvage.js    # Gemma 4 FC salvage, JSON repair, failed-round compaction
│       └── utils.js           # Pure shared helpers
└── tests/
    ├── test_server.py         # Python unittest suite (static traversal, proxy SSE/retries, MCP)
    └── frontend.test.mjs      # Zero-dep Node built-in ES module test suite
```

Run all tests locally (zero dependencies to install):
```bash
# Python backend tests
python3 -m unittest discover -s tests -v

# Frontend ES module tests (Node 22+)
node --test tests/frontend.test.mjs
```

---

## Security Notes

- `server.py` binds to **`127.0.0.1`** by default. **Do not expose it on `0.0.0.0` on untrusted networks**, especially with local `stdio` MCP servers enabled.
- `/static/*` resolves strictly inside `./static` and blocks path traversal (`..`).
- Never commit `.env` or `mcp.json` (both are listed in `.gitignore`).

---

## License

[MIT](LICENSE)
