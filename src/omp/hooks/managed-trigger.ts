/**
 * Managed 127k trigger (plan §4.4, brief item 14), ported from pi
 * `startAutomaticContextHandover` and `commitAutomaticContextHandover`.
 *
 * Owner half: the owner's own session samples `ctx.getContextUsage()` at
 * `turn_end`. When core `evaluateManagedHandoverThreshold` says the live
 * reading is at or above `CONTEXT_HANDOVER_TOKENS`, the owner prepares the
 * handover through core `beginHandover` with the durable `contextTrigger`
 * intent, scoped to its own exact identity (`expectedOwner`), and then steers
 * itself to checkpoint and call `subagent_ready`.
 *
 * Trigger-once is durable: core refuses a second automatic trigger for the same
 * owner generation, so a reload or a later turn never re-prepares or re-sends.
 * Supervisor, worker, retired and unmanaged sessions never trigger.
 *
 * Supervisor half: the main session polls on `ctx.setInterval`. For each
 * implementation it supervises, an automatically prepared handover whose
 * durable intent matches the exact current owner (core
 * `contextHandoverTargets`) is committed through D2's `commitPreparedHandover`
 * once `ownerQuiescence` holds. Manual handovers keep the explicit commit step.
 * Every notice goes into the supervisor's own session, deduplicated per
 * session, and a commit is attempted at most once per handover per session.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";

import { CONTEXT_HANDOVER_TOKENS, evaluateManagedHandoverThreshold, resolveContextSample } from "../../core/context-policy.ts";
import {
  beginHandover,
  contextHandoverTargets,
  isExecutionFenced,
  isTerminalHandoverPhase,
  readImplementation,
  type ImplementationState,
} from "../../core/coordination.ts";
import { commitPreparedHandover } from "../actions/commit.ts";
import { classifyCaller } from "../caller.ts";
import type { Runtime } from "../extension.ts";
import type { ExtensionContext, TimerHandle } from "../host.ts";
import { ownerQuiescence } from "../quiescence.ts";
import { findCallerImplementation } from "../registry.ts";
import type { HookHandler } from "./index.ts";

export const SUBAGENT_HANDOVER_REQUEST = "subagent_handover_request";
/** Supervisor notices use pi's `subagent_handover` message type. */
export const SUBAGENT_HANDOVER_NOTICE = "subagent_handover";
/** Handover progress changes only at owner turn boundaries; a coarse poll is enough. */
export const MANAGED_COMMIT_POLL_MS = 5_000;

