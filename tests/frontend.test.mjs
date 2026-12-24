import test from "node:test";
import assert from "node:assert/strict";

import { escapeHtml, isUrlConfigured, resetCodeBlockSeq, truncateForContext } from "../static/js/utils.js";
import { looksLikeInlineMath, renderLatexExpr } from "../static/js/latex.js";
import {
  extractToolUrlIndex,
  renderMarkdown,
  repairTextUrlsFromTools,
  splitThinking,
  stripModelControlTokens,
} from "../static/js/markdown.js";
import {
  collapseRepeatedToolSegments,
  compactOlderFailedToolRounds,
  extractTextToolCalls,
  parseGemmaFcObjectTolerant,
  repairJsonString,
  resolveMappedTool,
  salvageToolCallsFromFcError,
  tryParseToolArguments,
} from "../static/js/tool_salvage.js";
import { parsePocketRunnerInput } from "../static/js/onboarding.js";

test("utils: escapeHtml, isUrlConfigured, truncateForContext", () => {
  assert.equal(escapeHtml('<script>"&</script>'), "&lt;script&gt;&quot;&amp;&lt;/script&gt;");
  assert.equal(isUrlConfigured("http://192.168.1.9:8000"), true);
  assert.equal(isUrlConfigured("http://<your-phone-ip>:8000"), false);
  assert.equal(isUrlConfigured("ftp://example.com"), false);

  const big = "A".repeat(2000);
  const clipped = truncateForContext(big, 300);
  assert.ok(clipped.length < 400);
  assert.match(clipped, /\[truncated \d+ chars\]/);
});

test("latex: renders fractions, roots, greek symbols, and inline math detection", () => {
  const fracHtml = renderLatexExpr("\\frac{a+b}{2}", true);
  assert.match(fracHtml, /class="math-block"/);
  assert.match(fracHtml, /class="math-frac"/);

  const greekHtml = renderLatexExpr("\\alpha + \\sqrt{x^2 + 1}", false);
  assert.match(greekHtml, /α/);
  assert.match(greekHtml, /√/);
  assert.match(greekHtml, /<sup>2<\/sup>/);

  assert.equal(looksLikeInlineMath("x^2 + y^2 = 1"), true);
  assert.equal(looksLikeInlineMath("100"), false);
});

test("markdown: control token stripping, thinking split, LaTeX & URL repair", () => {
  assert.equal(stripModelControlTokens("Hello <|turn|> world <end_of_turn>"), "Hello  world ");

  const think = splitThinking("<think>step 1</think>Final answer");
  assert.equal(think.reasoning, "step 1");
  assert.equal(think.body, "Final answer");

  resetCodeBlockSeq();
  const md = renderMarkdown("# Title\n\nHere is $x^2$ and:\n\n```py\nprint(42)\n```");
  assert.match(md, /<h1>Title<\/h1>/);
  assert.match(md, /class="math-inline"/);
  assert.match(md, /code-1/);

  const toolExecs = [
    { resultText: "Found docs at https://example.com/guide/getting-started-v2" },
  ];
  const urlIndex = extractToolUrlIndex(toolExecs);
  assert.equal(urlIndex.exactSet.has("https://example.com/guide/getting-started-v2"), true);
  const repaired = repairTextUrlsFromTools("See https://example.com/guide/getting-started-v2", toolExecs);
  assert.match(repaired.text, /getting-started-v2/);
});

