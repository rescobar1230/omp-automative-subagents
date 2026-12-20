/**
 * `subagent_handover` action `status` (plan §5): read-only inspection for the
 * supervisor, and for the exact current owner while its lease is live (pi
 * "exact-owner read-only status"). Ported from pi `index.ts` 4982–5391 and
 * 7233–7614. It never writes the registry or any derived file.
 *
 * Dropped from pi: the old-owner pane cleanup line (omp has no panes).
 */
import {
  CoordinationError,
  readImplementation,
  type ImplementationState,
  type OwnerStatus,
} from "../../core/coordination.ts";
import {
  projectStatus,
  type ImplementationStatus,
  type OwnerExitDiagnosticsProjection,
} from "../../core/projection.ts";
import { readSuccessionRecord } from "../../core/succession.ts";
import { assertSupervisorSessionFile, classifyCaller } from "../caller.ts";
import type { Runtime } from "../extension.ts";
import type { ExtensionContext, ToolResult } from "../host.ts";
import {
  assessImplementation,
  createThrottledLivenessReader,
  formatDuration,
  type AgentLiveness,
} from "../liveness.ts";
import { pendingStopDelivery } from "../stop-message.ts";
import {
  buildContinuation,
  continuationStatusText,
  coordinationErrorResult,
  ownerLaunchText,
  type ContinuationView,
} from "./continuation.ts";
import { readPendingEstablishment, type PendingEstablishment } from "./establish.ts";

/** One throttled worktree reader for every status render in this module. */
const livenessReader = createThrottledLivenessReader();

/** Render the `Liveness:` block for every covered owner and worker. */
export function livenessStatusText(agents: readonly AgentLiveness[], now: number): string {
  if (agents.length === 0) return "Liveness: no running owner or worker.";
  const lines = agents.map((agent) => {
    const { verdict } = agent;
    const stuckAfter = verdict.stuckAfter;
    const stuckSource = stuckAfter.source === "calibrated" ? `calibrated n=${stuckAfter.n}` : stuckAfter.source;
    const tool = agent.tool;
    const toolSuffix = tool
      ? `; tool ${tool.name} running ${formatDuration(now - tool.startedAt)} (budget ` +
        `${tool.budgetMs === null ? "unbounded" : formatDuration(tool.budgetMs)})`
      : "";
    return (
      `- ${agent.role} ${agent.agentId} (${agent.kind}): ${verdict.class}; ` +
      `last side effect ${verdict.lastSideEffect.source} ${formatDuration(now - verdict.lastSideEffect.at)} ago; ` +
      `stuck-after ${formatDuration(stuckAfter.ms)} (${stuckSource})${toolSuffix}`
    );
  });
  return ["Liveness:", ...lines].join("\n");
}

/** Owner lease states with exact durable identity; exited/paused leases have none. */
const LIVE_OWNER_STATUSES: Record<OwnerStatus, boolean> = {
  active: true,
  retiring: true,
  pending_adoption: true,
  paused: false,
  exited: false,
};

function assertMayInspect(ctx: ExtensionContext, state: ImplementationState): void {
  const caller = classifyCaller(ctx, state);
  if (caller === "supervisor") {
    assertSupervisorSessionFile(
      ctx,
      state,
      "This session file does not match the durable supervisor lineage; cross-session inspection is rejected.",
    );
    return;
  }
  if (caller === "current-owner" && state.owner && LIVE_OWNER_STATUSES[state.owner.status]) return;
  throw new CoordinationError(
    "forbidden",
    "action=status is available only to the supervisor and to the exact live owner (matching session file and " +
      "agent id). Foreign, stale, worker, exited, or paused callers are denied.",
    { recoverable: false },
  );
}

/**
 * The succession commit this implementation still owes the claimed supervisor,
 * as one status line. Only a `claimed` attempt owes commits; `closed` means
 * every one was committed or cancelled.
 */
function successionOwedText(state: ImplementationState): string | null {
  if (state.supervisorChain == null) return null;
  const attempt = readSuccessionRecord(state.coordinationDir, state.supervisorChain)?.succession;
  if (attempt?.state !== "claimed") return null;
  const owed = attempt.owed.find((entry) => entry.implementationId === state.implementationId);
  return owed ? `succession commit owed (handover ${owed.handoverId})` : null;
}

/**
 * The exact stop delivery the supervisor still owes, as one line so a
 * line-oriented filter finds the target and the full message together. Absent
 * once any shutdown evidence exists, or when no stop was requested.
 */
function pendingStopDeliveryText(state: ImplementationState): string | null {
  const pending = pendingStopDelivery(state);
  if (!pending) return null;
  return `Pending stop delivery: ${pending.instruction}`;
}

