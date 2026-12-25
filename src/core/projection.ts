/**
 * Read-only status and continuation projections for a managed implementation.
 *
 * This module owns the bounded, display-oriented views a supervisor or the
 * exact current owner may inspect: the registered-tool status projection with
 * its bounded shutdown accounting, the reconciled continuation view, the pure
 * helpers that clip/bound those views, and the bounded evidence inspection
 * (checkpoint sample, derived-manifest freshness).
 *
 * It is deliberately dependent on `coordination.ts`, never the reverse:
 * transactions, locking, mutation, authority, and fencing stay there, and the
 * registry remains the sole authority for every value shown here. Inspection
 * only reads; it never enrolls monitoring, writes pointers, reconciles state,
 * dispatches work, or replays events.
 */
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { resolve, sep } from "node:path";
import {
  buildShutdownManifest,
  canDispatch,
  coordinationPaths,
  evaluateMandate,
  inspectShutdownProjection,
  isExecutionFenced,
  nodeCoordinationIo,
  readImplementation,
  type CoordinationIo,
  type EventState,
  type ExecutionRestartAccounting,
  type ExecutionRestartWorkerDisposition,
  type ExecutionState,
  type HandoverPhase,
  type ImplementationState,
  type MandateAssignmentCoverage,
  type MandateDispatchEvaluation,
  type MandateGateStatus,
  type MandateWorkerRun,
  type OwnerExitDiagnostics,
  type OwnerStatus,
  type PaneCleanupStatus,
  type PendingEvent,
  type ReadyAck,
  type ShutdownCandidateRef,
  type ShutdownDirtyWorktreeRef,
  type ShutdownEvidence,
  type ShutdownProjectionInspection,
  type StopRecord,
  type StopShutdownRecord,
  type StopShutdownState,
  type WorkerDisposition,
  type WorkerStatus,
} from "./coordination.ts";
// Type-only and one-way: projection consumes the verification evidence
// projection, verification never imports projection (no cycle).
import type {
  EvidenceCategory,
  EvidenceStatus,
  ProjectedVerificationRecord,
  ReviewKind,
  ReviewResult,
  VerificationClassification,
  VerificationKind,
  VerificationProjection,
  VerificationResult,
} from "./verification.ts";

// ── Constants ────────────────────────────────────────────────────────────────

// Continuation inspection is deliberately bounded independently of the
// registry's own (larger) durable limits: a fresh context receives a summary,
// not an unbounded inventory or transcript.
const MAX_CONTINUATION_WORKERS = 50;
const MAX_CONTINUATION_RECENT_EVENTS = 5;
const MAX_CONTINUATION_TEXT_CHARS = 400;
const MAX_CONTINUATION_REFS = 10;
const MAX_CONTINUATION_SHUTDOWN_ITEMS = 20;
const MAX_CONTINUATION_LIMITATIONS = 8;
const MAX_CONTINUATION_MANDATE_REFS = 10;
const MAX_CONTINUATION_RESTARTS = 4;
const MAX_CHECKPOINT_SAMPLE_BYTES = 4_096;
const MAX_CHECKPOINT_FILE_BYTES = 1_048_576;

// Archived restart evidence is derived from the durable coordination shapes;
// only display strings are clipped. A field added to the durable record is
// therefore visible here without a second declaration to drift from.
type ClippedRestartDisposition = Omit<
  ExecutionRestartWorkerDisposition,
  "workerId" | "runId" | "name" | "deliveryError" | "terminalResultEventId"
> & {
  workerId: string;
  runId: string;
  name: string;
  deliveryError: string | null;
  terminalResultEventId: string | null;
};

type ClippedRestartAccounting = Omit<ExecutionRestartAccounting, "dispositions" | "evidence"> & {
  dispositions: ClippedRestartDisposition[];
  dispositionsOmitted: number;
  unresolved: Array<
    Pick<
      ClippedRestartDisposition,
      "workerId" | "runId" | "name" | "disposition" | "deliveryState" | "deliveryError"
    >
  >;
  unresolvedCount: number;
  unresolvedOmitted: number;
  evidence: {
    candidates: {
      integrated: Array<ShutdownCandidateRef["ref"]>;
      unintegrated: Array<ShutdownCandidateRef["ref"]>;
      omitted: number;
    };
    dirtyWorktrees: Array<ShutdownDirtyWorktreeRef["path"]>;
    checkGaps: ShutdownEvidence["checkGaps"];
    reviewGaps: ShutdownEvidence["reviewGaps"];
    omitted: number;
  };
};

type ClippedRestartShutdown = Pick<StopShutdownRecord, "state" | "at"> & {
  targetSessionFile: string | null;
  error: string | null;
};

type ClippedRestartStop = Pick<StopRecord, "requestedAt" | "mandateRevisionAtStop"> & {
  supervisorSessionId: string;
  supervisorSessionFile: string | null;
  reason: string | null;
};

// ── Bounded status projection ────────────────────────────────────────────────

interface BoundedShutdownAccounting {
  kind: "final" | "incomplete";
  manifestPath: string;
  registryRevision: number;
  unresolvedCount: number;
  unresolved: Array<{ workerId: string; runId: string; name: string; disposition: WorkerDisposition }>;
  unresolvedOmitted: number;
  dispositions: Array<{
    workerId: string;
    runId: string;
    name: string;
    disposition: WorkerDisposition;
    deliveryState: StopShutdownState | null;
    terminalAt: number | null;
  }>;
  dispositionsOmitted: number;
  /** Display-only: exact identities remain in the registry. */
  identitiesTruncated: boolean;
  projection: ShutdownProjectionInspection;
}

/**
 * Single bounded display projection shared by `projectStatus` and the
 * continuation view so the two cannot drift. The registry remains authoritative;
 * worker identities here are display-only and may be clipped.
 */
function boundedShutdownAccounting(
  state: ImplementationState,
  projection: ShutdownProjectionInspection | null = null,
): BoundedShutdownAccounting | null {
  const manifest = buildShutdownManifest(state);
  if (!manifest) return null;
  const clip = (value: string) => clipContinuationText(value) ?? "";
  let identitiesTruncated = false;
  const identity = (value: string) => {
    const clipped = clip(value);
    if (clipped !== value) identitiesTruncated = true;
    return clipped;
  };
  const unresolved = manifest.unresolvedWorkerIds
    .slice(0, MAX_CONTINUATION_SHUTDOWN_ITEMS)
    .map((entry) => ({
      workerId: identity(entry.workerId),
      runId: identity(entry.runId),
      name: identity(entry.name),
      disposition: entry.disposition,
    }));
  const dispositions = manifest.workerDispositions
    .slice(-MAX_CONTINUATION_SHUTDOWN_ITEMS)
    .map((entry) => ({
      workerId: identity(entry.workerId),
      runId: identity(entry.runId),
      name: identity(entry.name),
      disposition: entry.disposition,
      deliveryState: entry.delivery?.state ?? null,
      terminalAt: entry.terminal?.at ?? null,
    }));
  const rawProjection = projection ?? inspectShutdownProjection(state);
  return {
    kind: manifest.kind,
    manifestPath:
      clip(coordinationPaths(state.coordinationDir, state.implementationId).shutdownManifestPath),
    registryRevision: manifest.derivedFrom.registryRevision,
    unresolvedCount: manifest.unresolvedWorkerIds.length,
    unresolved,
    unresolvedOmitted: Math.max(0, manifest.unresolvedWorkerIds.length - unresolved.length),
    dispositions,
    dispositionsOmitted: Math.max(0, manifest.workerDispositions.length - dispositions.length),
    identitiesTruncated,
    projection: {
      ...rawProjection,
      path: clip(rawProjection.path),
      error: clipContinuationText(rawProjection.error),
    },
  };
}

export type OwnerExitDiagnosticsProjection = {
  source: OwnerExitDiagnostics["source"];
  /** Every observer that contributed to this one exit record (bounded). */
  observedBy: OwnerExitDiagnostics["observedBy"];
  observedAt: number;
  lifecycleState: OwnerStatus | null;
  exitCode: number | null;
  signal: string | null;
  reason: OwnerExitDiagnostics["reason"];
  expected: boolean | null;
  lastRunId: string | null;
  lastTool: string | null;
  message: string | null;
  /** Reporting-only: no field here authorizes dispatch, restart, or replacement. */
  reportingOnly: true;
};

/**
 * Project the durable exit record without inventing anything. An absent record
 * stays `null` so every caller can render it as unknown instead of reading a
 * fabricated cause.
 */
function projectOwnerExitDiagnostics(
  diagnostics: OwnerExitDiagnostics | undefined,
): OwnerExitDiagnosticsProjection | null {
  if (!diagnostics) return null;
  return {
    source: diagnostics.source,
    observedBy: diagnostics.observedBy,
    observedAt: diagnostics.observedAt,
    lifecycleState: diagnostics.lifecycleState,
    exitCode: diagnostics.exitCode,
    signal: clipContinuationText(diagnostics.signal),
    reason: diagnostics.reason,
    expected: diagnostics.expected,
    lastRunId: clipContinuationText(diagnostics.lastRunId),
    lastTool: clipContinuationText(diagnostics.lastTool),
    message: clipContinuationText(diagnostics.message),
    reportingOnly: true,
  };
}

