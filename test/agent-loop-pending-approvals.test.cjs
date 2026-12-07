// Regression: clearing, resetting or disposing the client agent loop while a tool
// approval is pending must settle executeToolCalls(). Before the fix the promise
// never resolved, isProcessing stayed true and the chat could not send again
// (ChatWithTools.clearMessages() calls clearToolExecutions()).
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  AbstractAgentLoop,
} = require("../packages/copilot-sdk/dist/react/index.cjs");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const approvalTool = {
  name: "danger",
  description: "needs approval",
  location: "client",
  needsApproval: true,
  inputSchema: { type: "object", properties: {} },
  handler: async () => ({ success: true }),
};
async function settles(promise, ms = 200) {
  return Promise.race([promise.then(() => true), sleep(ms).then(() => false)]);
}
function startPending() {
  const loop = new AbstractAgentLoop({ maxIterations: 5 });
  loop.registerTool(approvalTool);
  const run = loop.executeToolCalls([{ id: "c1", name: "danger", args: {} }]);
  return { loop, run };
}

test("clearToolExecutions() settles a pending approval and unblocks the loop", async () => {
  const { loop, run } = startPending();
  await sleep(5);
  assert.equal(loop.pendingApprovalExecutions.length, 1);
  assert.equal(loop.isProcessing, true);

  loop.clearToolExecutions();

  assert.equal(await settles(run), true, "executeToolCalls must resolve");
  const results = await run;
  assert.equal(results.length, 1);
  assert.equal(results[0].success, false);
  assert.equal(results[0].error, "Cancelled: tool executions cleared");
  assert.equal(loop.isProcessing, false);
  assert.equal(loop.toolExecutions.length, 0);
});

test("reset() settles a pending approval", async () => {
  const { loop, run } = startPending();
  await sleep(5);
  loop.reset();
  assert.equal(await settles(run), true);
  assert.equal(loop.isProcessing, false);
});

test("dispose() settles a pending approval", async () => {
  const { loop, run } = startPending();
  await sleep(5);
  loop.dispose();
  assert.equal(await settles(run), true);
});

test("cancel() settles pending approvals with the cancel reason, not as a user rejection", async () => {
  const { loop, run } = startPending();
  await sleep(5);
  loop.cancel();
  assert.equal(await settles(run), true);
  const [result] = await run;
  assert.equal(result.success, false);
  assert.equal(result.error, "Cancelled by user");
  const execution = loop.toolExecutions.find((e) => e.id === "c1");
  assert.equal(execution.status, "failed");
  assert.equal(execution.approvalStatus, "rejected");
  assert.equal(execution.error, "Cancelled by user");
  assert.equal(loop.isProcessing, false);
});

test("a user rejection is still reported as rejected by user", async () => {
  const { loop, run } = startPending();
  await sleep(5);
  loop.rejectToolExecution("c1");
  const [result] = await run;
  assert.equal(result.error, "Tool execution was rejected by user");
  assert.equal(
    loop.toolExecutions.find((e) => e.id === "c1").status,
    "rejected",
  );
});

test("reset() keeps a discarded batch cancelled for its awaiting caller", async () => {
  const { loop, run } = startPending();
  await sleep(5);
  loop.reset();
  await run;
  // Seen by the caller when its await resumes, after reset() returned.
  assert.equal(loop.isCancelled, true);
  // The next user turn clears it, and new work runs normally.
  loop.resetIterations();
  assert.equal(loop.isCancelled, false);
  const next = loop.executeToolCalls([{ id: "c2", name: "danger", args: {} }]);
  await sleep(5);
  loop.approveToolExecution("c2");
  assert.equal((await next)[0].success, true);
});

test("reset() with nothing pending leaves the loop not cancelled", () => {
  const loop = new AbstractAgentLoop({ maxIterations: 5 });
  loop.reset();
  assert.equal(loop.isCancelled, false);
});

test("a late approve after clear is a no-op and does not throw", async () => {
  const { loop, run } = startPending();
  await sleep(5);
  loop.clearToolExecutions();
  await run;
  assert.doesNotThrow(() => loop.approveToolExecution("c1"));
  assert.equal(loop.isProcessing, false);
});

test("approval flow still works normally", async () => {
  const { loop, run } = startPending();
  await sleep(5);
  loop.approveToolExecution("c1", { note: "ok" });
  const [result] = await run;
  assert.equal(result.success, true);
  assert.equal(loop.isProcessing, false);
});

// Clearing the chat while an approval is pending must neither hang nor restart the
// conversation: the settled (rejected) results must not be sent as a continuation.
const {
  ChatWithTools,
} = require("../packages/copilot-sdk/dist/react/index.cjs");

