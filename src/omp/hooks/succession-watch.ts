/**
 * Supervisor succession watch (Spec #44 stories 2–7, 10, 12; decisions D7,
 * D12, D15, D16).
 *
 * The extension, never a model, watches the supervisor's context: at `turn_end`
 * and on each supervisor poll tick it samples `ctx.getContextUsage()`, and only
 * a main session at or above `runtime.successionThresholdTokens` scans the
 * registries it supervises. Reaching the threshold only ARMS succession — it
 * first attaches every legacy registry that chain will own (authority-neutral
 * at term 1) and only then records an `armed` attempt. An attach refusal aborts
 * the arming with no attempt written. Nothing after `armed` runs here; later
 * tickets add the quiet point and the steps.
 *
 * The scan is deliberately behind three cheap gates (main session, threshold
 * on, reading at or above it), so an ordinary turn costs one context sample and
 * no registry I/O.
 *
 * While an attempt is `armed`, each poll tick sends at most one notice per
 * distinct reason and severity: `info` below 5 minutes armed, `warning` from 5
 * minutes, `error` from 15 (D15). The reasons are data so later tickets can add
 * the quiet-point reasons without changing the escalation.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

import {
  evaluateManagedHandoverThreshold,
  resolveContextSample,
} from "../../core/context-policy.ts";
import {
  attachSupervisorChain,
  CoordinationError,
  type ImplementationState,
} from "../../core/coordination.ts";
import {
  armSuccession,
  ensureChainForSession,
  findChainForSession,
  readSuccessionRecord,
  type SuccessionRecord,
} from "../../core/succession.ts";
import type { Runtime } from "../extension.ts";
import type { ExtensionContext } from "../host.ts";
import { supervisedImplementations } from "../registry.ts";
import { errorMessage } from "../results.ts";
import { sessionKey } from "../session-key.ts";
import type { HookHandler } from "./index.ts";
import type { SupervisorTickCheck } from "./supervisor-poll.ts";

/** Agent definition the arming path requires before any write (D16). */
export const SUCCESSION_SCRIBE_FILENAME = "succession-scribe.md";

/** Severity boundaries measured from the attempt's `updatedAt` while armed (D15). */
export const SUCCESSION_WARNING_MS = 5 * 60_000;
export const SUCCESSION_ERROR_MS = 15 * 60_000;

/** One reason succession is armed but has not started. */
export interface SuccessionWaitingReason {
  id: string;
  /** Phrase completing "Succession is armed and …"; must name the reason. */
  text: string;
}

/** This ticket's only reason; later tickets add quiet-point reasons here. */
export const SUCCESSION_WAITING_REASONS: readonly SuccessionWaitingReason[] = [
  { id: "quiet-point", text: "waiting for the quiet point" },
];

export type SuccessionArmOutcome =
  | { status: "armed"; chain: string }
  | { status: "not-main" }
  | { status: "off" }
  | { status: "below-threshold" }
  | { status: "no-implementations" }
  | { status: "in-progress"; chain: string | null }
  | { status: "scribe-missing"; path: string }
  | { status: "failed"; message: string };

/** Where the arming path expects the scribe definition (D16). */
export function successionScribePath(agentsDir: string): string {
  return join(agentsDir, SUCCESSION_SCRIBE_FILENAME);
}

/**
 * Evaluate one arming attempt. `threshold` gates on the context sample and
 * refuses a failed attempt (no automatic retry); `command` ignores both and
 * re-arms a failed attempt. Neither writes anything before the scribe check.
 *
 * Legacy attach runs before the `armed` write and fails closed: if any
 * supervised registry cannot attach, no attempt is written and the outcome
 * names that registry.
 */
export function tryArmSuccession(
  ctx: ExtensionContext,
  runtime: Runtime,
  reason: "threshold" | "command",
): SuccessionArmOutcome {
  if (ctx.agent.kind !== "main") return { status: "not-main" };

  if (reason === "threshold") {
    if (runtime.successionThresholdTokens === null) return { status: "off" };
    // Same source as managed-trigger.ts: omp's ctx carries `model`, which
    // host.ts does not declare, so narrow it structurally.
    const model = "model" in ctx && ctx.model && typeof ctx.model === "object" ? ctx.model : undefined;
    const decision = evaluateManagedHandoverThreshold({
      reading: resolveContextSample({ getContextUsage: () => ctx.getContextUsage(), model }, runtime.now()),
      now: runtime.now(),
      thresholdTokens: runtime.successionThresholdTokens,
    });
    if (!decision.trigger) return { status: "below-threshold" };
  }

  const coordinationDir = runtime.coordinationDir;
  let states: ImplementationState[];
  try {
    states = [...supervisedImplementations(ctx, coordinationDir, "succession watch")];
  } catch (error) {
    return { status: "failed", message: errorMessage(error) };
  }
  if (states.length === 0) return { status: "no-implementations" };

  const scribePath = successionScribePath(runtime.agentsDir);
  // Arming must not write a chain or an attempt without its scribe (D16).
  if (!existsSync(scribePath)) return { status: "scribe-missing", path: scribePath };

  const supervisor = {
    sessionId: ctx.sessionManager.getSessionId(),
    sessionFile: ctx.sessionManager.getSessionFile() ?? null,
  };

  let chain: string;
  try {
    const existing = findChainForSession(coordinationDir, supervisor.sessionId);
    if (existing) {
      const record = readSuccessionRecord(coordinationDir, existing);
      const attempt = record?.succession;
      // A failed attempt is not retried by the threshold (the Spec excludes
      // automatic retry); `/succession` may replace it. Both may replace an
      // already claimed or closed attempt.
      const replaceable =
        reason === "threshold"
          ? attempt?.state === "claimed" || attempt?.state === "closed"
          : attempt?.state === "failed" || attempt?.state === "claimed" || attempt?.state === "closed";
      if (attempt && !replaceable) return { status: "in-progress", chain: existing };
      chain = existing;
    } else {
      chain = ensureChainForSession({ coordinationDir, supervisor }).chain;
    }
  } catch (error) {
    return { status: "failed", message: errorMessage(error) };
  }

  // Attach first: an armed attempt must never claim a registry that stayed
  // legacy. Attach is authority-neutral at term 1, so a later arm refusal
  // leaves only a harmless chain reference behind.
  try {
    attachSupervisedRegistries(coordinationDir, states, chain, supervisor.sessionId);
  } catch (error) {
    return { status: "failed", message: errorMessage(error) };
  }

  try {
    armSuccession({ coordinationDir, chain, supervisor, reason });
    return { status: "armed", chain };
  } catch (error) {
    if (error instanceof CoordinationError && error.code === "conflict") {
      return { status: "in-progress", chain };
    }
    return { status: "failed", message: errorMessage(error) };
  }
}

