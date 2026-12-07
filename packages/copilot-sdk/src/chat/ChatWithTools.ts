/**
 * ChatWithTools - Framework-agnostic coordinator for chat + tool execution
 *
 * This class combines AbstractChat and AbstractAgentLoop, handling all the
 * internal wiring so framework adapters don't need to manage it.
 *
 * Benefits:
 * - Single class to instantiate
 * - All event wiring handled internally
 * - Tool execution lifecycle managed automatically
 * - Framework-agnostic - works with React, Vue, Svelte, etc.
 */

import type {
  ContextUsage,
  ToolDefinition,
  MessageAttachment,
  PermissionLevel,
} from "../core";
import type { Resolvable } from "../core/utils/resolvable";
import { createLogger } from "../core/utils/logger";
import { AbstractChat } from "./classes/AbstractChat";
import { AbstractAgentLoop } from "./AbstractAgentLoop";
import type { ChatConfig, ChatCallbacks, YourGPTConfig } from "./types";
import type { UIMessage } from "./types/message";
import type { ToolExecution, AgentLoopCallbacks } from "./types/tool";
import type { ChatState } from "./interfaces/ChatState";
import type { ChatTransport } from "./interfaces/ChatTransport";

/**
 * Configuration for ChatWithTools
 *
 * Supports both static values and getter functions for dynamic configuration.
 * Getter functions are resolved at request time, ensuring fresh values.
 */
export interface ChatWithToolsConfig {
  /** Runtime API endpoint - can be static or getter function */
  runtimeUrl: Resolvable<string>;
  /** LLM configuration */
  llm?: ChatConfig["llm"];
  /** System prompt */
  systemPrompt?: string;
  /** Enable streaming (default: true) */
  streaming?: boolean;
  /** Request headers - can be static or getter function */
  headers?: Resolvable<Record<string, string>>;
  /** Additional body properties - can be static or getter function */
  body?: Resolvable<Record<string, unknown>>;
  /** Thread ID for conversation persistence */
  threadId?: string;
  /**
   * Called once before the first message on a new thread to create a session.
   * The returned value IS the thread ID. Only called when threadId is not set.
   */
  onCreateSession?: () => string | Promise<string>;
  /** YourGPT config — enables automatic session creation */
  yourgptConfig?: YourGPTConfig;
  /** Enable debug logging */
  debug?: boolean;
  /** Initial messages */
  initialMessages?: UIMessage[];
  /** Initial tools to register */
  tools?: ToolDefinition[];
  /** Max tool execution iterations (default: 20) */
  maxIterations?: number;
  /** Optional prompt/tool optimization controls */
  optimization?: ChatConfig["optimization"];
  /** Custom error message when max iterations reached (sent to AI as tool result) */
  maxIterationsMessage?: string;
  /** State implementation (injected by framework adapter) */
  state?: ChatState<UIMessage>;
  /** Transport implementation */
  transport?: ChatTransport;
  /** Custom error message extractor for non-2xx API responses */
  parseError?: (status: number, body: unknown) => string | null | undefined;
}

/**
 * Callbacks for ChatWithTools
 */
export interface ChatWithToolsCallbacks extends ChatCallbacks<UIMessage> {
  /** Called when tool executions change */
  onToolExecutionsChange?: (executions: ToolExecution[]) => void;
  /** Called when a tool requires approval */
  onApprovalRequired?: (execution: ToolExecution) => void;
  /** Called when prompt context usage changes */
  onContextUsageChange?: (usage: ContextUsage) => void;
}

/**
 * ChatWithTools - Coordinated chat + tool execution
 *
 * @example
 * ```typescript
 * const chat = new ChatWithTools({
 *   runtimeUrl: '/api/chat',
 *   tools: [myTool],
 *   debug: true,
 * }, {
 *   onToolExecutionsChange: (execs) => setToolExecutions(execs),
 * });
 *
 * // Register more tools
 * chat.registerTool(anotherTool);
 *
 * // Send message - tool execution handled automatically
 * await chat.sendMessage('Take a screenshot');
 *
 * // Approve/reject tool execution
 * chat.approveToolExecution(executionId);
 * ```
 */
