/**
 * Supervisor succession watch (Spec #44 stories 2–7, 10, 12; Spec #74 stories
 * 15, 17, 18, 19; decisions D7, D12, D15, D16).
 *
 * The extension, never a model, watches the supervisor's context: at `turn_end`
 * and on each supervisor poll tick it samples `ctx.getContextUsage()`, and only
 * a main session at or above `runtime.successionThresholdTokens` scans the
 * registries it supervises. Reaching the threshold only ARMS succession — it
 * first attaches every legacy registry that chain will own (authority-neutral
 * at term 1) and only then records an `armed` attempt. An attach refusal aborts
 * the arming with no attempt written. Arming then steers the model once with
 * `triggerTurn: false`: dispatch nothing new, let running work finish, end the
 * the turn. A durable `armed-steer` step marker precedes the send, so a reload
 * never resends it, and a refused arming sends nothing. With
 * `OMP_SUCCESSION_PLAIN=1` a main session that supervises no registry arms the
 * same way: it gets its own chain and a `plain` attempt, and the steer, the
 * waiting notices and the drain abort apply unchanged. This module also owns
 * the supervisor's turn state and the armed waiting notices;
 * `succession-run.ts` evaluates the quiet point and drives the steps, calling
 * `notifySuccessionWaiting` with the already-computed reasons from the same
 * tick scan.
 *
 * The scan is deliberately behind three cheap gates (main session, threshold
 * on, reading at or above it), so an ordinary turn costs one context sample and
 * no registry I/O.
 *
 * While an attempt is `armed`, each poll tick sends at most one notice per
 * distinct reason and severity: `info` below 5 minutes armed, `warning` from 5
 * minutes, `error` from 15 (D15). Reasons come from the quiet-point predicate,
 * so the notice names the unmet condition without a second registry scan.
 * If the session is still streaming `SUCCESSION_DRAIN_MS` after arming, the
 * step driver aborts that turn once (Spec #74 stories 17, 19): the quiet point
 * never came because the model ignored the steer, and a running worker keeps
 * the attempt `armed` afterwards.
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
  findChainForSupersededSession,
  mutateSuccessionRecord,
  readSuccessionRecord,
  successionArmRefusal,
  type SuccessionForm,
  type SuccessionState,
} from "../../core/succession.ts";
import type { Runtime } from "../extension.ts";
import type { ExtensionContext } from "../host.ts";
import { supervisedImplementations, successionOwedOutcome } from "../registry.ts";
import { errorMessage } from "../results.ts";
import { sessionKey } from "../session-key.ts";
import type { HookHandler } from "./index.ts";
import type { SupervisorTickCheck } from "./supervisor-poll.ts";

/** Agent definition the arming path requires before any write (D16). */
export const SUCCESSION_SCRIBE_FILENAME = "succession-scribe.md";

/** Custom message type of every succession steer and step follow-up. */
export const SUCCESSION_STEP_CUSTOM_TYPE = "omp-succession";

/** Severity boundaries measured from the attempt's `updatedAt` while armed (D15). */
export const SUCCESSION_WARNING_MS = 5 * 60_000;
export const SUCCESSION_ERROR_MS = 15 * 60_000;

/**
 * The drain deadline (Spec #74 "Drain deadline", stories 17, 19): a streaming
 * armed supervisor's turn is aborted once this long after arming.
 */
export const SUCCESSION_DRAIN_MS = 30 * 60_000;

/** Result of one arming attempt. */
export type SuccessionArmOutcome =
  | { status: "armed"; chain: string }
  | { status: "not-main" }
  | { status: "off" }
  | { status: "below-threshold" }
  | { status: "no-implementations" }
  | { status: "no-session-file" }
  | { status: "superseded"; chain: string }
  | { status: "in-progress"; chain: string | null }
  | { status: "scribe-missing"; path: string }
  | { status: "failed"; message: string };

/** Where the arming path expects the scribe definition (D16). */
export function successionScribePath(agentsDir: string): string {
  return join(agentsDir, SUCCESSION_SCRIBE_FILENAME);
}

/**
 * Mark one step sent, durably and once per attempt. Returns true only for the
 * caller that added it, so exactly one message is sent even across a reload
 * (at-most-once: the marker precedes the send).
 */
export function markStep(
  coordinationDir: string,
  chain: string,
  step: string,
  expectedState: SuccessionState,
): boolean {
  return mutateSuccessionRecord<boolean>(coordinationDir, chain, (record) => {
    const attempt = record.succession;
    if (!attempt || attempt.state !== expectedState || attempt.steps.includes(step)) {
      return { result: false };
    }
    return {
      result: true,
      record: { ...record, succession: { ...attempt, steps: [...attempt.steps, step] } },
    };
  });
}

/**
 * Steer the model once, under the durable `armed-steer` marker, right after the
 * attempt is armed. The content names the chain, the context tokens read at
 * arming (or that the count is unknown), and the three instructions of story
 * 15. A steer starts no turn; a marker already present means a reload, so
 * nothing is resent.
 */
