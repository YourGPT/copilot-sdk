// OpenAI-format providers must not receive an empty assistant turn. The Copilot
// client sends its streaming placeholder ({ role: "assistant", content: "" }) in the
// first request's history; OpenAI ignores it but Gemini's OpenAI-compatible endpoint
// rejects it with a 400, so the shared formatter drops it.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const root = process.env.PR_LLM_ROOT || path.resolve(__dirname, "..");
const { formatMessagesForOpenAI } = require(
  path.join(root, "dist/adapters/index.js"),
);

test("drops assistant messages with no content, tool calls or replay state", () => {
  const formatted = formatMessagesForOpenAI(
    [
      { role: "user", content: "hi" },
      { role: "assistant", content: "" },
      { role: "assistant", content: null },
    ],
    "system",
  );
  assert.deepEqual(formatted, [
    { role: "system", content: "system" },
    { role: "user", content: "hi" },
  ]);
});

test("keeps assistant messages that carry text, tool calls or provider metadata", () => {
  const toolCalls = [
    { id: "c1", type: "function", function: { name: "t", arguments: "{}" } },
  ];
  const formatted = formatMessagesForOpenAI(
    [
      { role: "assistant", content: "ok" },
      { role: "assistant", content: "", tool_calls: toolCalls },
      { role: "tool", tool_call_id: "c1", content: "{}" },
      {
        role: "assistant",
        content: "",
        providerMetadata: { openai: { x: 1 } },
      },
    ],
    undefined,
    true,
  );
  assert.equal(formatted.length, 4);
  assert.equal(formatted[0].content, "ok");
  // content: "" with tool calls becomes null (Gemini/xAI reject the empty string)
  assert.equal(formatted[1].content, null);
  assert.deepEqual(formatted[1].tool_calls, toolCalls);
  assert.equal(formatted[2].role, "tool");
  assert.deepEqual(formatted[3].providerMetadata, { openai: { x: 1 } });
});

test("drops an empty assistant turn whose provider metadata is not being sent", () => {
  const formatted = formatMessagesForOpenAI(
    [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: "",
        providerMetadata: { openai: { x: 1 } },
      },
    ],
    undefined,
    false,
  );
  assert.deepEqual(formatted, [{ role: "user", content: "hi" }]);
});