export class ChatWithTools {
  private toolRun = 0;
  private pendingToolCalls = new Set<string>();
  /**
   * Call ids executing right now, with the run (see toolRun) that started them. Only used to avoid
   * starting the same call twice; cancellation bookkeeping stays in pendingToolCalls.
   */
  private runningToolCalls = new Map<string, number>();
  private chat: AbstractChat<UIMessage>;
  private agentLoop: AbstractAgentLoop;
  private config: ChatWithToolsConfig;
  private callbacks: ChatWithToolsCallbacks;

  constructor(
    config: ChatWithToolsConfig,
    callbacks: ChatWithToolsCallbacks = {},
  ) {
    this.config = config;
    this.callbacks = callbacks;

    // Create agent loop
    this.agentLoop = new AbstractAgentLoop(
      {
        maxIterations: config.maxIterations ?? 20,
        tools: config.tools,
      },
      {
        onExecutionsChange: (executions) => {
          callbacks.onToolExecutionsChange?.(executions);
        },
        onApprovalRequired: (execution) => {
          callbacks.onApprovalRequired?.(execution);
        },
      },
    );

    // Create chat
    this.chat = new AbstractChat<UIMessage>({
      runtimeUrl: config.runtimeUrl,
      llm: config.llm,
      systemPrompt: config.systemPrompt,
      streaming: config.streaming,
      headers: config.headers,
      body: config.body,
      optimization: config.optimization,
      threadId: config.threadId,
      onCreateSession: config.onCreateSession,
      yourgptConfig: config.yourgptConfig,
      debug: config.debug,
      initialMessages: config.initialMessages,
      state: config.state,
      transport: config.transport,
      parseError: config.parseError,
      callbacks: {
        onMessagesChange: callbacks.onMessagesChange,
        onStatusChange: callbacks.onStatusChange,
        onError: callbacks.onError,
        onMessageStart: callbacks.onMessageStart,
        onMessageDelta: callbacks.onMessageDelta,
        onMessageFinish: callbacks.onMessageFinish,
        onToolCalls: callbacks.onToolCalls,
        onFinish: callbacks.onFinish,
        onContextUsageChange: callbacks.onContextUsageChange,
        onThreadChange: callbacks.onThreadChange,
        onSessionStatusChange: callbacks.onSessionStatusChange,
        // Server-side tool callbacks - track in agentLoop for UI display
        // IMPORTANT: Only track tools that are NOT registered client-side
        // Client-side tools are tracked via executeToolCalls() path
        onServerToolStart: (info) => {
          // Check if execution with this ID already exists
          const existingExecution = this.agentLoop.toolExecutions.find(
            (e) => e.id === info.id,
          );
          if (existingExecution) {
            // Update hidden flag if this event has it (agent-loop sends hidden, adapter doesn't)
            if (
              info.hidden !== undefined &&
              existingExecution.hidden !== info.hidden
            ) {
              this.debug(
                "Updating hidden flag for existing execution:",
                info.name,
                info.hidden,
              );
              this.agentLoop.updateToolExecution(info.id, {
                hidden: info.hidden,
              });
            }
            return;
          }
          // Skip if this tool is registered client-side (will be tracked via executeToolCalls)
          const isClientTool = this.agentLoop.tools.some(
            (t) => t.name === info.name && t.location === "client",
          );
          if (isClientTool) {
            this.debug("Skipping server tracking for client tool:", info.name);
            return;
          }
          this.debug("Server tool started:", info.name, {
            hidden: info.hidden,
            id: info.id,
          });
          this.agentLoop.addServerToolExecution(info);
        },
        onServerToolArgs: (info) => {
          // Skip if this tool is registered client-side
          const isClientTool = this.agentLoop.tools.some(
            (t) => t.name === info.name && t.location === "client",
          );
          if (isClientTool) return;
          this.debug("Server tool args:", info.name, info.args);
          this.agentLoop.updateServerToolArgs(info.id, info.args ?? {});
        },
        onServerToolEnd: (info) => {
          // Skip if this tool is registered client-side
          const isClientTool = this.agentLoop.tools.some(
            (t) => t.name === info.name && t.location === "client",
          );
          if (isClientTool) return;
          this.debug("Server tool ended:", info.name, {
            error: info.error,
            hasResult: !!info.result,
          });
          this.agentLoop.completeServerToolExecution(info);
        },
      },
    });

    // Wire up internal events
    this.wireEvents();
  }

