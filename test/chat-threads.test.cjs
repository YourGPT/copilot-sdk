// Saved chats: the list follows its store, and each chat keeps its server session.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  React,
  act,
  fakeServer,
  h,
  mount,
  sdkRequire,
  sdkRoot,
  text,
  useThreadManager,
  wait,
} = require("./fixtures/react-chat.cjs");

function memoryAdapter(ids, { delay = 0 } = {}) {
  const at = (index) => new Date(Date.UTC(2026, 0, 1, 0, index));
  let threads = ids.map((id, index) => ({
    id,
    title: id,
    messages: [
      {
        id: `${id}-1`,
        role: "user",
        content: `hello ${id}`,
        created_at: at(0),
      },
    ],
    sources: [],
    createdAt: at(index),
    updatedAt: at(index),
  }));
  const calls = { load: 0 };
  return {
    calls,
    adapter: {
      load: async () => {
        calls.load++;
        if (delay) await new Promise((done) => setTimeout(done, delay));
        return threads;
      },
      save: async () => {},
      clear: async () => {},
      deleteThread: async (id) => {
        threads = threads.filter((thread) => thread.id !== id);
      },
    },
  };
}

/** As CopilotChat does it: the options are a new object on every render. */
function Threads({ adapter, seen }) {
  seen.current = useThreadManager({ adapter, saveDebounce: 1000 });
  return null;
}

test("a deleted thread leaves the list after the component rendered again", async () => {
  const seen = {};
  const { adapter } = memoryAdapter(["a", "b"]);
  const root = await mount(h(Threads, { adapter, seen }));
  await wait(20);
  assert.equal(seen.current.threads.length, 2);
  await act(async () => root.update(h(Threads, { adapter, seen })));
  await act(async () => seen.current.deleteThread("a"));
  assert.deepEqual(
    seen.current.threads.map(({ id }) => id),
    ["b"],
  );
});

test("threads that arrive after another render are shown", async () => {
  const seen = {};
  const { adapter, calls } = memoryAdapter(["a"], { delay: 40 });
  const root = await mount(h(Threads, { adapter, seen }));
  await act(async () => root.update(h(Threads, { adapter, seen })));
  await wait(80);
  assert.equal(seen.current.threads.length, 1);
  assert.equal(calls.load, 1);
});

test("threads still follow their store in StrictMode, and stop after unmount", async () => {
  const seen = {};
  const { adapter } = memoryAdapter(["a", "b"]);
  const element = () =>
    h(React.StrictMode, null, h(Threads, { adapter, seen }));
  const root = await mount(element());
  await wait(20);
  await act(async () => root.update(element()));
  await act(async () => seen.current.deleteThread("b"));
  assert.deepEqual(
    seen.current.threads.map(({ id }) => id),
    ["a"],
  );
});

/** The hook behind CopilotChat is internal: built from source, on this file's React. */
function internals() {
  const esbuild = require(
    require.resolve("esbuild", {
      paths: [fs.realpathSync(path.join(sdkRoot, "node_modules/tsup"))],
    }),
  );
  const outfile = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "copilot-threads-tests-")),
    "ui.cjs",
  );
  esbuild.buildSync({
    stdin: {
      contents: `export { CopilotProvider, useCopilot } from "./src/react";
      export { useInternalThreadManager } from "./src/ui/hooks/useInternalThreadManager";`,
      resolveDir: sdkRoot,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "cjs",
    jsx: "automatic",
    outfile,
    logLevel: "silent",
    alias: {
      react: path.dirname(sdkRequire.resolve("react/package.json")),
      "react-dom": path.dirname(sdkRequire.resolve("react-dom/package.json")),
    },
    external: [path.dirname(sdkRequire.resolve("react/package.json")) + "*"],
  });
  return require(outfile);
}

test("a message in a chat that was switched to goes to that chat's session", async () => {
  const {
    CopilotProvider: Provider,
    useCopilot: use,
    useInternalThreadManager,
  } = internals();
  globalThis.requestAnimationFrame ??= (run) => setTimeout(run, 0);
  const bodies = fakeServer();
  const chatFetch = globalThis.fetch;
  let session = "session-new";
  globalThis.fetch = async (url, init) => {
    const response = await chatFetch(url, init);
    const said = await response.text();
    return new Response(
      `data: ${JSON.stringify({ type: "thread:created", threadId: session })}\n\n${said}`,
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  };
  const { adapter } = memoryAdapter(["session-a", "session-b"]);
  const seen = {};
  const Chats = () => {
    seen.copilot = use();
    seen.chats = useInternalThreadManager({
      adapter,
      autoRestoreLastThread: false,
    });
    return null;
  };
  await mount(h(Provider, { runtimeUrl: "https://fixture.invalid" }, h(Chats)));
  await wait(20);
  await act(async () => seen.copilot.sendMessage("a new chat"));
  await wait(80);
  assert.equal(seen.copilot.threadId, "session-new");
  await act(async () => seen.chats.handleSwitchThread("session-a"));
  await wait(20);
  session = "session-a";
  await act(async () => seen.copilot.sendMessage("and in a?"));
  await wait(80);
  assert.equal(bodies.at(-1).threadId, "session-a");
  assert.match(text(bodies.at(-1).messages), /hello session-a/);
  // A new chat has no session yet, and the one opened after it still has its own.
  await act(async () => seen.chats.handleNewThread());
  await act(async () => seen.chats.handleSwitchThread("session-b"));
  await wait(20);
  session = "session-b";
  await act(async () => seen.copilot.sendMessage("and in b?"));
  await wait(80);
  assert.equal(bodies.at(-1).threadId, "session-b");
});

const tool = (name, more = {}) => ({
  name,
  description: name,
  location: "client",
  inputSchema: { type: "object", properties: {} },
  handler: async () => ({ success: true }),
  ...more,
});

test("a chat is kept while a tool waits for the user, and leaving it asks nothing more", async () => {
  const {
    CopilotProvider: Provider,
    useCopilot: use,
    useInternalThreadManager,
  } = internals();
  globalThis.requestAnimationFrame ??= (run) => setTimeout(run, 0);
  const bodies = fakeServer((turn) => [
    {
      text: `Step ${turn}.`,
      calls: [{ id: `call-${turn}`, name: turn ? "ask" : "look" }],
    },
  ]);
  const chatFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const said = await (await chatFetch(url, init)).text();
    return new Response(
      `data: ${JSON.stringify({ type: "thread:created", threadId: "session-1" })}\n\n${said}`,
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  };
  let saved = [];
  const { adapter } = memoryAdapter([]);
  adapter.save = async (threads) => {
    saved = structuredClone(threads);
  };
  const seen = {};
  const Chats = () => {
    seen.copilot = use();
    seen.chats = useInternalThreadManager({ adapter, saveDebounce: 20 });
    return null;
  };
  const root = await mount(
    h(Provider, { runtimeUrl: "https://fixture.invalid" }, h(Chats)),
  );
  await wait(20);
  await act(async () => {
    seen.copilot.registerTool(tool("look"));
    seen.copilot.registerTool(tool("ask", { needsApproval: true }));
  });
  await act(async () => seen.copilot.sendMessage("build it"));
  await wait(150);
  assert.equal(seen.copilot.pendingApprovals.length, 1);
  assert.equal(bodies.length, 2);
  assert.deepEqual(
    saved.map(({ id, messages }) => [id, messages.map(({ role }) => role)]),
    [["session-1", ["user", "assistant", "tool", "assistant"]]],
  );

  await act(async () => root.unmount());
  await wait(100);
  assert.equal(bodies.length, 2, "the chat went on after it was closed");
});
