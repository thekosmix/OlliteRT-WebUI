import { escapeHtml, nextCodeBlockId } from "./utils.js";
import { renderLatexExpr, looksLikeInlineMath } from "./latex.js";

export { escapeHtml, renderLatexExpr, looksLikeInlineMath };

const URL_RE = /https?:\/\/[^\s<>"'`]+/g;


export function splitTrailingUrlPunctuation(raw) {
  let url = raw;
  let trailing = "";
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (/[.,;:!?*_~]/.test(last)) {
      trailing = last + trailing;
      url = url.slice(0, -1);
    } else if (last === ")" && (url.match(/\(/g) || []).length < (url.match(/\)/g) || []).length) {
      trailing = last + trailing;
      url = url.slice(0, -1);
    } else if (last === "]" && (url.match(/\[/g) || []).length < (url.match(/\]/g) || []).length) {
      trailing = last + trailing;
      url = url.slice(0, -1);
    } else {
      break;
    }
  }
  return { url, trailing };
}

export function normalizePathKey(urlStr) {
  try {
    const u = new URL(urlStr);
    const p = u.pathname.replace(/\/+$/, "").toLowerCase();
    const segs = p.split("/").filter(Boolean);
    return { pathname: p, slug: segs.length ? segs[segs.length - 1] : "" };
  } catch {
    return { pathname: "", slug: "" };
  }
}

export function extractToolUrlIndex(toolExecutions = []) {
  const exactSet = new Set();
  const byPath = new Map();
  const bySlug = new Map();

  for (const ex of toolExecutions) {
    if (!ex?.resultText) continue;
    const matches = ex.resultText.match(URL_RE) || [];
    for (const m of matches) {
      const { url } = splitTrailingUrlPunctuation(m);
      if (!url) continue;
      exactSet.add(url);
      const { pathname, slug } = normalizePathKey(url);
      if (pathname && pathname.length > 1) {
        if (!byPath.has(pathname)) byPath.set(pathname, new Set());
        byPath.get(pathname).add(url);
      }
      if (slug && slug.length >= 4 && !["index.html", "index.htm"].includes(slug)) {
        if (!bySlug.has(slug)) bySlug.set(slug, new Set());
        bySlug.get(slug).add(url);
      }
    }
  }
  return { exactSet, byPath, bySlug };
}

export function resolveToolUrl(rawUrl, urlIndex, repairedMap = null) {
  if (repairedMap && repairedMap[rawUrl]) {
    return { url: rawUrl, original: repairedMap[rawUrl], status: "repaired" };
  }
  if (!urlIndex || urlIndex.exactSet.size === 0) {
    return { url: rawUrl, status: "normal" };
  }
  if (urlIndex.exactSet.has(rawUrl)) {
    return { url: rawUrl, status: "verified" };
  }
  const { pathname, slug } = normalizePathKey(rawUrl);
  if (pathname && urlIndex.byPath.has(pathname)) {
    const candidates = [...urlIndex.byPath.get(pathname)];
    if (candidates.length === 1) {
      return { url: candidates[0], original: rawUrl, status: "repaired" };
    }
  }
  if (slug && urlIndex.bySlug.has(slug)) {
    const candidates = [...urlIndex.bySlug.get(slug)];
    if (candidates.length === 1) {
      return { url: candidates[0], original: rawUrl, status: "repaired" };
    }
  }
  return { url: rawUrl, status: "unverified" };
}

export function repairTextUrlsFromTools(text, toolExecutions = []) {
  if (!text || !toolExecutions.length) return { text, repairedMap: {} };
  const urlIndex = extractToolUrlIndex(toolExecutions);
  if (urlIndex.exactSet.size === 0) return { text, repairedMap: {} };

  const repairedMap = {};
  const fixed = text.replace(URL_RE, (match) => {
    const { url, trailing } = splitTrailingUrlPunctuation(match);
    const resolved = resolveToolUrl(url, urlIndex);
    if (resolved.status === "repaired") {
      repairedMap[resolved.url] = resolved.original;
      return resolved.url + trailing;
    }
    return match;
  });
  return { text: fixed, repairedMap };
}