export const managedTriggerTurnEnd: HookHandler<"turn_end"> = (_event, ctx, runtime) => {
  const sessionFile = ctx.sessionManager.getSessionFile();
  if (ctx.agent.kind !== "sub" || !sessionFile) return;
  let found;
  try {
    found = findCallerImplementation(ctx, runtime.coordinationDir);
  } catch (error) {
    console.error(`[omp-automative-subagents] managed trigger: registry unreadable: ${String(error)}`);
    return;
  }
  if (!found || found.caller !== "current-owner") return;
  const { state } = found;
  const owner = state.owner;
  // Cheap pre-checks mirror pi; core re-checks every one of them under the lock.
  if (!owner || owner.status !== "active" || isExecutionFenced(state)) return;
  if (state.handover && !isTerminalHandoverPhase(state.handover.phase)) return;
  if (state.contextHandover?.generation === owner.generation) return;

  // omp's ctx carries `model` (omp://extensions.md "Handler context"); host.ts
  // does not declare it, so narrow it structurally (as context.ts does).
  const model = "model" in ctx && ctx.model && typeof ctx.model === "object" ? ctx.model : undefined;
  const reading = resolveContextSample({ getContextUsage: () => ctx.getContextUsage(), model }, runtime.now());
  const decision = evaluateManagedHandoverThreshold({ reading, now: runtime.now() });
  if (!decision.trigger || decision.tokens == null || !reading) return;

  const tokens = decision.tokens.toLocaleString("en-US");
  const threshold = CONTEXT_HANDOVER_TOKENS.toLocaleString("en-US");
  let prepared;
  try {
    prepared = beginHandover({
      coordinationDir: runtime.coordinationDir,
      implementationId: state.implementationId,
      supervisorSessionId: state.supervisorSessionId,
      isSubagentProcess: false,
      reason:
        `automatic managed handover: estimated current context reached ${tokens} of ` +
        `${reading.contextWindow.toLocaleString("en-US")} tokens (threshold ${threshold})`,
      // This session's own identity (invariant 2), so a stale snapshot can
      // never fence a different or newer owner.
      expectedOwner: { generation: owner.generation, sessionFile, runtimeId: ctx.agent.id },
      contextTrigger: {
        tokens: decision.tokens,
        contextWindow: reading.contextWindow,
        observedAt: reading.observedAt,
        sessionId: ctx.sessionManager.getSessionId(),
      },
    });
  } catch (error) {
    // The owner is unchanged; the supervisor can still prepare manually.
    console.error(`[omp-automative-subagents] automatic managed handover did not start: ${String(error)}`);
    return;
  }

  const handover = prepared.handover;
  if (!handover) return;
  try {
    runtime.sendMessage(
      {
        customType: SUBAGENT_HANDOVER_REQUEST,
        content:
          `HANDOVER PREPARE ${handover.id} · generation ${handover.fromGeneration} → ${handover.toGeneration}.\n\n` +
          `Automatic managed handover: your estimated current context reached ${tokens} tokens ` +
          `(threshold ${threshold}). Stop dispatching, resuming, integrating, or mutating implementation work. ` +
          `Write a concise durable checkpoint (stage, decisions, evidence paths, remaining work, live workers) ` +
          `to ${handover.checkpointPath}, then acknowledge readiness by calling:\n` +
          `subagent_ready({ handover_id: "${handover.id}", generation: ${handover.fromGeneration}, checkpoint: "…", summary: "…", pending_work: "…" })\n\n` +
          `After acknowledging, end your turn and wait. Do not poll. The supervisor commits a fresh-context ` +
          `generation ${handover.toGeneration} only after your acknowledgement, observed quiescence, and zero running workers.`,
        display: true,
        details: {
          implementation: state.implementationId,
          handoverId: handover.id,
          generation: handover.fromGeneration,
          toGeneration: handover.toGeneration,
          checkpointPath: handover.checkpointPath,
          tokens: decision.tokens,
          threshold: CONTEXT_HANDOVER_TOKENS,
        },
      },
      { deliverAs: "steer", triggerTurn: true },
    );
  } catch (error) {
    // The handover stays prepared and fenced; the request is never resent
    // blindly. `subagent_handover status` shows it; cancel/recover is explicit.
    console.error(`[omp-automative-subagents] checkpoint request for ${handover.id} not delivered: ${String(error)}`);
  }
};

/**
 * Per-session supervisor state, keyed by session file (unique per session;
 * the main agent id is not): sessions on one thread share this module (S6).
 * A repeated `session_start` (reload) replaces the timer through the ctx that
 * created it, but keeps the notice and attempt memory, so a reload never
 * re-sends a notice or re-attempts a commit that this session already tried.
 */
const pollTimers = new Map<string, { ctx: ExtensionContext; handle: TimerHandle }>();
const lastNotice = new Map<string, string>();
const commitAttempts = new Set<string>();

function sessionKey(ctx: ExtensionContext): string {
  return ctx.sessionManager.getSessionFile() ?? `session:${ctx.sessionManager.getSessionId()}`;
}

export const managedCommitSessionStart: HookHandler<"session_start"> = (_event, ctx, runtime) => {
  if (ctx.agent.kind !== "main") return;
  const key = sessionKey(ctx);
  const previous = pollTimers.get(key);
  if (previous) previous.ctx.clearTimer(previous.handle);
  pollTimers.set(key, {
    ctx,
    handle: ctx.setInterval(() => pollAutomaticHandovers(ctx, runtime), MANAGED_COMMIT_POLL_MS),
  });
};

function pollAutomaticHandovers(ctx: ExtensionContext, runtime: Runtime): void {
  let ids: string[];
  try {
    ids = readdirSync(join(runtime.coordinationDir, "implementations")).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(`[omp-automative-subagents] automatic handover poll: ${String(error)}`);
    }
    return;
  }
  for (const implementationId of ids) {
    try {
      const state = readImplementation(runtime.coordinationDir, implementationId);
      if (state && classifyCaller(ctx, state) === "supervisor") advanceAutomaticHandover(state, ctx, runtime);
    } catch (error) {
      // One unreadable registry must not stop the poll for the others.
      console.error(`[omp-automative-subagents] automatic handover poll skipped ${implementationId}: ${String(error)}`);
    }
  }
}