function renderImplementationStatus(
  state: ImplementationState,
  snapshot: ImplementationStatus,
  pendingOwner: PendingEstablishment | null,
  continuation: ContinuationView,
  runtime: Runtime,
): string {
  const pendingStop = pendingStopDeliveryText(state);
  const liveness = livenessStatusText(assessImplementation(state, runtime, livenessReader), runtime.now());
  return [
    handoverStatusText(snapshot, ownerLaunchText(state), pendingOwner, successionOwedText(state)),
    liveness,
    pendingStop ?? "",
    continuationStatusText(continuation),
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * The `status` text without the caller gate, for the succession snapshots.
 * `status()` keeps `assertMayInspect`; the snapshot writer is the extension
 * itself, which supervises every state it snapshots.
 */
export function implementationStatusText(
  state: ImplementationState,
  runtime: Runtime,
  worktree: string | null = null,
): string {
  return renderImplementationStatus(
    state,
    projectStatus(state),
    state.owner
      ? null
      : readPendingEstablishment(state.coordinationDir, state.implementationId, state.generationHighWater),
    buildContinuation(state, worktree),
    runtime,
  );
}

export async function status(
  params: Record<string, unknown>,
  ctx: ExtensionContext,
  runtime: Runtime,
): Promise<ToolResult> {
  try {
    const implementationId = typeof params.implementation === "string" ? params.implementation.trim() : "";
    const state = readImplementation(runtime.coordinationDir, implementationId);
    if (!state) {
      throw new CoordinationError(
        "not-found",
        `No managed implementation "${implementationId}" exists in ${runtime.coordinationDir}.`,
      );
    }
    assertMayInspect(ctx, state);
    const snapshot = projectStatus(state);
    const pendingOwner = state.owner
      ? null
      : readPendingEstablishment(runtime.coordinationDir, state.implementationId, state.generationHighWater);
    const continuation = buildContinuation(state, typeof params.worktree === "string" ? params.worktree : null);
    return {
      content: [{ type: "text", text: renderImplementationStatus(state, snapshot, pendingOwner, continuation, runtime) }],
      details: { status: "ok", ...snapshot, pendingOwner, continuation },
    };
  } catch (error) {
    return coordinationErrorResult(error);
  }
}

/**
 * Render bounded exit evidence for one owner. Every unrecorded field is spelled
 * out as `unknown`: an absent record is missing evidence, never a default
 * explanation.
 */
function formatOwnerExitDiagnostics(diagnostics: OwnerExitDiagnosticsProjection | null): string {
  const unknown = "unknown";
  const text = (value: string | null | undefined) => value ?? unknown;
  const observed = diagnostics ? new Date(diagnostics.observedAt).toISOString() : unknown;
  const expected = diagnostics?.expected === true ? "yes" : diagnostics?.expected === false ? "no" : unknown;
  return [
    `source ${diagnostics?.source ?? unknown}`,
    `observed by ${diagnostics?.observedBy?.length ? diagnostics.observedBy.join(", ") : unknown}`,
    `observed ${observed}`,
    `lifecycle ${text(diagnostics?.lifecycleState)}`,
    `exit code ${diagnostics?.exitCode ?? unknown}`,
    `reason ${text(diagnostics?.reason)}`,
    `expected ${expected}`,
    `signal ${text(diagnostics?.signal)}`,
    `last tool ${text(diagnostics?.lastTool)}`,
    `last run ${text(diagnostics?.lastRunId)}`,
    `message ${text(diagnostics?.message)}`,
  ].join(", ");
}

function handoverStatusText(
  status: ImplementationStatus,
  launch: string,
  pendingOwner: PendingEstablishment | null,
  owed: string | null,
): string {
  const owner = status.owner
    ? `generation ${status.owner.generation}, ${status.owner.status}, session ${status.owner.sessionFile}`
    : pendingOwner
      ? `none (reserved for agent "${pendingOwner.agent}", generation ${pendingOwner.generation})`
      : "none";
  const execution = status.execution;
  const shutdown = execution.shutdown
    ? `; shutdown message ${execution.shutdown.state}${execution.shutdown.error ? ` (${execution.shutdown.error})` : ""}`
    : "";
  // A fenced execution state always carries projected stop provenance.
  const executionText =
    execution.requestedAt !== null
      ? `${execution.state} (requested ${new Date(execution.requestedAt).toISOString()} by ${execution.requestedBySessionId ?? "unknown"}` +
        `${execution.reason ? `; reason: ${execution.reason}` : ""}${shutdown})`
      : `${execution.state}${shutdown}`;
  const workerNames = status.workers.map((worker) => `${worker.name} [${worker.status}]`).join(", ");
  const workers =
    status.workerCount === 0
      ? "none"
      : `${status.workerCount} recorded` +
        (status.workersOmitted > 0 ? `, ${status.workersOmitted} omitted from this bounded list` : "") +
        (workerNames ? `; ${workerNames}` : "");
  const eventSummary = `${status.events.pending} pending, ${status.events.claimed} in-flight, ${status.events.uncertain} uncertain, ${status.events.delivered} delivered`;
  const accounting = execution.shutdownAccounting;
  return [
    `Implementation ${status.implementationId}: handover ${status.phase}${status.handoverId ? ` (${status.handoverId})` : ""}`,
    `Execution: ${executionText}`,
    `Owner: ${owner}`,
    launch,
    status.owner && (status.owner.status === "exited" || status.owner.exitDiagnostics)
      ? `Owner exit: ${formatOwnerExitDiagnostics(status.owner.exitDiagnostics)}`
      : "",
    `Checkpoint: ${status.checkpointPath ?? "none"}`,
    owed ?? "",
    `Workers: ${workers}`,
    `Events: ${eventSummary}`,
    accounting
      ? `Worker accounting: ${accounting.kind}` +
        (accounting.unresolvedCount > 0
          ? ` (${accounting.unresolvedCount} unresolved: ` +
            accounting.unresolved.map((entry) => `${entry.name} [${entry.disposition}]`).join(", ") +
            (accounting.unresolvedOmitted > 0 ? `; ${accounting.unresolvedOmitted} more omitted` : "") +
            ")"
          : " (all workers terminal)") +
        (accounting.dispositionsOmitted > 0 ? `; ${accounting.dispositionsOmitted} disposition refs omitted` : "") +
        `; manifest projection ${accounting.projection.freshness}` +
        ` (file revision ${accounting.projection.fileRevision ?? "none"}, registry revision ${accounting.registryRevision})` +
        (accounting.projection.error ? ` — ${accounting.projection.error}` : "") +
        `: ${accounting.projection.path}`
      : "",
    status.lastError ? `Last error: ${status.lastError.code}: ${status.lastError.message}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}