export function renderLinkHtml(rawUrl, displayLabel, urlIndex, repairedMap = null) {
  const resolved = resolveToolUrl(rawUrl, urlIndex, repairedMap);
  const href = resolved.url;
  const shownLabel = displayLabel === rawUrl ? href : displayLabel;
  const titleAttr = resolved.status === "repaired"
    ? ` title="${escapeHtml(`Auto-repaired from tool output (model wrote: ${resolved.original})`)}"`
    : resolved.status === "verified"
    ? ' title="Verified verbatim from tool output"'
    : "";
  let badge = "";
  if (resolved.status === "repaired") {
    badge = `<span class="link-badge repaired" title="${escapeHtml(`Fixed from model output: ${resolved.original}`)}">✓ verified</span>`;
  } else if (resolved.status === "unverified") {
    badge = `<span class="link-badge unverified" title="This URL did not appear in tool outputs for this turn">? unverified</span>`;
  }
  return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer"${titleAttr}>${escapeHtml(shownLabel)}</a>${badge}`;
}

export function linkifyPlainText(str) {
  if (!str) return "";
  let out = "";
  let lastIdx = 0;
  for (const m of str.matchAll(URL_RE)) {
    out += escapeHtml(str.slice(lastIdx, m.index));
    const { url, trailing } = splitTrailingUrlPunctuation(m[0]);
    out += `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(url)}</a>${escapeHtml(trailing)}`;
    lastIdx = m.index + m[0].length;
  }
  out += escapeHtml(str.slice(lastIdx));
  return out;
}

export function stripModelControlTokens(str) {
  if (!str) return "";
  return String(str)
    .replace(/<\|?channel\|?>(?:thought\b\s*)?/gi, "")
    .replace(/<\|?turn\|?>(?:model|user|thought|system)?/gi, "")
    .replace(/<\|?(?:start_of_turn|end_of_turn)\|?>(?:model|user|system)?/gi, "")
    .replace(/<\|?(?:thought|eos|bos|tool_response)\|?>/gi, "")
    .replace(/<\|tool_call>|<tool_call\|>|<\|tool_call\|>/gi, "");
}

export function splitThinking(content, explicitReasoning = "") {
  let reasoning = stripModelControlTokens(explicitReasoning || "");
  let body = content || "";

  // Extract closed <think>...</think> blocks
  body = body.replace(/<think>([\s\S]*?)<\/think>/gi, (_, inner) => {
    const cleaned = stripModelControlTokens(inner).trim();
    if (cleaned) reasoning = (reasoning ? reasoning + "\n\n" : "") + cleaned;
    return "";
  });

  // Extract Gemma 4 closed <|channel>thought ... <channel|> blocks
  body = body.replace(/<\|channel>\s*thought\b([\s\S]*?)<channel\|>/gi, (_, inner) => {
    const cleaned = stripModelControlTokens(inner).trim();
    if (cleaned) reasoning = (reasoning ? reasoning + "\n\n" : "") + cleaned;
    return "";
  });

  // Handle unclosed <think> during live streaming
  const openThinkIdx = body.search(/<think>/i);
  if (openThinkIdx !== -1) {
    const tail = stripModelControlTokens(body.slice(openThinkIdx + 7));
    body = body.slice(0, openThinkIdx);
    if (tail) reasoning = (reasoning ? reasoning + "\n\n" : "") + tail;
  }

  // Handle unclosed Gemma 4 <|channel>thought during live streaming
  const openChanMatch = body.match(/<\|channel>\s*thought\b/i);
  if (openChanMatch && openChanMatch.index !== undefined) {
    const tail = stripModelControlTokens(body.slice(openChanMatch.index + openChanMatch[0].length));
    body = body.slice(0, openChanMatch.index);
    if (tail) reasoning = (reasoning ? reasoning + "\n\n" : "") + tail;
  }

  body = stripModelControlTokens(body);
  return { reasoning: reasoning.trim(), body: body.trim() };
}

