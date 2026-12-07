---
"@yourgpt/llm-sdk": patch
---

Validate chat request bodies at the HTTP entry points (`runtime.handleRequest`, the Hono app's `/chat/loop`, and the Express handlers). A body that is not JSON, has no `messages` array, a message without a known `role`, non-string `content`, or `tools` that are not an array now returns `400` with `{ success: false, error, message, code: "INVALID_REQUEST" }` before any provider call. Previously such bodies were forwarded to the provider (a billable call), surfaced an internal `TypeError` in the stream, or came back as a `500`. `describeInvalidChatRequest`, `invalidChatRequestBody` and `invalidChatRequestResponse` are exported for custom servers. `null` is accepted wherever a field may be absent (`tool_calls`, `attachments`, `tools`, `actions`, `content`, `systemPrompt`, `threadId`, `config`), so threads restored from stores that persist missing fields as null keep working.
