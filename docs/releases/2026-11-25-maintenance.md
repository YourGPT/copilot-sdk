# Maintenance pass — 25 November 2026

Source changes on `main` after the `2.6.1` releases (published 23 November 2026;
npm `latest` is `@yourgpt/llm-sdk@2.6.1` and `@yourgpt/copilot-sdk@2.6.1`). Not yet
published; changesets are in `.changeset/` for the next patch release.

## Fixed

- **Client agent loop hang** (`packages/copilot-sdk/src/chat/AbstractAgentLoop.ts`):
  `clearToolExecutions()`, `reset()` and `dispose()` dropped pending approval
  promises without settling them, so `executeToolCalls()` never resolved and
  `isProcessing` stayed `true`. `ChatWithTools.clearMessages()` calls
  `clearToolExecutions()`, so clearing a chat while an approval prompt was open
  blocked every later `sendMessage()`. Pending approvals are now rejected whenever
  their executions are discarded. Regression: `test/agent-loop-pending-approvals.test.cjs`.
- **HTTP request validation** (`packages/llm-sdk/src/server/request-validation.ts`):
  `runtime.handleRequest`, the Hono `/chat/loop` route and the Express handlers
  forwarded malformed bodies to the provider. `{}`, `{ messages: "hi" }`, messages
  without a role and non-string content produced a billable provider call;
  `tools: "x"` surfaced `request.tools?.some is not a function` in the stream;
  a non-JSON body returned 500. They now return 400 with
  `{ success: false, error, message, code: "INVALID_REQUEST" }` before any provider
  call. Regression: `packages/llm-sdk/test/request-validation.test.cjs`.
- **Gemini tool loops** (`packages/llm-sdk/src/providers/google/provider.ts`, found by
  the live check on 26 November): the modern `google()` provider dropped the
  `thought_signature` that Gemini returns in each tool call's `extra_content`, so the
  follow-up request of every tool loop was rejected with a 400. The signature is now
  kept on `ToolCall.extra_content` and replayed. Regression:
  `packages/llm-sdk/test/google-thought-signature.test.cjs`; live: `gemini-3.8-flash`
  completes a tool loop in both `generateText` and `streamText`.
- **Empty assistant placeholder sent to the model** (`AbstractChat.buildRequest`,
  `adapters/base.ts formatMessagesForOpenAI`; found in the live browser test on
  26 November): the client included its streaming placeholder
  `{ role: "assistant", content: "" }` in the first request. OpenAI ignored it and the
  Anthropic formatter dropped it, but Gemini's OpenAI-compatible endpoint returned
  400 "(no body)", so the playground's Google chat failed on every first message. The
  client now omits empty assistant turns and the shared OpenAI formatter drops them.
  Regressions: `test/empty-assistant-placeholder.test.cjs`,
  `packages/llm-sdk/test/empty-assistant-message.test.cjs`.
- **Playground key panel**: the status endpoint now also reports Google and xAI
  server keys (their dashboard routes already used them), so the dashboard no longer
  shows "Add Google key" when a local key exists.
- **SSE parsing** (both client parsers): tolerate CRLF line endings and `data:`
  without the optional space. Regression: `test/sse-parse.test.cjs`.
- **Playground lint**: `react-hooks/refs` (ref written during render in `useLatest`
  and a duplicate in `DashboardTools.tsx`), a JSX comment text node in
  `ContextDemoSection.tsx`, and the OpenRouter combobox missing `aria-controls`.

## Provider refresh

Verified against the providers' own model pages on 25 November 2026.

| Provider  | Old default                                                                    | New default        | Notes                                                                                                                                                                                            |
| --------- | ------------------------------------------------------------------------------ | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| OpenAI    | `gpt-4o` (deprecated, shutdown 14 Jan 2027)                                    | `gpt-6-luna`       | Table lists GPT-6.2 / 6.1 / 6 (1,050,000-token context) and GPT-4o; shut-down ids (o1, o3-mini, gpt-4-turbo, gpt-3.5-turbo, gpt-4-32k) removed. `supportsThinking` now reports reasoning models. |
| Anthropic | `claude-3-5-sonnet-latest` (retired)                                           | `claude-opus-5-5`  | Table lists Claude 5.5 / Fable 5.2 / Opus 5 / Sonnet 5 / 4.8–4.5 with 1M or 200K context.                                                                                                        |
| Google    | `gemini-2.0-flash` (shut down)                                                 | `gemini-3.8-flash` | Table lists Gemini 4 and 3.x; `gemini-2.5-flash` / `-pro` kept as deprecated. `supportsThinking` true for Gemini 3/4.                                                                            |
| xAI       | `grok-3` / `grok-3-fast` (retired 15 May 2026, silently re-billed as grok-4.3) | `grok-4.3`         | Table lists Grok 4.7 / 4.6 / 4.5 / 4.3 / 4.20.                                                                                                                                                   |

Anthropic request rules (`core/anthropic-parameters.ts`, `adapters/anthropic.ts`):
`claude-fable-*` / `claude-mythos-*` ids follow the 5.x rules; forced `tool_choice`
falls back to `auto` with a warning on Opus 5.5 / Sonnet 5.5 / Fable;
`thinking: { type: "disabled" }` becomes `between_tools` on Sonnet 5.5 and adaptive
thinking on Opus 5.5 / Fable; `display: "updates"` accepted; `web_search_20250305`
for models older than the 4.6 generation.

