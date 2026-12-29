/**
 * Fake omp host for adapter tests (plan §6.3). Several sessions share one temp
 * coordination dir; each gets its own `pi` object and per-session event bus
 * (S6), lifecycle events reach only the direct parent (S2), and sessions can be
 * bound to a second, separately imported module instance of the extension,
 * standing in for an omp worker thread (S3).
 *
 * Drift from the real omp 19 host is not caught here; that is L1's job.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import type {
  AgentInfo,
  ContextUsage,
  CustomMessage,
  ExtensionAPI,
  ExtensionContext,
  ExtensionEventName,
  ExtensionEventResults,
  ExtensionEvents,
  ExecResult,
  ExtensionFactory,
  ExtensionHandler,
  JsonSchema,
  SendMessageOptions,
  SubagentLifecycleEvent,
  ToolDefinition,
  ToolResult,
} from "../../src/omp/host.ts";
import { SUBAGENT_LIFECYCLE_CHANNEL } from "../../src/omp/host.ts";
import { createExtension } from "../../src/omp/extension.ts";

const EXTENSION_URL = pathToFileURL(join(import.meta.dirname, "../../src/omp/extension.ts")).href;

interface ExtensionModule {
  createExtension: typeof createExtension;
}

/**
 * Load a second, separately evaluated copy of the extension. This must be a
 * dynamic import: the query string is what makes Node evaluate another module
 * instance with its own state, as an omp worker thread would (S3).
 */
async function loadWorkerThreadFactory(instance: 2 | 3): Promise<typeof createExtension> {
  const module: ExtensionModule = await import(`${EXTENSION_URL}?instance=${instance}`);
  return module.createExtension;
}

type AnyHandler = (event: unknown, ctx: ExtensionContext) => unknown;

export interface SessionOptions {
  /** Agent id; dotted for nested agents (S2). Also the session id. */
  id: string;
  kind: AgentInfo["kind"];
  parent?: FakeSession;
  agentName?: string;
  /** Module instance (1 = main thread, 2 = simulated worker thread, 3 = a second fresh instance). */
  instance?: 1 | 2 | 3;
}

export interface SentMessage {
  message: CustomMessage;
  options: SendMessageOptions | undefined;
}

export interface UiNotice {
  message: string;
  type: "info" | "warning" | "error" | undefined;
}

export interface ExecCall {
  command: string;
  args: string[];
  options: { timeout?: number; cwd?: string; signal?: AbortSignal } | undefined;
}

interface CommandSpec {
  description?: string;
  handler(args: string, ctx: ExtensionContext): Promise<void> | void;
}

export interface FakeSession {
  readonly agentId: string;
  readonly agentName: string;
  readonly sessionId: string;
  readonly sessionFile: string;
  readonly instance: 1 | 2 | 3;
  readonly parent: FakeSession | undefined;
  readonly ctx: ExtensionContext;
  readonly pi: ExtensionAPI;
  readonly sent: SentMessage[];
  /** `ctx.ui.notify` calls, in order. */
  readonly notifies: UiNotice[];
  /** `pi.exec` calls, in order; argv is recorded verbatim. */
  readonly execCalls: ExecCall[];
  toolNames(): string[];
  /** The JSON schema a registered tool advertises to the model. */
  toolSchema(name: string): JsonSchema;
  /** The description a registered tool advertises to the model. */
  toolDescription(name: string): string;
  callTool(name: string, params: Record<string, unknown>): Promise<ToolResult>;
  /** Run a registered slash command in this session with this session's ctx. */
  runCommand(name: string, args?: string): Promise<void>;
  /** Queue one scripted `pi.exec` result (FIFO); empty queue returns success. */
  queueExecResult(result: ExecResult): void;
  /** Set what `pi.getThinkingLevel()` returns (undefined by default). */
  setThinkingLevel(level: string | undefined): void;
  /** Set what `ctx.models.current()` returns (undefined by default). */
  setCurrentModel(model: { provider: string; id: string } | undefined): void;
  /** Set what `ctx.sessionManager.getBranch()` returns (empty by default). */
  setBranch(entries: readonly { type: string; [key: string]: unknown }[]): void;
  /** Make `getBranch()` throw or return a non-array, as a broken host would; `undefined` clears it. A string is thrown as an `Error` message, any other value as it is. */
  setBranchFailure(failure: { throws: unknown } | { returns: unknown } | undefined): void;
  fire<K extends ExtensionEventName>(event: K, payload: ExtensionEvents[K]): Promise<ExtensionEventResults[K]>;
  /** Register an extra handler on this session, as another extension would. */
  addHandler<K extends ExtensionEventName>(event: K, handler: ExtensionHandler<K>): void;
  onBus(channel: string, handler: (data: unknown) => void): void;
  emit(channel: string, data: unknown): void;
  /** Fire due intervals registered through `ctx.setInterval`. */
  tick(): void;
  /** Set what `ctx.getContextUsage()` returns from now on (undefined by default). */
  setContextUsage(usage: ContextUsage | undefined): void;
  /** Make `ctx.getContextUsage()` throw from now on, as a failing host sample would. */
  setContextUsageError(message?: string): void;
  /** Set `ctx.isIdle()`. Defaults to false, i.e. the session is streaming. */
  setIdle(idle: boolean): void;
  /** Count of `ctx.abort()` calls on this session. */
  readonly aborts: number;
}

