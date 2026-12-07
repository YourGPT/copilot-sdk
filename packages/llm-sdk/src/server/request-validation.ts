/**
 * Shape checks for chat requests that arrive over HTTP.
 *
 * The runtime's HTTP entry points (handleRequest, the Hono app and the Express
 * handlers) receive untrusted JSON. Without these checks a malformed body was
 * forwarded to the provider unchanged: `{}` or `{ messages: "hi" }` produced a
 * billable provider call, `tools: "x"` surfaced an internal TypeError in the
 * stream, and a body that was not JSON at all came back as a 500. Programmatic
 * callers of runtime.chat()/stream() are typed and are not re-checked here.
 */

export const INVALID_REQUEST_CODE = "INVALID_REQUEST" as const;

const MESSAGE_ROLES = [
  "user",
  "assistant",
  "system",
  "tool",
  "developer",
  "function",
] as const;
const MESSAGE_ROLE_SET: ReadonlySet<string> = new Set(MESSAGE_ROLES);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Returns a description of the first problem with a chat request body, or
 * null when the body has the shape the runtime expects. Only structure is
 * checked: unknown fields pass through, and provider rules still apply later.
 */
export function describeInvalidChatRequest(body: unknown): string | null {
  if (!isPlainObject(body)) return "Request body must be a JSON object.";
  const {
    messages,
    tools,
    actions,
    streaming,
    systemPrompt,
    threadId,
    toolProfile,
    config,
  } = body;

  if (!Array.isArray(messages))
    return "messages must be an array of { role, content } objects.";
  for (let i = 0; i < messages.length; i++) {
    const message: unknown = messages[i];
    if (!isPlainObject(message)) return `messages[${i}] must be an object.`;
    if (typeof message.role !== "string" || !MESSAGE_ROLE_SET.has(message.role))
      return `messages[${i}].role must be one of: ${MESSAGE_ROLES.join(", ")}.`;
    const { content } = message;
    if (
      content !== undefined &&
      content !== null &&
      typeof content !== "string" &&
      !Array.isArray(content)
    )
      return `messages[${i}].content must be a string or an array of content parts.`;
    // null counts as absent: stores that persist missing fields as null send it.
    if (message.tool_calls != null && !Array.isArray(message.tool_calls))
      return `messages[${i}].tool_calls must be an array.`;
    if (message.attachments != null && !Array.isArray(message.attachments))
      return `messages[${i}].attachments must be an array.`;
  }

  if (
    tools != null &&
    (!Array.isArray(tools) ||
      tools.some(
        (tool: unknown) =>
          !isPlainObject(tool) || typeof tool.name !== "string" || !tool.name,
      ))
  )
    return "tools must be an array of tool definitions, each with a string name.";
  if (actions != null && !Array.isArray(actions))
    return "actions must be an array.";
  if (streaming !== undefined && typeof streaming !== "boolean")
    return "streaming must be a boolean.";
  if (
    systemPrompt !== undefined &&
    systemPrompt !== null &&
    typeof systemPrompt !== "string"
  )
    return "systemPrompt must be a string.";
  if (
    threadId !== undefined &&
    threadId !== null &&
    typeof threadId !== "string"
  )
    return "threadId must be a string.";
  if (
    toolProfile !== undefined &&
    toolProfile !== null &&
    typeof toolProfile !== "string"
  )
    return "toolProfile must be a string.";
  if (config !== undefined && config !== null && !isPlainObject(config))
    return "config must be an object.";
  return null;
}

/** JSON body returned with HTTP 400 for an invalid chat request. */
export function invalidChatRequestBody(message: string) {
  return {
    success: false as const,
    error: message,
    // Copilot's HTTP transport reads a top-level message for HTTP errors.
    message,
    code: INVALID_REQUEST_CODE,
  };
}

/** A 400 JSON Response for an invalid chat request body. */
export function invalidChatRequestResponse(message: string): Response {
  return new Response(JSON.stringify(invalidChatRequestBody(message)), {
    status: 400,
    // Same CORS header as the runtime's JSON responses, so a cross-origin client
    // can read the INVALID_REQUEST body instead of seeing an opaque failure.
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
    },
  });
}
