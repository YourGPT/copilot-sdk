// The streaming placeholder that sendMessage() pushes before the first request must
// never reach the server: Gemini's OpenAI-compatible endpoint rejects
// { role: "assistant", content: "" } with a 400 (OpenAI ignores it, Anthropic's
// formatter drops it), which made the playground's Google chat fail on every first turn.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ReactChat } = require("../packages/copilot-sdk/dist/react/index.cjs");

const originalFetch = global.fetch;

function stubServer(bodies) {
  global.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return new Response(
      JSON.stringify({
        success: true,
        content: "ok",
        messages: [{ role: "assistant", content: "ok" }],
        requiresAction: false,
      }),
      { headers: { "content-type": "application/json" } },
    );
  };
}

for (const streaming of [true, false]) {
  test(`request history never contains an empty assistant turn (streaming: ${streaming})`, async () => {
    const bodies = [];
    stubServer(bodies);
    try {
      const chat = new ReactChat({
        runtimeUrl: "https://copilot.test/api/chat",
        streaming,
      });
      assert.equal(await chat.sendMessage("hello"), true);
      assert.deepEqual(
        bodies[0].messages.map((m) => [m.role, m.content]),
        [["user", "hello"]],
      );
      // The real reply (with text) is kept on the next turn.
      assert.equal(await chat.sendMessage("again"), true);
      assert.deepEqual(
        bodies[1].messages.map((m) => [m.role, m.content]),
        [
          ["user", "hello"],
          ["assistant", "ok"],
          ["user", "again"],
        ],
      );
      for (const body of bodies)
        assert.ok(
          body.messages.every(
            (m) => m.role !== "assistant" || (m.content && m.content.trim()),
          ),
          "no empty assistant message in any request",
        );
    } finally {
      global.fetch = originalFetch;
    }
  });
}

// Finding: the finished assistant turn that made the tool calls must be sent with the
// tool results even when the continuation starts before its stream has closed.
const {
  ChatWithTools,
} = require("../packages/copilot-sdk/dist/react/index.cjs");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("tool continuation keeps the assistant tool-call turn while its stream is still open", async () => {
  const requests = [];
  const toolCallMessage = {
    role: "assistant",
    content: "Checking.",
    tool_calls: [
      { id: "c1", type: "function", function: { name: "t", arguments: "{}" } },
    ],
  };
  const transport = {
    async send(request) {
      requests.push(request.messages);
      if (requests.length > 1)
        return {
          success: true,
          content: "done",
          messages: [{ role: "assistant", content: "done" }],
          requiresAction: false,
        };
      return (async function* () {
        yield { type: "message:start", id: "m1" };
        yield { type: "message:delta", content: "Checking." };
        yield { type: "message:end" };
        yield {
          type: "tool_calls",
          toolCalls: [{ id: "c1", name: "t", args: {} }],
        };
        yield {
          type: "done",
          requiresAction: true,
          messages: [toolCallMessage],
        };
        await sleep(200); // server still finishing (e.g. an onFinish storage write)
      })();
    },
    abort() {},
    isStreaming() {
      return false;
    },
  };
  const chat = new ChatWithTools({
    runtimeUrl: "https://copilot.test/api/chat",
    transport,
    tools: [
      {
        name: "t",
        description: "",
        location: "client",
        inputSchema: { type: "object", properties: {} },
        handler: async () => ({ success: true }),
      },
    ],
  });
  await chat.sendMessage("hi");
  await sleep(300);
  assert.equal(requests.length, 2);
  const roles = requests[1].map(
    (m) =>
      `${m.role}${m.tool_calls?.length || m.toolCalls?.length ? "+tool_calls" : ""}`,
  );
  assert.deepEqual(roles, ["user", "assistant+tool_calls", "tool"]);
});

test("clearing before the first byte leaves the chat empty and ready", async () => {
  global.fetch = (_url, init) =>
    new Promise((_, reject) =>
      init.signal.addEventListener("abort", () =>
        reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
      ),
    );
  try {
    const chat = new ReactChat({ runtimeUrl: "https://copilot.test/api/chat" });
    const sending = chat.sendMessage("hi");
    await sleep(10);
    chat.clearMessages();
    await sending;
    await sleep(20);
    assert.deepEqual(chat.messages, []);
    assert.equal(chat.status, "ready");
  } finally {
    global.fetch = originalFetch;
  }
});

