---
"@yourgpt/llm-sdk": patch
---

Refresh provider model tables and defaults for November 2026: OpenAI defaults to `gpt-6-luna` (GPT-6.2/6.1/6 ids with 1,050,000-token context), Anthropic to `claude-opus-5-5` (Claude 5.5 / Fable and the still-served 4.5+ models), Google to `gemini-3.8-flash` (Gemini 4 and 3.x, all with text, image, video, audio and PDF input; the former `gemini-2.0-flash` default was shut down), xAI to `grok-4.3` (Grok 4.7 / 4.6 / 4.5 / 4.3 / 4.20; Grok 2/3/4 were retired and silently re-billed as grok-4.3). Anthropic requests follow the Claude 5.5 rules: `claude-fable-*` / `claude-mythos-*` ids are recognised, forced `tool_choice` falls back to `auto` with a warning on models that reject it, `thinking: { type: "disabled" }` becomes `between_tools` on Sonnet 5.5 or adaptive thinking on Opus 5.5 / Fable, `display: "updates"` is accepted, and the basic `web_search_20250305` tool is used for models older than the 4.6 generation.
