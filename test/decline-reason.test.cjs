// What the model and the card learn when a user declines a tool.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  AbstractAgentLoop,
} = require("../packages/copilot-sdk/dist/react/index.cjs");

async function decline(reason) {
  let ran = false;
  const loop = new AbstractAgentLoop(
    {
      tools: [
        {
          name: "remove",
          description: "remove",
          location: "client",
          needsApproval: true,
          handler: async () => {
            ran = true;
            return { success: true };
          },
        },
      ],
    },
    {
      onApprovalRequired: ({ id }) =>
        setTimeout(() => loop.rejectToolExecution(id, reason)),
    },
  );
  const [result] = await loop.executeToolCalls([
    { id: "call-1", name: "remove", args: {} },
  ]);
  return { ran, result, execution: loop.toolExecutions[0] };
}

test("the reason given for declining reaches the model and the card", async () => {
  const { ran, result, execution } = await decline("Not this one");
  assert.equal(ran, false);
  assert.equal(result.success, false);
  assert.equal(result.error, "Not this one");
  assert.equal(execution.status, "rejected");
  assert.equal(execution.error, "Not this one");
});

test("declining without a reason keeps the default message", async () => {
  // A button wired as onClick={onReject} passes its click event.
  for (const reason of [undefined, "", { type: "click" }]) {
    const { result, execution } = await decline(reason);
    assert.equal(result.error, "Tool execution was rejected by user");
    assert.equal(execution.error, "Tool execution was rejected by user");
  }
});
