# Contributing to OlliteRT-WebUI

Thanks for helping improve **OlliteRT-WebUI**!

## Core Principles
- **Zero dependencies:** Keep `server.py` Python 3.9+ stdlib-only and the frontend (`index.html` + `static/`) zero-npm and zero-build (native browser ES modules).
- **Small-model friendly:** Preserve KV-cache discipline, clear tool-approval UX, and clean fallbacks for on-device edge models.
- **No secrets in git:** Never commit `.env` or `mcp.json`.

## Local Development & Testing
```bash
# Start local dev server
./start.sh

# Run Python backend tests
python3 -m unittest discover -s tests -v

# Run JS ES module unit tests (Node 22+)
node --test tests/frontend.test.mjs
```

## Pull Requests
1. Keep changes focused and well-tested (add/update tests in `tests/` for parser, proxy, or MCP changes).
2. Ensure both test suites pass cleanly before opening a PR.
