import {
  escapeHtml,
  isUrlConfigured,
  nextCodeBlockId,
  truncateForContext,
} from "./utils.js";
import {
  extractToolUrlIndex,
  linkifyPlainText,
  renderMarkdown,
  repairTextUrlsFromTools,
  splitThinking,
  stripModelControlTokens,
} from "./markdown.js";
import { renderOnboardingView } from "./onboarding.js";
import {
  TOOL_GROUNDING_RULE,
  compactOlderFailedToolRounds,
  extractTextToolCalls,
  isRecoverableToolParseError,
  isSalvagedCallRunnable,
  looksLikeUnfulfilledToolPromise,
  resolveMappedTool,
  salvageToolCallsFromFcError,
  tryParseToolArguments,
} from "./tool_salvage.js";

// -----------------------------------------------------------------------
// State & Constants (100% system-agnostic defaults)
// -----------------------------------------------------------------------
const STORAGE_PROFILES = "ollitert_webui_profiles_v1";
const STORAGE_ACTIVE_PROFILE = "ollitert_webui_active_profile_v1";
const STORAGE_PARAMS = "ollitert_webui_params_v1";
const STORAGE_CHATS = "ollitert_webui_chats_v1";
const STORAGE_ONBOARDING_DISMISSED = "ollitert_webui_onboarding_dismissed_v1";

const SYSTEM_PRESETS = {
  default: "You are a helpful, accurate, and clear AI assistant.",
  coding: "You are an expert software engineer. Provide clean, idiomatic, runnable code and concise explanations. When MCP tools are available and relevant, use them accurately.",
  concise: "Answer as concisely and directly as possible. Avoid filler and unnecessary preambles.",
  json: "Respond strictly with valid JSON matching the user's requested schema. Do not include markdown fences or commentary."
};

const ENDPOINT_TEMPLATES = {
  ollitert: { name: "OlliteRT (Android)", baseUrl: "http://<your-phone-ip>:8000", token: "", model: "" },
  ollama: { name: "Ollama (Local)", baseUrl: "http://localhost:11434", token: "", model: "" },
  llamacpp: { name: "llama.cpp Server", baseUrl: "http://localhost:8080", token: "", model: "" },
  lmstudio: { name: "LM Studio", baseUrl: "http://localhost:1234", token: "", model: "" }
};

const DEFAULT_PARAMS = {
  preset: "coding",
  systemPrompt: SYSTEM_PRESETS.coding,
  temperature: 0.7,
  topP: 0.95,
  topK: 0,
  maxTokens: 2048,
  repeatPenalty: 1.0,
  seed: "",
  stop: "",
  jsonMode: false,
  maxMcpRounds: 8
};

let serverDefaults = { version: "1.0.0", defaultBaseUrl: "", hasEnvApiKey: false };
let profiles = [];
let activeProfileId = null;
let availableModels = [];
let params = { ...DEFAULT_PARAMS };
let chats = [];
let activeChatId = null;
let mcpServers = [];
let currentAbort = null;
let onboardingDismissed = false;

const $ = (id) => document.getElementById(id);
const messagesEl = $("messages");
const chatListEl = $("chat-list");
const formEl = $("chat-form");
const inputEl = $("chat-input");
const sendBtn = $("send-btn");
const stopBtn = $("stop-btn");

// -----------------------------------------------------------------------
// Persistence helpers
// -----------------------------------------------------------------------
function safeRead(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}
function saveProfiles() {
  localStorage.setItem(STORAGE_PROFILES, JSON.stringify(profiles));
  if (activeProfileId) localStorage.setItem(STORAGE_ACTIVE_PROFILE, activeProfileId);
}
function saveParams() {
  localStorage.setItem(STORAGE_PARAMS, JSON.stringify(params));
}
function saveChats() {
  localStorage.setItem(STORAGE_CHATS, JSON.stringify(chats));
}

function uid() {
  return crypto.randomUUID ? crypto.randomUUID() : `id_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function getActiveProfile() {
  return profiles.find((p) => p.id === activeProfileId) || profiles[0] || null;
}

function getActiveChat() {
  return chats.find((c) => c.id === activeChatId) || null;
}

function proxyHeaders(profile, extra = {}) {
  const h = { ...extra };
  if (profile?.baseUrl) h["X-Target-Base-URL"] = profile.baseUrl.replace(/\/+$/, "");
  if (profile?.token) h["Authorization"] = `Bearer ${profile.token}`;
  return h;
}


// -----------------------------------------------------------------------
// Accessible Copy Buttons (Invoker Commands + Fallback)
// -----------------------------------------------------------------------
const copyTimers = new WeakMap();
let lastCopyAnnouncement = "";

function reportCopy(button, ok) {
  const tip = button.nextElementSibling;
  clearTimeout(copyTimers.get(button));
  button.removeAttribute("data-copied");
  button.removeAttribute("data-failed");
  let message = ok ? "Copied" : "Copy failed";
  if (message === lastCopyAnnouncement) message += "\u00A0";
  lastCopyAnnouncement = message;
  if (tip) tip.textContent = "";
  void button.offsetWidth;
  button.setAttribute(ok ? "data-copied" : "data-failed", "");
  if (tip) requestAnimationFrame(() => (tip.textContent = message));
  copyTimers.set(button, setTimeout(() => {
    button.removeAttribute("data-copied");
    button.removeAttribute("data-failed");
    if (tip) tip.textContent = "";
  }, 2000));
}

async function copyCode(button, target) {
  const text = target.innerText.trim();
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    reportCopy(button, true);
  } catch {
    reportCopy(button, false);
  }
}

if ("CommandEvent" in window) {
  document.addEventListener("command", (event) => {
    if (event.command === "--copy") copyCode(event.source, event.target);
  }, true);
} else {
  document.addEventListener("click", (event) => {
    if (event.defaultPrevented) return;
    const button = event.target.closest('button[command="--copy"]');
    if (!button) return;
    const target = document.getElementById(button.getAttribute("commandfor"));
    if (target) copyCode(button, target);
  });
}

// Native <dialog> progressive enhancement fallbacks
function wireDialogFallback(btnId, dialogId, onBeforeOpen) {
  const btn = $(btnId);
  const dlg = $(dialogId);
  if (!("commandForElement" in HTMLButtonElement.prototype)) {
    btn.addEventListener("click", () => {
      onBeforeOpen?.();
      dlg.showModal();
    });
  } else {
    btn.addEventListener("click", () => onBeforeOpen?.());
  }
  if (!("closedBy" in HTMLDialogElement.prototype)) {
    const outside = (e, d) => {
      const r = d.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    dlg.addEventListener("pointerdown", (e) => { pressedOutside = outside(e, dlg); });
    dlg.addEventListener("pointerup", (e) => { if (pressedOutside && outside(e, dlg)) dlg.close(); });
  }
}

// -----------------------------------------------------------------------
// Profiles & Model Auto-Discovery
// -----------------------------------------------------------------------
function renderProfileSelectors() {
  const sel = $("profile-select");
  sel.innerHTML = "";
  for (const p of profiles) {
    const opt = document.createElement("option");
    opt.value = p.id;
    opt.textContent = p.name;
    if (p.id === activeProfileId) opt.selected = true;
    sel.append(opt);
  }
  const active = getActiveProfile();
  const configured = isUrlConfigured(active?.baseUrl);
  $("setup-banner").hidden = configured;
  renderModelSelect();
  renderProfilesList();
}

function renderModelSelect() {
  const sel = $("model-select");
  const active = getActiveProfile();
  sel.innerHTML = "";

  const list = [...availableModels];
  if (active?.model && !list.includes(active.model)) {
    list.unshift(active.model);
  }
  if (list.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "No models discovered";
    sel.append(opt);
    return;
  }
  for (const id of list) {
    const opt = document.createElement("option");
    opt.value = id;
    opt.textContent = id;
    if (id === active?.model) opt.selected = true;
    sel.append(opt);
  }
  if (active && !active.model && list.length > 0) {
    active.model = list[0];
    saveProfiles();
  }
}

function renderProfilesList() {
  const list = $("profiles-list");
  list.innerHTML = "";
  for (const p of profiles) {
    const card = document.createElement("div");
    card.className = "card";
    card.innerHTML = `
      <div class="card-row">
        <div>
          <strong>${escapeHtml(p.name)}</strong>
          ${p.id === activeProfileId ? '<span class="badge accent" style="margin-left:6px;">Active</span>' : ""}
          <div class="muted" style="font-family:var(--font-mono);margin-top:2px;">${escapeHtml(p.baseUrl || "(URL not set)")}</div>
        </div>
        <div style="display:flex;gap:6px;">
          <button type="button" class="btn sm" data-use="${p.id}">Use</button>
          <button type="button" class="btn sm" data-edit="${p.id}">Edit</button>
          ${profiles.length > 1 ? `<button type="button" class="btn sm danger" data-del="${p.id}">Delete</button>` : ""}
        </div>
      </div>`;
    list.append(card);
  }

  list.querySelectorAll("[data-use]").forEach((b) => {
    b.onclick = () => {
      activeProfileId = b.dataset.use;
      saveProfiles();
      availableModels = [];
      renderProfileSelectors();
      discoverModels();
      pollHealth();
    };
  });
  list.querySelectorAll("[data-edit]").forEach((b) => {
    b.onclick = () => {
      const p = profiles.find((x) => x.id === b.dataset.edit);
      if (!p) return;
      $("pf-id").value = p.id;
      $("pf-name").value = p.name;
      $("pf-url").value = p.baseUrl;
      $("pf-token").value = p.token || "";
      $("pf-model").value = p.model || "";
      $("profile-form-title").textContent = `Edit: ${p.name}`;
      $("pf-cancel-edit").hidden = false;
    };
  });
  list.querySelectorAll("[data-del]").forEach((b) => {
    b.onclick = () => {
      profiles = profiles.filter((x) => x.id !== b.dataset.del);
      if (activeProfileId === b.dataset.del) activeProfileId = profiles[0]?.id || null;
      saveProfiles();
      renderProfileSelectors();
      discoverModels();
      pollHealth();
    };
  });
}

async function discoverModels() {
  const active = getActiveProfile();
  if (!isUrlConfigured(active?.baseUrl)) {
    availableModels = [];
    renderModelSelect();
    return;
  }
  try {
    const res = await fetch("/api/proxy/v1/models", { headers: proxyHeaders(active) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const ids = (data.data || data.models || []).map((m) => m.id || m.name).filter(Boolean);
    availableModels = ids;
    if (ids.length > 0 && (!active.model || !ids.includes(active.model))) {
      active.model = ids[0];
      saveProfiles();
    }
    renderModelSelect();
  } catch {
    renderModelSelect();
  }
}

async function pollHealth() {
  const active = getActiveProfile();
  const dot = $("status-dot");
  const text = $("status-text");
  const tpsPill = $("tps-pill");
  const ctxPill = $("ctx-pill");

  if (!isUrlConfigured(active?.baseUrl)) {
    dot.className = "dot";
    text.textContent = "Not Configured";
    tpsPill.hidden = true;
    ctxPill.hidden = true;
    return;
  }

  // First try OlliteRT rich metrics endpoint
  try {
    const res = await fetch("/api/proxy/health?metrics=true", { headers: proxyHeaders(active) });
    if (res.ok) {
      const data = await res.json();
      if (data && typeof data.status === "string") {
        dot.className = "dot " + (data.status === "ok" ? "ok" : "loading");
        const accel = data.accelerator ? ` · ${data.accelerator}` : "";
        const mtp = data.speculative_decoding_enabled ? " · MTP" : "";
        text.textContent = `${data.status.toUpperCase()}${accel}${mtp}`;

        const m = data.metrics || {};
        if (typeof m.decode_tokens_per_second === "number" && m.decode_tokens_per_second > 0) {
          tpsPill.hidden = false;
          $("tps-val").textContent = `${m.decode_tokens_per_second.toFixed(1)} (peak ${(m.decode_tokens_per_second_peak || m.decode_tokens_per_second).toFixed(1)})`;
        } else {
          tpsPill.hidden = true;
        }
        if (typeof m.context_utilization_percent === "number") {
          ctxPill.hidden = false;
          $("ctx-val").textContent = `${m.context_utilization_percent.toFixed(1)}%`;
        } else {
          ctxPill.hidden = true;
        }
        return;
      }
    }
  } catch { /* fall back to /v1/models check */ }

  // Generic OpenAI-compatible check (Ollama / llama.cpp / LM Studio)
  tpsPill.hidden = true;
  ctxPill.hidden = true;
  try {
    const res = await fetch("/api/proxy/v1/models", { headers: proxyHeaders(active) });
    if (res.ok) {
      dot.className = "dot ok";
      text.textContent = "ONLINE";
    } else {
      dot.className = "dot err";
      text.textContent = `HTTP ${res.status}`;
    }
  } catch {
    dot.className = "dot err";
    text.textContent = "Offline";
  }
}

// -----------------------------------------------------------------------
// MCP Manager
// -----------------------------------------------------------------------
async function loadMcpServers() {
  try {
    const res = await fetch("/api/mcp/servers");
    if (!res.ok) return;
    const data = await res.json();
    mcpServers = data.servers || [];
    updateMcpBadge();
    renderMcpServersList();
  } catch { /* ignore */ }
}

function getEnabledOpenAiTools() {
  const tools = [];
  const toolMap = new Map();
  for (const srv of mcpServers) {
    if (!srv.config?.enabled || srv.status !== "connected") continue;
    const disabled = new Set(srv.config.disabledTools || []);
    for (const t of srv.tools || []) {
      if (disabled.has(t.name)) continue;
      const safeName = `${srv.name}__${t.name}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
      toolMap.set(safeName, {
        server: srv.name,
        tool: t.name,
        autoApprove: Boolean(srv.config.autoApprove)
      });
      tools.push({
        type: "function",
        function: {
          name: safeName,
          description: t.description || `Tool ${t.name} from MCP server ${srv.name}`,
          parameters: t.inputSchema || { type: "object", properties: {} }
        }
      });
    }
  }
  return { tools, toolMap };
}