test("ChatWithTools.clearMessages() with a pending approval does not continue the chat", async () => {
  const requests = [];
  const transport = {
    async send(request) {
      requests.push(request.messages.map((m) => m.role));
      if (requests.length === 1)
        return {
          success: true,
          content: "",
          toolCalls: [{ id: "c1", name: "danger", args: {} }],
          messages: [
            {
              role: "assistant",
              content: "",
              tool_calls: [
                {
                  id: "c1",
                  type: "function",
                  function: { name: "danger", arguments: "{}" },
                },
              ],
            },
          ],
          requiresAction: true,
        };
      return {
        success: true,
        content: "ok",
        messages: [{ role: "assistant", content: "ok" }],
        requiresAction: false,
      };
    },
    abort() {},
    isStreaming() {
      return false;
    },
  };
  const chat = new ChatWithTools({
    runtimeUrl: "https://copilot.test/api/chat",
    streaming: false,
    transport,
    tools: [approvalTool],
  });
  assert.equal(await chat.sendMessage("hello"), true);
  await sleep(20);
  assert.equal(
    chat.toolExecutions.filter((e) => e.approvalStatus === "required").length,
    1,
  );
  chat.clearMessages();
  await sleep(50);
  assert.equal(requests.length, 1, "no continuation request after clearing");
  assert.equal(chat.messages.length, 0);
  assert.equal(chat.isLoading, false);
  // The chat is usable again and the next turn starts fresh.
  assert.equal(await chat.sendMessage("again"), true);
  await sleep(20);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1], ["user"]);
});

test("ChatWithTools.clearToolExecutions() with a pending approval returns the chat to ready", async () => {
  for (const streaming of [false, true]) {
    const requests = [];
    const toolCallMessage = {
      role: "assistant",
      content: "",
      tool_calls: [
        {
          id: "c1",
          type: "function",
          function: { name: "danger", arguments: "{}" },
        },
      ],
    };
    const transport = {
      async send(request) {
        requests.push(
          request.messages.map((m) =>
            m.role === "tool"
              ? `tool:${m.toolCallId ?? m.tool_call_id}`
              : m.role,
          ),
        );
        if (requests.length > 1)
          return {
            success: true,
            content: "ok",
            messages: [{ role: "assistant", content: "ok" }],
            requiresAction: false,
          };
        if (!streaming)
          return {
            success: true,
            content: "",
            toolCalls: [{ id: "c1", name: "danger", args: {} }],
            messages: [toolCallMessage],
            requiresAction: true,
          };
        return (async function* () {
          yield { type: "message:start", id: "m1" };
          yield {
            type: "tool_calls",
            toolCalls: [{ id: "c1", name: "danger", args: {} }],
          };
          yield {
            type: "done",
            requiresAction: true,
            messages: [toolCallMessage],
          };
        })();
      },
      abort() {},
      isStreaming() {
        return false;
      },
    };
    const chat = new ChatWithTools({
      runtimeUrl: "https://copilot.test/api/chat",
      streaming,
      transport,
      tools: [approvalTool],
    });
    assert.equal(await chat.sendMessage("hello"), true);
    await sleep(20);
    chat.clearToolExecutions();
    await sleep(30);
    assert.equal(chat.status, "ready", `streaming=${streaming}`);
    assert.equal(chat.isLoading, false);
    assert.equal(requests.length, 1, "the discarded run is not continued");
    // The next turn is accepted and the cancelled call is closed in its history.
    assert.equal(await chat.sendMessage("again"), true);
    await sleep(20);
    assert.equal(requests.length, 2);
    assert.ok(requests[1].includes("tool:c1"), JSON.stringify(requests[1]));
  }
});

// ---- PR 142 review regressions ----
const noApprovalTool = (handler) => ({
  name: "danger",
  description: "",
  location: "client",
  inputSchema: { type: "object", properties: {} },
  handler,
});
function toolCallTransport(
  requests,
  callsFor = (n) => (n === 1 ? ["c1"] : []),
) {
  return {
    async send(request) {
      requests.push(request.messages.map((m) => m.role));
      const ids = callsFor(requests.length);
      if (ids.length)
        return {
          success: true,
          content: "",
          toolCalls: ids.map((id) => ({ id, name: "danger", args: {} })),
          messages: [
            {
              role: "assistant",
              content: "",
              tool_calls: ids.map((id) => ({
                id,
                type: "function",
                function: { name: "danger", arguments: "{}" },
              })),
            },
          ],
          requiresAction: true,
        };
      return {
        success: true,
        content: "ok",
        messages: [{ role: "assistant", content: "ok" }],
        requiresAction: false,
      };
    },
    abort() {},
    isStreaming() {
      return false;
    },
  };
}