test("tool_salvage: resolves stuttered tool names, repairs JSON, salvages Gemma FC errors", () => {
  assert.equal(collapseRepeatedToolSegments("Local-Tools__code_code_compiler"), "Local-Tools__code_compiler");

  const toolMap = new Map([
    ["Local-Tools__code_compiler", { server: "Local-Tools", tool: "code_compiler", autoApprove: true }],
    ["Local-Tools__search", { server: "Local-Tools", tool: "search", autoApprove: true }],
  ]);

  const resolved = resolveMappedTool("Local-Tools__code_code_compiler", toolMap);
  assert.equal(resolved.mapped?.tool, "code_compiler");

  const repaired = repairJsonString('{"language":"py","code":"print(1)\nprint(2)"}');
  const parsed = tryParseToolArguments(repaired);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.args.language, "py");

  const gemmaObj = parseGemmaFcObjectTolerant('{language:<|"|>py<|"|>,code:<|"|>print(42)<|"|>}');
  assert.equal(gemmaObj.ok, true);
  assert.equal(gemmaObj.args.language, "py");
  assert.equal(gemmaObj.args.code, "print(42)");

  const textCalls = extractTextToolCalls(
    '<|tool_call>call:code_compiler{language:<|"|>py<|"|>,code:<|"|>print(7*6)<|"|>}<tool_call|>',
    toolMap
  );
  assert.equal(textCalls.toolCalls.length, 1);
  assert.equal(textCalls.toolCalls[0].function.name, "Local-Tools__code_compiler");
  assert.equal(JSON.parse(textCalls.toolCalls[0].function.arguments).code, "print(7*6)");

  const fcErr = 'full response: call:code_compiler{language:<|"|>js<|"|>,code:<|"|>console.log(1+1)<|"|>} error: Failed to parse FC';
  const salvaged = salvageToolCallsFromFcError(fcErr, toolMap);
  assert.equal(salvaged.length, 1);
  assert.equal(JSON.parse(salvaged[0].function.arguments).language, "js");

  const msgs = [
    { role: "user", content: "hi" },
    { role: "assistant", content: "", tool_calls: [{ id: "1", function: { name: "Local-Tools__code_compiler", arguments: JSON.stringify({ language: "py", code: "a = " + "1+".repeat(150) }) } }] },
    { role: "tool", tool_call_id: "1", content: "Traceback: SyntaxError: " + "x".repeat(400) },
    { role: "assistant", content: "", tool_calls: [{ id: "2", function: { name: "Local-Tools__code_compiler", arguments: JSON.stringify({ language: "py", code: "print(bad)" }) } }] },
    { role: "tool", tool_call_id: "2", content: "NameError: name 'bad' is not defined" },
  ];
  compactOlderFailedToolRounds(msgs);
  assert.ok(msgs[2].content.length <= 260);
  assert.match(msgs[1].tool_calls[0].function.arguments, /earlier failed attempt omitted/);
  assert.equal(msgs[4].content, "NameError: name 'bad' is not defined");
});

test("onboarding: parsePocketRunnerInput handles URLs, bare host:port, and MCP JSON", () => {
  // 1. Bare host:port + manual token
  const r1 = parsePocketRunnerInput("192.168.1.42:8090", "tok123");
  assert.equal(r1.ok, true);
  assert.equal(r1.mcpUrl, "http://192.168.1.42:8090/mcp");
  assert.equal(r1.healthUrl, "http://192.168.1.42:8090/health");
  assert.equal(r1.headers.Authorization, "Bearer tok123");

  // 2. Full /mcp URL
  const r2 = parsePocketRunnerInput("http://192.168.1.42:8090/mcp");
  assert.equal(r2.ok, true);
  assert.equal(r2.mcpUrl, "http://192.168.1.42:8090/mcp");
  assert.equal(r2.healthUrl, "http://192.168.1.42:8090/health");

  // 3. Pasted Pocket Runner mcpServers JSON
  const snippet = JSON.stringify({
    mcpServers: {
      "pocket-runner": {
        transport: "http",
        url: "http://192.168.1.9:8090/mcp",
        headers: { Authorization: "Bearer abcdef" },
      },
    },
  });
  const r3 = parsePocketRunnerInput(snippet);
  assert.equal(r3.ok, true);
  assert.equal(r3.serverName, "pocket-runner");
  assert.equal(r3.token, "abcdef");
  assert.equal(r3.healthUrl, "http://192.168.1.9:8090/health");

  // 4. Rejects placeholder & broken JSON
  assert.equal(parsePocketRunnerInput("http://<phone-ip>:8090").ok, false);
  assert.equal(parsePocketRunnerInput("{not json").ok, false);
});
