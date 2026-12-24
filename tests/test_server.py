from __future__ import annotations

import http.client
import http.server
import json
import sys
import tempfile
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import server as webui_server


class MockUpstreamHandler(http.server.BaseHTTPRequestHandler):
    disconnect_once = False

    def log_message(self, fmt, *args):
        pass

    def do_GET(self):
        if self.path == "/v1/models":
            if self.__class__.disconnect_once:
                self.__class__.disconnect_once = False
                self.connection.close()
                return
            payload = json.dumps({"data": [{"id": "gemma-4-e4b"}]}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        self.send_error(404)

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length > 0 else b"{}"
        if self.path == "/v1/chat/completions":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.wfile.write(b'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n')
            self.wfile.flush()
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
            return

        if self.path == "/mcp":
            rpc = json.loads(body.decode("utf-8"))
            method = rpc.get("method")
            rpc_id = rpc.get("id")
            if method == "initialize":
                res = {"jsonrpc": "2.0", "id": rpc_id, "result": {"protocolVersion": "2024-11-05", "capabilities": {}}}
            elif method == "notifications/initialized":
                self.send_response(202)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            elif method == "tools/list":
                res = {
                    "jsonrpc": "2.0",
                    "id": rpc_id,
                    "result": {
                        "tools": [
                            {
                                "name": "echo_tool",
                                "description": "Echo input text",
                                "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}}},
                            }
                        ]
                    },
                }
            elif method == "tools/call":
                args = rpc.get("params", {}).get("arguments", {})
                res = {
                    "jsonrpc": "2.0",
                    "id": rpc_id,
                    "result": {"content": [{"type": "text", "text": f"echo:{args.get('text', '')}"}]},
                }
            else:
                res = {"jsonrpc": "2.0", "id": rpc_id, "error": {"code": -32601, "message": "Method not found"}}
            raw = json.dumps(res).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
            return

        self.send_error(404)


class TestOlliteRTWebUIServer(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.mcp_path = Path(cls.tmp.name) / "mcp.json"

        cls.upstream = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockUpstreamHandler)
        cls.upstream_port = cls.upstream.server_address[1]
        cls.upstream_thread = threading.Thread(target=cls.upstream.serve_forever, daemon=True)
        cls.upstream_thread.start()

        cls.mcp_manager = webui_server.McpManager(cls.mcp_path)
        handler_cls = webui_server.make_handler(cls.mcp_manager, "", "")
        cls.webui = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
        cls.webui_port = cls.webui.server_address[1]
        cls.webui_thread = threading.Thread(target=cls.webui.serve_forever, daemon=True)
        cls.webui_thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.webui.shutdown()
        cls.webui.server_close()
        cls.upstream.shutdown()
        cls.upstream.server_close()
        cls.mcp_manager.close_all()
        cls.tmp.cleanup()

    def _request(self, method: str, path: str, body: bytes | None = None, headers: dict | None = None):
        conn = http.client.HTTPConnection("127.0.0.1", self.webui_port, timeout=10)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            resp = conn.getresponse()
            data = resp.read()
            return resp.status, dict(resp.getheaders()), data
        finally:
            conn.close()

    def test_serves_index_and_static_assets(self):
        status, headers, data = self._request("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn("text/html", headers.get("Content-Type", ""))
        self.assertIn(b'/static/js/app.js', data)

        status, headers, data = self._request("GET", "/static/css/styles.css")
        self.assertEqual(status, 200)
        self.assertIn("text/css", headers.get("Content-Type", ""))

        status, headers, data = self._request("GET", "/static/js/onboarding.js")
        self.assertEqual(status, 200)
        self.assertIn("text/javascript", headers.get("Content-Type", ""))

    def test_static_blocks_path_traversal(self):
        for bad_path in ("/static/../server.py", "/static/%2e%2e/server.py", "/static/js/../../server.py"):
            status, _, data = self._request("GET", bad_path)
            self.assertIn(status, (403, 404), f"Expected 403/404 for {bad_path}, got {status}")
            self.assertNotIn(b"def make_handler", data)

    def test_defaults_endpoint(self):
        status, _, data = self._request("GET", "/api/defaults")
        self.assertEqual(status, 200)
        parsed = json.loads(data.decode("utf-8"))
        self.assertIn("version", parsed)
        self.assertFalse(parsed["hasEnvApiKey"])

    def test_proxy_models_and_retry_and_sse(self):
        base_url = f"http://127.0.0.1:{self.upstream_port}"

        # Missing target URL -> 400
        status, _, _ = self._request("GET", "/api/proxy/v1/models")
        self.assertEqual(status, 400)

        # Normal GET + avoid double /v1/v1 when target ends in /v1
        status, _, data = self._request("GET", "/api/proxy/v1/models", headers={"X-Target-Base-URL": f"{base_url}/v1"})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(data)["data"][0]["id"], "gemma-4-e4b")

        # Transient disconnect -> retry succeeds
        MockUpstreamHandler.disconnect_once = True
        status, _, data = self._request("GET", "/api/proxy/v1/models", headers={"X-Target-Base-URL": base_url})
        self.assertEqual(status, 200)

        # Streaming SSE proxy
        status, headers, data = self._request(
            "POST",
            "/api/proxy/v1/chat/completions",
            body=b'{"model":"gemma-4-e4b","stream":true,"messages":[]}',
            headers={"X-Target-Base-URL": base_url, "Content-Type": "application/json"},
        )
        self.assertEqual(status, 200)
        self.assertIn("text/event-stream", headers.get("Content-Type", ""))
        self.assertIn(b"data: [DONE]", data)

    def test_http_mcp_lifecycle_and_tool_call(self):
        mcp_url = f"http://127.0.0.1:{self.upstream_port}/mcp"
        add_body = json.dumps({
            "name": "mock-pr",
            "config": {"transport": "http", "url": mcp_url, "enabled": True, "autoApprove": True},
        }).encode("utf-8")
        status, _, data = self._request("POST", "/api/mcp/servers", body=add_body, headers={"Content-Type": "application/json"})
        self.assertEqual(status, 200)
        srv = json.loads(data)
        self.assertEqual(srv["status"], "connected")
        self.assertEqual(srv["tools"][0]["name"], "echo_tool")

        call_body = json.dumps({
            "server": "mock-pr",
            "tool": "echo_tool",
            "arguments": {"text": "hello"},
        }).encode("utf-8")
        status, _, data = self._request("POST", "/api/mcp/call", body=call_body, headers={"Content-Type": "application/json"})
        self.assertEqual(status, 200)
        res = json.loads(data)
        self.assertEqual(res["text"], "echo:hello")

        # Cleanup server
        status, _, _ = self._request("DELETE", "/api/mcp/servers/mock-pr")
        self.assertEqual(status, 200)


if __name__ == "__main__":
    unittest.main()