  /**
   * Wire up internal events between chat and agent loop
   */
  private wireEvents(): void {
    this.debug("Wiring up toolCalls event handler");

    // Handle tool calls from chat
    this.chat.on("toolCalls", async (event) => {
      const toolCalls = event.toolCalls;
      if (!toolCalls?.length) {
        return;
      }

      this.debug("Tool calls received:", toolCalls.length);

      // Convert tool calls to the format expected by agent loop
      const receivedToolCalls = toolCalls.map((tc) => {
        const tcAny = tc as {
          id: string;
          function?: { name: string; arguments: string };
          name?: string;
          args?: Record<string, unknown>;
        };
        const name = tcAny.function?.name ?? tcAny.name ?? "";
        let args: Record<string, unknown> = {};

        if (tcAny.function?.arguments) {
          try {
            args = JSON.parse(tcAny.function.arguments);
          } catch {
            args = {};
          }
        } else if (tcAny.args) {
          args = tcAny.args;
        }

        return { id: tc.id, name, args };
      });

      // One execution per call id, whichever path emitted the calls (JSON response, streamed
      // tool_calls, or the last-message fallback). A server can list a call more than once —
      // llm-sdk 2.6.0's runtime.chat() listed each pending client call twice — and running it
      // twice sends two results for one id, which providers reject.
      // - Within an event, a repeated id keeps its first position but takes the later entry,
      //   which carries the final arguments.
      // - An id that is still executing in this run is not started again.
      // - Calls without an id cannot be matched, so each one is passed on untouched: the same
      //   as when this handler did no deduplication at all. (llm-sdk rejects id-less calls on
      //   the server, so they do not normally reach here.)
      const toolRun = this.toolRun;
      const toolCallInfos: typeof receivedToolCalls = [];
      const positionById = new Map<string, number>();
      for (const call of receivedToolCalls) {
        if (!call.id) {
          toolCallInfos.push(call);
          continue;
        }
        if (this.runningToolCalls.get(call.id) === toolRun) continue;
        const position = positionById.get(call.id);
        if (position === undefined) {
          positionById.set(call.id, toolCallInfos.length);
          toolCallInfos.push(call);
        } else toolCallInfos[position] = call;
      }
      if (!toolCallInfos.length) return;

      // pendingToolCalls is cancellation bookkeeping and is deliberately left as it was: ids stay
      // in it when a run throws, so stop() can still close those calls with a cancelled result
      // instead of leaving a tool call without a result in the history.
      for (const call of toolCallInfos) this.pendingToolCalls.add(call.id);
      for (const id of positionById.keys())
        this.runningToolCalls.set(id, toolRun);
      // Execute tools
      try {
        // Released as soon as execution settles, before the chat continues: the next reply may
        // legitimately reuse an id (some servers send "call_0" every turn) and must run.
        const results = await this.agentLoop
          .executeToolCalls(toolCallInfos)
          .finally(() => {
            for (const id of positionById.keys())
              if (this.runningToolCalls.get(id) === toolRun)
                this.runningToolCalls.delete(id);
          });
        this.debug("Tool results:", results);

        if (toolRun !== this.toolRun || this.agentLoop.isCancelled) return;
        for (const call of toolCallInfos) this.pendingToolCalls.delete(call.id);

        // Continue chat with tool results
        if (results.length > 0) {
          const toolResults = results.map((r) => ({
            toolCallId: r.toolCallId,
            result: r.success ? r.result : { success: false, error: r.error },
          }));

          await this.chat.continueWithToolResults(toolResults);
        } else if (
          this.agentLoop.maxIterationsReached &&
          toolCallInfos.length > 0
        ) {
          // Max iterations reached — close out the pending tool_use blocks (so the
          // conversation history stays valid for the next request) but do NOT trigger
          // another LLM call.  Previously we called continueWithToolResults() here,
          // which sent the error to the AI and started a new LLM request; the AI
          // responded "let me retry" + new tool_use blocks → the same limit fired
          // again → continueWithToolResults again → infinite loop.
          this.debug(
            "Max iterations reached, stopping loop without new LLM request",
          );

          const errorMessage =
            this.config.maxIterationsMessage ||
            "Tool execution paused: iteration limit reached. User can say 'continue' to resume.";

          const blockedResults = toolCallInfos.map((tc) => ({
            toolCallId: tc.id,
            result: {
              success: false,
              error: errorMessage,
            },
          }));

          // Adds tool_result messages + a final assistant stop-message, then sets
          // status → "ready".  No new API request is made.
          await this.chat.addToolResultMessages(blockedResults, errorMessage);
        }
      } catch (error) {
        this.debug("Error executing tools:", error);
        console.error("[ChatWithTools] Tool execution error:", error);
      }
    });
  }