export interface ImplementationStatus {
  implementationId: string;
  coordinationDir: string;
  phase: HandoverPhase | "none";
  handoverId: string | null;
  /**
   * Generation the active handover journal retires. Reporting only: retirement
   * status needs the retired generation even before any cleanup is recorded.
   */
  handoverFromGeneration: number | null;
  /** Durable execution authority, distinct from owner and handover state. */
  execution: {
    state: ExecutionState;
    requestedAt: number | null;
    requestedBySessionId: string | null;
    reason: string | null;
    shutdown: Pick<StopShutdownRecord, "state" | "at" | "error"> | null;
    /**
     * Bounded worker-accounting summary. The registry (not the manifest file)
     * remains the authority; `manifestPath` is a derived projection that
     * carries `registryRevision` for freshness checks.
     */
    shutdownAccounting: {
      kind: "final" | "incomplete";
      manifestPath: string;
      registryRevision: number;
      /** Read-only freshness of the derived file; never trusted as authority. */
      projection: ShutdownProjectionInspection;
      unresolvedCount: number;
      unresolved: Array<{ workerId: string; runId: string; name: string; disposition: WorkerDisposition }>;
      unresolvedOmitted: number;
      dispositions: Array<{
        workerId: string;
        runId: string;
        name: string;
        disposition: WorkerDisposition;
        deliveryState: StopShutdownState | null;
        terminalAt: number | null;
      }>;
      dispositionsOmitted: number;
      identitiesTruncated: boolean;
    } | null;
  };
  owner: {
    generation: number;
    status: OwnerStatus;
    name: string;
    sessionFile: string;
    readyAt: number | null;
    adoptedAt: number | null;
    /** Bounded observed-exit evidence; null means every field is unknown. */
    exitDiagnostics: OwnerExitDiagnosticsProjection | null;
  } | null;
  checkpointPath: string | null;
  /**
   * Durable retirement state of the handover's outgoing owner pane (#12).
   * Null means no retirement was attempted (for example before adoption).
   */
  paneCleanup: {
    status: PaneCleanupStatus;
    /** Retired generation, derived from the handover journal. */
    generation: number;
    surface: string | null;
    reason: string | null;
    at: number;
    attempts: number;
  } | null;
  /** Bounded inventory: at most 50 entries; counts report the full total. */
  workers: Array<{
    workerId: string;
    name: string;
    runId: string;
    status: WorkerStatus;
    sessionFile: string;
    surface: string;
  }>;
  workerCount: number;
  workersOmitted: number;
  events: {
    pending: number;
    claimed: number;
    delivered: number;
    uncertain: number;
    recent: Array<Pick<PendingEvent, "id" | "kind" | "name" | "state" | "attempts" | "lastError">>;
  };
  runtimeError: ImplementationState["runtimeError"];
  lastError: ImplementationState["lastError"];
  updatedAt: number;
}

export function projectStatus(state: ImplementationState): ImplementationStatus {
  const count = (wanted: EventState) => state.events.filter((event) => event.state === wanted).length;
  const workerCount = Object.keys(state.workers).length;
  const shutdownAccounting = boundedShutdownAccounting(state);
  return {
    implementationId: clipContinuationText(state.implementationId) ?? "",
    coordinationDir: clipContinuationText(state.coordinationDir) ?? "",
    phase: state.handover?.phase ?? "none",
    handoverId: state.handover?.id ? clipContinuationText(state.handover.id) : null,
    handoverFromGeneration: state.handover ? state.handover.fromGeneration : null,
    execution: {
      state: state.execution.state,
      requestedAt: state.execution.stop?.requestedAt ?? null,
      requestedBySessionId: clipContinuationText(state.execution.stop?.supervisorSessionId),
      reason: clipContinuationText(state.execution.stop?.reason),
      shutdown: state.execution.shutdown
        ? {
            state: state.execution.shutdown.state,
            at: state.execution.shutdown.at,
            error: clipContinuationText(state.execution.shutdown.error),
          }
        : null,
      shutdownAccounting,
    },
    owner: state.owner
      ? {
          generation: state.owner.generation,
          status: state.owner.status,
          name: clipContinuationText(state.owner.name) ?? "",
          sessionFile: clipContinuationText(state.owner.sessionFile) ?? "",
          readyAt: state.owner.ready?.acknowledgedAt ?? null,
          adoptedAt: state.owner.adoption?.adoptedAt ?? null,
          exitDiagnostics: projectOwnerExitDiagnostics(state.owner.exitDiagnostics),
        }
      : null,
    checkpointPath: state.handover?.checkpointPath
      ? clipContinuationText(state.handover.checkpointPath)
      : null,
    paneCleanup: state.handover?.paneCleanup
      ? {
          status: state.handover.paneCleanup.status,
          // Derived, never stored: the durable record is bound to the journal.
          generation: state.handover.fromGeneration,
          surface: clipContinuationText(state.handover.paneCleanup.surface),
          reason: clipContinuationText(state.handover.paneCleanup.reason),
          at: state.handover.paneCleanup.at,
          attempts: state.handover.paneCleanup.attempts,
        }
      : null,
    workers: Object.values(state.workers)
      .sort((a, b) => a.startedAt - b.startedAt)
      .slice(0, MAX_CONTINUATION_WORKERS)
      .map((worker) => ({
        workerId: clipContinuationText(worker.workerId) ?? "",
        name: clipContinuationText(worker.name) ?? "",
        runId: clipContinuationText(worker.runId) ?? "",
        status: worker.status,
        sessionFile: clipContinuationText(worker.sessionFile) ?? "",
        surface: clipContinuationText(worker.surface) ?? "",
      })),
    workerCount,
    workersOmitted: Math.max(0, workerCount - Math.min(workerCount, MAX_CONTINUATION_WORKERS)),
    events: {
      pending: count("pending"),
      claimed: count("claimed"),
      delivered: count("delivered"),
      uncertain: count("uncertain"),
      recent: state.events
        .slice()
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 10)
        .map(({ id, kind, name, state: eventState, attempts, lastError }) => ({
          id: clipContinuationText(id) ?? "",
          kind,
          name: clipContinuationText(name) ?? "",
          state: eventState,
          attempts,
          lastError: clipContinuationText(lastError),
        })),
    },
    runtimeError: state.runtimeError
      ? {
          ...state.runtimeError,
          sessionFile: clipContinuationText(state.runtimeError.sessionFile) ?? "",
          runtimeId: clipContinuationText(state.runtimeError.runtimeId) ?? "",
          phase: clipContinuationText(state.runtimeError.phase) ?? "",
          message: clipContinuationText(state.runtimeError.message) ?? "",
        }
      : null,
    lastError: state.lastError
      ? {
          ...state.lastError,
          code: clipContinuationText(state.lastError.code) ?? "",
          message: clipContinuationText(state.lastError.message) ?? "",
        }
      : null,
    updatedAt: state.updatedAt,
  };
}

// ── Reconciled continuation projection (#4) ──────────────────────────────────

/**
 * A bounded, read-only continuation view for a supervisor or the exact current
 * owner. This is a *projection*, not a second authority:
 *
 * - The registry remains the sole routing/ownership authority.
 * - Approval is the supervisor-supplied mandate baseline plus the exact
 *   current-owner reconciliation (#5); this view never claims authorization
 *   from anything else (adoption, inspection, or event delivery).
 * - Candidate/worktree/check/review references are supervisor-supplied and
 *   unverified (#3's evidence) unless a candidate-bound verification record
 *   names them.
 * - Checkpoint prose is explanatory narrative only; newer stop intent wins
 *   without parsing the prose.
 *
 * Independently read files (checkpoint, derived shutdown manifest) are
 * separately observed; a second registry read after those observations reports
 * whether the registry changed underneath this view. The snapshot is therefore
 * never claimed to be atomic.
 */
export type ContinuationCheckpointState =
  | "no-checkpoint"
  | "present"
  | "missing"
  | "unreadable"
  | "outside-checkpoint-dir"
  | "symlink"
  | "nonregular"
  | "oversized";

export type ContinuationStopRelation = "no-stop" | "checkpoint-newer" | "stop-newer" | "unknown";

export interface ContinuationCheckpoint {
  /** Where the acknowledgement came from in durable registry evidence. */
  source: "current-owner-ready" | "handover-ready-ack" | "previous-owner-ready" | null;
  state: ContinuationCheckpointState;
  generation: number | null;
  handoverId: string | null;
  acknowledgedAt: number | null;
  ageMs: number | null;
  path: string | null;
  bytes: number | null;
  truncated: boolean;
  /** Byte-capped explanatory sample. Never used to decide authority. */
  sample: string | null;
  error: string | null;
  stopRelation: ContinuationStopRelation;
  /** True when newer (or equal-time) stop intent makes this prose stale. */
  stale: boolean;
  conflict: string | null;
}

