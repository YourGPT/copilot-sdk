// HTTP entry points must reject malformed chat bodies with 400 before any provider call.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const {
  createRuntime,
  createHonoApp,
  createExpressMiddleware,
  describeInvalidChatRequest,
} = require(
  path.join(
    process.env.PR_LLM_ROOT || path.resolve(__dirname, ".."),
    "dist/index.js",
  ),
);

function fixtureRuntime() {
  let providerCalls = 0;
  const runtime = createRuntime({
    adapter: {
      provider: "fixture",
      model: "fixture",
      capabilities: {},
      async complete() {
        providerCalls++;
        return { content: "ok", toolCalls: [] };
      },
      async *stream() {
        providerCalls++;
        yield { type: "message:delta", content: "ok" };
        yield { type: "done" };
      },
    },
  });
  return { runtime, calls: () => providerCalls };
}

function post(body, init = {}) {
  return new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
    ...init,
  });
}

const invalidBodies = [
  ["non-JSON text", "not json", /valid JSON/],
  ["empty object", {}, /messages must be an array/],
  ["messages: string", { messages: "hi" }, /messages must be an array/],
  ["messages: [null]", { messages: [null] }, /messages\[0\] must be an object/],
  [
    "message without role",
    { messages: [{ content: "hi" }] },
    /role must be one of/,
  ],
  [
    "unknown role",
    { messages: [{ role: "bot", content: "hi" }] },
    /role must be one of/,
  ],
  [
    "content: object",
    { messages: [{ role: "user", content: { a: 1 } }] },
    /content must be a string or an array of content parts/,
  ],
  [
    "tools: string",
    { messages: [{ role: "user", content: "hi" }], tools: "x" },
    /tools must be an array/,
  ],
  [
    "tool without name",
    { messages: [{ role: "user", content: "hi" }], tools: [{}] },
    /tools must be an array/,
  ],
  [
    "streaming: string",
    { messages: [{ role: "user", content: "hi" }], streaming: "yes" },
    /streaming must be a boolean/,
  ],
  [
    "systemPrompt: number",
    { messages: [{ role: "user", content: "hi" }], systemPrompt: 5 },
    /systemPrompt must be a string/,
  ],
  [
    "config: array",
    { messages: [{ role: "user", content: "hi" }], config: [] },
    /config must be an object/,
  ],
];

for (const [label, body, pattern] of invalidBodies) {
  test(`handleRequest rejects ${label} with 400 and no provider call`, async () => {
    const { runtime, calls } = fixtureRuntime();
    const response = await runtime.handleRequest(post(body));
    assert.equal(response.status, 400);
    assert.equal(response.headers.get("content-type"), "application/json");
    const json = await response.json();
    assert.equal(json.success, false);
    assert.equal(json.code, "INVALID_REQUEST");
    assert.match(json.error, pattern);
    assert.equal(json.message, json.error);
    assert.equal(calls(), 0);
  });
}

test("handleRequest still serves valid streaming and JSON requests", async () => {
  const { runtime, calls } = fixtureRuntime();
  const sse = await runtime.handleRequest(
    post({ messages: [{ role: "user", content: "hi" }] }),
  );
  assert.equal(sse.status, 200);
  assert.match(await sse.text(), /"type":"done"/);
  const json = await runtime.handleRequest(
    post({ messages: [{ role: "user", content: "hi" }], streaming: false }),
  );
  assert.equal(json.status, 200);
  assert.equal((await json.json()).content, "ok");
  assert.equal(calls(), 2);
});

test("valid shapes pass: null/array content, tool messages, client tools, optional fields", () => {
  assert.equal(
    describeInvalidChatRequest({
      messages: [
        { role: "system", content: null },
        { role: "system", content: [{ type: "text", text: "x" }] },
        { role: "user", content: "hi", attachments: [] },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "c1",
              type: "function",
              function: { name: "t", arguments: "{}" },
            },
          ],
        },
        { role: "tool", content: "{}", tool_call_id: "c1" },
      ],
      tools: [{ name: "t", description: "d", inputSchema: { type: "object" } }],
      streaming: true,
      systemPrompt: "s",
      threadId: "thread",
      config: { temperature: 0 },
      extra: "ignored",
    }),
    null,
  );
  assert.equal(describeInvalidChatRequest({ messages: [] }), null);
});

test("Hono /chat/loop rejects malformed bodies with 400", async () => {
  const { runtime, calls } = fixtureRuntime();
  const app = createHonoApp(runtime);
  const bad = await app.request("/chat/loop", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: "nope" }),
  });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).code, "INVALID_REQUEST");
  const notJson = await app.request("/chat/loop", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{",
  });
  assert.equal(notJson.status, 400);
  assert.equal(calls(), 0);
  const ok = await app.request("/chat/loop", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(ok.status, 200);
  assert.equal(calls(), 1);
});

function expressResponse() {
  const state = { statusCode: undefined, json: undefined, written: "" };
  const res = {
    setHeader() {},
    write(chunk) {
      state.written += chunk;
      return true;
    },
    end() {},
    status(code) {
      state.statusCode = code;
      return { json: (data) => (state.json = data) };
    },
  };
  return { res, state };
}

test("Express handlers reject malformed bodies with 400", async () => {
  const { runtime, calls } = fixtureRuntime();
  for (const handler of [
    runtime.expressHandler(),
    createExpressMiddleware({
      adapter: {
        provider: "fixture",
        model: "fixture",
        capabilities: {},
        async *stream() {
          yield { type: "done" };
        },
      },
    }),
  ]) {
    const { res, state } = expressResponse();
    await handler({ body: undefined }, res);
    assert.equal(state.statusCode, 400);
    assert.equal(state.json.code, "INVALID_REQUEST");
    assert.equal(state.written, "");
  }
  const { res, state } = expressResponse();
  await runtime.expressHandler()(
    { body: { messages: [{ role: "user", content: "hi" }] } },
    res,
  );
  assert.equal(state.statusCode, undefined);
  assert.match(state.written, /"type":"done"/);
  assert.equal(calls(), 1);
});

test("null array fields count as absent (stores that persist missing fields as null)", () => {
  assert.equal(
    describeInvalidChatRequest({
      messages: [
        { role: "user", content: "hi", attachments: null },
        { role: "assistant", content: "x", tool_calls: null },
      ],
      tools: null,
      actions: null,
    }),
    null,
  );
});

test("handleRequest serves a body with null array fields", async () => {
  const { runtime, calls } = fixtureRuntime();
  const response = await runtime.handleRequest(
    post({
      messages: [
        { role: "user", content: "hi", attachments: null },
        { role: "assistant", content: "x", tool_calls: null },
        { role: "user", content: "again" },
      ],
      tools: null,
      actions: null,
      streaming: false,
    }),
  );
  assert.equal(response.status, 200);
  assert.equal((await response.json()).content, "ok");
  assert.equal(calls(), 1);
});

test("400 responses carry the same CORS header as the runtime's JSON responses", async () => {
  const { runtime } = fixtureRuntime();
  const invalid = await runtime.handleRequest(post({ messages: "nope" }));
  assert.equal(invalid.status, 400);
  assert.equal(invalid.headers.get("access-control-allow-origin"), "*");
  const ok = await runtime.handleRequest(
    post({ messages: [{ role: "user", content: "hi" }], streaming: false }),
  );
  assert.equal(ok.headers.get("access-control-allow-origin"), "*");
});