/**
 * The `task {...}` calls a session's model-facing follow-ups carried, parsed as
 * `{ agent, task }`. Succession tests use it to assert the scribe call.
 */
export function scribeTaskCalls(session: FakeSession): { agent: string; task: string }[] {
  const calls: { agent: string; task: string }[] = [];
  for (const sent of session.sent) {
    if (sent.options?.deliverAs !== "followUp" || sent.options?.triggerTurn !== true) continue;
    for (const match of sent.message.content.matchAll(/^task (\{.*\})$/gm)) {
      const parsed = JSON.parse(match[1]!) as { agent?: unknown; task?: unknown };
      if (parsed.agent === "succession-scribe" && typeof parsed.task === "string") {
        calls.push({ agent: "succession-scribe", task: parsed.task });
      }
    }
  }
  return calls;
}

/** A brief body: one `## <section>` block per required section, in order. */
export function sectionMarkdown(sections: readonly string[]): string {
  return sections.map((section) => `## ${section}\n\n${section} content.`).join("\n\n");
}

export interface HarnessOptions {
  /** Overrides the automatic-handover allowlist (createExtension defaults to its constant). */
  automaticHandoverAgents?: readonly string[];
  /** Overrides the automatic-handover threshold in tokens (createExtension defaults to 127,000). */
  handoverThresholdTokens?: number;
  /** Overrides the supervisor-succession threshold; null turns succession off. */
  successionThresholdTokens?: number | null;
  /** Overrides the plain-session opt-in (defaults to false). */
  successionPlain?: boolean;
  /** Agents directory the succession watch reads (defaults to a temp dir under the harness root). */
  agentsDir?: string;
  /** Injectable clock for `runtime.now` (defaults to `Date.now`). */
  now?: () => number;
  /**
   * Factory for the main-thread module; defaults to `createExtension` with the
   * options above. The production default export reads `process.env` and
   * ignores those options, so only a test of that entry passes it.
   */
  factory?: ExtensionFactory;
}

export interface Harness {
  readonly root: string;
  readonly coordinationDir: string;
  /** Filesystem directory holding agent definitions (the scribe lives here in tests). */
  readonly agentsDir: string;
  addSession(options: SessionOptions): Promise<FakeSession>;
  emitLifecycle(child: FakeSession, status: SubagentLifecycleEvent["status"]): void;
  moduleFor(instance: 1 | 2 | 3): ExtensionFactory;
  dispose(): void;
}