  // ============================================
  // Chat Getters
  // ============================================

  get messages(): UIMessage[] {
    return this.chat.messages;
  }

  get status() {
    return this.chat.status;
  }

  get error() {
    return this.chat.error;
  }

  get isStreaming(): boolean {
    return this.chat.isStreaming;
  }

  /**
   * Whether any operation is in progress (chat or tools)
   * Use this to show loading indicators and disable send button
   */
  get isLoading(): boolean {
    const chatBusy = this.status === "submitted" || this.status === "streaming";
    const toolsBusy = this.agentLoop.isProcessing;
    const hasPendingApprovals =
      this.agentLoop.pendingApprovalExecutions.length > 0;
    return chatBusy || toolsBusy || hasPendingApprovals;
  }

  /**
   * Check if a request is currently in progress (excludes pending approvals)
   * Use this to prevent sending new messages
   */
  get isBusy(): boolean {
    const chatBusy = this.status === "submitted" || this.status === "streaming";
    const toolsBusy = this.agentLoop.isProcessing;
    return chatBusy || toolsBusy;
  }

  // ============================================
  // Tool Execution Getters
  // ============================================

  get toolExecutions(): ToolExecution[] {
    return this.agentLoop.toolExecutions;
  }

  get tools(): ToolDefinition[] {
    return this.agentLoop.tools;
  }

  get iteration(): number {
    return this.agentLoop.iteration;
  }

  get maxIterations(): number {
    return this.agentLoop.maxIterations;
  }

  get isProcessing(): boolean {
    return this.agentLoop.isProcessing;
  }

  // ============================================
  // Chat Actions
  // ============================================

  /**
   * Send a message
   * Returns false if a request is already in progress
   *
   * @param options.editMessageId - Edit flow: new message branches from the
   *   same parent as this message ID
   */
  async sendMessage(
    content: string,
    attachments?: MessageAttachment[],
    options?: { editMessageId?: string },
  ): Promise<boolean> {
    // Guard: Don't send if already processing
    if (this.isLoading) {
      this.debug("sendMessage blocked - request already in progress");
      return false;
    }

    // Reset iteration counter so user can continue after max iterations
    this.agentLoop.resetIterations();
    return await this.chat.sendMessage(content, attachments, options);
  }