export interface ContinuationProjection {
  view: "continuation";
  implementationId: string;
  coordinationDir: string;
  observedAt: number;
  authority: {
    routing: "registry";
    approval: "not-implemented" | "registry-mandate";
    candidateEvidence: "supervisor-provided-unverified";
    narrative: "explanatory-only";
    note: string;
  };
  freshness: {
    registryRevision: number;
    registryUpdatedAt: number;
    /** Max createdAt among events retained in this read; not a monotonic watermark. */
    retainedEventMaxCreatedAt: number | null;
    /** Explicit: the retained-event timestamp can regress after pruning. */
    eventTimestampIsMonotonic: false;
    observedAt: number;
    snapshot: "single-registry-read";
    atomic: false;
    concurrentChange: "none" | "detected" | "unknown";
    recheck: {
      implementationId: string | null;
      registryRevision: number | null;
      registryUpdatedAt: number | null;
      error: string | null;
    };
    note: string;
  };
  execution: {
    state: ExecutionState;
    fenced: boolean;
    stop: {
      requestedAt: number;
      supervisorSessionId: string;
      reason: string | null;
    } | null;
    shutdown: Pick<StopShutdownRecord, "state" | "at" | "error"> | null;
    /**
     * After a restart there is no current stop, but the last stop's derived
     * manifest file remains on disk as evidence. This marks it as superseded so
     * it is never read as the current stop state.
     */
    supersededShutdownManifest: {
      path: string;
      authorizationId: string;
      restartAt: number;
      stopRequestedAt: number;
      /** Evidence is kept, not deleted; absence is reported honestly. */
      filePresent: boolean;
    } | null;
    /**
     * Bounded, append-only restart authorizations. Each entry names the renewed
     * mandate it cited and archives the stop/shutdown evidence it superseded.
     */
    restartHistory: {
      count: number;
      omitted: number;
      items: Array<{
        authorizationId: string;
        at: number;
        supervisorSessionId: string;
        reason: string;
        mandateRevision: number;
        mandateDigest: string;
        priorStop: ClippedRestartStop;
        /** Bounded archived shutdown-message evidence; text is clipped. */
        priorShutdown: ClippedRestartShutdown | null;
        priorAccounting: ClippedRestartAccounting | null;
      }>;
    };
  };
  ownership: {
    generation: number;
    status: OwnerStatus;
    name: string;
    sessionFile: string;
    recordedStatusIsNotLiveness: true;
    /** Bounded observed-exit evidence; null means every field is unknown. */
    exitDiagnostics: OwnerExitDiagnosticsProjection | null;
    note: string;
  } | null;
  checkpoint: ContinuationCheckpoint;
  workers: {
    authority: "registry-recorded-inventory";
    count: number;
    omitted: number;
    liveProof: "none";
    /** Display-only identities may be clipped; the registry retains exact values. */
    identitiesTruncated: boolean;
    note: string;
    items: Array<{
      workerId: string;
      runId: string;
      name: string;
      status: WorkerStatus;
      ownerGeneration: number;
      startedAt: number;
      finishedAt: number | null;
    }>;
  };
  events: {
    pending: number;
    claimed: number;
    uncertain: number;
    delivered: number;
    oldestPendingAt: number | null;
    retainedMaxCreatedAt: number | null;
    omitted: number;
    note: string;
    recent: Array<{
      id: string;
      kind: PendingEvent["kind"];
      name: string;
      state: EventState;
      attempts: number;
    }>;
  };
  shutdown: {
    authority: "registry";
    kind: "final" | "incomplete";
    manifestPath: string;
    registryRevision: number;
    unresolvedCount: number;
    unresolved: Array<{ workerId: string; runId: string; name: string; disposition: WorkerDisposition }>;
    unresolvedOmitted: number;
    dispositions: Array<{
      workerId: string;
      runId: string;
      name: string;
      disposition: WorkerDisposition;
      deliveryState: StopShutdownState | null;
      terminalAt: number | null;
    }>;
    dispositionsOmitted: number;
    identitiesTruncated: boolean;
    projection: ShutdownProjectionInspection;
    note: string;
  } | null;
  approval: {
    authority: "none" | "registry-mandate";
    implemented: boolean;
    dispatchAuthorized: boolean;
    requiresFreshAuthorization: boolean;
    note: string;
  };
  mandate: {
    authority: "registry-mandate";
    baseline: {
      revision: number;
      digest: string;
      briefRef: string;
      frontierRef: string;
      frontierContractIds: string[];
      contracts: Array<{ id: string; revision: string }>;
      contractsOmitted: number;
      decisions: string[];
      unresolvedChoices: string[];
      /** Derived carry-forward list, never supervisor input. */
      carriedForwardChoices: string[];
      integrated: string[];
      candidates: string[];
      assignments: Array<{ workerId: string; assignment: string }>;
      assignmentsOmitted: number;
      nextActions: string[];
      exclusions: string[];
      listOmissions: {
        decisions: number;
        unresolvedChoices: number;
        carriedForwardChoices: number;
        integrated: number;
        candidates: number;
        nextActions: number;
        exclusions: number;
        frontierContractIds: number;
      };
      setAt: number;
      setBySessionId: string;
      setBySessionFile: string | null;
    } | null;
    reconciliation: {
      generation: number;
      sessionFile: string;
      runtimeId: string;
      baselineRevision: number;
      baselineDigest: string;
      reconciledAt: number;
      workerRuns: MandateWorkerRun[];
      /** Count of covered runs dropped from this bounded view. */
      workerRunsOmitted: number;
    } | null;
    gate: {
      applies: boolean;
      status: MandateGateStatus;
      dispatchAllowed: boolean;
      reasons: string[];
      conflicts: string[];
      /** Count of conflicts dropped from this bounded view. */
      conflictsOmitted: number;
      unassignedRunningWorkerIds: string[];
      /** Count of unassigned worker ids dropped from this bounded view. */
      unassignedRunningWorkerIdsOmitted: number;
      assignmentCoverage: MandateAssignmentCoverage;
      uncoveredRunningWorkers: MandateWorkerRun[];
      /** Count of uncovered runs dropped from this bounded view. */
      uncoveredRunningWorkersOmitted: number;
      baselineRevision: number | null;
      baselineDigest: string | null;
    };
    note: string;
  };
  candidateEvidence: {
    authority: "supervisor-provided-unverified";
    /** True only when actual candidate refs were recorded; never inferred from stop alone. */
    available: boolean;
    /** True when durable shutdown accounting exists, even with no candidate records. */
    accountingRecorded: boolean;
    source: "durable-shutdown-evidence" | "none";
    candidates: { integrated: string[]; unintegrated: string[] };
    dirtyWorktrees: string[];
    checkGaps: string[];
    reviewGaps: string[];
    conflicts: string[];
    limitations: string[];
    manifestProjection: ShutdownProjectionInspection | null;
  };
  narrative: {
    authority: "explanatory-only";
    checkpoint: {
      generation: number;
      handoverId: string;
      summary: string | null;
      pendingWork: string | null;
    } | null;
    note: string;
  };
}

