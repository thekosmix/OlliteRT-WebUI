import { escapeHtml } from "./utils.js";

// -----------------------------------------------------------------------
// Zero-Dependency LaTeX Math Renderer (inline & display)
// -----------------------------------------------------------------------
const LATEX_SYMBOLS = {
  le: "≤", leq: "≤", ge: "≥", geq: "≥", ne: "≠", neq: "≠",
  approx: "≈", equiv: "≡", sim: "∼", simeq: "≃", cong: "≅", propto: "∝",
  lt: "<", gt: ">", ll: "≪", gg: "≫",
  pm: "±", mp: "∓", times: "×", cdot: "·", div: "÷", ast: "∗", star: "⋆",
  oplus: "⊕", otimes: "⊗", circ: "∘", bullet: "•",
  infty: "∞", partial: "∂", nabla: "∇",
  ldots: "…", dots: "…", cdots: "⋯", vdots: "⋮", ddots: "⋱",
  in: "∈", notin: "∉", ni: "∋", subset: "⊂", subseteq: "⊆", supset: "⊃", supseteq: "⊇",
  cup: "∪", cap: "∩", setminus: "∖", emptyset: "∅", varnothing: "∅",
  forall: "∀", exists: "∃", nexists: "∄", neg: "¬", lnot: "¬", land: "∧", lor: "∨",
  to: "→", rightarrow: "→", leftarrow: "←", leftrightarrow: "↔",
  Rightarrow: "⇒", Leftarrow: "⇐", Leftrightarrow: "⇔", iff: "⟺", implies: "⟹", mapsto: "↦",
  lfloor: "⌊", rfloor: "⌋", lceil: "⌈", rceil: "⌉", langle: "⟨", rangle: "⟩",
  mid: "∣", parallel: "∥", perp: "⊥", angle: "∠",
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ε",
  zeta: "ζ", eta: "η", theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ",
  lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π", varpi: "ϖ",
  rho: "ρ", varrho: "ϱ", sigma: "σ", varsigma: "ς", tau: "τ", upsilon: "υ",
  phi: "φ", varphi: "ϕ", chi: "χ", psi: "ψ", omega: "ω",
  Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π",
  Sigma: "Σ", Upsilon: "Υ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
  mathbb: "", quad: " ", qquad: "  "
};

const LATEX_BIG_OPS = {
  sum: { sym: "∑", isWord: false },
  prod: { sym: "∏", isWord: false },
  coprod: { sym: "∐", isWord: false },
  int: { sym: "∫", isWord: false },
  bigcup: { sym: "⋃", isWord: false },
  bigcap: { sym: "⋂", isWord: false },
  bigoplus: { sym: "⨁", isWord: false },
  max: { sym: "max", isWord: true },
  min: { sym: "min", isWord: true },
  lim: { sym: "lim", isWord: true },
  sup: { sym: "sup", isWord: true },
  inf: { sym: "inf", isWord: true },
  argmax: { sym: "arg max", isWord: true },
  argmin: { sym: "arg min", isWord: true }
};

const LATEX_FUNC_NAMES = new Set([
  "log", "ln", "exp", "sin", "cos", "tan", "cot", "sec", "csc",
  "arcsin", "arccos", "arctan", "sinh", "cosh", "tanh",
  "gcd", "lcm", "det", "dim", "ker", "deg", "Pr", "mod", "bmod", "pmod"
]);

const LATEX_BB_MAP = { N: "ℕ", Z: "ℤ", Q: "ℚ", R: "ℝ", C: "ℂ", E: "𝔼", P: "ℙ" };

