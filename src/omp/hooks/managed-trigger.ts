/**
 * Managed 127k trigger (plan §4.4, brief item 14), ported from pi
 * `startAutomaticContextHandover` and `commitAutomaticContextHandover`.
 *
 * Owner half: the owner's own session samples `ctx.getContextUsage()` at
 * `turn_end`. When core `evaluateManagedHandoverThreshold` says the live
 * reading is at or above `runtime.handoverThresholdTokens` (default
 * `CONTEXT_HANDOVER_TOKENS`), the owner prepares the
 * handover through core `beginHandover` with the durable `contextTrigger`
 * intent, scoped to its own exact identity (`expectedOwner`), and then steers
 * itself to checkpoint and call `subagent_ready`.
 *
 * The automatic path is allowlisted by the durable owner lease's `agent` field
 * against `runtime.automaticHandoverAgents` (default
 * `["mp-orchestrator", "mp-ticket-opus", "mp-ticket-sonnet"]`).
 * Both halves read that same durable value, so the owner and the supervisor
 * agree. An owner with no recorded agent fails closed. Owners not on the
 * allowlist never prepare and the poll never commits for them; manual
 * `prepare`/`commit` stays unchanged for every agent.
 *
 * Trigger-once is durable: core refuses a second automatic trigger for the same
 * owner generation, so a reload or a later turn never re-prepares or re-sends.
 * Supervisor, worker, retired and unmanaged sessions never trigger.
 *
 * Supervisor half: a check of the supervisor poller (`supervisor-poll.ts`).
 * For each implementation it supervises, an automatically prepared handover
 * whose durable intent matches the exact current owner (core
 * `contextHandoverTargets`) is committed through D2's `commitPreparedHandover`
 * once `ownerQuiescence` holds. Manual handovers keep the explicit commit step.
 * Every notice goes into the supervisor's own session, deduplicated per
 * session, and a commit is attempted at most once per handover per session.
 */
import { evaluateManagedHandoverThreshold, resolveContextSample } from "../../core/context-policy.ts";
import { resolveSupervisor } from "../../core/succession.ts";
import {
  beginHandover,
  contextHandoverTargets,
  isExecutionFenced,
  isTerminalHandoverPhase,
  type ImplementationState,
} from "../../core/coordination.ts";
import { commitPreparedHandover } from "../actions/commit.ts";
import { ownerQuiescence } from "../quiescence.ts";
import { findCallerImplementation } from "../registry.ts";
import { errorMessage, SUBAGENT_HANDOVER_NOTICE } from "../results.ts";
import { isTicketOwnerAgent, ticketOwnerBriefRequest } from "../ticket-owner-brief.ts";
import type { Runtime } from "../extension.ts";
import { checkpointWritesOpen } from "./fence.ts";
import type { HookHandler } from "./index.ts";
import type { SupervisorCheck } from "./supervisor-poll.ts";

export const SUBAGENT_HANDOVER_REQUEST = "subagent_handover_request";

/**
 * Fail closed: only a known durable owner-lease agent on the configured
 * allowlist takes the automatic path. Both halves call this one predicate.
 */
function isAutomaticHandoverAgent(agent: string | null | undefined, runtime: Runtime): agent is string {
  return typeof agent === "string" && runtime.automaticHandoverAgents.includes(agent);
}