/**
 * Attach every legacy registry this session supervises, before the armed
 * attempt is written. Fails closed on the first refusal: the outcome names the
 * registry so the caller can report it, and no attempt is armed.
 */
function attachSupervisedRegistries(
  coordinationDir: string,
  states: readonly ImplementationState[],
  chain: string,
  supervisorSessionId: string,
): void {
  for (const state of states) {
    if (state.supervisorChain != null || state.supervisorSessionId !== supervisorSessionId) continue;
    try {
      attachSupervisorChain({
        coordinationDir,
        implementationId: state.implementationId,
        chain,
        supervisorSessionId,
      });
    } catch (error) {
      throw new CoordinationError(
        "conflict",
        `Registry "${state.implementationId}" could not attach to chain "${chain}": ${errorMessage(error)}`,
        { recoverable: false },
      );
    }
  }
}

const scribeNotified = new Set<string>();

/** Threshold path: one missing-scribe error per session, never one per turn. */
function notifyMissingScribeOnce(ctx: ExtensionContext, path: string): void {
  const key = sessionKey(ctx);
  if (scribeNotified.has(key)) return;
  scribeNotified.add(key);
  ctx.ui.notify(
    `Succession was not armed: the succession scribe definition is missing at ${path}. ` +
      "Install it in the agents directory, then arm again.",
    "error",
  );
}

function runThresholdArm(poll: { ctx: ExtensionContext; runtime: Runtime | null }): void {
  const { ctx, runtime } = poll;
  if (!runtime) return;
  const outcome = tryArmSuccession(ctx, runtime, "threshold");
  if (outcome.status === "scribe-missing") notifyMissingScribeOnce(ctx, outcome.path);
  else if (outcome.status === "failed") {
    console.error(`[omp-automative-subagents] succession watch: ${outcome.message}`);
  }
}

export const successionWatchTurnEnd: HookHandler<"turn_end"> = (_event, ctx, runtime) => {
  runThresholdArm({ ctx, runtime });
};

/** Supervisor poll tick: sample once and, at the threshold, arm. */
export const checkSuccessionArming: SupervisorTickCheck = (poll) => {
  runThresholdArm(poll);
};

/** The armed-but-waiting notices already sent, keyed per attempt, reason and severity. */
const waitingNotified = new Set<string>();

function armedRecord(ctx: ExtensionContext, runtime: Runtime): { chain: string; record: SuccessionRecord } | null {
  const chain = findChainForSession(runtime.coordinationDir, ctx.sessionManager.getSessionId());
  if (!chain) return null;
  const record = readSuccessionRecord(runtime.coordinationDir, chain);
  return record ? { chain, record } : null;
}

/**
 * Supervisor poll tick: while the chain's attempt is armed, send its waiting
 * reasons with growing severity. At most one notice per (reason, severity) per
 * attempt, so a reload or a later tick never repeats one already sent.
 */
export const checkSuccessionWaiting: SupervisorTickCheck = ({ ctx, runtime, key }) => {
  if (ctx.agent.kind !== "main") return;
  const armed = armedRecord(ctx, runtime);
  const attempt = armed?.record.succession;
  if (!armed || !attempt || attempt.state !== "armed") return;

  const armedForMs = Math.max(0, runtime.now() - attempt.updatedAt);
  const severity =
    armedForMs >= SUCCESSION_ERROR_MS ? "error" : armedForMs >= SUCCESSION_WARNING_MS ? "warning" : "info";
  const minutes = Math.floor(armedForMs / 60_000);
  const age = minutes < 1 ? "less than a minute" : `${minutes} minute${minutes === 1 ? "" : "s"}`;
  for (const reason of SUCCESSION_WAITING_REASONS) {
    const noticeKey = [key, armed.chain, attempt.fromTerm, attempt.updatedAt, reason.id, severity].join("\u0000");
    if (waitingNotified.has(noticeKey)) continue;
    waitingNotified.add(noticeKey);
    ctx.ui.notify(
      `Succession is armed and ${reason.text} (armed for ${age}). Nothing beyond arming has run; ` +
        "the next step waits for the quiet point.",
      severity,
    );
  }
};
