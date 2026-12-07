// The native Gemini adapter (createGoogleAdapter, @google/generative-ai) must keep the
// thought signature Gemini 3 returns on a functionCall part and replay it on the
// follow-up request, and must name functionResponse parts after the call they answer.
// The SDK's HTTP layer is stubbed; the request bodies are inspected.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const root = process.env.PR_LLM_ROOT || path.resolve(__dirname, "..");
const { createGoogleAdapter } = require(
  path.join(root, "dist/adapters/index.js"),
);

const SIGNATURE = "sig-abc";
const originalFetch = global.fetch;
const actions = [
  {
    name: "getWeather",
    description: "weather",
    parameters: { type: "object", properties: { city: { type: "string" } } },
  },
];
const callPart = {
  functionCall: { name: "getWeather", args: { city: "Paris" } },
  thoughtSignature: SIGNATURE,
};
function candidates(parts, finishReason = "STOP") {
  return {
    candidates: [{ content: { role: "model", parts }, finishReason, index: 0 }],
    usageMetadata: {
      promptTokenCount: 1,
      candidatesTokenCount: 1,
      totalTokenCount: 2,
    },
  };
}
function stubFetch(bodies) {
  global.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    bodies.push({ url: String(url), body });
    const replayed = body.contents.some((c) =>
      c.parts.some((p) => p.functionResponse),
    );
    const parts = replayed ? [{ text: "21C" }] : [callPart];
    if (String(url).includes("streamGenerateContent")) {
      return new Response(`data: ${JSON.stringify(candidates(parts))}\n\n`, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response(JSON.stringify(candidates(parts)), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}
const user = { role: "user", content: "weather in Paris" };
function replayMessages(extra) {
  return [
    user,
    {
      role: "assistant",
      content: "",
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "getWeather", arguments: '{"city":"Paris"}' },
          ...extra,
        },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: '{"tempC":21}' },
  ];
}
function assertReplay(body) {
  const modelPart = body.contents
    .flatMap((c) => c.parts)
    .find((p) => p.functionCall);
  assert.ok(modelPart, "functionCall replayed");
  assert.equal(modelPart.thoughtSignature, SIGNATURE);
  const response = body.contents
    .flatMap((c) => c.parts)
    .find((p) => p.functionResponse);
  assert.ok(response, "functionResponse sent");
  assert.equal(response.functionResponse.name, "getWeather");
}

test("stream(): action:start carries the signature and the replay sends it back", async () => {
  const bodies = [];
  stubFetch(bodies);
  try {
    const adapter = createGoogleAdapter({
      apiKey: "test",
      model: "gemini-3.8-flash",
    });
    const events = [];
    for await (const event of adapter.stream({ messages: [user], actions }))
      events.push(event);
    const start = events.find((e) => e.type === "action:start");
    assert.ok(start);
    assert.deepEqual(start.extra_content, {
      google: { thought_signature: SIGNATURE },
    });
    const replayEvents = [];
    for await (const event of adapter.stream({
      messages: replayMessages({ extra_content: start.extra_content }),
      actions,
    }))
      replayEvents.push(event);
    assert.equal(bodies.length, 2);
    assertReplay(bodies[1].body);
    assert.ok(
      replayEvents.some(
        (e) => e.type === "message:delta" && e.content === "21C",
      ),
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test("complete(): tool calls carry the signature and the replay sends it back", async () => {
  const bodies = [];
  stubFetch(bodies);
  try {
    const adapter = createGoogleAdapter({
      apiKey: "test",
      model: "gemini-3.8-flash",
    });
    const first = await adapter.complete({ messages: [user], actions });
    assert.equal(first.toolCalls.length, 1);
    assert.deepEqual(first.toolCalls[0].extra_content, {
      google: { thought_signature: SIGNATURE },
    });
    const second = await adapter.complete({
      messages: replayMessages({
        extra_content: first.toolCalls[0].extra_content,
      }),
      actions,
    });
    assert.equal(second.content, "21C");
    assertReplay(bodies[1].body);
  } finally {
    global.fetch = originalFetch;
  }
});
