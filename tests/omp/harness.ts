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
  CommandContext,
  CommandOptions,
  ContextUsage,
  CustomMessage,
  ExecOptions,
  ExecResult,
  ExtensionAPI,
  ExtensionContext,
  ExtensionEventName,
  ExtensionEventResults,
  ExtensionEvents,
  ExtensionFactory,
  ExtensionHandler,
  JsonSchema,
  SendMessageOptions,
  SendUserMessageOptions,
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
async function loadWorkerThreadFactory(): Promise<typeof createExtension> {
  const module: ExtensionModule = await import(`${EXTENSION_URL}?instance=2`);
  return module.createExtension;
}

type AnyHandler = (event: unknown, ctx: ExtensionContext) => unknown;

export interface SessionOptions {
  /** Agent id; dotted for nested agents (S2). Also the session id. */
  id: string;
  kind: AgentInfo["kind"];
  parent?: FakeSession;
  agentName?: string;
  /** Module instance (1 = main thread, 2 = simulated worker thread). */
  instance?: 1 | 2;
}

export interface SentMessage {
  message: CustomMessage;
  options: SendMessageOptions | undefined;
}

export interface NotifyCall {
  message: string;
  level: "info" | "warning" | "error";
}

export interface UserMessageCall {
  content: string;
  options: SendUserMessageOptions | undefined;
}

/** One `pi.exec` call; the harness records it and answers through `ExecHandler`. */
export interface ExecCall {
  command: string;
  args: string[];
  options: ExecOptions | undefined;
}

export type ExecHandler = (call: ExecCall) => ExecResult | Promise<ExecResult>;

export interface FakeSession {
  readonly agentId: string;
  readonly agentName: string;
  readonly sessionId: string;
  readonly sessionFile: string;
  readonly instance: 1 | 2;
  readonly parent: FakeSession | undefined;
  readonly ctx: ExtensionContext;
  readonly pi: ExtensionAPI;
  readonly sent: SentMessage[];
  /** `ctx.ui.notify` calls made by a command handler. */
  readonly notifications: NotifyCall[];
  /** `pi.sendUserMessage` calls made by a command handler. */
  readonly userMessages: UserMessageCall[];
  /** `pi.exec` calls this session made, in order. */
  readonly execCalls: ExecCall[];
  toolNames(): string[];
  /** The JSON schema a registered tool advertises to the model. */
  toolSchema(name: string): JsonSchema;
  commandNames(): string[];
  /** Invoke a registered slash command, as omp does for `/name args`. */
  callCommand(name: string, args?: string): Promise<void>;
  /** Replace what `pi.getActiveTools()` reports; null restores registered tools. */
  setActiveTools(names: string[] | null): void;
  callTool(name: string, params: Record<string, unknown>): Promise<ToolResult>;
  fire<K extends ExtensionEventName>(event: K, payload: ExtensionEvents[K]): Promise<ExtensionEventResults[K]>;
  /** Register an extra handler on this session, as another extension would. */
  addHandler<K extends ExtensionEventName>(event: K, handler: ExtensionHandler<K>): void;
  onBus(channel: string, handler: (data: unknown) => void): void;
  emit(channel: string, data: unknown): void;
  /** Fire due intervals registered through `ctx.setInterval`. */
  tick(): void;
  /** Set what `ctx.getContextUsage()` returns from now on (undefined by default). */
  setContextUsage(usage: ContextUsage | undefined): void;
}

export interface HarnessOptions {
  /** Overrides the automatic-handover allowlist (createExtension defaults to its constant). */
  automaticHandoverAgents?: readonly string[];
  /** Overrides the automatic-handover threshold in tokens (createExtension defaults to 127,000). */
  handoverThresholdTokens?: number;
  /** What the injected `task.maxRecursionDepth` reader returns; null = unreadable. */
  maxRecursionDepth?: number | null;
}

export interface Harness {
  readonly root: string;
  readonly coordinationDir: string;
  addSession(options: SessionOptions): Promise<FakeSession>;
  emitLifecycle(child: FakeSession, status: SubagentLifecycleEvent["status"]): void;
  moduleFor(instance: 1 | 2): ExtensionFactory;
  /** Replace the `pi.exec` answer for every session; null restores the default. */
  setExec(handler: ExecHandler | null): void;
  /** Replace what the injected settings reader returns; null = unreadable. */
  setMaxRecursionDepth(depth: number | null): void;
  dispose(): void;
}

export async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), "omp-port-harness-"));
  const coordinationDir = join(root, "coordination");
  let execHandler: ExecHandler | null = null;
  let maxRecursionDepth: number | null = options.maxRecursionDepth ?? null;
  const extensionOptions = {
    coordinationDir,
    automaticHandoverAgents: options.automaticHandoverAgents,
    handoverThresholdTokens: options.handoverThresholdTokens,
    readMaxRecursionDepth: async () => maxRecursionDepth,
  };
  const workerThreadFactory = await loadWorkerThreadFactory();
  const modules: Record<1 | 2, ExtensionFactory> = {
    1: createExtension(extensionOptions),
    2: workerThreadFactory(extensionOptions),
  };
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
    const commands = new Map<string, CommandOptions>();
    const intervals: Array<() => void> = [];
    const sent: SentMessage[] = [];
    const notifications: NotifyCall[] = [];
    const userMessages: UserMessageCall[] = [];
    const execCalls: ExecCall[] = [];
    let activeTools: string[] | null = null;
    let contextUsage: ContextUsage | undefined;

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
      },
      getContextUsage: () => contextUsage,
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
      registerCommand(name, options) {
        commands.set(name, options);
      },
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
      sendUserMessage(content, options) {
        userMessages.push({ content, options });
      },
      getActiveTools: () => activeTools ?? [...tools.keys()],
      async exec(command, args, options) {
        const call: ExecCall = { command, args, options };
        execCalls.push(call);
        return execHandler ? execHandler(call) : { stdout: "", stderr: "", code: 0, killed: false };
      },
      pi: { settings: {} },
    };

    const commandCtx: CommandContext = {
      ...ctx,
      ui: {
        notify: (message, level) => notifications.push({ message, level }),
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

    modules[instance](pi);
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
      notifications,
      userMessages,
      execCalls,
      toolNames: () => [...tools.keys()],
      toolSchema(name) {
        const tool = tools.get(name);
        if (!tool) throw new Error(`tool ${name} is not registered in session ${options.id}`);
        return tool.parameters;
      },
      commandNames: () => [...commands.keys()],
      async callCommand(name, args = "") {
        const command = commands.get(name);
        if (!command) throw new Error(`command ${name} is not registered in session ${options.id}`);
        await command.handler(args, commandCtx);
      },
      setActiveTools(names) {
        activeTools = names;
      },
      async callTool(name, params) {
        const tool = tools.get(name);
        if (!tool) throw new Error(`tool ${name} is not registered in session ${options.id}`);
        return tool.execute(`call-${name}`, params, undefined, undefined, ctx);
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
    };
    await fire("session_start", {});
    return session;
  }

  return {
    root,
    coordinationDir,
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
    moduleFor: (instance) => modules[instance],
    setExec(handler) {
      execHandler = handler;
    },
    setMaxRecursionDepth(depth) {
      maxRecursionDepth = depth;
    },
    dispose() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}
