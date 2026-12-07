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
 * the arming with no attempt written. This module also owns the supervisor's
 * turn state and the armed waiting notices; `succession-run.ts` evaluates the
 * quiet point and drives the steps, calling `notifySuccessionWaiting` with the
 * already-computed reasons from the same tick scan.
 *
 * The scan is deliberately behind three cheap gates (main session, threshold
 * on, reading at or above it), so an ordinary turn costs one context sample and
 * no registry I/O.
 *
 * While an attempt is `armed`, each poll tick sends at most one notice per
 * distinct reason and severity: `info` below 5 minutes armed, `warning` from 5
 * minutes, `error` from 15 (D15). Reasons come from the quiet-point predicate,
 * so the notice names the unmet condition without a second registry scan.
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

/** Result of one arming attempt. */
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
 * re-arms a failed attempt. The chain's attempt is resolved before the registry
 * scan, so an in-progress attempt returns without scanning. Neither writes
 * anything before the scribe check.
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
  const supervisor = {
    sessionId: ctx.sessionManager.getSessionId(),
    sessionFile: ctx.sessionManager.getSessionFile() ?? null,
  };

  // Resolve the chain and its attempt first: an in-progress attempt makes this
  // call a no-op, and an armed tick must not scan the registries twice. This
  // only reads; a chain is still created after the scribe check.
  let chain: string | null;
  try {
    chain = findChainForSession(coordinationDir, supervisor.sessionId);
    if (chain) {
      const record = readSuccessionRecord(coordinationDir, chain);
      const attempt = record?.succession;
      // A claimed attempt that still owes commits is not replaceable: only the
      // supervisor that claimed it may commit or cancel them first.
      if (attempt?.state === "claimed" && attempt.owed.length > 0) {
        if (reason === "threshold") return { status: "in-progress", chain };
        return {
          status: "failed",
          message:
            `Chain "${chain}" cannot be armed: its claimed succession still owes commits for handover(s) ` +
            `${attempt.owed.map((entry) => entry.handoverId).join(", ")}; commit or cancel them first.`,
        };
      }
      // A failed attempt is not retried by the threshold (the Spec excludes
      // automatic retry); `/succession` may replace it. Both may replace an
      // already claimed or closed attempt.
      const replaceable =
        reason === "threshold"
          ? attempt?.state === "claimed" || attempt?.state === "closed"
          : attempt?.state === "failed" || attempt?.state === "claimed" || attempt?.state === "closed";
      if (attempt && !replaceable) return { status: "in-progress", chain };
    }
  } catch (error) {
    return { status: "failed", message: errorMessage(error) };
  }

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

  try {
    if (!chain) chain = ensureChainForSession({ coordinationDir, supervisor }).chain;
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

/**
 * Whether each main session's last `agent_end` settled its turn, keyed by
 * `sessionKey`. Module memory only: a reload starts a fresh turn, so
 * `session_start` clears the entry, and `agent_start` clears it when the main
 * session begins a new turn; the default is "not ended".
 */
const turnEnded = new Map<string, boolean>();

function clearTurnEnded(ctx: ExtensionContext): void {
  if (ctx.agent.kind !== "main") return;
  turnEnded.delete(sessionKey(ctx));
}

export const successionWatchSessionStart: HookHandler<"session_start"> = (_event, ctx) => {
  clearTurnEnded(ctx);
};

export const successionWatchAgentStart: HookHandler<"agent_start"> = (_event, ctx) => {
  clearTurnEnded(ctx);
};

export const successionWatchAgentEnd: HookHandler<"agent_end"> = (event, ctx) => {
  if (ctx.agent.kind !== "main") return;
  turnEnded.set(sessionKey(ctx), event.willContinue !== true);
};

/** The quiet point's turn condition for this supervisor session. */
export function successionTurnEnded(ctx: ExtensionContext): boolean {
  return turnEnded.get(sessionKey(ctx)) === true;
}

/** The armed-but-waiting notices already sent, keyed per attempt, reason and severity. */
const waitingNotified = new Set<string>();

/**
 * Send the armed waiting notices for the reasons already computed on this tick.
 * At most one notice per (reason, severity) per attempt, so a reload or a later
 * tick never repeats one already sent.
 */
export function notifySuccessionWaiting(
  ctx: ExtensionContext,
  runtime: Runtime,
  key: string,
  chain: string,
  attempt: { fromTerm: number; updatedAt: number },
  reasons: readonly string[],
): void {
  if (reasons.length === 0) return;
  const armedForMs = Math.max(0, runtime.now() - attempt.updatedAt);
  const severity =
    armedForMs >= SUCCESSION_ERROR_MS ? "error" : armedForMs >= SUCCESSION_WARNING_MS ? "warning" : "info";
  const minutes = Math.floor(armedForMs / 60_000);
  const age = minutes < 1 ? "less than a minute" : `${minutes} minute${minutes === 1 ? "" : "s"}`;
  for (const reason of reasons) {
    const noticeKey = [key, chain, attempt.fromTerm, attempt.updatedAt, reason, severity].join("\u0000");
    if (waitingNotified.has(noticeKey)) continue;
    waitingNotified.add(noticeKey);
    ctx.ui.notify(
      `Succession is armed and ${reason} (armed for ${age}). Nothing beyond arming has run; ` +
        "the next step waits for the quiet point.",
      severity,
    );
  }
}
