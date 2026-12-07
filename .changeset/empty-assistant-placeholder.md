---
"@yourgpt/copilot-sdk": patch
"@yourgpt/llm-sdk": patch
---

Never send an empty assistant turn to the model. The Copilot client pushed its streaming placeholder (`{ role: "assistant", content: "" }`) into the history of the first request; OpenAI ignored it and the Anthropic formatter dropped it, but Gemini's OpenAI-compatible endpoint rejects it with a 400, so every first message through `createGoogle()` failed. The client now leaves the placeholder (and any assistant message with no text, tool calls, attachments or replay state) out of the request, and the shared OpenAI-format message formatter in llm-sdk drops such turns for every OpenAI-compatible provider as a safeguard.