function clipContinuationText(value: string | null | undefined, max = MAX_CONTINUATION_TEXT_CHARS): string | null {
  if (value == null) return null;
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

function clipContinuationList(values: readonly string[], max = MAX_CONTINUATION_REFS): { items: string[]; omitted: number } {
  return { items: values.slice(0, max).map((value) => clipContinuationText(value) ?? ""), omitted: Math.max(0, values.length - max) };
}

function continuationEventMaxCreatedAt(state: ImplementationState): number | null {
  let watermark: number | null = null;
  for (const event of state.events) {
    if (watermark == null || event.createdAt > watermark) watermark = event.createdAt;
  }
  return watermark;
}

function inspectContinuationFreshness(
  state: ImplementationState,
  io: CoordinationIo,
): ContinuationProjection["freshness"] {
  const observedAt = io.now();
  const base = {
    registryRevision: state.revision,
    registryUpdatedAt: state.updatedAt,
    retainedEventMaxCreatedAt: continuationEventMaxCreatedAt(state),
    eventTimestampIsMonotonic: false as const,
    observedAt,
    snapshot: "single-registry-read" as const,
    atomic: false as const,
    note:
      "The registry was read once. Checkpoint and derived-manifest observations are separate reads and are not part of an " +
      "atomic snapshot; an independently changed artifact can be older or newer than the registry revision shown. " +
      "registryRevision is the authoritative freshness marker. The retained-event max createdAt is not a durable monotonic " +
      "counter and can regress when old events are pruned.",
  };
  try {
    const reread = readImplementation(state.coordinationDir, state.implementationId, io);
    if (!reread) {
      return {
        ...base,
        concurrentChange: "unknown",
        recheck: {
          implementationId: null,
          registryRevision: null,
          registryUpdatedAt: null,
          error: "registry disappeared while the continuation view was being assembled",
        },
      };
    }
    const recheck = {
      implementationId: reread.implementationId,
      registryRevision: reread.revision,
      registryUpdatedAt: reread.updatedAt,
      error: null as string | null,
    };
    const changed =
      reread.implementationId !== state.implementationId ||
      reread.revision !== state.revision ||
      reread.updatedAt !== state.updatedAt;
    return { ...base, concurrentChange: changed ? "detected" : "none", recheck };
  } catch (error: any) {
    return {
      ...base,
      concurrentChange: "unknown",
      recheck: {
        implementationId: null,
        registryRevision: null,
        registryUpdatedAt: null,
        error: clipContinuationText(error?.message ?? String(error)),
      },
    };
  }
}

function continuationWorkers(state: ImplementationState): ContinuationProjection["workers"] {
  const all = Object.values(state.workers).sort((a, b) => a.startedAt - b.startedAt);
  const shown = all.slice(0, MAX_CONTINUATION_WORKERS);
  let identitiesTruncated = false;
  const identity = (value: string) => {
    const clipped = clipContinuationText(value) ?? "";
    if (clipped !== value) identitiesTruncated = true;
    return clipped;
  };
  // Build the items before reading the truncation flag: mapping is what
  // mutates it, and object-literal properties evaluate in source order.
  const items = shown.map((worker) => ({
    workerId: identity(worker.workerId),
    runId: identity(worker.runId),
    name: clipContinuationText(worker.name) ?? "",
    status: worker.status,
    ownerGeneration: worker.ownerGeneration,
    startedAt: worker.startedAt,
    finishedAt: worker.finishedAt,
  }));
  return {
    authority: "registry-recorded-inventory",
    count: all.length,
    omitted: Math.max(0, all.length - shown.length),
    liveProof: "none",
    identitiesTruncated,
    note:
      "Statuses are recorded registry state, not proof that a process is live. A missing session/activity file is not evidence " +
      "of completion, and terminal status is not proof of product correctness.",
    items,
  };
}

function continuationEvents(state: ImplementationState): ContinuationProjection["events"] {
  const count = (wanted: EventState) => state.events.filter((event) => event.state === wanted).length;
  const pending = state.events.filter((event) => event.state === "pending");
  const oldestPendingAt = pending.length ? Math.min(...pending.map((event) => event.createdAt)) : null;
  const recent = state.events
    .slice()
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, MAX_CONTINUATION_RECENT_EVENTS);
  return {
    pending: count("pending"),
    claimed: count("claimed"),
    uncertain: count("uncertain"),
    delivered: count("delivered"),
    oldestPendingAt,
    retainedMaxCreatedAt: continuationEventMaxCreatedAt(state),
    omitted: Math.max(0, state.events.length - recent.length),
    note: "Pending/claimed/uncertain events are durable evidence and are not replayed by inspection.",
    recent: recent.map((event) => ({
      id: clipContinuationText(event.id) ?? "",
      kind: event.kind,
      name: clipContinuationText(event.name) ?? "",
      state: event.state,
      attempts: event.attempts,
    })),
  };
}

function continuationShutdown(
  state: ImplementationState,
  projection: ShutdownProjectionInspection | null,
): ContinuationProjection["shutdown"] {
  const bounded = boundedShutdownAccounting(state, projection);
  if (!bounded) return null;
  return {
    authority: "registry",
    ...bounded,
    note:
      "Shutdown accounting is derived from the registry. Unresolved workers remain visible; a delivered message or silence is not " +
      "completion. The derived manifest file is a freshness-marked projection, not authority. Display identifiers may be clipped; " +
      "the registry retains exact identities for any action.",
  };
}

function continuationCandidateEvidence(
  state: ImplementationState,
  io: CoordinationIo,
  manifestProjection: ShutdownProjectionInspection | null,
): ContinuationProjection["candidateEvidence"] {
  const accounting = state.shutdown;
  if (!accounting) {
    return {
      authority: "supervisor-provided-unverified",
      available: false,
      accountingRecorded: false,
      source: "none",
      candidates: { integrated: [], unintegrated: [] },
      dirtyWorktrees: [],
      checkGaps: [],
      reviewGaps: [],
      conflicts: [],
      limitations: ["No shutdown/candidate evidence was recorded; absence is unknown, not verified clean."],
      manifestProjection: null,
    };
  }
  const integrated = accounting.evidence.candidates.filter((candidate) => candidate.integrated).map((candidate) => candidate.ref);
  const unintegrated = accounting.evidence.candidates
    .filter((candidate) => !candidate.integrated)
    .map((candidate) => candidate.ref);
  const conflicts: string[] = [];
  for (const ref of new Set(accounting.evidence.candidates.map((candidate) => candidate.ref))) {
    const claims = accounting.evidence.candidates.filter((candidate) => candidate.ref === ref);
    if (claims.some((entry) => entry.integrated) && claims.some((entry) => !entry.integrated)) {
      conflicts.push(`Candidate "${ref}" was reported as both integrated and unintegrated.`);
    }
  }
  const dirtyWorktrees = clipContinuationList(accounting.evidence.dirtyWorktrees.map((entry) => entry.path));
  const checkGaps = clipContinuationList(accounting.evidence.checkGaps);
  const reviewGaps = clipContinuationList(accounting.evidence.reviewGaps);
  const integratedRefs = clipContinuationList(integrated);
  const unintegratedRefs = clipContinuationList(unintegrated);
  const omitted =
    integratedRefs.omitted +
    unintegratedRefs.omitted +
    dirtyWorktrees.omitted +
    checkGaps.omitted +
    reviewGaps.omitted;
  const limitations = [
    "Candidate, dirty-worktree, and check/review references are supervisor-supplied and were not verified by this extension.",
    "Candidate evidence does not establish correctness, completion, or acceptance.",
  ];
  if (integrated.length + unintegrated.length === 0) {
    limitations.push(
      "Shutdown accounting was recorded, but no candidate records were supplied; candidate identity is unknown, not verified clean.",
    );
  }
  if (omitted > 0) limitations.push(`${omitted} reference(s) omitted from this bounded view.`);
  return {
    authority: "supervisor-provided-unverified",
    available: integrated.length + unintegrated.length > 0,
    accountingRecorded: true,
    source: "durable-shutdown-evidence",
    candidates: { integrated: integratedRefs.items, unintegrated: unintegratedRefs.items },
    dirtyWorktrees: dirtyWorktrees.items,
    checkGaps: checkGaps.items,
    reviewGaps: reviewGaps.items,
    conflicts: conflicts.slice(0, MAX_CONTINUATION_REFS).map((entry) => clipContinuationText(entry) ?? ""),
    limitations: limitations.slice(0, MAX_CONTINUATION_LIMITATIONS),
    manifestProjection: manifestProjection
      ? {
          ...manifestProjection,
          path: clipContinuationText(manifestProjection.path) ?? "",
          error: clipContinuationText(manifestProjection.error),
        }
      : null,
  };
}

interface SelectedCheckpoint {
  ack: ReadyAck;
  source: NonNullable<ContinuationCheckpoint["source"]>;
}

/**
 * Select the newest checkpoint from durable registry acknowledgements. File
 * names and mtimes are never used: the acknowledged owner generation (then
 * acknowledgement time) is the ordering authority.
 */
