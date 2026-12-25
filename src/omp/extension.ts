import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { CONTEXT_HANDOVER_TOKENS } from "../core/context-policy.ts";
import { defaultAgentDir, defaultCoordinationDir } from "../core/coordination.ts";
import { DEFAULT_TOOL_BUDGETS, type ToolBudgets } from "../core/liveness.ts";
import type { OwnerIdentity } from "../core/owner-identity.ts";
import { DEFAULT_SUCCESSION_THRESHOLD_TOKENS } from "../core/succession.ts";
import {
  ACTION_DESCRIPTIONS,
  ACTIONS,
  actions,
  ownerTools,
  type Action,
  type ActionHandler,
  type OwnerTool,
} from "./actions/index.ts";
import { runSuccessionCommand, SUCCESSION_COMMAND } from "./commands/succession.ts";
import type {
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
import { errorMessage, errorResult, refusal } from "./results.ts";
import {
  AWAIT_PARAMETERS,
  SUBAGENT_ADOPT_PARAMETERS,
  SUBAGENT_CLAIM_SUCCESSION_PARAMETERS,
  SUBAGENT_HANDOVER_PARAMETERS,
  SUBAGENT_READY_PARAMETERS,
} from "./schema.ts";
import { awaitTool } from "./tools/await.ts";
import { claimSuccessionTool } from "./tools/claim-succession.ts";
import { TICKET_OWNER_AGENTS } from "./ticket-owner-brief.ts";

/**
 * Owner agents whose own `turn_end` may prepare an automatic context handover
 * and whose prepared automatic handover the supervisor poll may commit. Only
 * the durable owner lease's `agent` value and this allowlist decide; any other
 * owner never takes the automatic path. Manual `prepare`/`commit` stays
 * available to the supervisor for every agent. Besides `mp-orchestrator`, it
 * includes the ticket-owner agents `mp-ticket-opus` and `mp-ticket-sonnet`.
 */
export const DEFAULT_AUTOMATIC_HANDOVER_AGENTS: readonly string[] = [
  "mp-orchestrator",
  ...TICKET_OWNER_AGENTS,
];

/**
 * Parse the automatic-handover allowlist from the environment:
 * `OMP_AUTOMATIC_HANDOVER_AGENTS`, comma-separated, trimmed, empty entries
 * dropped. Unset keeps the default; set but empty turns automatic handover off
 * for every agent. omp subagents are worker threads of one process, so the
 * supervisor and every owner session read the same variable.
 */
export function automaticHandoverAgentsFromEnv(
  env: Record<string, string | undefined> = process.env,
): readonly string[] {
  const raw = env.OMP_AUTOMATIC_HANDOVER_AGENTS;
  if (raw === undefined) return DEFAULT_AUTOMATIC_HANDOVER_AGENTS;
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/**
 * Parse the automatic-handover threshold from the environment:
 * `OMP_HANDOVER_THRESHOLD_TOKENS`, a positive decimal integer of current
 * context tokens. Unset, empty, or anything else keeps `CONTEXT_HANDOVER_TOKENS`
 * (127,000). It exists so a live rehearsal can force a handover early; it never
 * widens the allowlist.
 */
export function handoverThresholdTokensFromEnv(env: Record<string, string | undefined> = process.env): number {
  const raw = env.OMP_HANDOVER_THRESHOLD_TOKENS?.trim();
  if (!raw || !/^\d+$/.test(raw)) return CONTEXT_HANDOVER_TOKENS;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : CONTEXT_HANDOVER_TOKENS;
}

export { DEFAULT_SUCCESSION_THRESHOLD_TOKENS };

/**
 * Parse the supervisor-succession threshold from the environment:
 * `OMP_SUCCESSION_THRESHOLD_TOKENS`. Unset, or anything but a positive decimal
 * integer of current context tokens (`0`, `-3`, `1e5`, `abc` included), keeps
 * `DEFAULT_SUCCESSION_THRESHOLD_TOKENS` (168,000). Set but empty or whitespace
 * only turns succession off (`null`), so a user can opt out without a code edit.
 */
export function successionThresholdTokensFromEnv(
  env: Record<string, string | undefined> = process.env,
): number | null {
  const raw = env.OMP_SUCCESSION_THRESHOLD_TOKENS;
  if (raw === undefined) return DEFAULT_SUCCESSION_THRESHOLD_TOKENS;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^\d+$/.test(trimmed)) return DEFAULT_SUCCESSION_THRESHOLD_TOKENS;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_SUCCESSION_THRESHOLD_TOKENS;
}

/**
 * Parse the plain-session opt-in from the environment: `OMP_SUCCESSION_PLAIN`.
 * True only for the exact string `1`; any other value, or unset, keeps today's
 * refusal for a session that supervises no implementation.
 */
export function successionPlainFromEnv(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.OMP_SUCCESSION_PLAIN === "1";
}

/**
 * Parse the liveness stuck-after override from the environment:
 * `OMP_LIVENESS_STUCK_AFTER_MS`, a positive integer of milliseconds. Unset or
 * anything else keeps calibration and the role default (`null`).
 */
export function livenessStuckAfterFromEnv(
  env: Record<string, string | undefined> = process.env,
): number | null {
  const raw = env.OMP_LIVENESS_STUCK_AFTER_MS?.trim();
  if (!raw || !/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * Parse the liveness tool budgets from the environment:
 * `OMP_LIVENESS_TOOL_BUDGETS`, comma-separated `name=ms|unbounded` entries
 * merged over `DEFAULT_TOOL_BUDGETS`; malformed entries are ignored.
 */
export function livenessToolBudgetsFromEnv(
  env: Record<string, string | undefined> = process.env,
): ToolBudgets {
  const parsed: Record<string, number | null> = {};
  const raw = env.OMP_LIVENESS_TOOL_BUDGETS;
  if (raw !== undefined) {
    for (const entry of raw.split(",")) {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      const separator = trimmed.indexOf("=");
      if (separator <= 0) continue;
      const name = trimmed.slice(0, separator).trim();
      const value = trimmed.slice(separator + 1).trim();
      if (!name) continue;
      if (value === "unbounded") {
        parsed[name] = null;
        continue;
      }
      if (!/^\d+$/.test(value)) continue;
      const ms = Number(value);
      if (!Number.isSafeInteger(ms) || ms <= 0) continue;
      parsed[name] = ms;
    }
  }
  return { ...DEFAULT_TOOL_BUDGETS, ...parsed };
}

/** This session's identity; `sessionFile` is null for unpersisted sessions. */
export type RuntimeIdentity = Omit<OwnerIdentity, "sessionFile"> & { sessionFile: string | null };

/** Per-session state built at `session_start` (plan §6.3). */
export interface Runtime {
  identity: RuntimeIdentity;
  coordinationDir: string;
  /** Durable owner-lease `agent` values honoring the automatic path. */
  automaticHandoverAgents: readonly string[];
  /** Current context tokens at which an allowlisted owner prepares an automatic handover. */
  handoverThresholdTokens: number;
  /**
   * Current context tokens at which the supervisor arms succession; `null`
   * turns succession off.
   */
  successionThresholdTokens: number | null;
  /** OMP_SUCCESSION_PLAIN=1: a session that supervises no registry may arm (plain form). */
  successionPlain: boolean;
  /** Agents directory the succession watch reads the scribe definition from. */
  agentsDir: string;
  /** Liveness stuck-after override in ms; `null` keeps calibration and the role default. */
  livenessStuckAfterMs: number | null;
  /** Per-tool expected durations in ms; `null` means unbounded. */
  livenessToolBudgets: ToolBudgets;
  now: () => number;
  /** This session's `pi.sendMessage`; hooks deliver messages into their own session only. */
  sendMessage: ExtensionAPI["sendMessage"];
  /** This session's `pi.exec`; the succession launch and pane kill run through it. */
  exec: ExtensionAPI["exec"];
  /** This session's `pi.getThinkingLevel`; the launch forwards it as `--thinking`. */
  getThinkingLevel: ExtensionAPI["getThinkingLevel"];
}

const HOOK_EVENTS: readonly ExtensionEventName[] = [
  "session_shutdown",
  "agent_start",
  "turn_end",
  "agent_end",
  "tool_call",
  "tool_result",
  "before_subagent_spawn",
];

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
  /** Overrides the automatic-handover allowlist (defaults to the exported constant). */
  automaticHandoverAgents?: readonly string[];
  /** Overrides the automatic-handover threshold (defaults to `CONTEXT_HANDOVER_TOKENS`). */
  handoverThresholdTokens?: number;
  /** Overrides the supervisor-succession threshold; `null` turns succession off. */
  successionThresholdTokens?: number | null;
  /** Overrides the plain-session opt-in (defaults to false). */
  successionPlain?: boolean;
  /** Agents directory to find the succession scribe in (defaults to `agents/` in the omp agent dir, `~/.omp/agent/agents` without a profile). */
  agentsDir?: string;
  /** Clock used for `runtime.now` (defaults to `Date.now`). */
  now?: () => number;
  /** Overrides the liveness stuck-after in ms; `null` keeps calibration and the role default. */
  livenessStuckAfterMs?: number | null;
  /** Overrides the per-tool liveness budgets (defaults to `DEFAULT_TOOL_BUDGETS`). */
  livenessToolBudgets?: ToolBudgets;
}

export default function extension(pi: ExtensionAPI): void {
  // The production entry is the only reader of the user setting. Options
  // passed to createExtension still win; the harness passes its own.
  createExtension({
    automaticHandoverAgents: automaticHandoverAgentsFromEnv(),
    handoverThresholdTokens: handoverThresholdTokensFromEnv(),
    successionThresholdTokens: successionThresholdTokensFromEnv(),
    successionPlain: successionPlainFromEnv(),
    livenessStuckAfterMs: livenessStuckAfterFromEnv(),
    livenessToolBudgets: livenessToolBudgetsFromEnv(),
  })(pi);
}

export function createExtension(options: ExtensionOptions = {}): (pi: ExtensionAPI) => void {
  // Only the production default export reads the environment; a direct
  // createExtension call (including the test harness) uses the constants unless
  // the caller supplies its own allowlist or thresholds.
  const automaticHandoverAgents = options.automaticHandoverAgents ?? DEFAULT_AUTOMATIC_HANDOVER_AGENTS;
  const handoverThresholdTokens = options.handoverThresholdTokens ?? CONTEXT_HANDOVER_TOKENS;
  const successionThresholdTokens =
    options.successionThresholdTokens === undefined
      ? DEFAULT_SUCCESSION_THRESHOLD_TOKENS
      : options.successionThresholdTokens;
  const successionPlain = options.successionPlain ?? false;
  const agentsDir = options.agentsDir ?? join(defaultAgentDir(), "agents");
  const now = options.now ?? Date.now;
  const livenessStuckAfterMs = options.livenessStuckAfterMs === undefined ? null : options.livenessStuckAfterMs;
  const livenessToolBudgets = options.livenessToolBudgets ?? DEFAULT_TOOL_BUDGETS;
  return (pi) =>
    register(
      pi,
      options.coordinationDir ?? defaultCoordinationDir(),
      automaticHandoverAgents,
      handoverThresholdTokens,
      successionThresholdTokens,
      successionPlain,
      agentsDir,
      now,
      livenessStuckAfterMs,
      livenessToolBudgets,
    );
}

function register(
  pi: ExtensionAPI,
  coordinationDir: string,
  automaticHandoverAgents: readonly string[],
  handoverThresholdTokens: number,
  successionThresholdTokens: number | null,
  successionPlain: boolean,
  agentsDir: string,
  now: () => number,
  livenessStuckAfterMs: number | null,
  livenessToolBudgets: ToolBudgets,
): void {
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
      console.error(`[omp-automative-subagents] lifecycle handler failed: ${errorMessage(error)}`);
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
      automaticHandoverAgents,
      handoverThresholdTokens,
      successionThresholdTokens,
      successionPlain,
      agentsDir,
      livenessStuckAfterMs,
      livenessToolBudgets,
      now,
      sendMessage: (message, options) => pi.sendMessage(message, options),
      exec: (command, args, options) => pi.exec(command, args, options),
      getThinkingLevel: () => pi.getThinkingLevel(),
    };
    sessionCtx = ctx;
    await runHooks("session_start", event, ctx, runtime);
  });

  for (const name of HOOK_EVENTS) {
    pi.on(name, (async (event: never, ctx: ExtensionContext) =>
      runtime ? runHooks(name, event, ctx, runtime) : undefined) as never);
  }

  pi.registerCommand(SUCCESSION_COMMAND, {
    description: "Arm supervisor succession now (still waits for the quiet point).",
    handler: (_args, ctx) => {
      if (!runtime) return;
      runSuccessionCommand(ctx, runtime);
    },
  });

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
      `Managed-owner coordination (supervisor; current owner: status, scope-free reconcile): ${ACTIONS.join(", ")}.\n` +
      ACTIONS.map((action) => `\`${action}\`: ${ACTION_DESCRIPTIONS[action]}`).join("\n"),
    parameters: SUBAGENT_HANDOVER_PARAMETERS,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const action = params.action;
      if (typeof action !== "string" || !(ACTIONS as readonly string[]).includes(action)) {
        return refusal("invalid", `Unknown subagent_handover action ${JSON.stringify(action)}; nothing was written.`);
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

  pi.registerTool({
    name: "subagent_claim_succession",
    label: "Subagent claim succession",
    description:
      "Fresh main session only, first call: claim the single-use succession token from your first prompt and become the supervisor.",
    parameters: SUBAGENT_CLAIM_SUCCESSION_PARAMETERS,
    execute: (_toolCallId, params, _signal, _onUpdate, ctx) =>
      dispatch("subagent_claim_succession", claimSuccessionTool)(params, ctx),
  });

  pi.registerTool({
    name: "await",
    label: "Await",
    description:
      "Wait until one durable condition holds or a required deadline passes (24h max) and wake this session once. " +
      "Conditions: milestone, owner-state, execution, git-ref, file-line. Returns at once; the wait does not survive a reload.",
    parameters: AWAIT_PARAMETERS,
    execute: (toolCallId, params, _signal, _onUpdate, ctx) => {
      if (!runtime) return Promise.resolve(errorResult("await called before session_start."));
      return awaitTool(toolCallId, params, ctx, runtime);
    },
  });
}