export const managedTriggerTurnEnd: HookHandler<"turn_end"> = (_event, ctx, runtime) => {
  const sessionFile = ctx.sessionManager.getSessionFile();
  if (ctx.agent.kind !== "sub" || !sessionFile) return;
  let found;
  try {
    found = findCallerImplementation(ctx, runtime.coordinationDir);
  } catch (error) {
    console.error(`[omp-automative-subagents] managed trigger: registry unreadable: ${errorMessage(error)}`);
    return;
  }
  if (!found || found.caller !== "current-owner") return;
  const { state } = found;
  const owner = state.owner;
  // Cheap pre-checks mirror pi; core re-checks every one of them under the lock.
  if (!owner || owner.status !== "active" || isExecutionFenced(state)) return;
  // The lease agent is durable and identical in both sessions; a null agent is
  // unknown and therefore not allowlisted (fail closed).
  if (!isAutomaticHandoverAgent(owner.agent, runtime)) return;
  if (state.handover && !isTerminalHandoverPhase(state.handover.phase)) return;
  if (state.contextHandover?.generation === owner.generation) return;

  // omp's ctx carries `model` (omp://extensions.md "Handler context"); host.ts
  // does not declare it, so narrow it structurally (as context.ts does).
  const model = "model" in ctx && ctx.model && typeof ctx.model === "object" ? ctx.model : undefined;
  const reading = resolveContextSample({ getContextUsage: () => ctx.getContextUsage(), model }, runtime.now());
  const decision = evaluateManagedHandoverThreshold({
    reading,
    now: runtime.now(),
    thresholdTokens: runtime.handoverThresholdTokens,
  });
  if (!decision.trigger || decision.tokens == null || !reading) return;

  const tokens = decision.tokens.toLocaleString("en-US");
  const threshold = runtime.handoverThresholdTokens.toLocaleString("en-US");
  let prepared;
  try {
    // D8: the owner acts for the resolved supervisor, not the establishment id
    // copied into the registry. Core re-resolves and refuses a foreign caller.
    const supervisor = resolveSupervisor(state);
    prepared = beginHandover({
      coordinationDir: runtime.coordinationDir,
      implementationId: state.implementationId,
      supervisorSessionId: supervisor.sessionId,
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
    console.error(`[omp-automative-subagents] automatic managed handover did not start: ${errorMessage(error)}`);
    return;
  }

  const handover = prepared.handover;
  if (!handover) return;
  const checkpointDir = checkpointWritesOpen(prepared);
  const writesText = checkpointDir
    ? `(bash writes are refused now; the write and edit tools stay open only for files inside ${checkpointDir} until you call subagent_ready)`
    : "(file writes are refused now)";
  const checkpointClause = isTicketOwnerAgent(owner.agent)
    ? `${ticketOwnerBriefRequest()} Submit it as the checkpoint argument of subagent_ready; it is persisted at ${handover.checkpointPath} ${writesText}.`
    : `Write a concise durable checkpoint (stage, decisions, evidence paths, remaining work, live workers) as the checkpoint argument of subagent_ready; the tool persists it at ${handover.checkpointPath} ${writesText}.`;
  try {
    runtime.sendMessage(
      {
        customType: SUBAGENT_HANDOVER_REQUEST,
        content:
          `HANDOVER PREPARE ${handover.id} · generation ${handover.fromGeneration} → ${handover.toGeneration}.\n\n` +
          `Automatic managed handover: your estimated current context reached ${tokens} tokens ` +
          `(threshold ${threshold}). Stop dispatching, resuming, integrating, or mutating implementation work. ` +
          `${checkpointClause} Acknowledge readiness by calling:\n` +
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
          threshold: runtime.handoverThresholdTokens,
        },
      },
      { deliverAs: "steer", triggerTurn: true },
    );
  } catch (error) {
    // The handover stays prepared and fenced; the request is never resent
    // blindly. `subagent_handover status` shows it; cancel/recover is explicit.
    console.error(`[omp-automative-subagents] checkpoint request for ${handover.id} not delivered: ${errorMessage(error)}`);
  }
};

/**
 * Per-session supervisor memory, keyed by `sessionKey` (supervisor-poll.ts).
 * It survives a reload in the same module instance, so a reload never
 * re-sends a notice or re-attempts a commit that this session already tried.
 */
const lastNotice = new Map<string, string>();
const commitAttempts = new Set<string>();
/**
 * When this module instance loaded. The dedup memory above starts empty in a
 * new process, so a resumed supervisor would otherwise re-announce every
 * handover adopted before it started; those are history, shown by `status`.
 */
const loadedAt = Date.now();

/** Supervisor poller check: advance one supervised implementation's automatic handover. */
export const advanceAutomaticHandover: SupervisorCheck = (state, { ctx, runtime, key }) => {
  const handover = state.handover;
  const intent = state.contextHandover;
  // Only the handover the durable intent names takes the automatic path.
  if (!handover || !intent || intent.handoverId !== handover.id) return;
  // The poll commits only for an allowlisted durable owner agent (the same
  // value the owner half read); a stale intent cannot widen that rule and a
  // null agent fails closed.
  if (!isAutomaticHandoverAgent(state.owner?.agent, runtime)) return;
  const implementation = state.implementationId;
  const notify = (kind: string, signature: string, content: string, details: Record<string, unknown> = {}) => {
    const noticeKey = `${key}:${implementation}:${kind}`;
    if (lastNotice.get(noticeKey) === signature) return;
    lastNotice.set(noticeKey, signature);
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
      console.error(`[omp-automative-subagents] automatic handover notice not delivered: ${errorMessage(error)}`);
    }
  };

  if (handover.phase === "adopted") {
    if ((handover.adoptionAck?.adoptedAt ?? 0) < loadedAt) return;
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
      `${runtime.handoverThresholdTokens.toLocaleString("en-US")}). Generation ${handover.fromGeneration} was asked to save ` +
      `a durable checkpoint at ${handover.checkpointPath}. This session commits generation ${handover.toGeneration} ` +
      `only after that generation-tied subagent_ready acknowledgement, observed quiescence, and zero running workers.`,
    { generation: handover.fromGeneration, tokens: intent.tokens, threshold: runtime.handoverThresholdTokens },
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

  const attempt = `${key}:${implementation}:${handover.id}`;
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
};
