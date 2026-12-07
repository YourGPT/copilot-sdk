export type AnthropicThinking =
  | { type: "enabled"; budgetTokens?: number }
  | { type: "adaptive"; display?: "summarized" | "omitted" | "updates" }
  | { type: "disabled" }
  | { type: "between_tools" };

export function anthropicMaxTokens(
  maxTokens: number | undefined,
  thinking: Record<string, unknown> | undefined,
): number {
  return maxTokens ?? Math.max(4096, Number(thinking?.budget_tokens ?? 0) + 1);
}

/** Model rules shared by the modern provider and the Copilot runtime adapter. */
export function anthropicModelRules(model: string) {
  const match =
    /^claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2})(?=-|$))?(?:-|$)/i.exec(
      model,
    );
  const family = match?.[1]?.toLowerCase();
  const major = Number(match?.[2] ?? 0);
  const minor = Number(match?.[3] ?? 0);
  // Claude Fable / Mythos follow the 5.x API rules whatever their version number.
  const frontier = family === "fable" || family === "mythos";
  const adaptive = frontier || major >= 5 || (major === 4 && minor >= 6);
  // Claude Opus 5.5, Sonnet 5.5, Haiku 5.5, Fable / Mythos, and anything newer.
  const latest = frontier || major >= 6 || (major === 5 && minor >= 5);
  const haiku = family === "haiku";
  return {
    structured: frontier || major >= 5 || (major === 4 && minor >= 5),
    thinking: frontier || major >= 4 || /^claude-3-7-/.test(model),
    adaptive,
    rejectsSampling:
      frontier ||
      major >= 5 ||
      (family === "opus" && major === 4 && minor >= 7),
    /** Forced `tool_choice` (`any` / `tool`) returns 400 on these models. */
    rejectsForcedToolChoice: latest && !haiku,
    /**
     * How to turn thinking off. `disabled` still works on Haiku 5.5 and older
     * generations; Sonnet 5.5 takes `between_tools`; Opus 5.5 and Fable / Mythos
     * reject both and must run adaptive thinking at a lower effort (`omit`).
     */
    thinkingOff: (!latest || haiku
      ? "disabled"
      : family === "sonnet"
        ? "between_tools"
        : "omit") as "disabled" | "between_tools" | "omit",
    /** The dynamic-filtering web search tool needs the 4.6+ generation. */
    webSearchTool: (adaptive
      ? "web_search_20260209"
      : "web_search_20250305") as "web_search_20260209" | "web_search_20250305",
  };
}

export function anthropicInputTokens(
  usage:
    | {
        input_tokens?: number;
        cache_creation_input_tokens?: number;
        cache_read_input_tokens?: number;
      }
    | undefined,
): number {
  return (
    (usage?.input_tokens ?? 0) +
    (usage?.cache_creation_input_tokens ?? 0) +
    (usage?.cache_read_input_tokens ?? 0)
  );
}

export function anthropicThinking(
  model: string,
  thinking: AnthropicThinking | undefined,
): Record<string, unknown> | undefined {
  if (!thinking) return undefined;
  const rules = anthropicModelRules(model);
  if (thinking.type === "enabled") {
    if (rules.adaptive) {
      console.warn(
        `[llm-sdk] ${model}: using adaptive thinking instead of a legacy token budget.`,
      );
      return { type: "adaptive" };
    }
    return { type: "enabled", budget_tokens: thinking.budgetTokens ?? 10000 };
  }
  if (thinking.type === "disabled" && rules.thinkingOff !== "disabled") {
    if (rules.thinkingOff === "between_tools") {
      console.warn(
        `[llm-sdk] ${model}: using thinking.type "between_tools" because this model rejects "disabled".`,
      );
      return { type: "between_tools" };
    }
    console.warn(
      `[llm-sdk] ${model}: thinking cannot be disabled on this model; running adaptive thinking (lower the effort instead).`,
    );
    return undefined;
  }
  return { ...thinking };
}

export function anthropicTemperature(
  model: string,
  temperature: number | undefined,
  thinking = false,
): Record<string, unknown> {
  if (temperature === undefined) return {};
  if (thinking || anthropicModelRules(model).rejectsSampling) {
    console.warn(
      `[llm-sdk] ${model}: omitted temperature because this model or thinking mode does not support it.`,
    );
    return {};
  }
  return { temperature };
}
