#!/usr/bin/env python3
"""
OlliteRT-WebUI Server
Zero-dependency Python 3 stdlib local web server providing:
  1. Static frontend hosting (index.html)
  2. Same-origin streaming SSE proxy for OlliteRT, Ollama, llama.cpp, LM Studio,
     and any OpenAI-compatible HTTP inference server
  3. Local stdio + Remote Streamable-HTTP MCP (Model Context Protocol) bridge
"""

from __future__ import annotations

import argparse
import atexit
import http.client
import http.server
import json
import os
import re
import subprocess
import sys
import threading
import time
import urllib.parse
from pathlib import Path
from typing import Any

VERSION = "1.0.0"
BASE_DIR = Path(__file__).resolve().parent


def load_dotenv(path: Path) -> None:
    """Load simple KEY=VALUE pairs from a local .env file without overriding os.environ."""
    if not path.is_file():
        return
    try:
        for raw in path.read_text(encoding="utf-8").splitlines():
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, val = line.split("=", 1)
            key = key.strip()
            val = val.strip().strip('"').strip("'")
            if key and key not in os.environ:
                os.environ[key] = val
    except OSError:
        pass


# ---------------------------------------------------------------------------
# MCP Clients (Pure Python stdlib JSON-RPC 2.0)
# ---------------------------------------------------------------------------


class McpError(Exception):
    pass


