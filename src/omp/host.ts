// Minimal structural type surface of the omp 19 extension host that this port
// uses (plan §6.3). omp ships as a compiled binary and no `@oh-my-pi/*` package
// is installed, so these are local declarations, not imports. The real host
// object passed to the factory satisfies them structurally.
//
// Source of truth: packages/coding-agent/src/extensibility/extensions/types.ts
// in can1357/oh-my-pi (omp 19.x), the `omp://extensions.md` docs, and the live
// spikes in docs/spikes.md. Shapes marked UNCERTAIN were not observed directly;
// drift from real omp is caught by the L1 live check, not by unit tests.

// ── Handler context ─────────────────────────────────────────────────────────

/** `ctx.agent`: the agent this session runs (omp://extensions.md, "Handler context"). */
export interface AgentInfo {
  kind: "main" | "sub";
  /** Dotted for nested agents, e.g. `Owner.Worker` (S2). */
  id: string;
  name: string;
  depth: number;
  parentId?: string;
}

/** `pi.exec()` result (omp://extensions.md "Extension API"); argv form, no shell. */
export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number;
  killed: boolean;
}

/** `ctx.getContextUsage()` as observed in subagents at `turn_end` (S6). */
export interface ContextUsage {
  /** UNCERTAIN: may be null when no estimate exists yet (not observed). */
  tokens: number | null;
  contextWindow: number;
  /** Percent of the window, 0–100 (S6 observed 0.39 for 3947/1000000). */
  percent: number | null;
}

export interface SessionManagerView {
  getSessionId(): string;
  /** Absent for sessions that are not persisted (e.g. `--no-session`). */
  getSessionFile(): string | undefined;
  /**
   * Entries of the current session branch, root to leaf (omp://session.md, "Context
   * Reconstruction"; omp://extensions.md "Handler context").
   */
  getBranch(): readonly { type: string; [key: string]: unknown }[];
}

/** Opaque managed-timer handle (`ctx.setInterval` result). */
export type TimerHandle = unknown;

export interface ExtensionContext {
  cwd: string;
  agent: AgentInfo;
  sessionManager: SessionManagerView;
  /** Read-only model facade (omp://extensions.md "Handler context"). */
  models: { current(): { provider: string; id: string } | undefined };
  /** omp UI notices (`info` by default). */
  ui: { notify(message: string, type?: "info" | "warning" | "error"): void };
  /** UNCERTAIN: may return undefined before the first model response. */
  getContextUsage(): ContextUsage | undefined;
  /** omp ExtensionContext: aborts the current agent turn (bound to session.abort; omp://extensions.md "Handler context"). */
  abort(): void | Promise<void>;
  /** omp ExtensionContext: true when the session is not streaming (omp://extensions.md "Handler context"). */
  isIdle(): boolean;
  setInterval(fn: () => void, ms: number): TimerHandle;
  clearTimer(handle: TimerHandle): void;
}

// ── Events (`pi.on`) ────────────────────────────────────────────────────────

/** UNCERTAIN: payload fields beyond these are not read by the port. */
export type SessionStartEvent = object;
export type SessionShutdownEvent = object;
export type TurnEndEvent = object;
/** UNCERTAIN: shape not observed directly; the port reads no fields. */
export type AgentStartEvent = object;
export interface AgentEndEvent {
  willContinue?: boolean;
}

export interface ToolCallEvent {
  toolName: string;
  toolCallId: string;
  input: Record<string, unknown>;
}

/**
 * omp `ToolResultEventBase` (pi-coding-agent 0.87 types.d.ts): fired after a
 * tool runs. The port only observes it; it never rewrites the result.
 */
export interface ToolResultEvent {
  toolName: string;
  toolCallId: string;
  input: Record<string, unknown>;
  content: Array<{ type: string; text?: string }>;
  isError: boolean;
}

export interface BlockResult {
  block: true;
  reason: string;
}

/** omp://extensions.md "Subagent lifecycle". UNCERTAIN beyond `agent`. */
export interface BeforeSubagentSpawnEvent {
  agent: string;
  invocationKind?: string;
  modelRole?: string;
  patterns?: string[];
  spawnKey?: string;
}

