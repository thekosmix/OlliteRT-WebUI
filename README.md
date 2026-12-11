# OlliteRT-WebUI

A lightweight, **zero-dependency** local WebUI and **MCP (Model Context Protocol)** client built for **[OlliteRT](https://github.com/NightMean/OlliteRT)** (Android on-device LiteRT-LM server), and compatible with **Ollama**, **`llama.cpp` server**, **LM Studio**, and any OpenAI-compatible inference API.

Clone and run in seconds with **Python 3 standard library only** — no Docker, no `pip install`, and no `npm install`.

---

## Features

- **Zero Dependencies:** Pure Python 3.9+ stdlib server (`server.py`) + single-file HTML/CSS/JS frontend (`index.html`).
- **Built-in Same-Origin Streaming Proxy:** Streams SSE responses chunk-by-chunk through `127.0.0.1` so browsers never hit CORS or Private Network Access blocks when talking to a phone on your LAN.
- **Native MCP Server Support (`stdio` + Streamable-HTTP):**
  - Connect **local `stdio` MCP servers** (Claude Desktop `mcpServers` JSON compatible — e.g. filesystem, git, sqlite, custom scripts) and **remote Streamable-HTTP MCP servers**.
  - **Safe by default:** Asks for explicit **Approve & Run / Deny** confirmation before every tool call, with an optional per-server **Auto-Approve** toggle and configurable max tool-call rounds.
  - **Per-tool checkboxes:** Disable unused tools on an MCP server to save precious KV-cache tokens on mobile/edge models (4K–8K context).
- **Multi-Endpoint Profiles + Auto Model Discovery:** Switch seamlessly between OlliteRT (Android), Ollama, `llama.cpp`, and LM Studio with automatic `/v1/models` discovery.
- **Ollama / `llama.cpp`-Style Controls:**
  - Temperature, Top-P, Top-K, Max Tokens, Repeat Penalty, Seed, Stop Sequences, **JSON Mode** (`response_format: {"type": "json_object"}`), and reusable **System Prompt Presets**.
  - Collapsible **Thinking / Reasoning** blocks (`<think>` and `reasoning_content` for Gemma 4 Thinking / DeepSeek-R1).
  - **Message power actions:** Edit & Resend, Regenerate, Copy Markdown, Delete turn, and Export `.md`.
- **Live OlliteRT Telemetry:** Automatically polls `/health?metrics=true` to display GPU/CPU accelerator, MTP (Speculative Decoding) status, live & peak decode **tok/s**, and context utilization `%`.

---

## Quick Start

### Requirements
- **Python 3.9+** (standard library only — no packages to install)
- Any running OpenAI-compatible LLM server on your machine or LAN (e.g., **OlliteRT** on Android, **Ollama**, **`llama.cpp`**, or **LM Studio**)

### 1. Clone the repository
```bash
git clone https://github.com/<your-username>/OlliteRT-WebUI.git
cd OlliteRT-WebUI
```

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

### 3. Open in your browser
Navigate to **`http://127.0.0.1:8080`**.

---

## Connecting Your LLM Server

Click **⚙ Endpoints** in the top bar and either pick a quick template or enter your server URL:

| Backend | Example Base URL | Notes |
| :--- | :--- | :--- |
| **OlliteRT (Android)** | `http://<phone-lan-ip>:8000` | Enter your OlliteRT Bearer Token if auth is enabled. Live GPU/MTP/TPS metrics appear automatically. |
| **Ollama** | `http://localhost:11434` | Leave Bearer Token blank; models auto-populate from `/v1/models`. |
| **`llama.cpp` server** | `http://localhost:8080` | Run `OlliteRT-WebUI` on another port (e.g. `./start.sh 8085`). |
| **LM Studio** | `http://localhost:1234` | Enable LM Studio's Local Server first. |

### Optional `.env` Configuration
Copy `.env.example` to `.env` (gitignored) to set default host, port, upstream URL, or a server-side API key so you don't have to store keys in browser `localStorage`:

```bash
cp .env.example .env
```

---

## Setting Up MCP Servers

Click **MCP** in the top bar to add or import MCP servers. Configurations are saved locally to **`mcp.json`** (which is gitignored so your paths and tokens are never committed).

### Option A: Add via UI Form
1. Click **MCP** → **Add Server**.
2. Choose **Local `stdio`** (command, args, optional env JSON) or **Remote Streamable-HTTP** (URL, optional headers JSON).
3. Click **Connect & Save Server** — `server.py` immediately performs the MCP `initialize` + `tools/list` handshake and displays discovered tools.

### Option B: Import Claude Desktop JSON
Click **MCP → Import JSON** and paste any standard `mcpServers` block (see [`mcp.example.json`](mcp.example.json)):

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]
    }
  }
}
```

### Tool Approval & Mobile Context Tips
- By default, every tool call pauses and shows an inline **Tool Call Card** with **Approve & Run** and **Deny** buttons.
- Enable **Auto-Approve** on trusted read-only servers to let the model chain tool calls automatically (up to **Max MCP Tool Rounds** in the **Sliders** drawer).
- For smaller on-device models (like **Gemma 4 E2B / E4B** on 4K–8K context), expand a server's **Tools** dropdown in the MCP modal and uncheck tools you don't need so tool schemas don't consume unnecessary context tokens.

---

## Architecture

```text
Browser (index.html)
   │  same-origin http://127.0.0.1:8080
   ▼
server.py (Python 3 stdlib)
   ├── /api/proxy/*  ──▶ OlliteRT / Ollama / llama.cpp / LM Studio (streaming SSE)
   └── /api/mcp/*    ──▶ Local stdio MCP subprocesses & Remote Streamable-HTTP MCP servers
```

- **Chats, profiles, and sampling parameters** stay in your browser's `localStorage`.
- **MCP server definitions** stay locally in gitignored `mcp.json`.

---

## Security Notes

- `server.py` binds to **`127.0.0.1`** by default. **Do not expose it on `0.0.0.0` on untrusted networks**, especially if you have local `stdio` MCP servers enabled.
- Never commit `.env` or `mcp.json` (both are listed in `.gitignore`).

---

## License

[MIT](LICENSE)