function updateMcpBadge() {
  const { tools } = getEnabledOpenAiTools();
  const badge = $("mcp-count-badge");
  badge.textContent = tools.length ? `${tools.length} tool${tools.length === 1 ? "" : "s"}` : "0";
  badge.className = "badge" + (tools.length ? " ok" : "");
}

function renderMcpServersList() {
  const box = $("mcp-servers-list");
  box.innerHTML = "";
  if (mcpServers.length === 0) {
    box.innerHTML = `<div class="muted">No MCP servers configured yet. Add a local <code>stdio</code> or remote <code>HTTP</code> server below.</div>`;
    return;
  }

  for (const srv of mcpServers) {
    const cfg = srv.config || {};
    const disabledSet = new Set(cfg.disabledTools || []);
    const dotCls = srv.status === "connected" ? "ok" : srv.status === "error" ? "err" : "";
    const enabledToolsCount = (srv.tools || []).filter((t) => !disabledSet.has(t.name)).length;

    const card = document.createElement("div");
    card.className = "card";

    const endpointInfo = cfg.transport === "http"
      ? cfg.url
      : `${cfg.command || ""} ${(cfg.args || []).join(" ")}`.trim();

    card.innerHTML = `
      <div class="card-row">
        <div style="display:flex;align-items:center;gap:8px;min-width:0;">
          <span class="dot ${dotCls}"></span>
          <strong>${escapeHtml(srv.name)}</strong>
          <span class="badge">${escapeHtml(cfg.transport || "stdio")}</span>
          <span class="badge ${srv.status === "connected" ? "ok" : srv.status === "error" ? "err" : ""}">${escapeHtml(srv.status)}</span>
        </div>
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          <label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;cursor:pointer;">
            <input type="checkbox" data-mcp-enable="${escapeHtml(srv.name)}" ${cfg.enabled ? "checked" : ""} /> Enabled
          </label>
          <label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;cursor:pointer;">
            <input type="checkbox" data-mcp-auto="${escapeHtml(srv.name)}" ${cfg.autoApprove ? "checked" : ""} /> Auto-Approve
          </label>
          <button type="button" class="btn sm" data-mcp-refresh="${escapeHtml(srv.name)}">↻</button>
          <button type="button" class="btn sm danger" data-mcp-del="${escapeHtml(srv.name)}">Delete</button>
        </div>
      </div>
      <div class="muted" style="font-family:var(--font-mono);overflow-wrap:anywhere;">${escapeHtml(endpointInfo)}</div>
      ${srv.error ? `<div class="err-text">Error: ${escapeHtml(srv.error)}</div>` : ""}
    `;

    if ((srv.tools || []).length > 0) {
      const det = document.createElement("details");
      det.innerHTML = `<summary class="muted" style="cursor:pointer;">Tools (${enabledToolsCount} / ${srv.tools.length} enabled)</summary>`;
      const list = document.createElement("div");
      list.className = "mcp-tools-list";
      for (const t of srv.tools) {
        const row = document.createElement("label");
        row.className = "mcp-tool-item";
        row.innerHTML = `
          <input type="checkbox" data-tool-srv="${escapeHtml(srv.name)}" data-tool-name="${escapeHtml(t.name)}" ${!disabledSet.has(t.name) ? "checked" : ""} />
          <div><code>${escapeHtml(t.name)}</code>${t.description ? ` — <span class="muted">${escapeHtml(t.description)}</span>` : ""}</div>`;
        list.append(row);
      }
      det.append(list);
      card.append(det);
    }

    box.append(card);
  }

  box.querySelectorAll("[data-mcp-enable]").forEach((el) => {
    el.onchange = async () => {
      await fetch(`/api/mcp/servers/${encodeURIComponent(el.dataset.mcpEnable)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: el.checked })
      });
      await loadMcpServers();
    };
  });

  box.querySelectorAll("[data-mcp-auto]").forEach((el) => {
    el.onchange = async () => {
      await fetch(`/api/mcp/servers/${encodeURIComponent(el.dataset.mcpAuto)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ autoApprove: el.checked })
      });
      await loadMcpServers();
    };
  });

  box.querySelectorAll("[data-mcp-refresh]").forEach((btn) => {
    btn.onclick = async () => {
      btn.disabled = true;
      await fetch(`/api/mcp/servers/${encodeURIComponent(btn.dataset.mcpRefresh)}/refresh`, { method: "POST" });
      await loadMcpServers();
    };
  });

  box.querySelectorAll("[data-mcp-del]").forEach((btn) => {
    btn.onclick = async () => {
      await fetch(`/api/mcp/servers/${encodeURIComponent(btn.dataset.mcpDel)}`, { method: "DELETE" });
      await loadMcpServers();
    };
  });

  box.querySelectorAll("[data-tool-srv]").forEach((el) => {
    el.onchange = async () => {
      const srvName = el.dataset.toolSrv;
      const srv = mcpServers.find((s) => s.name === srvName);
      if (!srv) return;
      const set = new Set(srv.config.disabledTools || []);
      if (el.checked) set.delete(el.dataset.toolName);
      else set.add(el.dataset.toolName);
      await fetch(`/api/mcp/servers/${encodeURIComponent(srvName)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ disabledTools: [...set] })
      });
      await loadMcpServers();
    };
  });
}

// -----------------------------------------------------------------------
// Chat Rendering, Power Actions (Edit/Regen/Delete), Context Estimate
// -----------------------------------------------------------------------
function updateContextEstimate() {
  const chat = getActiveChat();
  let chars = (params.systemPrompt || "").length;
  for (const m of chat?.messages || []) {
    chars += (m.content || "").length + (m.reasoning || "").length;
    for (const tc of m.toolExecutions || []) {
      chars += JSON.stringify(tc.arguments || {}).length + (tc.resultText || "").length;
    }
  }
  const approxTokens = Math.ceil(chars / 3.8);
  $("ctx-estimate").textContent = `~${approxTokens.toLocaleString()} tokens in chat`;
}

function createChat() {
  const chat = { id: uid(), title: "New chat", createdAt: Date.now(), messages: [] };
  chats.unshift(chat);
  activeChatId = chat.id;
  saveChats();
  renderChatList();
  renderMessages();
  inputEl.focus();
  return chat;
}

function renderChatList() {
  chatListEl.innerHTML = "";
  for (const chat of chats) {
    const row = document.createElement("div");
    row.className = "chat-item" + (chat.id === activeChatId ? " active" : "");

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "chat-item-title";
    btn.textContent = chat.title;
    btn.onclick = () => {
      activeChatId = chat.id;
      $("sidebar").classList.remove("open");
      renderChatList();
      renderMessages();
    };

    const del = document.createElement("button");
    del.type = "button";
    del.className = "chat-item-del";
    del.setAttribute("aria-label", `Delete ${chat.title}`);
    del.textContent = "×";
    del.onclick = (e) => {
      e.stopPropagation();
      chats = chats.filter((c) => c.id !== chat.id);
      if (activeChatId === chat.id) activeChatId = chats[0]?.id || null;
      saveChats();
      renderChatList();
      renderMessages();
    };

    row.append(btn, del);
    chatListEl.append(row);
  }
}

function renderSingleToolCardHtml(ex, i) {
  if (!ex) return "";
  const cls = ex.status === "done" ? "done" : ex.status === "error" || ex.status === "denied" ? "error" : "pending";
  const badgeCls = ex.status === "done" ? "ok" : ex.status === "error" || ex.status === "denied" ? "err" : "warn";
  const statusText = ex.status === "done" ? `Done · ${ex.elapsedMs ?? 0}ms`
    : ex.status === "running" ? "Running…"
    : ex.status === "pending" ? "Awaiting approval"
    : ex.status === "denied" ? "Denied"
    : "Error";
  const argsObj = ex.arguments && typeof ex.arguments === "object" && !Array.isArray(ex.arguments) ? ex.arguments : null;
  const argsStr = typeof ex.arguments === "string" ? ex.arguments : JSON.stringify(ex.arguments || {}, null, 2);
  const repairedBadge = ex.jsonRepaired
    ? `<span class="badge warn" title="Escaped unescaped newlines/control chars in model JSON">JSON repaired</span>`
    : "";

  let argsHtml = `<pre class="tool-pre">${escapeHtml(argsStr)}</pre>`;
  if (argsObj && typeof argsObj.code === "string" && argsObj.code.length > 0) {
    const lang = escapeHtml(String(argsObj.language || "code"));
    const codeId = nextCodeBlockId();
    const stdinVal = argsObj.input ?? argsObj.stdin ?? "";
    argsHtml =
      `<div class="code-block" style="margin:0;">` +
        `<div class="code-header">` +
          `<span>${lang}</span>` +
          `<span class="copy">` +
            `<button type="button" class="copy-button" command="--copy" commandfor="${codeId}" aria-label="Copy tool code">Copy</button>` +
            `<span class="tip" role="status"></span>` +
          `</span>` +
        `</div>` +
        `<pre tabindex="0"><code id="${codeId}">${escapeHtml(argsObj.code.replace(/\n$/, ""))}</code></pre>` +
      `</div>` +
      (stdinVal ? `<div><div class="tool-stdin-label">stdin</div><pre class="tool-pre">${escapeHtml(String(stdinVal))}</pre></div>` : "");
  }

  return `
    <div class="tool-card ${cls}" data-tool-card-idx="${i}">
      <div class="tool-card-head">
        <div class="tool-card-title">
          <span class="badge accent">${escapeHtml(ex.server)}</span>
          <strong>${escapeHtml(ex.tool)}</strong>
          ${repairedBadge}
        </div>
        <span class="badge ${badgeCls}">${escapeHtml(statusText)}</span>
      </div>
      <div class="tool-card-body">
        ${argsHtml}
        ${ex.resultText !== undefined ? `
          <details ${ex.status === "error" || ex.tool === "code_compiler" ? "open" : ""}>
            <summary class="muted" style="cursor:pointer;">Tool output</summary>
            <pre class="tool-pre" style="margin-top:6px;">${linkifyPlainText(ex.resultText)}</pre>
          </details>` : ""}
      </div>
    </div>`;
}

function renderToolExecutionsHtml(executions = []) {
  if (!executions.length) return "";
  return `<div class="tool-cards">${executions.map((ex, i) => renderSingleToolCardHtml(ex, i)).join("")}</div>`;
}

function renderStreamingToolsHtml(liveTools = []) {
  if (!liveTools.length) return "";
  return `<div class="tool-cards">${liveTools.map((tc) => {
    const name = tc.function?.name || "tool";
    const argLen = (tc.function?.arguments || "").length;
    const preview = (tc.function?.arguments || "").slice(-220);
    return `
      <div class="tool-card streaming">
        <div class="tool-card-head">
          <div class="tool-card-title">
            <span class="badge accent">MCP</span>
            <strong>${escapeHtml(name)}</strong>
          </div>
          <span class="badge accent">Streaming args (${argLen} chars)…</span>
        </div>
        ${preview ? `<div class="tool-card-body"><pre class="tool-pre">${escapeHtml(preview)}</pre></div>` : ""}
      </div>`;
  }).join("")}</div>`;
}

function renderDiagnosticsHtml(diag) {
  if (!diag?.rounds?.length) return "";
  const rounds = diag.rounds;
  const last = rounds[rounds.length - 1];
  const stopReason = diag.stopReason || last?.finishReason || "stop";
  const badgeCls = stopReason === "stop" || stopReason === "done" ? "ok"
    : stopReason === "length" || stopReason === "max_rounds" || stopReason === "stalled" ? "warn"
    : "err";
  const renderStatusCell = (r) => {
    const raw = r.statusNote || r.proxyError || (r.streamInterrupted ? "interrupted" : "ok");
    if (raw.length <= 96) return escapeHtml(raw);
    const shortLabel = raw.slice(0, 88).replace(/\s+\S*$/, "") + "…";
    return (
      `<details class="diag-err-details">` +
        `<summary>${escapeHtml(shortLabel)}</summary>` +
        `<pre>${escapeHtml(raw)}</pre>` +
      `</details>`
    );
  };
  const rows = rounds.map((r) => `
    <tr>
      <td data-label="Round">#${r.round}</td>
      <td data-label="finish_reason">${escapeHtml(r.finishReason || "—")}</td>
      <td data-label="[DONE]">${r.receivedDone ? "yes" : "no"}</td>
      <td data-label="Tools">${r.toolCallCount}${r.usedTextToolFallback ? " (text)" : ""}${r.recoveredFromFcError ? " (recovered)" : ""}</td>
      <td data-label="In/Out tok">${r.promptTokens ?? "—"} / ${r.completionTokens ?? "—"}</td>
      <td data-label="TTFT">${r.ttftSec}s</td>
      <td class="diag-status-col" data-label="Status">${renderStatusCell(r)}</td>
    </tr>`).join("");
  return `
    <details class="diag-details">
      <summary>
        <span>Stream details · ${rounds.length} round${rounds.length === 1 ? "" : "s"}</span>
        <span class="badge ${badgeCls}">${escapeHtml(stopReason)}</span>
      </summary>
      <div class="diag-table-wrap" tabindex="0" role="region" aria-label="Stream round diagnostics">
        <table class="diag-table">
          <thead>
            <tr>
              <th>Round</th>
              <th>finish_reason</th>
              <th>[DONE]</th>
              <th>Tools</th>
              <th>In/Out tok</th>
              <th>TTFT</th>
              <th class="diag-status-col">Status</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </details>`;
}

function renderAssistantBubbleContent(msg, msgIndex = -1) {
  const urlIndex = msg.toolExecutions?.length ? extractToolUrlIndex(msg.toolExecutions) : null;
  let html = "";

  if (Array.isArray(msg.steps) && msg.steps.length > 0) {
    let openToolCards = [];
    const flushToolCards = () => {
      if (!openToolCards.length) return;
      html += `<div class="tool-cards">${openToolCards.join("")}</div>`;
      openToolCards = [];
    };

    for (const step of msg.steps) {
      if (step.type === "tool") {
        const ex = msg.toolExecutions?.[step.execIndex];
        if (ex) openToolCards.push(renderSingleToolCardHtml(ex, step.execIndex));
        continue;
      }
      flushToolCards();
      if (step.type === "thinking" && step.text) {
        const label = step.seconds ? `Thinking (${step.seconds.toFixed(1)}s)` : "Thinking";
        html += `<details class="thinking-block"><summary>${escapeHtml(label)}</summary><div class="thinking-body">${escapeHtml(step.text)}</div></details>`;
      } else if (step.type === "text" && step.text) {
        html += renderMarkdown(step.text, urlIndex, step.repairedUrls || msg.repairedUrls || null);
      } else if (step.type === "note" && step.text) {
        html += `<div class="step-note ${escapeHtml(step.level || "info")}"><span>${escapeHtml(step.text)}</span></div>`;
      }
    }
    flushToolCards();
  } else {
    // Backward-compatible rendering for messages saved before chronological steps existed
    const { reasoning, body } = splitThinking(msg.content || "", msg.reasoning || "");
    if (reasoning) {
      const label = msg.thinkSeconds ? `Thinking (${msg.thinkSeconds.toFixed(1)}s)` : "Thinking";
      html += `<details class="thinking-block"><summary>${escapeHtml(label)}</summary><div class="thinking-body">${escapeHtml(reasoning)}</div></details>`;
    }
    if (msg.toolExecutions?.length) {
      html += renderToolExecutionsHtml(msg.toolExecutions);
    }
    html += renderMarkdown(body, urlIndex, msg.repairedUrls || null);
  }

  if (msg._streamingTools?.length) {
    html += renderStreamingToolsHtml(msg._streamingTools);
  }

  if (msg.stopBanner?.text) {
    const continueBtnHtml = msgIndex >= 0
      ? `<button type="button" class="btn sm primary" data-continue-msg="${msgIndex}">Continue</button>`
      : "";
    html += `<div class="step-note ${escapeHtml(msg.stopBanner.level || "warn")}"><span>${escapeHtml(msg.stopBanner.text)}</span>${continueBtnHtml}</div>`;
  }

  if (msg.diagnostics?.rounds?.length) {
    html += renderDiagnosticsHtml(msg.diagnostics);
  }

  if (!html) html = `<span class="muted">…</span>`;
  return html;
}

function renderMessages() {
  const chat = getActiveChat();
  const active = getActiveProfile();
  messagesEl.innerHTML = "";
  updateContextEstimate();

  if (!chat || chat.messages.length === 0) {
    onboardingDismissed = Boolean(safeRead(STORAGE_ONBOARDING_DISMISSED, false));
    renderOnboardingView(messagesEl, {
      activeProfile: active,
      mcpServers,
      endpointTemplates: ENDPOINT_TEMPLATES,
      onboardingDismissed,
      onDismissChange: (dismissed) => {
        onboardingDismissed = Boolean(dismissed);
        localStorage.setItem(STORAGE_ONBOARDING_DISMISSED, JSON.stringify(onboardingDismissed));
        renderMessages();
      },
      onSaveAndTestEndpoint: async ({ name, baseUrl, token }) => {
        const probeProfile = {
          id: active?.id || uid(),
          name: name || active?.name || "Local LLM",
          baseUrl,
          token,
          model: active?.model || "",
        };
        const res = await fetch("/api/proxy/v1/models", {
          headers: proxyHeaders(probeProfile),
        });
        if (!res.ok) {
          let detail = `HTTP ${res.status}`;
          try {
            const errJson = await res.json();
            if (errJson?.error) detail = typeof errJson.error === "string" ? errJson.error : (errJson.error.message || detail);
          } catch {}
          throw new Error(`Could not reach ${baseUrl}/v1/models (${detail})`);
        }
        const data = await res.json();
        const models = Array.isArray(data?.data) ? data.data.map((m) => m.id).filter(Boolean) : [];
        if (active) {
          if (name) active.name = name;
          active.baseUrl = baseUrl;
          active.token = token;
          if (models.length && (!active.model || !models.includes(active.model))) {
            active.model = models[0];
          }
        } else {
          probeProfile.model = models[0] || "";
          profiles.push(probeProfile);
          activeProfileId = probeProfile.id;
        }
        saveProfiles();
        renderProfileSelectors();
        await Promise.all([discoverModels(), pollHealth()]);
        const summary = models.length
          ? `Connected! Discovered ${models.length} model(s): ${models.slice(0, 3).join(", ")}${models.length > 3 ? "…" : ""}`
          : "Connected! Server responded to /v1/models.";
        return { message: summary, models };
      },
      onConnectPocketRunner: async ({ serverName, baseUrl, mcpUrl, headers, autoApprove }) => {
        // Optional non-fatal /health probe for nice language summary
        let langsNote = "";
        try {
          const hRes = await fetch("/api/proxy/health", {
            headers: {
              "X-Target-Base-URL": baseUrl,
              ...(headers?.Authorization ? { Authorization: headers.Authorization } : {}),
            },
          });
          if (hRes.ok) {
            const health = await hRes.json();
            if (Array.isArray(health?.languages) && health.languages.length) {
              langsNote = ` · Languages: ${health.languages.join(", ")}`;
            }
          }
        } catch {}

        const res = await fetch("/api/mcp/servers", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: serverName,
            config: {
              transport: "http",
              url: mcpUrl,
              headers: headers || {},
              enabled: true,
              autoApprove: Boolean(autoApprove),
            },
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          throw new Error(data?.error || `HTTP ${res.status}`);
        }
        if (data?.error) {
          throw new Error(data.error);
        }
        await loadMcpServers();
        const toolCount = Array.isArray(data?.tools) ? data.tools.length : 0;
        const toolNames = Array.isArray(data?.tools) ? data.tools.map((t) => t.name).join(", ") : "";
        return {
          message: `Connected "${serverName}" (${toolCount} tools${toolNames ? `: ${toolNames}` : ""})${langsNote}`,
        };
      },
      onPickPrompt: (prompt) => {
        inputEl.value = prompt;
        autoResize();
        formEl.requestSubmit();
      },
      onOpenEndpoints: () => {
        renderProfilesList();
        $("endpoints-dialog").showModal();
      },
      onOpenMcp: () => {
        loadMcpServers();
        $("mcp-dialog").showModal();
      },
    });
    return;
  }

  chat.messages.forEach((m, idx) => appendMessageDom(m, idx));
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function appendMessageDom(msg, index) {
  const wrap = document.createElement("div");
  wrap.className = `msg-wrap ${msg.role}`;

  const meta = document.createElement("div");
  meta.className = "msg-meta";
  const left = document.createElement("span");
  left.textContent = msg.role === "user" ? "You" : (msg.model || getActiveProfile()?.model || "Assistant");

  const right = document.createElement("div");
  right.style.cssText = "display:flex;align-items:center;gap:8px;";

  const statsSpan = document.createElement("span");
  statsSpan.className = "msg-stats";
  statsSpan.textContent = msg.stats || "";

  const actions = document.createElement("span");
  actions.className = "msg-actions";

  if (msg.role === "user") {
    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "msg-action-btn";
    editBtn.textContent = "Edit";
    editBtn.onclick = () => startInlineEdit(wrap, bubble, index);
    actions.append(editBtn);
  } else {
    const contBtn = document.createElement("button");
    contBtn.type = "button";
    contBtn.className = "msg-action-btn";
    contBtn.textContent = "Continue";
    contBtn.title = "Continue generation or run the next tool step";
    contBtn.onclick = () => continueAssistantTurn(index);
    actions.append(contBtn);

    const regenBtn = document.createElement("button");
    regenBtn.type = "button";
    regenBtn.className = "msg-action-btn";
    regenBtn.textContent = "Regenerate";
    regenBtn.onclick = () => regenerateFrom(index);
    actions.append(regenBtn);
  }

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "msg-action-btn";
  copyBtn.textContent = "Copy";
  copyBtn.onclick = async () => {
    try {
      await navigator.clipboard.writeText(msg.content || "");
      copyBtn.textContent = "Copied";
      setTimeout(() => (copyBtn.textContent = "Copy"), 1500);
    } catch { /* ignore */ }
  };
  actions.append(copyBtn);

  const delBtn = document.createElement("button");
  delBtn.type = "button";
  delBtn.className = "msg-action-btn danger";
  delBtn.textContent = "Delete";
  delBtn.onclick = () => {
    const chat = getActiveChat();
    if (!chat || currentAbort) return;
    chat.messages.splice(index, 1);
    saveChats();
    renderMessages();
  };
  actions.append(delBtn);

  right.append(statsSpan, actions);
  meta.append(left, right);

  const bubble = document.createElement("div");
  bubble.className = "msg-bubble";
  bubble.innerHTML = msg.role === "user"
    ? `<p>${linkifyPlainText(msg.content).replace(/\n/g, "<br>")}</p>`
    : renderAssistantBubbleContent(msg, index);

  wrap.append(meta, bubble);
  messagesEl.append(wrap);
  return { wrap, meta, statsSpan, bubble };
}

function startInlineEdit(wrap, bubble, index) {
  if (currentAbort) return;
  const chat = getActiveChat();
  const msg = chat?.messages[index];
  if (!msg) return;

  bubble.innerHTML = `
    <div class="inline-edit">
      <textarea>${escapeHtml(msg.content)}</textarea>
      <div class="inline-edit-actions">
        <button type="button" class="btn sm" data-cancel>Cancel</button>
        <button type="button" class="btn primary sm" data-save>Save &amp; Resend</button>
      </div>
    </div>`;
  const ta = bubble.querySelector("textarea");
  ta.focus();
  bubble.querySelector("[data-cancel]").onclick = () => renderMessages();
  bubble.querySelector("[data-save]").onclick = () => {
    const nextText = ta.value.trim();
    if (!nextText) return;
    msg.content = nextText;
    chat.messages = chat.messages.slice(0, index + 1);
    saveChats();
    renderMessages();
    runAssistantTurn(chat);
  };
}

function regenerateFrom(assistantIndex) {
  if (currentAbort) return;
  const chat = getActiveChat();
  if (!chat) return;
  chat.messages = chat.messages.slice(0, assistantIndex);
  saveChats();
  renderMessages();
  runAssistantTurn(chat);
}


function buildOpenAiMessages(chatMessages, hasTools = false) {
  const out = [];
  const baseSys = params.systemPrompt.trim();
  const sysParts = [];
  if (baseSys) sysParts.push(baseSys);
  if (hasTools) sysParts.push(TOOL_GROUNDING_RULE);
  if (sysParts.length) {
    out.push({ role: "system", content: sysParts.join("\n\n") });
  }

  const toSafeFnName = (ex) =>
    ex.fnName || `${ex.server || "mcp"}__${ex.tool || "tool"}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);

  const compactArgsString = (args) => {
    if (typeof args === "string") return truncateForContext(args, 1200);
    try {
      const json = JSON.stringify(args || {});
      if (json.length <= 1200) return json;
      // Preserve valid JSON structure by truncating large string values inside the object
      const trimmed = {};
      for (const [k, v] of Object.entries(args || {})) {
        trimmed[k] = typeof v === "string" ? truncateForContext(v, 900) : v;
      }
      return JSON.stringify(trimmed);
    } catch {
      return "{}";
    }
  };

  for (const m of chatMessages) {
    if (m.role === "user") {
      out.push({ role: "user", content: m.content });
      continue;
    }
    if (m.role !== "assistant") continue;

    const execs = Array.isArray(m.toolExecutions) ? m.toolExecutions : [];
    if (execs.length === 0) {
      const { body } = splitThinking(m.content || "", m.reasoning || "");
      out.push({ role: "assistant", content: body || m.content || "" });
      continue;
    }

    if (!hasTools) {
      // Tools are currently disabled; inline a concise summary so we don't emit orphan tool roles
      const { body } = splitThinking(m.content || "", m.reasoning || "");
      const summaryLines = execs.map((ex) => {
        const st = ex.status === "error" ? "ERROR" : ex.status || "done";
        return `[Tool ${ex.tool} (${st}): ${truncateForContext(ex.resultText || "", 400)}]`;
      });
      out.push({
        role: "assistant",
        content: [...summaryLines, body || m.content || ""].filter(Boolean).join("\n\n")
      });
      continue;
    }

    // Preserve chronological tool_calls + tool results across turns so follow-ups retain exact errors/code
    if (Array.isArray(m.steps) && m.steps.length > 0) {
      let pendingText = [];
      let pendingTools = [];

      const flushTools = () => {
        if (!pendingTools.length) return;
        const callObjs = pendingTools.map((ex, idx) => ({
          id: ex.id || `call_hist_${idx}`,
          type: "function",
          function: {
            name: toSafeFnName(ex),
            arguments: compactArgsString(ex.arguments)
          }
        }));
        out.push({
          role: "assistant",
          content: pendingText.join("\n\n"),
          tool_calls: callObjs
        });
        pendingTools.forEach((ex, idx) => {
          out.push({
            role: "tool",
            tool_call_id: callObjs[idx].id,
            name: callObjs[idx].function.name,
            content: truncateForContext(ex.resultText ?? "", 900)
          });
        });
        pendingText = [];
        pendingTools = [];
      };

      for (const step of m.steps) {
        if (step.type === "text" && step.text?.trim()) {
          if (pendingTools.length) flushTools();
          pendingText.push(step.text.trim());
        } else if (step.type === "tool") {
          const ex = execs[step.execIndex];
          if (ex) pendingTools.push(ex);
        }
      }
      flushTools();
      if (pendingText.length) {
        out.push({ role: "assistant", content: pendingText.join("\n\n") });
      }
    } else {
      // Legacy saved message without steps array
      const callObjs = execs.map((ex, idx) => ({
        id: ex.id || `call_hist_${idx}`,
        type: "function",
        function: {
          name: toSafeFnName(ex),
          arguments: compactArgsString(ex.arguments)
        }
      }));
      out.push({ role: "assistant", content: "", tool_calls: callObjs });
      execs.forEach((ex, idx) => {
        out.push({
          role: "tool",
          tool_call_id: callObjs[idx].id,
          name: callObjs[idx].function.name,
          content: truncateForContext(ex.resultText ?? "", 900)
        });
      });
      const { body } = splitThinking(m.content || "", m.reasoning || "");
      if (body) out.push({ role: "assistant", content: body });
    }
  }
  return out;
}

function askUserToolApproval(bubble, execIndex) {
  return new Promise((resolve) => {
    const card = bubble.querySelector(`[data-tool-card-idx="${execIndex}"] .tool-card-body`);
    if (!card) return resolve(false);
    const bar = document.createElement("div");
    bar.className = "tool-approval-bar";
    bar.innerHTML = `
      <button type="button" class="btn ok sm" data-approve>Approve &amp; Run</button>
      <button type="button" class="btn danger sm" data-deny>Deny</button>
      <span class="muted">Tool requires approval (enable Auto-Approve in MCP settings to skip)</span>`;
    bar.querySelector("[data-approve]").onclick = () => { bar.remove(); resolve(true); };
    bar.querySelector("[data-deny]").onclick = () => { bar.remove(); resolve(false); };
    card.append(bar);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  });
}

function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException("Aborted", "AbortError"));
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function streamSingleCompletion(profile, apiMessages, tools, signal, onUpdate, tempOverride = null, onStatus = null, maxTokensOverride = null) {
  const payload = {
    model: profile.model,
    messages: apiMessages,
    temperature: tempOverride !== null ? tempOverride : params.temperature,
    top_p: params.topP,
    max_tokens: maxTokensOverride !== null ? maxTokensOverride : params.maxTokens,
    stream: true,
    stream_options: { include_usage: true }
  };
  if (params.topK > 0) payload.top_k = params.topK;
  if (params.repeatPenalty > 1.0) payload.repeat_penalty = params.repeatPenalty;
  if (params.seed !== "" && !Number.isNaN(Number(params.seed))) payload.seed = Number(params.seed);
  if (params.stop.trim()) {
    payload.stop = params.stop.split(",").map((s) => s.trim()).filter(Boolean);
  }
  if (params.jsonMode) payload.response_format = { type: "json_object" };
  if (tools.length > 0) {
    payload.tools = tools;
    payload.tool_choice = "auto";
  }

  const retryDelaysMs = [1500, 3000, 5000];
  let res = null;
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    res = await fetch("/api/proxy/v1/chat/completions", {
      method: "POST",
      headers: proxyHeaders(profile, { "Content-Type": "application/json" }),
      signal,
      body: JSON.stringify(payload)
    });
    if (res.ok) break;
    const errBody = await res.text();
    const isTransient = res.status === 503 || (res.status === 502 && /closed connection|connection reset|incomplete/i.test(errBody));
    if (isTransient && attempt < retryDelaysMs.length) {
      const waitMs = retryDelaysMs[attempt];
      onStatus?.(`Server busy (HTTP ${res.status}) — retrying in ${(waitMs / 1000).toFixed(1)}s… (${attempt + 1}/${retryDelaysMs.length})`);
      await abortableSleep(waitMs, signal);
      continue;
    }
    throw new Error(`HTTP ${res.status}: ${errBody.slice(0, 400)}`);
  }

  const ct = (res.headers.get("Content-Type") || "").toLowerCase();
  // Handle non-streaming fallback if a server ignores stream:true
  if (ct.includes("application/json")) {
    const data = await res.json();
    const choiceObj = data.choices?.[0] || {};
    const choice = choiceObj.message || {};
    const toolCalls = (choice.tool_calls || []).map((tc, idx) => ({
      id: tc.id || `call_${Date.now()}_${idx}`,
      type: "function",
      function: {
        name: tc.function?.name || "",
        arguments: typeof tc.function?.arguments === "string"
          ? tc.function.arguments
          : JSON.stringify(tc.function?.arguments || {})
      }
    }));
    return {
      content: choice.content || "",
      reasoning: choice.reasoning_content || choice.reasoning || "",
      toolCalls,
      usage: data.usage || null,
      timings: data.timings || null,
      chunks: 1,
      toolCallChunks: toolCalls.length,
      ttftSec: 0,
      decodeSec: 0.01,
      finishReason: choiceObj.finish_reason || "stop",
      receivedDone: true,
      proxyError: data.error ? (typeof data.error === "string" ? data.error : data.error.message || JSON.stringify(data.error)) : null,
      streamInterrupted: false,
      rawEventCount: 1
    };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let reasoning = "";
  let usage = null;
  let timings = null;
  let chunks = 0;
  let toolCallChunks = 0;
  let finishReason = null;
  let receivedDone = false;
  let proxyError = null;
  let currentEvent = "";
  let rawEventCount = 0;
  const toolCallsByKey = new Map();
  const t0 = performance.now();
  let firstTokenAt = null;

  function mergeToolCalls(tcList) {
    let changed = false;
    for (const tc of tcList) {
      if (!tc || typeof tc !== "object") continue;
      let key;
      if (tc.index !== undefined && tc.index !== null) {
        key = Number(tc.index);
      } else if (tc.id) {
        const existing = [...toolCallsByKey.entries()].find(([, v]) => v.id === tc.id);
        key = existing ? existing[0] : toolCallsByKey.size;
      } else {
        key = toolCallsByKey.size;
      }

      if (!toolCallsByKey.has(key)) {
        toolCallsByKey.set(key, {
          id: tc.id || `call_${Date.now()}_${key}`,
          type: "function",
          function: { name: "", arguments: "" }
        });
      }
      const entry = toolCallsByKey.get(key);
      if (tc.id) entry.id = tc.id;
      if (tc.function?.name) {
        // Avoid duplicating name if server repeats the full function name on every chunk
        if (!entry.function.name) entry.function.name = tc.function.name;
        else if (entry.function.name !== tc.function.name && !tc.function.name.startsWith(entry.function.name)) {
          entry.function.name += tc.function.name;
        } else if (tc.function.name.length > entry.function.name.length) {
          entry.function.name = tc.function.name;
        }
        changed = true;
      }
      if (tc.function?.arguments !== undefined && tc.function?.arguments !== null) {
        if (typeof tc.function.arguments === "string") {
          if (tc.function.arguments.length > 0) {
            entry.function.arguments += tc.function.arguments;
            changed = true;
          }
        } else if (typeof tc.function.arguments === "object") {
          entry.function.arguments = JSON.stringify(tc.function.arguments);
          changed = true;
        }
      }
    }
    return changed;
  }

  function processSseLine(rawLine) {
    const line = rawLine.trim();
    if (!line) {
      currentEvent = "";
      return;
    }
    if (line.startsWith("event:")) {
      currentEvent = line.slice(6).trim().toLowerCase();
      return;
    }
    if (!line.startsWith("data:")) return;
    const body = line.slice(5).trim();
    if (!body) return;
    if (body === "[DONE]") {
      receivedDone = true;
      return;
    }
    let evt;
    try { evt = JSON.parse(body); } catch { return; }
    rawEventCount++;

    if (currentEvent === "proxy_error" || evt.error) {
      const errVal = evt.error;
      proxyError = typeof errVal === "string"
        ? errVal
        : (errVal?.message || JSON.stringify(errVal));
      return;
    }

    if (evt.usage) usage = evt.usage;
    if (evt.timings) timings = evt.timings;

    const choice = evt.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;

    const delta = choice.delta || choice.message;
    if (!delta) return;

    let updated = false;
    const rPiece = delta.reasoning_content || delta.reasoning || "";
    const cPiece = delta.content || "";
    if (rPiece || cPiece) {
      if (!firstTokenAt) firstTokenAt = performance.now();
      chunks++;
      reasoning += rPiece;
      content += cPiece;
      updated = true;
    }

    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
      if (!firstTokenAt) firstTokenAt = performance.now();
      chunks++;
      toolCallChunks++;
      if (mergeToolCalls(delta.tool_calls)) updated = true;
    }

    if (updated) {
      const liveTools = [...toolCallsByKey.entries()].sort((a, b) => a[0] - b[0]).map((x) => x[1]);
      onUpdate(content, reasoning, liveTools);
    }
  }

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || "";
    for (const raw of lines) {
      processSseLine(raw);
    }
  }

  // Flush any trailing UTF-8 bytes and final SSE line that lacked a trailing newline
  buffer += decoder.decode();
  if (buffer.trim()) {
    for (const raw of buffer.split(/\r?\n/)) {
      processSseLine(raw);
    }
  }

  const t1 = performance.now();
  const toolCalls = [...toolCallsByKey.entries()].sort((a, b) => a[0] - b[0]).map((x) => x[1]);
  const hadAnyOutput = content.length > 0 || reasoning.length > 0 || toolCalls.length > 0 || rawEventCount > 0;
  const streamInterrupted = Boolean(proxyError) || (!receivedDone && !finishReason && hadAnyOutput);

  return {
    content,
    reasoning,
    toolCalls,
    usage,
    timings,
    chunks,
    toolCallChunks,
    ttftSec: ((firstTokenAt || t1) - t0) / 1000,
    decodeSec: Math.max((t1 - (firstTokenAt || t1)) / 1000, 0.001),
    finishReason,
    receivedDone,
    proxyError,
    streamInterrupted,
    rawEventCount
  };
}

