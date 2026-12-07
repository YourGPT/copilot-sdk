---
"@yourgpt/llm-sdk": patch
---

Fix multi-step tool calls on Gemini through both the modern `google()` provider and the native `createGoogleAdapter()` (`@google/generative-ai`) adapter. Gemini's OpenAI-compatible endpoint returns a `thought_signature` in each tool call's `extra_content` and rejects the follow-up request (400) unless it is sent back with the call. `generateText` / `streamText` now keep it on `ToolCall.extra_content` and replay it with the tool result, so tool loops on Gemini 3 and 4 complete instead of failing after the first call. The native adapter also names each `functionResponse` after the tool call it answers instead of the placeholder `"tool"`, which Gemini requires for multi-tool turns.