test("clearing while the session is being created sends only the new turn", async () => {
  const bodies = [];
  stubServer(bodies);
  try {
    const chat = new ReactChat({
      runtimeUrl: "https://copilot.test/api/chat",
      streaming: false,
      onCreateSession: () => sleep(80).then(() => "thread-1"),
    });
    const first = chat.sendMessage("first");
    await sleep(10);
    chat.clearMessages();
    const second = chat.sendMessage("second");
    assert.equal(
      await first,
      false,
      "the abandoned turn reports it was not sent",
    );
    assert.equal(await second, true);
    await sleep(20);
    assert.equal(bodies.length, 1);
    assert.deepEqual(
      bodies[0].messages.map((m) => [m.role, m.content]),
      [["user", "second"]],
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test("clearing mid-stream drops chunks the transport still delivers", async () => {
  let clientToolRuns = 0;
  let finished = false;
  const transport = {
    async send() {
      return (async function* () {
        yield { type: "message:start", id: "m1" };
        yield { type: "message:delta", content: "Looking" };
        await sleep(40); // the chat is cleared here; these chunks were already buffered
        yield { type: "action:start", id: "s1", name: "server_tool" };
        yield {
          type: "action:end",
          id: "s1",
          name: "server_tool",
          result: { ok: true },
        };
        yield { type: "message:end" };
        yield {
          type: "tool_calls",
          toolCalls: [{ id: "c1", name: "t", args: {} }],
        };
        yield {
          type: "done",
          requiresAction: true,
          messages: [
            {
              role: "assistant",
              content: "Looking",
              tool_calls: [
                {
                  id: "s1",
                  type: "function",
                  function: { name: "server_tool", arguments: "{}" },
                },
                {
                  id: "c1",
                  type: "function",
                  function: { name: "t", arguments: "{}" },
                },
              ],
            },
            { role: "tool", tool_call_id: "s1", content: '{"ok":true}' },
          ],
        };
      })();
    },
    abort() {},
    isStreaming() {
      return false;
    },
  };
  const chat = new ChatWithTools(
    {
      runtimeUrl: "https://copilot.test/api/chat",
      transport,
      tools: [
        {
          name: "t",
          description: "",
          location: "client",
          inputSchema: { type: "object", properties: {} },
          handler: async () => {
            clientToolRuns++;
            return { success: true };
          },
        },
      ],
    },
    { onFinish: () => (finished = true) },
  );
  const sending = chat.sendMessage("hi");
  await sleep(10);
  chat.clearMessages();
  await sending;
  await sleep(80);
  assert.deepEqual(chat.messages, []);
  assert.equal(clientToolRuns, 0, "no client tool runs for the abandoned turn");
  assert.equal(
    finished,
    false,
    "onFinish does not fire for the abandoned turn",
  );
  assert.equal(chat.status, "ready");
});

// ---- PR 142 second-pass regressions ----
test("a transport that rejects on abort does not put the cleared chat in an error state", async () => {
  let rejectRequest;
  const transport = {
    send() {
      return new Promise((_, reject) => {
        rejectRequest = () => reject(new Error("request aborted"));
      });
    },
    abort() {
      rejectRequest?.();
    },
    isStreaming() {
      return false;
    },
  };
  const chat = new ChatWithTools({
    runtimeUrl: "https://copilot.test/api/chat",
    transport,
    tools: [],
  });
  const sending = chat.sendMessage("hi");
  await sleep(10);
  chat.clearMessages();
  assert.equal(await sending, false);
  await sleep(10);
  assert.deepEqual(chat.messages, []);
  assert.equal(chat.error, undefined);
  assert.equal(chat.status, "ready");
});

test("a session that fails after the chat was cleared leaves no error", async () => {
  const chat = new ReactChat({
    runtimeUrl: "https://copilot.test/api/chat",
    onCreateSession: () =>
      sleep(40).then(() => {
        throw new Error("session failed");
      }),
  });
  const sending = chat.sendMessage("hi");
  await sleep(10);
  chat.clearMessages();
  assert.equal(await sending, false);
  assert.equal(chat.error, undefined);
  assert.equal(chat.status, "ready");
});

test("clearing during regenerate()'s yield sends no request (branch-aware chat)", async () => {
  // Branch-aware state (ReactChat) yields before building the regenerated request;
  // a clear in that window must not send a request built from the emptied chat.
  // (Without a branch tree, regenerate() sends synchronously, before a clear can run.)
  const bodies = [];
  stubServer(bodies);
  try {
    const chat = new ReactChat({
      runtimeUrl: "https://copilot.test/api/chat",
      streaming: false,
    });
    assert.equal(await chat.sendMessage("hi"), true);
    const regenerating = chat.regenerate();
    chat.clearMessages();
    await regenerating;
    await sleep(10);
    assert.equal(bodies.length, 1, "only the original message was sent");
    assert.deepEqual(chat.messages, []);
    assert.equal(chat.status, "ready");
  } finally {
    global.fetch = originalFetch;
  }
});
