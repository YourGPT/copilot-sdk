// SSE line parsing must tolerate the framing variants proxies produce.
const test = require("node:test");
const assert = require("node:assert/strict");
const { parseSSELine } = require("../packages/copilot-sdk/dist/core/index.cjs");

test("parses the standard 'data: ' form", () => {
  assert.deepEqual(
    parseSSELine('data: {"type":"message:delta","content":"Hi"}'),
    {
      type: "message:delta",
      content: "Hi",
    },
  );
  assert.deepEqual(parseSSELine("data: [DONE]"), { type: "done" });
});

test("accepts 'data:' without the optional space", () => {
  assert.deepEqual(parseSSELine('data:{"type":"message:end"}'), {
    type: "message:end",
  });
  assert.deepEqual(parseSSELine("data:[DONE]"), { type: "done" });
});

test("tolerates CRLF line endings", () => {
  assert.deepEqual(parseSSELine('data: {"type":"message:end"}\r'), {
    type: "message:end",
  });
  assert.deepEqual(parseSSELine("data: [DONE]\r"), { type: "done" });
  assert.equal(parseSSELine("\r"), null);
});

test("skips comments, other fields, blank lines and invalid JSON", () => {
  assert.equal(parseSSELine(": heartbeat"), null);
  assert.equal(parseSSELine("event: ping"), null);
  assert.equal(parseSSELine("id: 7"), null);
  assert.equal(parseSSELine(""), null);
  assert.equal(parseSSELine("data: {not json"), null);
});

test("a CRLF-framed stream split on \\n (as HttpTransport does) parses cleanly", () => {
  const raw =
    'data: {"type":"message:start","id":"1"}\r\n\r\ndata: {"type":"message:delta","content":"a"}\r\n\r\ndata: [DONE]\r\n';
  const chunks = raw
    .split("\n")
    .map(parseSSELine)
    .filter((chunk) => chunk !== null);
  assert.deepEqual(
    chunks.map((c) => c.type),
    ["message:start", "message:delta", "done"],
  );
});