Playground defaults: `gpt-6.1-terra`, `claude-haiku-5-5`, `gemini-3.8-flash`,
`grok-4.3`, `anthropic/claude-sonnet-5.5`; web-search chat route on
`claude-sonnet-5-5`; Feature Lab Anthropic examples on `claude-sonnet-5-5`.

## Docs

Package availability and release pages now state the published `2.6.1` versions;
`release-2-6.mdx` lists the changes since 2.6.1; provider pages use current model
ids and document the Claude 5.5 rules; `server/deployment.mdx` documents request
validation. Retired ids in code samples were replaced across the docs and READMEs.

## Verification

- `pnpm --filter @yourgpt/llm-sdk test`: 738 tests pass (722 before + 16 new).
- `pnpm test:compatibility`: 171 tests pass (160 before + 11 new).
- `pnpm --filter playground typecheck` and `lint`: clean.
- Fixture browser tests (`test/browser/feature-lab.cjs`, `feature-lab-keys.cjs`)
  pass against `dev:features` using the system Chrome through a `PLAYWRIGHT_MODULE`
  shim; `test/browser/realtime-react.cjs` needs the skills-demo Vite server on port
  3033 and was not run.
- Manual: playground dashboard, Feature Lab navigation, API-key dialog, and a run
  with an invalid key (graceful "provider request failed" message) checked in Chrome.
- Live checks on 26 November with real provider keys (kept in the git-ignored
  `examples/playground/.env.local`):
  - `test/live/provider-matrix.cjs` with `openai:gpt-6-luna,anthropic:claude-haiku-5-5`:
    40 of 40 cases pass (text, JSON, schema, tools, tools-schema; modern and runtime
    surfaces; complete and stream).
  - SDK smoke through the built package: `gpt-6-luna`, `gpt-6.1-terra`,
    `claude-haiku-5-5`, `claude-sonnet-5-5`, `gemini-3.8-flash`, `grok-4.3` and
    `anthropic/claude-sonnet-5.5` (OpenRouter) each answer plain text, complete a
    tool loop and answer through `runtime.chat()`.
  - Playground in Chrome against the user's `next dev` server: Feature Lab core
    checks 8 passed / 2 skipped (no TypeSafe or Cloudflare keys); Copilot chat with
    client tools on OpenAI, Anthropic, Google, xAI and OpenRouter; TTS, image
    generation and the synthetic speech-to-text round trip. Realtime voice needs a
    microphone and was not run.

## Review follow-ups (December 2026)

Two review passes on PR 142 found problems in the new cancel and clear code. All
were reproduced, fixed and covered by tests in `test/agent-loop-pending-approvals.test.cjs`,
`test/empty-assistant-placeholder.test.cjs` and `packages/llm-sdk/test/request-validation.test.cjs`:

- Native `createGoogleAdapter()` also keeps and replays Gemini thought signatures and
  names `functionResponse` parts correctly; Flash-Lite entries report audio and video input.
- Clearing the chat mid-stream drops chunks the transport had already buffered: no stale
  messages, no client tool re-runs, no `onFinish`. A failed transport or session from the
  abandoned turn does not put the cleared chat into an error state, and clearing during
  `regenerate()` sends no request.
- `clearToolExecutions()` and `clearMessages()` abort running tools and return the chat to
  ready. `regenerate()` resets the cancellation left by `stop()`, which previously dropped the
  regenerated reply's tool calls (also broken on `main`).
- `reset()` aborts executing batches; a batch discarded by clear/reset no longer blocks the
  next one; the loop makes no callbacks after `dispose()`; cancel reasons are reported instead
  of "rejected by user".
- The empty-assistant filter judges messages by content, so a finished tool-call turn is never
  dropped from the follow-up request.
- Request validation accepts `null` for optional fields, describes array `content` correctly,
  and returns the CORS header on 400 responses.
- The pre-commit hook keeps the gitleaks `--redact` and `--ignore-gitleaks-allow` flags.

Verified again on 7 December 2026: llm-sdk 748 / 748 and root 193 / 193 tests pass. Live in
the playground with real keys: Feature Lab core checks 8 passed / 2 skipped (no TypeSafe or
Cloudflare keys); Copilot chat with client tools on OpenAI, Anthropic, Google, xAI and
OpenRouter; Stop mid-answer, Stop during a pending approval, tools after Stop, and an approved
screenshot read back correctly by the model. All 32 requests returned 200.

Known and not fixed: the playground's demo counter tool reports a stale "new value" when the
model sends several increments in parallel (the dashboard total is correct). Pre-existing on
`main`.

## Not done (tracked in `docs/plans/2026-11-25-sdk-gap-analysis.md`)

Competitor gap list (awaiting prioritisation) and the remaining provider-layer
follow-ups: Google `@google/genai` migration and thought-signature replay,
OpenRouter provider-routing schema, OpenAI Responses incomplete-status mapping and
new request fields, streamed usage / `signal` / `reasoningEffort` on the
OpenAI-compatible providers, Anthropic `refusal` / `pause_turn` stop reasons and
`strict` tools, Azure v1 endpoint, Ollama usage and `done_reason`, deprecated
OpenAI audio defaults.