function advanceAutomaticHandover(state: ImplementationState, ctx: ExtensionContext, runtime: Runtime): void {
  const handover = state.handover;
  const intent = state.contextHandover;
  // Only the handover the durable intent names takes the automatic path.
  if (!handover || !intent || intent.handoverId !== handover.id) return;
  const implementation = state.implementationId;
  const notify = (kind: string, signature: string, content: string, details: Record<string, unknown> = {}) => {
    const key = `${sessionKey(ctx)}:${implementation}:${kind}`;
    if (lastNotice.get(key) === signature) return;
    lastNotice.set(key, signature);
    try {
      runtime.sendMessage(
        {
          customType: SUBAGENT_HANDOVER_NOTICE,
          content,
          display: true,
          details: { implementation, handoverId: handover.id, phase: `context-threshold-${kind}`, ...details },
        },
        { deliverAs: "steer", triggerTurn: true },
      );
    } catch (error) {
      console.error(`[omp-automative-subagents] automatic handover notice not delivered: ${String(error)}`);
    }
  };

  if (handover.phase === "adopted") {
    notify(
      "complete",
      handover.id,
      `Automatic managed handover ${handover.id} complete: generation ${handover.toGeneration} adopted ` +
        `implementation "${implementation}". The retired generation ${handover.fromGeneration} is fenced.`,
      { generation: handover.toGeneration },
    );
    return;
  }
  if (handover.phase !== "prepared") return;
  // A stop that landed while prepared fences the automatic commit as well.
  if (isExecutionFenced(state)) return;

  notify(
    "started",
    handover.id,
    `Automatic managed handover started for implementation "${implementation}": the owner's estimated current ` +
      `context reached ${intent.tokens.toLocaleString("en-US")} tokens (threshold ` +
      `${CONTEXT_HANDOVER_TOKENS.toLocaleString("en-US")}). Generation ${handover.fromGeneration} was asked to save ` +
      `a durable checkpoint at ${handover.checkpointPath}. This session commits generation ${handover.toGeneration} ` +
      `only after that generation-tied subagent_ready acknowledgement, observed quiescence, and zero running workers.`,
    { generation: handover.fromGeneration, tokens: intent.tokens, threshold: CONTEXT_HANDOVER_TOKENS },
  );

  // The exact CURRENT owner is the authority, not the journal snapshot: a
  // schema-valid registry can carry an intent that no longer matches the lease.
  const owner = state.owner;
  if (!owner) return;
  const target = {
    handoverId: handover.id,
    generation: owner.generation,
    sessionFile: owner.sessionFile,
    runtimeId: owner.runtimeId,
  };
  if (!contextHandoverTargets(state, target)) {
    notify(
      "mismatch",
      `${handover.id}:${owner.generation}:${owner.runtimeId}`,
      `Automatic managed handover ${handover.id} will not be committed automatically: its durable intent does not ` +
        `match the current owner of generation ${owner.generation} (session/runtime identity). The registry is ` +
        `unchanged; inspect with subagent_handover status and commit or cancel explicitly.`,
    );
    return;
  }
  // Like pi, the quiescence wait is reported only once the owner acknowledged.
  if (!handover.readyAck) return;
  const quiescence = ownerQuiescence(state);
  if (!quiescence.quiescent) {
    notify(
      "waiting",
      `${handover.id}:${handover.readyAck?.acknowledgedAt}:${quiescence.reason}`,
      `Automatic managed handover ${handover.id}: generation ${handover.fromGeneration} acknowledged its checkpoint; ` +
        `waiting for quiescence before committing (${quiescence.reason}). Nothing is resent or forced.`,
    );
    return;
  }

  const attempt = `${sessionKey(ctx)}:${implementation}:${handover.id}`;
  if (commitAttempts.has(attempt)) return;
  commitAttempts.add(attempt);
  const result = commitPreparedHandover(state, ctx, runtime);
  const text = result.content.map((part) => part.text).join("\n");
  if (result.isError) {
    notify(
      "commit-failed",
      `${handover.id}:${text}`,
      `Automatic managed handover ${handover.id} could not be committed: ${text}\n\nWorkers and the checkpoint are ` +
        `preserved; the old owner is not resurrected and the commit is not retried automatically. Inspect ` +
        `subagent_handover status, then commit, cancel or recover explicitly.`,
      { error: result.details?.error ?? text },
    );
    return;
  }
  notify(
    "committed",
    handover.id,
    `Automatic managed handover ${handover.id} committed after the checkpoint acknowledgement and observed ` +
      `quiescence.\n\n${text}`,
    { generation: handover.toGeneration, taskCall: result.details?.taskCall },
  );
}