export async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), "omp-port-harness-"));
  const coordinationDir = join(root, "coordination");
  // Never read the user's real ~/.omp/agent/agents: the fake defaults to a
  // temp agents dir, and its scribe file is created only by a test that arms.
  const agentsDir = options.agentsDir ?? join(root, "agents");
  mkdirSync(agentsDir, { recursive: true });
  const extensionOptions = {
    coordinationDir,
    automaticHandoverAgents: options.automaticHandoverAgents,
    handoverThresholdTokens: options.handoverThresholdTokens,
    successionThresholdTokens: options.successionThresholdTokens,
    successionPlain: options.successionPlain,
    agentsDir,
    now: options.now,
  };
  const workerThreadFactory = await loadWorkerThreadFactory(2);
  const primaryFactory = options.factory ?? createExtension(extensionOptions);
  const modules: Record<1 | 2, ExtensionFactory> = {
    1: primaryFactory,
    2: workerThreadFactory(extensionOptions),
  };
  // A third separately evaluated module gives a second reload a genuinely
  // fresh module memory (no shared module-level maps).
  let thirdModule: ExtensionFactory | null = null;
  const lifecycleIndex = new Map<string, number>();

  async function addSession(options: SessionOptions): Promise<FakeSession> {
    const instance = options.instance ?? 1;
    // omp keeps a child's session file in its parent's artifacts dir (the
    // parent's session file without `.jsonl`), observed in real sessions.
    const sessionDir = options.parent ? options.parent.sessionFile.replace(/\.jsonl$/, "") : root;
    mkdirSync(sessionDir, { recursive: true });
    const sessionFile = join(sessionDir, `${options.id}.jsonl`);
    writeFileSync(sessionFile, "");
    const handlers = new Map<string, AnyHandler[]>();
    const busHandlers = new Map<string, Array<(data: unknown) => void>>();
    const tools = new Map<string, ToolDefinition>();
    const intervals: Array<() => void> = [];
    const sent: SentMessage[] = [];
    const notifies: UiNotice[] = [];
    const execCalls: ExecCall[] = [];
    const execResults: ExecResult[] = [];
    const commands = new Map<string, CommandSpec>();
    let thinkingLevel: string | undefined;
    let currentModel: { provider: string; id: string } | undefined;
    let branch: readonly { type: string; [key: string]: unknown }[] = [];
    let branchFailure: { throws: unknown } | { returns: unknown } | undefined;
    let contextUsage: ContextUsage | undefined;
    let contextUsageError: string | null = null;
    // Default streaming (`isIdle()` false): existing tests never backdate an
    // armed attempt past 15 minutes, so no existing test reaches the 30-minute
    // drain abort. A test that wants an idle session calls `setIdle(true)`.
    let idle = false;
    let abortCount = 0;

    const agent: AgentInfo = {
      kind: options.kind,
      id: options.id,
      name: options.agentName ?? options.id,
      depth: options.parent ? options.id.split(".").length : 0,
      ...(options.parent ? { parentId: options.parent.agentId } : {}),
    };

    const ctx: ExtensionContext = {
      cwd: root,
      agent,
      sessionManager: {
        getSessionId: () => options.id,
        getSessionFile: () => sessionFile,
        getBranch() {
          if (!branchFailure) return branch;
          if ("throws" in branchFailure) {
            throw typeof branchFailure.throws === "string" ? new Error(branchFailure.throws) : branchFailure.throws;
          }
          return branchFailure.returns as typeof branch;
        },
      },
      models: { current: () => currentModel },
      ui: {
        notify(message, type) {
          notifies.push({ message, type });
        },
      },
      getContextUsage() {
        if (contextUsageError) throw new Error(contextUsageError);
        return contextUsage;
      },
      abort() {
        abortCount += 1;
      },
      isIdle: () => idle,
      setInterval(fn) {
        intervals.push(fn);
        return intervals.length - 1;
      },
      clearTimer(handle) {
        if (typeof handle === "number") intervals[handle] = () => {};
      },
    };

    const pi: ExtensionAPI = {
      registerTool(tool) {
        tools.set(tool.name, tool);
      },
      async exec(command, args, execOptions) {
        execCalls.push({ command, args: [...args], options: execOptions });
        return execResults.shift() ?? { stdout: "", stderr: "", code: 0, killed: false };
      },
      registerCommand(name, spec) {
        commands.set(name, spec);
      },
      getThinkingLevel: () => thinkingLevel,
      on(event, handler) {
        const list = handlers.get(event) ?? [];
        list.push(handler as AnyHandler);
        handlers.set(event, list);
      },
      events: {
        on(channel, handler) {
          const list = busHandlers.get(channel) ?? [];
          list.push(handler);
          busHandlers.set(channel, list);
        },
        emit(channel, data) {
          for (const handler of busHandlers.get(channel) ?? []) handler(data);
        },
      },
      sendMessage(message, opts) {
        sent.push({ message, options: opts });
      },
    };

    async function fire<K extends ExtensionEventName>(
      event: K,
      payload: ExtensionEvents[K],
    ): Promise<ExtensionEventResults[K]> {
      for (const handler of handlers.get(event) ?? []) {
        const result = await handler(payload, ctx);
        if (result) return result as ExtensionEventResults[K];
      }
      return undefined as ExtensionEventResults[K];
    }

    if (instance === 3) {
      thirdModule ??= (await loadWorkerThreadFactory(3))(extensionOptions);
    }
    (instance === 3 ? thirdModule! : modules[instance])(pi);
    const session: FakeSession = {
      agentId: options.id,
      agentName: agent.name,
      sessionId: options.id,
      sessionFile,
      instance,
      parent: options.parent,
      ctx,
      pi,
      sent,
      notifies,
      execCalls,
      toolNames: () => [...tools.keys()],
      toolSchema(name) {
        const tool = tools.get(name);
        if (!tool) throw new Error(`tool ${name} is not registered in session ${options.id}`);
        return tool.parameters;
      },
      toolDescription(name) {
        const tool = tools.get(name);
        if (!tool) throw new Error(`tool ${name} is not registered in session ${options.id}`);
        return tool.description;
      },
      async callTool(name, params) {
        const tool = tools.get(name);
        if (!tool) throw new Error(`tool ${name} is not registered in session ${options.id}`);
        return tool.execute(`call-${name}`, params, undefined, undefined, ctx);
      },
      async runCommand(name, args = "") {
        const command = commands.get(name);
        if (!command) throw new Error(`command ${name} is not registered in session ${options.id}`);
        await command.handler(args, ctx);
      },
      queueExecResult(result) {
        execResults.push(result);
      },
      setThinkingLevel(level) {
        thinkingLevel = level;
      },
      setCurrentModel(model) {
        currentModel = model;
      },
      setBranch(entries) {
        branch = entries;
      },
      setBranchFailure(failure) {
        branchFailure = failure;
      },
      fire,
      addHandler: (event, handler) => pi.on(event, handler),
      onBus: (channel, handler) => pi.events.on(channel, handler),
      emit: (channel, data) => pi.events.emit(channel, data),
      tick() {
        for (const fn of [...intervals]) fn();
      },
      setContextUsage(usage) {
        contextUsage = usage;
      },
      setContextUsageError(message = "context usage unavailable") {
        contextUsageError = message;
      },
      setIdle(value) {
        idle = value;
      },
      get aborts() {
        return abortCount;
      },
    };
    await fire("session_start", {});
    return session;
  }

  return {
    root,
    coordinationDir,
    agentsDir,
    addSession,
    emitLifecycle(child, status) {
      if (!child.parent) throw new Error(`session ${child.agentId} has no parent to deliver lifecycle to`);
      const index = lifecycleIndex.get(child.agentId) ?? 0;
      lifecycleIndex.set(child.agentId, index + 1);
      const event: SubagentLifecycleEvent = {
        id: child.agentId,
        agent: child.agentName,
        parentToolCallId: `call-${child.agentId}`,
        detached: false,
        agentSource: "project",
        status,
        sessionFile: child.sessionFile,
        index,
      };
      child.parent.emit(SUBAGENT_LIFECYCLE_CHANNEL, event);
    },
    moduleFor(instance) {
      if (instance === 3) {
        if (!thirdModule) throw new Error("add an instance-3 session before requesting module 3");
        return thirdModule;
      }
      return modules[instance];
    },
    dispose() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}
