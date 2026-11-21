/**
 * `subagent_handover` action `status` (plan §5): read-only inspection for the
 * supervisor, and for the exact current owner while its lease is live (pi
 * "exact-owner read-only status"). Ported from pi `index.ts` 4982–5391 and
 * 7233–7614. It never writes the registry or any derived file.
 *
 * Dropped from pi: the old-owner pane cleanup line (omp has no panes).
 */
import { resolve } from "node:path";

import {
  CoordinationError,
  readImplementation,
  type ImplementationState,
  type OwnerStatus,
} from "../../core/coordination.ts";
import {
  projectContinuation,
  projectMilestones,
  projectStatus,
  type ContinuationProjection,
  type ImplementationStatus,
  type MilestonesProjection,
  type OwnerExitDiagnosticsProjection,
} from "../../core/projection.ts";
import {
  captureCandidate,
  inspectCandidateSnapshot,
  projectVerification,
  type CandidateSnapshotInspection,
  type VerificationProjection,
} from "../../core/verification.ts";
import { classifyCaller } from "../caller.ts";
import type { Runtime } from "../extension.ts";
import type { ExtensionContext, ToolResult } from "../host.ts";

/** pi's structured action error: `details.code` is the core error code. */
export function coordinationErrorResult(error: unknown): ToolResult {
  const message =
    error instanceof CoordinationError
      ? `${error.message}${error.hint ? `\n\n${error.hint}` : ""}`
      : `Coordination error: ${error instanceof Error ? error.message : String(error)}`;
  return {
    content: [{ type: "text", text: message }],
    details: {
      error: message,
      code: error instanceof CoordinationError ? error.code : "coordination-error",
      recoverable: error instanceof CoordinationError ? error.recoverable : true,
    },
    isError: true,
  };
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
    const actualFile = ctx.sessionManager.getSessionFile();
    if (state.supervisorSessionFile && actualFile && resolve(state.supervisorSessionFile) !== resolve(actualFile)) {
      throw new CoordinationError(
        "forbidden",
        "This session file does not match the durable supervisor lineage; cross-session inspection is rejected.",
        { recoverable: false },
      );
    }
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
    const continuation = buildContinuation(state, typeof params.worktree === "string" ? params.worktree : null);
    return {
      content: [{ type: "text", text: `${handoverStatusText(snapshot)}\n\n${continuationStatusText(continuation)}` }],
      details: { status: "ok", ...snapshot, continuation },
    };
  } catch (error) {
    return coordinationErrorResult(error);
  }
}

/**
 * Compose the continuation view with candidate-bound verification evidence.
 * The base registry projection remains authoritative for routing/ownership; the
 * ledger only adds evidence status. No acceptance is inferred here.
 */
