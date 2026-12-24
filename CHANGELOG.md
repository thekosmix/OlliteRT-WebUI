# Changelog

## v1.0.0 (2026-12-24)
- Split monolithic `index.html` into zero-build native ES modules (`static/css/styles.css`, `static/js/app.js`, `onboarding.js`, `markdown.js`, `latex.js`, `tool_salvage.js`, `utils.js`) with safe `/static/*` path-traversal containment in `server.py`.
- Added Guided First-Run Onboarding card with live LLM backend testing and 1-paste Pocket Runner pairing (URL or copied MCP JSON).
- Added zero-dependency Python (`unittest`) and JavaScript (`node:test`) test suites plus GitHub Actions CI and Release workflows.
- Updated documentation, cross-repo links, and contribution guide.

## Earlier
- Improved MCP tool loop reliability, streaming diagnostics, LaTeX math, Gemma 4 FC salvage, and transient proxy retry handling.
- Initial release of OlliteRT-WebUI.