  /**
   * Stop generation and cancel any running tools
   */
  stop(): void {
    this.toolRun++;
    // Close pending calls before a new user turn can start. Late handler results
    // belong to the cancelled run and must never resume or mutate the new turn.
    const cancelled = [...this.pendingToolCalls].map((toolCallId) => ({
      toolCallId,
      result: { success: false, error: "Tool execution cancelled" },
    }));
    this.pendingToolCalls.clear();
    if (cancelled.length)
      void this.chat.addToolResultMessages(cancelled, undefined, {
        skipModelOutput: true,
      });
    // 1. Cancel all pending/executing tools
    this.agentLoop.cancel();

    // 2. Stop the HTTP stream
    this.chat.stop();

    this.debug("Stopped - cancelled tools and aborted stream");
  }

  /**
   * Forget the run that is waiting on executeToolCalls(). Settling discarded
   * approvals resolves that promise with rejected results; without a new run id
   * the handler would continue the (cleared) chat with those results.
   */
  private invalidateRun(): void {
    this.toolRun++;
    this.pendingToolCalls.clear();
  }

  /**
   * Cancel the tool batch that is running or waiting on approval: handlers get the
   * abort signal, approvals are settled and the loop stops reporting work, so
   * isLoading drops at once. Returns the ids of the calls that were still open.
   * Their late results are dropped (the run is invalidated), so callers record
   * them as cancelled.
   */
  private cancelOpenRun(): string[] {
    const open = [...this.pendingToolCalls];
    this.invalidateRun();
    if (open.length) this.agentLoop.cancel();
    return open;
  }

  /**
   * Clear all messages
   */
  clearMessages(): void {
    // A tool still running would otherwise keep isLoading true and block the
    // next message in the cleared chat.
    this.cancelOpenRun();
    this.chat.clearMessages();
    this.agentLoop.clearToolExecutions();
  }

  /**
   * Set messages directly
   */
  setMessages(messages: UIMessage[]): void {
    this.chat.setMessages(messages);
  }

  /**
   * Regenerate last response
   */
  async regenerate(messageId?: string): Promise<void> {
    // A regenerated reply is a new turn, like sendMessage(): clear the iteration
    // count and any cancellation left by stop() / clearToolExecutions(), or the
    // tool calls of the new reply would be dropped without running.
    this.agentLoop.resetIterations();
    await this.chat.regenerate(messageId);
  }

  /**
   * Set tools available for the LLM
   */
  setTools(tools: ToolDefinition[]): void {
    this.chat.setTools(tools);
  }

  /**
   * Update prompt/tool optimization controls.
   */
  setOptimizationConfig(config?: ChatConfig["optimization"]): void {
    this.config.optimization = config;
    this.chat.setOptimizationConfig(config);
  }

  /**
   * Set the active tool profile used for request-time tool selection.
   */
  setToolProfile(profile?: string): void {
    this.chat.setToolProfile(profile);
  }

  /**
   * Get the most recent prompt context usage snapshot.
   */
  getContextUsage(): ContextUsage | null {
    return this.chat.getContextUsage();
  }

  /**
   * Set dynamic context (from useAIContext hook)
   */
  setContext(context: string): void {
    this.chat.setContext(context);
  }

  /**
   * Switch to a different thread (or start a new one).
   * Pass the session/thread ID from persistence to reuse it, or null to start fresh.
   */
  setActiveThread(id: string | null): void {
    this.chat.setActiveThread(id);
  }

  /**
   * Force a new session on the next sendMessage.
   * Call this when the current session has expired or credits are exhausted.
   */
  renewSession(): void {
    this.chat.renewSession();
  }

  /**
   * Current session creation status.
   */
  getSessionStatus(): "idle" | "creating" | "ready" | "error" {
    return this.chat.getSessionStatus();
  }

  /**
   * Set system prompt dynamically
   */
  setSystemPrompt(prompt: string): void {
    this.chat.setSystemPrompt(prompt);
  }

  /**
   * Set headers configuration
   * Can be static headers or a getter function for dynamic resolution
   */
  setHeaders(headers: ChatWithToolsConfig["headers"]): void {
    this.chat.setHeaders(headers);
  }

  /**
   * Set URL configuration
   * Can be static URL or a getter function for dynamic resolution
   */
  setUrl(url: ChatWithToolsConfig["runtimeUrl"]): void {
    this.chat.setUrl(url);
  }