function selectLatestCheckpoint(state: ImplementationState): SelectedCheckpoint | null {
  const candidates: SelectedCheckpoint[] = [];
  const seen = new Set<string>();
  const add = (ack: ReadyAck | null | undefined, source: SelectedCheckpoint["source"]) => {
    if (!ack) return;
    const key = `${ack.handoverId}:${ack.generation}:${ack.acknowledgedAt}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ ack, source });
  };
  add(state.owner?.ready, "current-owner-ready");
  add(state.handover?.readyAck, "handover-ready-ack");
  for (const owner of state.previousOwners) add(owner.ready, "previous-owner-ready");
  candidates.sort(
    (a, b) => b.ack.generation - a.ack.generation || b.ack.acknowledgedAt - a.ack.acknowledgedAt,
  );
  return candidates[0] ?? null;
}

function pathIsInside(parent: string, child: string): boolean {
  return child === parent || child.startsWith(`${parent}${sep}`);
}

/**
 * Read a bounded checkpoint sample. The registry-owned checkpoint directory is
 * the only readable root; symlinks, FIFOs, directories, and oversized files are
 * rejected before any blocking/full read. Opening uses O_NOFOLLOW|O_NONBLOCK and
 * fstat re-checks regular-file identity to narrow the lstat/open race.
 */
function inspectCheckpointSample(
  path: string,
  checkpointsDir: string,
): Pick<ContinuationCheckpoint, "state" | "bytes" | "truncated" | "sample" | "error"> {
  const resolvedDir = resolve(checkpointsDir);
  const resolvedPath = resolve(path);
  if (!pathIsInside(resolvedDir, resolvedPath)) {
    return {
      state: "outside-checkpoint-dir",
      bytes: null,
      truncated: false,
      sample: null,
      error: "checkpoint path is outside the registry-owned checkpoint directory; it was not read",
    };
  }
  let linkStats;
  try {
    linkStats = lstatSync(resolvedPath);
  } catch (error: any) {
    return {
      state: error?.code === "ENOENT" ? "missing" : "unreadable",
      bytes: null,
      truncated: false,
      sample: null,
      error: error?.code === "ENOENT" ? "checkpoint file is missing" : `checkpoint cannot be inspected: ${error?.message ?? String(error)}`,
    };
  }
  if (linkStats.isSymbolicLink()) {
    return { state: "symlink", bytes: null, truncated: false, sample: null, error: "checkpoint path is a symlink; it was not read" };
  }
  if (!linkStats.isFile()) {
    return {
      state: "nonregular",
      bytes: null,
      truncated: false,
      sample: null,
      error: "checkpoint path is not a regular file; it was not opened",
    };
  }
  if (linkStats.size > MAX_CHECKPOINT_FILE_BYTES) {
    return {
      state: "oversized",
      bytes: linkStats.size,
      truncated: false,
      sample: null,
      error: `checkpoint exceeds the ${MAX_CHECKPOINT_FILE_BYTES}-byte inspection limit`,
    };
  }
  let realDir: string;
  let realPath: string;
  try {
    realDir = realpathSync(resolvedDir);
    realPath = realpathSync(resolvedPath);
  } catch (error: any) {
    return {
      state: "unreadable",
      bytes: null,
      truncated: false,
      sample: null,
      error: `checkpoint cannot be resolved: ${error?.message ?? String(error)}`,
    };
  }
  if (!pathIsInside(realDir, realPath)) {
    return {
      state: "outside-checkpoint-dir",
      bytes: null,
      truncated: false,
      sample: null,
      error: "checkpoint resolves outside the registry-owned checkpoint directory; it was not read",
    };
  }
  let fd: number | null = null;
  try {
    // O_NONBLOCK keeps a FIFO replacement from blocking; fstat then rejects it.
    fd = openSync(
      realPath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
    );
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      return {
        state: "nonregular",
        bytes: null,
        truncated: false,
        sample: null,
        error: "checkpoint path is not a regular file; it was not read",
      };
    }
    if (stats.size > MAX_CHECKPOINT_FILE_BYTES) {
      return {
        state: "oversized",
        bytes: stats.size,
        truncated: false,
        sample: null,
        error: `checkpoint exceeds the ${MAX_CHECKPOINT_FILE_BYTES}-byte inspection limit`,
      };
    }
    const buffer = Buffer.alloc(MAX_CHECKPOINT_SAMPLE_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const read = readSync(fd, buffer, total, buffer.length - total, null);
      if (read <= 0) break;
      total += read;
    }
    const truncated = total > MAX_CHECKPOINT_SAMPLE_BYTES || stats.size > MAX_CHECKPOINT_SAMPLE_BYTES;
    return {
      state: "present",
      bytes: stats.size,
      truncated,
      sample: buffer.subarray(0, Math.min(total, MAX_CHECKPOINT_SAMPLE_BYTES)).toString("utf8"),
      error: null,
    };
  } catch (error: any) {
    return {
      state: "unreadable",
      bytes: null,
      truncated: false,
      sample: null,
      error: `checkpoint cannot be read: ${error?.message ?? String(error)}`,
    };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Read-only inspection: a close failure changes no durable evidence.
      }
    }
  }
}

function continuationCheckpoint(state: ImplementationState, io: CoordinationIo): ContinuationCheckpoint {
  const stop = state.execution.stop;
  const selected = selectLatestCheckpoint(state);
  const paths = coordinationPaths(state.coordinationDir, state.implementationId);
  if (!selected) {
    return {
      source: null,
      state: "no-checkpoint",
      generation: null,
      handoverId: null,
      acknowledgedAt: null,
      ageMs: null,
      path: null,
      bytes: null,
      truncated: false,
      sample: null,
      error: null,
      stopRelation: stop ? "unknown" : "no-stop",
      stale: false,
      conflict: null,
    };
  }
  const ack = selected.ack;
  const stopRelation: ContinuationStopRelation = !stop
    ? "no-stop"
    : ack.acknowledgedAt <= stop.requestedAt
      ? "stop-newer"
      : "checkpoint-newer";
  const stale = stopRelation === "stop-newer";
  const base = {
    source: selected.source,
    generation: ack.generation,
    handoverId: clipContinuationText(ack.handoverId),
    acknowledgedAt: ack.acknowledgedAt,
    ageMs: Math.max(0, io.now() - ack.acknowledgedAt),
    path: ack.checkpointPath ? clipContinuationText(ack.checkpointPath) : null,
    stopRelation,
    stale,
    conflict: stale
      ? `Durable stop intent (${new Date(stop!.requestedAt).toISOString()}) is not older than this checkpoint ` +
        `acknowledgement (${new Date(ack.acknowledgedAt).toISOString()}); the checkpoint narrative cannot authorize continuation.`
      : null,
  };
  if (!ack.checkpointPath) {
    return {
      ...base,
      state: "no-checkpoint",
      bytes: null,
      truncated: false,
      sample: null,
      error: "the acknowledgement carries no checkpoint path (synthetic recovery has no narrative file)",
    };
  }
  const read = inspectCheckpointSample(ack.checkpointPath, paths.checkpointsDir);
  return { ...base, ...read, error: clipContinuationText(read.error) };
}

function continuationMandate(
  state: ImplementationState,
  evaluation: MandateDispatchEvaluation,
): ContinuationProjection["mandate"] {
  const baseline = state.mandate?.baseline ?? null;
  const clip = (value: string) => clipContinuationText(value) ?? "";
  const clippedList = (values: string[]) => clipContinuationList(values);
  let baselineView: ContinuationProjection["mandate"]["baseline"] = null;
  if (baseline) {
    const contracts = baseline.contracts.slice(0, MAX_CONTINUATION_MANDATE_REFS).map((entry) => ({
      id: clip(entry.id),
      revision: clip(entry.revision),
    }));
    const assignments = baseline.assignments.slice(0, MAX_CONTINUATION_MANDATE_REFS).map((entry) => ({
      workerId: clip(entry.workerId),
      assignment: clip(entry.assignment),
    }));
    const frontierContractIds = clippedList(baseline.frontierContractIds);
    const decisions = clippedList(baseline.decisions);
    const unresolvedChoices = clippedList(baseline.unresolvedChoices);
    const carriedForwardChoices = clippedList(baseline.carriedForwardChoices);
    const integrated = clippedList(baseline.integrated);
    const candidates = clippedList(baseline.candidates);
    const nextActions = clippedList(baseline.nextActions);
    const exclusions = clippedList(baseline.exclusions);
    baselineView = {
      revision: baseline.revision,
      digest: baseline.digest,
      briefRef: clip(baseline.briefRef),
      frontierRef: clip(baseline.frontierRef),
      frontierContractIds: frontierContractIds.items,
      contracts,
      contractsOmitted: Math.max(0, baseline.contracts.length - contracts.length),
      decisions: decisions.items,
      unresolvedChoices: unresolvedChoices.items,
      carriedForwardChoices: carriedForwardChoices.items,
      integrated: integrated.items,
      candidates: candidates.items,
      assignments,
      assignmentsOmitted: Math.max(0, baseline.assignments.length - assignments.length),
      nextActions: nextActions.items,
      exclusions: exclusions.items,
      listOmissions: {
        decisions: decisions.omitted,
        unresolvedChoices: unresolvedChoices.omitted,
        carriedForwardChoices: carriedForwardChoices.omitted,
        integrated: integrated.omitted,
        candidates: candidates.omitted,
        nextActions: nextActions.omitted,
        exclusions: exclusions.omitted,
        frontierContractIds: frontierContractIds.omitted,
      },
      setAt: baseline.setAt,
      setBySessionId: clip(baseline.setBySessionId),
      setBySessionFile: baseline.setBySessionFile ? clip(baseline.setBySessionFile) : null,
    };
  }
  const conflicts = evaluation.conflicts.slice(0, MAX_CONTINUATION_REFS).map(clip);
  const unassignedRunningWorkerIds = evaluation.unassignedRunningWorkerIds
    .slice(0, MAX_CONTINUATION_MANDATE_REFS)
    .map(clip);
  const uncoveredRunningWorkers = evaluation.uncoveredRunningWorkers
    .slice(0, MAX_CONTINUATION_MANDATE_REFS)
    .map((entry) => ({ workerId: clip(entry.workerId), runId: clip(entry.runId) }));
  return {
    authority: "registry-mandate",
    baseline: baselineView,
    reconciliation: state.mandate?.reconciliation
      ? (() => {
          const coveredRuns = state.mandate!.reconciliation!.workerRuns ?? [];
          const workerRuns = coveredRuns
            .slice(0, MAX_CONTINUATION_MANDATE_REFS)
            .map((entry) => ({ workerId: clip(entry.workerId), runId: clip(entry.runId) }));
          return {
            ...state.mandate!.reconciliation!,
            sessionFile: clip(state.mandate!.reconciliation!.sessionFile),
            runtimeId: clip(state.mandate!.reconciliation!.runtimeId),
            workerRuns,
            // Never truncate silently: the count makes the omission auditable.
            workerRunsOmitted: Math.max(0, coveredRuns.length - workerRuns.length),
          };
        })()
      : null,
    gate: {
      applies: evaluation.applies,
      status: evaluation.status,
      dispatchAllowed: evaluation.dispatchAllowed,
      reasons: evaluation.reasons.slice(0, MAX_CONTINUATION_LIMITATIONS).map(clip),
      conflicts,
      conflictsOmitted: Math.max(0, evaluation.conflicts.length - conflicts.length),
      unassignedRunningWorkerIds,
      unassignedRunningWorkerIdsOmitted: Math.max(
        0,
        evaluation.unassignedRunningWorkerIds.length - unassignedRunningWorkerIds.length,
      ),
      assignmentCoverage: evaluation.assignmentCoverage,
      uncoveredRunningWorkers,
      uncoveredRunningWorkersOmitted: Math.max(
        0,
        evaluation.uncoveredRunningWorkers.length - uncoveredRunningWorkers.length,
      ),
      baselineRevision: evaluation.baselineRevision,
      baselineDigest: evaluation.baselineDigest,
    },
    note:
      "The baseline is supervisor-supplied scope, not inferred semantic approval. Reconciliation is an exact owner acknowledgement " +
      "of one revision/digest/runtime and cannot extend the frontier, replace the packet, or resolve listed choices. It covers the " +
      "exact worker runs captured at acknowledgement; later spawns do not retroactively extend that coverage and require renewal " +
      "on the next adoption. Adoption and event delivery are independent of this gate; dispatch and ordinary resumes are not " +
      "authorized until the gate is reconciled.",
  };
}

function continuationRestartHistory(state: ImplementationState): ContinuationProjection["execution"]["restartHistory"] {
  const all = state.execution.history;
  const shown = all.slice(-MAX_CONTINUATION_RESTARTS);
  return {
    count: all.length,
    omitted: Math.max(0, all.length - shown.length),
    items: shown.map((entry) => {
      const allDispositions = entry.priorAccounting?.dispositions ?? [];
      const shownDispositions = allDispositions.slice(-MAX_CONTINUATION_SHUTDOWN_ITEMS);
      const allUnresolved = allDispositions.filter((run) => run.disposition !== "terminal");
      const shownUnresolved = allUnresolved.slice(0, MAX_CONTINUATION_SHUTDOWN_ITEMS);
      const archivedEvidence = entry.priorAccounting?.evidence;
      const integrated = clipContinuationList(
        (archivedEvidence?.candidates ?? []).filter((candidate) => candidate.integrated).map((candidate) => candidate.ref),
      );
      const unintegrated = clipContinuationList(
        (archivedEvidence?.candidates ?? [])
          .filter((candidate) => !candidate.integrated)
          .map((candidate) => candidate.ref),
      );
      const dirtyWorktrees = clipContinuationList(
        (archivedEvidence?.dirtyWorktrees ?? []).map((worktree) => worktree.path),
      );
      const checkGaps = clipContinuationList(archivedEvidence?.checkGaps ?? []);
      const reviewGaps = clipContinuationList(archivedEvidence?.reviewGaps ?? []);
      return {
        authorizationId: clipContinuationText(entry.authorizationId) ?? "",
        at: entry.at,
        supervisorSessionId: clipContinuationText(entry.supervisorSessionId) ?? "",
        reason: clipContinuationText(entry.reason) ?? "",
        mandateRevision: entry.mandateRevision,
        mandateDigest: entry.mandateDigest,
        priorStop: {
          requestedAt: entry.priorStop.requestedAt,
          supervisorSessionId: clipContinuationText(entry.priorStop.supervisorSessionId) ?? "",
          supervisorSessionFile: entry.priorStop.supervisorSessionFile
            ? clipContinuationText(entry.priorStop.supervisorSessionFile)
            : null,
          reason: clipContinuationText(entry.priorStop.reason),
          mandateRevisionAtStop: entry.priorStop.mandateRevisionAtStop,
        },
        priorShutdown: entry.priorShutdown
          ? {
              state: entry.priorShutdown.state,
              at: entry.priorShutdown.at,
              targetSessionFile: clipContinuationText(entry.priorShutdown.targetSessionFile),
              error: clipContinuationText(entry.priorShutdown.error),
            }
          : null,
        priorAccounting: entry.priorAccounting
          ? {
              kind: entry.priorAccounting.kind,
              workerCount: entry.priorAccounting.workerCount,
              // Explicit allowlist: a future field added to the archived record
              // must not flow into this bounded view unclipped by accident.
              dispositions: shownDispositions.map((run) => ({
                workerId: clipContinuationText(run.workerId) ?? "",
                runId: clipContinuationText(run.runId) ?? "",
                name: clipContinuationText(run.name) ?? "",
                disposition: run.disposition,
                deliveryState: run.deliveryState,
                deliveryError: clipContinuationText(run.deliveryError),
                terminalAt: run.terminalAt,
                terminalProvenance: run.terminalProvenance,
                terminalResultEventId: clipContinuationText(run.terminalResultEventId),
              })),
              dispositionsOmitted: Math.max(0, allDispositions.length - shownDispositions.length),
              unresolved: shownUnresolved.map((run) => ({
                workerId: clipContinuationText(run.workerId) ?? "",
                runId: clipContinuationText(run.runId) ?? "",
                name: clipContinuationText(run.name) ?? "",
                disposition: run.disposition,
                deliveryState: run.deliveryState,
                deliveryError: clipContinuationText(run.deliveryError),
              })),
              unresolvedCount: allUnresolved.length,
              unresolvedOmitted: Math.max(0, allUnresolved.length - shownUnresolved.length),
              evidence: {
                candidates: {
                  integrated: integrated.items,
                  unintegrated: unintegrated.items,
                  omitted: integrated.omitted + unintegrated.omitted,
                },
                dirtyWorktrees: dirtyWorktrees.items,
                checkGaps: checkGaps.items,
                reviewGaps: reviewGaps.items,
                omitted:
                  integrated.omitted +
                  unintegrated.omitted +
                  dirtyWorktrees.omitted +
                  checkGaps.omitted +
                  reviewGaps.omitted,
              },
            }
          : null,
      };
    }),
  };
}

export function projectContinuation(
  state: ImplementationState,
  io: CoordinationIo = nodeCoordinationIo,
): ContinuationProjection {
  const fenced = isExecutionFenced(state);
  const stop = state.execution.stop;
  const mandateEvaluation = evaluateMandate(state);
  const mandate = continuationMandate(state, mandateEvaluation);
  // Effective dispatch must use the same stop/handover/status/mandate policy as
  // the dispatch tools, not the stop-agnostic mandate gate alone. This keeps a
  // reconciled owner visibly unauthorized while a handover, stop, or non-active
  // lease forbids new work.
  const effectiveDispatchAllowed = state.owner
    ? canDispatch(state, state.owner.generation, "subagent").allowed
    : false;
  // External artifacts are observed first; the freshness recheck below runs
  // after those reads so a concurrent registry mutation is visible instead of
  // being compared before the view is assembled.
  const checkpoint = continuationCheckpoint(state, io);
  const manifestProjection = state.shutdown ? inspectShutdownProjection(state, io) : null;
  const candidateEvidence = continuationCandidateEvidence(state, io, manifestProjection);
  const shutdown = continuationShutdown(state, manifestProjection);
  const freshness = inspectContinuationFreshness(state, io);
  return {
    view: "continuation",
    implementationId: clipContinuationText(state.implementationId) ?? "",
    coordinationDir: clipContinuationText(state.coordinationDir) ?? "",
    observedAt: freshness.observedAt,
    authority: {
      routing: "registry",
      approval: state.mandate?.baseline ? "registry-mandate" : "not-implemented",
      candidateEvidence: "supervisor-provided-unverified",
      narrative: "explanatory-only",
      note:
        "The registry is the sole routing/ownership authority. Mandate approval is supervisor-supplied scope plus an exact owner " +
        "reconciliation, never inferred from narrative prose; candidate evidence is supervisor-supplied and unverified, and " +
        "checkpoint prose is explanatory only.",
    },
    freshness,
    execution: {
      state: state.execution.state,
      fenced,
      stop: stop
        ? {
            requestedAt: stop.requestedAt,
            supervisorSessionId: clipContinuationText(stop.supervisorSessionId) ?? "",
            reason: clipContinuationText(stop.reason),
          }
        : null,
      shutdown: state.execution.shutdown
        ? {
            state: state.execution.shutdown.state,
            at: state.execution.shutdown.at,
            error: clipContinuationText(state.execution.shutdown.error),
          }
        : null,
      supersededShutdownManifest: (() => {
        const latest = state.execution.history[state.execution.history.length - 1];
        if (stop || !latest) return null;
        const path = coordinationPaths(state.coordinationDir, state.implementationId).shutdownManifestPath;
        return {
          path: clipContinuationText(path) ?? "",
          authorizationId: clipContinuationText(latest.authorizationId) ?? "",
          restartAt: latest.at,
          stopRequestedAt: latest.priorStop.requestedAt,
          filePresent: io.exists(path),
        };
      })(),
      restartHistory: continuationRestartHistory(state),
    },
    ownership: state.owner
      ? {
          generation: state.owner.generation,
          status: state.owner.status,
          name: clipContinuationText(state.owner.name) ?? "",
          sessionFile: clipContinuationText(state.owner.sessionFile) ?? "",
          recordedStatusIsNotLiveness: true,
          exitDiagnostics: projectOwnerExitDiagnostics(state.owner.exitDiagnostics),
          note: "Owner status is the recorded lease state; it is not inferred from process or session-file presence. " +
            "Exit diagnostics are observed evidence only: an unknown field stays unknown and never authorizes " +
            "dispatch, restart, or replacement.",
        }
      : null,
    checkpoint,
    shutdown,
    workers: continuationWorkers(state),
    events: continuationEvents(state),
    approval: {
      authority: state.mandate?.baseline ? "registry-mandate" : "none",
      implemented: !!state.mandate?.baseline,
      dispatchAuthorized:
        !!state.mandate?.baseline && mandateEvaluation.dispatchAllowed && effectiveDispatchAllowed,
      requiresFreshAuthorization:
        fenced || (mandateEvaluation.applies && !mandateEvaluation.dispatchAllowed),
      note: state.mandate?.baseline
        ? "Dispatch authority comes only from the recorded mandate baseline plus the exact current-owner reconciliation. " +
          "Physical adoption, status inspection, and event delivery never grant it. Reconciliation never lifts stop intent."
        : "No mandate baseline is recorded for this owner; this view does not grant or restore permission to dispatch, resume, or integrate. " +
          (fenced
            ? "Execution is fenced by durable stop intent; only a separately authorized restart can move past it."
            : mandateEvaluation.applies
              ? "This adopted fresh owner has no mandate baseline, so dispatch remains fenced."
              : "Running execution state alone is not approval."),
    },
    mandate,
    candidateEvidence,
    narrative: {
      authority: "explanatory-only",
      checkpoint: (() => {
        const selected = selectLatestCheckpoint(state);
        if (!selected) return null;
        return {
          generation: selected.ack.generation,
          handoverId: clipContinuationText(selected.ack.handoverId) ?? "",
          summary: clipContinuationText(selected.ack.summary),
          pendingWork: clipContinuationText(selected.ack.pendingWork),
        };
      })(),
      note:
        "Checkpoint prose explains context. It never overrides newer durable stop or ownership evidence, and it is not " +
        "approval to continue.",
    },
  };
}

// ── Derived milestones (#8) ──────────────────────────────────────────────────

/**
 * A supervisor-visible milestone view derived from registry mandate/execution
 * state plus the candidate-bound verification projection. Nothing here is
 * stored: every outcome is recomputed from durable evidence. Owner lifecycle
 * (adopted/exited/active) and worker terminal status never set any milestone;
 * worker claims, contract approval, documentation-only integration refs, an
 * earlier green candidate, and aggregate totals never establish `reviewed` or
 * `accepted`.
 *
 * Acceptance is established only by explicit supervisor evidence: an applicable
 * acceptance record for the exact current candidate, alongside applicable
 * passing checks and both passing reviews, and no blocking evidence. Green
 * output alone never establishes it, and an acceptance bound to an older
 * candidate stays stale (listed under `superseded`). Owner lifecycle can only
 * withhold acceptance: with no live owner (none, or exited, paused or pending
 * adoption), acceptance also needs an applicable completion record citing the
 * owner's `Complete` report for that candidate.
 */
export interface MilestoneState {
  established: boolean;
  detail: string;
}

export interface MilestoneReviewState extends MilestoneState {
  /** Exact candidate identity the latest applicable review was recorded against. */
  candidateIdentity: string | null;
  recordId: string | null;
}

export interface MilestonesProjection {
  authority: "derived-registry-and-verification-evidence";
  lifecycle: "owner lifecycle never sets a milestone";
  authorized: MilestoneState;
  inProgress: MilestoneState;
  candidate: MilestoneState & { candidateIdentity: string | null };
  checks: MilestoneState & {
    /** Latest applicable check classification, when one exists. */
    status: EvidenceStatus;
    classification: VerificationClassification | null;
    /** Fixture/infrastructure failure: neither a pass nor behavioural red. */
    inconclusive: boolean;
    recordId: string | null;
  };
  reviewed: MilestoneState & { standards: MilestoneReviewState; spec: MilestoneReviewState };
  integrated: MilestoneState & {
    /** Supervisor-supplied refs; labelled unverified for the same reason. */
    authority: "supervisor-supplied-unverified";
    refs: string[];
    omitted: number;
  };
  accepted: { established: boolean; missing: string[]; detail: string };
  outcomes: {
    blocked: {
      reported: boolean;
      records: Array<{
        id: string;
        kind: VerificationKind;
        reviewKind: ReviewKind | null;
        /** Recorded review result (pass/defect) or check result (passed/failed). */
        result: VerificationResult | ReviewResult | null;
        reason: string;
      }>;
      omitted: number;
      detail: string;
    };
    stopped: { reported: boolean; executionState: ExecutionState; detail: string };
    superseded: {
      reported: boolean;
      records: Array<{
        id: string;
        kind: VerificationKind;
        reviewKind: ReviewKind | null;
        candidateIdentity: string | null;
        /** Why this evidence cannot certify the current candidate. */
        reason: "stale (same worktree, older candidate)" | "different worktree/candidate";
      }>;
      omitted: number;
      detail: string;
    };
  };
  note: string;
}

function milestoneText(value: string): string {
  return clipContinuationText(value) ?? "";
}

/** The single projected-record resolver: every milestone lookup goes through it. */
function recordById(verification: VerificationProjection, id: string | null): ProjectedVerificationRecord | null {
  if (!id) return null;
  return verification.records.find((record) => record.id === id) ?? null;
}

function milestoneReview(
  verification: VerificationProjection,
  kind: "standards" | "spec",
): MilestoneReviewState {
  const category = verification.reviews[kind];
  const record = recordById(verification, category.latestApplicableId);
  const established = category.status === "applicable" && category.passing === true && record != null;
  const candidateIdentity = record?.candidate.identity ?? null;
  const detail = established
    ? `review ${record.id} against ${record.candidate.identity}`
    : category.status === "applicable"
      ? `latest applicable ${kind} review ${record?.id ?? "unknown"} is not a pass (${record?.reviewResult ?? "unknown"})`
      : `no applicable passing ${kind} review (${category.status})`;
  return {
    established,
    candidateIdentity: candidateIdentity ? milestoneText(candidateIdentity) : null,
    recordId: record ? milestoneText(record.id) : null,
    detail: milestoneText(detail),
  };
}

/** Missing acceptance evidence for one category; `""` when the category is satisfied. */
function missingEvidence(label: string, category: EvidenceCategory): string {
  if (category.status === "applicable" && category.passing === true) return "";
  if (category.status === "applicable") {
    return `a passing ${label} (${category.passing === false ? "latest applicable record is not a pass" : "passing status is unknown"})`;
  }
  return `an applicable passing ${label} (${category.status})`;
}

/**
 * Pure derivation of the milestone and outcome view. `verification` is the
 * already-projected evidence for the exact current candidate; this function
 * reads it and never mutates or re-records anything.
 */
export function projectMilestones(
  state: ImplementationState,
  verification: VerificationProjection,
): MilestonesProjection {
  const evaluation = evaluateMandate(state);
  const baseline = state.mandate?.baseline ?? null;
  const reconciliation = evaluation.reconciliation;
  const authorized = !!baseline && evaluation.status === "reconciled";
  const authorizedDetail = authorized
    ? `baseline revision ${baseline.revision}, digest ${baseline.digest.slice(0, 12)}, reconciled by generation ${reconciliation?.generation ?? "unknown"}`
    : baseline
      ? `baseline revision ${baseline.revision} is not reconciled by the current owner (${evaluation.status})`
      : "no mandate baseline recorded";

  const running = state.execution.state === "running";
  const inProgress = authorized && running;

  const current = verification.currentCandidate;
  const candidateEstablished = !!current && current.exact === true && current.identity != null;
  const candidateIdentity = current?.identity ? milestoneText(current.identity) : null;
  const candidateDetail = candidateEstablished
    ? `${candidateIdentity} (${current!.state})`
    : current
      ? `the current worktree is not an exact candidate (${current.state}${current.error ? `: ${current.error}` : ""})`
      : "no candidate worktree recorded";

  const standards = milestoneReview(verification, "standards");
  const spec = milestoneReview(verification, "spec");

  // Integrated refs are supervisor-supplied (mandate baseline or stop-time
  // candidate records) and are never verified by this extension.
  const integratedSet = new Set<string>();
  for (const ref of baseline?.integrated ?? []) integratedSet.add(ref);
  for (const entry of state.shutdown?.evidence.candidates ?? []) {
    if (entry.integrated) integratedSet.add(entry.ref);
  }
  const integratedRefs = clipContinuationList([...integratedSet]);

  const blocking = verification.blockingEvidence;
  const blockedRecords = blocking.slice(0, MAX_CONTINUATION_REFS).map((entry) => {
    const record = recordById(verification, entry.id);
    return {
      id: milestoneText(entry.id),
      kind: entry.kind,
      reviewKind: record?.reviewKind ?? null,
      result: record?.reviewResult ?? record?.result ?? null,
      reason: milestoneText(entry.reason),
    };
  });
  const blockedOmitted = Math.max(0, blocking.length - blockedRecords.length);
  const blockedDetail = blocking.length
    ? `blocking evidence: ${blockedRecords
        .map(
          (entry) =>
            `${entry.kind}${entry.reviewKind ? ` ${entry.reviewKind}` : ""}` +
            `${entry.result ? ` ${entry.result}` : ""} ${entry.id}: ${entry.reason}`,
        )
        .join("; ")}${blockedOmitted ? ` (${blockedOmitted} more omitted)` : ""}`
    : "no applicable blocking evidence recorded";

  // A fixture or infrastructure failure is inconclusive: it is neither a pass
  // nor behavioural red evidence, and it never becomes blocking evidence. The
  // predicate is owned by the evidence category itself so every renderer agrees.
  const latestCheck = recordById(verification, verification.checks.latestApplicableId);
  const checkClassification = latestCheck?.classification ?? null;
  const checkEstablished = verification.checks.status === "applicable" && verification.checks.passing === true;
  const checkInconclusive = verification.checks.inconclusive;
  const checkDetail = checkEstablished
    ? `check ${latestCheck?.id ?? "unknown"} (${checkClassification ?? "behavioral-pass"})`
    : checkInconclusive
      ? `inconclusive: latest applicable check ${latestCheck?.id ?? "unknown"} is ${checkClassification}`
      : `checks ${verification.checks.status}` +
        (verification.checks.passing === false ? " (latest applicable check is not a pass)" : "");

  // Superseded means evidence recorded against a different/older candidate:
  // checks, reviews and supervisor acceptance alike. When the current candidate
  // is exact, ANY record naming another identity is superseded — including one
  // taken in another worktree, which otherwise projects as merely `unverified`.
  // A record whose identity matches but whose snapshot artifact failed is NOT
  // superseded: it stays unverified evidence about the current candidate.
  const supersededMatches = (record: ProjectedVerificationRecord): boolean => {
    if (record.carried) return false;
    if (record.kind === "claim") return false;
    if (current?.exact && current.identity != null) return record.candidate.identity !== current.identity;
    return record.status === "stale";
  };
  const supersededReason = (
    record: ProjectedVerificationRecord,
  ): MilestonesProjection["outcomes"]["superseded"]["records"][number]["reason"] =>
    current?.exact && record.candidate.worktree === current.worktree
      ? "stale (same worktree, older candidate)"
      : "different worktree/candidate";
  const supersededAll = verification.records.filter(supersededMatches);
  const supersededShown = supersededAll.slice(-MAX_CONTINUATION_REFS);
  const supersededRecords = supersededShown.map((record) => ({
    id: milestoneText(record.id),
    kind: record.kind,
    reviewKind: record.reviewKind ?? null,
    candidateIdentity: record.candidate.identity ? milestoneText(record.candidate.identity) : null,
    reason: supersededReason(record),
  }));
  // Group by reason so the bounded text still names every record (identities and
  // per-record detail stay in `records`); a flat per-record identity list
  // would clip away the later records for no benefit.
  const supersededGroups = new Map<string, string[]>();
  for (const entry of supersededRecords) {
    const names = supersededGroups.get(entry.reason) ?? [];
    names.push(`${entry.kind} ${entry.id}`);
    supersededGroups.set(entry.reason, names);
  }
  const supersededDetail = supersededAll.length
    ? `evidence bound to another candidate: ${[...supersededGroups]
        .map(([reason, names]) => `${names.join(", ")} (${reason})`)
        .join("; ")}${supersededAll.length > supersededShown.length ? ` (${supersededAll.length - supersededShown.length} more omitted)` : ""}`
    : "no evidence bound to another candidate";

  // Acceptance is established only by an applicable supervisor acceptance
  // record for the exact current candidate PLUS applicable passing checks and
  // both reviews and no blocking evidence. Anything missing is named exactly.
  const acceptanceCategory = verification.acceptance;
  const acceptanceRecord = recordById(verification, acceptanceCategory.latestApplicableId);
  const acceptanceApplicable = acceptanceCategory.status === "applicable";
  // An owner that is gone can no longer report Complete, so its last report
  // must be on record for this exact candidate before the ticket is accepted.
  const ownerLive = state.owner?.status === "active" || state.owner?.status === "retiring";
  const completionCategory = verification.completion;
  const completionEstablished = completionCategory.status === "applicable" && completionCategory.passing === true;
  const completionGap = !ownerLive && !completionEstablished;
  const accepted =
    acceptanceApplicable &&
    checkEstablished &&
    standards.established &&
    spec.established &&
    blocking.length === 0 &&
    !completionGap;

  const missing: string[] = [];
  if (!acceptanceApplicable) {
    missing.push(`an applicable supervisor acceptance record (${acceptanceCategory.status})`);
  }
  if (!current) missing.push("candidate worktree evidence");
  else if (!candidateEstablished) missing.push("an exact current candidate");
  if (!checkEstablished) {
    const checkGap = checkInconclusive
      ? `a conclusive passing check (latest applicable check is inconclusive: ${checkClassification})`
      : missingEvidence("check", verification.checks);
    if (checkGap) missing.push(checkGap);
  }
  if (!standards.established) {
    const standardsGap = missingEvidence("standards review", verification.reviews.standards);
    if (standardsGap) missing.push(standardsGap);
  }
  if (!spec.established) {
    const specGap = missingEvidence("spec review", verification.reviews.spec);
    if (specGap) missing.push(specGap);
  }
  if (blocking.length > 0) {
    missing.push(
      `a resolved blocking record (blocked by ${blocking.map((entry) => milestoneText(entry.id)).join(", ")})`,
    );
  }
  if (completionGap) {
    missing.push(
      `an applicable completion record citing the owner's Complete report (owner ${state.owner?.status ?? "absent"}; ` +
        `completion ${completionCategory.status})`,
    );
  }
  const acceptedDetail = accepted
    ? `acceptance ${acceptanceRecord?.id ?? "record"} against ${candidateIdentity ?? "unknown"} with applicable ` +
      "passing checks, Standards and Spec reviews and no blocking evidence"
    : `missing ${missing.join("; ")}`;

  return {
    authority: "derived-registry-and-verification-evidence",
    lifecycle: "owner lifecycle never sets a milestone",
    authorized: { established: authorized, detail: milestoneText(authorizedDetail) },
    inProgress: {
      established: inProgress,
      detail: milestoneText(
        inProgress
          ? `execution ${state.execution.state} under the reconciled mandate`
          : running
            ? `execution ${state.execution.state} is not authorized`
            : `execution ${state.execution.state}`,
      ),
    },
    candidate: { established: candidateEstablished, candidateIdentity, detail: milestoneText(candidateDetail) },
    checks: {
      established: checkEstablished,
      status: verification.checks.status,
      classification: checkClassification,
      inconclusive: checkInconclusive,
      recordId: latestCheck ? milestoneText(latestCheck.id) : null,
      detail: milestoneText(checkDetail),
    },
    reviewed: {
      established: standards.established && spec.established,
      standards,
      spec,
      detail: milestoneText(
        `standards ${standards.established ? "passed" : "not established"}; spec ${spec.established ? "passed" : "not established"}`,
      ),
    },
    integrated: {
      established: integratedRefs.items.length > 0,
      authority: "supervisor-supplied-unverified",
      refs: integratedRefs.items,
      omitted: integratedRefs.omitted,
      detail: milestoneText(
        integratedRefs.items.length > 0
          ? `${integratedRefs.items.length} supervisor-supplied ref(s), unverified`
          : "no integrated refs recorded by the supervisor",
      ),
    },
    accepted: {
      established: accepted,
      missing: accepted ? [] : missing.slice(0, MAX_CONTINUATION_LIMITATIONS).map((entry) => milestoneText(entry)),
      detail: milestoneText(acceptedDetail),
    },
    outcomes: {
      blocked: {
        reported: blocking.length > 0,
        records: blockedRecords,
        omitted: blockedOmitted,
        detail: milestoneText(blockedDetail),
      },
      stopped: {
        // Only a settled execution is stopped; a requested-but-unresolved stop
        // must never be reported as a completed stop.
        reported: state.execution.state === "stopped",
        executionState: state.execution.state,
        detail: milestoneText(
          state.execution.state === "stop_requested"
            ? `execution stop_requested (stop requested, not stopped)`
            : `execution ${state.execution.state}`,
        ),
      },
      superseded: {
        reported: supersededAll.length > 0,
        records: supersededRecords,
        omitted: Math.max(0, supersededAll.length - supersededShown.length),
        detail: milestoneText(supersededDetail),
      },
    },
    note:
      "Milestones are derived from registry mandate/execution state plus candidate-bound verification evidence. Owner lifecycle " +
      "(adopted/exited/active) and worker terminal status never set any milestone. Worker claims, contract approval, " +
      "documentation-only integration refs, an earlier green candidate, and aggregate test totals never establish reviewed or " +
      "accepted: accepted additionally requires an applicable supervisor acceptance record for the exact current candidate that " +
      "co-exists with applicable passing checks and Standards/Spec reviews and no blocking evidence.",
  };
}