function syncAssistantTextFromSteps(assistantMsg) {
  if (!Array.isArray(assistantMsg.steps)) return;
  const textParts = [];
  const thinkParts = [];
  for (const s of assistantMsg.steps) {
    if (s.type === "text" && s.text) textParts.push(s.text);
    else if (s.type === "thinking" && s.text) thinkParts.push(s.text);
  }
  assistantMsg.content = textParts.join("\n\n");
  assistantMsg.reasoning = thinkParts.join("\n\n");
}

async function runAssistantTurn(chat, continueOptions = null) {
  const profile = getActiveProfile();
  if (!isUrlConfigured(profile?.baseUrl)) {
    $("endpoints-dialog").showModal();
    return;
  }
  if (!profile.model) {
    await discoverModels();
    if (!profile.model) {
      alert("No model selected or discovered from /v1/models. Set a Model ID in Endpoints.");
      return;
    }
  }

  const isContinuation = Boolean(continueOptions?.msg);
  let assistantMsg;
  let msgIndex;
  let statsSpan;
  let bubble;

  if (isContinuation) {
    assistantMsg = continueOptions.msg;
    msgIndex = continueOptions.msgIndex;
    statsSpan = continueOptions.statsSpan;
    bubble = continueOptions.bubble;
    if (!Array.isArray(assistantMsg.steps)) {
      assistantMsg.steps = [];
      const { reasoning, body } = splitThinking(assistantMsg.content || "", assistantMsg.reasoning || "");
      if (reasoning) assistantMsg.steps.push({ type: "thinking", text: reasoning, seconds: assistantMsg.thinkSeconds || 0 });
      for (let i = 0; i < (assistantMsg.toolExecutions || []).length; i++) {
        assistantMsg.steps.push({ type: "tool", execIndex: i });
      }
      if (body) assistantMsg.steps.push({ type: "text", text: body });
    }
    if (!assistantMsg.diagnostics) assistantMsg.diagnostics = { rounds: [], stopReason: null, lastError: null };
    assistantMsg.stopBanner = null;
    assistantMsg.stats = "Continuing…";
    statsSpan.textContent = assistantMsg.stats;
    bubble.innerHTML = renderAssistantBubbleContent(assistantMsg, msgIndex);
  } else {
    assistantMsg = {
      role: "assistant",
      model: profile.model,
      content: "",
      reasoning: "",
      toolExecutions: [],
      steps: [],
      diagnostics: { rounds: [], stopReason: null, lastError: null },
      stopBanner: null,
      stats: "Generating…"
    };
    chat.messages.push(assistantMsg);
    msgIndex = chat.messages.length - 1;
    const dom = appendMessageDom(assistantMsg, msgIndex);
    statsSpan = dom.statsSpan;
    bubble = dom.bubble;
  }
  messagesEl.scrollTop = messagesEl.scrollHeight;

  const { tools, toolMap } = getEnabledOpenAiTools();
  const apiMessages = isContinuation
    ? buildOpenAiMessages(chat.messages.slice(0, msgIndex + 1), tools.length > 0)
    : buildOpenAiMessages(chat.messages.slice(0, -1), tools.length > 0);

  if (isContinuation && continueOptions.promptText) {
    const lastApiMsg = apiMessages[apiMessages.length - 1];
    // Only add a user continuation prompt if the conversation isn't already waiting on a tool response
    if (!lastApiMsg || lastApiMsg.role !== "tool") {
      apiMessages.push({ role: "user", content: continueOptions.promptText });
    }
  }

  currentAbort = new AbortController();
  sendBtn.hidden = true;
  stopBtn.hidden = false;

  let totalCompTokens = 0;
  let totalDecodeSec = 0;
  let firstTtft = null;
  let lastTimings = null;
  let prevRoundHadError = false;
  let consecutiveErrors = 0;
  let autoNudgesUsed = 0;
  let fcRecoveriesUsed = 0;
  let timeoutRecoveriesUsed = 0;
  let lastRoundResult = null;
  let executedToolOnLastRound = false;
  const failedCodeLangCounts = {};

  try {
    for (let round = 0; round < params.maxMcpRounds; round++) {
      compactOlderFailedToolRounds(apiMessages);

      const thinkStart = performance.now();
      // Keep tool-follow-up rounds focused so small on-device models don't drift variable names:
      // low temp after clean tool outputs or first error, slightly warmer if stuck on repeated errors.
      let roundTemp = null;
      if (round > 0) {
        if (!prevRoundHadError) {
          roundTemp = Math.min(params.temperature, 0.30);
        } else if (consecutiveErrors <= 1) {
          roundTemp = Math.min(params.temperature, 0.25);
        } else {
          roundTemp = Math.min(params.temperature, 0.45);
        }
      }

      let liveThinkStep = null;
      let liveTextStep = null;
      executedToolOnLastRound = false;

      const updateLiveSteps = (streamContent, streamReasoning, liveTools = []) => {
        const { reasoning: parsedThink, body: parsedBody } = splitThinking(streamContent || "", streamReasoning || "");
        if (parsedThink) {
          if (!liveThinkStep) {
            liveThinkStep = { type: "thinking", text: parsedThink, seconds: 0 };
            assistantMsg.steps.push(liveThinkStep);
          } else {
            liveThinkStep.text = parsedThink;
          }
          liveThinkStep.seconds = (performance.now() - thinkStart) / 1000;
          assistantMsg.thinkSeconds = liveThinkStep.seconds;
        }
        if (parsedBody) {
          if (!liveTextStep) {
            liveTextStep = { type: "text", text: parsedBody };
            assistantMsg.steps.push(liveTextStep);
          } else {
            liveTextStep.text = parsedBody;
          }
        }
        assistantMsg._streamingTools = liveTools;
        syncAssistantTextFromSteps(assistantMsg);
        bubble.innerHTML = renderAssistantBubbleContent(assistantMsg, msgIndex);
        messagesEl.scrollTop = messagesEl.scrollHeight;
      };

      const hasSucceededCodeRun = assistantMsg.toolExecutions.some((ex) => ex?.tool === "code_compiler" && ex.status === "done");
      // Cap intermediate tool-calling rounds to 450 tokens so slow mobile GPUs stay well under per-request timeouts
      // if the model starts writing an essay instead of calling code_compiler directly.
      const roundMaxTokens = (tools.length > 0 && round > 0 && !hasSucceededCodeRun)
        ? Math.min(params.maxTokens, 450)
        : null;

      const res = await streamSingleCompletion(
        profile,
        apiMessages,
        tools,
        currentAbort.signal,
        updateLiveSteps,
        roundTemp,
        (statusMsg) => {
          assistantMsg.stats = statusMsg;
          statsSpan.textContent = statusMsg;
        },
        roundMaxTokens
      );
      lastRoundResult = res;
      delete assistantMsg._streamingTools;

      // Fallback: extract text-leaked tool calls (e.g. Gemma <|tool_call> or <tool_call>) if structured tool_calls is empty
      let effectiveContent = res.content;
      let effectiveToolCalls = res.toolCalls || [];
      let usedTextToolFallback = false;
      let recoveredFromFcError = false;
      let autoRetryFcParse = false;

      if (effectiveToolCalls.length === 0 && tools.length > 0 && effectiveContent) {
        const extracted = extractTextToolCalls(effectiveContent, toolMap);
        if (extracted.toolCalls.length > 0) {
          effectiveToolCalls = extracted.toolCalls;
          effectiveContent = extracted.cleanedText;
          usedTextToolFallback = true;
        }
      }

      // Recover from Gemma 4 / LiteRT-LM Status Code 3 FC tool-call parse errors instead of aborting
      if (res.proxyError && tools.length > 0 && isRecoverableToolParseError(res.proxyError)) {
        const salvaged = salvageToolCallsFromFcError(res.proxyError, toolMap);
        if (salvaged.length > 0) {
          effectiveToolCalls = salvaged;
          recoveredFromFcError = true;
        } else if (fcRecoveriesUsed < 2 && round + 1 < params.maxMcpRounds) {
          autoRetryFcParse = true;
        }
      }

      // Finalize this round's thinking/text steps
      const { reasoning: finalThink, body: finalBody } = splitThinking(effectiveContent || "", res.reasoning || "");
      if (finalThink) {
        if (!liveThinkStep) {
          liveThinkStep = { type: "thinking", text: finalThink, seconds: (performance.now() - thinkStart) / 1000 };
          assistantMsg.steps.push(liveThinkStep);
        } else {
          liveThinkStep.text = finalThink;
        }
      }
      if (finalBody) {
        if (!liveTextStep) {
          liveTextStep = { type: "text", text: finalBody };
          assistantMsg.steps.push(liveTextStep);
        } else {
          liveTextStep.text = finalBody;
        }
      } else if (liveTextStep && !finalBody) {
        // Text was entirely a stripped fallback tool call
        const idx = assistantMsg.steps.indexOf(liveTextStep);
        if (idx >= 0) assistantMsg.steps.splice(idx, 1);
        liveTextStep = null;
      }
      syncAssistantTextFromSteps(assistantMsg);

      if (firstTtft === null) firstTtft = res.ttftSec;
      const roundCompTokens = res.usage?.completion_tokens || res.chunks;
      totalCompTokens += roundCompTokens;
      totalDecodeSec += res.decodeSec;
      if (res.timings) lastTimings = res.timings;

      const isTimeoutInterruption =
        !recoveredFromFcError &&
        !autoRetryFcParse &&
        Boolean(res.proxyError) &&
        /\btimeout\b/i.test(res.proxyError);
      const autoRetryTimeout =
        isTimeoutInterruption &&
        tools.length > 0 &&
        timeoutRecoveriesUsed < 1 &&
        round + 1 < params.maxMcpRounds;

      const roundDiag = {
        round: assistantMsg.diagnostics.rounds.length + 1,
        finishReason: recoveredFromFcError
          ? "tool_calls"
          : (res.finishReason || (res.streamInterrupted ? "interrupted" : (res.receivedDone ? "done" : "unknown"))),
        receivedDone: res.receivedDone,
        proxyError: res.proxyError,
        statusNote: recoveredFromFcError
          ? "Recovered tool call from FC parse error"
          : autoRetryFcParse
          ? `FC parse error (auto-retrying): ${res.proxyError}`
          : autoRetryTimeout
          ? `Timeout (auto-retrying concisely): ${res.proxyError}`
          : null,
        streamInterrupted: res.streamInterrupted,
        contentChars: finalBody.length,
        toolCallCount: effectiveToolCalls.length,
        usedTextToolFallback,
        recoveredFromFcError,
        promptTokens: res.usage?.prompt_tokens ?? null,
        completionTokens: roundCompTokens,
        ttftSec: Number(res.ttftSec.toFixed(2)),
        decodeSec: Number(res.decodeSec.toFixed(2))
      };
      assistantMsg.diagnostics.rounds.push(roundDiag);

      if (autoRetryTimeout) {
        timeoutRecoveriesUsed++;
        assistantMsg.steps.push({
          type: "note",
          level: "info",
          text: "Response timed out mid-explanation — prompting the model to call the tool concisely now…"
        });
        bubble.innerHTML = renderAssistantBubbleContent(assistantMsg, msgIndex);
        messagesEl.scrollTop = messagesEl.scrollHeight;

        apiMessages.push({
          role: "user",
          content: hasSucceededCodeRun
            ? "Your previous response timed out because it was too long. Reply briefly with ONLY the final fenced code block and the verified output."
            : "Your previous response timed out because you wrote too much explanation before running code. Do NOT write any explanation—immediately call code_compiler now using language \"py\" (Python 3) with a short (<20 lines), comment-free script and sample test cases."
        });
        continue;
      }

      if (autoRetryFcParse) {
        fcRecoveriesUsed++;
        prevRoundHadError = true;
        consecutiveErrors++;
        assistantMsg.steps.push({
          type: "note",
          level: "info",
          text: "Model emitted a malformed tool call — automatically retrying cleanly…"
        });
        bubble.innerHTML = renderAssistantBubbleContent(assistantMsg, msgIndex);
        messagesEl.scrollTop = messagesEl.scrollHeight;

        if (finalBody) apiMessages.push({ role: "assistant", content: finalBody });
        apiMessages.push({
          role: "user",
          content:
            "Your previous tool call failed to parse due to a syntax glitch in the tool call format. " +
            "Please invoke the tool again cleanly: keep the code concise, properly indented with \\n newlines, " +
            "and put small sample test cases directly inside the script so you do not need complex stdin arguments."
        });
        continue;
      }

      // Surface non-recoverable proxy/stream interruption immediately
      if (!recoveredFromFcError && (res.proxyError || res.streamInterrupted)) {
        assistantMsg.diagnostics.stopReason = res.proxyError ? "proxy_error" : "interrupted";
        assistantMsg.diagnostics.lastError = res.proxyError || "Stream closed without [DONE] or finish_reason";
        assistantMsg.stopBanner = {
          level: "error",
          reason: assistantMsg.diagnostics.stopReason,
          text: res.proxyError
            ? `Stream interrupted: ${res.proxyError.slice(0, 260)}${res.proxyError.length > 260 ? "…" : ""}`
            : "Stream ended unexpectedly before completion ([DONE] / finish_reason missing)."
        };
        bubble.innerHTML = renderAssistantBubbleContent(assistantMsg, msgIndex);
        break;
      }

      // If no tool calls, check whether generation truncated, stalled after promising a tool run, or completed cleanly
      if (effectiveToolCalls.length === 0) {
        if (assistantMsg.toolExecutions.length > 0 && liveTextStep?.text) {
          const { text: repairedText, repairedMap } = repairTextUrlsFromTools(
            liveTextStep.text,
            assistantMsg.toolExecutions
          );
          liveTextStep.text = repairedText;
          liveTextStep.repairedUrls = repairedMap;
          assistantMsg.repairedUrls = { ...(assistantMsg.repairedUrls || {}), ...repairedMap };
          syncAssistantTextFromSteps(assistantMsg);
        }

        if (res.finishReason === "length") {
          if (roundMaxTokens !== null && autoNudgesUsed < 2 && round + 1 < params.maxMcpRounds) {
            autoNudgesUsed++;
            assistantMsg.steps.push({
              type: "note",
              level: "info",
              text: "Model wrote a long explanation before calling a tool — prompting it to call code_compiler directly…"
            });
            bubble.innerHTML = renderAssistantBubbleContent(assistantMsg, msgIndex);
            messagesEl.scrollTop = messagesEl.scrollHeight;
            apiMessages.push({
              role: "user",
              content: "Stop explaining and immediately call code_compiler now using language \"py\" (Python 3) with a short (<20 lines), comment-free script and sample test cases."
            });
            continue;
          }
          assistantMsg.diagnostics.stopReason = "length";
          assistantMsg.stopBanner = {
            level: "warn",
            reason: "length",
            text: `Output stopped early because it hit Max Tokens (${roundMaxTokens || params.maxTokens}) or the model's context limit.`
          };
          bubble.innerHTML = renderAssistantBubbleContent(assistantMsg, msgIndex);
          break;
        }

        const lastCodeExec = [...assistantMsg.toolExecutions].reverse().find((ex) => ex?.tool === "code_compiler");
        const unfulfilled = looksLikeUnfulfilledToolPromise(finalBody, assistantMsg.toolExecutions);
        const missingFinalOutput =
          assistantMsg.toolExecutions.length > 0 &&
          (!finalBody || unfulfilled);

        // Detect small-model "intent without action" or dangling intro ("Here is the final code and the result:")
        if (
          tools.length > 0 &&
          (round > 0 || assistantMsg.toolExecutions.length > 0) &&
          autoNudgesUsed < 2 &&
          round + 1 < params.maxMcpRounds &&
          missingFinalOutput
        ) {
          autoNudgesUsed++;
          const needsToolFix = lastCodeExec && lastCodeExec.status === "error";
          assistantMsg.steps.push({
            type: "note",
            level: "info",
            text: needsToolFix
              ? "Model stopped before running the fixed code — prompting it to execute code_compiler now…"
              : "Model stopped before outputting the final code/result — prompting it to complete the answer…"
          });
          bubble.innerHTML = renderAssistantBubbleContent(assistantMsg, msgIndex);
          messagesEl.scrollTop = messagesEl.scrollHeight;

          if (finalBody) apiMessages.push({ role: "assistant", content: finalBody });
          apiMessages.push({
            role: "user",
            content: needsToolFix
              ? "Do not stop or claim the fix is complete yet. Call code_compiler now with clean, properly indented code (consistent variable names, self-contained test case) so we can verify exit_code 0, then show the working code and output."
              : "You stopped before outputting the final solution. Provide the complete working code in a fenced markdown code block and state the exact verified program output."
          });
          prevRoundHadError = Boolean(needsToolFix);
          if (needsToolFix) consecutiveErrors++;
          continue;
        }

        if (missingFinalOutput || (prevRoundHadError && unfulfilled)) {
          assistantMsg.diagnostics.stopReason = "stalled";
          assistantMsg.stopBanner = {
            level: "warn",
            reason: "stalled",
            text: "Model finished without completing tool execution or outputting the final code and result (finish_reason: stop)."
          };
        } else {
          assistantMsg.diagnostics.stopReason = res.finishReason || "stop";
          assistantMsg.stopBanner = null;
        }
        bubble.innerHTML = renderAssistantBubbleContent(assistantMsg, msgIndex);
        break;
      }

      // Append assistant message with sanitized content + tool_calls to transient API conversation
      apiMessages.push({
        role: "assistant",
        content: finalBody || "",
        tool_calls: effectiveToolCalls
      });

      executedToolOnLastRound = true;
      prevRoundHadError = false;

      // Execute each requested tool call (with approval unless server Auto-Approve is ON)
      for (const tc of effectiveToolCalls) {
        const rawFnName = tc.function?.name || "";
        const { safeName: fnName, mapped } = resolveMappedTool(rawFnName, toolMap);
        const parsedResult = tryParseToolArguments(tc.function?.arguments);

        const execEntry = {
          id: tc.id,
          fnName: fnName || rawFnName,
          server: mapped?.server || "unknown",
          tool: mapped?.tool || rawFnName,
          arguments: parsedResult.ok ? parsedResult.args : { _raw: parsedResult.raw || "" },
          jsonRepaired: Boolean(parsedResult.repaired),
          status: !parsedResult.ok || !mapped ? "error" : (mapped.autoApprove ? "running" : "pending"),
          resultText: undefined,
          elapsedMs: 0
        };
        const execIdx = assistantMsg.toolExecutions.push(execEntry) - 1;
        assistantMsg.steps.push({ type: "tool", execIndex: execIdx });
        bubble.innerHTML = renderAssistantBubbleContent(assistantMsg, msgIndex);
        messagesEl.scrollTop = messagesEl.scrollHeight;

        let toolResultStr = "";
        if (!mapped) {
          execEntry.status = "error";
          execEntry.resultText = `Unknown or disabled MCP tool: ${rawFnName}`;
          toolResultStr = execEntry.resultText;
          prevRoundHadError = true;
        } else if (!parsedResult.ok) {
          execEntry.status = "error";
          execEntry.resultText =
            `Malformed JSON in tool arguments (${parsedResult.error}). ` +
            `Please retry calling ${fnName} with valid JSON (escape all newlines inside strings as \\n).`;
          toolResultStr = execEntry.resultText;
          prevRoundHadError = true;
        } else {
          let approved = mapped.autoApprove;
          if (!approved) {
            approved = await askUserToolApproval(bubble, execIdx);
          }
          if (!approved) {
            execEntry.status = "denied";
            execEntry.resultText = "Tool execution denied by user.";
            toolResultStr = execEntry.resultText;
            prevRoundHadError = true;
          } else {
            execEntry.status = "running";
            bubble.innerHTML = renderAssistantBubbleContent(assistantMsg, msgIndex);
            try {
              const callRes = await fetch("/api/mcp/call", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                signal: currentAbort.signal,
                body: JSON.stringify({
                  server: mapped.server,
                  tool: mapped.tool,
                  arguments: parsedResult.args
                })
              });
              const callData = await callRes.json();
              if (!callRes.ok || callData.error) {
                execEntry.status = "error";
                execEntry.resultText = callData.error || `HTTP ${callRes.status}`;
                prevRoundHadError = true;
              } else {
                execEntry.status = callData.isError ? "error" : "done";
                execEntry.resultText = callData.text;
                execEntry.elapsedMs = callData.elapsedMs;
                if (callData.isError) prevRoundHadError = true;
              }
              toolResultStr = execEntry.resultText;
            } catch (err) {
              execEntry.status = "error";
              execEntry.resultText = String(err.message || err);
              toolResultStr = execEntry.resultText;
              prevRoundHadError = true;
            }
          }
        }

        bubble.innerHTML = renderAssistantBubbleContent(assistantMsg, msgIndex);
        messagesEl.scrollTop = messagesEl.scrollHeight;
        let contextToolStr = toolResultStr;
        if (mapped?.tool === "code_compiler") {
          const langKey = String(parsedResult.ok ? (parsedResult.args?.language || "") : "").trim().toLowerCase();
          if (execEntry.status === "error" && langKey) {
            failedCodeLangCounts[langKey] = (failedCodeLangCounts[langKey] || 0) + 1;
            if (failedCodeLangCounts[langKey] >= 2 && langKey !== "py" && langKey !== "python" && langKey !== "python3") {
              contextToolStr += `\n[Hint: code_compiler failed ${failedCodeLangCounts[langKey]} times in "${langKey}". Switch to language "py" (Python 3) with a short (<20 lines), comment-free script and sample test cases.]`;
            }
          } else if (execEntry.status === "done" && langKey) {
            failedCodeLangCounts[langKey] = 0;
          }
        }
        const contextLimit = mapped?.tool === "code_compiler" ? 1600 : 1200;
        apiMessages.push({
          role: "tool",
          tool_call_id: tc.id,
          name: fnName || rawFnName,
          content: truncateForContext(contextToolStr, contextLimit)
        });
      }

      if (prevRoundHadError) consecutiveErrors++;
      else consecutiveErrors = 0;

      // If this was the final allowed round and we just executed tools, pause clearly with Continue option
      if (round === params.maxMcpRounds - 1 && executedToolOnLastRound) {
        assistantMsg.diagnostics.stopReason = "max_rounds";
        assistantMsg.stopBanner = {
          level: "warn",
          reason: "max_rounds",
          text: `Paused after reaching Max MCP Tool Rounds (${params.maxMcpRounds}). Click Continue to let the model inspect the tool output and proceed.`
        };
        bubble.innerHTML = renderAssistantBubbleContent(assistantMsg, msgIndex);
      }
    }

    const tps = lastTimings?.predicted_per_second || (totalCompTokens / Math.max(totalDecodeSec, 0.001));
    const prefillStr = lastTimings?.prompt_per_second ? ` · prefill ${lastTimings.prompt_per_second.toFixed(1)} tok/s` : "";
    const stopTag = assistantMsg.diagnostics.stopReason && assistantMsg.diagnostics.stopReason !== "stop"
      ? ` · ${assistantMsg.diagnostics.stopReason}`
      : "";
    assistantMsg.stats = `${totalCompTokens} tok · ${tps.toFixed(1)} tok/s · TTFT ${(firstTtft || 0).toFixed(2)}s${prefillStr}${stopTag}`;
    statsSpan.textContent = assistantMsg.stats;
    $("last-run-stats").textContent = assistantMsg.stats;
  } catch (err) {
    delete assistantMsg._streamingTools;
    if (err.name === "AbortError") {
      assistantMsg.diagnostics.stopReason = "aborted";
      assistantMsg.stopBanner = {
        level: "info",
        reason: "aborted",
        text: "Generation stopped by user."
      };
      assistantMsg.stats = "Stopped";
      bubble.innerHTML = renderAssistantBubbleContent(assistantMsg, msgIndex);
    } else {
      assistantMsg.diagnostics.stopReason = "error";
      assistantMsg.diagnostics.lastError = err.message;
      assistantMsg.steps.push({ type: "note", level: "error", text: `Error: ${err.message}` });
      assistantMsg.content += `\n\n> **Error:** ${err.message}`;
      assistantMsg.stopBanner = {
        level: "error",
        reason: "error",
        text: `Request failed: ${err.message}`
      };
      assistantMsg.stats = "Failed";
      bubble.innerHTML = renderAssistantBubbleContent(assistantMsg, msgIndex);
    }
    statsSpan.textContent = assistantMsg.stats;
  } finally {
    delete assistantMsg._streamingTools;
    currentAbort = null;
    sendBtn.hidden = false;
    stopBtn.hidden = true;
    saveChats();
    updateContextEstimate();
    pollHealth();
    inputEl.focus();
  }
}

