import { randomUUID } from "node:crypto";

import { defaultCoordinationDir } from "../core/coordination.ts";
import type { OwnerIdentity } from "../core/owner-identity.ts";
import { ACTIONS, actions, ownerTools, type Action, type ActionHandler, type OwnerTool } from "./actions/index.ts";
import type {
  BlockResult,
  ExtensionAPI,
  ExtensionContext,
  ExtensionEventName,
  ExtensionEventResults,
  ExtensionEvents,
  JsonSchema,
  SubagentLifecycleEvent,
  ToolResult,
} from "./host.ts";
import { SUBAGENT_LIFECYCLE_CHANNEL } from "./host.ts";
import { hooks, lifecycle, type HookHandler } from "./hooks/index.ts";
import { SUBAGENT_ADOPT_PARAMETERS, SUBAGENT_HANDOVER_PARAMETERS, SUBAGENT_READY_PARAMETERS } from "./schema.ts";

/** This session's identity; `sessionFile` is null for unpersisted sessions. */
export type RuntimeIdentity = Omit<OwnerIdentity, "sessionFile"> & { sessionFile: string | null };

/** Per-session state built at `session_start` (plan §6.3). */
export interface Runtime {
  identity: RuntimeIdentity;
  coordinationDir: string;
  now: () => number;
  /** This session's `pi.sendMessage`; hooks deliver messages into their own session only. */
  sendMessage: ExtensionAPI["sendMessage"];
}

const HOOK_EVENTS: readonly ExtensionEventName[] = [
  "session_shutdown",
  "turn_end",
  "agent_end",
  "tool_call",
  "tool_result",
  "before_subagent_spawn",
];

export function errorResult(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/** A hook's block decision with the reason the model sees. */
export function block(reason: string): BlockResult {
  return { block: true, reason };
}

/** The message of a thrown value, for logs and refusal text. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function runHooks<K extends ExtensionEventName>(
  event: K,
  payload: ExtensionEvents[K],
  ctx: ExtensionContext,
  runtime: Runtime,
): Promise<ExtensionEventResults[K]> {
  for (const handler of hooks[event] as HookHandler<K>[]) {
    const result = await handler(payload, ctx, runtime);
    if (result) return result;
  }
  return undefined as ExtensionEventResults[K];
}

export interface ExtensionOptions {
  /** Registry root; defaults to `defaultCoordinationDir()` (tests pass a temp dir). */
  coordinationDir?: string;
}

export default function extension(pi: ExtensionAPI): void {
  createExtension()(pi);
}

export function createExtension(options: ExtensionOptions = {}): (pi: ExtensionAPI) => void {
  return (pi) => register(pi, options.coordinationDir ?? defaultCoordinationDir());
}

function register(pi: ExtensionAPI, coordinationDir: string): void {
  let runtime: Runtime | null = null;
  // Bus handlers get no ctx; lifecycle handlers run with the receiving session's.
  let sessionCtx: ExtensionContext | null = null;

  pi.events.on(SUBAGENT_LIFECYCLE_CHANNEL, (data) => {
    const ctx = sessionCtx;
    const current = runtime;
    if (!ctx || !current) return;
    void (async () => {
      for (const handler of lifecycle) await handler(data as SubagentLifecycleEvent, ctx, current);
    })().catch((error: unknown) => {
      console.error(`[omp-automative-subagents] lifecycle handler failed: ${String(error)}`);
    });
  });

  pi.on("session_start", async (event, ctx) => {
    runtime = {
      identity: {
        agentId: ctx.agent.id,
        sessionFile: ctx.sessionManager.getSessionFile() ?? null,
        runtimeId: randomUUID(),
      },
      coordinationDir,
      now: Date.now,
      sendMessage: (message, options) => pi.sendMessage(message, options),
    };
    sessionCtx = ctx;
    await runHooks("session_start", event, ctx, runtime);
  });

  for (const name of HOOK_EVENTS) {
    pi.on(name, (async (event: never, ctx: ExtensionContext) =>
      runtime ? runHooks(name, event, ctx, runtime) : undefined) as never);
  }

  function dispatch(label: string, handler: ActionHandler | undefined) {
    return async (params: Record<string, unknown>, ctx: ExtensionContext): Promise<ToolResult> => {
      if (!handler) return errorResult(`${label} is not available in this build.`);
      if (!runtime) return errorResult(`${label} called before session_start.`);
      return handler(params, ctx, runtime);
    };
  }

  pi.registerTool({
    name: "subagent_handover",
    label: "Subagent handover",
    description:
      "Managed-owner coordination (supervisor; the exact current owner may only call status and scope-free reconcile): " +
      `${ACTIONS.join(", ")}.`,
    parameters: SUBAGENT_HANDOVER_PARAMETERS,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const action = params.action;
      if (typeof action !== "string" || !(ACTIONS as readonly string[]).includes(action)) {
        return errorResult(`Unknown subagent_handover action ${JSON.stringify(action)}.`);
      }
      return dispatch(`subagent_handover action "${action}"`, actions[action as Action])(params, ctx);
    },
  });

  const ownerToolSpecs: Record<OwnerTool, { description: string; parameters: JsonSchema }> = {
    subagent_ready: {
      description:
        "Current managed owner only: acknowledge a prepared handover with your checkpoint (handover_id, generation, checkpoint).",
      parameters: SUBAGENT_READY_PARAMETERS,
    },
    subagent_adopt: {
      description: "Fresh owner only: claim the single-use launch token from your task text and adopt the handover.",
      parameters: SUBAGENT_ADOPT_PARAMETERS,
    },
  };
  for (const name of Object.keys(ownerToolSpecs) as OwnerTool[]) {
    pi.registerTool({
      name,
      label: name,
      description: ownerToolSpecs[name].description,
      parameters: ownerToolSpecs[name].parameters,
      execute: (_toolCallId, params, _signal, _onUpdate, ctx) => dispatch(name, ownerTools[name])(params, ctx),
    });
  }
}
