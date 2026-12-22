// Which tools a request carries, and with which schema.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  CopilotProvider,
  Probe,
  act,
  fakeServer,
  h,
  mount,
  useTool,
  wait,
} = require("./fixtures/react-chat.cjs");

const tool = (name, more = {}) => ({
  name,
  description: name,
  location: "client",
  inputSchema: { type: "object", properties: {} },
  handler: async () => ({ success: true }),
  ...more,
});

test("a tool that is not available is not sent", async () => {
  const bodies = fakeServer();
  const seen = {};
  await mount(
    h(
      CopilotProvider,
      { runtimeUrl: "https://fixture.invalid" },
      h(Probe, { seen }),
    ),
  );
  await act(async () => {
    seen.copilot.registerTool(tool("on"));
    seen.copilot.registerTool(tool("off", { available: false }));
  });
  await act(async () => seen.copilot.sendMessage("hi"));
  await wait(60);
  assert.deepEqual(
    bodies[0].tools.map(({ name }) => name),
    ["on"],
  );
});

test("a JSON Schema that carries zod's ~standard mark is sent as it is", async () => {
  const bodies = fakeServer();
  const seen = {};
  // What z.toJSONSchema() returns in Zod 4: plain data, plus a mark that is not enumerable.
  const inputSchema = {
    type: "object",
    properties: { city: { type: "string" } },
    required: ["city"],
  };
  Object.defineProperty(inputSchema, "~standard", {
    value: { vendor: "zod", version: 1, validate() {} },
    enumerable: false,
  });
  const Weather = () => {
    useTool({
      name: "weather",
      description: "Weather",
      inputSchema,
      handler: async () => ({ success: true }),
    });
    return null;
  };
  await mount(
    h(
      CopilotProvider,
      { runtimeUrl: "https://fixture.invalid" },
      h(Weather),
      h(Probe, { seen }),
    ),
  );
  await act(async () => seen.copilot.sendMessage("hi"));
  await wait(60);
  assert.deepEqual(bodies[0].tools[0].inputSchema, {
    type: "object",
    properties: { city: { type: "string" } },
    required: ["city"],
  });
});
