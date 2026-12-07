// The modern google() provider must replay Gemini's per-call `extra_content`
// (thought signature) when it sends tool results back. Without it the follow-up
// request is rejected (400) and every multi-step tool loop on Gemini 3 fails.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const { z } = require("zod");
const root = process.env.PR_LLM_ROOT || path.resolve(__dirname, "..");
const { generateText, streamText, tool } = require(
  path.join(root, "dist/index.js"),
);
const { google } = require(path.join(root, "dist/providers/google/index.js"));

const SIGNATURE = { google: { thought_signature: "sig-123" } };

function startServer({ stream }) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const parsed = JSON.parse(body);
      requests.push(parsed);
      const hasToolResult = parsed.messages.some((m) => m.role === "tool");
      if (!hasToolResult) {
        const call = {
          id: "call_1",
          type: "function",
          function: { name: "getWeather", arguments: '{"city":"Paris"}' },
          extra_content: SIGNATURE,
        };
        if (stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, ...call }] } }] })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\n`,
          );
          res.end("data: [DONE]\n\n");
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: "c",
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [call],
                  },
                  finish_reason: "tool_calls",
                },
              ],
              usage: {
                prompt_tokens: 1,
                completion_tokens: 1,
                total_tokens: 2,
              },
            }),
          );
        }
        return;
      }
      if (stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta: { role: "assistant", content: "21C" } }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "c",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "21C" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
        );
      }
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({
        server,
        requests,
        url: `http://127.0.0.1:${server.address().port}/`,
      }),
    ),
  );
}

const tools = {
  getWeather: tool({
    description: "weather",
    parameters: z.object({ city: z.string() }),
    execute: async () => ({ tempC: 21 }),
  }),
};

for (const stream of [false, true]) {
  test(`google() replays extra_content on the tool continuation (${stream ? "stream" : "complete"})`, async () => {
    const { server, requests, url } = await startServer({ stream });
    try {
      const model = google("gemini-3.8-flash", {
        apiKey: "test",
        baseURL: url,
      });
      const params = { model, prompt: "weather in Paris", tools, maxSteps: 3 };
      const result = stream
        ? await streamText(params)
        : await generateText(params);
      assert.equal((await result.text).trim(), "21C");
      assert.equal(requests.length, 2);
      const replayed = requests[1].messages.find(
        (m) => m.role === "assistant" && m.tool_calls,
      );
      assert.ok(replayed, "assistant tool-call message replayed");
      assert.deepEqual(replayed.tool_calls[0].extra_content, SIGNATURE);
      assert.equal(replayed.tool_calls[0].id, "call_1");
      const saved = (await result.response).messages.find(
        (m) => m.role === "assistant" && m.toolCalls,
      );
      assert.deepEqual(saved.toolCalls[0].extra_content, SIGNATURE);
    } finally {
      server.close();
    }
  });
}
