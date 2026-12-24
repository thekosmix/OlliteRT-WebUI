import { truncateForContext } from "./utils.js";

export const TOOL_GROUNDING_RULE =
  "IMPORTANT TOOL RULES:\n" +
  "1. Action-first: emit tool calls (search, fetch_url_content, code_compiler) IMMEDIATELY with ZERO preamble or essay. Never explain algorithms before code_compiler succeeds.\n" +
  "2. Copy URLs, IDs, and problem requirements from tool outputs verbatim before coding.\n" +
  "3. For code_compiler, ALWAYS prefer language \"py\" (Python 3) or \"js\" (JavaScript) unless the user asks for another language. Write a short (under 25 lines), comment-free, self-contained script with simple single-word variable names (no underscores) and sample tests. If it fails, read the error line and Hint/Did-you-mean, fix it, and re-run until exit_code is 0.\n" +
  "4. ONLY AFTER code_compiler succeeds (exit_code 0), reply concisely with the complete working code in a fenced markdown block and the exact verified program output.";


export function collapseRepeatedToolSegments(name) {
  // Collapse small-model stutters like "Local-Tools__code_code_compiler" -> "Local-Tools__code_compiler"
  return String(name || "")
    .replace(/_{3,}/g, "__")
    .split("__")
    .map((part) => {
      const segs = part.split("_");
      const out = [];
      for (const seg of segs) {
        if (out.length === 0 || out[out.length - 1].toLowerCase() !== seg.toLowerCase()) {
          out.push(seg);
        }
      }
      return out.join("_");
    })
    .join("__");
}

export function resolveMappedTool(fnName, toolMap) {
  const clean = String(fnName || "").trim();
  if (!clean) return { safeName: "", mapped: null };
  if (toolMap.has(clean)) return { safeName: clean, mapped: toolMap.get(clean) };

  // Case-insensitive match on full safeName
  const lower = clean.toLowerCase();
  for (const [k, v] of toolMap.entries()) {
    if (k.toLowerCase() === lower) return { safeName: k, mapped: v };
  }

  // Collapse stuttered segments (e.g. "Local-Tools__code_code_compiler" -> "Local-Tools__code_compiler")
  const deduped = collapseRepeatedToolSegments(clean);
  if (deduped !== clean) {
    if (toolMap.has(deduped)) return { safeName: deduped, mapped: toolMap.get(deduped) };
    const dLower = deduped.toLowerCase();
    for (const [k, v] of toolMap.entries()) {
      if (k.toLowerCase() === dLower) return { safeName: k, mapped: v };
    }
  }

  // Unambiguous fallback match on bare MCP tool name (e.g. "code_compiler" or "code_code_compiler")
  const bareCandidate = deduped.includes("__") ? deduped.split("__").pop() : deduped;
  const bareLower = bareCandidate.toLowerCase();
  const bareMatches = [];
  for (const [k, v] of toolMap.entries()) {
    if (v.tool === clean || v.tool.toLowerCase() === lower || v.tool.toLowerCase() === bareLower) {
      bareMatches.push({ safeName: k, mapped: v });
    }
  }
  if (bareMatches.length === 1) return bareMatches[0];
  return { safeName: clean, mapped: null };
}