  /**
   * Set body configuration
   * Additional properties merged into every request body
   */
  setBody(body: ChatWithToolsConfig["body"]): void {
    this.chat.setBody(body);
  }

  setRequestMessageTransform(
    fn: ((messages: UIMessage[]) => UIMessage[]) | null,
  ): void {
    this.chat.setRequestMessageTransform(fn);
  }

  /**
   * Set inline skills (forwarded to underlying chat instance)
   */
  setInlineSkills(
    skills: Array<{
      name: string;
      description: string;
      content: string;
      strategy?: string;
    }>,
  ): void {
    this.chat.setInlineSkills(skills);
  }

  // ============================================
  // Tool Registration
  // ============================================

  /**
   * Register a tool
   */
  registerTool(tool: ToolDefinition): void {
    this.agentLoop.registerTool(tool);
    // Sync to chat so tools are included in requests
    this.chat.setTools(this.agentLoop.tools);
  }

  /**
   * Unregister a tool
   */
  unregisterTool(name: string): void {
    this.agentLoop.unregisterTool(name);
    // Sync to chat
    this.chat.setTools(this.agentLoop.tools);
  }

  // ============================================
  // Tool Approval
  // ============================================

  /**
   * Approve a tool execution with optional extra data
   */
  approveToolExecution(
    id: string,
    extraData?: Record<string, unknown>,
    permissionLevel?: PermissionLevel,
  ): void {
    this.agentLoop.approveToolExecution(id, extraData, permissionLevel);
  }

  /**
   * Reject a tool execution
   */
  rejectToolExecution(
    id: string,
    reason?: string,
    permissionLevel?: PermissionLevel,
  ): void {
    this.agentLoop.rejectToolExecution(id, reason, permissionLevel);
  }

  /**
   * Clear tool executions. A pending approval is rejected and its run is not
   * continued.
   */
  clearToolExecutions(): void {
    // Calls still waiting for a result (for example on an approval) are closed with
    // a cancelled result, as stop() does: the history stays valid and the chat
    // returns to "ready" instead of waiting for a run that will never continue.
    // Running handlers are aborted (not left running) so "cancelled" in the
    // history is true and isLoading clears.
    const pending = this.cancelOpenRun();
    this.agentLoop.clearToolExecutions();
    if (pending.length)
      void this.chat.addToolResultMessages(
        pending.map((toolCallId) => ({
          toolCallId,
          result: { success: false, error: "Tool execution cancelled" },
        })),
        undefined,
        { skipModelOutput: true },
      );
  }

  // ============================================
  // Event Subscriptions (for framework adapters)
  // ============================================

  /**
   * Subscribe to chat events
   */
  on<E extends "toolCalls" | "done" | "error">(
    event: E,
    handler: (event: unknown) => void,
  ): () => void {
    return this.chat.on(event, handler as never);
  }

  // ============================================
  // Cleanup
  // ============================================

  /**
   * Whether this instance has been disposed
   */
  get disposed(): boolean {
    return this.chat.disposed;
  }

  /**
   * Revive a disposed instance (for React StrictMode compatibility)
   * This allows reusing an instance after dispose() was called,
   * preserving registered tools and state
   */
  revive(): void {
    this.chat.revive();
    this.agentLoop.revive();
  }

  /**
   * Dispose and cleanup
   */
  dispose(): void {
    this.invalidateRun();
    this.chat.dispose();
    this.agentLoop.dispose();
  }

  // ============================================
  // Private
  // ============================================

  private debug(message: string, ...args: unknown[]): void {
    createLogger("tools", () => this.config.debug ?? false)(
      message,
      args.length === 1 ? args[0] : args.length > 1 ? args : undefined,
    );
  }
}

/**
 * Create a ChatWithTools instance
 */
export function createChatWithTools(
  config: ChatWithToolsConfig,
  callbacks?: ChatWithToolsCallbacks,
): ChatWithTools {
  return new ChatWithTools(config, callbacks);
}
