// Message history: nothing is left out of a request unless a summary stands for it.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  CopilotProvider,
  Probe,
  act,
  fakeServer,
  h,
  mount,
  text,
  wait,
} = require("./fixtures/react-chat.cjs");

/** `turns` questions with a tool call each: user, assistant with a call, result, answer. */
function talk(name, turns, size = 20) {
  return Array.from({ length: turns }, (_, n) => [
    { id: `${name}-${n}-q`, role: "user", content: `${name} question ${n}` },
    {
      id: `${name}-${n}-c`,
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: `${name}-call-${n}`,
          type: "function",
          function: { name: "look", arguments: "{}" },
        },
      ],
    },
    {
      id: `${name}-${n}-r`,
      role: "tool",
      toolCallId: `${name}-call-${n}`,
      content: "x".repeat(size),
    },
    { id: `${name}-${n}-a`, role: "assistant", content: `${name} answer ${n}` },
  ])
    .flat()
    .map((message) => ({ ...message, createdAt: new Date() }));
}

/** Providers refuse a result without its call, and a call without its result. */
function assertPairs(messages) {
  const open = new Set();
  for (const message of messages) {
    if (message.role === "tool") {
      assert.ok(
        open.delete(message.tool_call_id),
        `result ${message.tool_call_id} was sent without its call`,
      );
      continue;
    }
    assert.equal(open.size, 0, `call ${[...open]} was sent without its result`);
    for (const call of message.tool_calls ?? []) open.add(call.id);
  }
  assert.equal(open.size, 0, `call ${[...open]} was sent without its result`);
}

async function history(config, initialMessages) {
  const bodies = fakeServer();
  const seen = {};
  await mount(
    h(
      CopilotProvider,
      {
        runtimeUrl: "https://fixture.invalid",
        messageHistory: { strategy: "summary-buffer", ...config },
      },
      h(Probe, { seen }),
    ),
  );
  if (initialMessages)
    await act(async () => seen.copilot.setMessages(initialMessages));
  const ask = async (text) => {
    await act(async () => seen.copilot.sendMessage(text));
    await wait(60);
    // The empty answer that is about to stream in goes along; servers skip it.
    return bodies
      .at(-1)
      .messages.filter(
        ({ role, content, tool_calls }) =>
          role !== "assistant" || content || tool_calls?.length,
      );
  };
  return { seen, ask };
}

test("history under the threshold is sent whole, however many messages it has", async () => {
  const { ask } = await history({ recentBuffer: 6 }, talk("a", 5));
  const sent = await ask("next");
  assertPairs(sent);
  assert.match(text(sent), /a question 0/);
  assert.equal(sent.length, 21);
});

test("history that was summarised is replaced by its summary, and calls keep their results", async () => {
  const { ask, seen } = await history(
    { recentBuffer: 6, maxContextTokens: 5000, reserveForResponse: 100 },
    talk("a", 8, 2500),
  );
  await wait(50);
  const sent = await ask("next");
  assertPairs(sent);
  assert.match(text(sent), /\[Previous conversation summary\][^]*a question 0/);
  assert.ok(
    !sent.some(
      ({ role, content }) => role === "user" && content === "a question 0",
    ),
  );
  assert.ok(sent.some(({ content }) => content === "a answer 7"));
  assert.ok(
    seen.copilot.messages.some(({ content }) => content === "a question 0"),
    "the chat on screen keeps everything",
  );
  assert.ok(
    seen.copilot.messages.some(
      ({ metadata }) => metadata?.type === "compaction-marker",
    ),
    "and says that it was summarised",
  );
});

test("a summary stays with its chat", async () => {
  const { ask, seen } = await history(
    { recentBuffer: 6, maxContextTokens: 5000, reserveForResponse: 100 },
    talk("a", 8, 2500),
  );
  await wait(50);
  await ask("more about a");
  await act(async () => seen.copilot.setMessages(talk("b", 1)));
  const other = await ask("and b?");
  assert.doesNotMatch(text(other), /a question|a answer/);
  assertPairs(other);
  await act(async () => seen.copilot.setMessages([]));
  assert.doesNotMatch(text(await ask("a new chat")), /question|answer \d/);
});

