/**
 * Shared result and continuation rendering for `subagent_handover` actions
 * (`status`, `mandate`, `reconcile`, `record`, and the wave 2 actions).
 * Ported from pi `index.ts` 5097–5391 at 747e11b.
 */
import {
  CoordinationError,
  reconcileInstruction,
  type ImplementationState,
  type OwnerLease,
} from "../../core/coordination.ts";
import {
  projectContinuation,
  projectMilestones,
  type ContinuationProjection,
  type MilestonesProjection,
} from "../../core/projection.ts";
import {
  captureCandidate,
  computePatchId,
  inspectCandidateSnapshot,
  projectVerification,
  type CandidateSnapshotInspection,
  type VerificationProjection,
} from "../../core/verification.ts";
import type { ToolResult } from "../host.ts";
import { errorMessage } from "../results.ts";

/** pi `coordinationErrorResult`, plus omp's `isError`. */
export function coordinationErrorResult(error: unknown): ToolResult {
  const message =
    error instanceof CoordinationError
      ? `${error.message}${error.hint ? `\n\n${error.hint}` : ""}`
      : `Coordination error: ${errorMessage(error)}`;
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

/** Text for each unresolved launch state; `sent` (adopted) has none. */
const LAUNCH_STATE_TEXT: Partial<Record<OwnerLease["launchState"], string>> = {
  pending: "pending (committed, not yet spawned; issue the commit's task call once)",
  sending: "sending (crossed the spawn boundary, not yet adopted; outcome unknown, never resent)",
  uncertain: "uncertain (not yet adopted; outcome unknown, never resent)",
};

/**
 * The fresh owner's launch state while it is pending or unresolved and not yet
 * adopted (decisions.md "2026-11-26 — X2 findings F1, F2", F2); empty otherwise.
 * Core's projections do not carry `launchState`, so it is read from the lease.
 */
export function ownerLaunchText(state: ImplementationState): string {
  const owner = state.owner;
  if (!owner || owner.status !== "pending_adoption") return "";
  const text = LAUNCH_STATE_TEXT[owner.launchState];
  return text ? `Fresh-owner launch (generation ${owner.generation}): ${text}` : "";
}

export type ContinuationView = ContinuationProjection & {
  verification: VerificationProjection;
  milestones: MilestonesProjection;
};

/** pi `buildContinuation`: continuation plus the candidate-bound ledger and milestones. */
export function buildContinuation(state: ImplementationState, worktreeOverride?: unknown): ContinuationView {
  const records = state.verification?.records ?? [];
  const recordedWorktree = records.length > 0 ? records[records.length - 1].candidate.worktree : null;
  const worktree = (typeof worktreeOverride === "string" ? worktreeOverride.trim() : "") || recordedWorktree;
  const currentCandidate = worktree ? captureCandidate({ worktree }).snapshot : null;
  const inspectionCache = new Map<string, CandidateSnapshotInspection>();
  const patchIdCache = new Map<string, string | null>();
  const currentIsCleanExact =
    currentCandidate?.exact === true && currentCandidate.identity != null && currentCandidate.dirty === false;
  const verification = projectVerification(state.verification, {
    currentCandidate,
    currentPatchId: (base) => {
      if (!currentIsCleanExact || !worktree) return null;
      if (!patchIdCache.has(base)) {
        const computed = computePatchId(worktree, base);
        patchIdCache.set(base, computed.ok ? computed.patchId : null);
      }
      return patchIdCache.get(base) ?? null;
    },
    validateSnapshot: (record) => {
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
  return { ...projectContinuation(state), verification, milestones: projectMilestones(state, verification) };
}

export function verificationStatusText(verification: VerificationProjection): string {
  const candidate = verification.currentCandidate;
  const candidateText = candidate
    ? `candidate ${candidate.identity ?? "unknown"} (${candidate.state}${candidate.exact ? "" : ", NOT EXACT"}` +
      `${candidate.sensitivePathsDetected ? `, ${candidate.sensitivePathsDetected} sensitive path(s) detected (never read)` : ""})`
    : "no candidate worktree recorded";
  const latestCheck = verification.records.find((record) => record.id === verification.checks.latestApplicableId) ?? null;
  const categoryDetail = (entry: VerificationProjection["checks"]) =>
    entry.status === "missing"
      ? ""
      : ` (${entry.applicable} applicable, ${entry.stale} stale, ${entry.unverified} unverified)`;
  // Fixture/infrastructure failures are inconclusive: neither a pass nor
  // behavioural red, and never blocking evidence.
  const latestApplicableIsCarried = (entry: VerificationProjection["checks"]) =>
    verification.records.find((record) => record.id === entry.latestApplicableId)?.carried === true;
  const category = (label: string, entry: VerificationProjection["checks"]) =>
    `${label} ${entry.status}` +
    (entry.status === "applicable" && latestApplicableIsCarried(entry) ? " (patch-id carried)" : "") +
    categoryDetail(entry) +
    (entry.passing === true ? " PASSING" : entry.passing === false ? " NOT PASSING" : "") +
    (label === "Checks" && verification.checks.inconclusive ? ` INCONCLUSIVE (${latestCheck?.classification})` : "");
  // Acceptance is a supervisor claim, not a check verdict; the milestone line
  // decides whether it is established.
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
    `${acceptanceText}; ${category("Completion", verification.completion)}. ` +
    `Records ${verification.ledger.records}` +
    (verification.ledger.omitted ? ` (${verification.ledger.omitted} older omitted)` : "") +
    `; ${acceptance}.`
  );
}

/** `blocked` is in the text, not only in details, so a supervisor cannot miss it. */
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

export function continuationStatusText(view: ContinuationView): string {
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
  const collapsedSample = view.checkpoint.sample?.replace(/\s+/g, " ");
  const narrativeSample = collapsedSample
    ? ` Narrative sample: ${
        collapsedSample.length <= 300
          ? collapsedSample
          : `${collapsedSample.slice(0, 300)}… (cut at 300 of ${collapsedSample.length} characters` +
            `${view.checkpoint.path ? `; full checkpoint at ${view.checkpoint.path}` : ""})`
      }`
    : "";
  const candidates = view.candidateEvidence.available
    ? `candidate evidence present (${view.candidateEvidence.candidates.integrated.length} integrated, ` +
      `${view.candidateEvidence.candidates.unintegrated.length} unintegrated; supervisor-supplied, unverified)`
    : view.candidateEvidence.accountingRecorded
      ? "shutdown accounting recorded; no candidate records (unknown, not verified clean)"
      : "none recorded (absence is unknown, not verified clean)";
  const mandateBaseline = view.mandate.baseline;
  // Every baseline list is bounded, so the counts are rendered too: a truncated
  // contract/choice/exclusion list is not the approved scope.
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
    ? `baseline revision ${mandateBaseline.revision} (digest ${mandateBaseline.digest}, set ${iso(mandateBaseline.setAt)}); ` +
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
  // The structured gate is stop-agnostic. Never present that local result as
  // effective authority: stop/handover can still fence work, and legacy
  // no-mandate authority is not approval.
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
  // An unreconciled or stale gate with nothing for the supervisor to repair
  // first: name the exact call the owner runs, verbatim, with the full digest.
  const gate = view.mandate.gate;
  const reconcilable =
    mandateBaseline &&
    view.ownership?.status === "active" &&
    (gate.status === "unreconciled" || gate.status === "stale-reconciliation") &&
    gate.conflicts.length === 0 &&
    gate.unassignedRunningWorkerIds.length === 0;
  const reconcileText = reconcilable
    ? `To reconcile, the exact current owner must ` +
      `${reconcileInstruction(view.implementationId, mandateBaseline.revision, mandateBaseline.digest)}.`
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
    reconcileText,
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