function buildContinuation(
  state: ImplementationState,
  worktreeOverride: string | null,
): ContinuationProjection & { verification: VerificationProjection; milestones: MilestonesProjection } {
  const records = state.verification?.records ?? [];
  const recordedWorktree = records.length > 0 ? records[records.length - 1].candidate.worktree : null;
  const worktree = worktreeOverride?.trim() || recordedWorktree;
  const currentCandidate = worktree ? captureCandidate({ worktree }).snapshot : null;
  const inspectionCache = new Map<string, CandidateSnapshotInspection>();
  const verification = projectVerification(state.verification, {
    currentCandidate,
    validateSnapshot(record) {
      if (!record.snapshot) return { ok: false, reason: "no durable snapshot reference was recorded" };
      let inspected = inspectionCache.get(record.snapshot.identity);
      if (!inspected) {
        inspected = inspectCandidateSnapshot({
          coordinationDir: state.coordinationDir,
          implementationId: state.implementationId,
          candidateIdentity: record.snapshot.identity,
        });
        inspectionCache.set(record.snapshot.identity, inspected);
      }
      return inspected.ok ? { ok: true } : { ok: false, reason: inspected.reason };
    },
  });
  return {
    ...projectContinuation(state),
    verification,
    milestones: projectMilestones(state, verification),
  };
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

function handoverStatusText(status: ImplementationStatus): string {
  const owner = status.owner
    ? `generation ${status.owner.generation}, ${status.owner.status}, session ${status.owner.sessionFile}`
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
    status.owner && (status.owner.status === "exited" || status.owner.exitDiagnostics)
      ? `Owner exit: ${formatOwnerExitDiagnostics(status.owner.exitDiagnostics)}`
      : "",
    `Checkpoint: ${status.checkpointPath ?? "none"}`,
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

function verificationStatusText(verification: VerificationProjection): string {
  const candidate = verification.currentCandidate;
  const candidateText = candidate
    ? `candidate ${candidate.identity ?? "unknown"} (${candidate.state}${candidate.exact ? "" : ", NOT EXACT"}` +
      `${candidate.sensitivePathsDetected ? `, ${candidate.sensitivePathsDetected} sensitive path(s) detected (never read)` : ""})`
    : "no candidate worktree recorded";
  const latestCheck = verification.records.find((record) => record.id === verification.checks.latestApplicableId) ?? null;
  const categoryDetail = (entry: VerificationProjection["checks"]) =>
    entry.status === "missing" ? "" : ` (${entry.applicable} applicable, ${entry.stale} stale, ${entry.unverified} unverified)`;
  // Fixture/infrastructure failures are inconclusive: neither a pass nor
  // behavioural red evidence.
  const checksInconclusive = verification.checks.inconclusive;
  const category = (label: string, entry: VerificationProjection["checks"]) =>
    `${label} ${entry.status}` +
    categoryDetail(entry) +
    (entry.passing === true ? " PASSING" : entry.passing === false ? " NOT PASSING" : "") +
    (label === "Checks" && checksInconclusive ? ` INCONCLUSIVE (${latestCheck?.classification})` : "");
  // Acceptance is a supervisor claim, not a check verdict.
  const acceptanceText =
    `Acceptance ${verification.acceptance.status === "applicable" ? "recorded" : verification.acceptance.status}` +
    categoryDetail(verification.acceptance);
  const acceptance =
    verification.acceptance.status === "applicable"
      ? "acceptance recorded for this candidate (supervisor-only; the milestones view decides whether it is established)"
      : "acceptance not established (supervisor-only" +
        (verification.acceptance.status === "stale" ? "; the recorded acceptance is stale" : "") +
        ")";
  return (
    `Verification (candidate-bound evidence, never acceptance): ${candidateText}; binding ${verification.candidateBinding}. ` +
    `${category("Checks", verification.checks)}; ${category("Standards", verification.reviews.standards)}; ` +
    `${category("Spec", verification.reviews.spec)}; ${category("Claims", verification.claims)}; ` +
    `${acceptanceText}. ` +
    `Records ${verification.ledger.records}` +
    (verification.ledger.omitted ? ` (${verification.ledger.omitted} older omitted)` : "") +
    `; ${acceptance}.`
  );
}

/** `blocked` is surfaced in the text, so a supervisor reading status cannot miss it. */
function milestonesStatusText(milestones: MilestonesProjection): string {
  const yesNo = (value: boolean) => (value ? "yes" : "no");
  const integrated = milestones.integrated;
  return (
    `Milestones (derived from registry mandate/execution state plus candidate-bound verification; owner lifecycle never sets a milestone): ` +
    `authorized: ${yesNo(milestones.authorized.established)} (${milestones.authorized.detail}); ` +
    `in progress: ${yesNo(milestones.inProgress.established)} (${milestones.inProgress.detail}); ` +
    `candidate: ${yesNo(milestones.candidate.established)} (${milestones.candidate.detail}); ` +
    `checks: ${milestones.checks.established ? "yes" : milestones.checks.inconclusive ? "inconclusive" : "no"} ` +
    `(${milestones.checks.detail}); ` +
    `reviewed: standards ${yesNo(milestones.reviewed.standards.established)} (${milestones.reviewed.standards.detail}), ` +
    `spec ${yesNo(milestones.reviewed.spec.established)} (${milestones.reviewed.spec.detail}); ` +
    `integrated: ${yesNo(integrated.established)} (supervisor-supplied, unverified` +
    `${integrated.refs.length ? `: ${integrated.refs.join(", ")}` : ""}` +
    `${integrated.omitted ? `; ${integrated.omitted} omitted from this bounded view` : ""}); ` +
    `accepted: ${milestones.accepted.established ? "established" : "NOT established"} — ${milestones.accepted.detail}.\n` +
    `Outcomes: blocked: ${milestones.outcomes.blocked.reported ? "YES" : "no"} — ${milestones.outcomes.blocked.detail}; ` +
    `stopped: ${yesNo(milestones.outcomes.stopped.reported)} — ${milestones.outcomes.stopped.detail}; ` +
    `superseded: ${yesNo(milestones.outcomes.superseded.reported)} — ${milestones.outcomes.superseded.detail}.`
  );
}

function continuationStatusText(
  view: ContinuationProjection & { verification: VerificationProjection; milestones: MilestonesProjection },
): string {
  const iso = (value: number | null) => (value == null ? "unknown" : new Date(value).toISOString());
  const stop = view.execution.stop
    ? `; stop requested ${iso(view.execution.stop.requestedAt)} by ${view.execution.stop.supervisorSessionId}` +
      (view.execution.stop.reason ? ` (${view.execution.stop.reason})` : "")
    : "";
  const restartHistory = view.execution.restartHistory;
  const latestRestart = restartHistory.items[restartHistory.items.length - 1];
  const restartText =
    restartHistory.count === 0 || !latestRestart
      ? "Restart history: none recorded"
      : `Restart history: ${restartHistory.count} authorization(s)` +
        (restartHistory.omitted ? ` (${restartHistory.omitted} older omitted from this bounded view)` : "") +
        `; latest ${iso(latestRestart.at)} by ${latestRestart.supervisorSessionId} for renewed mandate revision ` +
        `${latestRestart.mandateRevision} (digest ${latestRestart.mandateDigest.slice(0, 12)}); prior stop requested ` +
        `${iso(latestRestart.priorStop.requestedAt)} by ${latestRestart.priorStop.supervisorSessionId}` +
        (latestRestart.priorStop.reason ? ` (${latestRestart.priorStop.reason})` : "") +
        `; prior shutdown ` +
        (latestRestart.priorShutdown
          ? `${latestRestart.priorShutdown.state} at ${iso(latestRestart.priorShutdown.at)}` +
            (latestRestart.priorShutdown.targetSessionFile ? ` to ${latestRestart.priorShutdown.targetSessionFile}` : "") +
            (latestRestart.priorShutdown.error ? ` (${latestRestart.priorShutdown.error})` : "")
          : "none recorded") +
        `; prior worker accounting ` +
        (latestRestart.priorAccounting
          ? `${latestRestart.priorAccounting.kind} (${latestRestart.priorAccounting.workerCount} worker(s), ` +
            `${latestRestart.priorAccounting.unresolvedCount}` +
            `${latestRestart.priorAccounting.unresolvedOmitted ? ` + ${latestRestart.priorAccounting.unresolvedOmitted} omitted` : ""} unresolved` +
            (latestRestart.priorAccounting.unresolved.length
              ? `: ${latestRestart.priorAccounting.unresolved
                  .slice(0, 5)
                  .map((run) => `${run.workerId} [${run.disposition}/${run.deliveryState ?? "no send"}]`)
                  .join(", ")}`
              : "") +
            `; archived stop evidence: ${latestRestart.priorAccounting.evidence.candidates.integrated.length} integrated, ` +
            `${latestRestart.priorAccounting.evidence.candidates.unintegrated.length} unintegrated candidate(s), ` +
            `${latestRestart.priorAccounting.evidence.dirtyWorktrees.length} dirty worktree(s), ` +
            `${latestRestart.priorAccounting.evidence.checkGaps.length} check gap(s), ` +
            `${latestRestart.priorAccounting.evidence.reviewGaps.length} review gap(s)` +
            `${latestRestart.priorAccounting.evidence.omitted ? `; ${latestRestart.priorAccounting.evidence.omitted} reference(s) omitted from this bounded view` : ""}` +
            ")"
          : "none recorded");
  const checkpoint =
    view.checkpoint.state === "no-checkpoint"
      ? "none recorded"
      : `${view.checkpoint.state} generation ${view.checkpoint.generation ?? "unknown"}` +
        `${view.checkpoint.handoverId ? ` (${view.checkpoint.handoverId})` : ""}` +
        `${view.checkpoint.path ? ` at ${view.checkpoint.path}` : ""}` +
        `${view.checkpoint.acknowledgedAt ? `; acknowledged ${iso(view.checkpoint.acknowledgedAt)}` : ""}` +
        `${view.checkpoint.bytes != null ? `; ${view.checkpoint.bytes} bytes` : ""}` +
        `${view.checkpoint.truncated ? " (sample truncated)" : ""}` +
        `${view.checkpoint.error ? ` — ${view.checkpoint.error}` : ""}`;
  const checkpointRelation =
    view.checkpoint.stopRelation === "stop-newer"
      ? `STALE/CONFLICTING: ${view.checkpoint.conflict}`
      : view.checkpoint.stopRelation === "checkpoint-newer"
        ? "newer than stop intent, but narrative cannot authorize continuation"
        : view.checkpoint.stopRelation === "no-stop"
          ? "no stop evidence"
          : "relation unknown";
  const narrativeSample = view.checkpoint.sample
    ? ` Narrative sample: ${view.checkpoint.sample.replace(/\s+/g, " ").slice(0, 300)}`
    : "";
  const candidates = view.candidateEvidence.available
    ? `candidate evidence present (${view.candidateEvidence.candidates.integrated.length} integrated, ` +
      `${view.candidateEvidence.candidates.unintegrated.length} unintegrated; supervisor-supplied, unverified)`
    : view.candidateEvidence.accountingRecorded
      ? "shutdown accounting recorded; no candidate records (unknown, not verified clean)"
      : "none recorded (absence is unknown, not verified clean)";
  const mandateBaseline = view.mandate.baseline;
  // Every baseline list is bounded, so the omitted counts are rendered too.
  const baselineOmissions = mandateBaseline
    ? [
        mandateBaseline.contractsOmitted > 0 ? `${mandateBaseline.contractsOmitted} contract(s)` : "",
        mandateBaseline.assignmentsOmitted > 0 ? `${mandateBaseline.assignmentsOmitted} assignment(s)` : "",
        mandateBaseline.listOmissions.frontierContractIds > 0
          ? `${mandateBaseline.listOmissions.frontierContractIds} frontier contract id(s)`
          : "",
        mandateBaseline.listOmissions.decisions > 0 ? `${mandateBaseline.listOmissions.decisions} decision ref(s)` : "",
        mandateBaseline.listOmissions.unresolvedChoices > 0
          ? `${mandateBaseline.listOmissions.unresolvedChoices} unresolved choice(s)`
          : "",
        mandateBaseline.listOmissions.carriedForwardChoices > 0
          ? `${mandateBaseline.listOmissions.carriedForwardChoices} carried-forward choice(s)`
          : "",
        mandateBaseline.listOmissions.integrated > 0 ? `${mandateBaseline.listOmissions.integrated} integrated ref(s)` : "",
        mandateBaseline.listOmissions.candidates > 0 ? `${mandateBaseline.listOmissions.candidates} candidate(s)` : "",
        mandateBaseline.listOmissions.nextActions > 0 ? `${mandateBaseline.listOmissions.nextActions} next action(s)` : "",
        mandateBaseline.listOmissions.exclusions > 0 ? `${mandateBaseline.listOmissions.exclusions} exclusion(s)` : "",
      ].filter(Boolean)
    : [];
  const baselineOmissionText = baselineOmissions.length
    ? ` Omitted from this bounded view: ${baselineOmissions.join(", ")}.`
    : "";
  const mandateSummary = mandateBaseline
    ? `baseline revision ${mandateBaseline.revision} (digest ${mandateBaseline.digest.slice(0, 12)}, set ${iso(mandateBaseline.setAt)}); ` +
      `brief: ${mandateBaseline.briefRef || "(missing)"}; frontier: ${mandateBaseline.frontierRef || "(missing)"}; ` +
      `contracts: ${mandateBaseline.contracts.map((entry) => `${entry.id}@${entry.revision}`).join(", ") || "(none)"}; ` +
      `unresolved choices: ${mandateBaseline.unresolvedChoices.join(", ") || "none recorded"}; ` +
      `carried forward choices: ${mandateBaseline.carriedForwardChoices.join(", ") || "none recorded"} ` +
      `(omitted from a later revision without a recorded decision; only an exact decisions entry clears them); ` +
      `exclusions: ${mandateBaseline.exclusions.join(", ") || "none recorded"}.${baselineOmissionText}`
    : "no baseline recorded (supervisor must record one before dispatch)";
  const mandateReconciliation = view.mandate.reconciliation
    ? `reconciled by generation ${view.mandate.reconciliation.generation} for baseline revision ` +
      `${view.mandate.reconciliation.baselineRevision} at ${iso(view.mandate.reconciliation.reconciledAt)}`
    : "not reconciled by this owner";
  const mandateCoverage =
    view.mandate.gate.assignmentCoverage === "changed"
      ? `; assignment coverage: changed (not in the reconciled run set: ${
          view.mandate.gate.uncoveredRunningWorkers.map((entry) => `${entry.workerId}@${entry.runId}`).join(", ") ||
          "none listed"
        }); the next adoption must re-reconcile every retained run`
      : `; assignment coverage: ${view.mandate.gate.assignmentCoverage}`;
  // The structured gate is stop-agnostic; status never presents it as
  // effective authority.
  const mandateGateResult = view.mandate.gate.applies ? (view.mandate.gate.dispatchAllowed ? "yes" : "no") : "not applicable";
  const effectiveDispatch = view.approval.dispatchAuthorized ? "yes" : "no";
  const mandateReasons = view.mandate.gate.reasons.length ? ` Reasons: ${view.mandate.gate.reasons.join(" ")}` : "";
  const mandateOmissions = [
    view.mandate.gate.conflictsOmitted > 0 ? `${view.mandate.gate.conflictsOmitted} conflict(s)` : "",
    view.mandate.gate.unassignedRunningWorkerIdsOmitted > 0
      ? `${view.mandate.gate.unassignedRunningWorkerIdsOmitted} unassigned worker id(s)`
      : "",
    view.mandate.reconciliation && view.mandate.reconciliation.workerRunsOmitted > 0
      ? `${view.mandate.reconciliation.workerRunsOmitted} covered run(s)`
      : "",
    view.mandate.gate.uncoveredRunningWorkersOmitted > 0
      ? `${view.mandate.gate.uncoveredRunningWorkersOmitted} uncovered run(s)`
      : "",
  ].filter(Boolean);
  const mandateOmissionText = mandateOmissions.length
    ? ` Omitted from this bounded view: ${mandateOmissions.join(", ")}.`
    : "";
  return [
    `Continuation view: registry revision ${view.freshness.registryRevision}, updated ${iso(view.freshness.registryUpdatedAt)}, ` +
      `retained-event max createdAt ${iso(view.freshness.retainedEventMaxCreatedAt)} ` +
      `(not a monotonic watermark; registry revision is authoritative); snapshot ${view.freshness.snapshot}, atomic: no, ` +
      `concurrent change: ${view.freshness.concurrentChange}` +
      (view.freshness.recheck.error ? ` (recheck error: ${view.freshness.recheck.error})` : ""),
    `Execution: ${view.execution.state}${stop}; fenced: ${view.execution.fenced ? "yes" : "no"}`,
    restartText,
    `Mandate (supervisor scope, not inferred approval): ${mandateSummary}`,
    `Mandate gate: ${view.mandate.gate.status}; applies: ${view.mandate.gate.applies ? "yes" : "no"}; ` +
      `mandate gate permits work: ${mandateGateResult}; effective dispatch authorized: ${effectiveDispatch}; ` +
      `${mandateReconciliation}${mandateCoverage}.${mandateReasons}${mandateOmissionText}`,
    view.ownership
      ? `Owner: generation ${view.ownership.generation}, recorded status ${view.ownership.status} ` +
        `(${view.ownership.sessionFile}); recorded status is not process liveness`
      : "Owner: none recorded",
    `Checkpoint (narrative only): ${checkpoint}; ${checkpointRelation}.${narrativeSample}`,
    `Workers (recorded inventory, not liveness proof): ${view.workers.count}` +
      `${view.workers.omitted ? ` (${view.workers.omitted} omitted from this bounded view)` : ""}`,
    `Events: ${view.events.pending} pending, ${view.events.claimed} claimed, ${view.events.uncertain} uncertain, ` +
      `${view.events.delivered} delivered; oldest pending ${iso(view.events.oldestPendingAt)}`,
    view.shutdown
      ? `Shutdown accounting: ${view.shutdown.kind}` +
        (view.shutdown.unresolvedCount
          ? ` (${view.shutdown.unresolvedCount} unresolved: ${view.shutdown.unresolved
              .slice(0, 5)
              .map((entry) => `${entry.name} [${entry.disposition}]`)
              .join(", ")}${view.shutdown.unresolvedCount > 5 ? `; ${view.shutdown.unresolvedCount - 5} more omitted` : ""})`
          : " (all recorded workers terminal)") +
        (view.shutdown.identitiesTruncated ? "; display identities clipped" : "") +
        `; manifest projection ${view.shutdown.projection.freshness}` +
        (view.shutdown.projection.error ? ` — ${view.shutdown.projection.error}` : "")
      : view.execution.supersededShutdownManifest
        ? `Shutdown accounting: none current; the derived manifest at ${view.execution.supersededShutdownManifest.path} ` +
          `is superseded by restart authorization ${view.execution.supersededShutdownManifest.authorizationId} ` +
          `(${iso(view.execution.supersededShutdownManifest.restartAt)}) and describes the stop requested ` +
          `${iso(view.execution.supersededShutdownManifest.stopRequestedAt)}. It is preserved stop history, ` +
          `not current state (file ${view.execution.supersededShutdownManifest.filePresent ? "present" : "absent"}).`
        : "Shutdown accounting: none recorded",
    `Approval authority: ${view.approval.authority}; effective dispatch authorized: ${effectiveDispatch}` +
      (view.approval.requiresFreshAuthorization ? "; fresh authorization required while fenced" : ""),
    `Candidate evidence: ${candidates}`,
    verificationStatusText(view.verification),
    milestonesStatusText(view.milestones),
  ]
    .filter(Boolean)
    .join("\n");
}