export function repairJsonString(raw) {
  let s = String(raw || "").trim();
  // Strip accidental markdown fences
  const fence = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fence) s = fence[1].trim();

  // Convert Gemma 4 <|"|> string delimiters if leaked into JSON
  if (s.includes('<|"|>')) {
    s = s.replace(/<\|"\|>([\s\S]*?)<\|"\|>/g, (_, inner) => JSON.stringify(inner));
  }

  // Escape literal control characters (newlines/tabs) that appear inside JSON strings
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
      } else if (ch === "\\") {
        out += ch;
        escaped = true;
      } else if (ch === '"') {
        out += ch;
        inString = false;
      } else if (ch === "\n") {
        out += "\\n";
      } else if (ch === "\r") {
        out += "\\r";
      } else if (ch === "\t") {
        out += "\\t";
      } else if (ch.charCodeAt(0) < 0x20) {
        out += `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
      } else {
        out += ch;
      }
    } else {
      if (ch === '"') inString = true;
      out += ch;
    }
  }

  // Remove trailing commas before } or ] outside strings
  let finalStr = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inString) {
      finalStr += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
    } else {
      if (ch === '"') {
        inString = true;
        finalStr += ch;
      } else if (ch === ",") {
        let j = i + 1;
        while (j < out.length && /\s/.test(out[j])) j++;
        if (j < out.length && (out[j] === "}" || out[j] === "]")) {
          continue; // skip trailing comma
        }
        finalStr += ch;
      } else {
        finalStr += ch;
      }
    }
  }
  return finalStr;
}

export function tryParseToolArguments(rawArgs) {
  if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    return { ok: true, args: rawArgs, repaired: false };
  }
  const str = typeof rawArgs === "string" ? rawArgs.trim() : "";
  if (!str) return { ok: true, args: {}, repaired: false };

  try {
    const parsed = JSON.parse(str);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { ok: true, args: parsed, repaired: false };
    }
    return { ok: false, raw: str, error: "Tool arguments must be a JSON object" };
  } catch (firstErr) {
    try {
      const repaired = repairJsonString(str);
      const parsed = JSON.parse(repaired);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { ok: true, args: parsed, repaired: true };
      }
      return { ok: false, raw: str, error: "Repaired JSON is not an object" };
    } catch {
      return { ok: false, raw: str, error: firstErr.message };
    }
  }
}

export function parseGemmaFcObjectTolerant(rawObj) {
  // Tolerantly parse Gemma 4 FC object: {code:<|"|>...<|"|>,language:<|"|>python<|"|>}
  // Even when the model drops a closing <|"|> right before ",nextKey:"!
  const s = String(rawObj || "").trim();
  if (!s.startsWith("{") || !s.endsWith("}")) return { ok: false };
  const inner = s.slice(1, -1).trim();
  if (!inner) return { ok: true, args: {} };

  // Fast path: standard Gemma <|"|> quoting
  let normalized = s.replace(/<\|"\|>([\s\S]*?)<\|"\|>/g, (_, v) => JSON.stringify(v));
  normalized = normalized.replace(/([{,]\s*)([a-zA-Z_][a-zA-Z0-9_]*)(\s*:)/g, '$1"$2"$3');
  const fast = tryParseToolArguments(normalized);
  if (fast.ok) return fast;

  // Tolerant key:value scanner handling dropped closing <|"|> delimiters
  const args = {};
  const keyRe = /(?:^|,)\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*:/g;
  const matches = [];
  let m;
  while ((m = keyRe.exec(inner)) !== null) {
    matches.push({ key: m[1], matchStart: m.index, valStart: m.index + m[0].length });
  }
  if (matches.length === 0) return { ok: false };

  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i];
    const nextStart = i + 1 < matches.length ? matches[i + 1].matchStart : inner.length;
    let rawVal = inner.slice(cur.valStart, nextStart).trim();
    if (rawVal.startsWith('<|"|>')) {
      rawVal = rawVal.slice(5);
      if (rawVal.endsWith('<|"|>')) rawVal = rawVal.slice(0, -5);
      args[cur.key] = rawVal;
    } else if (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) {
      try { args[cur.key] = JSON.parse(rawVal); } catch { args[cur.key] = rawVal.slice(1, -1); }
    } else if (rawVal === "true" || rawVal === "false") {
      args[cur.key] = rawVal === "true";
    } else if (/^-?\d+(?:\.\d+)?$/.test(rawVal)) {
      args[cur.key] = Number(rawVal);
    } else {
      args[cur.key] = rawVal.replace(/<\|"\|>/g, "");
    }
  }
  return Object.keys(args).length > 0 ? { ok: true, args, repaired: true } : { ok: false };
}

export function isRecoverableToolParseError(errMsg) {
  if (!errMsg) return false;
  return /Failed to parse (?:tool calls|FC tool calls)|Status Code:\s*3.*(?:parse|tool\s*call)/i.test(String(errMsg));
}

export function isSalvagedCallRunnable(mapped, args) {
  if (!mapped || !args || typeof args !== "object") return false;
  // Reject if parser error internals leaked into any key or string value
  const keys = Object.keys(args);
  if (keys.some((k) => /^(?:offending_token|start_token|states_stack|token_index|offending_state|read_only|base|channel)$/.test(k))) {
    return false;
  }
  for (const v of Object.values(args)) {
    if (typeof v === "string" && /ParseCancelledError|Failed to parse FC tool calls|NoViableAltError|BaseRecognitionError|<\|?tool_call\|?>/i.test(v)) {
      return false;
    }
  }
  if (mapped.tool === "code_compiler") {
    const code = String(args.code || "").trim();
    const lang = String(args.language || "").toLowerCase().trim();
    if (!code || !/^[a-z0-9_+-]{1,16}$/.test(lang)) return false;
    // Reject Python code that was collapsed onto a single line by FC parse corruption
    if ((lang === "py" || lang === "python" || lang === "python3") && !code.includes("\n")) {
      if (/\b(?:def|class|for|while|if|try|import)\b.*\b(?:def|for|while|if|return|print)\b/.test(code)) {
        return false;
      }
    }
  }
  return true;
}

export function extractTextToolCalls(text, toolMap) {
  if (!text || !toolMap || toolMap.size === 0) return { toolCalls: [], cleanedText: text || "" };
  const extracted = [];
  let cleaned = text;
  let seq = 0;

  // Pattern 1: <tool_call>{ "name": "...", "arguments": {...} }</tool_call>
  cleaned = cleaned.replace(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi, (full, inner) => {
    const parsed = tryParseToolArguments(inner);
    if (parsed.ok && typeof parsed.args.name === "string") {
      const { safeName, mapped } = resolveMappedTool(parsed.args.name, toolMap);
      if (mapped) {
        const argVal = parsed.args.arguments ?? parsed.args.parameters ?? {};
        extracted.push({
          id: `call_txt_${Date.now()}_${seq++}`,
          type: "function",
          function: {
            name: safeName,
            arguments: typeof argVal === "string" ? argVal : JSON.stringify(argVal)
          }
        });
        return "";
      }
    }
    return full;
  });

  // Pattern 2: Gemma 4 <|tool_call>call:tool_name{...}<tool_call|> (and <|tool_call|>)
  cleaned = cleaned.replace(/<\|tool_call>\s*call:([a-zA-Z0-9_.-]+)\s*(\{[\s\S]*?\})\s*<\|?tool_call\|>/gi, (full, name, rawObj) => {
    const { safeName, mapped } = resolveMappedTool(name, toolMap);
    if (!mapped) return full;
    const parsed = parseGemmaFcObjectTolerant(rawObj);
    if (parsed.ok && isSalvagedCallRunnable(mapped, parsed.args)) {
      extracted.push({
        id: `call_gemma_${Date.now()}_${seq++}`,
        type: "function",
        function: {
          name: safeName,
          arguments: JSON.stringify(parsed.args)
        }
      });
      return "";
    }
    return full;
  });

  return { toolCalls: extracted, cleanedText: cleaned.trim() };
}

export function salvageToolCallsFromFcError(errMsg, toolMap) {
  if (!errMsg || !toolMap || toolMap.size === 0) return [];
  // Isolate ONLY the model response portion BEFORE "error: Failed to parse..." so Rust/ANTLR debug structs never leak in
  const fullIdx = errMsg.indexOf("full response:");
  let slice = fullIdx >= 0 ? errMsg.slice(fullIdx + "full response:".length) : errMsg;
  const errTrailIdx = slice.search(/\berror:\s*Failed to parse\b/i);
  if (errTrailIdx >= 0) slice = slice.slice(0, errTrailIdx);

  const direct = extractTextToolCalls(slice, toolMap);
  if (direct.toolCalls.length > 0) return direct.toolCalls;

  // Fallback: bare call:ToolName{...} bounded before any closing <tool_call|> tag
  const closeTagIdx = slice.search(/<\|?tool_call\|>/i);
  const bounded = closeTagIdx >= 0 ? slice.slice(0, closeTagIdx) : slice;
  const m = bounded.match(/call:([a-zA-Z0-9_.-]+)\s*(\{[\s\S]*\})/);
  if (!m) return [];
  const { safeName, mapped } = resolveMappedTool(m[1], toolMap);
  if (!mapped) return [];
  const parsed = parseGemmaFcObjectTolerant(m[2]);
  if (parsed.ok && isSalvagedCallRunnable(mapped, parsed.args)) {
    return [{
      id: `call_salvaged_${Date.now()}`,
      type: "function",
      function: {
        name: safeName,
        arguments: JSON.stringify(parsed.args)
      }
    }];
  }
  return [];
}

export function looksLikeUnfulfilledToolPromise(text, toolExecutions = []) {
  const s = (text || "").trim();
  if (!s) return true;
  const hasCodeBlock = /```[\s\S]*?```/.test(s);
  if (hasCodeBlock) {
    // Even with a code block, if the latest code_compiler execution failed and the model claims it verified/ran it, nudge to actually re-run!
    const lastCodeExec = [...toolExecutions].reverse().find((ex) => ex?.tool === "code_compiler");
    if (lastCodeExec && lastCodeExec.status === "error" && /\b(re-?invoked|ran the code|tested|verified|output is|result is)\b/i.test(s)) {
      return true;
    }
    return false;
  }
  if (s.length > 900) return false;
  // Dangling colon introducing code or output that was never emitted (e.g. "Here is the final code and the result:")
  if (/:$/.test(s) && /\b(code|solution|result|output|execution|implementation|script|program|fix)\b/i.test(s)) {
    return true;
  }
  return /\b(will run|will test|will execute|will use the|running the tests|run the tests again|try again|re-?invok(?:e|ed|ing) the tool|invok(?:e|ed|ing) the tool|corrected the (?:code|variable|typo|error|bug)|fixed the (?:code|variable|typo|error|bug)|here is the (?:corrected|final|updated)|let me (?:run|test|fix|execute|try|check))\b/i.test(s);
}

export function compactOlderFailedToolRounds(apiMessages) {
  // Keep the most recent failed code_compiler round verbatim, but shrink older failed drafts
  // so small on-device models (e.g. 4B) don't get confused by 3-4 conflicting buggy versions.
  const codeFailAssistantIndices = [];
  for (let i = 0; i < apiMessages.length - 1; i++) {
    const m = apiMessages[i];
    const next = apiMessages[i + 1];
    if (
      m.role === "assistant" &&
      Array.isArray(m.tool_calls) &&
      m.tool_calls.length === 1 &&
      /code_compiler/i.test(m.tool_calls[0]?.function?.name || "") &&
      next.role === "tool" &&
      /Traceback|Error:|IndentationError|SyntaxError|NameError|UnboundLocalError|VariableGet|main\.c:|identifier expected|undefined|cannot find|timed out|exit_code/i.test(next.content || "")
    ) {
      codeFailAssistantIndices.push(i);
    }
  }
  if (codeFailAssistantIndices.length <= 1) return;
  // Compact all failed code_compiler attempts except the very latest one
  for (let k = 0; k < codeFailAssistantIndices.length - 1; k++) {
    const idx = codeFailAssistantIndices[k];
    const asst = apiMessages[idx];
    const toolMsg = apiMessages[idx + 1];
    if (asst.tool_calls?.[0]?.function?.arguments && asst.tool_calls[0].function.arguments.length > 220) {
      let origLang = "py";
      try {
        const parsed = JSON.parse(asst.tool_calls[0].function.arguments);
        if (parsed && typeof parsed.language === "string" && parsed.language.trim()) {
          origLang = parsed.language.trim();
        }
      } catch {}
      asst.tool_calls[0].function.arguments = JSON.stringify({
        language: origLang,
        code: "/* earlier failed attempt omitted */"
      });
    }
    if (toolMsg.content && toolMsg.content.length > 260) {
      const lines = toolMsg.content.trim().split("\n");
      toolMsg.content = lines.slice(-2).join("\n").slice(0, 260);
    }
  }
}

