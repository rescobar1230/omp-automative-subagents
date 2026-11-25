/**
 * Managed 127k trigger (plan §4.4, brief item 14), ported from pi
 * `startAutomaticContextHandover`.
 *
 * The owner's own session samples `ctx.getContextUsage()` at `turn_end`. When
 * core `evaluateManagedHandoverThreshold` says the live reading is at or above
 * `CONTEXT_HANDOVER_TOKENS`, the owner prepares the handover through core
 * `beginHandover` with the durable `contextTrigger` intent, scoped to its own
 * exact identity (`expectedOwner`), and then steers itself to checkpoint and
 * call `subagent_ready`.
 *
 * Trigger-once is durable: core refuses a second automatic trigger for the same
 * owner generation, so a reload or a later turn never re-prepares or re-sends.
 * Supervisor, worker, retired and unmanaged sessions never trigger.
 */
import { CONTEXT_HANDOVER_TOKENS, evaluateManagedHandoverThreshold, resolveContextSample } from "../../core/context-policy.ts";
import { beginHandover, isExecutionFenced, isTerminalHandoverPhase } from "../../core/coordination.ts";
import { findCallerImplementation } from "../registry.ts";
import type { HookHandler } from "./index.ts";

export const SUBAGENT_HANDOVER_REQUEST = "subagent_handover_request";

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
