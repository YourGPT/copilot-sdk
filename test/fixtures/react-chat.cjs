// Renders the built SDK without a DOM, against a server that answers from a plan.
const { afterEach } = require("node:test");
const path = require("node:path");
const { createRequire } = require("node:module");

const sdkRoot = path.resolve(__dirname, "../../packages/copilot-sdk");
const sdkRequire = createRequire(path.join(sdkRoot, "package.json"));
const React = sdkRequire("react");
const TestRenderer = sdkRequire("react-test-renderer");
const sdk = sdkRequire("./dist/react/index.cjs");
const { useCopilot } = sdk;

const h = React.createElement;
const { act } = TestRenderer;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const realFetch = globalThis.fetch;
const mounted = [];
afterEach(async () => {
  for (const root of mounted.splice(0)) await act(async () => root.unmount());
  globalThis.fetch = realFetch;
});

const wait = (ms) => act(() => new Promise((done) => setTimeout(done, ms)));

async function mount(element) {
  let root;
  await act(async () => {
    root = TestRenderer.create(element);
  });
  mounted.push(root);
  return root;
}

/** Answers every request and keeps its body. `plan` gives the events of each turn. */
function fakeServer(plan = () => [{ text: "ok" }]) {
  const bodies = [];
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    const encoder = new TextEncoder();
    const events = [];
    const send = (event) =>
      events.push(
        `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`,
      );
    for (const { text, calls } of plan(bodies.length - 1)) {
      send({ type: "message:start", id: `m${bodies.length}` });
      if (text) send({ type: "message:delta", content: text });
      for (const { id, name, args } of calls ?? []) {
        send({ type: "action:start", id, name });
        send({ type: "action:args", id, args: JSON.stringify(args ?? {}) });
        send({ type: "action:end", id, name });
      }
      send({ type: "message:end" });
      if (calls) {
        const assistantMessage = {
          role: "assistant",
          content: text ?? null,
          tool_calls: calls.map(({ id, name, args }) => ({
            id,
            type: "function",
            function: { name, arguments: JSON.stringify(args ?? {}) },
          })),
        };
        send({
          type: "tool_calls",
          toolCalls: calls.map(({ id, name, args }) => ({
            id,
            name,
            args: args ?? {},
          })),
          assistantMessage,
        });
        send({
          type: "done",
          requiresAction: true,
          messages: [assistantMessage],
        });
      } else {
        send({
          type: "done",
          requiresAction: false,
          messages: [{ role: "assistant", content: text }],
        });
      }
    }
    send("[DONE]");
    const body = new ReadableStream({
      async start(controller) {
        for (const event of events) {
          controller.enqueue(encoder.encode(event));
          await new Promise((done) => setTimeout(done, 1));
        }
        controller.close();
      },
    });
    return new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };
  return bodies;
}

function Probe({ seen }) {
  seen.copilot = useCopilot();
  return null;
}

/** What the messages of a request say, one per line. */
const text = (messages) => messages.map(({ content }) => content).join("\n");

module.exports = {
  ...sdk,
  React,
  Probe,
  act,
  fakeServer,
  h,
  mount,
  sdkRequire,
  sdkRoot,
  text,
  wait,
};
