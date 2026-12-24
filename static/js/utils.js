// Shared pure utilities (zero dependencies)

let codeBlockSeq = 0;

export function nextCodeBlockId() {
  return `code-${++codeBlockSeq}`;
}

export function resetCodeBlockSeq() {
  codeBlockSeq = 0;
}

export function isUrlConfigured(url) {
  return Boolean(url && /^https?:\/\/[^<>\s]+$/.test(url.trim()));
}

export function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function truncateForContext(str, maxChars = 1200) {
  const s = String(str ?? "");
  if (s.length <= maxChars) return s;
  const headLen = Math.floor(maxChars * 0.65);
  const tailLen = Math.max(80, maxChars - headLen - 32);
  return `${s.slice(0, headLen)}\n...[truncated ${s.length - headLen - tailLen} chars]...\n${s.slice(-tailLen)}`;
}
