import { escapeHtml, isUrlConfigured } from "./utils.js";

/**
 * Parse either:
 *  1) A pasted Pocket Runner / Claude Desktop `mcpServers` JSON snippet
 *  2) A single JSON server object `{ "url": "...", "headers": { ... } }`
 *  3) A plain Pocket Runner URL (`http://192.168.1.42:8090`, `192.168.1.42:8090`, or `.../mcp`)
 */
export function parsePocketRunnerInput(rawInput, fallbackToken = "") {
  const text = String(rawInput || "").trim();
  const manualToken = String(fallbackToken || "").trim();

  if (!text) {
    return {
      ok: false,
      error: "Enter your Pocket Runner URL (e.g. http://192.168.1.42:8090) or paste its MCP JSON snippet.",
    };
  }

  let serverName = "pocket-runner";
  let rawUrl = "";
  let headers = {};

  if (text.startsWith("{")) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      return {
        ok: false,
        error: `Invalid JSON snippet: ${err.message}. Tip: tap "Copy OlliteRT-WebUI MCP JSON" in Pocket Runner.`,
      };
    }

    if (parsed && typeof parsed === "object" && parsed.mcpServers && typeof parsed.mcpServers === "object") {
      const entries = Object.entries(parsed.mcpServers);
      if (entries.length === 0) {
        return { ok: false, error: "JSON mcpServers object is empty." };
      }
      const [firstName, cfg] = entries[0];
      serverName = String(firstName || "pocket-runner").trim() || "pocket-runner";
      rawUrl = String(cfg?.url || "").trim();
      if (cfg?.headers && typeof cfg.headers === "object") {
        headers = { ...cfg.headers };
      }
    } else if (parsed && typeof parsed === "object" && typeof parsed.url === "string") {
      rawUrl = parsed.url.trim();
      if (parsed.headers && typeof parsed.headers === "object") {
        headers = { ...parsed.headers };
      }
      if (typeof parsed.name === "string" && parsed.name.trim()) {
        serverName = parsed.name.trim();
      }
    } else {
      return {
        ok: false,
        error: 'JSON must contain either "mcpServers" or a "url" field.',
      };
    }
  } else {
    rawUrl = text;
  }

  if (!rawUrl) {
    return { ok: false, error: "No URL found in the provided input." };
  }

  // Allow bare host:port like "192.168.1.42:8090"
  if (!/^https?:\/\//i.test(rawUrl)) {
    rawUrl = `http://${rawUrl}`;
  }

  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return {
      ok: false,
      error: `Invalid URL "${rawUrl}". Use format http://192.168.x.x:8090`,
    };
  }

  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return { ok: false, error: `Unsupported protocol "${u.protocol}". Use http:// or https://.` };
  }

  if (/[<>]/.test(rawUrl)) {
    return { ok: false, error: "Replace placeholder brackets (like <phone-ip>) with your actual phone IP address." };
  }

  const normalizedPath = u.pathname.replace(/\/+$/, "");
  const baseOrigin = `${u.protocol}//${u.host}`;
  let basePath = normalizedPath;
  let mcpPath = normalizedPath;

  if (normalizedPath.endsWith("/mcp")) {
    basePath = normalizedPath.slice(0, -4);
  } else {
    mcpPath = `${normalizedPath}/mcp`;
  }

  const mcpUrl = `${baseOrigin}${mcpPath || "/mcp"}`;
  const healthUrl = `${baseOrigin}${basePath}/health`;
  const baseUrl = `${baseOrigin}${basePath}`;

  // Attach manual token if no Authorization header is already present
  const hasAuthHeader = Object.keys(headers).some((k) => k.toLowerCase() === "authorization");
  if (!hasAuthHeader && manualToken) {
    headers.Authorization = manualToken.toLowerCase().startsWith("bearer ")
      ? manualToken
      : `Bearer ${manualToken}`;
  }

  let extractedToken = "";
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "authorization" && typeof v === "string") {
      extractedToken = v.replace(/^Bearer\s+/i, "").trim();
      break;
    }
  }

  return {
    ok: true,
    serverName,
    baseUrl,
    mcpUrl,
    healthUrl,
    token: extractedToken,
    headers,
  };
}

/**
 * Render the guided first-run onboarding cards or compact ready-state empty view.
 */