for (const how of ["clearToolExecutions", "stop"]) {
  test(`regenerate() after ${how}() runs the new reply's tool calls`, async () => {
    const requests = [];
    const chat = new ChatWithTools({
      runtimeUrl: "https://copilot.test/api/chat",
      streaming: false,
      transport: toolCallTransport(requests, (n) => (n <= 2 ? [`c${n}`] : [])),
      tools: [approvalTool],
    });
    await chat.sendMessage("hello");
    await sleep(20);
    chat[how]();
    await sleep(20);
    await chat.regenerate();
    await sleep(30);
    // The regenerated call reaches the approval step instead of being dropped.
    const execution = chat.toolExecutions.find((e) => e.id === "c2");
    assert.ok(execution, "the regenerated tool call was executed");
    assert.equal(execution.approvalStatus, "required");
  });
}

test("clearToolExecutions() aborts a running tool instead of only recording it as cancelled", async () => {
  const requests = [];
  let aborted = false;
  let release;
  const chat = new ChatWithTools({
    runtimeUrl: "https://copilot.test/api/chat",
    streaming: false,
    transport: toolCallTransport(requests),
    tools: [
      noApprovalTool(
        (_args, ctx) =>
          new Promise((resolve) => {
            ctx.signal.addEventListener("abort", () => (aborted = true));
            release = () => resolve({ success: true });
          }),
      ),
    ],
  });
  await chat.sendMessage("hello");
  await sleep(20);
  chat.clearToolExecutions();
  await sleep(10);
  assert.equal(aborted, true, "the handler received the abort signal");
  assert.equal(chat.isLoading, false);
  assert.equal(chat.status, "ready");
  release();
  await sleep(20);
  assert.equal(
    requests.length,
    1,
    "the late result does not continue the chat",
  );
  assert.equal(await chat.sendMessage("again"), true);
});

test("clearMessages() with a running tool does not block the next message", async () => {
  const requests = [];
  let aborted = false;
  const chat = new ChatWithTools({
    runtimeUrl: "https://copilot.test/api/chat",
    streaming: false,
    transport: toolCallTransport(requests),
    tools: [
      noApprovalTool(
        (_args, ctx) =>
          new Promise(() => {
            ctx.signal.addEventListener("abort", () => (aborted = true));
          }),
      ),
    ],
  });
  await chat.sendMessage("hello");
  await sleep(20);
  chat.clearMessages();
  await sleep(10);
  assert.equal(aborted, true);
  assert.equal(chat.isLoading, false);
  assert.equal(await chat.sendMessage("again"), true);
  await sleep(20);
  assert.deepEqual(requests[1], ["user"]);
});

test("no state callbacks fire after dispose()", async () => {
  let disposed = false;
  let callsAfterDispose = 0;
  const loop = new AbstractAgentLoop(
    { maxIterations: 5 },
    {
      onExecutionsChange: () => {
        if (disposed) callsAfterDispose++;
      },
    },
  );
  loop.registerTool(approvalTool);
  const run = loop.executeToolCalls([{ id: "c1", name: "danger", args: {} }]);
  await sleep(5);
  loop.dispose();
  disposed = true;
  await run;
  await sleep(5);
  assert.equal(callsAfterDispose, 0);
});

// ---- PR 142 second-pass regressions ----
test("reset() aborts a batch that is still executing and reports it cancelled", async () => {
  const loop = new AbstractAgentLoop({ maxIterations: 5 });
  let aborted = false;
  loop.registerTool(
    noApprovalTool(
      (_args, ctx) =>
        new Promise((resolve) => {
          ctx.signal.addEventListener("abort", () => {
            aborted = true;
            resolve({ success: true });
          });
        }),
    ),
  );
  const run = loop.executeToolCalls([{ id: "c1", name: "danger", args: {} }]);
  await sleep(5);
  loop.reset();
  assert.equal(aborted, true, "the running handler received the abort signal");
  const [result] = await run;
  assert.equal(result.success, false);
  assert.equal(
    loop.isCancelled,
    true,
    "the discarded batch's caller sees it cancelled",
  );
});

test("a standalone loop accepts new work after clearToolExecutions() discarded an approval", async () => {
  const { loop, run } = startPending();
  await sleep(5);
  loop.clearToolExecutions();
  await run;
  assert.equal(
    loop.isCancelled,
    true,
    "the discarded caller sees it cancelled",
  );
  loop.registerTool(noApprovalTool(async () => ({ success: true, value: 1 })));
  const next = await loop.executeToolCalls([
    { id: "c2", name: "danger", args: {} },
  ]);
  assert.equal(next.length, 1);
  assert.equal(next[0].success, true);
  assert.equal(loop.isCancelled, false);
});

test("an explicit cancel() still refuses work until resetIterations()", async () => {
  const loop = new AbstractAgentLoop({ maxIterations: 5 });
  loop.registerTool(noApprovalTool(async () => ({ success: true })));
  loop.cancel();
  assert.deepEqual(
    await loop.executeToolCalls([{ id: "c1", name: "danger", args: {} }]),
    [],
  );
  loop.resetIterations();
  assert.equal(
    (await loop.executeToolCalls([{ id: "c2", name: "danger", args: {} }]))[0]
      .success,
    true,
  );
});