function continueAssistantTurn(msgIndex) {
  if (currentAbort) return;
  const chat = getActiveChat();
  if (!chat) return;
  const msg = chat.messages[msgIndex];
  if (!msg || msg.role !== "assistant") return;

  // Locate existing DOM nodes for this message so continuation appends cleanly into the same bubble
  const wraps = messagesEl.querySelectorAll(".msg-wrap");
  const wrap = wraps[msgIndex];
  if (!wrap) return;
  const statsSpan = wrap.querySelector(".msg-stats") || wrap.querySelector(".msg-meta span");
  const bubble = wrap.querySelector(".msg-bubble");
  if (!bubble) return;

  const reason = msg.stopBanner?.reason || msg.diagnostics?.stopReason || "stop";
  let promptText = null;
  if (reason === "max_rounds") {
    // Tool output is already the last message; resume directly without a synthetic user message
    promptText = null;
  } else if (reason === "length" || reason === "interrupted" || reason === "proxy_error") {
    promptText = "Continue exactly from where your previous response stopped.";
  } else {
    promptText = "Continue and complete the next step now. If you need to test or run code, invoke the tool call directly (escaping newlines inside JSON strings as \\n) and show the results.";
  }

  runAssistantTurn(chat, { msg, msgIndex, statsSpan, bubble, promptText });
}