class StdioMcpClient:
    """Manages a single local stdio MCP subprocess using JSON-RPC 2.0."""

    def __init__(self, name: str, config: dict[str, Any]):
        self.name = name
        self.config = config
        self.proc: subprocess.Popen[bytes] | None = None
        self.lock = threading.Lock()
        self._req_id = 0
        self._stderr_tail: list[str] = []
        self._stderr_thread: threading.Thread | None = None
        self.tools: list[dict[str, Any]] = []
        self.status = "disconnected"
        self.error: str | None = None

    def _next_id(self) -> int:
        self._req_id += 1
        return self._req_id

    def _drain_stderr(self, stream) -> None:
        try:
            for raw in iter(stream.readline, b""):
                line = raw.decode("utf-8", errors="replace").rstrip()
                if line:
                    self._stderr_tail.append(line)
                    if len(self._stderr_tail) > 25:
                        self._stderr_tail.pop(0)
        except Exception:
            pass

    def _write_message(self, payload: dict[str, Any]) -> None:
        if not self.proc or not self.proc.stdin or self.proc.poll() is not None:
            raise McpError(f"MCP server '{self.name}' process is not running")
        data = (json.dumps(payload, separators=(",", ":")) + "\n").encode("utf-8")
        self.proc.stdin.write(data)
        self.proc.stdin.flush()

    def _read_json_message(self, timeout: float = 25.0) -> dict[str, Any]:
        """Read one JSON-RPC message from stdout (newline-delimited or Content-Length framed)."""
        if not self.proc or not self.proc.stdout:
            raise McpError(f"MCP server '{self.name}' stdout unavailable")

        result_box: list[Any] = []
        err_box: list[Exception] = []

        def reader() -> None:
            stdout = self.proc.stdout  # type: ignore[union-attr]
            try:
                while True:
                    line = stdout.readline()
                    if not line:
                        stderr_hint = " | ".join(self._stderr_tail[-5:])
                        raise McpError(
                            f"EOF from MCP server '{self.name}'"
                            + (f" (stderr: {stderr_hint})" if stderr_hint else "")
                        )
                    stripped = line.strip()
                    if not stripped:
                        continue
                    # Support Content-Length framed servers (LSP-style)
                    if stripped.lower().startswith(b"content-length:"):
                        try:
                            length = int(stripped.split(b":", 1)[1].strip())
                        except ValueError:
                            continue
                        while True:
                            hdr = stdout.readline()
                            if not hdr or hdr in (b"\r\n", b"\n"):
                                break
                        body = stdout.read(length)
                        result_box.append(json.loads(body.decode("utf-8", errors="replace")))
                        return
                    # Standard MCP newline-delimited JSON-RPC
                    try:
                        msg = json.loads(stripped.decode("utf-8", errors="replace"))
                        if isinstance(msg, dict):
                            result_box.append(msg)
                            return
                    except json.JSONDecodeError:
                        # Ignore noisy non-JSON startup banners on stdout
                        continue
            except Exception as exc:
                err_box.append(exc)

        t = threading.Thread(target=reader, daemon=True)
        t.start()
        t.join(timeout=timeout)
        if t.is_alive():
            raise McpError(f"Timed out waiting for response from '{self.name}' ({timeout:.0f}s)")
        if err_box:
            raise err_box[0]
        if not result_box:
            raise McpError(f"No response from '{self.name}'")
        return result_box[0]

    def _rpc(self, method: str, params: dict[str, Any] | None = None, timeout: float = 25.0) -> Any:
        req_id = self._next_id()
        req: dict[str, Any] = {"jsonrpc": "2.0", "id": req_id, "method": method}
        if params is not None:
            req["params"] = params
        self._write_message(req)

        deadline = time.monotonic() + timeout
        while True:
            remaining = max(0.5, deadline - time.monotonic())
            msg = self._read_json_message(timeout=remaining)
            # Ignore notifications/requests without matching id
            if msg.get("id") != req_id:
                continue
            if "error" in msg and msg["error"] is not None:
                err = msg["error"]
                raise McpError(f"MCP error {err.get('code')}: {err.get('message')}")
            return msg.get("result")

    def connect(self) -> list[dict[str, Any]]:
        with self.lock:
            self._close_unlocked()
            command = self.config.get("command")
            args = self.config.get("args") or []
            env_overrides = self.config.get("env") or {}
            cwd = self.config.get("cwd") or None

            if not command or not isinstance(command, str):
                self.status = "error"
                self.error = "Missing 'command' for stdio MCP server"
                raise McpError(self.error)

            env = os.environ.copy()
            for k, v in env_overrides.items():
                env[str(k)] = str(v)

            try:
                self._stderr_tail.clear()
                self.proc = subprocess.Popen(
                    [command, *[str(a) for a in args]],
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    env=env,
                    cwd=cwd,
                )
                self._stderr_thread = threading.Thread(
                    target=self._drain_stderr, args=(self.proc.stderr,), daemon=True
                )
                self._stderr_thread.start()

                self._rpc(
                    "initialize",
                    {
                        "protocolVersion": "2024-11-05",
                        "capabilities": {},
                        "clientInfo": {"name": "OlliteRT-WebUI", "version": VERSION},
                    },
                    timeout=30.0,
                )
                self._write_message({"jsonrpc": "2.0", "method": "notifications/initialized"})

                tools_res = self._rpc("tools/list", {}, timeout=20.0) or {}
                self.tools = tools_res.get("tools") or []
                self.status = "connected"
                self.error = None
                return self.tools
            except Exception as exc:
                self.status = "error"
                self.error = str(exc)
                self._close_unlocked()
                raise

    def call_tool(self, tool_name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        with self.lock:
            if not self.proc or self.proc.poll() is not None:
                # Attempt one transparent reconnect
                self.lock.release()
                try:
                    self.connect()
                finally:
                    self.lock.acquire()
            res = self._rpc(
                "tools/call",
                {"name": tool_name, "arguments": arguments or {}},
                timeout=60.0,
            )
            return res if isinstance(res, dict) else {"content": [{"type": "text", "text": str(res)}]}

    def _close_unlocked(self) -> None:
        if self.proc is not None:
            try:
                self.proc.terminate()
                self.proc.wait(timeout=3)
            except Exception:
                try:
                    self.proc.kill()
                except Exception:
                    pass
            self.proc = None

    def close(self) -> None:
        with self.lock:
            self._close_unlocked()
            self.status = "disconnected"


class HttpMcpClient:
    """Manages a remote Streamable-HTTP MCP server using JSON-RPC 2.0 over HTTP/HTTPS."""

    def __init__(self, name: str, config: dict[str, Any]):
        self.name = name
        self.config = config
        self.lock = threading.Lock()
        self._req_id = 0
        self.session_id: str | None = None
        self.tools: list[dict[str, Any]] = []
        self.status = "disconnected"
        self.error: str | None = None

    def _next_id(self) -> int:
        self._req_id += 1
        return self._req_id

    def _post_jsonrpc(self, payload: dict[str, Any], expect_response: bool = True, timeout: float = 30.0) -> Any:
        url = (self.config.get("url") or "").strip()
        parsed = urllib.parse.urlparse(url)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            raise McpError(f"Invalid URL for HTTP MCP server '{self.name}': {url!r}")

        path = parsed.path or "/"
        if parsed.query:
            path += f"?{parsed.query}"

        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "User-Agent": f"OlliteRT-WebUI/{VERSION}",
        }
        for k, v in (self.config.get("headers") or {}).items():
            headers[str(k)] = str(v)
        if self.session_id:
            headers["Mcp-Session-Id"] = self.session_id

        body = json.dumps(payload).encode("utf-8")
        conn_cls = http.client.HTTPSConnection if parsed.scheme == "https" else http.client.HTTPConnection
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        conn = conn_cls(parsed.hostname, port, timeout=timeout)
        try:
            conn.request("POST", path, body=body, headers=headers)
            resp = conn.getresponse()
            raw = resp.read().decode("utf-8", errors="replace")

            sid = resp.getheader("Mcp-Session-Id") or resp.getheader("mcp-session-id")
            if sid:
                self.session_id = sid

            if resp.status == 202 or not expect_response:
                return None
            if resp.status >= 400:
                raise McpError(f"HTTP {resp.status} from '{self.name}': {raw[:300]}")

            ct = (resp.getheader("Content-Type") or "").lower()
            data_obj: dict[str, Any] | None = None
            if "text/event-stream" in ct:
                # Parse SSE stream for JSON-RPC response matching payload id
                target_id = payload.get("id")
                for line in raw.splitlines():
                    line = line.strip()
                    if not line.startswith("data:"):
                        continue
                    part = line[5:].strip()
                    if not part or part == "[DONE]":
                        continue
                    try:
                        parsed_evt = json.loads(part)
                        if isinstance(parsed_evt, dict):
                            if target_id is None or parsed_evt.get("id") == target_id:
                                data_obj = parsed_evt
                    except json.JSONDecodeError:
                        continue
            else:
                data_obj = json.loads(raw) if raw.strip() else {}

            if not isinstance(data_obj, dict):
                raise McpError(f"Unexpected non-object JSON response from '{self.name}'")
            if "error" in data_obj and data_obj["error"] is not None:
                err = data_obj["error"]
                raise McpError(f"MCP error {err.get('code')}: {err.get('message')}")
            return data_obj.get("result")
        finally:
            conn.close()

    def connect(self) -> list[dict[str, Any]]:
        with self.lock:
            self.session_id = None
            try:
                self._post_jsonrpc(
                    {
                        "jsonrpc": "2.0",
                        "id": self._next_id(),
                        "method": "initialize",
                        "params": {
                            "protocolVersion": "2024-11-05",
                            "capabilities": {},
                            "clientInfo": {"name": "OlliteRT-WebUI", "version": VERSION},
                        },
                    },
                    timeout=20.0,
                )
                try:
                    self._post_jsonrpc(
                        {"jsonrpc": "2.0", "method": "notifications/initialized"},
                        expect_response=False,
                        timeout=10.0,
                    )
                except Exception:
                    # Some lightweight HTTP MCP servers omit notification handling
                    pass

                tools_res = self._post_jsonrpc(
                    {"jsonrpc": "2.0", "id": self._next_id(), "method": "tools/list", "params": {}},
                    timeout=20.0,
                ) or {}
                self.tools = tools_res.get("tools") or []
                self.status = "connected"
                self.error = None
                return self.tools
            except Exception as exc:
                self.status = "error"
                self.error = str(exc)
                raise

    def call_tool(self, tool_name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        with self.lock:
            res = self._post_jsonrpc(
                {
                    "jsonrpc": "2.0",
                    "id": self._next_id(),
                    "method": "tools/call",
                    "params": {"name": tool_name, "arguments": arguments or {}},
                },
                timeout=60.0,
            )
            return res if isinstance(res, dict) else {"content": [{"type": "text", "text": str(res)}]}

    def close(self) -> None:
        with self.lock:
            self.session_id = None
            self.status = "disconnected"


class McpManager:
    """Loads, persists, and coordinates all configured MCP servers (stdio & http)."""

    def __init__(self, config_path: Path):
        self.config_path = config_path
        self.lock = threading.Lock()
        self.configs: dict[str, dict[str, Any]] = {}
        self.clients: dict[str, StdioMcpClient | HttpMcpClient] = {}
        self._load_file()

    def _normalize_entry(self, raw: dict[str, Any]) -> dict[str, Any]:
        transport = (raw.get("transport") or "").lower().strip()
        if not transport:
            transport = "http" if raw.get("url") else "stdio"
        entry: dict[str, Any] = {
            "transport": transport,
            "enabled": bool(raw.get("enabled", True)),
            "autoApprove": bool(raw.get("autoApprove", False)),
            "disabledTools": list(raw.get("disabledTools") or []),
        }
        if transport == "http":
            entry["url"] = str(raw.get("url") or "").strip()
            entry["headers"] = dict(raw.get("headers") or {})
        else:
            entry["command"] = str(raw.get("command") or "").strip()
            entry["args"] = [str(a) for a in (raw.get("args") or [])]
            entry["env"] = {str(k): str(v) for k, v in (raw.get("env") or {}).items()}
            if raw.get("cwd"):
                entry["cwd"] = str(raw["cwd"])
        return entry

    def _load_file(self) -> None:
        if not self.config_path.is_file():
            return
        try:
            data = json.loads(self.config_path.read_text(encoding="utf-8"))
            raw_servers = data.get("mcpServers") if isinstance(data, dict) else None
            if isinstance(raw_servers, dict):
                for name, cfg in raw_servers.items():
                    if isinstance(cfg, dict):
                        self.configs[name] = self._normalize_entry(cfg)
        except Exception as exc:
            sys.stderr.write(f"[mcp] Failed to read {self.config_path}: {exc}\n")

    def _save_file(self) -> None:
        payload = {"mcpServers": self.configs}
        self.config_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")

    def _make_client(self, name: str, cfg: dict[str, Any]) -> StdioMcpClient | HttpMcpClient:
        if cfg.get("transport") == "http":
            return HttpMcpClient(name, cfg)
        return StdioMcpClient(name, cfg)

    def _ensure_connected_unlocked(self, name: str) -> None:
        cfg = self.configs.get(name)
        if not cfg:
            return
        if not cfg.get("enabled", True):
            old = self.clients.pop(name, None)
            if old:
                old.close()
            return
        client = self.clients.get(name)
        if client is None:
            client = self._make_client(name, cfg)
            self.clients[name] = client
        if client.status != "connected":
            try:
                client.connect()
            except Exception:
                # Error is recorded on client.error / client.status
                pass

    def connect_enabled_on_startup(self) -> None:
        with self.lock:
            names = [n for n, c in self.configs.items() if c.get("enabled", True)]
        for name in names:
            with self.lock:
                self._ensure_connected_unlocked(name)

    def list_servers(self) -> list[dict[str, Any]]:
        with self.lock:
            out = []
            for name, cfg in self.configs.items():
                client = self.clients.get(name)
                out.append(
                    {
                        "name": name,
                        "config": cfg,
                        "status": client.status if client else ("disconnected" if cfg.get("enabled") else "disabled"),
                        "error": client.error if client else None,
                        "tools": client.tools if client else [],
                    }
                )
            return out

    def upsert_server(self, name: str, raw_cfg: dict[str, Any], reconnect: bool = True) -> dict[str, Any]:
        clean_name = re.sub(r"[^a-zA-Z0-9_-]", "-", name.strip())
        if not clean_name:
            raise McpError("Server name is required")
        cfg = self._normalize_entry(raw_cfg)
        with self.lock:
            prev = self.clients.pop(clean_name, None)
            if prev:
                prev.close()
            self.configs[clean_name] = cfg
            self._save_file()
            if reconnect and cfg.get("enabled", True):
                self._ensure_connected_unlocked(clean_name)
            client = self.clients.get(clean_name)
            return {
                "name": clean_name,
                "config": cfg,
                "status": client.status if client else ("disconnected" if cfg.get("enabled") else "disabled"),
                "error": client.error if client else None,
                "tools": client.tools if client else [],
            }

    def update_flags(self, name: str, patch: dict[str, Any]) -> dict[str, Any]:
        with self.lock:
            if name not in self.configs:
                raise McpError(f"Unknown MCP server: {name}")
            cfg = self.configs[name]
            was_enabled = cfg.get("enabled", True)
            if "enabled" in patch:
                cfg["enabled"] = bool(patch["enabled"])
            if "autoApprove" in patch:
                cfg["autoApprove"] = bool(patch["autoApprove"])
            if "disabledTools" in patch and isinstance(patch["disabledTools"], list):
                cfg["disabledTools"] = [str(t) for t in patch["disabledTools"]]
            self._save_file()

            if cfg["enabled"] and not was_enabled:
                self._ensure_connected_unlocked(name)
            elif not cfg["enabled"] and was_enabled:
                old = self.clients.pop(name, None)
                if old:
                    old.close()

            client = self.clients.get(name)
            return {
                "name": name,
                "config": cfg,
                "status": client.status if client else ("disconnected" if cfg.get("enabled") else "disabled"),
                "error": client.error if client else None,
                "tools": client.tools if client else [],
            }

    def import_json(self, raw_servers: dict[str, Any]) -> list[dict[str, Any]]:
        results = []
        for name, cfg in raw_servers.items():
            if isinstance(cfg, dict):
                results.append(self.upsert_server(name, cfg, reconnect=True))
        return results

    def delete_server(self, name: str) -> bool:
        with self.lock:
            if name not in self.configs:
                return False
            self.configs.pop(name, None)
            client = self.clients.pop(name, None)
            if client:
                client.close()
            self._save_file()
            return True

    def refresh_server(self, name: str) -> dict[str, Any]:
        with self.lock:
            if name not in self.configs:
                raise McpError(f"Unknown MCP server: {name}")
            old = self.clients.pop(name, None)
            if old:
                old.close()
            self._ensure_connected_unlocked(name)
            client = self.clients.get(name)
            cfg = self.configs[name]
            return {
                "name": name,
                "config": cfg,
                "status": client.status if client else "disabled",
                "error": client.error if client else None,
                "tools": client.tools if client else [],
            }

    def call_tool(self, server_name: str, tool_name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        with self.lock:
            if server_name not in self.configs:
                raise McpError(f"Unknown MCP server: {server_name}")
            cfg = self.configs[server_name]
            if not cfg.get("enabled", True):
                raise McpError(f"MCP server '{server_name}' is disabled")
            if tool_name in (cfg.get("disabledTools") or []):
                raise McpError(f"Tool '{tool_name}' is disabled on '{server_name}'")
            self._ensure_connected_unlocked(server_name)
            client = self.clients.get(server_name)
            if not client or client.status != "connected":
                raise McpError(client.error if client and client.error else f"Server '{server_name}' not connected")

        t0 = time.monotonic()
        raw_res = client.call_tool(tool_name, arguments)
        elapsed_ms = round((time.monotonic() - t0) * 1000, 1)

        # Normalize MCP content blocks to readable text for OpenAI tool role message
        parts: list[str] = []
        for item in raw_res.get("content") or []:
            if isinstance(item, dict):
                if item.get("type") == "text":
                    parts.append(str(item.get("text", "")))
                else:
                    parts.append(json.dumps(item))
            else:
                parts.append(str(item))
        if not parts and raw_res.get("structuredContent") is not None:
            parts.append(json.dumps(raw_res["structuredContent"], indent=2))
        text_output = "\n".join(parts) if parts else json.dumps(raw_res)

        return {
            "server": server_name,
            "tool": tool_name,
            "isError": bool(raw_res.get("isError", False)),
            "text": text_output,
            "raw": raw_res,
            "elapsedMs": elapsed_ms,
        }

    def close_all(self) -> None:
        with self.lock:
            for client in self.clients.values():
                try:
                    client.close()
                except Exception:
                    pass
            self.clients.clear()


# ---------------------------------------------------------------------------
# HTTP Request Handler
# ---------------------------------------------------------------------------


def make_handler(mcp_manager: McpManager, default_upstream: str, default_api_key: str):
    class WebUIHandler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args: Any) -> None:
            sys.stderr.write(f"[OlliteRT-WebUI] {self.address_string()} - {fmt % args}\n")

        def _send_json(self, status: int, data: Any) -> None:
            raw = json.dumps(data).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(raw)

        def _read_json_body(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length) if length > 0 else b"{}"
            try:
                parsed = json.loads(raw.decode("utf-8"))
                return parsed if isinstance(parsed, dict) else {}
            except json.JSONDecodeError as exc:
                raise McpError(f"Invalid JSON body: {exc}")

        def _serve_index(self) -> None:
            index_path = BASE_DIR / "index.html"
            if not index_path.is_file():
                self.send_error(404, "index.html not found")
                return
            data = index_path.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)

        def _serve_static(self, req_path: str) -> None:
            static_root = (BASE_DIR / "static").resolve()
            rel = urllib.parse.unquote(req_path[len("/static/"):]).lstrip("/")
            if not rel or "\x00" in rel:
                self.send_error(404)
                return
            try:
                target = (static_root / rel).resolve()
                target.relative_to(static_root)
            except ValueError:
                self.send_error(403, "Forbidden")
                return
            if not target.is_file():
                self.send_error(404)
                return
            mime_map = {
                ".css": "text/css; charset=utf-8",
                ".js": "text/javascript; charset=utf-8",
                ".mjs": "text/javascript; charset=utf-8",
                ".json": "application/json; charset=utf-8",
                ".svg": "image/svg+xml",
                ".png": "image/png",
                ".ico": "image/x-icon",
            }
            content_type = mime_map.get(target.suffix.lower(), "application/octet-stream")
            data = target.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)

        def _proxy_llm(self, method: str) -> None:
            target_base = (self.headers.get("X-Target-Base-URL") or default_upstream).strip().rstrip("/")
            if not target_base:
                self._send_json(400, {"error": "No target server URL configured. Open Settings to add one."})
                return

            parsed = urllib.parse.urlparse(target_base)
            if parsed.scheme not in ("http", "https") or not parsed.hostname:
                self._send_json(400, {"error": f"Invalid target URL: {target_base}"})
                return

            suffix = self.path[len("/api/proxy"):] or "/"
            base_path = parsed.path.rstrip("/")
            # Avoid double /v1 if target_base already ends in /v1 and suffix starts with /v1/
            if base_path.endswith("/v1") and suffix.startswith("/v1/"):
                upstream_path = base_path[:-3] + suffix
            else:
                upstream_path = base_path + suffix

            body: bytes | None = None
            if "Content-Length" in self.headers:
                body = self.rfile.read(int(self.headers["Content-Length"]))

            fwd_headers: dict[str, str] = {}
            for h in ("Authorization", "Content-Type", "Accept"):
                if self.headers.get(h):
                    fwd_headers[h] = self.headers[h]
            if "Authorization" not in fwd_headers and default_api_key:
                fwd_headers["Authorization"] = f"Bearer {default_api_key}"
            if body is not None:
                fwd_headers["Content-Length"] = str(len(body))

            conn_cls = http.client.HTTPSConnection if parsed.scheme == "https" else http.client.HTTPConnection
            port = parsed.port or (443 if parsed.scheme == "https" else 80)
            conn: http.client.HTTPConnection | None = None
            headers_sent = False
            chunked_started = False
            is_stream = False

            def write_chunk(data: bytes) -> None:
                if data:
                    self.wfile.write(f"{len(data):x}\r\n".encode("ascii"))
                    self.wfile.write(data)
                    self.wfile.write(b"\r\n")
                else:
                    self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()

            try:
                resp = None
                last_conn_err: Exception | None = None
                for attempt in range(3):
                    conn = conn_cls(parsed.hostname, port, timeout=300)
                    try:
                        conn.request(method, upstream_path, body=body, headers=fwd_headers)
                        resp = conn.getresponse()
                        break
                    except (http.client.RemoteDisconnected, ConnectionResetError, BrokenPipeError) as exc:
                        last_conn_err = exc
                        try:
                            conn.close()
                        except Exception:
                            pass
                        conn = None
                        if attempt < 2:
                            time.sleep(0.5 * (attempt + 1))
                            continue
                        raise
                if resp is None:
                    raise last_conn_err or McpError("No response from upstream")

                ct = resp.getheader("Content-Type") or "application/octet-stream"
                is_stream = "text/event-stream" in ct.lower()
                cl = resp.getheader("Content-Length")

                self.send_response(resp.status, resp.reason)
                self.send_header("Content-Type", ct)
                self.send_header("Cache-Control", "no-cache")
                if is_stream:
                    self.send_header("X-Accel-Buffering", "no")

                if cl and not is_stream:
                    raw = resp.read()
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    headers_sent = True
                    try:
                        self.wfile.write(raw)
                        self.wfile.flush()
                    except (BrokenPipeError, ConnectionResetError):
                        return
                else:
                    self.send_header("Transfer-Encoding", "chunked")
                    self.end_headers()
                    headers_sent = True
                    chunked_started = True
                    while True:
                        try:
                            chunk = resp.read1(4096)
                        except http.client.IncompleteRead as inc:
                            if inc.partial:
                                try:
                                    write_chunk(inc.partial)
                                except (BrokenPipeError, ConnectionResetError):
                                    return
                            raise McpError(f"Upstream stream closed prematurely: {inc}") from inc
                        if not chunk:
                            break
                        try:
                            write_chunk(chunk)
                        except (BrokenPipeError, ConnectionResetError):
                            # Client aborted (e.g. user clicked Stop)
                            return
                    try:
                        write_chunk(b"")
                    except (BrokenPipeError, ConnectionResetError):
                        return
            except Exception as exc:
                sys.stderr.write(f"[OlliteRT-WebUI] Upstream proxy error ({method} {upstream_path}): {exc}\n")
                if not headers_sent:
                    try:
                        self._send_json(502, {"error": f"Upstream proxy error: {exc}"})
                    except (BrokenPipeError, ConnectionResetError):
                        pass
                elif chunked_started and is_stream:
                    err_evt = (
                        f"\nevent: proxy_error\n"
                        f"data: {json.dumps({'error': f'Upstream stream interrupted: {exc}'})}\n\n"
                    ).encode("utf-8")
                    try:
                        write_chunk(err_evt)
                        write_chunk(b"")
                    except (BrokenPipeError, ConnectionResetError):
                        pass
                else:
                    self.close_connection = True
            finally:
                if conn is not None:
                    conn.close()

        def do_GET(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path

            if path in ("/", "/index.html"):
                self._serve_index()
            elif path.startswith("/static/"):
                self._serve_static(path)
            elif path == "/api/defaults":
                self._send_json(
                    200,
                    {
                        "version": VERSION,
                        "defaultBaseUrl": default_upstream,
                        "hasEnvApiKey": bool(default_api_key),
                    },
                )
            elif path == "/api/mcp/servers":
                self._send_json(200, {"servers": mcp_manager.list_servers()})
            elif path.startswith("/api/proxy/"):
                self._proxy_llm("GET")
            else:
                self.send_error(404)

        def do_POST(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path

            if path.startswith("/api/proxy/"):
                self._proxy_llm("POST")
                return

            try:
                if path == "/api/mcp/servers":
                    body = self._read_json_body()
                    if "mcpServers" in body and isinstance(body["mcpServers"], dict):
                        imported = mcp_manager.import_json(body["mcpServers"])
                        self._send_json(200, {"servers": imported})
                    else:
                        name = str(body.get("name") or "")
                        cfg = body.get("config") if isinstance(body.get("config"), dict) else body
                        res = mcp_manager.upsert_server(name, cfg, reconnect=True)
                        self._send_json(200, res)
                elif path == "/api/mcp/call":
                    body = self._read_json_body()
                    res = mcp_manager.call_tool(
                        str(body.get("server") or ""),
                        str(body.get("tool") or ""),
                        body.get("arguments") if isinstance(body.get("arguments"), dict) else {},
                    )
                    self._send_json(200, res)
                elif path.startswith("/api/mcp/servers/") and path.endswith("/refresh"):
                    name = urllib.parse.unquote(path[len("/api/mcp/servers/") : -len("/refresh")])
                    self._send_json(200, mcp_manager.refresh_server(name))
                else:
                    self.send_error(404)
            except McpError as exc:
                self._send_json(400, {"error": str(exc)})
            except Exception as exc:
                self._send_json(500, {"error": str(exc)})

        def do_PATCH(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path
            if not path.startswith("/api/mcp/servers/"):
                self.send_error(404)
                return
            try:
                name = urllib.parse.unquote(path[len("/api/mcp/servers/") :])
                body = self._read_json_body()
                self._send_json(200, mcp_manager.update_flags(name, body))
            except McpError as exc:
                self._send_json(400, {"error": str(exc)})
            except Exception as exc:
                self._send_json(500, {"error": str(exc)})

        def do_DELETE(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path
            if not path.startswith("/api/mcp/servers/"):
                self.send_error(404)
                return
            name = urllib.parse.unquote(path[len("/api/mcp/servers/") :])
            if mcp_manager.delete_server(name):
                self._send_json(200, {"deleted": name})
            else:
                self._send_json(404, {"error": f"Unknown MCP server: {name}"})

    return WebUIHandler


def main() -> None:
    load_dotenv(BASE_DIR / ".env")

    parser = argparse.ArgumentParser(description="OlliteRT-WebUI: Zero-dependency local LLM + MCP frontend")
    parser.add_argument("--host", default=os.environ.get("HOST", "127.0.0.1"), help="Bind address (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8080")), help="Port (default: 8080)")
    parser.add_argument(
        "--upstream",
        default=os.environ.get("OLLITERT_URL", ""),
        help="Optional default upstream LLM server URL (e.g. http://<phone-ip>:8000)",
    )
    parser.add_argument(
        "--mcp-config",
        default=os.environ.get("MCP_CONFIG", str(BASE_DIR / "mcp.json")),
        help="Path to local MCP servers JSON file (default: ./mcp.json)",
    )
    args = parser.parse_args()

    default_api_key = os.environ.get("OLLITERT_API_KEY", "").strip()
    mcp_manager = McpManager(Path(args.mcp_config))
    atexit.register(mcp_manager.close_all)

    # Connect enabled MCP servers asynchronously so startup is instant
    threading.Thread(target=mcp_manager.connect_enabled_on_startup, daemon=True).start()

    handler_cls = make_handler(mcp_manager, args.upstream.rstrip("/"), default_api_key)
    server = http.server.ThreadingHTTPServer((args.host, args.port), handler_cls)

    print(f"OlliteRT-WebUI v{VERSION} running at http://{args.host}:{args.port}")
    if args.upstream:
        print(f"Default upstream: {args.upstream}")
    print(f"MCP config file : {args.mcp_config}")
    print("Press Ctrl+C to stop.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down...")
    finally:
        mcp_manager.close_all()
        server.server_close()


if __name__ == "__main__":
    main()