export function renderInline(rawText, urlIndex = null, repairedMap = null) {
  const tokens = [];
  const put = (html) => {
    const idx = tokens.length;
    tokens.push(html);
    return `\uE002TOK${idx}\uE003`;
  };

  // 1. Protect inline code spans first so URLs/asterisks/math inside code stay untouched
  let s = rawText.replace(/`([^`\n]+)`/g, (_, code) => put(`<code>${escapeHtml(code)}</code>`));

  // 2. Render inline LaTeX math: \(...\) and $...$ (before link/italic passes so _ and * stay intact)
  s = s.replace(/\\\(([^\\\n]|\\.)+?\\\)/g, (full) => {
    const inner = full.slice(2, -2);
    return inner.trim() ? put(renderLatexExpr(inner, false)) : full;
  });
  s = s.replace(/(?<!\\)\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\d)/g, (full, inner) => {
    if (!looksLikeInlineMath(inner)) return full;
    return put(renderLatexExpr(inner, false));
  });

  // 3. Markdown links [label](https://...)
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) =>
    put(renderLinkHtml(url, label, urlIndex, repairedMap))
  );

  // 4. Bare http(s):// URLs
  s = s.replace(URL_RE, (match) => {
    const { url, trailing } = splitTrailingUrlPunctuation(match);
    return put(renderLinkHtml(url, url, urlIndex, repairedMap)) + trailing;
  });

  // 5. Escape remaining text, then apply bold & italic safely
  s = escapeHtml(s);
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");

  return s.replace(/\uE002TOK(\d+)\uE003/g, (_, i) => tokens[Number(i)]);
}

export function renderMarkdown(md, urlIndex = null, repairedMap = null) {
  if (!md) return "";
  const blocks = [];
  let text = stripModelControlTokens(md).replace(/```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = blocks.length;
    const id = nextCodeBlockId();
    const label = lang ? `Copy ${lang} code` : "Copy code";
    blocks.push(
      `<div class="code-block">` +
        `<div class="code-header">` +
          `<span>${escapeHtml(lang || "code")}</span>` +
          `<span class="copy">` +
            `<button type="button" class="copy-button" command="--copy" commandfor="${id}" aria-label="${escapeHtml(label)}">Copy</button>` +
            `<span class="tip" role="status"></span>` +
          `</span>` +
        `</div>` +
        `<pre tabindex="0"><code id="${id}">${escapeHtml(code.replace(/\n$/, ""))}</code></pre>` +
      `</div>`
    );
    return `\n\uE000BLOCK${idx}\uE001\n`;
  });

  // Unclosed streaming code fence
  text = text.replace(/```([a-zA-Z0-9_+-]*)\n([\s\S]*)$/, (_, lang, code) => {
    const idx = blocks.length;
    const id = nextCodeBlockId();
    blocks.push(
      `<div class="code-block">` +
        `<div class="code-header"><span>${escapeHtml(lang || "code")}</span></div>` +
        `<pre><code id="${id}">${escapeHtml(code)}</code></pre>` +
      `</div>`
    );
    return `\n\uE000BLOCK${idx}\uE001\n`;
  });

  // Block display math: $$...$$ and \[...\]
  text = text.replace(/\$\$([\s\S]+?)\$\$/g, (_, inner) => {
    const idx = blocks.length;
    blocks.push(renderLatexExpr(inner, true));
    return `\n\uE000BLOCK${idx}\uE001\n`;
  });
  text = text.replace(/\\\[([\s\S]+?)\\\]/g, (_, inner) => {
    const idx = blocks.length;
    blocks.push(renderLatexExpr(inner, true));
    return `\n\uE000BLOCK${idx}\uE001\n`;
  });

  const lines = text.split("\n");
  const out = [];
  let i = 0;

  const isBlockPlaceholder = (l) => /^\uE000BLOCK\d+\uE001$/.test(l.trim());
  const isHeading = (l) => /^#{1,3}\s+/.test(l);
  const isQuote = (l) => /^>\s?/.test(l);
  const isUl = (l) => /^\s*[-*+]\s+/.test(l);
  const isOl = (l) => /^\s*(\d+)\.\s+(.*)$/.test(l);

  // Look ahead to see if another ordered list item follows soon (ignoring blank lines & short continuation lines like "Link: ...")
  function hasUpcomingOlItem(startIdx) {
    let nonBlankSeen = 0;
    for (let k = startIdx; k < lines.length && k < startIdx + 6; k++) {
      const line = lines[k];
      if (!line.trim()) continue;
      if (isOl(line)) return true;
      if (isHeading(line) || isBlockPlaceholder(line) || isQuote(line) || isUl(line)) return false;
      nonBlankSeen++;
      if (nonBlankSeen > 2) return false;
    }
    return false;
  }

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) { i++; continue; }

    if (isBlockPlaceholder(trimmed)) {
      out.push(trimmed);
      i++;
      continue;
    }

    const hMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (hMatch) {
      const lvl = hMatch[1].length;
      out.push(`<h${lvl}>${renderInline(hMatch[2], urlIndex, repairedMap)}</h${lvl}>`);
      i++;
      continue;
    }

    if (isQuote(trimmed)) {
      const qLines = [];
      while (i < lines.length && isQuote(lines[i].trim())) {
        qLines.push(renderInline(lines[i].trim().replace(/^>\s?/, ""), urlIndex, repairedMap));
        i++;
      }
      out.push(`<blockquote>${qLines.join("<br>")}</blockquote>`);
      continue;
    }

    if (isUl(line)) {
      const items = [];
      while (i < lines.length) {
        const m = lines[i].match(/^\s*[-*+]\s+(.*)$/);
        if (m) {
          items.push([renderInline(m[1], urlIndex, repairedMap)]);
          i++;
        } else if (items.length && lines[i].trim() && /^\s{2,}/.test(lines[i]) && !isOl(lines[i])) {
          items[items.length - 1].push(renderInline(lines[i].trim(), urlIndex, repairedMap));
          i++;
        } else {
          break;
        }
      }
      out.push(`<ul>${items.map((parts) => `<li>${parts.join("<br>")}</li>`).join("")}</ul>`);
      continue;
    }

    if (isOl(line)) {
      const firstMatch = line.match(/^\s*(\d+)\.\s+(.*)$/);
      const startNum = Number(firstMatch[1]) || 1;
      const items = [];
      while (i < lines.length) {
        const cur = lines[i];
        const m = cur.match(/^\s*(\d+)\.\s+(.*)$/);
        if (m) {
          items.push([renderInline(m[2], urlIndex, repairedMap)]);
          i++;
          continue;
        }
        if (!cur.trim()) {
          // Keep the same <ol> open across blank lines when continuation/next numbered item follows
          if (hasUpcomingOlItem(i + 1)) {
            i++;
            continue;
          }
          break;
        }
        // Attach continuation lines (like "Link: https://..." or indented details) into current <li>
        const looksLikeContinuation =
          /^\s{2,}/.test(cur) ||
          /^\*?Link:/i.test(cur.trim()) ||
          /^https?:\/\//i.test(cur.trim()) ||
          hasUpcomingOlItem(i + 1);
        if (items.length && looksLikeContinuation && !isHeading(cur) && !isBlockPlaceholder(cur) && !isQuote(cur) && !isUl(cur)) {
          items[items.length - 1].push(renderInline(cur.trim(), urlIndex, repairedMap));
          i++;
          continue;
        }
        break;
      }
      const startAttr = startNum !== 1 ? ` start="${startNum}"` : "";
      out.push(`<ol${startAttr}>${items.map((parts) => `<li>${parts.join("<br>")}</li>`).join("")}</ol>`);
      continue;
    }

    // Regular paragraph
    const pLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !isBlockPlaceholder(lines[i].trim()) &&
      !isHeading(lines[i].trim()) &&
      !isQuote(lines[i].trim()) &&
      !isUl(lines[i]) &&
      !isOl(lines[i])
    ) {
      pLines.push(renderInline(lines[i], urlIndex, repairedMap));
      i++;
    }
    out.push(`<p>${pLines.join("<br>")}</p>`);
  }

  return out.join("").replace(/\uE000BLOCK(\d+)\uE001/g, (_, idx) => blocks[Number(idx)]);
}