test("a second long chat gets its own summary", async () => {
  const { ask, seen } = await history(
    { recentBuffer: 6, maxContextTokens: 5000, reserveForResponse: 100 },
    talk("a", 8, 2500),
  );
  await wait(50);
  await act(async () => seen.copilot.setMessages(talk("b", 8, 2500)));
  await wait(50);
  const sent = await ask("next");
  assert.match(text(sent), /\[Previous conversation summary\][^]*b question 0/);
  assert.doesNotMatch(text(sent), /a question/);
});

test("a chat that keeps growing is summarised again, so nothing is lost in between", async () => {
  const { ask, seen } = await history(
    { recentBuffer: 6, maxContextTokens: 5000, reserveForResponse: 100 },
    talk("a", 8, 2500),
  );
  await wait(50);
  await act(async () =>
    seen.copilot.setMessages(
      [
        ...seen.copilot.messages,
        ...talk("later", 8, 2500),
        // As one line of messages again: a list may not mix linked and loose ones.
      ].map(({ parentId, childrenIds, ...message }) => message),
    ),
  );
  await wait(80);
  const sent = await ask("next");
  assertPairs(sent);
  for (const part of [/a question 0/, /later question 0/, /later question 4/])
    assert.match(text(sent), part);
  assert.ok(sent.length < 20, `${sent.length} messages were sent`);
});

test("a summary that fails is not asked for again and again, and nothing is lost", async () => {
  const warn = console.warn;
  console.warn = () => {};
  try {
    const { ask, seen } = await history(
      {
        recentBuffer: 6,
        maxContextTokens: 5000,
        reserveForResponse: 100,
        compactionUrl: "https://fixture.invalid/compact",
      },
      undefined,
    );
    const chatFetch = globalThis.fetch;
    let asked = 0;
    globalThis.fetch = async (url, init) => {
      if (!String(url).endsWith("/compact")) return chatFetch(url, init);
      asked++;
      return new Response("no", { status: 500 });
    };
    await act(async () => seen.copilot.setMessages(talk("a", 8, 1800)));
    await wait(150);
    assert.equal(asked, 1);
    assert.ok(
      !seen.copilot.messages.some(({ metadata }) => metadata?.compacting),
      "the loading line is gone",
    );
    const sent = await ask("next");
    assertPairs(sent);
    assert.match(text(sent), /a question 7/);
    assert.ok(asked <= 3, `asked ${asked} times`);
  } finally {
    console.warn = warn;
  }
});

test("a summary that arrives after another chat was opened is dropped", async () => {
  const { ask, seen } = await history(
    {
      recentBuffer: 6,
      maxContextTokens: 5000,
      reserveForResponse: 100,
      compactionUrl: "https://fixture.invalid/compact",
    },
    undefined,
  );
  const chatFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (!String(url).endsWith("/compact")) return chatFetch(url, init);
    await new Promise((done) => setTimeout(done, 40));
    return Response.json({ summary: "summary of a" });
  };
  await act(async () => seen.copilot.setMessages(talk("a", 8, 2500)));
  await act(async () => seen.copilot.setMessages(talk("b", 1)));
  await wait(120);
  const sent = await ask("next");
  assert.doesNotMatch(text(sent), /summary of a/);
  assert.match(text(sent), /b question 0/);
  assert.ok(
    !seen.copilot.messages.some(({ metadata }) => metadata?.compacting),
  );
});

test("selective-prune keeps the chat and shortens only old tool results", async () => {
  const { ask } = await history(
    { strategy: "selective-prune", recentBuffer: 6 },
    talk("a", 5, 2000),
  );
  const sent = await ask("next");
  assertPairs(sent);
  assert.match(text(sent), /a question 0/);
  const sizes = sent
    .filter(({ role }) => role === "tool")
    .map(({ content }) => content.length);
  assert.ok(sizes[0] < 1000, `the oldest result has ${sizes[0]} characters`);
  assert.equal(sizes.at(-1), 2000);
});