export function renderOnboardingView(container, ctx) {
  const {
    activeProfile,
    mcpServers,
    endpointTemplates,
    onboardingDismissed,
    onDismissChange,
    onSaveAndTestEndpoint,
    onConnectPocketRunner,
    onPickPrompt,
    onOpenEndpoints,
    onOpenMcp,
  } = ctx;

  const endpointReady = isUrlConfigured(activeProfile?.baseUrl);
  const connectedMcp = (mcpServers || []).filter((s) => s.config?.enabled !== false && s.status === "connected");
  const enabledToolsCount = connectedMcp.reduce(
    (acc, s) => acc + (s.tools || []).filter((t) => !(s.config?.disabledTools || []).includes(t.name)).length,
    0
  );
  const showSetupCards = !onboardingDismissed && (!endpointReady || connectedMcp.length === 0);

  const starterPrompts = enabledToolsCount > 0
    ? [
        {
          label: "Verify math in Pocket Runner",
          prompt: "Use code_compiler (py or js) to find the first 10 Fibonacci numbers that are also prime, and print the verified list.",
        },
        {
          label: "Web search & summarize",
          prompt: "Search the web for the latest LiteRT-LM / Gemma 4 on-device updates and summarize the key highlights with links.",
        },
        {
          label: "Python LRU cache",
          prompt: "Write a clean, idiomatic Python LRU cache class with O(1) get and put and verify it with tests in code_compiler.",
        },
      ]
    : [
        {
          label: "Python LRU cache",
          prompt: "Write a clean, idiomatic Python LRU cache class with O(1) get and put.",
        },
        {
          label: "Explain MTP speedup",
          prompt: "Explain how speculative decoding (MTP) speeds up on-device LLM inference.",
        },
        {
          label: "Compare APIs (JSON)",
          prompt: "Return a JSON object comparing REST, gRPC, and WebSockets across latency, streaming, and tooling.",
        },
      ];

  const endpointSummary = endpointReady
    ? `Endpoint: <code>${escapeHtml(activeProfile.baseUrl)}</code>${activeProfile.model ? ` · <strong>${escapeHtml(activeProfile.model)}</strong>` : ""}`
    : "Connect OlliteRT (Android), Ollama, llama.cpp, or LM Studio to start chatting.";

  const mcpSummary = connectedMcp.length > 0
    ? `MCP Ready: <strong>${connectedMcp.length}</strong> server(s) · <strong>${enabledToolsCount}</strong> tools active`
    : "Optional: pair <strong>Pocket Runner</strong> (Android) for sandboxed code execution & web tools.";

  const promptButtonsHtml = starterPrompts
    .map(
      (p) =>
        `<button type="button" class="prompt-chip" data-prompt="${escapeHtml(p.prompt)}">${escapeHtml(p.label)}</button>`
    )
    .join("");

  if (!showSetupCards) {
    container.innerHTML = `
      <div class="empty-state">
        <h2>OlliteRT-WebUI</h2>
        <p>${endpointSummary}</p>
        <p class="muted" style="font-size:12.5px;">${mcpSummary}</p>
        <div class="quick-prompts">${promptButtonsHtml}</div>
        <div style="margin-top:16px; display:flex; gap:8px; justify-content:center; flex-wrap:wrap;">
          <button type="button" class="btn sm" id="reopen-onboarding-btn">Setup &amp; Pairing Guide</button>
          <button type="button" class="btn sm" id="quick-endpoints-btn">⚙ Endpoints</button>
          <button type="button" class="btn sm" id="quick-mcp-btn">MCP Servers</button>
        </div>
      </div>`;

    container.querySelectorAll("[data-prompt]").forEach((b) => {
      b.onclick = () => onPickPrompt(b.dataset.prompt);
    });
    container.querySelector("#reopen-onboarding-btn")?.addEventListener("click", () => onDismissChange(false));
    container.querySelector("#quick-endpoints-btn")?.addEventListener("click", () => onOpenEndpoints());
    container.querySelector("#quick-mcp-btn")?.addEventListener("click", () => onOpenMcp());
    return;
  }

  const currentUrl = isUrlConfigured(activeProfile?.baseUrl) ? activeProfile.baseUrl : "";
  const currentToken = activeProfile?.token || "";

  container.innerHTML = `
    <div class="onboarding-shell">
      <header class="onboarding-hero">
        <div>
          <h2>Welcome to OlliteRT-WebUI</h2>
          <p class="muted">Zero-dependency local LLM &amp; MCP workstation — connect your model server and optional Android Pocket Runner in under a minute.</p>
        </div>
        ${endpointReady ? '<button type="button" class="btn sm" id="dismiss-onboarding-btn">Hide Setup</button>' : ""}
      </header>

      <div class="onboard-grid">
        <article class="onboard-card" aria-labelledby="ob-llm-title">
          <header class="onboard-card-head">
            <span id="ob-llm-badge" class="step-badge ${endpointReady ? "done" : ""}">${endpointReady ? "✓" : "1"}</span>
            <div>
              <h3 id="ob-llm-title">Connect LLM Backend</h3>
              <p class="muted">Pick a preset or enter any OpenAI-compatible server URL.</p>
            </div>
          </header>

          <form class="onboard-form" id="ob-llm-form" novalidate>
            <div class="template-chips" role="group" aria-label="Backend presets">
              <button type="button" class="btn sm" data-ob-tpl="ollitert">OlliteRT (Android)</button>
              <button type="button" class="btn sm" data-ob-tpl="ollama">Ollama</button>
              <button type="button" class="btn sm" data-ob-tpl="llamacpp">llama.cpp</button>
              <button type="button" class="btn sm" data-ob-tpl="lmstudio">LM Studio</button>
            </div>

            <div class="field">
              <label for="ob-llm-url">Server Base URL</label>
              <span id="ob-llm-url-hint" class="field-hint">Example: http://192.168.1.42:8000 (OlliteRT) or http://localhost:11434 (Ollama)</span>
              <input
                id="ob-llm-url"
                type="url"
                required
                placeholder="http://192.168.1.42:8000"
                value="${escapeHtml(currentUrl)}"
                aria-describedby="ob-llm-url-hint"
                aria-invalid="false"
              />
            </div>

            <div class="field">
              <label for="ob-llm-token">Bearer Token <span class="muted">(optional)</span></label>
              <input
                id="ob-llm-token"
                type="password"
                autocomplete="off"
                placeholder="Leave blank if auth is disabled"
                value="${escapeHtml(currentToken)}"
              />
            </div>

            <div id="ob-llm-status" class="onboard-status" aria-live="polite"></div>

            <footer class="onboard-card-footer">
              <button type="submit" class="btn primary sm" id="ob-llm-test-btn">Test &amp; Save Endpoint</button>
              <button type="button" class="btn sm" id="ob-llm-adv-btn">All Profiles</button>
            </footer>
          </form>
        </article>

        <article class="onboard-card" aria-labelledby="ob-pr-title">
          <header class="onboard-card-head">
            <span id="ob-pr-badge" class="step-badge ${connectedMcp.length > 0 ? "done" : ""}">${connectedMcp.length > 0 ? "✓" : "2"}</span>
            <div>
              <h3 id="ob-pr-title">Pair Pocket Runner <span class="muted">(Optional)</span></h3>
              <p class="muted">Sandboxed Python, JS, Go, C, SQL, jq, WASM &amp; web tools on Android.</p>
            </div>
          </header>

          <form class="onboard-form" id="ob-pr-form" novalidate>
            <div class="field">
              <label for="ob-pr-input">Pocket Runner URL or Copied MCP JSON</label>
              <span id="ob-pr-hint" class="field-hint">Paste http://&lt;phone-ip&gt;:8090 or tap "Copy OlliteRT-WebUI MCP JSON" in Pocket Runner.</span>
              <textarea
                id="ob-pr-input"
                rows="3"
                placeholder='http://192.168.1.42:8090  OR  {"mcpServers":{"pocket-runner":{...}}}'
                aria-describedby="ob-pr-hint"
                aria-invalid="false"
              ></textarea>
            </div>

            <div class="field">
              <label for="ob-pr-token">Bearer Token <span class="muted">(optional — auto-read if pasted as JSON)</span></label>
              <input id="ob-pr-token" type="password" autocomplete="off" placeholder="Paste token from Pocket Runner Server tab" />
            </div>

            <label class="checkbox-row" style="font-size:12px;">
              <input type="checkbox" id="ob-pr-autoapprove" checked />
              <span>Auto-approve sandboxed Pocket Runner tool calls</span>
            </label>

            <div id="ob-pr-status" class="onboard-status" aria-live="polite"></div>

            <footer class="onboard-card-footer">
              <button type="submit" class="btn primary sm" id="ob-pr-connect-btn">Test &amp; Connect</button>
              <button type="button" class="btn sm" id="ob-pr-adv-btn">Manage MCP</button>
            </footer>
          </form>
        </article>
      </div>

      <div class="onboard-starters">
        <span class="muted" style="font-size:12px;">Try a starter prompt:</span>
        <div class="quick-prompts">${promptButtonsHtml}</div>
      </div>
    </div>`;

  // Wire presets
  const urlInput = container.querySelector("#ob-llm-url");
  const tokenInput = container.querySelector("#ob-llm-token");
  const llmStatus = container.querySelector("#ob-llm-status");
  let chosenPresetName = activeProfile?.name || "";

  container.querySelectorAll("[data-ob-tpl]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tpl = endpointTemplates[btn.dataset.obTpl];
      if (!tpl) return;
      chosenPresetName = tpl.name;
      urlInput.value = tpl.baseUrl;
      urlInput.focus();
      llmStatus.textContent = "";
      llmStatus.className = "onboard-status";
    });
  });

  // Sync aria-invalid on blur/input
  urlInput.addEventListener("blur", () => {
    urlInput.setAttribute("aria-invalid", String(!isUrlConfigured(urlInput.value)));
  });

  container.querySelector("#ob-llm-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const rawUrl = urlInput.value.trim();
    if (!isUrlConfigured(rawUrl)) {
      urlInput.setAttribute("aria-invalid", "true");
      llmStatus.className = "onboard-status err";
      llmStatus.textContent = "Error: Enter a valid http:// or https:// URL without placeholder brackets.";
      urlInput.focus();
      return;
    }
    urlInput.setAttribute("aria-invalid", "false");
    const submitBtn = container.querySelector("#ob-llm-test-btn");
    submitBtn.disabled = true;
    submitBtn.textContent = "Testing…";
    llmStatus.className = "onboard-status";
    llmStatus.textContent = "Checking /v1/models…";
    try {
      const result = await onSaveAndTestEndpoint({
        name: chosenPresetName || undefined,
        baseUrl: rawUrl.replace(/\/+$/, ""),
        token: tokenInput.value.trim(),
      });
      llmStatus.className = "onboard-status ok";
      llmStatus.textContent = result.message;
      const llmBadge = container.querySelector("#ob-llm-badge");
      if (llmBadge) {
        llmBadge.classList.add("done");
        llmBadge.textContent = "✓";
      }
    } catch (err) {
      llmStatus.className = "onboard-status err";
      llmStatus.textContent = `Error: ${err.message}`;
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = "Test & Save Endpoint";
    }
  });

  container.querySelector("#ob-pr-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const prInput = container.querySelector("#ob-pr-input");
    const prToken = container.querySelector("#ob-pr-token");
    const prAuto = container.querySelector("#ob-pr-autoapprove");
    const prStatus = container.querySelector("#ob-pr-status");
    const parsed = parsePocketRunnerInput(prInput.value, prToken.value);
    if (!parsed.ok) {
      prInput.setAttribute("aria-invalid", "true");
      prStatus.className = "onboard-status err";
      prStatus.textContent = `Error: ${parsed.error}`;
      prInput.focus();
      return;
    }
    prInput.setAttribute("aria-invalid", "false");
    const btn = container.querySelector("#ob-pr-connect-btn");
    btn.disabled = true;
    btn.textContent = "Connecting…";
    prStatus.className = "onboard-status";
    prStatus.textContent = `Checking ${parsed.mcpUrl}…`;
    try {
      const result = await onConnectPocketRunner({
        ...parsed,
        autoApprove: prAuto.checked,
      });
      prStatus.className = "onboard-status ok";
      prStatus.textContent = result.message;
      const prBadge = container.querySelector("#ob-pr-badge");
      if (prBadge) {
        prBadge.classList.add("done");
        prBadge.textContent = "✓";
      }
    } catch (err) {
      prStatus.className = "onboard-status err";
      prStatus.textContent = `Error: ${err.message}`;
    } finally {
      btn.disabled = false;
      btn.textContent = "Test & Connect";
    }
  });

  container.querySelector("#dismiss-onboarding-btn")?.addEventListener("click", () => onDismissChange(true));
  container.querySelector("#ob-llm-adv-btn")?.addEventListener("click", () => onOpenEndpoints());
  container.querySelector("#ob-pr-adv-btn")?.addEventListener("click", () => onOpenMcp());
  container.querySelectorAll("[data-prompt]").forEach((b) => {
    b.onclick = () => onPickPrompt(b.dataset.prompt);
  });
}