// -----------------------------------------------------------------------
// Event Wiring
// -----------------------------------------------------------------------
function autoResize() {
  inputEl.style.height = "auto";
  inputEl.style.height = Math.min(inputEl.scrollHeight, 200) + "px";
}
inputEl.addEventListener("input", autoResize);

// IME-safe Enter-to-submit
inputEl.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    if (event.isComposing || event.keyCode === 229) return;
    formEl.requestSubmit();
  }
});

formEl.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (currentAbort) return;
  const content = inputEl.value.trim();
  if (!content) return;

  const chat = getActiveChat() || createChat();
  if (chat.messages.length === 0) {
    chat.title = content.slice(0, 44) + (content.length > 44 ? "…" : "");
    renderChatList();
  }
  const userMsg = { role: "user", content };
  chat.messages.push(userMsg);
  saveChats();

  inputEl.value = "";
  autoResize();
  if (chat.messages.length === 1) messagesEl.innerHTML = "";
  appendMessageDom(userMsg, chat.messages.length - 1);
  updateContextEstimate();

  await runAssistantTurn(chat);
});

messagesEl.addEventListener("click", (event) => {
  const btn = event.target.closest("button[data-continue-msg]");
  if (!btn || currentAbort) return;
  const idx = Number(btn.dataset.continueMsg);
  if (!Number.isNaN(idx)) continueAssistantTurn(idx);
});