export interface ExtensionEvents {
  session_start: SessionStartEvent;
  session_shutdown: SessionShutdownEvent;
  agent_start: AgentStartEvent;
  turn_end: TurnEndEvent;
  agent_end: AgentEndEvent;
  tool_call: ToolCallEvent;
  tool_result: ToolResultEvent;
  before_subagent_spawn: BeforeSubagentSpawnEvent;
}

/** What a handler may return per event; only the blocking events return anything. */
export interface ExtensionEventResults {
  session_start: void;
  session_shutdown: void;
  agent_start: void;
  turn_end: void;
  agent_end: void;
  tool_call: BlockResult | void;
  tool_result: void;
  before_subagent_spawn: BlockResult | void;
}

export type ExtensionEventName = keyof ExtensionEvents;

export type ExtensionHandler<K extends ExtensionEventName> = (
  event: ExtensionEvents[K],
  ctx: ExtensionContext,
) => ExtensionEventResults[K] | Promise<ExtensionEventResults[K]>;

// ── Session event bus (`pi.events`) ─────────────────────────────────────────

export const SUBAGENT_LIFECYCLE_CHANNEL = "task:subagent:lifecycle";

/** S2 payload, delivered to the DIRECT parent's instance only. */
export interface SubagentLifecycleEvent {
  /** Dotted child id; the parent id is the prefix. */
  id: string;
  agent: string;
  /**
   * The parent's `task` tool call that spawned this run. A revived run (after
   * `write agent://`) may repeat the original call id or carry none at all,
   * and so may its terminal event (lifecycle probe, 2026-11-26).
   */
  parentToolCallId?: string;
  detached: boolean;
  agentSource: string;
  /**
   * Observed: started, completed, aborted. UNCERTAIN: failed (never observed).
   * `completed` ends one run, not the agent: a parked agent revives on
   * `write agent://` with a new `started` for the same id. Only `failed` and
   * `aborted` are owner exit evidence (decisions.md, 2026-11-26 triage).
   */
  status: "started" | "completed" | "failed" | "aborted";
  /** The child's session JSONL path. */
  sessionFile: string;
  index: number;
}

/** Per-session bus (S6): an emit never reaches another session. */
export interface EventBus {
  /** UNCERTAIN: return value (unsubscribe) is not relied on. */
  on(channel: string, handler: (data: unknown) => void): unknown;
  emit(channel: string, data: unknown): void;
}

// ── Tools and messages ──────────────────────────────────────────────────────

export interface TextContent {
  type: "text";
  text: string;
}

export interface ToolResult {
  content: TextContent[];
  details?: Record<string, unknown>;
  /** UNCERTAIN: honored by omp's result normalization; harmless if ignored. */
  isError?: boolean;
}

/** Plain JSON-schema object (no typebox; omp accepts JSON schema). */
export type JsonSchema = Record<string, unknown>;

export interface ToolDefinition {
  name: string;
  label: string;
  description: string;
  parameters: JsonSchema;
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: ExtensionContext,
  ): Promise<ToolResult>;
}

export interface CustomMessage {
  customType: string;
  content: string;
  display?: boolean;
  details?: unknown;
}

export interface SendMessageOptions {
  deliverAs?: "steer" | "followUp" | "nextTurn" | "aside";
  triggerTurn?: boolean;
}

// ── Extension API ───────────────────────────────────────────────────────────

export interface ExtensionAPI {
  registerTool(tool: ToolDefinition): void;
  /** Run a command by argv, never through a shell (omp://extensions.md). */
  exec(
    command: string,
    args: string[],
    options?: { timeout?: number; cwd?: string; signal?: AbortSignal },
  ): Promise<ExecResult>;
  /** Register a slash command; `args` is everything after the command name. */
  registerCommand(
    name: string,
    spec: { description?: string; handler(args: string, ctx: ExtensionContext): Promise<void> | void },
  ): void;
  /** UNCERTAIN: undefined when no concrete effort applies. */
  getThinkingLevel(): string | undefined;
  on<K extends ExtensionEventName>(event: K, handler: ExtensionHandler<K>): void;
  events: EventBus;
  sendMessage(message: CustomMessage, options?: SendMessageOptions): void;
}

export type ExtensionFactory = (pi: ExtensionAPI) => void;