export function renderLatexExpr(rawTex, isDisplay = false) {
  const src = String(rawTex || "").trim();
  if (!src) return "";
  let pos = 0;
  const len = src.length;

  function skipWs() {
    while (pos < len && /\s/.test(src[pos])) pos++;
  }

  function readGroupOrAtom() {
    skipWs();
    if (pos >= len) return "";
    if (src[pos] === "{") {
      pos++;
      let depth = 1;
      const start = pos;
      while (pos < len && depth > 0) {
        if (src[pos] === "\\" && pos + 1 < len) { pos += 2; continue; }
        if (src[pos] === "{") depth++;
        else if (src[pos] === "}") depth--;
        if (depth > 0) pos++;
      }
      const inner = src.slice(start, pos);
      if (pos < len && src[pos] === "}") pos++;
      return inner;
    }
    if (src[pos] === "\\") {
      const start = pos;
      pos++;
      if (pos < len && /[a-zA-Z]/.test(src[pos])) {
        while (pos < len && /[a-zA-Z]/.test(src[pos])) pos++;
      } else if (pos < len) {
        pos++;
      }
      return src.slice(start, pos);
    }
    return src[pos++];
  }

  function parseSubSup() {
    let sub = null;
    let sup = null;
    while (true) {
      const saved = pos;
      skipWs();
      if (pos < len && (src[pos] === "_" || src[pos] === "^")) {
        const kind = src[pos++];
        const raw = readGroupOrAtom();
        const rendered = parseSeq(raw);
        if (kind === "_") sub = rendered;
        else sup = rendered;
      } else {
        pos = saved;
        break;
      }
    }
    return { sub, sup };
  }

  function parseSeq(text) {
    const prevPos = pos;
    const innerRenderer = renderLatexInner(text, isDisplay);
    pos = prevPos;
    return innerRenderer;
  }

  function renderLatexInner(input, displayMode) {
    let i = 0;
    const n = input.length;
    let html = "";

    const peekWs = () => { while (i < n && /\s/.test(input[i])) i++; };
    const readArg = () => {
      peekWs();
      if (i >= n) return "";
      if (input[i] === "{") {
        i++;
        let depth = 1;
        const st = i;
        while (i < n && depth > 0) {
          if (input[i] === "\\" && i + 1 < n) { i += 2; continue; }
          if (input[i] === "{") depth++;
          else if (input[i] === "}") depth--;
          if (depth > 0) i++;
        }
        const out = input.slice(st, i);
        if (i < n && input[i] === "}") i++;
        return out;
      }
      if (input[i] === "\\") {
        const st = i;
        i++;
        if (i < n && /[a-zA-Z]/.test(input[i])) {
          while (i < n && /[a-zA-Z]/.test(input[i])) i++;
        } else if (i < n) {
          i++;
        }
        return input.slice(st, i);
      }
      return input[i++];
    };

    const readScripts = () => {
      let sub = null;
      let sup = null;
      while (true) {
        const saved = i;
        peekWs();
        if (i < n && (input[i] === "_" || input[i] === "^")) {
          const kind = input[i++];
          const arg = readArg();
          const rendered = renderLatexInner(arg, false);
          if (kind === "_") sub = rendered;
          else sup = rendered;
        } else {
          i = saved;
          break;
        }
      }
      return { sub, sup };
    };

    const appendScripts = (base, scripts, stackedOp = null) => {
      if (stackedOp && (scripts.sub !== null || scripts.sup !== null)) {
        const cls = stackedOp.isWord ? "math-op-word" : "math-op-sym";
        return (
          `<span class="math-op-wrap">` +
          (scripts.sup !== null ? `<span class="math-op-sup">${scripts.sup}</span>` : "") +
          `<span class="${cls}">${escapeHtml(stackedOp.sym)}</span>` +
          (scripts.sub !== null ? `<span class="math-op-sub">${scripts.sub}</span>` : "") +
          `</span>`
        );
      }
      let res = base;
      if (scripts.sub !== null) res += `<sub>${scripts.sub}</sub>`;
      if (scripts.sup !== null) res += `<sup>${scripts.sup}</sup>`;
      return res;
    };

    while (i < n) {
      const ch = input[i];
      if (/\s/.test(ch)) {
        if (!html.endsWith(" ") && html.length > 0) html += " ";
        while (i < n && /\s/.test(input[i])) i++;
        continue;
      }
      if (ch === "{") {
        const grp = readArg();
        const scripts = readScripts();
        html += appendScripts(renderLatexInner(grp, false), scripts);
        continue;
      }
      if (ch === "}" || ch === "&") {
        i++;
        continue;
      }
      if (ch === "_" || ch === "^") {
        const scripts = readScripts();
        html += appendScripts("", scripts);
        continue;
      }
      if (ch === "\\") {
        i++;
        if (i >= n) break;
        if (!/[a-zA-Z]/.test(input[i])) {
          const esc = input[i++];
          if (esc === "\\" ) html += "<br>";
          else if (esc === "," || esc === ";" || esc === ":" || esc === " ") html += "&#8201;";
          else if (esc === "!") { /* thin negative space - omit */ }
          else html += escapeHtml(esc);
          continue;
        }
        const cmdStart = i;
        while (i < n && /[a-zA-Z]/.test(input[i])) i++;
        const cmd = input.slice(cmdStart, i);

        if (cmd === "left" || cmd === "right" || cmd === "big" || cmd === "Big" || cmd === "bigg" || cmd === "Bigg") {
          peekWs();
          if (i < n && input[i] === ".") { i++; continue; }
          continue;
        }
        if (cmd === "frac" || cmd === "dfrac" || cmd === "tfrac") {
          const num = renderLatexInner(readArg(), false);
          const den = renderLatexInner(readArg(), false);
          const scripts = readScripts();
          html += appendScripts(
            `<span class="math-frac"><span class="math-frac-num">${num}</span><span class="math-frac-den">${den}</span></span>`,
            scripts
          );
          continue;
        }
        if (cmd === "sqrt") {
          peekWs();
          let rootHtml = "";
          if (i < n && input[i] === "[") {
            i++;
            const rStart = i;
            while (i < n && input[i] !== "]") i++;
            rootHtml = `<sup>${renderLatexInner(input.slice(rStart, i), false)}</sup>`;
            if (i < n && input[i] === "]") i++;
          }
          const body = renderLatexInner(readArg(), false);
          const scripts = readScripts();
          html += appendScripts(
            `<span class="math-sqrt">${rootHtml}<span class="math-sqrt-rad">√</span><span class="math-sqrt-body">${body}</span></span>`,
            scripts
          );
          continue;
        }
        if (cmd === "text" || cmd === "textrm" || cmd === "mathrm" || cmd === "operatorname") {
          const arg = readArg();
          const scripts = readScripts();
          html += appendScripts(`<span class="math-rm">${escapeHtml(arg)}</span>`, scripts);
          continue;
        }
        if (cmd === "mathbf" || cmd === "textbf" || cmd === "boldsymbol") {
          const arg = readArg();
          const scripts = readScripts();
          html += appendScripts(`<span class="math-bf">${renderLatexInner(arg, false)}</span>`, scripts);
          continue;
        }
        if (cmd === "mathbb") {
          const arg = readArg().trim();
          const mapped = arg.split("").map((c) => LATEX_BB_MAP[c] || c).join("");
          const scripts = readScripts();
          html += appendScripts(`<span class="math-rm">${escapeHtml(mapped)}</span>`, scripts);
          continue;
        }
        if (cmd === "mathcal" || cmd === "mathit" || cmd === "mathsf" || cmd === "mathtt") {
          const arg = readArg();
          const scripts = readScripts();
          html += appendScripts(renderLatexInner(arg, false), scripts);
          continue;
        }
        if (LATEX_BIG_OPS[cmd]) {
          const op = LATEX_BIG_OPS[cmd];
          const scripts = readScripts();
          const base = `<span class="${op.isWord ? "math-op-word" : "math-op-sym"}">${escapeHtml(op.sym)}</span>`;
          html += appendScripts(base, scripts, op);
          continue;
        }
        if (LATEX_FUNC_NAMES.has(cmd)) {
          const scripts = readScripts();
          const label = cmd === "bmod" ? " mod " : cmd === "pmod" ? " (mod " + renderLatexInner(readArg(), false) + ")" : cmd;
          html += appendScripts(`<span class="math-rm">${cmd === "pmod" ? label : escapeHtml(label)}</span>`, scripts);
          continue;
        }
        if (Object.prototype.hasOwnProperty.call(LATEX_SYMBOLS, cmd)) {
          const scripts = readScripts();
          const sym = LATEX_SYMBOLS[cmd];
          const isRel = /^(le|leq|ge|geq|ne|neq|approx|equiv|sim|in|notin|subset|subseteq|to|rightarrow|leftarrow|Rightarrow|iff|implies|times|cdot|pm|mp|div)$/.test(cmd);
          const padded = isRel ? ` ${escapeHtml(sym)} ` : escapeHtml(sym);
          html += appendScripts(padded, scripts);
          continue;
        }
        // Fallback for unknown TeX commands: render clean name without ugly backslash
        const scripts = readScripts();
        html += appendScripts(`<span class="math-rm">${escapeHtml(cmd)}</span>`, scripts);
        continue;
      }
      if (/[a-zA-Z]/.test(ch)) {
        // Single letter variables italicized, multi-letter identifiers kept tidy
        const st = i;
        while (i < n && /[a-zA-Z]/.test(input[i])) i++;
        const word = input.slice(st, i);
        const scripts = readScripts();
        const base = word.length === 1
          ? `<span class="math-var">${escapeHtml(word)}</span>`
          : `<span class="math-var">${escapeHtml(word)}</span>`;
        html += appendScripts(base, scripts);
        continue;
      }
      if (/[0-9]/.test(ch)) {
        const st = i;
        while (i < n && /[0-9.]/.test(input[i])) i++;
        const num = input.slice(st, i);
        const scripts = readScripts();
        html += appendScripts(escapeHtml(num), scripts);
        continue;
      }
      // Punctuation / brackets / operators
      i++;
      const scripts = readScripts();
      const sym = ch === "-" ? "−" : ch;
      const isBin = ch === "=" || ch === "+" || ch === "<" || ch === ">";
      html += appendScripts(isBin ? ` ${escapeHtml(sym)} ` : escapeHtml(sym), scripts);
    }
    return html.replace(/\s{2,}/g, " ").trim();
  }

  const rendered = renderLatexInner(src, isDisplay);
  return isDisplay
    ? `<div class="math-block">${rendered}</div>`
    : `<span class="math-inline">${rendered}</span>`;
}

export function looksLikeInlineMath(expr) {
  const s = expr.trim();
  if (!s || s.length > 260) return false;
  // Avoid matching currency spans like "$5 and $10" (starts with number followed by plain words)
  if (/^\d[\d,.]*\s+[a-zA-Z]{2,}/.test(s)) return false;
  // Strong math signals: TeX commands, sub/superscripts, brackets/indexes, operators, or single variable
  return /\\[a-zA-Z]+|[_^=<>+\-*/[\]()]|^[a-zA-Z0-9]$/.test(s);
}