stopBtn.addEventListener("click", () => currentAbort?.abort());
$("new-chat-btn").addEventListener("click", createChat);
$("menu-btn").addEventListener("click", () => $("sidebar").classList.toggle("open"));

$("clear-all-btn").addEventListener("click", () => {
  if (!confirm("Delete all saved chats?")) return;
  chats = [];
  activeChatId = null;
  saveChats();
  renderChatList();
  renderMessages();
});

$("export-md-btn").addEventListener("click", () => {
  const chat = getActiveChat();
  if (!chat || !chat.messages.length) return;
  const md = chat.messages.map((m) => `## ${m.role === "user" ? "User" : (m.model || "Assistant")}\n\n${m.content}`).join("\n\n---\n\n");
  const blob = new Blob([md], { type: "text/markdown" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${chat.title.replace(/[^a-z0-9]+/gi, "_").slice(0, 40) || "chat"}.md`;
  a.click();
  URL.revokeObjectURL(a.href);
});

$("profile-select").addEventListener("change", (e) => {
  activeProfileId = e.target.value;
  saveProfiles();
  availableModels = [];
  renderProfileSelectors();
  discoverModels();
  pollHealth();
  renderMessages();
});

$("model-select").addEventListener("change", (e) => {
  const active = getActiveProfile();
  if (active) {
    active.model = e.target.value;
    saveProfiles();
  }
});

$("refresh-models-btn").addEventListener("click", () => {
  discoverModels();
  pollHealth();
});

$("setup-banner-btn").addEventListener("click", () => {
  renderProfilesList();
  $("endpoints-dialog").showModal();
});

// Parameters drawer bindings
function syncParamsToUi() {
  $("preset-select").value = params.preset;
  $("param-system").value = params.systemPrompt;
  $("param-temp").value = params.temperature;
  $("out-temp").textContent = Number(params.temperature).toFixed(2);
  $("param-top-p").value = params.topP;
  $("out-top-p").textContent = Number(params.topP).toFixed(2);
  $("param-top-k").value = params.topK;
  $("param-max-tokens").value = params.maxTokens;
  $("param-rep-pen").value = params.repeatPenalty;
  $("param-seed").value = params.seed;
  $("param-stop").value = params.stop;
  $("param-json-mode").checked = Boolean(params.jsonMode);
  $("param-mcp-rounds").value = params.maxMcpRounds;
  $("out-mcp-rounds").textContent = params.maxMcpRounds;
}

$("params-toggle-btn").addEventListener("click", () => {
  const drawer = $("params-drawer");
  const nextHidden = !drawer.hidden;
  drawer.hidden = nextHidden;
  $("params-toggle-btn").setAttribute("aria-expanded", String(!nextHidden));
  $("params-toggle-btn").classList.toggle("active", !nextHidden);
});

$("preset-select").addEventListener("change", (e) => {
  params.preset = e.target.value;
  if (SYSTEM_PRESETS[params.preset]) {
    params.systemPrompt = SYSTEM_PRESETS[params.preset];
    $("param-system").value = params.systemPrompt;
  }
  saveParams();
  updateContextEstimate();
});
$("param-system").addEventListener("input", (e) => {
  params.systemPrompt = e.target.value;
  params.preset = "custom";
  $("preset-select").value = "custom";
  saveParams();
  updateContextEstimate();
});
$("param-temp").addEventListener("input", (e) => {
  params.temperature = Number(e.target.value);
  $("out-temp").textContent = params.temperature.toFixed(2);
  saveParams();
});
$("param-top-p").addEventListener("input", (e) => {
  params.topP = Number(e.target.value);
  $("out-top-p").textContent = params.topP.toFixed(2);
  saveParams();
});
$("param-top-k").addEventListener("input", (e) => { params.topK = Math.max(0, Number(e.target.value) || 0); saveParams(); });
$("param-max-tokens").addEventListener("input", (e) => { params.maxTokens = Math.max(64, Number(e.target.value) || 2048); saveParams(); });
$("param-rep-pen").addEventListener("input", (e) => { params.repeatPenalty = Math.max(1, Number(e.target.value) || 1); saveParams(); });
$("param-seed").addEventListener("input", (e) => { params.seed = e.target.value.trim(); saveParams(); });
$("param-stop").addEventListener("input", (e) => { params.stop = e.target.value; saveParams(); });
$("param-json-mode").addEventListener("change", (e) => { params.jsonMode = e.target.checked; saveParams(); });
$("param-mcp-rounds").addEventListener("input", (e) => {
  params.maxMcpRounds = Number(e.target.value);
  $("out-mcp-rounds").textContent = params.maxMcpRounds;
  saveParams();
});
$("reset-params-btn").addEventListener("click", () => {
  params = { ...DEFAULT_PARAMS };
  saveParams();
  syncParamsToUi();
  updateContextEstimate();
});

// Endpoints form & templates
document.querySelectorAll("[data-tpl]").forEach((btn) => {
  btn.onclick = () => {
    const tpl = ENDPOINT_TEMPLATES[btn.dataset.tpl];
    if (!tpl) return;
    $("pf-id").value = "";
    $("pf-name").value = tpl.name;
    $("pf-url").value = tpl.baseUrl;
    $("pf-token").value = tpl.token;
    $("pf-model").value = tpl.model;
    $("profile-form-title").textContent = "Add Endpoint";
    $("pf-cancel-edit").hidden = true;
    $("pf-url").focus();
  };
});

$("pf-cancel-edit").addEventListener("click", () => {
  $("profile-form").reset();
  $("pf-id").value = "";
  $("profile-form-title").textContent = "Add / Edit Endpoint";
  $("pf-cancel-edit").hidden = true;
});

$("profile-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const id = $("pf-id").value || uid();
  const entry = {
    id,
    name: $("pf-name").value.trim(),
    baseUrl: $("pf-url").value.trim().replace(/\/+$/, ""),
    token: $("pf-token").value.trim(),
    model: $("pf-model").value.trim()
  };
  const existingIdx = profiles.findIndex((p) => p.id === id);
  if (existingIdx >= 0) profiles[existingIdx] = entry;
  else profiles.push(entry);

  activeProfileId = entry.id;
  saveProfiles();
  $("profile-form").reset();
  $("pf-id").value = "";
  $("pf-cancel-edit").hidden = true;
  availableModels = [];
  renderProfileSelectors();
  discoverModels();
  pollHealth();
  renderMessages();
});

// MCP modal forms
$("mcp-transport").addEventListener("change", (e) => {
  const isHttp = e.target.value === "http";
  $("mcp-stdio-fields").style.display = isHttp ? "none" : "flex";
  $("mcp-http-fields").style.display = isHttp ? "flex" : "none";
});

$("mcp-tab-form").addEventListener("click", () => {
  $("mcp-tab-form").classList.add("active");
  $("mcp-tab-json").classList.remove("active");
  $("mcp-add-form").style.display = "flex";
  $("mcp-json-form").style.display = "none";
});
$("mcp-tab-json").addEventListener("click", () => {
  $("mcp-tab-json").classList.add("active");
  $("mcp-tab-form").classList.remove("active");
  $("mcp-add-form").style.display = "none";
  $("mcp-json-form").style.display = "flex";
});

$("mcp-add-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = $("mcp-form-err");
  errEl.hidden = true;

  const name = $("mcp-name").value.trim();
  const transport = $("mcp-transport").value;
  const cfg = {
    transport,
    enabled: true,
    autoApprove: $("mcp-auto-approve").checked
  };

  try {
    if (transport === "http") {
      cfg.url = $("mcp-url").value.trim();
      const hdrStr = $("mcp-headers").value.trim();
      cfg.headers = hdrStr ? JSON.parse(hdrStr) : {};
    } else {
      cfg.command = $("mcp-cmd").value.trim();
      const rawArgs = $("mcp-args").value.trim();
      if (!rawArgs) cfg.args = [];
      else if (rawArgs.startsWith("[")) cfg.args = JSON.parse(rawArgs);
      else cfg.args = rawArgs.split(/\s+/);
      const envStr = $("mcp-env").value.trim();
      cfg.env = envStr ? JSON.parse(envStr) : {};
    }

    const btn = $("mcp-save-btn");
    btn.disabled = true;
    btn.textContent = "Connecting…";
    const res = await fetch("/api/mcp/servers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, config: cfg })
    });
    const data = await res.json();
    btn.disabled = false;
    btn.textContent = "Connect & Save Server";
    if (!res.ok || data.error) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    $("mcp-add-form").reset();
    $("mcp-stdio-fields").style.display = "flex";
    $("mcp-http-fields").style.display = "none";
    await loadMcpServers();
  } catch (err) {
    $("mcp-save-btn").disabled = false;
    $("mcp-save-btn").textContent = "Connect & Save Server";
    errEl.textContent = err.message;
    errEl.hidden = false;
  }
});

$("mcp-json-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = $("mcp-json-err");
  errEl.hidden = true;
  try {
    const parsed = JSON.parse($("mcp-json-input").value);
    const body = parsed.mcpServers ? parsed : { mcpServers: parsed };
    const res = await fetch("/api/mcp/servers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
    $("mcp-json-input").value = "";
    await loadMcpServers();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  }
});

wireDialogFallback("endpoints-btn", "endpoints-dialog", renderProfilesList);
wireDialogFallback("mcp-btn", "mcp-dialog", loadMcpServers);

// -----------------------------------------------------------------------
// Bootstrap
// -----------------------------------------------------------------------
async function init() {
  try {
    const res = await fetch("/api/defaults");
    if (res.ok) serverDefaults = await res.json();
  } catch { /* ignore */ }
  $("app-ver").textContent = `v${serverDefaults.version || "1.0"}`;

  profiles = safeRead(STORAGE_PROFILES, []);
  if (!Array.isArray(profiles) || profiles.length === 0) {
    profiles = [{
      id: uid(),
      name: serverDefaults.defaultBaseUrl ? "Default Server (from env)" : "OlliteRT (Android)",
      baseUrl: serverDefaults.defaultBaseUrl || "",
      token: "",
      model: ""
    }];
    activeProfileId = profiles[0].id;
    saveProfiles();
  } else {
    activeProfileId = localStorage.getItem(STORAGE_ACTIVE_PROFILE) || profiles[0].id;
  }

  const savedParams = safeRead(STORAGE_PARAMS, {});
  params = { ...DEFAULT_PARAMS, ...savedParams };
  // One-time migration: bump old default maxMcpRounds (5) to 8 so multi-step search+code+verify turns don't pause early
  if (!savedParams._v2 && Number(savedParams.maxMcpRounds) === 5) {
    params.maxMcpRounds = DEFAULT_PARAMS.maxMcpRounds;
    params._v2 = true;
    saveParams();
  }
  chats = safeRead(STORAGE_CHATS, []);
  if (!Array.isArray(chats)) chats = [];
  activeChatId = chats[0]?.id || null;

  syncParamsToUi();
  renderProfileSelectors();
  renderChatList();
  renderMessages();

  await Promise.all([discoverModels(), pollHealth(), loadMcpServers()]);
  setInterval(() => {
    // Avoid concurrent /health requests against single-threaded mobile inference servers while streaming
    if (!currentAbort) pollHealth();
  }, 6000);
}

init();