function steerAtArming(ctx: ExtensionContext, runtime: Runtime, chain: string): void {
  try {
    // Sample before the marker: a throwing sample counts as unknown tokens
    // instead of consuming `armed-steer` without a steer. The steer happens
    // once, here at arming; a later tick re-arms nothing and sends nothing.
    let tokens: number | null = null;
    let reading: number | null | undefined;
    try {
      reading = ctx.getContextUsage()?.tokens;
    } catch {
      reading = undefined;
    }
    if (typeof reading === "number" && Number.isFinite(reading)) tokens = reading;
    if (!markStep(runtime.coordinationDir, chain, "armed-steer", "armed")) return;
    const content =
      `Succession is armed for supervisor chain "${chain}". ` +
      `Context tokens at arming: ${tokens ?? "unknown"}. ` +
      "Dispatch nothing new; let running work finish; end your turn.";
    runtime.sendMessage(
      { customType: SUCCESSION_STEP_CUSTOM_TYPE, content, display: true },
      { deliverAs: "steer", triggerTurn: false },
    );
  } catch (error) {
    console.error(`[omp-automative-subagents] succession watch: could not steer at arming: ${errorMessage(error)}`);
  }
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
 * names that registry. A successful arm then steers the model once; no
 * refusal sends a steer.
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
  // call a no-op, and an armed tick must not scan the registries twice. The
  // owed lookup reads each owed registry directly (D32). This only reads; a
  // chain is still created after the scribe check.
  let chain: string | null;
  try {
    chain = findChainForSession(coordinationDir, supervisor.sessionId);
    if (chain) {
      const record = readSuccessionRecord(coordinationDir, chain);
      const refusal = successionArmRefusal({
        chain,
        attempt: record?.succession ?? null,
        reason,
        owedOutcome: (entry) => successionOwedOutcome(coordinationDir, entry),
      });
      if (refusal) {
        if (refusal.code === "owed-commits" && reason === "command") {
          return { status: "failed", message: refusal.message };
        }
        return { status: "in-progress", chain };
      }
    } else {
      // A claim moved this session's term. It must never arm again: the stale
      // by-session index would otherwise raise `staleSessionIndexConflict` on
      // every tick. This reads the same record, so a corrupt one is `failed`.
      const superseded = findChainForSupersededSession(coordinationDir, supervisor.sessionId);
      if (superseded) return { status: "superseded", chain: superseded };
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
  if (states.length === 0) {
    if (!runtime.successionPlain) return { status: "no-implementations" };
    // A plain attempt's scribe can neither read a transcript nor bind without
    // the session file, so refuse it before the scribe-definition check (D12).
    if (supervisor.sessionFile === null) return { status: "no-session-file" };
  }
  const form: SuccessionForm = states.length > 0 ? "managed" : "plain";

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
    armSuccession({
      coordinationDir,
      chain,
      supervisor,
      reason,
      form,
      owedOutcome: (entry) => successionOwedOutcome(coordinationDir, entry),
    });
  } catch (error) {
    if (error instanceof CoordinationError && error.code === "conflict") {
      return { status: "in-progress", chain };
    }
    return { status: "failed", message: errorMessage(error) };
  }

  steerAtArming(ctx, runtime, chain);
  return { status: "armed", chain };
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

/** The no-session-file warnings already sent, keyed per session. */
const noSessionFileNotified = new Set<string>();

/** Threshold path: one no-session-file warning per session, never one per turn. */
function notifyNoSessionFileOnce(ctx: ExtensionContext): void {
  const key = sessionKey(ctx);
  if (noSessionFileNotified.has(key)) return;
  noSessionFileNotified.add(key);
  ctx.ui.notify(
    "Succession was not armed: this session has no persisted session file (it was started with --no-session), " +
      "so the succession scribe can neither read the transcript nor bind. Start omp with a persisted session, " +
      "then arm again.",
    "warning",
  );
}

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
  else if (outcome.status === "no-session-file") notifyNoSessionFileOnce(ctx);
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
 * session begins a new turn. A recorded outcome decides while the session
 * streams; an idle session always counts as ended, because the host reports no
 * turn is running whatever the last `agent_end` said.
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

/**
 * The quiet point's turn condition for this supervisor session: a recorded
 * ended outcome or the host's idle state settles it. An idle session has no
 * turn to wait for, whatever the last `agent_end` said (omp reports
 * `willContinue: true` when it parks the turn on a background job); while the
 * session streams, only a recorded ended outcome counts.
 */
export function successionTurnEnded(ctx: ExtensionContext): boolean {
  return turnEnded.get(sessionKey(ctx)) === true || ctx.isIdle();
}

/** The armed-but-waiting notices already sent, keyed per attempt, reason and severity. */
const waitingNotified = new Set<string>();

/** The armed-waiting severity for one attempt age (D15), with that age. */
export function successionWaitingSeverity(
  armedAt: number,
  now: number,
): { severity: "info" | "warning" | "error"; armedForMs: number } {
  const armedForMs = Math.max(0, now - armedAt);
  const severity =
    armedForMs >= SUCCESSION_ERROR_MS ? "error" : armedForMs >= SUCCESSION_WARNING_MS ? "warning" : "info";
  return { severity, armedForMs };
}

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
  const { severity, armedForMs } = successionWaitingSeverity(attempt.updatedAt, runtime.now());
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
