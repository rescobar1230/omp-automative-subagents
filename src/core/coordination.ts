/**
 * Phase 3 coordination deep module — durable implementation registry.
 *
 * This module owns everything that must survive a fresh orchestrator session:
 *
 *   - the managed implementation identity and its supervisor authority,
 *   - ownership generations/leases for the single active orchestrator,
 *   - the handover journal (prepared → committed → adopted / cancelled / failed),
 *   - a worker inventory sufficient to reattach live watchers without restarting
 *     workers (surface, session file, activity/context files, saved sandbox),
 *   - a durable pending-event ledger for worker results, questions, and context
 *     warnings.
 *
 * There is deliberately no Pi, omp, or UI import here: the host adapter
 * supplies those, and tests drive this module directly with temporary
 * coordination directories and injected failure seams.
 *
 * Durability model: every mutation runs under an exclusive lock file, re-reads
 * the latest state inside the lock, validates it, writes a backup, then swaps a
 * temp file into place with rename. Concurrent writers therefore serialize
 * instead of overwriting each other. A busy lock is retried briefly; a stale or
 * corrupt state fails closed with a typed, recoverable error. Nothing here ever
 * silently resets ownership.
 */
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isCompleteSubagentLoadout, type SubagentLoadout } from "./session.ts";
import type { OwnerIdentity } from "./owner-identity.ts";
import { validateVerificationLedger, type VerificationLedger } from "./verification.ts";

// ── Constants ────────────────────────────────────────────────────────────────

/**
 * Schema version written by this runtime.
 *
 * - Version 2 adds durable execution authority (`execution`).
 * - Version 3 adds bounded shutdown accounting (`shutdown`) plus a monotonic
 *   registry `revision`, so an older writer cannot silently drop worker
 *   dispositions or stop evidence.
 * - Version 4 adds the candidate-bound verification ledger (`verification`).
 *   Its absence in older schemas means "no records", never a pass.
 * - Version 5 adds the structured execution mandate (`mandate`): a
 *   supervisor-supplied baseline packet plus the exact fresh-owner
 *   reconciliation that authorizes dispatch.
 * - Version 6 adds the append-only execution restart history
 *   (`execution.history`) written by an explicit supervisor restart, so a
 *   restart authorization and the stop/shutdown evidence it superseded are
 *   never dropped by a later write. Stop records also capture the mandate
 *   revision that was current at stop time.
 * - Version 7 adds durable owner requests (`requests`): relay and slice-ready
 *   messages filed by the exact current owner. Stop records also snapshot the
 *   running-worker addresses named in the issued stop instruction
 *   (`issuedWorkerPaths`), so delivery matching survives a worker that finishes
 *   or starts between the stop and the supervisor's write. An older writer that
 *   could not read this schema fails closed instead of silently dropping them.
 *
 * Versions 1–6 remain readable and are upgraded on the next durable mutation;
 * version 4 is legacy only for missing `mandate`, and pre-v6 stop records lack
 * `mandateRevisionAtStop` (unknown, so restart fails closed). Pre-snapshot stop
 * records lack `issuedWorkerPaths`; the delivery hook falls back to the live
 * running-worker set for them. Absence of a mandate in a supported legacy
 * schema never grants new dispatch authority to a fresh owner, and absence of
 * history means no restart was ever authorized.
 */
const STATE_VERSION = 7;
const SUPPORTED_STATE_VERSIONS: readonly number[] = [1, 2, 3, 4, 5, 6, STATE_VERSION];

function isSupportedStateVersion(value: unknown): value is number {
  return typeof value === "number" && SUPPORTED_STATE_VERSIONS.includes(value);
}
/** Longest implementation identity the registry accepts. */
export const IMPLEMENTATION_ID_MAX_LENGTH = 64;
const IMPLEMENTATION_ID_RE = new RegExp(
  `^[A-Za-z0-9][A-Za-z0-9._-]{0,${IMPLEMENTATION_ID_MAX_LENGTH - 1}}$`,
);
const LOCK_STALE_MS = 30_000;
const LOCK_RETRY_MS = 25;
const LOCK_RETRY_ATTEMPTS = 40; // ~1s of serialized contention before giving up
const MAX_CHECKPOINT_CHARS = 24_000;
const MAX_DELIVERED_EVENTS = 256;
const MAX_OWNER_HISTORY = 8;
const MAX_HANDOVER_HISTORY = 16;
/**
 * Bounded resolved slice-ready history. Pending requests and every resolved
 * relay are never pruned: status must list every relayed message.
 */
const MAX_RESOLVED_REQUESTS = 128;
/** Owner-supplied relay body bound; also the slice-ready issue reference bound. */
const MAX_REQUEST_BODY_CHARS = 8_000;
/** Bounded append-only restart authorizations; oldest entries are pruned. */
const MAX_EXECUTION_HISTORY = 16;
const MAX_TEXT_CHARS = 2_000;
const MAX_WORKER_DISPOSITIONS = 512;
const MAX_SHUTDOWN_REFS = 100;
const MAX_SHUTDOWN_GAPS = 100;
const MAX_SHUTDOWN_REF_CHARS = 500;
const MAX_SHUTDOWN_GAP_CHARS = 1_000;
const MAX_SHUTDOWN_DETAIL_CHARS = 1_000;

// Mandate packets are supervisor input, but still bounded: a fresh context
// receives a summary, not an unbounded policy document.
const MAX_MANDATE_TEXT_CHARS = 1_000;
const MAX_MANDATE_REFS = 100;
const MAX_MANDATE_CONTRACTS = 100;
const MAX_MANDATE_ASSIGNMENTS = 512;
/**
 * Write-time and read-time bound for the derived carry-forward list.
 *
 * A new revision carries the union of the prior revision's stored
 * `unresolvedChoices` (limited to `MAX_MANDATE_REFS`, 100) and stored
 * `carriedForwardChoices` (limited to `MAX_MANDATE_CARRIED_CHOICES`, 200), minus
 * anything the new revision decides or re-lists. One derivation can therefore
 * reach 300 entries. `setMandateBaseline` rejects any write whose derived list
 * exceeds 200 (rather than truncating it, because silently dropping a carried
 * choice would clear a consequential choice); the read path applies the same
 * 200 bound, so an over-bound list is never persisted. The limit is deliberately
 * the write limit and the read limit at once: both paths agree, and neither
 * trusts a larger stored list.
 */
const MAX_MANDATE_CARRIED_CHOICES = MAX_MANDATE_REFS * 2;
/** Runs named inline in a dispatch-fence reason before summarizing the rest. */
const MAX_MANDATE_REASON_RUNS = 10;

// ── Errors ───────────────────────────────────────────────────────────────────

export type CoordinationErrorCode =
  | "invalid"
  | "not-found"
  | "exists"
  | "busy"
  | "stale-lock"
  | "corrupt"
  | "conflict"
  | "forbidden"
  | "stale-generation"
  | "not-ready"
  | "unsupported";

export class CoordinationError extends Error {
  readonly code: CoordinationErrorCode;
  readonly recoverable: boolean;
  readonly hint: string | undefined;

  constructor(
    code: CoordinationErrorCode,
    message: string,
    options: { recoverable?: boolean; hint?: string; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "CoordinationError";
    this.code = code;
    this.recoverable = options.recoverable ?? true;
    this.hint = options.hint;
  }
}

// ── IO adapter (injectable for failure tests) ────────────────────────────────

export interface CoordinationIo {
  now(): number;
  pid(): number;
  isProcessAlive(pid: number): boolean;
  ensureDir(path: string): void;
  exists(path: string): boolean;
  readFile(path: string): string | null;
  readDir(path: string): string[];
  createExclusive(path: string, contents: string): boolean;
  writeAtomic(path: string, contents: string): void;
  remove(path: string): void;
  mtimeMs(path: string): number | null;
  size(path: string): number | null;
}

function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code === "EPERM";
  }
}

export const nodeCoordinationIo: CoordinationIo = {
  now: () => Date.now(),
  pid: () => process.pid,
  isProcessAlive: defaultIsProcessAlive,
  ensureDir(path) {
    mkdirSync(path, { recursive: true });
  },
  exists: (path) => existsSync(path),
  readFile(path) {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return null;
    }
  },
  readDir(path) {
    try {
      return readdirSync(path);
    } catch {
      return [];
    }
  },
  createExclusive(path, contents) {
    // Publish a fully-written lock atomically: a competitor must never observe
    // an empty/partial lock file and misclassify a live writer as stale.
    const temp = `${path}.tmp-${process.pid}-${Math.random().toString(16).slice(2, 10)}`;
    let fd: number | undefined;
    try {
      fd = openSync(temp, "wx", 0o600);
      writeSync(fd, contents);
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      linkSync(temp, path);
      return true;
    } catch (error: any) {
      if (error?.code === "EEXIST") return false;
      throw error;
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          /* ignore */
        }
      }
      try {
        unlinkSync(temp);
      } catch {
        /* ignore */
      }
    }
  },
  writeAtomic(path, contents) {
    const temp = `${path}.tmp-${process.pid}-${Math.random().toString(16).slice(2, 10)}`;
    let fd: number | undefined;
    try {
      fd = openSync(temp, "wx", 0o600);
      writeSync(fd, contents);
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(temp, path);
    } catch (error) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          /* ignore */
        }
      }
      try {
        unlinkSync(temp);
      } catch {
        /* ignore */
      }
      throw error;
    }
  },
  remove(path) {
    try {
      unlinkSync(path);
    } catch {
      /* ignore */
    }
  },
  mtimeMs(path) {
    try {
      return statSync(path).mtimeMs;
    } catch {
      return null;
    }
  },
  size(path) {
    try {
      return statSync(path).size;
    } catch {
      return null;
    }
  },
};

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    /* fall back to a busy wait only if atomics are unavailable */
    const end = Date.now() + ms;
    while (Date.now() < end) {
      /* spin */
    }
  }
}

// ── Paths ────────────────────────────────────────────────────────────────────

export interface CoordinationPaths {
  coordinationDir: string;
  implementationDir: string;
  statePath: string;
  backupPath: string;
  lockPath: string;
  checkpointsDir: string;
  corruptDir: string;
  /** Derived projection of durable shutdown accounting; never an authority. */
  shutdownManifestPath: string;
}

/**
 * Default coordination root: `~/.omp/agent/coordination/`. Implementations
 * live under `<root>/implementations/<id>/`.
 */
export function defaultCoordinationDir(home: string = homedir()): string {
  return join(home, ".omp", "agent", "coordination");
}

export function assertImplementationId(id: unknown): string {
  if (typeof id !== "string" || !IMPLEMENTATION_ID_RE.test(id)) {
    throw new CoordinationError(
      "invalid",
      `Invalid implementation identity ${JSON.stringify(id)}. Use 1-${IMPLEMENTATION_ID_MAX_LENGTH} characters of A-Z a-z 0-9 . _ - (must start alphanumeric).`,
      { recoverable: false },
    );
  }
  return id;
}

export function coordinationPaths(coordinationDir: string, implementationId: string): CoordinationPaths {
  if (typeof coordinationDir !== "string" || !coordinationDir.trim()) {
    throw new CoordinationError("invalid", "A coordination directory is required.", { recoverable: false });
  }
  if (!isAbsolute(coordinationDir)) {
    throw new CoordinationError(
      "invalid",
      `Coordination directory must be an absolute path (got ${JSON.stringify(coordinationDir)}).`,
      { recoverable: false },
    );
  }
  const id = assertImplementationId(implementationId);
  const implementationDir = join(coordinationDir, "implementations", id);
  return {
    coordinationDir,
    implementationDir,
    statePath: join(implementationDir, "state.json"),
    backupPath: join(implementationDir, "state.json.bak"),
    lockPath: join(implementationDir, "state.lock"),
    checkpointsDir: join(implementationDir, "checkpoints"),
    corruptDir: join(implementationDir, "corrupt"),
    shutdownManifestPath: join(implementationDir, "shutdown-manifest.json"),
  };
}

/**
 * Every implementation id under `<coordinationDir>/implementations`, sorted.
 * A missing directory means no implementations; any other error rethrows.
 */
export function listImplementationIds(coordinationDir: string): string[] {
  try {
    return readdirSync(join(coordinationDir, "implementations")).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

// ── State shapes ─────────────────────────────────────────────────────────────

/**
 * Every owner lease status the registry may record. Kept as one exported
 * tuple so the validator, projections, and tests share a single vocabulary
 * instead of restating the union.
 */
export const OWNER_STATUSES = ["active", "retiring", "pending_adoption", "paused", "exited"] as const;
export type OwnerStatus = (typeof OWNER_STATUSES)[number];
export type HandoverPhase = "prepared" | "committed" | "adopted" | "cancelled" | "failed";
/**
 * How a handover journal came to exist. A normal handover is prepared by an
 * explicit/automatic request against a LIVE owner and needs that owner's own
 * generation-tied acknowledgement. An owner-recovery journal is synthesized by
 * the harness for a confirmed exited owner: there is no live owner to
 * acknowledge, so it carries no fake readiness and cancellation must restore
 * the exited lease instead of resurrecting it.
 */
export type HandoverOrigin = "manual" | "owner-recovery";
export type WorkerStatus = "running" | "finished";
export type EventKind = "result" | "question" | "context_warning";
export type EventState = "pending" | "claimed" | "delivered" | "uncertain";

/**
 * Execution authority is deliberately separate from owner lifecycle and the
 * handover journal. A running owner can be stopped without pretending it exited,
 * and a transfer in flight cannot quietly re-authorize work that was stopped.
 */
export type ExecutionState = "running" | "stop_requested" | "stopped";
/**
 * Outcome of the single shutdown coordination message. `sending` is durable
 * evidence that an external effect may have crossed the send boundary; it is
 * never silently retried or reported as cancelled.
 */
export type StopShutdownState = "sending" | "delivered" | "uncertain" | "failed" | "not_sent";

/** Immutable supervisor provenance for the original stop request. */
export interface StopRecord {
  supervisorSessionId: string;
  supervisorSessionFile: string | null;
  reason: string | null;
  /** Original request time; repeated requests never overwrite it. */
  requestedAt: number;
  /**
   * Mandate baseline revision current when the stop was requested, or null when
   * no baseline existed. Pre-v6 stop records lack this field and are read as
   * unknown (null), which makes a restart require a baseline recorded at or
   * after the stop instead of trusting an unproven renewal.
   */
  mandateRevisionAtStop: number | null;
  /**
   * Running-worker addresses named in the issued stop instruction, snapshotted
   * in the same transaction as the stop intent. A worker that finishes or
   * starts before the supervisor sends the instruction must not change which
   * write counts as delivery. Null on stop records written before this field
   * existed; their delivery falls back to the live running-worker set.
   */
  issuedWorkerPaths: string[] | null;
}

/**
 * One run's shutdown disposition archived at restart time, including its
 * delivery and terminal evidence. `disposition` is the conclusion observed at
 * that moment, so the history stays readable after the live inventory changes.
 */
export interface ExecutionRestartWorkerDisposition {
  workerId: string;
  runId: string;
  name: string;
  disposition: WorkerDisposition;
  deliveryState: StopShutdownState | null;
  deliveryError: string | null;
  terminalAt: number | null;
  terminalProvenance: "result_event" | "worker_status" | null;
  terminalResultEventId: string | null;
}

/**
 * Bounded worker accounting archived with a restart authorization. The full
 * per-run dispositions and supervisor-supplied stop evidence are preserved so a
 * restart never drops the stop's reporting context; bounds match the live
 * accounting record.
 */
export interface ExecutionRestartAccounting {
  kind: "final" | "incomplete";
  workerCount: number;
  dispositions: ExecutionRestartWorkerDisposition[];
  evidence: ShutdownEvidence;
}

/**
 * Supervisor restart authorization. Restarting is never implicit: one record
 * cites the renewed mandate baseline, who authorized it, and the exact stop and
 * shutdown evidence it superseded. Records are append-only and bounded; a later
 * stop/restart cycle never rewrites or erases an earlier authorization.
 */
export interface ExecutionRestartAuthorization {
  authorizationId: string;
  at: number;
  supervisorSessionId: string;
  supervisorSessionFile: string | null;
  reason: string;
  /** The renewed baseline revision/digest this restart cited. */
  mandateRevision: number;
  mandateDigest: string;
  /** Archived stop provenance (with the mandate revision at stop time). */
  priorStop: StopRecord;
  /** Archived shutdown-message evidence at restart time; no resend is implied. */
  priorShutdown: StopShutdownRecord | null;
  /**
   * Archived bounded worker accounting and supervisor-supplied stop evidence at
   * restart time. Null only when the stop predates worker accounting and no
   * reconstruction was possible.
   */
  priorAccounting: ExecutionRestartAccounting | null;
}

export interface StopShutdownRecord {
  state: StopShutdownState;
  at: number;
  targetSessionFile: string | null;
  error: string | null;
}

export interface ExecutionRecord {
  state: ExecutionState;
  /** Present exactly when execution is stop_requested/stopped. */
  stop: StopRecord | null;
  /** Bounded shutdown-message evidence; not a cancellation promise. */
  shutdown: StopShutdownRecord | null;
  /** Append-only restart authorizations; survives later stops and restarts. */
  history: ExecutionRestartAuthorization[];
  updatedAt: number;
}

// ── Owner requests (relay / slice-ready) ─────────────────────────────────────

/** What a managed owner asks its supervisor to do. */
export type RequestKind = "relay" | "slice-ready";
/** Durable request state. Terminal states never resurface. */
export type RequestState = "pending" | "delivered" | "declined";
/**
 * Delivery evidence for a relay. `sending` is durable proof the supervisor's
 * `write` crossed its call boundary, so a reload never resends it whatever the
 * unknown outcome; `failed` is terminal evidence and never retried. A transport
 * failure is recorded here, never as the supervisor's decline reason.
 */
export type RequestDeliveryState = "sending" | "delivered" | "failed";

export interface RequestDeliveryRecord {
  state: RequestDeliveryState;
  at: number;
  targetPath: string | null;
  /** Transport failure text for a `failed` send; distinct from `declineReason`. */
  error: string | null;
}

/**
 * One owner-to-supervisor request. The record lives in the filing owner's
 * implementation registry, so it survives owner stop, restart, and reload. A
 * relay names the target *implementation*, never an agent session; its delivery
 * address is resolved from that implementation's current owner.
 */
export interface RequestRecord {
  id: string;
  kind: RequestKind;
  sourceImplementationId: string;
  /** Owner generation that filed the request. */
  generation: number;
  /** The relay target implementation; null for slice-ready. */
  targetImplementationId: string | null;
  /** Relay message body, or the slice-ready Blueprint issue reference. */
  body: string;
  state: RequestState;
  createdAt: number;
  updatedAt: number;
  delivery: RequestDeliveryRecord | null;
  deliveredAt: number | null;
  declinedAt: number | null;
  /**
   * The supervisor's own decline reason. A transport failure is never copied
   * here; it stays in `delivery.error`, so "declined" and "the write failed"
   * keep separate evidence.
   */
  declineReason: string | null;
}

// ── Mandate (supervisor scope + fresh-owner reconciliation) ─────────────────

/**
 * One exact approved contract identity. `id` is the contract's stable name and
 * `revision` is the approved revision. A newer draft is a different identity,
 * never an implicit approval.
 */
export interface MandateContractIdentity {
  id: string;
  revision: string;
}

/** A retained worker's bounded assignment in the approved mandate. */
export interface MandateWorkerAssignment {
  workerId: string;
  assignment: string;
}

/**
 * The supervisor-supplied baseline packet. It records what the supervisor says
 * is approved; it does not infer semantic approval from narrative prose and it
 * carries no scope-bearing fields that a fresh owner could widen.
 */
export interface MandateBaseline {
  /** Monotonic packet revision. Any replacement invalidates reconciliation. */
  revision: number;
  /** SHA-256 digest of the canonical packet payload (excluding provenance). */
  digest: string;
  briefRef: string;
  frontierRef: string;
  /** Contract identities the approved frontier composes; must be a subset of contracts. */
  frontierContractIds: string[];
  contracts: MandateContractIdentity[];
  decisions: string[];
  unresolvedChoices: string[];
  /**
   * Derived, never supervisor input: choices that were unresolved in an earlier
   * revision and are neither re-listed as unresolved nor recorded as a decision
   * in this one. Revisions replace the packet wholesale, so without this list an
   * omission would silently clear a consequential choice. Cleared only by
   * recording the exact reference in `decisions` (or re-listing it as
   * unresolved). Included in the digest so it cannot be hand-edited away.
   */
  carriedForwardChoices: string[];
  integrated: string[];
  candidates: string[];
  assignments: MandateWorkerAssignment[];
  nextActions: string[];
  exclusions: string[];
  setAt: number;
  setBySessionId: string;
  setBySessionFile: string | null;
}

/**
 * Exact retained worker run covered by a reconciliation. Assignment is keyed by
 * worker id, but coverage is captured per run so a resumed/new run is visibly
 * uncovered rather than silently inheriting an old acknowledgement.
 */
export interface MandateWorkerRun {
  workerId: string;
  runId: string;
}

/**
 * An exact owner's acknowledgement of one baseline revision. It is bound to the
 * durable owner generation/session/runtime plus the exact baseline
 * revision/digest, so replacing the packet, transferring ownership, or changing
 * the process runtime makes it stale rather than silently carrying authority
 * forward. `workerRuns` is the exact running set covered at acknowledgement.
 */
export interface MandateReconciliation {
  generation: number;
  sessionFile: string;
  runtimeId: string;
  baselineRevision: number;
  baselineDigest: string;
  reconciledAt: number;
  workerRuns: MandateWorkerRun[];
}

export interface MandateRecord {
  baseline: MandateBaseline | null;
  reconciliation: MandateReconciliation | null;
}

/**
 * Pure dispatch-gate evaluation. `not-applicable` preserves established
 * behavior for an initial owner with no recorded mandate; an adopted fresh
 * owner (or any registry carrying a baseline) must be valid and reconciled.
 */
export type MandateGateStatus =
  | "not-applicable"
  | "missing"
  | "conflicts"
  | "unreconciled"
  | "stale-reconciliation"
  | "reconciled";

export type MandateAssignmentCoverage = "not-reconciled" | "complete" | "changed";

export interface MandateDispatchEvaluation {
  applies: boolean;
  status: MandateGateStatus;
  dispatchAllowed: boolean;
  reasons: string[];
  conflicts: string[];
  baselineRevision: number | null;
  baselineDigest: string | null;
  reconciliation: MandateReconciliation | null;
  unassignedRunningWorkerIds: string[];
  assignmentCoverage: MandateAssignmentCoverage;
  uncoveredRunningWorkers: MandateWorkerRun[];
}

// ── Shutdown accounting (workers only) ───────────────────────────────────────

/**
 * Worker accounting is deliberately separate from owner lifecycle and from the
 * single owner shutdown message. A stop is only "stopped" once every worker has
 * terminal evidence; a delivered shutdown message alone is not completion.
 */
export type WorkerDisposition = "pending" | "requested" | "terminal" | "unreachable";

/** Per-run shutdown-message evidence. `sending` may be left by a crash. */
export interface WorkerShutdownDelivery {
  state: StopShutdownState;
  at: number;
  targetSessionFile: string | null;
  error: string | null;
}

/** Observed terminal evidence for exactly one worker run. */
export interface WorkerTerminalEvidence {
  at: number;
  source: "finished";
  /**
   * How terminality was proven. A durable result event for this exact run is
   * strong proof that survives event-history pruning; a worker status flip is
   * weak and can be contradicted by newer inventory.
   */
  provenance: "result_event" | "worker_status";
  /** Exact run this proof belongs to (never inferred from a name). */
  runId: string;
  resultEventId: string | null;
}

/**
 * Evidence is bound to the durable worker identity AND its exact run id. A
 * worker that is resumed gets a new run and therefore a new disposition; old
 * evidence remains inspectable history.
 */
export interface WorkerShutdownDispositionRecord {
  workerId: string;
  runId: string;
  name: string;
  delivery: WorkerShutdownDelivery | null;
  terminal: WorkerTerminalEvidence | null;
  updatedAt: number;
}

export interface ShutdownCandidateRef {
  ref: string;
  integrated: boolean;
  note: string | null;
}

export interface ShutdownDirtyWorktreeRef {
  path: string;
  detail: string | null;
}

/** Supervisor-supplied references; unverified by this extension. */
export interface ShutdownEvidenceInput {
  candidates?: Array<{ ref: string; integrated: boolean; note?: string | null }>;
  dirtyWorktrees?: Array<{ path: string; detail?: string | null }>;
  checkGaps?: string[];
  reviewGaps?: string[];
}

export interface ShutdownEvidence {
  candidates: ShutdownCandidateRef[];
  dirtyWorktrees: ShutdownDirtyWorktreeRef[];
  checkGaps: string[];
  reviewGaps: string[];
}

/** Durable accounting. This record — never the JSON file — is the authority. */
export interface ShutdownAccountingRecord {
  scope: "worker-accounting";
  workers: WorkerShutdownDispositionRecord[];
  evidence: ShutdownEvidence;
  updatedAt: number;
}

export interface ReadyAck {
  handoverId: string;
  generation: number;
  checkpointPath: string;
  summary: string | null;
  pendingWork: string | null;
  acknowledgedAt: number;
  runtimePid: number;
}

export interface AdoptionAck {
  handoverId: string;
  generation: number;
  sessionFile: string;
  sessionId: string | null;
  surface: string | null;
  adoptedAt: number;
  workerIds: string[];
}

/**
 * Who recorded an exit observation. `unknown` exists so an absent source is a
 * validated value rather than an untyped string. `lifecycle` is omp's
 * `task:subagent:lifecycle` status (plan §4.5); `watcher` and
 * `session-shutdown` are pi-era observers, still readable from old records but
 * no longer produced by the omp adapter.
 */
export const OWNER_EXIT_SOURCES = ["watcher", "session-shutdown", "lifecycle", "unknown"] as const;
export type OwnerExitSource = (typeof OWNER_EXIT_SOURCES)[number];
/**
 * Which observed evidence produced the exit record. A `done` sidecar is not an
 * error. The `lifecycle-*` values are omp lifecycle statuses (K3); the others
 * are pi tmux evidence, kept readable for old records but no longer produced.
 */
export const OWNER_EXIT_REASONS = [
  "sentinel",
  "exit-sidecar-error",
  "exit-sidecar-done",
  "watcher-error",
  "lifecycle-completed",
  "lifecycle-failed",
  "lifecycle-aborted",
] as const;
export type OwnerExitReason = (typeof OWNER_EXIT_REASONS)[number];
/** Bounded list of observers that contributed to one exit record. */
export const MAX_OWNER_EXIT_OBSERVERS = 3;

/**
 * Bounded, reporting-only evidence for how a managed owner's process ended.
 *
 * Every field is observed or explicitly unknown (`null`); nothing here is a
 * diagnosis of the cause, and the record never changes dispatch, recovery, or
 * replacement authority. An absent record means every field is unknown.
 */
export interface OwnerExitDiagnostics {
  observedAt: number;
  /** The observer that recorded this exit first; `unknown` when none was seen. */
  source: OwnerExitSource;
  /**
   * Every observer that contributed to this one exit record, in first-seen
   * order and deduplicated (at most `MAX_OWNER_EXIT_OBSERVERS`). A later
   * observer may fill fields the first observer could not observe; it never
   * overwrites one.
   */
  observedBy: OwnerExitSource[];
  /** The owner lease status immediately before this exit was recorded. */
  lifecycleState: OwnerStatus | null;
  /**
   * Present only when the reason is `sentinel`, i.e. a real shell exit status
   * read from `__SUBAGENT_DONE_<n>__`. The `.exit` sidecar and watcher-failure
   * paths synthesize a status in code, so reporting theirs here would be a
   * fabricated exit code; they stay null.
   */
  exitCode: number | null;
  /** No exit signal is observable today, so this stays null unless one is seen. */
  signal: string | null;
  /**
   * Which observed evidence exists. A `done` sidecar is a clean completion, not
   * an error, so it gets its own value.
   */
  reason: OwnerExitReason | null;
  /**
   * Fact-based expectation, never a diagnosis: `true` only when durable stop
   * intent exists *and* the owner shutdown message was delivered to this
   * owner's session, `false` when execution was running with no prepared
   * handover, and `null` whenever those facts do not decide it.
   */
  expected: boolean | null;
  /** Run identity the activity snapshot belonged to, when it was readable. */
  lastRunId: string | null;
  /** Last tool the activity snapshot reported, when it was readable. */
  lastTool: string | null;
  /** Clipped, single-line, credential-redacted excerpt of the exit evidence. */
  message: string | null;
}

/**
 * What an exit observer actually saw. `markOwnerExited` derives the rest
 * (`observedAt`, `lifecycleState`, `expected`) from durable state so the
 * fact-based expectation rule lives in exactly one place.
 */
export interface OwnerExitEvidence {
  source: OwnerExitSource;
  exitCode?: number | null;
  signal?: string | null;
  reason?: OwnerExitReason | null;
  lastRunId?: string | null;
  lastTool?: string | null;
  message?: string | null;
}

/**
 * Where a retired owner pane's cleanup stands. `closing` is the only resumable
 * value: it means the pane was never proven closed, so a reload reconciles by
 * re-probing its identity instead of trusting the record. `closed`, `retained`,
 * and `failed` are outcomes (evidence), never retryable intents.
 */
export const PANE_CLEANUP_STATUSES = ["closing", "closed", "retained", "failed"] as const;
export type PaneCleanupStatus = (typeof PANE_CLEANUP_STATUSES)[number];

/** True for the cleanup outcomes that must never be rewritten or replayed. */
export function isTerminalPaneCleanup(status: PaneCleanupStatus): boolean {
  return status === "closed" || status === "retained" || status === "failed";
}

/**
 * Durable, bounded evidence of what happened to a handover's outgoing pane.
 *
 * Additive and optional (no schema version bump): a runtime that drops it
 * re-derives the outcome from the adopted phase plus a current-identity probe,
 * which fails closed. `surface`/`reason` are reporting only; the current
 * identity probe — never this record — is what authorizes a close.
 */
export interface PaneCleanupRecord {
  status: PaneCleanupStatus;
  surface: string | null;
  reason: string | null;
  at: number;
  attempts: number;
}

export interface OwnerLease {
  generation: number;
  status: OwnerStatus;
  name: string;
  agent: string | null;
  /** Supervisor-side running-subagent id (correlates the activity snapshot). */
  runtimeId: string;
  surface: string;
  sessionFile: string;
  sessionId: string | null;
  activityFile: string | null;
  contextStateFile: string | null;
  /** The original task/brief handed to this owner. */
  task: string;
  /** The exact resolved sandbox saved at launch — replay, never re-derive. */
  loadout: SubagentLoadout | null;
  startedAt: number;
  ready: ReadyAck | null;
  adoption: AdoptionAck | null;
  /** Durable fresh-owner launch boundary for at-most-once recovery. */
  launchState: "pending" | "sending" | "sent" | "uncertain";
  /**
   * omp identity observed when this owner's session started. Absent for owners
   * whose identity was not observed.
   */
  ownerIdentity?: OwnerIdentity;
  /** Present only after an observed exit; absent means every field is unknown. */
  exitDiagnostics?: OwnerExitDiagnostics;
}

export interface WorkerRecord {
  workerId: string;
  /** Per-run identity; distinct from the stable workerId and conversation id. */
  runId: string;
  /** Run's runtime identity: pi PI_SUBAGENT_ID, or the omp lifecycle agent id. */
  runtimeId: string;
  name: string;
  agent: string | null;
  task: string;
  /** pi pane surface; null for omp workers, which have no pane (K4). */
  surface: string | null;
  sessionFile: string;
  /** Canonical session header id only; never fabricated from a name. */
  sessionId: string | null;
  activityFile: string | null;
  contextStateFile: string | null;
  loadout: SubagentLoadout | null;
  status: WorkerStatus;
  ownerGeneration: number;
  spawnedByWorkerId: string | null;
  /** pi host fields below are null for omp workers (K4). */
  interactive: boolean | null;
  cli: string | null;
  sentinelFile: string | null;
  entryCountAtRunStart: number | null;
  startedAt: number;
  finishedAt: number | null;
  lastResultEventId: string | null;
}

export interface HandoverRecord {
  id: string;
  phase: HandoverPhase;
  /** Manual/checkpoint transfer vs synthesized exited-owner recovery. */
  origin: HandoverOrigin;
  reason: string | null;
  fromGeneration: number;
  toGeneration: number;
  requestedAt: number;
  updatedAt: number;
  checkpointPath: string | null;
  fromOwner: OwnerLease;
  toOwner: OwnerLease | null;
  readyAck: ReadyAck | null;
  adoptionAck: AdoptionAck | null;
  /** Durable retirement status of the outgoing owner's pane (#12). */
  paneCleanup?: PaneCleanupRecord;
  error: string | null;
}

/** The only automatic handover trigger currently supported. */
export type ContextHandoverTrigger = "context-threshold";

/**
 * Durable, exactly-scoped evidence that a handover was started automatically
 * because the current owner's measured context reached the user-authorized
 * threshold.
 *
 * It is written in the same transaction as the prepared handover journal, so a
 * crash/reload can neither lose the intent nor start a second handover. It is
 * scoped to the exact owner identity (generation + session file + runtime id),
 * because a generation label alone is never authority.
 *
 * The intent deliberately carries no state machine of its own: the handover
 * journal owns progress. The runtime only uses it to (a) take the automatic
 * commit path for *this* handover, and (b) refuse a second automatic trigger for
 * the same owner generation.
 */
export interface ContextHandoverIntent {
  trigger: ContextHandoverTrigger;
  handoverId: string;
  /** Owner generation whose measured context crossed the threshold. */
  generation: number;
  sessionFile: string;
  runtimeId: string;
  sessionId: string | null;
  /** The validated estimated context tokens that triggered it (never billed totals). */
  tokens: number;
  contextWindow: number;
  observedAt: number;
  triggeredAt: number;
}

export interface EventClaim {
  generation: number;
  token: string;
  at: number;
}

export interface QuestionResponse {
  state: "open" | "answered";
  answeredAt: number | null;
  answeredByGeneration: number | null;
}

export interface PendingEvent {
  id: string;
  kind: EventKind;
  workerId: string;
  name: string;
  runId: string | null;
  ownerGeneration: number;
  createdAt: number;
  state: EventState;
  claim: EventClaim | null;
  attempts: number;
  deliveredAt: number | null;
  /** Which owner generation last received this event (question replay guard). */
  lastDeliveredGeneration: number | null;
  lastError: string | null;
  /** Question lifecycle; null for result/context events. */
  response: QuestionResponse | null;
  payload: Record<string, unknown>;
}

export interface ImplementationState {
  version: typeof STATE_VERSION;
  implementationId: string;
  coordinationDir: string;
  supervisorSessionId: string;
  supervisorSessionFile: string | null;
  createdAt: number;
  updatedAt: number;
  /** Monotonic generation high-water; never lowered by history pruning. */
  generationHighWater: number;
  /** Monotonic durable revision; incremented on every persisted mutation. */
  revision: number;
  /** Durable execution authority, distinct from owner status and handover phase. */
  execution: ExecutionRecord;
  /** Bounded worker shutdown accounting, present only after a stop intent. */
  shutdown: ShutdownAccountingRecord | null;
  /** Candidate-bound verification records; null means none were ever recorded. */
  verification: VerificationLedger | null;
  /**
   * Structured execution mandate: supervisor-supplied scope plus the exact
   * owner reconciliation that authorizes fresh-owner dispatch. Null means no
   * mandate has been recorded (legacy behavior for a non-adopted owner).
   */
  mandate: MandateRecord | null;
  /** Authorized exact-current-owner startup/adoption failure evidence. */
  runtimeError: {
    generation: number;
    sessionFile: string;
    runtimeId: string;
    phase: string;
    message: string;
    at: number;
  } | null;
  owner: OwnerLease | null;
  previousOwners: OwnerLease[];
  workers: Record<string, WorkerRecord>;
  handover: HandoverRecord | null;
  /** Durable automatic-trigger intent scoped to the owner generation. */
  contextHandover: ContextHandoverIntent | null;
  handoverHistory: Array<Pick<HandoverRecord, "id" | "phase" | "fromGeneration" | "toGeneration" | "requestedAt" | "updatedAt">>;
  events: PendingEvent[];
  /** Durable owner-to-supervisor requests; absent in older registries means none. */
  requests: RequestRecord[];
  lastError: { code: string; message: string; at: number } | null;
}

// ── Validation helpers ───────────────────────────────────────────────────────

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function boundedText(value: unknown, field: string, max = MAX_TEXT_CHARS): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new CoordinationError("invalid", `${field} must be a non-empty string.`, { recoverable: false });
  }
  if (value.length > max) {
    throw new CoordinationError("invalid", `${field} exceeds ${max} characters.`, { recoverable: false });
  }
  if (value.includes("\u0000")) {
    throw new CoordinationError("invalid", `${field} must not contain NUL bytes.`, { recoverable: false });
  }
  return value;
}

function optionalText(value: unknown, field: string, max = MAX_TEXT_CHARS): string | null {
  if (value == null) return null;
  if (typeof value !== "string") {
    throw new CoordinationError("invalid", `${field} must be a string when present.`, { recoverable: false });
  }
  if (value.length > max) {
    throw new CoordinationError("invalid", `${field} exceeds ${max} characters.`, { recoverable: false });
  }
  return value;
}

function corrupt(message: string): CoordinationError {
  return new CoordinationError(
    "corrupt",
    `Coordination registry is invalid: ${message}`,
    {
      hint:
        "No ownership change was made. Inspect the registry, then use subagent_handover recover with mode=restore-backup (explicit confirm) if the backup is intact.",
    },
  );
}

function validateLoadout(value: unknown): SubagentLoadout | null {
  // Authoritative registry data must never widen a launch: an absent/undefined
  // loadout, `{}`, or a payload with bad tool/model/thinking/spawn fields is
  // invalid, not "empty optional". Explicit null is retained only for records
  // where no loadout exists; fresh owner/commit and managed resume refuse it.
  if (value === null) return null;
  if (!isPlainObject(value) || !isCompleteSubagentLoadout(value)) {
    throw corrupt("loadout is present but incomplete or has invalid field types");
  }
  return value;
}

function validateReadyAck(value: unknown): ReadyAck | null {
  if (value == null) return null;
  if (!isPlainObject(value)) throw corrupt("ready acknowledgement must be an object");
  if (typeof value.handoverId !== "string" || !isNonNegativeInteger(value.generation)) {
    throw corrupt("ready acknowledgement identity is invalid");
  }
  if (typeof value.checkpointPath !== "string" || !isFiniteNumber(value.acknowledgedAt)) {
    throw corrupt("ready acknowledgement checkpoint/time is invalid");
  }
  return {
    handoverId: value.handoverId,
    generation: value.generation,
    checkpointPath: value.checkpointPath,
    summary: isStringOrNull(value.summary) ? value.summary : null,
    pendingWork: isStringOrNull(value.pendingWork) ? value.pendingWork : null,
    acknowledgedAt: value.acknowledgedAt,
    runtimePid: isFiniteNumber(value.runtimePid) ? value.runtimePid : 0,
  };
}

function validateAdoptionAck(value: unknown): AdoptionAck | null {
  if (value == null) return null;
  if (!isPlainObject(value)) throw corrupt("adoption acknowledgement must be an object");
  if (typeof value.handoverId !== "string" || !isNonNegativeInteger(value.generation)) {
    throw corrupt("adoption acknowledgement identity is invalid");
  }
  if (typeof value.sessionFile !== "string" || !isFiniteNumber(value.adoptedAt)) {
    throw corrupt("adoption acknowledgement session/time is invalid");
  }
  return {
    handoverId: value.handoverId,
    generation: value.generation,
    sessionFile: value.sessionFile,
    sessionId: isStringOrNull(value.sessionId) ? value.sessionId : null,
    surface: isStringOrNull(value.surface) ? value.surface : null,
    adoptedAt: value.adoptedAt,
    workerIds: Array.isArray(value.workerIds) ? value.workerIds.filter((v): v is string => typeof v === "string") : [],
  };
}

/** One membership guard so every vocabulary check reads from its const tuple. */
function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

/** Validate the bounded, deduplicated observer list of one exit record. */
function validateExitObservers(value: unknown): OwnerExitSource[] {
  if (!Array.isArray(value)) throw corrupt("owner exit diagnostics observers must be an array");
  if (value.length === 0) throw corrupt("owner exit diagnostics observers must not be empty");
  if (value.length > MAX_OWNER_EXIT_OBSERVERS) {
    throw corrupt(`owner exit diagnostics observers exceed ${MAX_OWNER_EXIT_OBSERVERS} entries`);
  }
  const observers: OwnerExitSource[] = [];
  for (const entry of value) {
    if (!isOneOf(OWNER_EXIT_SOURCES, entry)) {
      throw corrupt("owner exit diagnostics observer source is unknown");
    }
    if (!observers.includes(entry)) observers.push(entry);
  }
  return observers;
}

function validateOwnerExitDiagnostics(value: unknown): OwnerExitDiagnostics | undefined {
  // Absent (and an explicit null written by a caller with nothing to say) means
  // unknown. A present-but-malformed record is corruption: silently dropping it
  // would report a partial exit as if it were complete evidence.
  if (value == null) return undefined;
  if (!isPlainObject(value)) throw corrupt("owner exit diagnostics must be an object");
  // Every field below is required, including the nullable ones: `lifecycleState`
  // and `expected` carry facts (`unknown` is an explicit null, not an omission),
  // and `buildOwnerExitDiagnostics`/`mergeOwnerExitDiagnostics` always write all
  // of them. A missing field therefore means a foreign writer, and accepting it
  // as `unknown` would report a partial exit as complete evidence. The `?? null`
  // fallbacks in the returned object are defensive only; the checks here already
  // reject a missing nullable field. `observedBy` is the one tolerated omission:
  // it was added after the record first shipped, so an absent list reads as
  // `[source]` instead of rewriting history.
  if (!isFiniteNumber(value.observedAt)) throw corrupt("owner exit diagnostics observation time is invalid");
  if (!isOneOf(OWNER_EXIT_SOURCES, value.source)) {
    throw corrupt("owner exit diagnostics source is unknown");
  }
  const source = value.source;
  const lifecycleState = value.lifecycleState;
  if (lifecycleState !== null && !isOneOf(OWNER_STATUSES, lifecycleState)) {
    throw corrupt("owner exit diagnostics lifecycle state is unknown");
  }
  if (value.exitCode !== null && !isFiniteNumber(value.exitCode)) {
    throw corrupt("owner exit diagnostics exit code is invalid");
  }
  const reason = value.reason;
  if (reason !== null && !isOneOf(OWNER_EXIT_REASONS, reason)) {
    throw corrupt("owner exit diagnostics reason is unknown");
  }
  // Observers are bounded, deduplicated, and drawn from the same vocabulary as
  // `source`. A record written before this list existed reads as its `source`.
  const observedBy = value.observedBy === undefined ? [source] : validateExitObservers(value.observedBy);
  if (value.expected !== null && typeof value.expected !== "boolean") {
    throw corrupt("owner exit diagnostics expectation is invalid");
  }
  for (const field of ["signal", "lastRunId", "lastTool", "message"] as const) {
    const fieldValue = value[field];
    if (fieldValue === null) continue;
    if (typeof fieldValue !== "string") throw corrupt(`owner exit diagnostics ${field} must be a string or null`);
    if (fieldValue.length > MAX_TEXT_CHARS) {
      throw corrupt(`owner exit diagnostics ${field} exceeds ${MAX_TEXT_CHARS} characters`);
    }
  }
  return {
    observedAt: value.observedAt as number,
    source,
    observedBy,
    lifecycleState: lifecycleState as OwnerStatus | null,
    exitCode: (value.exitCode ?? null) as number | null,
    signal: (value.signal ?? null) as string | null,
    reason: (reason ?? null) as OwnerExitDiagnostics["reason"],
    expected: (value.expected ?? null) as boolean | null,
    lastRunId: (value.lastRunId ?? null) as string | null,
    lastTool: (value.lastTool ?? null) as string | null,
    message: (value.message ?? null) as string | null,
  };
}

function validateOwnerIdentity(value: unknown): OwnerIdentity | undefined {
  if (value == null) return undefined;
  if (!isPlainObject(value)) throw corrupt("owner identity must be an object");
  for (const field of ["agentId", "sessionFile", "runtimeId"] as const) {
    const fieldValue = value[field];
    if (typeof fieldValue !== "string" || !fieldValue.trim()) {
      throw corrupt(`owner identity ${field} is missing or empty`);
    }
  }
  return {
    agentId: value.agentId as string,
    sessionFile: value.sessionFile as string,
    runtimeId: value.runtimeId as string,
  };
}

function validateOwner(value: unknown): OwnerLease | null {
  if (value == null) return null;
  if (!isPlainObject(value)) throw corrupt("owner must be an object or null");
  if (!isNonNegativeInteger(value.generation) || value.generation < 1) {
    throw corrupt("owner generation must be a positive integer");
  }
  if (!isOneOf(OWNER_STATUSES, value.status)) throw corrupt("owner status is unknown");
  if (typeof value.name !== "string" || typeof value.surface !== "string") {
    throw corrupt("owner descriptor is incomplete");
  }
  // Authoritative owner identity is session file + non-empty runtime id. An
  // absent or empty value must never read as a permissive wildcard for ready,
  // error evidence, adoption, or dispatch gates.
  if (typeof value.sessionFile !== "string" || !value.sessionFile.trim()) {
    throw corrupt("owner session file identity is missing or empty");
  }
  if (typeof value.runtimeId !== "string" || !value.runtimeId.trim()) {
    throw corrupt("owner runtime identity is missing or empty");
  }
  const exitDiagnostics = validateOwnerExitDiagnostics(value.exitDiagnostics);
  const ownerIdentity = validateOwnerIdentity(value.ownerIdentity);
  return {
    generation: value.generation,
    status: value.status as OwnerStatus,
    name: value.name,
    agent: isStringOrNull(value.agent) ? value.agent : null,
    runtimeId: value.runtimeId,
    surface: value.surface,
    sessionFile: value.sessionFile,
    sessionId: isStringOrNull(value.sessionId) ? value.sessionId : null,
    activityFile: isStringOrNull(value.activityFile) ? value.activityFile : null,
    contextStateFile: isStringOrNull(value.contextStateFile) ? value.contextStateFile : null,
    task: typeof value.task === "string" ? value.task : "",
    loadout: Object.prototype.hasOwnProperty.call(value, "loadout")
      ? validateLoadout(value.loadout)
      : (() => {
          throw corrupt("owner/worker loadout key is absent; explicit null is required when unsupported");
        })(),
    startedAt: isFiniteNumber(value.startedAt) ? value.startedAt : 0,
    ready: validateReadyAck(value.ready),
    adoption: validateAdoptionAck(value.adoption),
    launchState: ["pending", "sending", "sent", "uncertain"].includes(String(value.launchState))
      ? (value.launchState as OwnerLease["launchState"])
      : "sent",
    ...(ownerIdentity ? { ownerIdentity } : {}),
    ...(exitDiagnostics ? { exitDiagnostics } : {}),
  };
}

function validateWorker(value: unknown): WorkerRecord | null {
  if (!isPlainObject(value)) throw corrupt("worker record must be an object");
  for (const field of ["workerId", "runId"] as const) {
    if (typeof value[field] !== "string" || !(value[field] as string).trim()) {
      throw corrupt(`worker identity ${field} is missing or empty`);
    }
  }
  for (const field of ["name", "sessionFile"] as const) {
    if (typeof value[field] !== "string" || !(value[field] as string).trim()) {
      throw corrupt(`worker descriptor ${field} is missing or empty`);
    }
  }
  if (value.surface !== null && (typeof value.surface !== "string" || !value.surface.trim())) {
    throw corrupt("worker descriptor surface is missing or empty");
  }
  // The loops above validate these fields but TypeScript cannot narrow indexed
  // access; bind explicit validated locals instead of widening the return type.
  const workerId = value.workerId as string;
  const runId = value.runId as string;
  const name = value.name as string;
  const surface = value.surface as string | null;
  const sessionFile = value.sessionFile as string;
  return {
    workerId,
    runId,
    runtimeId: typeof value.runtimeId === "string" && value.runtimeId ? value.runtimeId : runId,
    name,
    agent: isStringOrNull(value.agent) ? value.agent : null,
    task: typeof value.task === "string" ? value.task : "",
    surface,
    sessionFile,
    sessionId: isStringOrNull(value.sessionId) ? value.sessionId : null,
    activityFile: isStringOrNull(value.activityFile) ? value.activityFile : null,
    contextStateFile: isStringOrNull(value.contextStateFile) ? value.contextStateFile : null,
    loadout: Object.prototype.hasOwnProperty.call(value, "loadout")
      ? validateLoadout(value.loadout)
      : (() => {
          throw corrupt("worker loadout key is absent; explicit null is required when unsupported");
        })(),
    status: value.status === "finished" ? "finished" : "running",
    ownerGeneration: isNonNegativeInteger(value.ownerGeneration) ? value.ownerGeneration : 1,
    spawnedByWorkerId: isStringOrNull(value.spawnedByWorkerId) ? value.spawnedByWorkerId : null,
    // Absent in pi records means interactive; explicit null is an omp worker.
    interactive: typeof value.interactive === "boolean" || value.interactive === null ? value.interactive : true,
    cli: isStringOrNull(value.cli) ? value.cli : null,
    sentinelFile: isStringOrNull(value.sentinelFile) ? value.sentinelFile : null,
    entryCountAtRunStart: value.entryCountAtRunStart === null
      ? null
      : isNonNegativeInteger(value.entryCountAtRunStart) ? value.entryCountAtRunStart : 0,
    startedAt: isFiniteNumber(value.startedAt) ? value.startedAt : 0,
    finishedAt: isFiniteNumber(value.finishedAt) ? value.finishedAt : null,
    lastResultEventId: isStringOrNull(value.lastResultEventId) ? value.lastResultEventId : null,
  };
}

function validateEvent(value: unknown): PendingEvent | null {
  if (!isPlainObject(value)) throw corrupt("event record must be an object");
  if (typeof value.id !== "string" || !value.id) throw corrupt("event id is invalid");
  if (!["result", "question", "context_warning"].includes(String(value.kind))) {
    throw corrupt(`event ${value.id} has an unknown kind`);
  }
  if (!["pending", "claimed", "delivered", "uncertain"].includes(String(value.state))) {
    throw corrupt(`event ${value.id} has an unknown delivery state`);
  }
  if (!isPlainObject(value.payload)) throw corrupt(`event ${value.id} payload must be an object`);
  const response =
    value.kind === "question"
      ? isPlainObject(value.response) && value.response.state === "answered"
        ? {
            state: "answered" as const,
            answeredAt: isFiniteNumber(value.response.answeredAt) ? value.response.answeredAt : null,
            answeredByGeneration: isNonNegativeInteger(value.response.answeredByGeneration)
              ? value.response.answeredByGeneration
              : null,
          }
        : {
            state: "open" as const,
            answeredAt: null,
            answeredByGeneration: null,
          }
      : null;
  const claim = isPlainObject(value.claim)
    ? {
        generation: isNonNegativeInteger(value.claim.generation) ? value.claim.generation : 0,
        token: typeof value.claim.token === "string" ? value.claim.token : "",
        at: isFiniteNumber(value.claim.at) ? value.claim.at : 0,
      }
    : null;
  return {
    id: value.id,
    kind: value.kind as EventKind,
    workerId: typeof value.workerId === "string" ? value.workerId : "",
    name: typeof value.name === "string" ? value.name : "",
    runId: isStringOrNull(value.runId) ? value.runId : null,
    ownerGeneration: isNonNegativeInteger(value.ownerGeneration) ? value.ownerGeneration : 1,
    createdAt: isFiniteNumber(value.createdAt) ? value.createdAt : 0,
    state: value.state as EventState,
    claim,
    attempts: isNonNegativeInteger(value.attempts) ? value.attempts : 0,
    deliveredAt: isFiniteNumber(value.deliveredAt) ? value.deliveredAt : null,
    lastDeliveredGeneration: isNonNegativeInteger(value.lastDeliveredGeneration)
      ? value.lastDeliveredGeneration
      : null,
    lastError: isStringOrNull(value.lastError) ? value.lastError : null,
    response,
    payload: value.payload as Record<string, unknown>,
  };
}

function validateContextHandover(value: unknown): ContextHandoverIntent | null {
  // Absent means "written before this amendment": no automatic trigger exists,
  // which is strictly safer than guessing one. Present-but-malformed is
  // corruption and must never be silently dropped (it is ownership evidence).
  if (value == null) return null;
  if (!isPlainObject(value)) throw corrupt("context handover intent must be an object or null");
  if (value.trigger !== "context-threshold") throw corrupt("context handover trigger is unknown");
  if (typeof value.handoverId !== "string" || !value.handoverId) {
    throw corrupt("context handover intent handoverId is invalid");
  }
  if (!isNonNegativeInteger(value.generation) || value.generation < 1) {
    throw corrupt("context handover intent generation is invalid");
  }
  if (typeof value.sessionFile !== "string" || !value.sessionFile) {
    throw corrupt("context handover intent sessionFile is invalid");
  }
  if (typeof value.runtimeId !== "string" || !value.runtimeId) {
    throw corrupt("context handover intent runtimeId is invalid");
  }
  if (!isStringOrNull(value.sessionId)) throw corrupt("context handover intent sessionId is invalid");
  if (!isFiniteNumber(value.tokens) || value.tokens < 0) {
    throw corrupt("context handover intent tokens are invalid");
  }
  if (!isFiniteNumber(value.contextWindow) || value.contextWindow <= 0) {
    throw corrupt("context handover intent contextWindow is invalid");
  }
  if (!isFiniteNumber(value.observedAt) || !isFiniteNumber(value.triggeredAt)) {
    throw corrupt("context handover intent timestamps are invalid");
  }
  return {
    trigger: "context-threshold",
    handoverId: value.handoverId,
    generation: value.generation,
    sessionFile: value.sessionFile,
    runtimeId: value.runtimeId,
    sessionId: value.sessionId as string | null,
    tokens: value.tokens,
    contextWindow: value.contextWindow,
    observedAt: value.observedAt,
    triggeredAt: value.triggeredAt,
  };
}

function validatePaneCleanup(value: unknown): PaneCleanupRecord | undefined {
  // Absent means no retirement was ever attempted. Present-but-malformed is
  // corruption: silently dropping it could replay a close that already happened.
  if (value == null) return undefined;
  if (!isPlainObject(value)) throw corrupt("handover pane cleanup must be an object");
  if (!isOneOf(PANE_CLEANUP_STATUSES, value.status)) {
    throw corrupt("handover pane cleanup status is unknown");
  }
  if (!isStringOrNull(value.surface)) throw corrupt("handover pane cleanup surface is invalid");
  if (!isStringOrNull(value.reason)) throw corrupt("handover pane cleanup reason is invalid");
  for (const field of ["surface", "reason"] as const) {
    const text = value[field] as string | null;
    if (text !== null && text.length > MAX_TEXT_CHARS) {
      throw corrupt(`handover pane cleanup ${field} exceeds ${MAX_TEXT_CHARS} characters`);
    }
  }
  if (!isFiniteNumber(value.at)) throw corrupt("handover pane cleanup timestamp is invalid");
  if (!isNonNegativeInteger(value.attempts)) throw corrupt("handover pane cleanup attempts are invalid");
  return {
    status: value.status as PaneCleanupStatus,
    surface: value.surface as string | null,
    reason: value.reason as string | null,
    at: value.at,
    attempts: value.attempts as number,
  };
}

function validateHandover(value: unknown): HandoverRecord | null {
  if (value == null) return null;
  if (!isPlainObject(value)) throw corrupt("handover must be an object or null");
  if (typeof value.id !== "string" || !value.id) throw corrupt("handover id is invalid");
  if (!["prepared", "committed", "adopted", "cancelled", "failed"].includes(String(value.phase))) {
    throw corrupt("handover phase is unknown");
  }
  if (!isNonNegativeInteger(value.fromGeneration) || !isNonNegativeInteger(value.toGeneration)) {
    throw corrupt("handover generations are invalid");
  }
  const fromOwner = validateOwner(value.fromOwner);
  if (!fromOwner) throw corrupt("handover fromOwner is missing");
  const readyAck = validateReadyAck(value.readyAck);
  const syntheticRecoveryAck =
    readyAck != null &&
    readyAck.checkpointPath === "" &&
    readyAck.runtimePid === 0 &&
    value.checkpointPath == null;
  // Explicit discriminant is authoritative. Journals written before it existed
  // remain readable: a genuinely prepared normal journal always has a real
  // (non-empty) checkpoint path and the owner's actual runtime pid, so the
  // synthetic recovery shape is safely inferable. Anything else is a normal
  // manual journal; recovery authority is never invented from guesswork.
  const origin: HandoverOrigin =
    value.origin === undefined
      ? syntheticRecoveryAck
        ? "owner-recovery"
        : "manual"
      : value.origin === "manual" || value.origin === "owner-recovery"
        ? value.origin
        : (() => {
            throw corrupt("handover origin is unknown");
          })();
  const paneCleanup = validatePaneCleanup(value.paneCleanup);
  return {
    id: value.id,
    phase: value.phase as HandoverPhase,
    origin,
    reason: isStringOrNull(value.reason) ? value.reason : null,
    fromGeneration: value.fromGeneration,
    toGeneration: value.toGeneration,
    requestedAt: isFiniteNumber(value.requestedAt) ? value.requestedAt : 0,
    updatedAt: isFiniteNumber(value.updatedAt) ? value.updatedAt : 0,
    checkpointPath: isStringOrNull(value.checkpointPath) ? value.checkpointPath : null,
    fromOwner,
    toOwner: validateOwner(value.toOwner),
    readyAck,
    adoptionAck: validateAdoptionAck(value.adoptionAck),
    ...(paneCleanup ? { paneCleanup } : {}),
    error: isStringOrNull(value.error) ? value.error : null,
  };
}

const EXECUTION_STATES: readonly ExecutionState[] = ["running", "stop_requested", "stopped"];
const STOP_SHUTDOWN_STATES: readonly StopShutdownState[] = [
  "sending",
  "delivered",
  "uncertain",
  "failed",
  "not_sent",
];
const WORKER_DISPOSITIONS: readonly WorkerDisposition[] = ["pending", "requested", "terminal", "unreachable"];

function validateStopProvenance(value: unknown, label: string): StopRecord {
  if (!isPlainObject(value)) throw corrupt(`${label} must be an object`);
  if (typeof value.supervisorSessionId !== "string" || !value.supervisorSessionId) {
    throw corrupt(`${label} supervisor is missing`);
  }
  if (!isStringOrNull(value.supervisorSessionFile)) {
    throw corrupt(`${label} session file is invalid`);
  }
  if (!isStringOrNull(value.reason)) throw corrupt(`${label} reason is invalid`);
  if (!isFiniteNumber(value.requestedAt)) {
    throw corrupt(`${label} timestamp is invalid`);
  }
  // Absence is a supported legacy stop record (unknown renewal basis), never a
  // reason to infer that no mandate existed.
  let mandateRevisionAtStop: number | null = null;
  if (value.mandateRevisionAtStop != null) {
    if (!isNonNegativeInteger(value.mandateRevisionAtStop) || value.mandateRevisionAtStop < 1) {
      throw corrupt(`${label} mandate revision is invalid`);
    }
    mandateRevisionAtStop = value.mandateRevisionAtStop;
  }
  // Absence is a supported legacy stop record: the issued worker set was never
  // snapshotted, so delivery falls back to the live running workers.
  let issuedWorkerPaths: string[] | null = null;
  if (value.issuedWorkerPaths != null) {
    if (!Array.isArray(value.issuedWorkerPaths)) throw corrupt(`${label} issued worker paths must be an array`);
    if (value.issuedWorkerPaths.length > MAX_WORKER_DISPOSITIONS) {
      throw corrupt(`${label} issued worker paths exceed the bounded maximum`);
    }
    issuedWorkerPaths = value.issuedWorkerPaths.map((path: unknown) => {
      // Worker ids are not length-bounded elsewhere, and the snapshot must
      // reproduce the issued message exactly rather than display it.
      if (typeof path !== "string" || !path.startsWith("agent://")) {
        throw corrupt(`${label} issued worker path is invalid`);
      }
      return path;
    });
  }
  return {
    supervisorSessionId: value.supervisorSessionId,
    supervisorSessionFile: value.supervisorSessionFile,
    reason: value.reason,
    requestedAt: value.requestedAt,
    mandateRevisionAtStop,
    issuedWorkerPaths,
  };
}

function validateStopShutdownEvidence(value: unknown, label: string): StopShutdownRecord {
  if (!isPlainObject(value)) throw corrupt(`${label} must be an object`);
  if (!STOP_SHUTDOWN_STATES.includes(value.state as StopShutdownState)) {
    throw corrupt(`${label} state ${JSON.stringify(value.state)} is unknown`);
  }
  if (!isFiniteNumber(value.at)) throw corrupt(`${label} timestamp is invalid`);
  if (!isStringOrNull(value.targetSessionFile)) {
    throw corrupt(`${label} target is invalid`);
  }
  if (!isStringOrNull(value.error)) throw corrupt(`${label} error is invalid`);
  return {
    state: value.state as StopShutdownState,
    at: value.at,
    targetSessionFile: value.targetSessionFile,
    error: value.error,
  };
}

/**
 * Restart history is bounded and append-only. A missing field means no restart
 * was ever authorized; a present-but-malformed or over-bound list is corruption
 * and fails closed instead of being truncated (which would drop authorization
 * evidence).
 */
function validateExecutionHistory(value: unknown): ExecutionRestartAuthorization[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw corrupt("execution history must be an array");
  if (value.length > MAX_EXECUTION_HISTORY) {
    throw corrupt(`execution history exceeds the bounded maximum of ${MAX_EXECUTION_HISTORY}`);
  }
  return value.map((entry, index) => {
    const label = `execution history ${index}`;
    if (!isPlainObject(entry)) throw corrupt(`${label} must be an object`);
    if (typeof entry.authorizationId !== "string" || !entry.authorizationId) {
      throw corrupt(`${label} authorization id is missing`);
    }
    if (entry.authorizationId.length > MAX_TEXT_CHARS) {
      throw corrupt(`${label} authorization id exceeds ${MAX_TEXT_CHARS} characters`);
    }
    if (!isFiniteNumber(entry.at)) throw corrupt(`${label} timestamp is invalid`);
    if (typeof entry.supervisorSessionId !== "string" || !entry.supervisorSessionId) {
      throw corrupt(`${label} supervisor is missing`);
    }
    if (!isStringOrNull(entry.supervisorSessionFile)) {
      throw corrupt(`${label} session file is invalid`);
    }
    if (typeof entry.reason !== "string" || !entry.reason) throw corrupt(`${label} reason is missing`);
    if (entry.reason.length > MAX_TEXT_CHARS) {
      throw corrupt(`${label} reason exceeds ${MAX_TEXT_CHARS} characters`);
    }
    if (!isNonNegativeInteger(entry.mandateRevision) || entry.mandateRevision < 1) {
      throw corrupt(`${label} mandate revision is invalid`);
    }
    if (typeof entry.mandateDigest !== "string" || !/^[0-9a-f]{64}$/.test(entry.mandateDigest)) {
      throw corrupt(`${label} mandate digest is invalid`);
    }
    const priorStop = validateStopProvenance(entry.priorStop, `${label} prior stop`);
    const priorShutdown =
      entry.priorShutdown == null
        ? null
        : validateStopShutdownEvidence(entry.priorShutdown, `${label} prior shutdown`);
    let priorAccounting: ExecutionRestartAuthorization["priorAccounting"] = null;
    if (entry.priorAccounting != null) {
      const accounting = entry.priorAccounting;
      if (!isPlainObject(accounting)) throw corrupt(`${label} prior accounting must be an object`);
      if (accounting.kind !== "final" && accounting.kind !== "incomplete") {
        throw corrupt(`${label} prior accounting kind is unknown`);
      }
      if (!isNonNegativeInteger(accounting.workerCount)) {
        throw corrupt(`${label} prior accounting worker count is invalid`);
      }
      if (!Array.isArray(accounting.dispositions)) {
        throw corrupt(`${label} prior accounting dispositions must be an array`);
      }
      if (accounting.dispositions.length > MAX_WORKER_DISPOSITIONS) {
        throw corrupt(`${label} prior accounting dispositions exceed the bounded maximum`);
      }
      priorAccounting = {
        kind: accounting.kind,
        workerCount: accounting.workerCount,
        dispositions: accounting.dispositions.map((entry: unknown, runIndex: number) => {
          const runLabel = `${label} prior accounting disposition ${runIndex}`;
          if (!isPlainObject(entry)) throw corrupt(`${runLabel} must be an object`);
          for (const field of ["workerId", "runId", "name"] as const) {
            if (typeof entry[field] !== "string" || !(entry[field] as string).trim()) {
              throw corrupt(`${runLabel} ${field} is invalid`);
            }
          }
          if (!WORKER_DISPOSITIONS.includes(entry.disposition as WorkerDisposition)) {
            throw corrupt(`${runLabel} disposition is unknown`);
          }
          if (
            entry.deliveryState != null &&
            !STOP_SHUTDOWN_STATES.includes(entry.deliveryState as StopShutdownState)
          ) {
            throw corrupt(`${runLabel} delivery state is unknown`);
          }
          if (!isStringOrNull(entry.deliveryError)) {
            throw corrupt(`${runLabel} delivery error is invalid`);
          }
          if (entry.terminalAt != null && !isFiniteNumber(entry.terminalAt)) {
            throw corrupt(`${runLabel} terminal timestamp is invalid`);
          }
          if (
            entry.terminalProvenance != null &&
            entry.terminalProvenance !== "result_event" &&
            entry.terminalProvenance !== "worker_status"
          ) {
            throw corrupt(`${runLabel} terminal provenance is unknown`);
          }
          if (!isStringOrNull(entry.terminalResultEventId)) {
            throw corrupt(`${runLabel} terminal result event id is invalid`);
          }
          return {
            workerId: entry.workerId as string,
            runId: entry.runId as string,
            name: entry.name as string,
            disposition: entry.disposition as WorkerDisposition,
            deliveryState: (entry.deliveryState as StopShutdownState | null) ?? null,
            deliveryError: entry.deliveryError,
            terminalAt: (entry.terminalAt as number | null) ?? null,
            terminalProvenance: (entry.terminalProvenance as "result_event" | "worker_status" | null) ?? null,
            terminalResultEventId: entry.terminalResultEventId,
          };
        }),
        evidence: validateShutdownEvidenceRecord(accounting.evidence),
      };
    }
    return {
      authorizationId: entry.authorizationId,
      at: entry.at,
      supervisorSessionId: entry.supervisorSessionId,
      supervisorSessionFile: entry.supervisorSessionFile,
      reason: entry.reason,
      mandateRevision: entry.mandateRevision,
      mandateDigest: entry.mandateDigest,
      priorStop,
      priorShutdown,
      priorAccounting,
    };
  });
}

/**
 * Union two append-only restart histories by `authorizationId`, preserving
 * order (older entries first, then newer). No authorization is ever dropped; a
 * union beyond the stored bound is refused rather than truncated, because
 * recovery must not erase restart evidence.
 */
function mergeExecutionHistory(
  older: readonly ExecutionRestartAuthorization[],
  newer: readonly ExecutionRestartAuthorization[],
): ExecutionRestartAuthorization[] {
  const seen = new Set<string>();
  const merged: ExecutionRestartAuthorization[] = [];
  for (const entry of [...older, ...newer]) {
    if (seen.has(entry.authorizationId)) continue;
    seen.add(entry.authorizationId);
    merged.push(entry);
  }
  if (merged.length > MAX_EXECUTION_HISTORY) {
    throw new CoordinationError(
      "conflict",
      `Restoring would combine ${merged.length} restart authorizations, more than the bounded maximum of ` +
        `${MAX_EXECUTION_HISTORY}; refusing to drop restart evidence. Archive the current registry deliberately before restoring.`,
      { recoverable: false },
    );
  }
  return merged;
}

function validateExecution(value: unknown, fallbackAt: number, allowLegacyMissing = false): ExecutionRecord {
  // Supported legacy schema (version 1 before execution authority existed): the
  // only safe inference is that no stop was ever recorded. A present-but-null or
  // malformed value is NOT legacy — it is unproven authority and must fail
  // closed rather than read as running. Version 2 must carry the field.
  if (value === undefined) {
    if (!allowLegacyMissing) throw corrupt("execution authority is missing");
    return { state: "running", stop: null, shutdown: null, history: [], updatedAt: fallbackAt };
  }
  if (!isPlainObject(value)) throw corrupt("execution must be an object");
  if (!EXECUTION_STATES.includes(value.state as ExecutionState)) {
    throw corrupt(`execution state ${JSON.stringify(value.state)} is unknown`);
  }
  const state = value.state as ExecutionState;
  const stop =
    value.stop == null ? null : validateStopProvenance(value.stop, "execution stop provenance");
  // Stop evidence and the execution state must agree in both directions. A
  // stopped registry without provenance cannot be trusted, and a running
  // registry carrying a stop record would hide intent.
  const fenced = state === "stop_requested" || state === "stopped";
  if (fenced && !stop) throw corrupt(`execution state ${state} has no stop provenance`);
  if (!fenced && stop) throw corrupt("execution state running carries stop provenance");
  let shutdown: StopShutdownRecord | null = null;
  if (value.shutdown != null) {
    shutdown = validateStopShutdownEvidence(value.shutdown, "execution shutdown");
    if (!stop) throw corrupt("execution shutdown evidence exists without a stop request");
  }
  return {
    state,
    stop,
    shutdown,
    history: validateExecutionHistory(value.history),
    updatedAt: isFiniteNumber(value.updatedAt) ? value.updatedAt : fallbackAt,
  };
}

function validateWorkerDelivery(value: unknown, label: string): WorkerShutdownDelivery | null {
  if (value == null) return null;
  if (!isPlainObject(value)) throw corrupt(`${label} delivery evidence must be an object`);
  if (!STOP_SHUTDOWN_STATES.includes(value.state as StopShutdownState)) {
    throw corrupt(`${label} delivery state ${JSON.stringify(value.state)} is unknown`);
  }
  if (!isFiniteNumber(value.at)) throw corrupt(`${label} delivery timestamp is invalid`);
  if (!isStringOrNull(value.targetSessionFile)) throw corrupt(`${label} delivery target is invalid`);
  if (!isStringOrNull(value.error)) throw corrupt(`${label} delivery error is invalid`);
  return {
    state: value.state as StopShutdownState,
    at: value.at,
    targetSessionFile: value.targetSessionFile,
    error: value.error,
  };
}

function validateWorkerTerminal(
  value: unknown,
  label: string,
  expectedRunId: string,
): WorkerTerminalEvidence | null {
  if (value == null) return null;
  if (!isPlainObject(value)) throw corrupt(`${label} terminal evidence must be an object`);
  if (!isFiniteNumber(value.at)) throw corrupt(`${label} terminal timestamp is invalid`);
  if (value.source !== "finished") throw corrupt(`${label} terminal evidence source is unknown`);
  if (!isStringOrNull(value.resultEventId)) throw corrupt(`${label} terminal result id is invalid`);
  if (value.runId !== undefined && (typeof value.runId !== "string" || value.runId !== expectedRunId)) {
    throw corrupt(`${label} terminal evidence belongs to a different run`);
  }
  // Absence is legacy/weak evidence, never strong proof. Only an explicit
  // result_event provenance may override a currently-running inventory entry.
  const provenance =
    value.provenance === undefined
      ? "worker_status"
      : value.provenance === "result_event" || value.provenance === "worker_status"
        ? value.provenance
        : (() => {
            throw corrupt(`${label} terminal evidence provenance is unknown`);
          })();
  if (provenance === "result_event" && typeof value.resultEventId !== "string") {
    throw corrupt(`${label} result-event terminal evidence has no event reference`);
  }
  return {
    at: value.at,
    source: "finished",
    provenance,
    runId: expectedRunId,
    resultEventId: value.resultEventId,
  };
}

function validateShutdownRef(value: unknown, label: string, max: number): string {
  if (typeof value !== "string" || !value.trim()) throw corrupt(`${label} must be a non-empty string`);
  if (value.length > max) throw corrupt(`${label} exceeds ${max} characters`);
  if (value.includes("\u0000")) throw corrupt(`${label} must not contain NUL bytes`);
  return value;
}

function storedShutdownText(value: unknown, label: string, max: number): string | null {
  if (value == null) return null;
  if (typeof value !== "string") throw corrupt(`${label} must be a string when present`);
  if (value.length > max) throw corrupt(`${label} exceeds ${max} characters`);
  if (value.includes("\u0000")) throw corrupt(`${label} must not contain NUL bytes`);
  return value;
}

/** Validate stored supervisor-supplied stop evidence (live or archived). */
function validateShutdownEvidenceRecord(value: unknown): ShutdownEvidence {
  if (!isPlainObject(value)) throw corrupt("shutdown evidence must be an object");
  const evidence = value;
  if (!Array.isArray(evidence.candidates)) throw corrupt("shutdown candidate refs must be an array");
  if (!Array.isArray(evidence.dirtyWorktrees)) throw corrupt("shutdown dirty worktree refs must be an array");
  if (!Array.isArray(evidence.checkGaps)) throw corrupt("shutdown check gaps must be an array");
  if (!Array.isArray(evidence.reviewGaps)) throw corrupt("shutdown review gaps must be an array");
  // Persisted evidence is never truncated. An over-bound registry is corrupt
  // and must be preserved for inspection rather than silently losing references.
  if (evidence.candidates.length > MAX_SHUTDOWN_REFS) {
    throw corrupt(`shutdown candidate refs exceed the bounded maximum of ${MAX_SHUTDOWN_REFS}`);
  }
  if (evidence.dirtyWorktrees.length > MAX_SHUTDOWN_REFS) {
    throw corrupt(`shutdown dirty worktree refs exceed the bounded maximum of ${MAX_SHUTDOWN_REFS}`);
  }
  if (evidence.checkGaps.length > MAX_SHUTDOWN_GAPS) {
    throw corrupt(`shutdown check gaps exceed the bounded maximum of ${MAX_SHUTDOWN_GAPS}`);
  }
  if (evidence.reviewGaps.length > MAX_SHUTDOWN_GAPS) {
    throw corrupt(`shutdown review gaps exceed the bounded maximum of ${MAX_SHUTDOWN_GAPS}`);
  }
  return {
    candidates: evidence.candidates.map((entry: unknown, index: number) => {
      if (!isPlainObject(entry)) throw corrupt(`shutdown candidate ${index} must be an object`);
      if (typeof entry.integrated !== "boolean") {
        throw corrupt(`shutdown candidate ${index} integrated must be a boolean`);
      }
      return {
        ref: validateShutdownRef(entry.ref, `shutdown candidate ${index} ref`, MAX_SHUTDOWN_REF_CHARS),
        integrated: entry.integrated,
        note: storedShutdownText(entry.note, `shutdown candidate ${index} note`, MAX_SHUTDOWN_DETAIL_CHARS),
      };
    }),
    dirtyWorktrees: evidence.dirtyWorktrees.map((entry: unknown, index: number) => {
      if (!isPlainObject(entry)) throw corrupt(`shutdown dirty worktree ${index} must be an object`);
      return {
        path: validateShutdownRef(entry.path, `shutdown dirty worktree ${index} path`, MAX_SHUTDOWN_REF_CHARS),
        detail: storedShutdownText(
          entry.detail,
          `shutdown dirty worktree ${index} detail`,
          MAX_SHUTDOWN_DETAIL_CHARS,
        ),
      };
    }),
    checkGaps: evidence.checkGaps.map((item: unknown, index: number) =>
      validateShutdownRef(item, `shutdown check gap ${index}`, MAX_SHUTDOWN_GAP_CHARS),
    ),
    reviewGaps: evidence.reviewGaps.map((item: unknown, index: number) =>
      validateShutdownRef(item, `shutdown review gap ${index}`, MAX_SHUTDOWN_GAP_CHARS),
    ),
  };
}

function validateShutdownAccounting(value: unknown, stop: StopRecord | null): ShutdownAccountingRecord | null {
  if (value == null) return null;
  if (!isPlainObject(value)) throw corrupt("shutdown accounting must be an object or null");
  if (value.scope !== "worker-accounting") throw corrupt("shutdown accounting scope is unknown");
  if (!stop) throw corrupt("shutdown accounting exists without a stop request");
  if (!Array.isArray(value.workers)) throw corrupt("shutdown worker dispositions must be an array");
  if (value.workers.length > MAX_WORKER_DISPOSITIONS) {
    throw corrupt("shutdown worker dispositions exceed the bounded maximum");
  }
  const seen = new Set<string>();
  const workers: WorkerShutdownDispositionRecord[] = value.workers.map((entry, index) => {
    const label = `shutdown disposition ${index}`;
    if (!isPlainObject(entry)) throw corrupt(`${label} must be an object`);
    for (const field of ["workerId", "runId", "name"] as const) {
      if (typeof entry[field] !== "string" || !(entry[field] as string).trim()) {
        throw corrupt(`${label} ${field} is invalid`);
      }
    }
    if (!isFiniteNumber(entry.updatedAt)) throw corrupt(`${label} updatedAt is invalid`);
    const key = `${entry.workerId}:${entry.runId}`;
    if (seen.has(key)) throw corrupt(`${label} duplicates worker run ${key}`);
    seen.add(key);
    return {
      workerId: entry.workerId as string,
      runId: entry.runId as string,
      name: entry.name as string,
      delivery: validateWorkerDelivery(entry.delivery, label),
      terminal: validateWorkerTerminal(entry.terminal, label, entry.runId as string),
      updatedAt: entry.updatedAt,
    };
  });
  const evidence = validateShutdownEvidenceRecord(value.evidence);
  return {
    scope: "worker-accounting",
    workers,
    evidence,
    updatedAt: isFiniteNumber(value.updatedAt) ? value.updatedAt : (stop?.requestedAt ?? 0),
  };
}

/** Validate supervisor-supplied references before any durable mutation. */
function normalizeShutdownEvidence(input: ShutdownEvidenceInput | undefined): ShutdownEvidence | null {
  if (input == null) return null;
  const candidates = input.candidates ?? [];
  const dirtyWorktrees = input.dirtyWorktrees ?? [];
  const checkGaps = input.checkGaps ?? [];
  const reviewGaps = input.reviewGaps ?? [];
  if (candidates.length > MAX_SHUTDOWN_REFS) {
    throw new CoordinationError("invalid", `At most ${MAX_SHUTDOWN_REFS} candidate references may be recorded.`, {
      recoverable: false,
    });
  }
  if (dirtyWorktrees.length > MAX_SHUTDOWN_REFS) {
    throw new CoordinationError("invalid", `At most ${MAX_SHUTDOWN_REFS} dirty worktree references may be recorded.`, {
      recoverable: false,
    });
  }
  if (checkGaps.length > MAX_SHUTDOWN_GAPS) {
    throw new CoordinationError("invalid", `At most ${MAX_SHUTDOWN_GAPS} check gaps may be recorded.`, {
      recoverable: false,
    });
  }
  if (reviewGaps.length > MAX_SHUTDOWN_GAPS) {
    throw new CoordinationError("invalid", `At most ${MAX_SHUTDOWN_GAPS} review gaps may be recorded.`, {
      recoverable: false,
    });
  }
  const boundedInputText = (value: unknown, field: string, max: number) => {
    if (typeof value !== "string" || !value.trim()) {
      throw new CoordinationError("invalid", `${field} must be a non-empty string.`, { recoverable: false });
    }
    if (value.length > max) {
      throw new CoordinationError("invalid", `${field} exceeds ${max} characters.`, { recoverable: false });
    }
    if (value.includes("\u0000")) {
      throw new CoordinationError("invalid", `${field} must not contain NUL bytes.`, { recoverable: false });
    }
    return value;
  };
  const ref = (value: unknown, field: string) => boundedInputText(value, field, MAX_SHUTDOWN_REF_CHARS);
  const gap = (value: unknown, field: string) => boundedInputText(value, field, MAX_SHUTDOWN_GAP_CHARS);
  return {
    candidates: candidates.map((entry, index) => {
      if (!isPlainObject(entry)) {
        throw new CoordinationError("invalid", `candidate ${index} must be an object.`, { recoverable: false });
      }
      if (typeof entry.integrated !== "boolean") {
        throw new CoordinationError("invalid", `candidate ${index} integrated must be a boolean.`, {
          recoverable: false,
        });
      }
      return {
        ref: ref(entry.ref, `candidate ${index} ref`),
        integrated: entry.integrated,
        note: optionalText(entry.note, `candidate ${index} note`, MAX_SHUTDOWN_DETAIL_CHARS),
      };
    }),
    dirtyWorktrees: dirtyWorktrees.map((entry, index) => {
      if (!isPlainObject(entry)) {
        throw new CoordinationError("invalid", `dirty worktree ${index} must be an object.`, { recoverable: false });
      }
      return {
        path: ref(entry.path, `dirty worktree ${index} path`),
        detail: optionalText(entry.detail, `dirty worktree ${index} detail`, MAX_SHUTDOWN_DETAIL_CHARS),
      };
    }),
    checkGaps: checkGaps.map((entry, index) => gap(entry, `check gap ${index}`)),
    reviewGaps: reviewGaps.map((entry, index) => gap(entry, `review gap ${index}`)),
  };
}

function mandateStoredText(value: unknown, field: string): string {
  if (typeof value !== "string") throw corrupt(`${field} must be a string`);
  if (value.length > MAX_MANDATE_TEXT_CHARS) {
    throw corrupt(`${field} exceeds ${MAX_MANDATE_TEXT_CHARS} characters`);
  }
  if (value.includes("\u0000")) throw corrupt(`${field} must not contain NUL bytes`);
  return value;
}

function mandateStoredList(value: unknown, field: string, max = MAX_MANDATE_REFS): string[] {
  if (!Array.isArray(value)) throw corrupt(`${field} must be an array`);
  if (value.length > max) throw corrupt(`${field} exceeds ${max} entries`);
  return value.map((entry, index) => mandateStoredText(entry, `${field}[${index}]`));
}

function mandateCanonicalPayload(payload: {
  briefRef: string;
  frontierRef: string;
  frontierContractIds: string[];
  contracts: MandateContractIdentity[];
  decisions: string[];
  unresolvedChoices: string[];
  integrated: string[];
  candidates: string[];
  assignments: MandateWorkerAssignment[];
  nextActions: string[];
  exclusions: string[];
  /** Present only on stored payloads; the supervisor packet cannot set it. */
  carriedForwardChoices?: string[];
}): Record<string, unknown> {
  // Fixed key order and copied arrays: the digest covers exactly the packet
  // content, never provenance timestamps or registry revision noise.
  return {
    briefRef: payload.briefRef,
    frontierRef: payload.frontierRef,
    frontierContractIds: [...payload.frontierContractIds],
    contracts: payload.contracts.map((entry) => ({ id: entry.id, revision: entry.revision })),
    decisions: [...payload.decisions],
    unresolvedChoices: [...payload.unresolvedChoices],
    carriedForwardChoices: [...(payload.carriedForwardChoices ?? [])],
    integrated: [...payload.integrated],
    candidates: [...payload.candidates],
    assignments: payload.assignments.map((entry) => ({
      workerId: entry.workerId,
      assignment: entry.assignment,
    })),
    nextActions: [...payload.nextActions],
    exclusions: [...payload.exclusions],
  };
}

function mandateDigest(payload: Parameters<typeof mandateCanonicalPayload>[0]): string {
  return createHash("sha256").update(JSON.stringify(mandateCanonicalPayload(payload))).digest("hex");
}

function validateMandateBaseline(value: unknown): MandateBaseline {
  if (!isPlainObject(value)) throw corrupt("mandate.baseline must be an object or null");
  if (!isNonNegativeInteger(value.revision) || value.revision < 1) {
    throw corrupt("mandate.baseline.revision is invalid");
  }
  const digest = mandateStoredText(value.digest, "mandate.baseline.digest");
  if (!/^[0-9a-f]{64}$/.test(digest)) throw corrupt("mandate.baseline.digest is invalid");
  if (!Array.isArray(value.contracts)) throw corrupt("mandate.baseline.contracts must be an array");
  if (value.contracts.length > MAX_MANDATE_CONTRACTS) {
    throw corrupt(`mandate.baseline.contracts exceeds ${MAX_MANDATE_CONTRACTS} entries`);
  }
  const contracts = value.contracts.map((entry, index) => {
    if (!isPlainObject(entry)) throw corrupt(`mandate.baseline.contracts[${index}] must be an object`);
    return {
      id: mandateStoredText(entry.id, `mandate.baseline.contracts[${index}].id`),
      revision: mandateStoredText(entry.revision, `mandate.baseline.contracts[${index}].revision`),
    };
  });
  if (!Array.isArray(value.assignments)) throw corrupt("mandate.baseline.assignments must be an array");
  if (value.assignments.length > MAX_MANDATE_ASSIGNMENTS) {
    throw corrupt(`mandate.baseline.assignments exceeds ${MAX_MANDATE_ASSIGNMENTS} entries`);
  }
  const assignments = value.assignments.map((entry, index) => {
    if (!isPlainObject(entry)) throw corrupt(`mandate.baseline.assignments[${index}] must be an object`);
    return {
      workerId: mandateStoredText(entry.workerId, `mandate.baseline.assignments[${index}].workerId`),
      assignment: mandateStoredText(entry.assignment, `mandate.baseline.assignments[${index}].assignment`),
    };
  });
  const payload = {
    briefRef: mandateStoredText(value.briefRef, "mandate.baseline.briefRef"),
    frontierRef: mandateStoredText(value.frontierRef, "mandate.baseline.frontierRef"),
    frontierContractIds: mandateStoredList(value.frontierContractIds, "mandate.baseline.frontierContractIds"),
    contracts,
    decisions: mandateStoredList(value.decisions, "mandate.baseline.decisions"),
    unresolvedChoices: mandateStoredList(value.unresolvedChoices, "mandate.baseline.unresolvedChoices"),
    // Absent on a packet recorded before the carry-forward rule existed.
    carriedForwardChoices:
      value.carriedForwardChoices === undefined
        ? []
        : mandateStoredList(
            value.carriedForwardChoices,
            "mandate.baseline.carriedForwardChoices",
            MAX_MANDATE_CARRIED_CHOICES,
          ),
    integrated: mandateStoredList(value.integrated, "mandate.baseline.integrated"),
    candidates: mandateStoredList(value.candidates, "mandate.baseline.candidates"),
    assignments,
    nextActions: mandateStoredList(value.nextActions, "mandate.baseline.nextActions"),
    exclusions: mandateStoredList(value.exclusions, "mandate.baseline.exclusions"),
  };
  if (mandateDigest(payload) !== digest) {
    throw corrupt("mandate.baseline.digest does not match the recorded packet content");
  }
  if (!isFiniteNumber(value.setAt)) throw corrupt("mandate.baseline.setAt is invalid");
  if (typeof value.setBySessionId !== "string" || !value.setBySessionId) {
    throw corrupt("mandate.baseline.setBySessionId is missing");
  }
  if (!isStringOrNull(value.setBySessionFile)) {
    throw corrupt("mandate.baseline.setBySessionFile is invalid");
  }
  return {
    revision: value.revision,
    digest,
    ...payload,
    setAt: value.setAt,
    setBySessionId: value.setBySessionId,
    setBySessionFile: value.setBySessionFile,
  };
}

function validateMandateReconciliation(value: unknown): MandateReconciliation {
  if (!isPlainObject(value)) throw corrupt("mandate.reconciliation must be an object or null");
  if (!isNonNegativeInteger(value.generation) || value.generation < 1) {
    throw corrupt("mandate.reconciliation.generation is invalid");
  }
  if (typeof value.sessionFile !== "string" || !value.sessionFile.trim()) {
    throw corrupt("mandate.reconciliation.sessionFile is missing");
  }
  if (typeof value.runtimeId !== "string" || !value.runtimeId.trim()) {
    throw corrupt("mandate.reconciliation.runtimeId is missing");
  }
  if (!isNonNegativeInteger(value.baselineRevision) || value.baselineRevision < 1) {
    throw corrupt("mandate.reconciliation.baselineRevision is invalid");
  }
  if (typeof value.baselineDigest !== "string" || !/^[0-9a-f]{64}$/.test(value.baselineDigest)) {
    throw corrupt("mandate.reconciliation.baselineDigest is invalid");
  }
  if (!isFiniteNumber(value.reconciledAt)) throw corrupt("mandate.reconciliation.reconciledAt is invalid");
  const workerRuns: MandateWorkerRun[] = [];
  if (value.workerRuns !== undefined) {
    if (!Array.isArray(value.workerRuns) || value.workerRuns.length > MAX_MANDATE_ASSIGNMENTS) {
      throw corrupt(`mandate.reconciliation.workerRuns must be an array of at most ${MAX_MANDATE_ASSIGNMENTS}`);
    }
    for (const [index, entry] of value.workerRuns.entries()) {
      if (!isPlainObject(entry)) throw corrupt(`mandate.reconciliation.workerRuns[${index}] must be an object`);
      if (typeof entry.workerId !== "string" || !entry.workerId.trim()) {
        throw corrupt(`mandate.reconciliation.workerRuns[${index}].workerId is missing`);
      }
      if (typeof entry.runId !== "string" || !entry.runId.trim()) {
        throw corrupt(`mandate.reconciliation.workerRuns[${index}].runId is missing`);
      }
      workerRuns.push({ workerId: entry.workerId, runId: entry.runId });
    }
  }
  return {
    generation: value.generation,
    sessionFile: value.sessionFile,
    runtimeId: value.runtimeId,
    baselineRevision: value.baselineRevision,
    baselineDigest: value.baselineDigest,
    reconciledAt: value.reconciledAt,
    workerRuns,
  };
}

function validateMandateRecord(value: unknown): MandateRecord | null {
  if (value == null) return null;
  if (!isPlainObject(value)) throw corrupt("mandate must be an object or null");
  const baseline = value.baseline == null ? null : validateMandateBaseline(value.baseline);
  const reconciliation =
    value.reconciliation == null ? null : validateMandateReconciliation(value.reconciliation);
  if (reconciliation && !baseline) {
    throw corrupt("mandate.reconciliation exists without a baseline packet");
  }
  return { baseline, reconciliation };
}

function mandateInputText(value: unknown, field: string): string {
  if (value == null) return "";
  if (typeof value !== "string") {
    throw new CoordinationError("invalid", `${field} must be a string.`, { recoverable: false });
  }
  if (value.length > MAX_MANDATE_TEXT_CHARS) {
    throw new CoordinationError("invalid", `${field} exceeds ${MAX_MANDATE_TEXT_CHARS} characters.`, {
      recoverable: false,
    });
  }
  if (value.includes("\u0000")) {
    throw new CoordinationError("invalid", `${field} must not contain NUL bytes.`, { recoverable: false });
  }
  return value;
}

function mandateInputList(value: unknown, field: string, max = MAX_MANDATE_REFS): string[] {
  if (value == null) return [];
  if (!Array.isArray(value)) {
    throw new CoordinationError("invalid", `${field} must be an array.`, { recoverable: false });
  }
  if (value.length > max) {
    throw new CoordinationError("invalid", `${field} exceeds ${max} entries.`, { recoverable: false });
  }
  return value.map((entry, index) => mandateInputText(entry, `${field}[${index}]`));
}

function normalizeMandatePacket(input: unknown): Parameters<typeof mandateCanonicalPayload>[0] {
  if (!isPlainObject(input)) {
    throw new CoordinationError("invalid", "A mandate packet object is required.", { recoverable: false });
  }
  const contractsValue = input.contracts ?? [];
  if (!Array.isArray(contractsValue) || contractsValue.length > MAX_MANDATE_CONTRACTS) {
    throw new CoordinationError("invalid", `contracts must be an array of at most ${MAX_MANDATE_CONTRACTS}.`, {
      recoverable: false,
    });
  }
  const contracts = contractsValue.map((entry, index) => {
    if (!isPlainObject(entry)) {
      throw new CoordinationError("invalid", `contracts[${index}] must be an object.`, { recoverable: false });
    }
    return {
      id: mandateInputText(entry.id, `contracts[${index}].id`),
      revision: mandateInputText(entry.revision, `contracts[${index}].revision`),
    };
  });
  const assignmentsValue = input.assignments ?? [];
  if (!Array.isArray(assignmentsValue) || assignmentsValue.length > MAX_MANDATE_ASSIGNMENTS) {
    throw new CoordinationError("invalid", `assignments must be an array of at most ${MAX_MANDATE_ASSIGNMENTS}.`, {
      recoverable: false,
    });
  }
  const assignments = assignmentsValue.map((entry, index) => {
    if (!isPlainObject(entry)) {
      throw new CoordinationError("invalid", `assignments[${index}] must be an object.`, { recoverable: false });
    }
    return {
      workerId: mandateInputText(entry.workerId, `assignments[${index}].workerId`),
      assignment: mandateInputText(entry.assignment, `assignments[${index}].assignment`),
    };
  });
  // `carriedForwardChoices` is derived from the prior revision, not supervisor
  // input. The normalizer builds an explicit payload from the accepted fields,
  // so a supplied value here is ignored (and never reaches the digest).
  return {
    briefRef: mandateInputText(input.briefRef, "briefRef"),
    frontierRef: mandateInputText(input.frontierRef, "frontierRef"),
    frontierContractIds: mandateInputList(input.frontierContractIds, "frontierContractIds"),
    contracts,
    decisions: mandateInputList(input.decisions, "decisions"),
    unresolvedChoices: mandateInputList(input.unresolvedChoices, "unresolvedChoices"),
    integrated: mandateInputList(input.integrated, "integrated"),
    candidates: mandateInputList(input.candidates, "candidates"),
    assignments,
    nextActions: mandateInputList(input.nextActions, "nextActions"),
    exclusions: mandateInputList(input.exclusions, "exclusions"),
  };
}

/**
 * Structural and cross-reference consistency for a recorded packet. These are
 * identity checks over explicit fields; narrative approval is never inferred.
 * Recorded unresolved choices are preserved and *fail closed*: reconciliation
 * must not turn an open consequential choice into authorization, and only an
 * explicit new supervisor baseline revision (decision recorded / choice
 * removed) can clear it.
 */
export function mandateConflicts(baseline: MandateBaseline, state: ImplementationState): string[] {
  const conflicts: string[] = [];
  if (!baseline.briefRef.trim()) conflicts.push("The original brief reference (briefRef) is missing.");
  if (!baseline.frontierRef.trim()) conflicts.push("The approved frontier reference (frontierRef) is missing.");
  if (baseline.contracts.length === 0) {
    conflicts.push("No exact approved contract identities were recorded.");
  }
  const contractIds = new Map<string, string>();
  for (const contract of baseline.contracts) {
    if (!contract.id.trim()) conflicts.push("A contract identity has an empty id.");
    if (!contract.revision.trim()) {
      conflicts.push(`Contract \"${contract.id}\" has no approved revision.`);
    }
    if (contract.id) {
      if (contractIds.has(contract.id)) {
        conflicts.push(`Contract identity \"${contract.id}\" is recorded more than once; approval is ambiguous.`);
      } else {
        contractIds.set(contract.id, contract.revision);
      }
    }
  }
  if (baseline.frontierContractIds.length === 0) {
    conflicts.push("The approved frontier names no contract identities.");
  }
  const frontierIds = new Set<string>();
  for (const id of baseline.frontierContractIds) {
    if (!id.trim()) {
      conflicts.push("The approved frontier contains an empty contract identity.");
      continue;
    }
    if (frontierIds.has(id)) {
      conflicts.push(`The approved frontier names contract \"${id}\" more than once.`);
    }
    frontierIds.add(id);
    if (!contractIds.has(id)) {
      conflicts.push(`The approved frontier names contract \"${id}\" which is absent from the exact contract list.`);
    }
  }
  const duplicateWithin = (values: string[], label: string) => {
    const seen = new Set<string>();
    for (const value of values) {
      if (!value.trim()) conflicts.push(`${label} reference is empty.`);
      if (seen.has(value)) conflicts.push(`${label} reference \"${value}\" is recorded more than once.`);
      seen.add(value);
    }
    return seen;
  };
  const decisions = duplicateWithin(baseline.decisions, "Decision");
  const unresolved = duplicateWithin(baseline.unresolvedChoices, "Unresolved choice");
  for (const choice of unresolved) {
    if (choice.trim()) {
      conflicts.push(
        `Unresolved consequential choice \"${choice}\" must be explicitly decided by the supervisor in a new baseline revision before reconciliation or dispatch.`,
      );
    }
    if (decisions.has(choice)) {
      conflicts.push(
        `Choice \"${choice}\" is listed as both decided and unresolved; reconciliation must not silently resolve it.`,
      );
    }
  }
  // A revision replaces the packet wholesale, so an omitted choice must stay
  // visible as a conflict until an explicit decision records it. `revision - 1`
  // is the revision this packet immediately replaced (where the choice was
  // unresolved or already carried).
  for (const choice of baseline.carriedForwardChoices) {
    conflicts.push(
      `Unresolved choice "${choice}" from revision ${Math.max(1, baseline.revision - 1)} was omitted without a recorded decision; ` +
        `a supervisor revision must record the decision (decisions) before reconciliation or dispatch.`,
    );
  }
  const integrated = duplicateWithin(baseline.integrated, "Integrated candidate");
  const candidates = duplicateWithin(baseline.candidates, "Candidate");
  for (const ref of candidates) {
    if (integrated.has(ref)) {
      conflicts.push(`Candidate \"${ref}\" is listed as both integrated and an unintegrated candidate.`);
    }
  }
  const assigned = new Set<string>();
  for (const assignment of baseline.assignments) {
    if (!assignment.workerId.trim()) {
      conflicts.push("A worker assignment has an empty worker id.");
    } else if (assigned.has(assignment.workerId)) {
      conflicts.push(`Worker \"${assignment.workerId}\" has more than one assignment; duplicate dispatch is ambiguous.`);
    }
    assigned.add(assignment.workerId);
    if (!assignment.assignment.trim()) {
      conflicts.push(`Worker \"${assignment.workerId}\" has an empty assignment.`);
    }
    if (assignment.workerId && !state.workers[assignment.workerId]) {
      conflicts.push(`Worker assignment \"${assignment.workerId}\" is absent from the durable worker inventory.`);
    }
  }
  if (baseline.nextActions.length === 0) {
    conflicts.push("No next permitted actions were recorded.");
  }
  return conflicts;
}

function unassignedRunningWorkerIds(baseline: MandateBaseline, state: ImplementationState): string[] {
  const assigned = new Set(baseline.assignments.map((entry) => entry.workerId));
  return Object.values(state.workers)
    .filter((worker) => worker.status === "running" && !assigned.has(worker.workerId))
    .map((worker) => worker.workerId);
}

function runningWorkerRuns(state: ImplementationState): MandateWorkerRun[] {
  return Object.values(state.workers)
    .filter((worker) => worker.status === "running")
    .map((worker) => ({ workerId: worker.workerId, runId: worker.runId }))
    .sort((left, right) =>
      left.workerId === right.workerId
        ? left.runId.localeCompare(right.runId)
        : left.workerId.localeCompare(right.workerId),
    );
}

function uncoveredRunningWorkers(
  state: ImplementationState,
  reconciliation: MandateReconciliation,
): MandateWorkerRun[] {
  const covered = new Set(reconciliation.workerRuns.map((entry) => `${entry.workerId}\u0000${entry.runId}`));
  return runningWorkerRuns(state).filter((entry) => !covered.has(`${entry.workerId}\u0000${entry.runId}`));
}

function validateRequestDelivery(value: unknown): RequestDeliveryRecord | null {
  if (value == null) return null;
  if (!isPlainObject(value)) throw corrupt("request delivery must be an object or null");
  if (!["sending", "delivered", "failed"].includes(String(value.state))) {
    throw corrupt("request delivery state is invalid");
  }
  if (!isFiniteNumber(value.at)) throw corrupt("request delivery timestamp is invalid");
  if (!isStringOrNull(value.targetPath)) throw corrupt("request delivery targetPath is invalid");
  if (!isStringOrNull(value.error)) throw corrupt("request delivery error is invalid");
  return {
    state: value.state as RequestDeliveryState,
    at: value.at,
    targetPath: value.targetPath as string | null,
    error: value.error as string | null,
  };
}

function validateRequestRecord(value: unknown): RequestRecord {
  if (!isPlainObject(value)) throw corrupt("request record must be an object");
  if (typeof value.id !== "string" || !value.id.trim()) throw corrupt("request id is invalid");
  if (value.kind !== "relay" && value.kind !== "slice-ready") throw corrupt(`request ${value.id} kind is invalid`);
  if (typeof value.sourceImplementationId !== "string" || !IMPLEMENTATION_ID_RE.test(value.sourceImplementationId)) {
    throw corrupt(`request ${value.id} source implementation is invalid`);
  }
  if (!isNonNegativeInteger(value.generation) || value.generation < 1) {
    throw corrupt(`request ${value.id} generation is invalid`);
  }
  if (
    value.targetImplementationId !== null &&
    (typeof value.targetImplementationId !== "string" || !IMPLEMENTATION_ID_RE.test(value.targetImplementationId))
  ) {
    throw corrupt(`request ${value.id} target implementation is invalid`);
  }
  if (value.kind === "relay" && typeof value.targetImplementationId !== "string") {
    throw corrupt(`request ${value.id} relay target is missing`);
  }
  if (value.kind === "slice-ready" && value.targetImplementationId !== null) {
    throw corrupt(`request ${value.id} slice-ready must not name a target implementation`);
  }
  if (typeof value.body !== "string" || !value.body.trim() || value.body.length > MAX_REQUEST_BODY_CHARS) {
    throw corrupt(`request ${value.id} body is invalid`);
  }
  if (!["pending", "delivered", "declined"].includes(String(value.state))) {
    throw corrupt(`request ${value.id} state is invalid`);
  }
  if (!isFiniteNumber(value.createdAt) || !isFiniteNumber(value.updatedAt)) {
    throw corrupt(`request ${value.id} timestamps are invalid`);
  }
  if (!isFiniteNumber(value.deliveredAt) && value.deliveredAt !== null) {
    throw corrupt(`request ${value.id} deliveredAt is invalid`);
  }
  if (!isFiniteNumber(value.declinedAt) && value.declinedAt !== null) {
    throw corrupt(`request ${value.id} declinedAt is invalid`);
  }
  if (!isStringOrNull(value.declineReason)) throw corrupt(`request ${value.id} decline reason is invalid`);
  return {
    id: value.id,
    kind: value.kind,
    sourceImplementationId: value.sourceImplementationId,
    generation: value.generation,
    targetImplementationId: value.targetImplementationId as string | null,
    body: value.body,
    state: value.state as RequestState,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    delivery: validateRequestDelivery(value.delivery),
    deliveredAt: value.deliveredAt as number | null,
    declinedAt: value.declinedAt as number | null,
    declineReason: value.declineReason as string | null,
  };
}

function validateState(value: unknown): ImplementationState {
  if (!isPlainObject(value)) throw corrupt("state must be an object");
  if (!isSupportedStateVersion(value.version)) {
    throw corrupt(`unsupported state version ${String(value.version)}`);
  }
  if (typeof value.implementationId !== "string" || !IMPLEMENTATION_ID_RE.test(value.implementationId)) {
    throw corrupt("implementationId is invalid");
  }
  if (typeof value.coordinationDir !== "string" || !isAbsolute(value.coordinationDir)) {
    throw corrupt("coordinationDir is not absolute");
  }
  if (typeof value.supervisorSessionId !== "string" || !value.supervisorSessionId) {
    throw corrupt("supervisorSessionId is missing");
  }
  if (!isPlainObject(value.workers)) throw corrupt("workers must be an object");
  const workers: Record<string, WorkerRecord> = {};
  for (const [id, record] of Object.entries(value.workers)) {
    const parsed = validateWorker(record);
    if (!parsed || parsed.workerId !== id) throw corrupt(`worker record ${id} is invalid`);
    workers[id] = parsed;
  }
  if (!Array.isArray(value.events)) throw corrupt("events must be an array");
  const events = value.events.map(validateEvent).filter((e): e is PendingEvent => e != null);
  // Owner requests were added in version 7; an absent field means none, so a
  // version-6 registry still loads and upgrades on its next write.
  let requests: RequestRecord[] = [];
  if (value.requests !== undefined) {
    if (!Array.isArray(value.requests)) throw corrupt("requests must be an array");
    requests = value.requests.map(validateRequestRecord);
  }
  if (!Array.isArray(value.previousOwners)) throw corrupt("previousOwners must be an array");
  const previousOwners = value.previousOwners
    .map(validateOwner)
    .filter((o): o is OwnerLease => o != null)
    .slice(-MAX_OWNER_HISTORY);
  const handoverHistory = Array.isArray(value.handoverHistory)
    ? value.handoverHistory.filter(isPlainObject).slice(-MAX_HANDOVER_HISTORY).map((h) => ({
        id: typeof h.id === "string" ? h.id : "",
        phase: (["prepared", "committed", "adopted", "cancelled", "failed"].includes(String(h.phase))
          ? h.phase
          : "failed") as HandoverPhase,
        fromGeneration: isNonNegativeInteger(h.fromGeneration) ? h.fromGeneration : 0,
        toGeneration: isNonNegativeInteger(h.toGeneration) ? h.toGeneration : 0,
        requestedAt: isFiniteNumber(h.requestedAt) ? h.requestedAt : 0,
        updatedAt: isFiniteNumber(h.updatedAt) ? h.updatedAt : 0,
      }))
    : [];
  const lastError = isPlainObject(value.lastError)
    ? {
        code: typeof value.lastError.code === "string" ? value.lastError.code : "error",
        message: typeof value.lastError.message === "string" ? value.lastError.message : "unknown",
        at: isFiniteNumber(value.lastError.at) ? value.lastError.at : 0,
      }
    : null;
  const owner = validateOwner(value.owner);
  const handover = validateHandover(value.handover);
  const contextHandover = validateContextHandover(value.contextHandover);
  const execution = validateExecution(
    value.execution,
    isFiniteNumber(value.createdAt) ? value.createdAt : 0,
    value.version === 1,
  );
  const shutdown = validateShutdownAccounting(value.shutdown, execution.stop);
  const mandate = validateMandateRecord(value.mandate);
  // Verification is evidence, not authority: absence is "missing", and a
  // malformed ledger fails closed rather than silently reading as no records.
  let verification: VerificationLedger | null = null;
  if (value.verification !== undefined && value.verification !== null) {
    const parsedLedger = validateVerificationLedger(value.verification);
    if (!parsedLedger.ok) throw corrupt(`verification ledger is invalid: ${parsedLedger.reason}`);
    verification = parsedLedger.ledger;
  }
  if (value.revision !== undefined && !isNonNegativeInteger(value.revision)) {
    throw corrupt("revision is invalid");
  }
  if (value.version === STATE_VERSION && value.revision === undefined) {
    throw corrupt("revision is missing from the current registry schema");
  }
  if (value.version >= 5 && value.mandate === undefined) {
    throw corrupt("mandate is missing from the current registry schema");
  }
  const maxKnownGeneration = Math.max(
    0,
    owner?.generation ?? 0,
    ...previousOwners.map((entry) => entry.generation),
    handover?.fromGeneration ?? 0,
    handover?.toGeneration ?? 0,
    handover?.toOwner?.generation ?? 0,
    contextHandover?.generation ?? 0,
    ...Object.values(workers).map((worker) => worker.ownerGeneration),
  );
  if (!isNonNegativeInteger(value.generationHighWater) || value.generationHighWater < 1) {
    throw corrupt(
      "generationHighWater is missing; monotonic generation safety cannot be proven (explicit operator recovery required)",
    );
  }
  const highWater = value.generationHighWater;
  if (highWater < maxKnownGeneration) {
    throw corrupt("generationHighWater is below a live/prior/handover/worker generation");
  }
  let runtimeError: ImplementationState["runtimeError"] = null;
  if (value.runtimeError != null) {
    if (!isPlainObject(value.runtimeError)) throw corrupt("runtimeError must be an object or null");
    const error = value.runtimeError;
    if (!isNonNegativeInteger(error.generation) || error.generation < 1) {
      throw corrupt("runtimeError generation is invalid");
    }
    if (typeof error.sessionFile !== "string" || !error.sessionFile.trim()) {
      throw corrupt("runtimeError session identity is missing or empty");
    }
    if (typeof error.runtimeId !== "string" || !error.runtimeId.trim()) {
      throw corrupt("runtimeError runtime identity is missing or empty");
    }
    if (typeof error.phase !== "string" || !error.phase.trim()) {
      throw corrupt("runtimeError phase is missing or empty");
    }
    if (typeof error.message !== "string" || !isFiniteNumber(error.at)) {
      throw corrupt("runtimeError evidence is invalid");
    }
    runtimeError = {
      generation: error.generation,
      sessionFile: error.sessionFile,
      runtimeId: error.runtimeId,
      phase: error.phase,
      message: error.message,
      at: error.at,
    };
  }
  return {
    version: STATE_VERSION,
    implementationId: value.implementationId,
    coordinationDir: value.coordinationDir,
    supervisorSessionId: value.supervisorSessionId,
    supervisorSessionFile: isStringOrNull(value.supervisorSessionFile) ? value.supervisorSessionFile : null,
    createdAt: isFiniteNumber(value.createdAt) ? value.createdAt : 0,
    updatedAt: isFiniteNumber(value.updatedAt) ? value.updatedAt : 0,
    generationHighWater: highWater,
    revision: isNonNegativeInteger(value.revision) ? value.revision : 0,
    execution,
    shutdown,
    verification,
    mandate,
    runtimeError,
    owner,
    previousOwners,
    workers,
    handover: validateHandover(value.handover),
    contextHandover,
    handoverHistory,
    events,
    requests,
    lastError,
  };
}

// ── Owner request operations ─────────────────────────────────────────────────

function findRequest(state: ImplementationState, requestId: string): RequestRecord {
  const request = state.requests.find((entry) => entry.id === requestId);
  if (!request) {
    throw new CoordinationError(
      "not-found",
      `No request "${requestId}" is recorded for implementation "${state.implementationId}".`,
    );
  }
  return request;
}

/** The exact current owner's identity must match the lease (invariant 2). */
function assertRequestOwner(
  state: ImplementationState,
  generation: number,
  expectedOwner: { sessionFile: string; runtimeId: string },
  action: string,
): void {
  const owner = state.owner;
  if (!owner || owner.generation !== generation) {
    throw new CoordinationError(
      "stale-generation",
      `${action} refused: generation ${generation} is not the current owner of "${state.implementationId}".`,
      { recoverable: false },
    );
  }
  if (resolve(expectedOwner.sessionFile) !== resolve(owner.sessionFile) || expectedOwner.runtimeId !== owner.runtimeId) {
    throw new CoordinationError(
      "forbidden",
      `${action} refused: the session file/runtime identity does not match owner generation ${generation}; ` +
        "generation labels alone are not authority.",
      { recoverable: false },
    );
  }
  if (owner.status !== "active") {
    throw new CoordinationError(
      "conflict",
      `${action} refused: owner generation ${generation} is "${owner.status}", not active.`,
    );
  }
}

/**
 * File one durable owner request. The exact current owner only, while execution
 * is running and no handover is prepared or committed. A relay target must be a
 * managed implementation with the same supervisor. The record is stored in the
 * filing owner's registry and names the target implementation, never a
 * session.
 */
export function fileRequest(params: {
  coordinationDir: string;
  implementationId: string;
  generation: number;
  expectedOwner: { sessionFile: string; runtimeId: string };
  kind: RequestKind;
  targetImplementationId?: string | null;
  body: string;
  io?: CoordinationIo;
}): RequestRecord {
  const io = params.io ?? nodeCoordinationIo;
  const implementationId = assertImplementationId(params.implementationId);
  if (params.kind !== "relay" && params.kind !== "slice-ready") {
    throw new CoordinationError("invalid", `Unknown request kind "${String(params.kind)}"; nothing was written.`, {
      recoverable: false,
    });
  }
  const body = boundedText(params.body, "request body", MAX_REQUEST_BODY_CHARS);
  const target =
    params.kind === "relay" ? assertImplementationId(params.targetImplementationId ?? "") : null;
  if (target === implementationId) {
    throw new CoordinationError("invalid", "A relay target must be a different implementation; nothing was written.", {
      recoverable: false,
    });
  }
  const targetState = target ? readImplementation(params.coordinationDir, target, io) : null;
  if (target && !targetState) {
    throw new CoordinationError(
      "not-found",
      `Request refused: no managed implementation "${target}" exists in ${params.coordinationDir}; nothing was written.`,
      { recoverable: false },
    );
  }
  return mutateImplementation(
    params.coordinationDir,
    implementationId,
    (state) => {
      if (!state) {
        throw new CoordinationError("not-found", `No managed implementation "${implementationId}".`);
      }
      assertRequestOwner(state, params.generation, params.expectedOwner, "Request");
      assertExecutionRunning(state, "Request");
      if (handoverBlocksDelivery(state)) {
        throw new CoordinationError(
          "conflict",
          `Request refused: a handover for "${implementationId}" is ${state.handover?.phase}; file requests only while ` +
            "the owner is running without an in-flight handover.",
        );
      }
      if (targetState && targetState.supervisorSessionId !== state.supervisorSessionId) {
        throw new CoordinationError(
          "forbidden",
          `Request refused: target implementation "${target}" is supervised by a different session; nothing was written.`,
          { recoverable: false },
        );
      }
      const now = io.now();
      const request: RequestRecord = {
        id: `request-${randomUUID()}`,
        kind: params.kind,
        sourceImplementationId: state.implementationId,
        generation: params.generation,
        targetImplementationId: target,
        body,
        state: "pending",
        createdAt: now,
        updatedAt: now,
        delivery: null,
        deliveredAt: null,
        declinedAt: null,
        declineReason: null,
      };
      state.requests.push(request);
      return request;
    },
    { requireExisting: true, io },
  );
}

/** Requests the supervisor poll may surface: pending and never sent. */
export function pendingRequests(state: ImplementationState): RequestRecord[] {
  return state.requests.filter((request) => request.state === "pending" && request.delivery === null);
}

/**
 * Record that the supervisor's relay `write` crossed its call boundary. A
 * durable `sending` record is the at-most-once boundary: neither a reload nor
 * an unknown outcome ever resends the relay.
 */
export function recordRequestSend(params: {
  coordinationDir: string;
  implementationId: string;
  requestId: string;
  targetPath: string;
  io?: CoordinationIo;
}): RequestRecord {
  const io = params.io ?? nodeCoordinationIo;
  return mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      const request = findRequest(state, params.requestId);
      if (request.state !== "pending") {
        throw new CoordinationError(
          "conflict",
          `Request ${params.requestId} is ${request.state}; its delivery boundary is closed.`,
        );
      }
      if (request.delivery) {
        throw new CoordinationError(
          "conflict",
          `Request ${params.requestId} already crossed the send boundary (${request.delivery.state}); it is never sent twice.`,
        );
      }
      const now = io.now();
      request.delivery = { state: "sending", at: now, targetPath: params.targetPath, error: null };
      request.updatedAt = now;
      return request;
    },
    { requireExisting: true, io },
  );
}

/**
 * Record the observed outcome of a relay `write`. A delivered send is terminal
 * `delivered`; a failed send is terminal `declined` with the transport text in
 * `delivery.error`, so a dead send is never left visible as `pending` and is
 * never replayed. A request already declined by the supervisor ignores a late
 * observation: that decision is final.
 */
export function recordRequestDelivery(params: {
  coordinationDir: string;
  implementationId: string;
  requestId: string;
  delivered: boolean;
  error?: string;
  io?: CoordinationIo;
}): RequestRecord {
  const io = params.io ?? nodeCoordinationIo;
  return mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      const request = findRequest(state, params.requestId);
      // A supervisor decline is terminal even while the send outcome is unknown
      // (for example after a lost tool result). A late observation never
      // replaces the recorded decision.
      if (request.state !== "pending") return { result: request, persist: false };
      if (!request.delivery || request.delivery.state !== "sending") {
        throw new CoordinationError(
          "conflict",
          `Request ${params.requestId} has no send boundary to complete (${request.delivery?.state ?? "none"}).`,
        );
      }
      const now = io.now();
      const failure = params.delivered
        ? null
        : (optionalText(params.error, "request delivery error") ?? "the relay write failed");
      request.delivery = {
        state: params.delivered ? "delivered" : "failed",
        at: now,
        targetPath: request.delivery.targetPath,
        error: failure,
      };
      if (params.delivered) {
        request.state = "delivered";
        request.deliveredAt = now;
      } else {
        // The send is terminal evidence, not a retryable pending: the request
        // is visible as declined and never resurfaced. The transport text stays
        // in `delivery.error`; only the supervisor supplies `declineReason`.
        request.state = "declined";
        request.declinedAt = now;
      }
      request.updatedAt = now;
      return request;
    },
    { requireExisting: true, io },
  );
}

/**
 * Supervisor acknowledgement of a request outcome. `slice-ready` is delivered
 * or declined here because it has no external send. A relay is delivered only
 * from the observed write, never by hand; it may be declined at any time,
 * including while its send outcome is unknown after a lost tool result. The
 * unknown send stays durable evidence and a late observation cannot replace the
 * decline. Repeating an acknowledged outcome is a no-op.
 */
export function acknowledgeRequest(params: {
  coordinationDir: string;
  implementationId: string;
  requestId: string;
  outcome: "delivered" | "declined";
  reason?: string;
  io?: CoordinationIo;
}): { request: RequestRecord; changed: boolean } {
  const io = params.io ?? nodeCoordinationIo;
  if (params.outcome !== "delivered" && params.outcome !== "declined") {
    throw new CoordinationError("invalid", `Unknown request outcome "${String(params.outcome)}".`, {
      recoverable: false,
    });
  }
  const reason = params.outcome === "declined" ? optionalText(params.reason, "request decline reason") : null;
  return mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (state): { result: { request: RequestRecord; changed: boolean }; persist?: boolean } => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      const request = findRequest(state, params.requestId);
      if (request.state !== "pending") return { result: { request, changed: false }, persist: false };
      if (params.outcome === "delivered" && request.kind === "relay") {
        throw new CoordinationError(
          "conflict",
          `Request ${params.requestId} is a relay: its delivery is recorded from the supervisor's exact write, ` +
            "never acknowledged by hand.",
          { recoverable: false },
        );
      }
      const now = io.now();
      request.state = params.outcome === "delivered" ? "delivered" : "declined";
      request.updatedAt = now;
      if (params.outcome === "delivered") {
        request.deliveredAt = now;
      } else {
        request.declinedAt = now;
        request.declineReason = reason;
      }
      return { result: { request, changed: true }, persist: true };
    },
    { requireExisting: true, io },
  );
}

export interface RequestsForImplementation {
  /** Every relay whose source or target is the implementation, plus its slice-ready requests. */
  requests: RequestRecord[];
  /** Unreadable other registries skipped while collecting cross-registry relays. */
  skipped: string[];
}

/**
 * Read every request that concerns `implementationId`: the ones it filed, and
 * relays another implementation filed against it. Relays live in their filing
 * owner's registry; this view collects the cross-registry relays addressed to
 * the target, so the target's owner restart loses none of them.
 */
export function requestsForImplementation(
  coordinationDir: string,
  implementationId: string,
  io: CoordinationIo = nodeCoordinationIo,
): RequestsForImplementation {
  const requests: RequestRecord[] = [];
  const skipped: string[] = [];
  for (const id of listImplementationIds(coordinationDir)) {
    let state: ImplementationState | null;
    try {
      state = readImplementation(coordinationDir, id, io);
    } catch (error) {
      // Status stays readable when an unrelated registry is busy or damaged.
      skipped.push(id);
      continue;
    }
    if (!state) continue;
    for (const request of state.requests) {
      const source = request.sourceImplementationId === implementationId;
      const target = request.kind === "relay" && request.targetImplementationId === implementationId;
      if (source || target) requests.push(request);
    }
  }
  return {
    requests: requests.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)),
    skipped,
  };
}

// ── Lock + persistence ───────────────────────────────────────────────────────

interface LockPayload {
  token: string;
  pid: number;
  at: number;
  implementationId: string;
}

function readLock(paths: CoordinationPaths, io: CoordinationIo): LockPayload | null {
  const raw = io.readFile(paths.lockPath);
  if (raw == null) return null;
  try {
    const parsed = JSON.parse(raw) as LockPayload;
    if (isPlainObject(parsed) && typeof parsed.token === "string" && isFiniteNumber(parsed.at)) {
      return parsed;
    }
  } catch {
    /* corrupt lock is treated as held below */
  }
  return { token: "", pid: 0, at: 0, implementationId: "" };
}

function acquireLock(
  paths: CoordinationPaths,
  io: CoordinationIo,
  options: { retryAttempts?: number; staleMs?: number } = {},
): { token: string; release: () => void } {
  const retryAttempts = options.retryAttempts ?? LOCK_RETRY_ATTEMPTS;
  const staleMs = options.staleMs ?? LOCK_STALE_MS;
  io.ensureDir(paths.implementationDir);
  const token = `${io.pid()}-${randomUUID()}`;

  for (let attempt = 0; attempt <= retryAttempts; attempt++) {
    const payload: LockPayload = {
      token,
      pid: io.pid(),
      at: io.now(),
      implementationId: paths.implementationDir,
    };
    if (io.createExclusive(paths.lockPath, JSON.stringify(payload))) {
      return {
        token,
        release() {
          const current = readLock(paths, io);
          if (current?.token === token) io.remove(paths.lockPath);
        },
      };
    }

    const held = readLock(paths, io);
    if (!held) {
      // Vanished between create and read; retry immediately.
      if (attempt < retryAttempts) continue;
    }
    const age = held ? Math.max(0, io.now() - held.at) : 0;
    const fileAge = Math.max(0, io.now() - (io.mtimeMs(paths.lockPath) ?? io.now()));
    const recentUnreadable = !!held && !held.token && fileAge < 2_000;
    if (recentUnreadable && attempt < retryAttempts) {
      // A live writer may still be publishing (legacy/partial lock). Give it a
      // brief grace window instead of declaring it stale.
      sleepSync(LOCK_RETRY_MS);
      continue;
    }
    const ownerDead = held ? held.pid > 0 && !io.isProcessAlive(held.pid) : true;
    const stale = !held || age > staleMs || ownerDead;
    if (stale) {
      throw new CoordinationError(
        "stale-lock",
        `Coordination lock for ${paths.implementationDir} appears stale or unreadable ` +
          `(age ${age}ms, pid ${held?.pid ?? "unknown"}). Refusing to guess ownership.`,
        {
          hint:
            "Confirm no other managed runtime is active, then remove the lock file manually or via subagent_handover recover mode=clear-stale-lock with explicit confirm.",
        },
      );
    }
    if (attempt === retryAttempts) {
      throw new CoordinationError(
        "busy",
        `Coordination registry is busy (held by pid ${held?.pid ?? "unknown"} for ${age}ms).`,
        { hint: "Retry shortly; concurrent mutations are serialized, never merged." },
      );
    }
    sleepSync(LOCK_RETRY_MS);
  }
  throw new CoordinationError("busy", "Could not acquire the coordination lock.");
}

/**
 * Read execution authority from a registry that fails full validation because
 * of unrelated damage. Only the execution record itself is trusted, and only
 * after the same strict validation used for a healthy registry. This is
 * recovery evidence extraction, not a general "parse arbitrary corruption"
 * path and not a source of new authority.
 *
 * `unproven` means recovery cannot tell whether a stop was recorded; callers
 * must fail closed instead of restoring an older (possibly running) backup.
 * `legacy` is the supported pre-execution schema, where no stop could exist.
 */
type CurrentExecutionEvidence =
  | {
      kind: "valid";
      execution: ExecutionRecord;
      shutdown: ShutdownAccountingRecord | null;
      verification: VerificationLedger | null;
      revision: number;
    }
  | { kind: "legacy" }
  | { kind: "unproven"; reason: string };

function readCurrentExecutionEvidence(raw: string | null): CurrentExecutionEvidence {
  if (raw == null) return { kind: "unproven", reason: "state.json exists but could not be read" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      kind: "unproven",
      reason: `state.json JSON is unparseable (${error instanceof Error ? error.message : String(error)})`,
    };
  }
  if (!isPlainObject(parsed)) return { kind: "unproven", reason: "state.json is not an object" };
  if (!isSupportedStateVersion(parsed.version)) {
    return { kind: "unproven", reason: `state version ${String(parsed.version)} is not supported` };
  }
  if (parsed.execution === undefined) {
    return parsed.version === 1
      ? { kind: "legacy" }
      : { kind: "unproven", reason: `execution authority is absent from a version-${String(parsed.version)} registry` };
  }
  try {
    const execution = validateExecution(
      parsed.execution,
      isFiniteNumber(parsed.createdAt) ? parsed.createdAt : 0,
    );
    // Preserve worker accounting alongside stop authority. Both are validated
    // independently before any unrelated field is restored.
    const shutdown = validateShutdownAccounting(parsed.shutdown, execution.stop);
    // Verification is historical evidence, independently validated so an
    // unrelated corruption cannot silently discard recorded candidates.
    const verificationResult =
      parsed.verification === undefined || parsed.verification === null
        ? { ok: true as const, ledger: null }
        : validateVerificationLedger(parsed.verification);
    if (!verificationResult.ok) {
      return { kind: "unproven", reason: `verification ledger is invalid: ${verificationResult.reason}` };
    }
    // Revision is freshness evidence too. A malformed revision is unproven;
    // the current schema must carry it, while supported legacy schemas could
    // not. Never restore over a higher independently valid revision.
    if (parsed.revision !== undefined && !isNonNegativeInteger(parsed.revision)) {
      return { kind: "unproven", reason: "state revision is invalid" };
    }
    if (parsed.version === STATE_VERSION && parsed.revision === undefined) {
      return { kind: "unproven", reason: "state revision is missing from the current schema" };
    }
    return {
      kind: "valid",
      execution,
      shutdown,
      verification: verificationResult.ledger,
      revision: isNonNegativeInteger(parsed.revision) ? parsed.revision : 0,
    };
  } catch (error) {
    return { kind: "unproven", reason: error instanceof Error ? error.message : String(error) };
  }
}

function readStateRaw(paths: CoordinationPaths, io: CoordinationIo): ImplementationState | null {
  if (!io.exists(paths.statePath)) return null;
  const raw = io.readFile(paths.statePath);
  if (raw == null) throw corrupt("state file exists but could not be read");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new CoordinationError(
      "corrupt",
      `Coordination registry JSON is unreadable (${error instanceof Error ? error.message : String(error)}).`,
      {
        hint:
          "No ownership change was made. Inspect the registry; use subagent_handover recover mode=restore-backup with explicit confirm if state.json.bak is intact.",
      },
    );
  }
  return validateState(parsed);
}

function writeState(
  paths: CoordinationPaths,
  io: CoordinationIo,
  state: ImplementationState,
  options: { skipBackup?: boolean } = {},
): void {
  state.updatedAt = io.now();
  // Monotonic registry revision. Readers can prove that a derived projection
  // (for example the shutdown manifest file) was generated from this exact
  // durable state instead of trusting the file independently.
  state.revision = isNonNegativeInteger(state.revision) ? state.revision + 1 : 1;
  // Never prune unresolved evidence: pending/claimed/uncertain events and
  // delivered-but-unanswered questions are part of the durability contract.
  // Only resolved delivered history is bounded (stable ids are retained long
  // enough to dedup normal replays). Status remains bounded separately.
  const isUnresolved = (event: PendingEvent) =>
    event.state === "pending" ||
    event.state === "claimed" ||
    event.state === "uncertain" ||
    (event.kind === "question" && event.response?.state === "open");
  const unresolved = state.events.filter(isUnresolved);
  const resolvedDelivered = state.events
    .filter((event) => event.state === "delivered" && !isUnresolved(event))
    .slice(-MAX_DELIVERED_EVENTS);
  state.events = [...unresolved, ...resolvedDelivered].sort((a, b) => a.createdAt - b.createdAt);
  // Pending requests and resolved relays are durability evidence and are never
  // pruned; only resolved slice-ready history is bounded.
  const pendingRequests = state.requests.filter((request) => request.state === "pending");
  const resolvedRelays = state.requests.filter((request) => request.state !== "pending" && request.kind === "relay");
  const resolvedSliceReady = state.requests
    .filter((request) => request.state !== "pending" && request.kind === "slice-ready")
    .slice(-MAX_RESOLVED_REQUESTS);
  state.requests = [...pendingRequests, ...resolvedRelays, ...resolvedSliceReady].sort(
    (a, b) => a.createdAt - b.createdAt,
  );
  state.previousOwners = state.previousOwners.slice(-MAX_OWNER_HISTORY);
  state.handoverHistory = state.handoverHistory.slice(-MAX_HANDOVER_HISTORY);

  io.ensureDir(paths.implementationDir);
  const serialized = `${JSON.stringify(state, null, 2)}\n`;
  if (!options.skipBackup && io.exists(paths.statePath)) {
    const previous = io.readFile(paths.statePath);
    if (previous != null) io.writeAtomic(paths.backupPath, previous);
  }
  io.writeAtomic(paths.statePath, serialized);
}

/**
 * Serialized read-modify-write transaction. The mutator may return a value; it
 * must not perform slow I/O. Returning `undefined` still persists timestamp
 * changes; pass `{ persist: false }` to skip a write for pure reads.
 */
export function mutateImplementation<T>(
  coordinationDir: string,
  implementationId: string,
  mutator: (state: ImplementationState | null) => { result: T; persist?: boolean } | T,
  options: { io?: CoordinationIo; requireExisting?: boolean; retryAttempts?: number; staleMs?: number } = {},
): T {
  const io = options.io ?? nodeCoordinationIo;
  const paths = coordinationPaths(coordinationDir, implementationId);
  const lock = acquireLock(paths, io, options);
  try {
    const state = readStateRaw(paths, io);
    if (!state && options.requireExisting) {
      throw new CoordinationError(
        "not-found",
        `No managed implementation "${implementationId}" in ${coordinationDir}.`,
      );
    }
    const outcome = mutator(state);
    const wrapped =
      isPlainObject(outcome) && ("result" in outcome || "persist" in outcome)
        ? (outcome as { result: T; persist?: boolean })
        : { result: outcome as T, persist: true };
    // A mutator may return a replacement state (new registries, or a state
    // captured inside a result wrapper). Prefer it over the pre-read object.
    const resultObject = wrapped.result as any;
    const replacement =
      resultObject && typeof resultObject === "object"
        ? isSupportedStateVersion(resultObject.version)
          ? resultObject
          : resultObject.state && isSupportedStateVersion(resultObject.state.version)
            ? resultObject.state
            : null
        : null;
    const stateToWrite = replacement ?? state;
    if (stateToWrite && wrapped.persist !== false) {
      // Validate the exact replacement before any backup rotation or state
      // write. A malformed version-1/domain result must not corrupt the registry
      // or destroy the last known-good backup.
      const validated = validateState(stateToWrite);
      writeState(paths, io, validated);
    }
    return wrapped.result;
  } finally {
    lock.release();
  }
}

export function readImplementation(
  coordinationDir: string,
  implementationId: string,
  io: CoordinationIo = nodeCoordinationIo,
): ImplementationState | null {
  const paths = coordinationPaths(coordinationDir, implementationId);
  const held = readLock(paths, io);
  if (held) {
    const age = Math.max(0, io.now() - held.at);
    const fileAge = Math.max(0, io.now() - (io.mtimeMs(paths.lockPath) ?? io.now()));
    const dead = held.pid > 0 && !io.isProcessAlive(held.pid);
    if (!held.token && fileAge < 2_000) {
      // Recently published but not yet fully readable: treat as an in-flight
      // writer and do not present a possibly-stale owner state.
      throw new CoordinationError(
        "busy",
        `Coordination registry lock for ${paths.implementationDir} is being published; retry shortly.`,
      );
    }
    if (!held.token || dead || age > LOCK_STALE_MS) {
      throw new CoordinationError(
        "stale-lock",
        `Coordination lock for ${paths.implementationDir} is stale or unreadable; refusing to present ownership state as authoritative.`,
        {
          hint:
            "Confirm no managed runtime is active, then use subagent_handover recover mode=clear-stale-lock with explicit confirm.",
        },
      );
    }
  }
  return readStateRaw(paths, io);
}

// ── Ownership/authority policy (pure) ────────────────────────────────────────

export function isCurrentOwner(state: ImplementationState, generation: number): boolean {
  return !!state.owner && state.owner.generation === generation;
}

/** True when durable stop intent fences new managed work. */
export function isExecutionFenced(state: ImplementationState): boolean {
  return state.execution.state === "stop_requested" || state.execution.state === "stopped";
}

function executionFenceMessage(state: ImplementationState): string {
  const stop = state.execution.stop;
  const provenance = stop
    ? ` requested ${new Date(stop.requestedAt).toISOString()} by supervisor ${stop.supervisorSessionId}`
    : "";
  return (
    `Implementation "${state.implementationId}" has durable stop intent (execution ${state.execution.state}${provenance}). ` +
    `No new dispatch, worker resume, integration, handover progression, or owner replacement/recovery is authorized. ` +
    `Only read-only evidence collection and subagent_ready checkpoint preservation remain available; report ` +
    `already-running tools and already-crossed sends instead of cancelling or replaying them.`
  );
}

function assertExecutionRunning(state: ImplementationState, action: string): void {
  if (!isExecutionFenced(state)) return;
  throw new CoordinationError("conflict", `${action} refused: ${executionFenceMessage(state)}`, {
    hint: "A stopped implementation requires a separately authorized restart; lifecycle events and cancellation never restart it.",
  });
}

export function handoverBlocksDelivery(state: ImplementationState): boolean {
  const phase = state.handover?.phase;
  return phase === "prepared" || phase === "committed";
}

export function canCurrentOwnerDeliver(state: ImplementationState): boolean {
  if (!state.owner) return false;
  if (state.owner.status !== "active") return false;
  // Stop/stop-requested suspends delivery so a shutdown cannot wake the owner
  // into new work. Pending evidence stays durable for reconciliation.
  if (isExecutionFenced(state)) return false;
  return !handoverBlocksDelivery(state);
}

/**
 * Pure mandate gate. A fresh (adopted) owner, or any registry carrying a
 * supervisor baseline, may dispatch only when the exact current baseline is
 * free of identity conflicts and has been reconciled by this owner generation.
 *
 * Deliberately independent of stop/handover/owner-status fences: callers check
 * those first, and adoption/event delivery never consult this function.
 */
export function evaluateMandate(state: ImplementationState): MandateDispatchEvaluation {
  const owner = state.owner;
  const applies = !!owner && (state.mandate != null || owner.adoption != null);
  const baseline = state.mandate?.baseline ?? null;
  const reconciliation = state.mandate?.reconciliation ?? null;
  const base = {
    applies,
    baselineRevision: baseline?.revision ?? null,
    baselineDigest: baseline?.digest ?? null,
    reconciliation,
    conflicts: [] as string[],
    unassignedRunningWorkerIds: [] as string[],
    assignmentCoverage: "not-reconciled" as MandateAssignmentCoverage,
    uncoveredRunningWorkers: [] as MandateWorkerRun[],
  };
  if (!applies || !owner) {
    return {
      ...base,
      status: "not-applicable",
      dispatchAllowed: true,
      reasons: ["No mandate gate applies to this owner."],
    };
  }
  const adopted = owner.adoption != null ? "adopted fresh owner" : "current owner";
  if (!baseline) {
    return {
      ...base,
      status: "missing",
      dispatchAllowed: false,
      reasons: [
        `No structured mandate baseline is recorded for this ${adopted} (generation ${owner.generation}).`,
        "New implementation dispatch and ordinary worker resumes are fenced until the supervisor records the approved brief, frontier, contract identities, decisions, unresolved choices, candidate/integrated identities, worker assignments, next actions, and exclusions.",
      ],
    };
  }
  const conflicts = mandateConflicts(baseline, state);
  const unassigned = unassignedRunningWorkerIds(baseline, state);
  if (conflicts.length > 0) {
    return {
      ...base,
      conflicts,
      unassignedRunningWorkerIds: unassigned,
      status: "conflicts",
      dispatchAllowed: false,
      reasons: [
        `The recorded mandate baseline (revision ${baseline.revision}) is internally contradictory or incomplete.`,
        ...conflicts,
      ],
    };
  }
  if (!reconciliation) {
    return {
      ...base,
      conflicts,
      unassignedRunningWorkerIds: unassigned,
      status: "unreconciled",
      dispatchAllowed: false,
      reasons: [
        `Mandate baseline revision ${baseline.revision} has not been reconciled by this ${adopted} (generation ${owner.generation}).`,
        "Physical worker adoption, event delivery, read-only inspection, and shutdown coordination do not grant dispatch authority.",
        ...(unassigned.length > 0
          ? [`Retained running worker(s) without an assignment: ${unassigned.join(", ")}.`]
          : []),
      ],
    };
  }
  const staleReasons: string[] = [];
  if (reconciliation.generation !== owner.generation) {
    staleReasons.push(
      `Reconciliation belongs to generation ${reconciliation.generation}, not the current generation ${owner.generation}.`,
    );
  }
  if (resolve(reconciliation.sessionFile) !== resolve(owner.sessionFile)) {
    staleReasons.push("Reconciliation belongs to a different owner session file.");
  }
  if (!reconciliation.runtimeId || reconciliation.runtimeId !== owner.runtimeId) {
    staleReasons.push(
      `Reconciliation belongs to runtime \"${reconciliation.runtimeId}\", not the current owner runtime \"${owner.runtimeId}\".`,
    );
  }
  if (reconciliation.baselineRevision !== baseline.revision || reconciliation.baselineDigest !== baseline.digest) {
    staleReasons.push(
      `Reconciliation targets baseline revision ${reconciliation.baselineRevision} (digest ${reconciliation.baselineDigest.slice(0, 12)}), but the current baseline is revision ${baseline.revision} (digest ${baseline.digest.slice(0, 12)}).`,
    );
  }
  if (staleReasons.length > 0) {
    return {
      ...base,
      conflicts,
      unassignedRunningWorkerIds: unassigned,
      status: "stale-reconciliation",
      dispatchAllowed: false,
      reasons: ["The recorded mandate reconciliation is stale; dispatch stays fenced until the current baseline is reconciled again.", ...staleReasons],
    };
  }
  const uncovered = uncoveredRunningWorkers(state, reconciliation);
  return {
    ...base,
    conflicts,
    // Reconciliation covers the exact running runs captured at acknowledgement.
    // A later spawn is authorized by the baseline but is not retroactively
    // covered; status must report the changed coverage so the next adoption
    // cannot claim it inherited assignment completeness.
    unassignedRunningWorkerIds: unassigned,
    assignmentCoverage: uncovered.length > 0 ? "changed" : "complete",
    uncoveredRunningWorkers: uncovered,
    status: "reconciled",
    dispatchAllowed: true,
    reasons: [
      `Mandate baseline revision ${baseline.revision} is reconciled by owner generation ${owner.generation}.`,
      ...(uncovered.length > 0
        ? [
            `Assignment coverage changed after reconciliation: running worker(s) ${uncovered
              .slice(0, MAX_MANDATE_REASON_RUNS)
              .map((entry) => `${entry.workerId} (run ${entry.runId})`)
              .join(", ")}${uncovered.length > MAX_MANDATE_REASON_RUNS ? ` and ${uncovered.length - MAX_MANDATE_REASON_RUNS} more` : ""} are not in the reconciled run set. Current dispatch remains authorized by the baseline, but the next adoption must re-reconcile with assignments covering every retained running run.`,
          ]
        : []),
    ],
  };
}

/**
 * The one owner reconcile call the fence recognises in omp: a single bare
 * bash tool command whose JSON names the implementation and the exact
 * baseline. Ids and digests hold no quote characters, so the single-quoted
 * JSON needs no escaping.
 */
export function reconcileCommand(implementationId: string, revision: number, digest: string): string {
  const input = { action: "reconcile", implementation: implementationId, expected_revision: revision, expected_digest: digest };
  return `subagent_handover -j '${JSON.stringify(input)}'`;
}

/** How every owner-facing message asks for that call. */
export function reconcileInstruction(implementationId: string, revision: number, digest: string): string {
  return (
    "run exactly this, as one bash command with nothing chained, piped or redirected: " +
    `\`${reconcileCommand(implementationId, revision, digest)}\``
  );
}

function mandateFenceMessage(state: ImplementationState, evaluation: MandateDispatchEvaluation): string {
  return (
    `Implementation "${state.implementationId}" has an unreconciled execution mandate (${evaluation.status}). ` +
    `No new dispatch, ordinary worker resume, or implementation mutation is authorized. ` +
    `${evaluation.reasons.join(" ")} ` +
    (evaluation.baselineRevision != null && evaluation.baselineDigest != null
      ? `To reconcile the exact baseline, ` +
        `${reconcileInstruction(state.implementationId, evaluation.baselineRevision, evaluation.baselineDigest)}. `
      : "The supervisor must record a structured mandate baseline before work can continue. ") +
    `Read-only inspection, adoption, event preservation/delivery, shutdown coordination, and checkpoint preservation remain available.`
  );
}

export function canDispatch(
  state: ImplementationState,
  generation: number,
  toolName: string,
  identity?: { sessionFile?: string | null; runtimeId?: string | null },
): { allowed: boolean; reason?: string; stale: boolean; stop: boolean } {
  if (!state.owner || state.owner.generation !== generation) {
    return {
      allowed: false,
      stale: true,
      stop: true,
      reason:
        `This orchestrator generation (${generation}) is no longer the owner of implementation "${state.implementationId}". ` +
        `Ownership is generation ${state.owner?.generation ?? "none"}. Stop coordinating, do not dispatch workers or mutate the implementation; ` +
        `the supervisor's handover owns the next step.`,
    };
  }
  // When the caller supplies its actual identity, both parts must exactly match
  // and be non-empty. A missing value is never treated as "skip this check".
  const identityMismatch =
    identity !== undefined &&
    (!identity.sessionFile ||
      !identity.runtimeId ||
      resolve(identity.sessionFile) !== resolve(state.owner.sessionFile) ||
      identity.runtimeId !== state.owner.runtimeId);
  if (identityMismatch) {
    return {
      allowed: false,
      stale: true,
      stop: true,
      reason:
        `This process session/runtime identity does not match owner generation ${state.owner.generation}. ` +
        `Generation labels alone are not authority; stop and report a cross-session/restart mismatch.`,
    };
  }
  // Stop intent is checked before any handover/status path: a stop must not be
  // bypassed by a prepared journal, a retiring owner, or an idempotent retry.
  if (isExecutionFenced(state)) {
    if (toolName === "subagent_ready" || isReadOnlyTool(toolName)) {
      // Preserving a checkpoint or inspecting evidence is shutdown accounting,
      // never authorization to work.
      return { allowed: true, stale: false, stop: false };
    }
    return { allowed: false, stale: false, stop: true, reason: executionFenceMessage(state) };
  }
  const handover = state.handover;
  if (handover && (handover.phase === "prepared" || handover.phase === "committed")) {
    // The generation-tied acknowledgement must be callable even before any ack
    // exists. Read-only work stays available until the checkpoint is acked;
    // after that the old owner must stop entirely except an idempotent retry.
    if (handover.phase === "prepared" && toolName === "subagent_ready") {
      return { allowed: true, stale: false, stop: false };
    }
    if (handover.phase === "prepared" && !handover.readyAck && isReadOnlyTool(toolName)) {
      return { allowed: true, stale: false, stop: false };
    }
    return {
      allowed: false,
      stale: false,
      stop: true,
      reason:
        `A handover for implementation "${state.implementationId}" is ${handover.phase}. ` +
        `Do not dispatch workers, resume sessions, or integrate/mutate work. ` +
        (handover.readyAck
          ? "Your checkpoint was acknowledged; end this turn now."
          : "Write the requested checkpoint and call subagent_ready with handover_id, generation, and checkpoint."),
    };
  }
  if (state.owner.status !== "active") {
    return {
      allowed: false,
      stale: state.owner.status === "paused" || state.owner.status === "exited",
      stop: true,
      reason:
        `Implementation "${state.implementationId}" ownership is "${state.owner.status}", not active. ` +
        `Stop work; the supervisor must finish or cancel the handover.`,
    };
  }
  // Mandate reconciliation is checked after stop/handover/status authority so
  // none of those fences can be bypassed by a valid baseline. Read-only work
  // and checkpoint preservation stay available while dispatch is fenced.
  const mandate = evaluateMandate(state);
  if (!mandate.dispatchAllowed) {
    if (toolName === "subagent_ready" || isReadOnlyTool(toolName)) {
      return { allowed: true, stale: false, stop: false };
    }
    return {
      allowed: false,
      stale: false,
      stop: false,
      reason: mandateFenceMessage(state, mandate),
    };
  }
  return { allowed: true, stale: false, stop: false };
}

/** Tools that may mutate/dispatch work during a prepared handover. */
const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls", "subagents_list"]);

export function isReadOnlyTool(toolName: string): boolean {
  return READ_ONLY_TOOLS.has(toolName);
}

// ── Quiescence (pure) ────────────────────────────────────────────────────────

export interface ActivitySnapshot {
  runningChildId: string;
  updatedAt: number;
  latestEvent: string;
  phase: string;
  agentActive: boolean;
  turnActive: boolean;
  providerActive: boolean;
  toolActive: boolean;
}

export function evaluateQuiescence(
  owner: OwnerLease,
  ack: ReadyAck | null,
  snapshot: ActivitySnapshot | null,
): { quiescent: boolean; reason: string } {
  if (!ack) return { quiescent: false, reason: "no generation-tied checkpoint acknowledgement yet" };
  if (ack.generation !== owner.generation) {
    return { quiescent: false, reason: "acknowledgement targets a different generation" };
  }
  if (!snapshot) return { quiescent: false, reason: "owner activity snapshot is unavailable; cannot verify quiescence" };
  if (owner.runtimeId && snapshot.runningChildId !== owner.runtimeId) {
    return { quiescent: false, reason: "activity snapshot belongs to a different runtime" };
  }
  if (snapshot.updatedAt < ack.acknowledgedAt) {
    return { quiescent: false, reason: "activity snapshot predates the acknowledgement" };
  }
  if (snapshot.agentActive || snapshot.turnActive || snapshot.providerActive || snapshot.toolActive) {
    return { quiescent: false, reason: "the old owner still has an active run or in-flight tool work" };
  }
  const settled =
    snapshot.latestEvent === "agent_end" || snapshot.phase === "waiting" || snapshot.phase === "done";
  if (!settled) {
    return { quiescent: false, reason: "waiting for agent_end after the acknowledgement" };
  }
  return { quiescent: true, reason: "checkpoint acknowledged and no run/tool work remains" };
}

// ── Establishing an implementation ──────────────────────────────────────────

export interface EstablishOwnerInput {
  generation: number;
  name: string;
  agent: string | null;
  runtimeId: string;
  surface: string;
  sessionFile: string;
  sessionId: string | null;
  activityFile: string | null;
  contextStateFile: string | null;
  task: string;
  loadout: SubagentLoadout | null;
  /** omp identity observed at session start; absent when it could not be read. */
  ownerIdentity?: OwnerIdentity | null;
}

export function ownerFromInput(input: EstablishOwnerInput, now: number, status: OwnerStatus = "active"): OwnerLease {
  if (!Number.isInteger(input.generation) || input.generation < 1) {
    throw new CoordinationError("invalid", "generation must be a positive integer.", { recoverable: false });
  }
  boundedText(input.name, "owner name");
  boundedText(input.surface, "owner surface");
  boundedText(input.sessionFile, "owner sessionFile");
  return {
    generation: input.generation,
    status,
    name: input.name,
    agent: input.agent ?? null,
    runtimeId: input.runtimeId,
    surface: input.surface,
    sessionFile: input.sessionFile,
    sessionId: input.sessionId ?? null,
    activityFile: input.activityFile ?? null,
    contextStateFile: input.contextStateFile ?? null,
    task: optionalText(input.task, "owner task", 64_000) ?? "",
    loadout: input.loadout ?? null,
    startedAt: now,
    ready: null,
    adoption: null,
    launchState: "sent",
    ...(input.ownerIdentity ? { ownerIdentity: input.ownerIdentity } : {}),
  };
}

export function establishImplementation(params: {
  coordinationDir: string;
  implementationId: string;
  supervisorSessionId: string;
  supervisorSessionFile: string | null;
  owner: OwnerLease;
  replaceExisting?: boolean;
  /** Prelaunch reservation generation that must match the skeleton. */
  expectedGeneration?: number;
  io?: CoordinationIo;
}): ImplementationState {
  const io = params.io ?? nodeCoordinationIo;
  const coordinationDir = params.coordinationDir;
  const implementationId = assertImplementationId(params.implementationId);
  boundedText(params.supervisorSessionId, "supervisorSessionId");
  return mutateImplementation(
    coordinationDir,
    implementationId,
    (existing) => {
      const now = io.now();
      if (existing) {
        // Authority is checked under the lock BEFORE any mutation. A foreign
        // top-level session can never steal/replace this registry.
        if (existing.supervisorSessionId !== params.supervisorSessionId) {
          throw new CoordinationError(
            "forbidden",
            `Implementation "${implementationId}" belongs to a different supervisor session; replacement was refused without mutation.`,
            { recoverable: false },
          );
        }
        // Completing a reserved launch (or replacing an ownerless terminal
        // registry) would authorize a fresh owner; durable stop intent refuses
        // it rather than letting establishment silently restart stopped work.
        assertExecutionRunning(existing, "Managed establishment/replacement");
        if (
          params.supervisorSessionFile &&
          existing.supervisorSessionFile &&
          resolve(params.supervisorSessionFile) !== resolve(existing.supervisorSessionFile)
        ) {
          throw new CoordinationError(
            "forbidden",
            "Replacement supervisor session file does not match the durable supervisor lineage.",
            { recoverable: false },
          );
        }
        if (existing.owner) {
          throw new CoordinationError(
            "exists",
            `Implementation "${implementationId}" already has a ${existing.owner.status} owner at generation ${existing.owner.generation}.`,
            { hint: "Use subagent_handover for a live owner; replaceExisting only accepts an ownerless terminal registry." },
          );
        }
        const terminalHandover =
          !existing.handover ||
          existing.handover.phase === "cancelled" ||
          existing.handover.phase === "failed";
        if (params.expectedGeneration !== undefined) {
          // Prelaunch completion must use the exact reserved generation. Never
          // silently allocate a different generation after the child command's
          // env was already prepared.
          if (
            existing.owner ||
            existing.generationHighWater !== params.expectedGeneration ||
            params.owner.generation !== params.expectedGeneration
          ) {
            throw new CoordinationError(
              "stale-generation",
              `Reserved generation ${params.expectedGeneration} is no longer available for this establishment.`,
              { hint: "The launch was refused before sending; reserve again or replace explicitly." },
            );
          }
          return {
            result: {
              ...existing,
              owner: { ...params.owner, startedAt: now },
              handover: null,
              lastError: null,
              updatedAt: now,
            },
          };
        }
        if (!params.replaceExisting || !terminalHandover) {
          throw new CoordinationError(
            "exists",
            `Implementation "${implementationId}" already exists without a live owner but is not replaceable.`,
            {
              hint:
                "replaceExisting is only accepted for a terminal registry with no owner. Use subagent_handover recover/abandon first.",
            },
          );
        }
        const highestUsed = Math.max(
          existing.generationHighWater,
          ...Object.values(existing.workers).map((worker) => worker.ownerGeneration),
          existing.handover?.fromGeneration ?? 0,
          existing.handover?.toGeneration ?? 0,
        );
        // Honour a caller-supplied generation only when it is strictly above the
        // high-water (monotonic); otherwise allocate the next free generation.
        const reserved =
          params.owner.generation > highestUsed ? params.owner.generation : highestUsed + 1;
        return {
          result: {
            ...existing,
            owner: { ...params.owner, generation: reserved, startedAt: now },
            generationHighWater: reserved,
            handover: null,
            contextHandover: null,
            lastError: null,
            updatedAt: now,
          },
        };
      }
      const state: ImplementationState = {
        version: STATE_VERSION,
        implementationId,
        coordinationDir,
        supervisorSessionId: params.supervisorSessionId,
        supervisorSessionFile: params.supervisorSessionFile ?? null,
        createdAt: now,
        updatedAt: now,
        generationHighWater: Math.max(1, params.owner.generation),
        revision: 0,
        execution: { state: "running", stop: null, shutdown: null, history: [], updatedAt: now },
        shutdown: null,
        verification: null,
        mandate: null,
        runtimeError: null,
        owner: { ...params.owner, startedAt: now },
        previousOwners: [],
        workers: {},
        handover: null,
        contextHandover: null,
        handoverHistory: [],
        events: [],
        requests: [],
        lastError: null,
      };
      return { result: state, persist: true };
    },
    { io },
  );
}

/** Reserve the next generation (and create the ownerless skeleton) BEFORE a
 * managed launch command is sent. Foreign supervisors are rejected under the
 * lock with no mutation. */
export function reserveManagedEstablishment(params: {
  coordinationDir: string;
  implementationId: string;
  supervisorSessionId: string;
  supervisorSessionFile: string | null;
  /** Explicit replaceExisting opt-in; false rejects another in-flight skeleton. */
  allowOwnerlessReplacement?: boolean;
  io?: CoordinationIo;
}): { generation: number; state: ImplementationState } {
  const io = params.io ?? nodeCoordinationIo;
  const coordinationDir = params.coordinationDir;
  const implementationId = assertImplementationId(params.implementationId);
  boundedText(params.supervisorSessionId, "supervisorSessionId");
  return mutateImplementation(
    coordinationDir,
    implementationId,
    (existing) => {
      const now = io.now();
      if (!existing) {
        const state: ImplementationState = {
          version: STATE_VERSION,
          implementationId,
          coordinationDir,
          supervisorSessionId: params.supervisorSessionId,
          supervisorSessionFile: params.supervisorSessionFile ?? null,
          createdAt: now,
          updatedAt: now,
          generationHighWater: 1,
          revision: 0,
          execution: { state: "running", stop: null, shutdown: null, history: [], updatedAt: now },
          shutdown: null,
          verification: null,
          mandate: null,
          runtimeError: null,
          owner: null,
          previousOwners: [],
          workers: {},
          handover: null,
          contextHandover: null,
          handoverHistory: [],
          events: [],
          requests: [],
          lastError: null,
        };
        return { result: { generation: 1, state }, persist: true };
      }
      if (existing.supervisorSessionId !== params.supervisorSessionId) {
        throw new CoordinationError(
          "forbidden",
          `Implementation "${implementationId}" belongs to a different supervisor session; no generation was reserved.`,
          { recoverable: false },
        );
      }
      if (
        params.supervisorSessionFile &&
        existing.supervisorSessionFile &&
        resolve(params.supervisorSessionFile) !== resolve(existing.supervisorSessionFile)
      ) {
        throw new CoordinationError(
          "forbidden",
          "Reserving supervisor session file does not match the durable supervisor lineage; no mutation was made.",
          { recoverable: false },
        );
      }
      assertExecutionRunning(existing, "Reserving a managed generation");
      const terminalHandover =
        !existing.handover ||
        existing.handover.phase === "cancelled" ||
        existing.handover.phase === "failed";
      if (existing.owner || !terminalHandover) {
        throw new CoordinationError(
          "exists",
          `Implementation "${implementationId}" still has an owner or pending handover; cannot reserve a replacement generation.`,
        );
      }
      if (!params.allowOwnerlessReplacement) {
        throw new CoordinationError(
          "exists",
          `Implementation "${implementationId}" already exists; a concurrent/failed establishment owns the reservation.`,
          { hint: "Pass replaceExisting only for a terminal ownerless registry that you intend to replace." },
        );
      }
      const generation = existing.generationHighWater + 1;
      return {
        result: {
          generation,
          state: {
            ...existing,
            generationHighWater: generation,
            lastError: null,
            updatedAt: now,
          },
        },
      };
    },
    { io },
  );
}


export function assertSupervisor(
  state: ImplementationState,
  supervisorSessionId: string,
  context: { isSubagentProcess: boolean },
): void {
  if (context.isSubagentProcess) {
    throw new CoordinationError(
      "forbidden",
      "subagent_handover is supervisor-only; it is not available to orchestrators or specialists.",
      { recoverable: false },
    );
  }
  if (!supervisorSessionId || state.supervisorSessionId !== supervisorSessionId) {
    throw new CoordinationError(
      "forbidden",
      `This session is not the supervisor of implementation "${state.implementationId}" ` +
        `(foreign or restarted session authority is rejected).`,
      { recoverable: false },
    );
  }
}

export function assertOwnerGeneration(state: ImplementationState, generation: number, scope: string): void {
  if (!isCurrentOwner(state, generation)) {
    throw new CoordinationError(
      "stale-generation",
      `${scope}: generation ${generation} is not the current owner of implementation "${state.implementationId}".`,
      { hint: "A stale runtime must not mutate ownership, workers, or events." },
    );
  }
}

// ── Mandate baseline and reconciliation ─────────────────────────────────────

/**
 * Derive the carry-forward list for a new revision from the prior one. A choice
 * is carried when it was unresolved (directly or already carried) before and
 * the new revision neither re-lists it as unresolved nor records it as a
 * decision. Matching is exact string equality — no trimming, case folding, or
 * prose inference — so a near-miss reference never records a decision. Order is
 * first-seen (prior unresolved list, then prior carried list); duplicates are
 * dropped.
 */
function carriedForwardChoices(
  prior: MandateBaseline | null,
  next: { decisions: string[]; unresolvedChoices: string[] },
): string[] {
  if (!prior) return [];
  const decided = new Set(next.decisions);
  const stillUnresolved = new Set(next.unresolvedChoices);
  const carried: string[] = [];
  const seen = new Set<string>();
  for (const choice of [...prior.unresolvedChoices, ...prior.carriedForwardChoices]) {
    // A whitespace-only entry is not a reference. It is already reported as an
    // empty-reference conflict in the revision that lists it, and carrying it
    // would create a fence that no exact `decisions` entry can clear.
    if (!choice.trim()) continue;
    if (decided.has(choice) || stillUnresolved.has(choice) || seen.has(choice)) continue;
    seen.add(choice);
    carried.push(choice);
  }
  return carried;
}

/**
 * Supervisor-authorized baseline write. The packet is stored even when its
 * cross-references are contradictory so continuation can explain the exact
 * defects; dispatch stays fenced until a repaired packet is reconciled. Every
 * write is a new monotonic revision and retains any prior reconciliation as
 * stale evidence (the revision/digest no longer match), so an old owner
 * acknowledgement is never silently reusable.
 */
export function setMandateBaseline(params: {
  coordinationDir: string;
  implementationId: string;
  supervisorSessionId: string;
  supervisorSessionFile: string | null;
  packet: unknown;
  io?: CoordinationIo;
}): { state: ImplementationState; baseline: MandateBaseline; conflicts: string[] } {
  const io = params.io ?? nodeCoordinationIo;
  return mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      if (!params.supervisorSessionId || state.supervisorSessionId !== params.supervisorSessionId) {
        throw new CoordinationError(
          "forbidden",
          "Only the owning supervisor session may record or replace an implementation mandate.",
          { recoverable: false },
        );
      }
      if (
        params.supervisorSessionFile &&
        state.supervisorSessionFile &&
        resolve(params.supervisorSessionFile) !== resolve(state.supervisorSessionFile)
      ) {
        throw new CoordinationError(
          "forbidden",
          "Mandate supervisor session file does not match the durable supervisor lineage.",
          { recoverable: false },
        );
      }
      // Recording scope is not dispatch: a stopped implementation may still be
      // repaired, but execution remains fenced until a separate restart.
      const payload = normalizeMandatePacket(params.packet);
      const revision = (state.mandate?.baseline?.revision ?? 0) + 1;
      const carried = carriedForwardChoices(state.mandate?.baseline ?? null, payload);
      // Refuse rather than truncate: dropping a carried choice would silently
      // clear a consequential choice, and persisting an over-bound list would
      // make the registry unreadable. Nothing is mutated on this path.
      if (carried.length > MAX_MANDATE_CARRIED_CHOICES) {
        throw new CoordinationError(
          "invalid",
          `Mandate revision ${revision} would carry ${carried.length} unresolved choices without decisions, ` +
            `more than the ${MAX_MANDATE_CARRIED_CHOICES} allowed. Record decisions (or re-list as unresolved) for the ` +
            `carried choices in this revision; no mandate was written.`,
          { recoverable: false },
        );
      }
      // Mutation-time clock: `state.updatedAt` still holds the previous write's
      // timestamp until writeState() stamps this transaction.
      const baseline: MandateBaseline = {
        revision,
        digest: mandateDigest({ ...payload, carriedForwardChoices: carried }),
        ...payload,
        carriedForwardChoices: carried,
        setAt: io.now(),
        setBySessionId: params.supervisorSessionId,
        setBySessionFile: params.supervisorSessionFile,
      };
      // Preserve any prior acknowledgement as evidence. The new revision/digest
      // makes it stale rather than reusable, so continuation explains exactly
      // which baseline the old owner acknowledged.
      state.mandate = { baseline, reconciliation: state.mandate?.reconciliation ?? null };
      return { result: { state, baseline, conflicts: mandateConflicts(baseline, state) } };
    },
    { io: params.io, requireExisting: true },
  );
}

/**
 * Exact-owner reconciliation of the current baseline. There are deliberately no
 * scope-bearing inputs: an owner can acknowledge an expected revision/digest,
 * never rewrite the frontier, replace the packet, or resolve a listed choice.
 * Every retained running worker must already have an assignment, so a fresh
 * owner cannot reconcile and then duplicate existing work.
 */
export function reconcileMandate(params: {
  coordinationDir: string;
  implementationId: string;
  generation: number;
  sessionFile: string;
  runtimeId: string;
  expectedRevision: number;
  expectedDigest: string;
  io?: CoordinationIo;
}): { state: ImplementationState; reconciliation: MandateReconciliation; evaluation: MandateDispatchEvaluation } {
  const io = params.io ?? nodeCoordinationIo;
  return mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      if (!state.owner || state.owner.generation !== params.generation) {
        throw new CoordinationError(
          "stale-generation",
          `Reconciliation generation ${params.generation} is not the current owner of "${state.implementationId}".`,
        );
      }
      if (!params.sessionFile || resolve(state.owner.sessionFile) !== resolve(params.sessionFile)) {
        throw new CoordinationError(
          "forbidden",
          "Reconciliation session file does not match the exact durable owner; no mutation was made.",
          { recoverable: false },
        );
      }
      if (!params.runtimeId || state.owner.runtimeId !== params.runtimeId) {
        throw new CoordinationError(
          "forbidden",
          "Reconciliation runtime id does not match the exact durable owner; no mutation was made.",
          { recoverable: false },
        );
      }
      if (state.owner.status !== "active") {
        throw new CoordinationError(
          "not-ready",
          `Only the active owner may reconcile a mandate (current status: ${state.owner.status}).`,
        );
      }
      const baseline = state.mandate?.baseline;
      if (!baseline) {
        throw new CoordinationError(
          "not-ready",
          `No mandate baseline is recorded for implementation "${state.implementationId}"; the supervisor must record one first.`,
        );
      }
      if (
        !Number.isInteger(params.expectedRevision) ||
        typeof params.expectedDigest !== "string" ||
        !params.expectedDigest
      ) {
        throw new CoordinationError(
          "invalid",
          "Reconciliation requires both expectedRevision and expectedDigest from the current continuation/status view.",
          { recoverable: false },
        );
      }
      if (params.expectedRevision !== baseline.revision || params.expectedDigest !== baseline.digest) {
        throw new CoordinationError(
          "conflict",
          `Mandate baseline changed before reconciliation: expected revision ${params.expectedRevision}, ` +
            `current revision ${baseline.revision}. Inspect status and acknowledge the current baseline explicitly.`,
        );
      }
      const conflicts = mandateConflicts(baseline, state);
      if (conflicts.length > 0) {
        throw new CoordinationError(
          "conflict",
          `Mandate baseline revision ${baseline.revision} cannot be reconciled until the supervisor repairs it:\n- ${conflicts.join("\n- ")}`,
        );
      }
      const unassigned = unassignedRunningWorkerIds(baseline, state);
      if (unassigned.length > 0) {
        throw new CoordinationError(
          "conflict",
          `Mandate baseline revision ${baseline.revision} assigns no work for retained running worker(s): ` +
            `${unassigned.join(", ")}. The supervisor must include every retained worker to prevent duplicate dispatch.`,
        );
      }
      const reconciliation: MandateReconciliation = {
        generation: params.generation,
        sessionFile: state.owner.sessionFile,
        runtimeId: params.runtimeId,
        baselineRevision: baseline.revision,
        baselineDigest: baseline.digest,
        // Mutation-time clock, consistent with the baseline write above.
        reconciledAt: io.now(),
        workerRuns: runningWorkerRuns(state),
      };
      state.mandate = { baseline, reconciliation };
      return {
        result: { state, reconciliation, evaluation: evaluateMandate(state) },
      };
    },
    { io: params.io, requireExisting: true },
  );
}

// ── Explicit restart ─────────────────────────────────────────────────────────

/**
 * Supervisor-authorized restart of a stopped implementation.
 *
 * This is deliberately not a lifecycle event: nothing here sends a message,
 * resumes a worker, retries an uncertain send, or grants dispatch. It only
 * moves durable execution from `stop_requested`/`stopped` to `running` when the
 * supervisor cites a mandate baseline recorded after the stop, archives the
 * superseded stop and shutdown evidence in the append-only history, and leaves
 * the mandate gate to fence dispatch until the exact current owner reconciles
 * that renewed baseline.
 *
 * A stop that still has unresolved worker runs (for example an `uncertain` or
 * `not_sent` shutdown send) is restarted only when the renewed baseline assigns
 * every unresolved `workerId`. Those runs are archived as unresolved in the
 * authorization; restart never resumes, resends, or retries them, and their
 * late results stay on the normal event path.
 *
 * Every refusal happens before any durable mutation, so a rejected restart
 * cannot erase stop evidence or add history.
 */
export function restartExecution(params: {
  coordinationDir: string;
  implementationId: string;
  supervisorSessionId: string;
  supervisorSessionFile: string | null;
  isSubagentProcess: boolean;
  expectedMandateRevision: number;
  expectedMandateDigest: string;
  reason: string;
  io?: CoordinationIo;
}): { state: ImplementationState; authorization: ExecutionRestartAuthorization } {
  const io = params.io ?? nodeCoordinationIo;
  return mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      assertSupervisor(state, params.supervisorSessionId, { isSubagentProcess: params.isSubagentProcess });
      if (
        params.supervisorSessionFile &&
        state.supervisorSessionFile &&
        resolve(params.supervisorSessionFile) !== resolve(state.supervisorSessionFile)
      ) {
        throw new CoordinationError(
          "forbidden",
          "Restart supervisor session file does not match the durable supervisor lineage; no mutation was made.",
          { recoverable: false },
        );
      }
      const stop = state.execution.stop;
      // Restart is only for work that has durable stop intent. A stop that still
      // has unresolved worker dispositions may restart only when the renewed
      // baseline explicitly assigns every unresolved run: an unresolved run is
      // never resent, retried, or resumed by a restart.
      if (!stop) {
        throw new CoordinationError(
          "conflict",
          `Restart refused: implementation "${state.implementationId}" is not stopped (execution ${state.execution.state}). ` +
            "Only durable supervisor stop intent can be restarted.",
          { hint: "Use action=stop first; restart never applies to running work." },
        );
      }
      const baseline = state.mandate?.baseline ?? null;
      if (!baseline) {
        throw new CoordinationError(
          "conflict",
          `Restart refused: no mandate baseline is recorded for implementation "${state.implementationId}". ` +
            "The supervisor must record a renewed baseline before restarting stopped work.",
        );
      }
      if (
        !Number.isInteger(params.expectedMandateRevision) ||
        params.expectedMandateRevision < 1 ||
        typeof params.expectedMandateDigest !== "string" ||
        !/^[0-9a-f]{64}$/.test(params.expectedMandateDigest)
      ) {
        throw new CoordinationError(
          "invalid",
          "Restart requires expectedMandateRevision and expectedMandateDigest from the current continuation/status view.",
          { recoverable: false },
        );
      }
      if (params.expectedMandateRevision !== baseline.revision || params.expectedMandateDigest !== baseline.digest) {
        throw new CoordinationError(
          "conflict",
          `Mandate baseline changed before restart: expected revision ${params.expectedMandateRevision}, ` +
            `current revision ${baseline.revision}. Inspect status and restart against the current baseline explicitly.`,
        );
      }
      // A renewal is a baseline the supervisor recorded after this stop. A
      // pre-v6 stop record has no recorded basis, so the fail-closed rule requires
      // a baseline set at or after the stop time instead of inferring renewal.
      const mandateRevisionAtStop = stop.mandateRevisionAtStop;
      const renewed =
        mandateRevisionAtStop == null
          ? baseline.setAt >= stop.requestedAt
          : baseline.revision > mandateRevisionAtStop;
      if (!renewed) {
        throw new CoordinationError(
          "conflict",
          `Restart refused: mandate revision ${baseline.revision} is not a renewal recorded after the stop` +
            (mandateRevisionAtStop == null
              ? ` (no mandate revision was recorded for this legacy stop record; a baseline set at or after ${new Date(stop.requestedAt).toISOString()} is required).`
              : ` (revision ${mandateRevisionAtStop} was current when the stop was requested).`) +
            " Stopped work cannot resume on its old approval.",
          {
            hint:
              "Record a renewed mandate baseline with subagent_handover action=mandate after the stop, then restart against that exact revision/digest.",
          },
        );
      }
      // A renewal is consumed by the restart that cites it. Recovery can rewind
      // to an older stop whose older `mandateRevisionAtStop` makes an already
      // consumed renewal look new again; one supervisor authorization must not
      // restart the implementation twice, so a consumed renewal is not a
      // renewal. Refuse before the accounting reconstruction mutates anything.
      const priorRestart = state.execution.history.find(
        (entry) => entry.mandateRevision === baseline.revision && entry.mandateDigest === baseline.digest,
      );
      if (priorRestart) {
        throw new CoordinationError(
          "conflict",
          `Restart refused: mandate revision ${baseline.revision} already authorized restart ${priorRestart.authorizationId} ` +
            `at ${new Date(priorRestart.at).toISOString()}. A consumed renewal is not a renewal; ` +
            "a new renewed mandate revision is required before restarting stopped work again.",
          {
            hint:
              "Record a further renewed mandate baseline with subagent_handover action=mandate, then restart against that exact revision/digest.",
          },
        );
      }
      const reason = boundedText(params.reason, "restart reason");
      const now = io.now();
      // A supported pre-v3 stop registry has durable stop authority but no
      // worker accounting. Reconstruct it from the inventory BEFORE deciding
      // whether unresolved runs exist; otherwise absence would be misread as
      // "nothing was running" and restart would silently abandon live work.
      // Any reconstruction is only persisted on a successful restart, so a
      // refusal still writes nothing.
      refreshShutdownAccounting(state, now);
      const unresolved = unresolvedWorkerRuns(state);
      const assignedWorkerIds = new Set(baseline.assignments.map((assignment) => assignment.workerId));
      // Every unresolved run must be named by the renewed baseline. That is the
      // supervisor's explicit reconciliation of the interrupted work; without
      // it, restarting would resume a dispatch basis that ignored live runs.
      if (unresolved.length > 0) {
        const unassigned = unresolved.filter((record) => !assignedWorkerIds.has(record.workerId));
        if (unassigned.length > 0) {
          const shown = unassigned.slice(0, MAX_MANDATE_REASON_RUNS);
          throw new CoordinationError(
            "conflict",
            `Restart refused: ${unassigned.length} unresolved worker run(s) are not assigned in renewed mandate ` +
              `revision ${baseline.revision}: ` +
              shown.map((record) => `${record.workerId} (run ${record.runId})`).join(", ") +
              (unassigned.length > shown.length ? ` and ${unassigned.length - shown.length} more` : "") +
              ". The supervisor must assign every unresolved run in the renewed baseline before restart; " +
              "restart never resumes, resends, or retries them.",
          );
        }
      }
      const authorization: ExecutionRestartAuthorization = {
        authorizationId: `restart-${now.toString(36)}-${randomUUID().slice(0, 8)}`,
        at: now,
        supervisorSessionId: params.supervisorSessionId,
        supervisorSessionFile: params.supervisorSessionFile ?? null,
        reason,
        mandateRevision: baseline.revision,
        mandateDigest: baseline.digest,
        priorStop: stop,
        priorShutdown: state.execution.shutdown,
        priorAccounting: archiveRestartAccounting(state, unresolved),
      };
      state.execution = {
        state: "running",
        stop: null,
        shutdown: null,
        history: [...state.execution.history, authorization].slice(-MAX_EXECUTION_HISTORY),
        updatedAt: now,
      };
      // Worker accounting describes a stopped execution. Its bounded summary is
      // now durable in history; the live registry must not carry stop-scoped
      // accounting while execution is running.
      state.shutdown = null;
      return { result: { state, authorization } };
    },
    { io: params.io, requireExisting: true },
  );
}

// ── Durable stop intent ──────────────────────────────────────────────────────

/**
 * Addresses of the workers a stop instruction must name, in registry order.
 * The stop record snapshots this list so the issued message stays matchable
 * after a worker finishes or starts.
 */
export function runningWorkerPaths(state: ImplementationState): string[] {
  return Object.values(state.workers)
    .filter((worker) => worker.status === "running")
    .map((worker) => `agent://${worker.workerId}`);
}

/**
 * Persist supervisor-authorized stop intent. The caller must persist this BEFORE
 * sending any shutdown message; provenance and the original timestamp are
 * written under the registry lock. Repeated requests are durable no-ops: they
 * return the original evidence without changing it or creating a new effect.
 */
export function requestStop(params: {
  coordinationDir: string;
  implementationId: string;
  supervisorSessionId: string;
  supervisorSessionFile: string | null;
  isSubagentProcess: boolean;
  reason?: string;
  /** Supervisor-supplied, unverified preservation references. Append-only. */
  evidence?: ShutdownEvidenceInput;
  io?: CoordinationIo;
}): { state: ImplementationState; created: boolean } {
  const io = params.io ?? nodeCoordinationIo;
  // Validate bounded supervisor references BEFORE any durable mutation.
  const evidence = normalizeShutdownEvidence(params.evidence);
  const outcome = mutateImplementation<{ state: ImplementationState; created: boolean }>(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      assertSupervisor(state, params.supervisorSessionId, { isSubagentProcess: params.isSubagentProcess });
      if (isExecutionFenced(state)) {
        // Preserve the exact original provenance: no timestamp or reason
        // rewrite and no second external effect. Repeated calls may only
        // reconcile existing evidence and append newly supplied references.
        const now = io.now();
        let changed = false;
        if (!state.shutdown) {
          state.shutdown = emptyShutdownAccounting(now);
          changed = true;
        }
        if (evidence) changed = mergeShutdownEvidence(state.shutdown, evidence, now) || changed;
        changed = refreshShutdownAccounting(state, now) || changed;
        return { result: { state, created: false }, ...(changed ? {} : { persist: false }) };
      }
      const now = io.now();
      state.execution = {
        state: "stop_requested",
        stop: {
          supervisorSessionId: params.supervisorSessionId,
          supervisorSessionFile: params.supervisorSessionFile ?? null,
          reason: optionalText(params.reason, "stop reason") ?? null,
          requestedAt: now,
          // Capture the approval basis this stop interrupts so a later restart
          // can prove its renewed mandate is newer than the stopped mandate.
          mandateRevisionAtStop: state.mandate?.baseline?.revision ?? null,
          // The stop instruction names exactly these workers; the delivery hook
          // matches against this snapshot, never a live rebuild.
          issuedWorkerPaths: runningWorkerPaths(state),
        },
        shutdown: null,
        // Earlier restart authorizations are durable history, never cleared by
        // a new stop: stop wins over restart but loses no restart evidence.
        history: state.execution.history,
        updatedAt: now,
      };
      // Snapshot worker dispositions in the SAME transaction as stop intent, so
      // a crash before any message still leaves durable accounting.
      state.shutdown = emptyShutdownAccounting(now);
      if (evidence) mergeShutdownEvidence(state.shutdown, evidence, now);
      refreshShutdownAccounting(state, now);
      return { result: { state, created: true } };
    },
    { io, requireExisting: true },
  );
  refreshShutdownProjectionAfterMutation(outcome.state, io);
  return outcome;
}

/**
 * Record shutdown-message evidence. `sending` must be persisted before the
 * external send so a crash leaves visible uncertainty instead of a silently
 * replayable promise. Terminal evidence is never overwritten by a repeat.
 */
export function recordStopShutdown(params: {
  coordinationDir: string;
  implementationId: string;
  state: StopShutdownState;
  targetSessionFile?: string | null;
  error?: string | null;
  io?: CoordinationIo;
}): ImplementationState {
  const io = params.io ?? nodeCoordinationIo;
  return mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      if (!state.execution.stop) {
        throw new CoordinationError(
          "not-ready",
          "No durable stop request exists for this implementation; shutdown evidence was not recorded.",
        );
      }
      const current = state.execution.shutdown;
      if (current && current.state !== "sending") {
        // Already-crossed/externally-attempted evidence is authoritative.
        return { result: state, persist: false };
      }
      if (!current && params.state !== "sending" && params.state !== "not_sent") {
        throw new CoordinationError(
          "conflict",
          "Shutdown evidence must first record a durable sending/not_sent attempt before an outcome.",
        );
      }
      const now = io.now();
      state.execution.shutdown = {
        state: params.state,
        at: now,
        targetSessionFile: params.targetSessionFile ?? null,
        error: optionalText(params.error, "shutdown message error", 1_000),
      };
      state.execution.updatedAt = now;
      return { result: state };
    },
    { io, requireExisting: true },
  );
}

// ── Shutdown accounting ──────────────────────────────────────────────────────

function emptyShutdownAccounting(now: number): ShutdownAccountingRecord {
  return {
    scope: "worker-accounting",
    workers: [],
    evidence: { candidates: [], dirtyWorktrees: [], checkGaps: [], reviewGaps: [] },
    updatedAt: now,
  };
}

/**
 * Append supervisor-supplied references. Repeated evidence is deduplicated;
 * contradictory integration claims for the same candidate are retained and
 * reported as a conflict instead of silently picking a winner.
 */
function mergeShutdownEvidence(
  accounting: ShutdownAccountingRecord,
  evidence: ShutdownEvidence,
  now: number,
): boolean {
  let changed = false;
  for (const candidate of evidence.candidates) {
    const duplicate = accounting.evidence.candidates.some(
      (existing) =>
        existing.ref === candidate.ref &&
        existing.integrated === candidate.integrated &&
        existing.note === candidate.note,
    );
    if (duplicate) continue;
    accounting.evidence.candidates.push(candidate);
    changed = true;
  }
  for (const worktree of evidence.dirtyWorktrees) {
    const duplicate = accounting.evidence.dirtyWorktrees.some(
      (existing) => existing.path === worktree.path && existing.detail === worktree.detail,
    );
    if (duplicate) continue;
    accounting.evidence.dirtyWorktrees.push(worktree);
    changed = true;
  }
  for (const gap of evidence.checkGaps) {
    if (accounting.evidence.checkGaps.includes(gap)) continue;
    accounting.evidence.checkGaps.push(gap);
    changed = true;
  }
  for (const gap of evidence.reviewGaps) {
    if (accounting.evidence.reviewGaps.includes(gap)) continue;
    accounting.evidence.reviewGaps.push(gap);
    changed = true;
  }
  if (
    accounting.evidence.candidates.length > MAX_SHUTDOWN_REFS ||
    accounting.evidence.dirtyWorktrees.length > MAX_SHUTDOWN_REFS ||
    accounting.evidence.checkGaps.length > MAX_SHUTDOWN_GAPS ||
    accounting.evidence.reviewGaps.length > MAX_SHUTDOWN_GAPS
  ) {
    throw new CoordinationError(
      "conflict",
      "Shutdown evidence exceeds its bounded maximum; no evidence was dropped or written.",
      { hint: "Preserve the older evidence and record additional references in the implementation's own notes." },
    );
  }
  if (changed) accounting.updatedAt = now;
  return changed;
}

function currentRunIsRunning(state: ImplementationState, record: WorkerShutdownDispositionRecord): boolean {
  const live = state.workers[record.workerId];
  return !!live && live.runId === record.runId && live.status === "running";
}

/** Only observed terminal evidence for the current run resolves a disposition. */
function isWorkerRunResolved(state: ImplementationState, record: WorkerShutdownDispositionRecord): boolean {
  if (!record.terminal) return false;
  if (!currentRunIsRunning(state, record)) return true;
  // The durable running enum can lag a finished process. A result event for
  // this exact run is completion evidence even before the inventory catches up;
  // a terminal merely derived from an older status is not enough to override a
  // currently running inventory entry.
  // Strong terminal proof is persisted beside the exact run, so pruning the
  // historical result event must not turn a final stop back into unresolved.
  return record.terminal.provenance === "result_event";
}

function workerDispositionState(
  state: ImplementationState,
  record: WorkerShutdownDispositionRecord,
): WorkerDisposition {
  if (record.terminal && isWorkerRunResolved(state, record)) return "terminal";
  // A terminal observation contradicted by a current running status is not
  // resolution; the run is unresolved until it is observed terminal again.
  if (record.terminal) return "pending";
  if (record.delivery?.state === "not_sent") return "unreachable";
  if (record.delivery) return "requested";
  return "pending";
}

/**
 * The one definition of "unresolved worker runs" used by stop reconciliation,
 * the manifest, continuation, and restart. Absent accounting means no recorded
 * run, never a fabricated terminal state; callers that must fail closed on
 * legacy absence reconstruct accounting first.
 */
function unresolvedWorkerRuns(state: ImplementationState): WorkerShutdownDispositionRecord[] {
  const accounting = state.shutdown;
  if (!accounting) return [];
  return accounting.workers.filter((record) => !isWorkerRunResolved(state, record));
}

/** The single final/incomplete conclusion derived from unresolved runs. */
function workerAccountingKind(
  unresolved: readonly WorkerShutdownDispositionRecord[],
): "final" | "incomplete" {
  return unresolved.length === 0 ? "final" : "incomplete";
}

/**
 * Archive the bounded worker accounting and supervisor-supplied stop evidence
 * with a restart authorization. Dispositions are the conclusion observed at
 * restart time, so the history stays readable even after the live inventory
 * changes. Bounds are the same as the live record.
 */
function archiveRestartAccounting(
  state: ImplementationState,
  unresolved: readonly WorkerShutdownDispositionRecord[],
): ExecutionRestartAccounting | null {
  const accounting = state.shutdown;
  if (!accounting) return null;
  return {
    kind: workerAccountingKind(unresolved),
    workerCount: accounting.workers.length,
    dispositions: accounting.workers.map((record) => ({
      workerId: record.workerId,
      runId: record.runId,
      name: record.name,
      disposition: workerDispositionState(state, record),
      deliveryState: record.delivery?.state ?? null,
      deliveryError: record.delivery?.error ?? null,
      terminalAt: record.terminal?.at ?? null,
      terminalProvenance: record.terminal?.provenance ?? null,
      terminalResultEventId: record.terminal?.resultEventId ?? null,
    })),
    evidence: {
      candidates: accounting.evidence.candidates.map((candidate) => ({ ...candidate })),
      dirtyWorktrees: accounting.evidence.dirtyWorktrees.map((worktree) => ({ ...worktree })),
      checkGaps: [...accounting.evidence.checkGaps],
      reviewGaps: [...accounting.evidence.reviewGaps],
    },
  };
}

/**
 * Reconcile durable accounting against the current worker inventory. Called
 * inside every relevant mutation (stop, worker finish/update, recovery) and by
 * the supervisor reconciliation tick. It performs no external effects.
 */
function refreshShutdownAccounting(state: ImplementationState, now: number): boolean {
  let accounting = state.shutdown;
  let changed = false;
  if (!accounting) {
    // A supported legacy (version-2) stop registry has stop authority but no
    // worker accounting. Reconstruct it from the durable inventory on the next
    // relevant operation instead of reporting that no workers existed.
    if (!isExecutionFenced(state)) return false;
    accounting = emptyShutdownAccounting(now);
    state.shutdown = accounting;
    changed = true;
  }
  const byRun = new Map<string, WorkerShutdownDispositionRecord>(
    accounting.workers.map(
      (record): [string, WorkerShutdownDispositionRecord] => [
        `${record.workerId}:${record.runId}`,
        record,
      ],
    ),
  );
  for (const worker of Object.values(state.workers)) {
    const key: string = `${worker.workerId}:${worker.runId}`;
    let record = byRun.get(key);
    if (!record) {
      if (accounting.workers.length >= MAX_WORKER_DISPOSITIONS) {
        throw new CoordinationError(
          "conflict",
          "Shutdown worker dispositions exceed the bounded maximum; preserve the registry and reconcile manually.",
        );
      }
      record = {
        workerId: worker.workerId,
        runId: worker.runId,
        name: worker.name,
        delivery: null,
        terminal: null,
        updatedAt: now,
      };
      accounting.workers.push(record);
      byRun.set(key, record);
      changed = true;
    }
    if (record.name !== worker.name) {
      record.name = worker.name;
      changed = true;
    }
    if (!record.terminal) {
      // Completion evidence may arrive before the worker inventory is marked
      // finished (the result event is recorded first). Never steer a run that
      // already has durable terminal evidence.
      const resultEvent = state.events.find(
        (event) =>
          event.kind === "result" && event.workerId === worker.workerId && event.runId === worker.runId,
      );
      if (resultEvent) {
        record.terminal = {
          at: worker.finishedAt ?? resultEvent.createdAt ?? now,
          source: "finished",
          provenance: "result_event",
          runId: worker.runId,
          resultEventId: worker.lastResultEventId ?? resultEvent.id,
        };
        record.updatedAt = now;
        changed = true;
      } else if (worker.status === "finished") {
        record.terminal = {
          at: worker.finishedAt ?? now,
          source: "finished",
          provenance: "worker_status",
          runId: worker.runId,
          resultEventId: worker.lastResultEventId,
        };
        record.updatedAt = now;
        changed = true;
      }
    }
  }
  const unresolved = unresolvedWorkerRuns(state);
  const settled = unresolved.length === 0;
  if (settled && state.execution.state === "stop_requested") {
    state.execution.state = "stopped";
    state.execution.updatedAt = now;
    changed = true;
  } else if (!settled && state.execution.state === "stopped") {
    // Newly discovered unresolved pre-fence work (for example a crossed launch
    // or a late run update) must invalidate a previously final conclusion. It
    // is never concealed to keep a tidy "stopped" status.
    state.execution.state = "stop_requested";
    state.execution.updatedAt = now;
    changed = true;
  }
  if (changed) accounting.updatedAt = now;
  return changed;
}

export interface ShutdownManifest {
  manifestVersion: 1;
  /** The registry, not this file, is the authority. */
  derived: true;
  authority: "registry";
  implementationId: string;
  scope: "worker-accounting";
  kind: "final" | "incomplete";
  generatedAt: number;
  derivedFrom: {
    registryRevision: number;
    registryUpdatedAt: number;
    stopRequestedAt: number;
  };
  stop: {
    requestedAt: number;
    supervisorSessionId: string;
    supervisorSessionFile: string | null;
    reason: string | null;
  };
  owner: {
    generation: number;
    status: OwnerStatus;
    name: string;
    sessionFile: string;
    shutdown: StopShutdownRecord | null;
  } | null;
  handover: { id: string; phase: HandoverPhase } | null;
  workerDispositions: Array<{
    workerId: string;
    runId: string;
    name: string;
    disposition: WorkerDisposition;
    delivery: WorkerShutdownDelivery | null;
    terminal: WorkerTerminalEvidence | null;
    updatedAt: number;
  }>;
  unresolvedWorkerIds: Array<{
    workerId: string;
    runId: string;
    name: string;
    disposition: WorkerDisposition;
  }>;
  candidates: {
    integrated: ShutdownCandidateRef[];
    unintegrated: ShutdownCandidateRef[];
    source: "supervisor-provided-unverified";
  };
  dirtyWorktrees: {
    paths: ShutdownDirtyWorktreeRef[];
    source: "supervisor-provided-unverified";
  };
  checkGaps: { items: string[]; source: "supervisor-provided-unverified" };
  reviewGaps: { items: string[]; source: "supervisor-provided-unverified" };
  conflicts: string[];
  preserved: {
    workerRecords: number;
    savedSandboxes: number;
    pendingEvents: number;
    claimedEvents: number;
    uncertainEvents: number;
    deliveredEvents: number;
    openQuestions: number;
    checkpointPath: string | null;
  };
  requiresFreshAuthorization: true;
  freshAuthorization: string;
  limitations: string[];
}

const FRESH_AUTHORIZATION_REQUIREMENT =
  "A new explicit supervisor authorization record that references a renewed mandate revision is required before any restart: " +
  "record the renewed baseline with subagent_handover action=mandate, assign every unresolved worker run, then call " +
  "action=restart with that exact revision/digest. Restart sends no message and never resumes, resends, or retries workers or " +
  "uncertain sends; dispatch stays fenced unless the exact current owner has reconciled that renewed baseline revision. " +
  "Stop, reload, handover cancellation/adoption, recovery recommendations, telemetry, and old approvals do not authorize continuation.";

/**
 * Build the operator-facing manifest from durable accounting. This is a pure
 * projection: every conclusion is recomputed from the registry, so a missing,
 * stale, or unwritable JSON file cannot erase accounting or trigger sends.
 */
export function buildShutdownManifest(state: ImplementationState): ShutdownManifest | null {
  const accounting = state.shutdown;
  const stop = state.execution.stop;
  if (!accounting || !stop) return null;
  const unresolved = unresolvedWorkerRuns(state);
  const kind: ShutdownManifest["kind"] = workerAccountingKind(unresolved);
  const integratedRefs = accounting.evidence.candidates.filter((candidate) => candidate.integrated);
  const unintegratedRefs = accounting.evidence.candidates.filter((candidate) => !candidate.integrated);
  const conflicts: string[] = [];
  for (const ref of new Set(accounting.evidence.candidates.map((candidate) => candidate.ref))) {
    const claims = accounting.evidence.candidates.filter((candidate) => candidate.ref === ref);
    if (claims.some((entry) => entry.integrated) && claims.some((entry) => !entry.integrated)) {
      conflicts.push(`Candidate "${ref}" was reported as both integrated and unintegrated.`);
    }
  }
  const limitations: string[] = [];
  if (accounting.evidence.candidates.length === 0) {
    limitations.push("No candidate references were supplied; unfinished/unintegrated candidates are not enumerated.");
  }
  if (accounting.evidence.dirtyWorktrees.length === 0) {
    limitations.push("No dirty worktree references were supplied; cleanliness is unknown, not verified clean.");
  }
  if (accounting.evidence.checkGaps.length === 0) {
    limitations.push("No outstanding check gaps were reported; absence is unknown, not verified coverage.");
  }
  if (accounting.evidence.reviewGaps.length === 0) {
    limitations.push("No outstanding review gaps were reported; absence is unknown, not completed review.");
  }
  if (unresolved.length > 0) {
    limitations.push(
      `${unresolved.length} worker run(s) lack observed terminal evidence; shutdown is incomplete and silence is not completion.`,
    );
  } else {
    limitations.push(
      "Final worker accounting covers the currently known worker runs; newly discovered unresolved pre-fence work reopens the stop.",
    );
  }
  limitations.push(
    "Worker accounting does not kill owner panes (a fenced predecessor's pane is retired separately, only after verified adoption), cancel already-running tools, or establish that unfinished product work is correct.",
  );
  limitations.push(
    "Candidate, dirty-worktree, and review/check references are supervisor-provided and were not verified by this extension.",
  );
  const count = (wanted: EventState) => state.events.filter((event) => event.state === wanted).length;
  const savedSandboxes =
    Object.values(state.workers).filter((worker) => worker.loadout != null).length +
    (state.owner?.loadout != null ? 1 : 0);
  return {
    manifestVersion: 1,
    derived: true,
    authority: "registry",
    implementationId: state.implementationId,
    scope: "worker-accounting",
    kind,
    generatedAt: Date.now(),
    derivedFrom: {
      registryRevision: state.revision,
      registryUpdatedAt: state.updatedAt,
      stopRequestedAt: stop.requestedAt,
    },
    stop: {
      requestedAt: stop.requestedAt,
      supervisorSessionId: stop.supervisorSessionId,
      supervisorSessionFile: stop.supervisorSessionFile,
      reason: stop.reason,
    },
    owner: state.owner
      ? {
          generation: state.owner.generation,
          status: state.owner.status,
          name: state.owner.name,
          sessionFile: state.owner.sessionFile,
          shutdown: state.execution.shutdown,
        }
      : null,
    handover: state.handover ? { id: state.handover.id, phase: state.handover.phase } : null,
    workerDispositions: accounting.workers.map((record) => ({
      workerId: record.workerId,
      runId: record.runId,
      name: record.name,
      disposition: workerDispositionState(state, record),
      delivery: record.delivery,
      terminal: record.terminal,
      updatedAt: record.updatedAt,
    })),
    unresolvedWorkerIds: unresolved.map((record) => ({
      workerId: record.workerId,
      runId: record.runId,
      name: record.name,
      disposition: workerDispositionState(state, record),
    })),
    candidates: {
      integrated: integratedRefs,
      unintegrated: unintegratedRefs,
      source: "supervisor-provided-unverified",
    },
    dirtyWorktrees: {
      paths: accounting.evidence.dirtyWorktrees,
      source: "supervisor-provided-unverified",
    },
    checkGaps: { items: accounting.evidence.checkGaps, source: "supervisor-provided-unverified" },
    reviewGaps: { items: accounting.evidence.reviewGaps, source: "supervisor-provided-unverified" },
    conflicts,
    preserved: {
      workerRecords: Object.keys(state.workers).length,
      savedSandboxes,
      pendingEvents: count("pending"),
      claimedEvents: count("claimed"),
      uncertainEvents: count("uncertain"),
      deliveredEvents: count("delivered"),
      openQuestions: state.events.filter((event) => event.kind === "question" && event.response?.state === "open")
        .length,
      checkpointPath: state.handover?.checkpointPath ?? null,
    },
    requiresFreshAuthorization: true,
    freshAuthorization: FRESH_AUTHORIZATION_REQUIREMENT,
    limitations,
  };
}

export type ShutdownProjectionFreshness = "current" | "missing" | "stale" | "unreadable" | "invalid";

export interface ShutdownProjectionInspection {
  path: string;
  registryRevision: number;
  fileRevision: number | null;
  freshness: ShutdownProjectionFreshness;
  error: string | null;
}

/** Manifest content is deterministic except for its wall-clock generation time. */
function manifestContentMatches(existing: unknown, expected: ShutdownManifest): boolean {
  if (!isPlainObject(existing)) return false;
  return isDeepStrictEqual(
    { ...existing, generatedAt: 0 },
    { ...expected, generatedAt: 0 },
  );
}

/**
 * Read-only freshness check for the derived projection. The registry revision
 * is the authority; a path existing is never enough to call the file current.
 */
export function inspectShutdownProjection(
  state: ImplementationState,
  io: CoordinationIo = nodeCoordinationIo,
): ShutdownProjectionInspection {
  const path = coordinationPaths(state.coordinationDir, state.implementationId).shutdownManifestPath;
  const registryRevision = state.revision;
  const base = { path, registryRevision, fileRevision: null as number | null, error: null as string | null };
  const raw = io.readFile(path);
  if (raw == null) {
    // Distinguish an absent projection from a path that exists but cannot be
    // read (permissions, a directory, transient IO). Both are never "current".
    return io.exists(path)
      ? { ...base, freshness: "unreadable", error: "manifest path exists but could not be read" }
      : { ...base, freshness: "missing" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error: any) {
    return { ...base, freshness: "unreadable", error: `manifest JSON is unreadable: ${error?.message ?? String(error)}` };
  }
  if (!isPlainObject(parsed)) {
    return { ...base, freshness: "invalid", error: "manifest is not an object" };
  }
  const derivedFrom = parsed.derivedFrom;
  if (!isPlainObject(derivedFrom) || !isNonNegativeInteger(derivedFrom.registryRevision)) {
    return { ...base, freshness: "invalid", error: "manifest has no valid registry revision marker" };
  }
  const fileRevision = derivedFrom.registryRevision;
  const withRevision = { ...base, fileRevision };
  if (fileRevision !== registryRevision) {
    return {
      ...withRevision,
      freshness: "stale",
      error: `manifest revision ${fileRevision} does not match registry revision ${registryRevision}`,
    };
  }
  const expected = buildShutdownManifest(state);
  if (!expected) {
    return { ...withRevision, freshness: "invalid", error: "registry has no shutdown accounting to project" };
  }
  if (!manifestContentMatches(parsed, expected)) {
    return {
      ...withRevision,
      freshness: "invalid",
      error: "manifest content does not match durable registry accounting",
    };
  }
  return { ...withRevision, freshness: "current" };
}

interface ShutdownProjectionResult {
  path: string | null;
  manifest: ShutdownManifest | null;
  written: boolean;
  error: string | null;
}

/**
 * Write the derived JSON projection. Failures are reported but never thrown:
 * durable accounting in the registry is already authoritative, and a projection
 * problem must not abort durable stop/shutdown evidence.
 */
function writeShutdownManifestProjection(
  state: ImplementationState,
  io: CoordinationIo = nodeCoordinationIo,
): ShutdownProjectionResult {
  const manifest = buildShutdownManifest(state);
  if (!manifest) return { path: null, manifest: null, written: false, error: null };
  const paths = coordinationPaths(state.coordinationDir, state.implementationId);
  try {
    const existingRaw = io.readFile(paths.shutdownManifestPath);
    if (existingRaw) {
      try {
        const existing = JSON.parse(existingRaw);
        // Compare the whole derived content, not only the revision. A
        // same-revision malformed/truncated file must be replaced.
        if (manifestContentMatches(existing, manifest)) {
          return { path: paths.shutdownManifestPath, manifest, written: false, error: null };
        }
      } catch {
        // Unreadable/stale projection: rewrite it from durable accounting.
      }
    }
    io.ensureDir(paths.implementationDir);
    io.writeAtomic(paths.shutdownManifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    return { path: paths.shutdownManifestPath, manifest, written: true, error: null };
  } catch (error: any) {
    return {
      path: paths.shutdownManifestPath,
      manifest,
      written: false,
      error: error?.message ?? String(error),
    };
  }
}

/** Best-effort projection refresh after a durable mutation. Never throws. */
function refreshShutdownProjectionAfterMutation(state: ImplementationState, io: CoordinationIo): void {
  try {
    const fresh = readImplementation(state.coordinationDir, state.implementationId, io);
    if (fresh) writeShutdownManifestProjection(fresh, io);
  } catch {
    // Presentation only; the durable registry already holds the evidence.
  }
}

/**
 * Reconcile shutdown accounting with the current durable inventory and refresh
 * the derived projection. Performs no external sends. Safe to call on reload,
 * tick, or after a late result.
 */
export function reconcileShutdown(params: {
  coordinationDir: string;
  implementationId: string;
  io?: CoordinationIo;
}): {
  state: ImplementationState;
  changed: boolean;
  manifest: ShutdownManifest | null;
  projectionPath: string | null;
  projectionError: string | null;
} {
  const io = params.io ?? nodeCoordinationIo;
  const changed = mutateImplementation<boolean>(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      const didChange = refreshShutdownAccounting(state, io.now());
      return { result: didChange, persist: didChange };
    },
    { io, requireExisting: true },
  );
  const state = readImplementation(params.coordinationDir, params.implementationId, io);
  if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
  const projection = writeShutdownManifestProjection(state, io);
  return {
    state,
    changed,
    manifest: projection.manifest,
    projectionPath: projection.path,
    projectionError: projection.error,
  };
}

export interface WorkerShutdownTarget {
  coordinationDir: string;
  implementationId: string;
  workerId: string;
  runId: string;
  expectedSurface?: string;
  expectedSessionFile?: string;
  expectedRuntimeId?: string;
}

/**
 * Resolve the exact durable disposition and refuse any target that drifted.
 * Shared by outcome recording and the atomic send claim so both bind the same
 * worker identity, run, surface, session, and runtime.
 */
function resolveWorkerShutdownDisposition(
  current: ImplementationState,
  params: WorkerShutdownTarget,
): WorkerShutdownDispositionRecord {
  if (!current.execution.stop || !current.shutdown) {
    throw new CoordinationError(
      "not-ready",
      "No durable stop request with worker accounting exists; worker shutdown evidence was not recorded.",
    );
  }
  const worker = current.workers[params.workerId];
  if (!worker) throw new CoordinationError("not-found", `Unknown worker "${params.workerId}".`);
  if (worker.runId !== params.runId) {
    throw new CoordinationError(
      "conflict",
      `Worker "${params.workerId}" is now run ${worker.runId}; evidence for run ${params.runId} was refused.`,
    );
  }
  if (params.expectedSurface !== undefined && worker.surface !== params.expectedSurface) {
    throw new CoordinationError(
      "conflict",
      `Worker "${params.workerId}" surface changed; evidence for the observed target was refused.`,
    );
  }
  if (params.expectedSessionFile !== undefined && worker.sessionFile !== params.expectedSessionFile) {
    throw new CoordinationError(
      "conflict",
      `Worker "${params.workerId}" session changed; evidence for the observed target was refused.`,
    );
  }
  if (params.expectedRuntimeId !== undefined && worker.runtimeId !== params.expectedRuntimeId) {
    throw new CoordinationError(
      "conflict",
      `Worker "${params.workerId}" runtime changed; evidence for the observed target was refused.`,
    );
  }
  const record = current.shutdown.workers.find(
    (entry) => entry.workerId === params.workerId && entry.runId === params.runId,
  );
  if (!record) throw new CoordinationError("not-found", `No shutdown disposition for run ${params.runId}.`);
  return record;
}

/**
 * Atomically claim the single worker shutdown send for this exact run/target.
 *
 * Every no-op returns `claimed: false` with a reason instead of pretending a
 * send attempt was persisted. This closes the race where a completion event (or
 * a concurrent stop that already recorded a delivery) arrives after the
 * dispatcher's snapshot but before the claim.
 */
export function claimWorkerShutdownSend(
  params: WorkerShutdownTarget & { io?: CoordinationIo },
): { state: ImplementationState; claimed: boolean; reason: string | null } {
  const io = params.io ?? nodeCoordinationIo;
  const result = mutateImplementation<{ state: ImplementationState; claimed: boolean; reason: string | null }>(
    params.coordinationDir,
    params.implementationId,
    (current) => {
      if (!current) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      // Reconcile first: a result event or worker status may have become
      // terminal since the caller's snapshot. Any reconciliation change is
      // durable even when the claim itself is refused.
      const reconciled = refreshShutdownAccounting(current, io.now());
      const record = resolveWorkerShutdownDisposition(current, params);
      if (isWorkerRunResolved(current, record)) {
        return {
          result: { state: current, claimed: false, reason: "worker run already has terminal evidence" },
          persist: reconciled,
        };
      }
      if (record.delivery) {
        return {
          result: {
            state: current,
            claimed: false,
            reason:
              record.delivery.state === "sending"
                ? "a worker shutdown send is already claimed for this run"
                : `worker shutdown send already recorded as ${record.delivery.state}`,
          },
          persist: reconciled,
        };
      }
      const now = io.now();
      record.delivery = {
        state: "sending",
        at: now,
        targetSessionFile: params.expectedSessionFile ?? null,
        error: null,
      };
      record.updatedAt = now;
      refreshShutdownAccounting(current, now);
      return { result: { state: current, claimed: true, reason: null } };
    },
    { io, requireExisting: true },
  );
  refreshShutdownProjectionAfterMutation(result.state, io);
  return result;
}

/**
 * Record per-worker shutdown-message evidence. Bound to the exact worker id and
 * run id. A terminal run is never downgraded or messaged, and `sending` left by
 * a crash stays visibly unresolved instead of being replayed.
 */
export function recordWorkerShutdown(params: {
  coordinationDir: string;
  implementationId: string;
  workerId: string;
  runId: string;
  state: StopShutdownState;
  targetSessionFile?: string | null;
  /** Exact target identity the caller observed; any change refuses the write. */
  expectedSurface?: string;
  expectedSessionFile?: string;
  expectedRuntimeId?: string;
  error?: string | null;
  io?: CoordinationIo;
}): ImplementationState {
  const io = params.io ?? nodeCoordinationIo;
  const state = mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (current) => {
      if (!current) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      const record = resolveWorkerShutdownDisposition(current, params);
      if (isWorkerRunResolved(current, record)) {
        // Finished/terminal workers are never messaged or downgraded.
        return { result: current, persist: false };
      }
      const existing = record.delivery;
      if (existing && existing.state !== "sending") {
        return { result: current, persist: false };
      }
      if (existing?.state === "sending" && params.state === "sending") {
        // Atomic send claim: a concurrent/repeated stop must not issue a
        // second shutdown message for the same worker run.
        throw new CoordinationError(
          "conflict",
          `A worker shutdown send is already claimed for "${params.workerId}" run ${params.runId}.`,
        );
      }
      if (existing?.state === "sending" && params.state !== "not_sent" && params.state !== "delivered" && params.state !== "uncertain" && params.state !== "failed") {
        throw new CoordinationError("invalid", "Worker shutdown outcome is invalid.", { recoverable: false });
      }
      if (existing?.state === "sending" && params.state === "not_sent" && !params.error?.trim()) {
        throw new CoordinationError(
          "invalid",
          "Overriding a pending send with not_sent requires evidence that the send was never attempted.",
          { recoverable: false },
        );
      }
      if (!existing && params.state !== "sending" && params.state !== "not_sent") {
        throw new CoordinationError(
          "conflict",
          "Worker shutdown evidence must first record a sending/not_sent attempt before an outcome.",
        );
      }
      const now = io.now();
      record.delivery = {
        state: params.state,
        at: now,
        targetSessionFile: params.targetSessionFile ?? null,
        error: optionalText(params.error, "worker shutdown message error", 1_000),
      };
      record.updatedAt = now;
      refreshShutdownAccounting(current, now);
      return { result: current };
    },
    { io, requireExisting: true },
  );
  refreshShutdownProjectionAfterMutation(state, io);
  return state;
}


// ── Workers ──────────────────────────────────────────────────────────────────

export function registerWorker(params: {
  coordinationDir: string;
  implementationId: string;
  generation: number;
  worker: WorkerRecord;
  io?: CoordinationIo;
}): ImplementationState {
  return mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      assertOwnerGeneration(state, params.generation, "registerWorker");
      assertExecutionRunning(state, "Registering a worker");
      if (state.owner?.status !== "active") {
        throw new CoordinationError(
          "not-ready",
          `Cannot register a worker while owner status is "${state.owner?.status}".`,
        );
      }
      state.workers[params.worker.workerId] = {
        ...params.worker,
        ownerGeneration: params.generation,
      };
      return { result: state };
    },
    { io: params.io, requireExisting: true },
  );
}

export function updateWorker(params: {
  coordinationDir: string;
  implementationId: string;
  generation: number;
  workerId: string;
  patch: Partial<Pick<WorkerRecord, "runId" | "runtimeId" | "surface" | "sessionFile" | "sessionId" | "activityFile" | "contextStateFile" | "loadout" | "status" | "interactive" | "cli" | "sentinelFile" | "entryCountAtRunStart" | "startedAt" | "finishedAt" | "lastResultEventId">>;
  io?: CoordinationIo;
}): ImplementationState {
  const io = params.io ?? nodeCoordinationIo;
  const state = mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (current) => {
      if (!current) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      assertOwnerGeneration(current, params.generation, "updateWorker");
      const worker = current.workers[params.workerId];
      if (!worker) throw new CoordinationError("not-found", `Unknown worker "${params.workerId}".`);
      current.workers[params.workerId] = { ...worker, ...params.patch, ownerGeneration: params.generation };
      // A late run update (for example a resume whose send crossed the stop
      // fence) must be visible to shutdown accounting and invalidate a prior
      // "stopped" conclusion rather than being hidden.
      refreshShutdownAccounting(current, io.now());
      return { result: current };
    },
    { io, requireExisting: true },
  );
  refreshShutdownProjectionAfterMutation(state, io);
  return state;
}

export function finishWorker(params: {
  coordinationDir: string;
  implementationId: string;
  generation: number;
  workerId: string;
  expectedRunId?: string;
  resultEventId: string | null;
  io?: CoordinationIo;
}): ImplementationState {
  const io = params.io ?? nodeCoordinationIo;
  const state = mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (current) => {
      if (!current) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      assertOwnerGeneration(current, params.generation, "finishWorker");
      const worker = current.workers[params.workerId];
      if (!worker) throw new CoordinationError("not-found", `Unknown worker "${params.workerId}".`);
      if (params.expectedRunId && worker.runId !== params.expectedRunId) {
        throw new CoordinationError(
          "conflict",
          `Refusing to finish worker "${params.workerId}": completion belongs to run ${params.expectedRunId}, current run is ${worker.runId}.`,
        );
      }
      current.workers[params.workerId] = {
        ...worker,
        status: "finished",
        finishedAt: io.now(),
        lastResultEventId: params.resultEventId,
      };
      // Durable terminal evidence for this exact run. If this was the last
      // unresolved worker, the stop completes in the same transaction.
      refreshShutdownAccounting(current, io.now());
      return { result: current };
    },
    { io, requireExisting: true },
  );
  refreshShutdownProjectionAfterMutation(state, io);
  return state;
}

// ── Handover journal ─────────────────────────────────────────────────────────

const TERMINAL_HANDOVER_PHASES = new Set<HandoverPhase>(["adopted", "cancelled", "failed"]);

/**
 * A handover journal that can no longer change ownership again on its own.
 *
 * `adopted` is terminal just like `cancelled`/`failed`: after a successful
 * transfer the journal stays on the registry as history, and the *new* owner
 * generation must be able to start its own handover later. Callers deciding
 * "is another handover allowed" must therefore test for a **non-terminal**
 * journal, never for `cancelled|failed` only.
 */
export function isTerminalHandoverPhase(phase: HandoverPhase | null | undefined): boolean {
  return phase != null && TERMINAL_HANDOVER_PHASES.has(phase);
}

function fromOwnerSafe(state: ImplementationState): number {
  return Math.max(
    state.owner?.generation ?? 0,
    ...state.previousOwners.map((entry) => entry.generation),
    ...Object.values(state.workers).map((worker) => worker.ownerGeneration),
  );
}

/**
 * A crash can leave the adopted journal holding the only pending cleanup intent
 * (`closing`). Replacing that journal would drop the evidence, so both a new
 * handover and an owner replacement wait for the supervisor tick to reconcile it
 * (retirement runs before automatic preparation, and the next writable tick
 * resumes). A terminal outcome is durable evidence and never blocks.
 */
function assertNoPendingPaneCleanup(state: ImplementationState): void {
  const handover = state.handover;
  if (handover?.phase !== "adopted" || !handover.paneCleanup) return;
  if (isTerminalPaneCleanup(handover.paneCleanup.status)) return;
  throw new CoordinationError(
    "not-ready",
    `Handover ${handover.id} is adopted, but its outgoing pane cleanup ` +
      `(${handover.paneCleanup.status}) is still being reconciled. ` +
      `Retry after the next supervisor tick.`,
  );
}

export function beginHandover(params: {
  coordinationDir: string;
  implementationId: string;
  supervisorSessionId: string;
  isSubagentProcess: boolean;
  reason?: string;
  /**
   * Exact owner the caller believes is current. Required for automatic
   * preparation: a stale generation/session/runtime must not fence a live owner
   * (or a different one) on behalf of a reading taken elsewhere.
   */
  expectedOwner?: { generation: number; sessionFile: string; runtimeId: string };
  /**
   * Set only when the harness is starting this handover automatically from a
   * measured context usage. Records the durable, generation-scoped intent in the
   * same transaction as the prepared journal and refuses a second automatic
   * trigger for the same owner generation.
   */
  contextTrigger?: {
    tokens: number;
    contextWindow: number;
    observedAt: number;
    sessionId: string | null;
  };
  io?: CoordinationIo;
}): ImplementationState {
  const io = params.io ?? nodeCoordinationIo;
  return mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      assertSupervisor(state, params.supervisorSessionId, {
        isSubagentProcess: params.isSubagentProcess,
      });
      assertExecutionRunning(state, "Preparing a handover");
      if (!state.owner || state.owner.status !== "active") {
        if (params.contextTrigger && state.owner && state.contextHandover?.generation === state.owner.generation) {
          // Trigger-once is a durable property of the owner generation, not of
          // its current status: a prepared/fenced owner is still "already
          // triggered", so report the honest conflict reason.
          throw new CoordinationError(
            "conflict",
            `An automatic context handover was already triggered for owner generation ${state.owner.generation} ` +
              `(handover ${state.contextHandover.handoverId}). It is not retriggered automatically; use subagent_handover manually if another transfer is needed.`,
          );
        }
        throw new CoordinationError(
          "not-ready",
          `Cannot prepare a handover: owner is ${state.owner ? state.owner.status : "missing"}.`,
        );
      }
      if (params.expectedOwner) {
        const expected = params.expectedOwner;
        if (
          state.owner.generation !== expected.generation ||
          !expected.sessionFile ||
          resolve(state.owner.sessionFile) !== resolve(expected.sessionFile) ||
          !expected.runtimeId ||
          state.owner.runtimeId !== expected.runtimeId
        ) {
          throw new CoordinationError(
            "stale-generation",
            `Automatic handover trigger does not match the current owner of "${params.implementationId}" ` +
              `(owner generation ${state.owner.generation}). Generation labels alone are not authority; nothing was changed.`,
          );
        }
      }
      if (params.contextTrigger) {
        const t = params.contextTrigger;
        if (
          !isFiniteNumber(t.tokens) ||
          t.tokens < 0 ||
          !isFiniteNumber(t.contextWindow) ||
          t.contextWindow <= 0 ||
          !isFiniteNumber(t.observedAt) ||
          !isStringOrNull(t.sessionId)
        ) {
          throw new CoordinationError("invalid", "Context handover trigger evidence is invalid.", {
            recoverable: false,
          });
        }
        if (state.contextHandover && state.contextHandover.generation === state.owner.generation) {
          throw new CoordinationError(
            "conflict",
            `An automatic context handover was already triggered for owner generation ${state.owner.generation} ` +
              `(handover ${state.contextHandover.handoverId}). It is not retriggered automatically; use subagent_handover manually if another transfer is needed.`,
          );
        }
      }
      assertNoPendingPaneCleanup(state);
      if (state.handover && !TERMINAL_HANDOVER_PHASES.has(state.handover.phase)) {
        throw new CoordinationError(
          "conflict",
          `Handover ${state.handover.id} is already ${state.handover.phase}; finish or cancel it first.`,
        );
      }
      const now = io.now();
      const id = `h-${now.toString(36)}-${randomUUID().slice(0, 8)}`;
      const toGeneration = Math.max(fromOwnerSafe(state), state.generationHighWater + 1);
      const fromOwner: OwnerLease = { ...state.owner, status: "retiring", ready: null, adoption: null };
      const checkpointPath = join(
        coordinationPaths(params.coordinationDir, params.implementationId).checkpointsDir,
        `${id}.md`,
      );
      state.owner = { ...fromOwner };
      state.generationHighWater = toGeneration;
      if (state.handover) {
        state.handoverHistory.push({
          id: state.handover.id,
          phase: state.handover.phase,
          fromGeneration: state.handover.fromGeneration,
          toGeneration: state.handover.toGeneration,
          requestedAt: state.handover.requestedAt,
          updatedAt: state.handover.updatedAt,
        });
      }
      state.handover = {
        id,
        phase: "prepared",
        origin: "manual",
        reason: optionalText(params.reason, "handover reason") ?? null,
        fromGeneration: fromOwner.generation,
        toGeneration,
        requestedAt: now,
        updatedAt: now,
        checkpointPath,
        fromOwner,
        toOwner: null,
        readyAck: null,
        adoptionAck: null,
        error: null,
      };
      if (params.contextTrigger) {
        // Same transaction as the prepared journal: no crash window can leave a
        // prepared handover without its intent, or an intent without a handover.
        state.contextHandover = {
          trigger: "context-threshold",
          handoverId: id,
          generation: fromOwner.generation,
          sessionFile: fromOwner.sessionFile,
          runtimeId: fromOwner.runtimeId,
          sessionId: fromOwner.sessionId,
          tokens: params.contextTrigger.tokens,
          contextWindow: params.contextTrigger.contextWindow,
          observedAt: params.contextTrigger.observedAt,
          triggeredAt: now,
        };
      }
      return { result: state };
    },
    { io: params.io, requireExisting: true },
  );
}

/**
 * True only when the durable automatic-trigger intent targets exactly this
 * handover and this owner identity. Used to decide whether the harness may take
 * the automatic commit path for a prepared handover; a manually prepared
 * handover (or a stale/foreign intent) never matches, so it keeps the explicit
 * human/supervisor-driven commit flow.
 */
export function contextHandoverTargets(
  state: ImplementationState,
  target: { handoverId: string; generation: number; sessionFile: string; runtimeId: string },
): boolean {
  const intent = state.contextHandover;
  if (!intent) return false;
  if (intent.handoverId !== target.handoverId) return false;
  if (intent.generation !== target.generation) return false;
  if (!intent.sessionFile || !target.sessionFile) return false;
  if (resolve(intent.sessionFile) !== resolve(target.sessionFile)) return false;
  if (!intent.runtimeId || !target.runtimeId) return false;
  return intent.runtimeId === target.runtimeId;
}

export function recordReadyAck(params: {
  coordinationDir: string;
  implementationId: string;
  generation: number;
  handoverId: string;
  checkpoint: string;
  summary?: string;
  pendingWork?: string;
  io?: CoordinationIo;
}): { state: ImplementationState; checkpointPath: string } {
  const io = params.io ?? nodeCoordinationIo;
  const checkpoint = boundedText(params.checkpoint, "checkpoint", MAX_CHECKPOINT_CHARS);
  const summary = optionalText(params.summary, "summary", MAX_TEXT_CHARS);
  const pendingWork = optionalText(params.pendingWork, "pending_work", MAX_TEXT_CHARS);

  return mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      const handover = state.handover;
      if (!handover || handover.id !== params.handoverId) {
        throw new CoordinationError("not-found", `Unknown handover "${params.handoverId}".`);
      }
      if (handover.phase !== "prepared") {
        throw new CoordinationError(
          "not-ready",
          `Handover ${handover.id} is ${handover.phase}; checkpoint acknowledgements are only accepted while prepared.`,
        );
      }
      if (handover.fromGeneration !== params.generation) {
        throw new CoordinationError(
          "stale-generation",
          `Handover ${handover.id} targets generation ${handover.fromGeneration}, not ${params.generation}.`,
        );
      }
      if (!state.owner || state.owner.generation !== params.generation) {
        throw new CoordinationError("stale-generation", "Only the current owner may acknowledge checkpoint readiness.");
      }
      const paths = coordinationPaths(params.coordinationDir, params.implementationId);
      io.ensureDir(paths.checkpointsDir);
      const checkpointPath = handover.checkpointPath ?? join(paths.checkpointsDir, `${handover.id}.md`);
      io.writeAtomic(checkpointPath, checkpoint.endsWith("\n") ? checkpoint : `${checkpoint}\n`);
      const now = io.now();
      const ack: ReadyAck = {
        handoverId: handover.id,
        generation: params.generation,
        checkpointPath,
        summary,
        pendingWork,
        acknowledgedAt: now,
        runtimePid: io.pid(),
      };
      handover.checkpointPath = checkpointPath;
      handover.readyAck = ack;
      handover.updatedAt = now;
      state.owner = { ...state.owner, ready: ack };
      return { result: { state, checkpointPath } };
    },
    { io: params.io, requireExisting: true },
  );
}

export function commitHandover(params: {
  coordinationDir: string;
  implementationId: string;
  supervisorSessionId: string;
  isSubagentProcess: boolean;
  handoverId: string;
  expectedFromGeneration: number;
  toOwner: OwnerLease;
  io?: CoordinationIo;
}): ImplementationState {
  const io = params.io ?? nodeCoordinationIo;
  return mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      assertSupervisor(state, params.supervisorSessionId, { isSubagentProcess: params.isSubagentProcess });
      assertExecutionRunning(state, "Committing a handover");
      const handover = state.handover;
      if (!handover || handover.id !== params.handoverId) {
        throw new CoordinationError("not-found", `Unknown handover "${params.handoverId}".`);
      }
      if (handover.phase !== "prepared") {
        throw new CoordinationError("not-ready", `Handover ${handover.id} is ${handover.phase}, not prepared.`);
      }
      if (handover.fromGeneration !== params.expectedFromGeneration) {
        throw new CoordinationError(
          "stale-generation",
          `Handover ${handover.id} expects generation ${handover.fromGeneration}; commit was given ${params.expectedFromGeneration}.`,
        );
      }
      // Owner-recovery authority is the preserved exited provenance, checked
      // unconditionally. A legacy journal can carry a harness-fabricated
      // readyAck while its fromOwner is still "retiring"; ack presence must
      // never launder that inconsistent provenance into a commit/send.
      if (handover.origin === "owner-recovery" && handover.fromOwner.status !== "exited") {
        throw new CoordinationError(
          "conflict",
          `Recovery handover ${handover.id} does not preserve a confirmed exited owner; refusing to commit.`,
          {
            hint:
              "Legacy synthetic recovery journals cannot be committed in place. Abandon with confirm, then re-establish deliberately; no owner is reactivated.",
          },
        );
      }
      // A normal/manual handover always needs the live owner's own
      // generation-tied acknowledgement. A synthesized owner-recovery journal
      // has no live owner to acknowledge; its authorization is the explicitly
      // preserved exited provenance threaded through the recovery path, never a
      // fabricated acknowledgement.
      if (!handover.readyAck && handover.origin !== "owner-recovery") {
        throw new CoordinationError(
          "not-ready",
          `Handover ${handover.id} has no generation-tied checkpoint acknowledgement yet.`,
        );
      }
      if (params.toOwner.generation !== handover.toGeneration) {
        throw new CoordinationError(
          "invalid",
          `New owner generation must be ${handover.toGeneration} (got ${params.toOwner.generation}).`,
          { recoverable: false },
        );
      }
      const now = io.now();
      const toOwner: OwnerLease = {
        ...params.toOwner,
        status: "pending_adoption",
        ready: null,
        adoption: null,
        launchState: "pending",
        startedAt: now,
      };
      handover.phase = "committed";
      handover.toOwner = toOwner;
      state.generationHighWater = Math.max(state.generationHighWater, toOwner.generation);
      handover.updatedAt = now;
      handover.error = null;
      // Archive the retiring owner together with the checkpoint that tied its
      // generation to the handover. fromOwner.ready is intentionally cleared at
      // prepare time (so a stale ack cannot satisfy this handover), but the
      // acknowledged checkpoint remains durable evidence for continuation
      // inspection after later handovers.
      state.previousOwners = [
        ...state.previousOwners,
        { ...handover.fromOwner, ready: handover.readyAck },
      ].slice(-MAX_OWNER_HISTORY);
      state.owner = toOwner;
      // Any claimed-but-not-finalized event from the old owner is reclaimable by
      // the new owner. It stays visibly marked as reclaimed; see README limits.
      for (const event of state.events) {
        if (event.state === "claimed" && event.claim && event.claim.generation <= handover.fromGeneration) {
          event.state = "uncertain";
          event.claim = null;
          event.lastError =
            "owner transferred while a delivery claim was in flight; external delivery outcome is unknown";
          event.attempts += 1;
        }
      }
      return { result: state };
    },
    { io: params.io, requireExisting: true },
  );
}

export function adoptGeneration(params: {
  coordinationDir: string;
  implementationId: string;
  generation: number;
  handoverId: string;
  sessionFile: string;
  sessionId: string | null;
  surface: string | null;
  io?: CoordinationIo;
}): { state: ImplementationState; workers: WorkerRecord[]; restored: boolean } {
  const io = params.io ?? nodeCoordinationIo;
  return mutateImplementation<{ state: ImplementationState; workers: WorkerRecord[]; restored: boolean }>(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      const handover = state.handover;
      if (!handover || handover.id !== params.handoverId) {
        throw new CoordinationError("not-found", `Unknown handover "${params.handoverId}".`);
      }
      if (handover.toGeneration !== params.generation) {
        throw new CoordinationError(
          "stale-generation",
          `Handover ${handover.id} expects generation ${handover.toGeneration}; adoption was given ${params.generation}.`,
        );
      }
      if (resolve(state.coordinationDir) !== resolve(params.coordinationDir)) {
        throw new CoordinationError("forbidden", "Adoption coordination directory does not match the registry.");
      }
      if (!state.owner || state.owner.generation !== params.generation) {
        throw new CoordinationError("stale-generation", "Only the committed generation may adopt.");
      }
      if (resolve(state.owner.sessionFile) !== resolve(params.sessionFile)) {
        throw new CoordinationError(
          "forbidden",
          `Adoption session file does not match the committed owner (${state.owner.sessionFile}).`,
        );
      }
      if (params.surface && state.owner.surface !== params.surface) {
        throw new CoordinationError(
          "forbidden",
          `Adoption surface does not match the committed owner (${state.owner.surface}).`,
        );
      }
      const workers = Object.values(state.workers)
        .filter((worker) => worker.status === "running")
        .sort((a, b) => a.startedAt - b.startedAt);

      if (handover.phase === "adopted" && state.owner.status === "active") {
        // Idempotent runtime reload/restart: no new journal transition, just
        // restore the inventory from the validated registry.
        return { result: { state, workers, restored: true } };
      }
      if (handover.phase !== "committed" || state.owner.status !== "pending_adoption") {
        throw new CoordinationError(
          "not-ready",
          `Handover ${handover.id} is ${handover.phase} and owner is ${state.owner.status}; adoption is not pending.`,
        );
      }
      const now = io.now();
      const ack: AdoptionAck = {
        handoverId: handover.id,
        generation: params.generation,
        sessionFile: params.sessionFile,
        sessionId: params.sessionId,
        surface: params.surface,
        adoptedAt: now,
        workerIds: workers.map((worker) => worker.workerId),
      };
      handover.phase = "adopted";
      handover.updatedAt = now;
      handover.adoptionAck = ack;
      handover.error = null;
      state.owner = { ...state.owner, status: "active", adoption: ack, launchState: "sent" };
      for (const worker of Object.values(state.workers)) {
        worker.ownerGeneration = params.generation;
      }
      for (const event of state.events) {
        if (event.state === "claimed" && event.claim && event.claim.generation < params.generation) {
          event.state = "uncertain";
          event.claim = null;
          event.lastError =
            "adoption found an in-flight delivery claim from the previous owner; external outcome is unknown";
          event.attempts += 1;
          continue;
        }
        // An unresolved question delivered to the previous owner is re-presented
        // to the adopted owner (same stable identity). Answered questions, or
        // questions already delivered to this generation, are not replayed.
        if (
          event.kind === "question" &&
          event.state === "delivered" &&
          event.response?.state === "open" &&
          event.lastDeliveredGeneration !== params.generation
        ) {
          event.state = "pending";
          event.claim = null;
          event.lastError = "re-presented to the adopted owner because the question was still unanswered";
        }
      }
      return { result: { state, workers, restored: false } };
    },
    { io: params.io, requireExisting: true },
  );
}

export function cancelHandover(params: {
  coordinationDir: string;
  implementationId: string;
  supervisorSessionId: string;
  isSubagentProcess: boolean;
  handoverId: string;
  io?: CoordinationIo;
}): ImplementationState {
  return mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      assertSupervisor(state, params.supervisorSessionId, { isSubagentProcess: params.isSubagentProcess });
      const handover = state.handover;
      if (!handover || handover.id !== params.handoverId) {
        throw new CoordinationError("not-found", `Unknown handover "${params.handoverId}".`);
      }
      if (handover.phase !== "prepared") {
        throw new CoordinationError(
          "not-ready",
          `Handover ${handover.id} is ${handover.phase}; only a pre-transfer preparation can be cancelled.`,
          {
            hint:
              handover.phase === "committed"
                ? "A committed generation is never resurrected automatically. Use recover mode=abandon with confirm to leave a paused, worker-preserving implementation."
                : undefined,
          },
        );
      }
      if (handover.origin === "owner-recovery" && handover.fromOwner.status !== "exited") {
        // Never let a recovery journal with unreliable provenance fall back to
        // reactivating a generation that is not provably exited.
        throw new CoordinationError(
          "conflict",
          `Recovery handover ${handover.id} does not preserve a confirmed exited owner; refusing to restore any active lease.`,
          { hint: "Inspect the registry and use restore-backup or explicit operator recovery instead." },
        );
      }
      const now = state.updatedAt;
      handover.phase = "cancelled";
      handover.updatedAt = now;
      handover.error = null;
      // Normal cancellation restores the fenced live owner. A synthesized
      // exited-owner recovery has no live owner to resume, and a manual
      // preparation whose live owner exited during preparation has a dead lease
      // too: in both cases restore the exact exited lease (never "active") and
      // leave explicit recovery available.
      const restoreAsExited =
        handover.origin === "owner-recovery" || state.owner?.status === "exited";
      state.owner = restoreAsExited
        ? { ...handover.fromOwner, status: "exited", ready: null, adoption: null }
        : { ...handover.fromOwner, status: "active", ready: null, adoption: null };
      return { result: state };
    },
    { io: params.io, requireExisting: true },
  );
}

export function setHandoverError(params: {
  coordinationDir: string;
  implementationId: string;
  handoverId: string;
  error: string;
  io?: CoordinationIo;
}): ImplementationState {
  return mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      const handover = state.handover;
      if (!handover || handover.id !== params.handoverId) {
        throw new CoordinationError("not-found", `Unknown handover "${params.handoverId}".`);
      }
      handover.error = optionalText(params.error, "handover error") ?? "launch failed";
      handover.updatedAt = state.updatedAt;
      return { result: state };
    },
    { io: params.io, requireExisting: true },
  );
}

export function failHandover(params: {
  coordinationDir: string;
  implementationId: string;
  supervisorSessionId: string;
  isSubagentProcess: boolean;
  handoverId: string;
  reason: string;
  abandon: boolean;
  io?: CoordinationIo;
}): ImplementationState {
  return mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      assertSupervisor(state, params.supervisorSessionId, { isSubagentProcess: params.isSubagentProcess });
      const handover = state.handover;
      if (!handover || handover.id !== params.handoverId) {
        throw new CoordinationError("not-found", `Unknown handover "${params.handoverId}".`);
      }
      if (!TERMINAL_HANDOVER_PHASES.has(handover.phase) && !params.abandon) {
        throw new CoordinationError("conflict", "Pass abandon=true to terminate a pending handover.");
      }
      const now = state.updatedAt;
      handover.phase = "failed";
      handover.updatedAt = now;
      handover.error = optionalText(params.reason, "handover failure reason") ?? "handover abandoned";
      if (handover.toOwner) {
        const pausedOwner: OwnerLease = { ...handover.toOwner, status: "paused" };
        state.previousOwners = [...state.previousOwners, pausedOwner].slice(-MAX_OWNER_HISTORY);
      }
      state.owner = null;
      return { result: state };
    },
    { io: params.io, requireExisting: true },
  );
}

/**
 * Bounded, trimmed rendering of one observed exit field. `null`/blank stays
 * `null` (unknown) instead of becoming an empty claim. It does not collapse
 * inner whitespace to one line — `preparedExitMessage` does that for the
 * message it is about to persist.
 */
function clippedExitText(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length <= MAX_TEXT_CHARS ? trimmed : `${trimmed.slice(0, MAX_TEXT_CHARS - 1)}…`;
}

/**
 * Replace obvious credential shapes before an exit message is persisted. One
 * small pure helper: the registry is durable, so a provider error that echoes a
 * token must not be stored verbatim.
 *
 * The shapes deliberately mirror `SENSITIVE_TEXT_PATTERNS` in
 * `verification.ts` (assignment, `--flag value`, URL userinfo, Bearer/Basic,
 * well-known token prefixes). They are kept local instead of imported: the exit
 * record and the verification ledger are independent modules, and redaction
 * must not add a registry→verification import edge. Each pattern is global and
 * replaces only the value/credential span, preserving the surrounding key, flag,
 * or scheme. Overlapping shapes may redact twice; that is intentional.
 */
const EXIT_CREDENTIAL_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  // URL userinfo: scheme://user:password@host — redact the credential span only.
  [/([a-z][a-z0-9+.-]*:\/\/)[^\/\s:@]+:[^\/\s@]+@/gi, "$1[redacted]@"],
  // --token value / --password=value / -H 'Authorization: ...'
  [/(--?[A-Za-z0-9_.-]*(?:token|password|passwd|secret|api[_-]?key|access[_-]?key|auth)\b\s*=?\s*)\S+/gi, "$1[redacted]"],
  // Bearer/Basic credentials (before the assignment rule, which would only take
  // the scheme word as the value).
  [/\b((?:bearer|basic)\s+)[A-Za-z0-9._~+\/=-]{8,}/gi, "$1[redacted]"],
  // key=value / Authorization: value assignments. The key keeps its word shape.
  [
    /(\b[A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?key|secret|token|password|passwd|authorization|credential)[A-Za-z0-9_.-]*\s*[:=]\s*)\S+/gi,
    "$1[redacted]",
  ],
  // Well-known token prefixes on their own.
  [/\bgithub_pat_[A-Za-z0-9_]{8,}/g, "[redacted]"],
  [/\bgh[pousr]_[A-Za-z0-9]{8,}/g, "[redacted]"],
  [/\bsk-[A-Za-z0-9_-]{8,}/g, "[redacted]"],
];

function redactExitMessage(value: string): string {
  return EXIT_CREDENTIAL_PATTERNS.reduce(
    (text, [pattern, replacement]) => text.replace(pattern, replacement),
    value,
  );
}

/**
 * The fact-based expectation rule, evaluated against durable state only.
 *
 * - `true` — durable stop intent exists AND the single shutdown message was
 *   delivered to this owner's own session.
 * - `false` — execution was still running and no handover was prepared, so
 *   nothing asked this owner to stop.
 * - `null` — the recorded facts do not decide it (for example a prepared
 *   handover, or stop intent whose shutdown message never reached the owner).
 */
function expectedOwnerExit(state: ImplementationState, owner: OwnerLease): boolean | null {
  const shutdown = state.execution.shutdown;
  const stopIntent = state.execution.state !== "running" || state.execution.stop !== null;
  if (stopIntent) {
    const deliveredToOwner =
      shutdown?.state === "delivered" &&
      !!shutdown.targetSessionFile &&
      resolve(shutdown.targetSessionFile) === resolve(owner.sessionFile);
    return deliveredToOwner ? true : null;
  }
  return state.handover === null ? false : null;
}

/** One bounded, single-line, credential-redacted message for the record. */
function preparedExitMessage(value: string | null | undefined): string | null {
  if (value == null) return null;
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  // Collapse, then redact, then clip. Redaction replaces each credential span
  // with a longer marker, so clipping first can leave a message past
  // MAX_TEXT_CHARS that the validator rejects as corrupt — and both callers
  // swallow that error, silently dropping the whole exit record.
  return clippedExitText(redactExitMessage(collapsed));
}

/** The only exit status that is ever reported is the one a sentinel really produced. */
function observedExitCode(reason: OwnerExitReason | null, exitCode: number | null | undefined): number | null {
  return reason === "sentinel" && isFiniteNumber(exitCode) ? exitCode : null;
}

function mergeExitObservers(current: OwnerExitSource[], next: OwnerExitSource): OwnerExitSource[] {
  const observers = [...current];
  if (!observers.includes(next)) observers.push(next);
  // Dedup keeps first-seen order; the validator enforces the bound.
  return observers;
}

/**
 * Merge a later observation of the SAME exit (same generation and session) into
 * the first recorded one. The later observer may only fill fields the first
 * observer could not observe; it never overwrites a non-null field and never
 * changes the identity of the record (`observedAt`, `source`, `lifecycleState`,
 * `expected`). `observedBy` records every contributing observer.
 */
function mergeOwnerExitDiagnostics(
  existing: OwnerExitDiagnostics,
  evidence: OwnerExitEvidence,
): OwnerExitDiagnostics {
  const reason = existing.reason ?? evidence.reason ?? null;
  return {
    ...existing,
    exitCode: existing.exitCode ?? observedExitCode(reason, evidence.exitCode),
    reason,
    lastRunId: existing.lastRunId ?? clippedExitText(evidence.lastRunId),
    lastTool: existing.lastTool ?? clippedExitText(evidence.lastTool),
    message: existing.message ?? preparedExitMessage(evidence.message),
    observedBy: mergeExitObservers(existing.observedBy, evidence.source),
  };
}

function buildOwnerExitDiagnostics(
  state: ImplementationState,
  owner: OwnerLease,
  evidence: OwnerExitEvidence,
  now: number,
): OwnerExitDiagnostics {
  const reason = evidence.reason ?? null;
  return {
    observedAt: now,
    source: evidence.source,
    observedBy: [evidence.source],
    lifecycleState: owner.status,
    // A code is reported only for the one path that really observes one. The
    // sidecar and watcher-failure paths synthesize their code in code, so
    // replaying it here would claim an exit status nobody saw.
    exitCode: observedExitCode(reason, evidence.exitCode),
    signal: clippedExitText(evidence.signal),
    reason,
    expected: expectedOwnerExit(state, owner),
    lastRunId: clippedExitText(evidence.lastRunId),
    lastTool: clippedExitText(evidence.lastTool),
    message: preparedExitMessage(evidence.message),
  };
}

export function markOwnerExited(params: {
  coordinationDir: string;
  implementationId: string;
  generation: number;
  sessionFile: string;
  /**
   * What this observer actually saw. Absent means the exit was recorded with no
   * evidence and every diagnostic field stays unknown.
   */
  diagnostics?: OwnerExitEvidence;
  io?: CoordinationIo;
}): ImplementationState | null {
  const io = params.io ?? nodeCoordinationIo;
  return mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) return { result: null, persist: false };
      if (
        !state.owner ||
        state.owner.generation !== params.generation ||
        resolve(state.owner.sessionFile) !== resolve(params.sessionFile)
      ) {
        return { result: state, persist: false };
      }
      if (state.owner.status === "pending_adoption" || state.owner.status === "paused") {
        return { result: state, persist: false };
      }
      // An exit that was already recorded is history. A later observer of the
      // SAME exit may fill fields the first one could not observe, but it never
      // downgrades recorded evidence. An exited owner that never recorded
      // diagnostics (a pre-#10 exit) gains none retroactively.
      const alreadyExited = state.owner.status === "exited";
      const recorded = state.owner.exitDiagnostics;
      const exitDiagnostics = recorded
        ? params.diagnostics
          ? mergeOwnerExitDiagnostics(recorded, params.diagnostics)
          : recorded
        : params.diagnostics && !alreadyExited
          ? buildOwnerExitDiagnostics(state, state.owner, params.diagnostics, io.now())
          : undefined;
      state.owner = {
        ...state.owner,
        status: "exited",
        ...(exitDiagnostics ? { exitDiagnostics } : {}),
      };
      state.lastError = {
        code: "owner-exited",
        message:
          `Owner generation ${params.generation} exited; workers and pending events are preserved. ` +
          `No replacement is automatic: the supervisor must use subagent_handover recover mode=replace-owner with confirm.`,
        at: state.updatedAt,
      };
      return { result: state };
    },
    { io: params.io, requireExisting: true },
  );
}

/**
 * Record the durable retirement outcome of a handover's outgoing owner pane.
 *
 * Only an adopted handover may carry a cleanup record: before adoption the
 * outgoing pane is deliberately retained. Writing the record never closes
 * anything and never changes `updatedAt`, so repeated observation cannot
 * restamp the journal or replay a transition.
 */
export function recordPaneCleanup(params: {
  coordinationDir: string;
  implementationId: string;
  handoverId: string;
  status: PaneCleanupStatus;
  surface?: string | null;
  reason?: string | null;
  attempts?: number;
  io?: CoordinationIo;
}): ImplementationState {
  const io = params.io ?? nodeCoordinationIo;
  return mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      const handover = state.handover;
      if (!handover || handover.id !== params.handoverId) {
        throw new CoordinationError("not-found", `Unknown handover "${params.handoverId}".`);
      }
      if (handover.phase !== "adopted") {
        throw new CoordinationError(
          "not-ready",
          `Handover ${handover.id} is ${handover.phase}; outgoing pane cleanup only applies after adoption.`,
        );
      }
      if (!isOneOf(PANE_CLEANUP_STATUSES, params.status)) {
        throw new CoordinationError("invalid", "Outgoing pane cleanup status is unknown.", { recoverable: false });
      }
      // A terminal outcome is durable evidence. Rewriting it would relabel a
      // close that already happened (or a pane deliberately retained) and could
      // replay the effect on the next tick.
      if (handover.paneCleanup && isTerminalPaneCleanup(handover.paneCleanup.status)) {
        throw new CoordinationError(
          "conflict",
          `Handover ${handover.id} already has the terminal outgoing pane cleanup "${handover.paneCleanup.status}".`,
          { hint: "Terminal cleanup is evidence; it is never rewritten or retried." },
        );
      }
      handover.paneCleanup = {
        status: params.status,
        surface: optionalText(params.surface, "pane surface") ?? handover.fromOwner.surface,
        reason: optionalText(params.reason, "pane cleanup reason"),
        at: io.now(),
        attempts: params.attempts ?? (handover.paneCleanup?.attempts ?? 0) + 1,
      };
      return { result: state };
    },
    { io: params.io, requireExisting: true },
  );
}

// ── Event ledger ─────────────────────────────────────────────────────────────

export function resultEventId(workerId: string, runId: string): string {
  return `result:${workerId}:${runId}`;
}

export function questionEventId(workerId: string, identity: string | number): string {
  return `question:${workerId}:${identity}`;
}

export function contextEventId(workerId: string, runId: string | null, observedAt: number, level: string): string {
  return `context:${workerId}:${runId ?? "none"}:${observedAt}:${level}`;
}

export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export function ensureEvent(params: {
  coordinationDir: string;
  implementationId: string;
  /**
   * Fields the caller supplies. The event's normalized lifecycle fields are
   * filled by this function below, so they are omitted here even though
   * `PendingEvent` declares them: `state`, `claim`, `attempts`, `deliveredAt`,
   * `lastError`, `createdAt`, `lastDeliveredGeneration` and `response`.
   */
  event: Omit<
    PendingEvent,
    | "state"
    | "claim"
    | "attempts"
    | "deliveredAt"
    | "lastError"
    | "createdAt"
    | "lastDeliveredGeneration"
    | "response"
  > & {
    createdAt?: number;
  };
  /**
   * The caller's ownership generation. When supplied, the event is only
   * recorded while that generation is the current owner (or is retiring in a
   * prepared handover). A stale runtime cannot append evidence after transfer;
   * the adopted watcher recovers the retained sidecar/session instead.
   */
  expectedGeneration?: number;
  /** Require the worker record to still name this exact run before recording. */
  validateWorkerRun?: boolean;
  io?: CoordinationIo;
}): { event: PendingEvent; created: boolean } {
  const io = params.io ?? nodeCoordinationIo;
  return mutateImplementation<{ event: PendingEvent; created: boolean }>(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      const existing = state.events.find((event) => event.id === params.event.id);
      if (existing) {
        return { result: { event: existing, created: false }, persist: false };
      }
      if (params.expectedGeneration !== undefined) {
        if (!state.owner || state.owner.generation !== params.expectedGeneration) {
          throw new CoordinationError(
            "stale-generation",
            `Event evidence from generation ${params.expectedGeneration} cannot be recorded: current owner is ` +
              `${state.owner?.generation ?? "none"}.`,
          );
        }
        if (state.owner.status !== "active" && state.owner.status !== "retiring") {
          throw new CoordinationError(
            "not-ready",
            `Event evidence cannot be recorded while owner status is "${state.owner.status}".`,
          );
        }
      }
      if (params.validateWorkerRun && params.event.workerId) {
        const worker = state.workers[params.event.workerId];
        if (!worker) {
          throw new CoordinationError("stale-generation", `Worker "${params.event.workerId}" is not in the durable inventory.`);
        }
        if (params.event.runId && worker.runId !== params.event.runId) {
          throw new CoordinationError(
            "stale-generation",
            `Event belongs to run ${params.event.runId}, but the worker's current run is ${worker.runId}.`,
          );
        }
        if (worker.status !== "running") {
          throw new CoordinationError("stale-generation", `Worker "${worker.workerId}" is already finished.`);
        }
      }
      const event: PendingEvent = {
        ...params.event,
        createdAt: params.event.createdAt ?? io.now(),
        state: "pending",
        claim: null,
        attempts: 0,
        deliveredAt: null,
        lastDeliveredGeneration: null,
        lastError: null,
        response:
          params.event.kind === "question"
            ? { state: "open", answeredAt: null, answeredByGeneration: null }
            : null,
      };
      state.events.push(event);
      return { result: { event, created: true } };
    },
    { io: params.io, requireExisting: true },
  );
}

/**
 * Same-generation restart reconciliation: a delivery claim left behind by a
 * crashed runtime has an unknown external outcome. Keep it visible as
 * `uncertain` instead of silently redelivering or silently disappearing.
 */
export function reconcileClaimedEventsOnRestart(params: {
  coordinationDir: string;
  implementationId: string;
  generation: number;
  io?: CoordinationIo;
}): PendingEvent[] {
  return mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      const changed: PendingEvent[] = [];
      for (const event of state.events) {
        if (event.state === "claimed" && event.claim?.generation === params.generation) {
          event.state = "uncertain";
          event.claim = null;
          event.attempts += 1;
          event.lastError =
            "delivery claim interrupted by runtime restart; external delivery outcome is unknown";
          changed.push(event);
        }
      }
      return { result: changed, persist: changed.length > 0 };
    },
    { io: params.io, requireExisting: true },
  );
}

export interface ClaimedEvent {
  event: PendingEvent;
  token: string;
}

export function claimEventsForDelivery(params: {
  coordinationDir: string;
  implementationId: string;
  generation: number;
  limit?: number;
  io?: CoordinationIo;
}): ClaimedEvent[] {
  const io = params.io ?? nodeCoordinationIo;
  const token = `c-${randomUUID().slice(0, 12)}`;
  return mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      assertOwnerGeneration(state, params.generation, "claimEventsForDelivery");
      if (!canCurrentOwnerDeliver(state)) {
        return { result: [], persist: false };
      }
      const limit = Math.max(1, Math.min(params.limit ?? 8, 32));
      const pending = state.events
        .filter((event) => event.state === "pending")
        .sort((a, b) => a.createdAt - b.createdAt)
        .slice(0, limit);
      for (const event of pending) {
        event.state = "claimed";
        event.claim = { generation: params.generation, token, at: io.now() };
      }
      return { result: pending.map((event) => ({ event, token })), persist: pending.length > 0 };
    },
    { io: params.io, requireExisting: true },
  );
}

export function finalizeEventDelivery(params: {
  coordinationDir: string;
  implementationId: string;
  eventId: string;
  token: string;
  delivered: boolean;
  error?: string;
  io?: CoordinationIo;
}): PendingEvent {
  const io = params.io ?? nodeCoordinationIo;
  return mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      const event = state.events.find((candidate) => candidate.id === params.eventId);
      if (!event) throw new CoordinationError("not-found", `Unknown event "${params.eventId}".`);
      if (!event.claim || event.claim.token !== params.token) {
        throw new CoordinationError(
          "conflict",
          `Event "${params.eventId}" is no longer claimed by this delivery attempt; refusing to finalize.`,
        );
      }
      event.attempts += 1;
      if (params.delivered) {
        event.state = "delivered";
        event.deliveredAt = io.now();
        event.lastDeliveredGeneration = event.claim.generation;
        if (event.kind === "question" && !event.response) {
          event.response = { state: "open", answeredAt: null, answeredByGeneration: null };
        }
        event.lastError = null;
      } else {
        // Keep it visible and retryable. A crash between send and finalize can
        // duplicate an external delivery; we never claim exactly-once.
        event.state = "pending";
        event.lastError = optionalText(params.error, "event delivery error") ?? "delivery failed";
      }
      event.claim = null;
      return { result: event };
    },
    { io: params.io, requireExisting: true },
  );
}

export function recordRuntimeError(params: {
  coordinationDir: string;
  implementationId: string;
  generation: number;
  sessionFile: string;
  runtimeId: string;
  phase: string;
  message: string;
  io?: CoordinationIo;
}): ImplementationState {
  return mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      // Exact identity only: an absent/empty caller runtime is not authority,
      // and there is no fallback to the registry's own copy (that would let a
      // different process assert error evidence).
      if (
        !params.runtimeId ||
        !state.owner ||
        state.owner.generation !== params.generation ||
        resolve(state.owner.sessionFile) !== resolve(params.sessionFile) ||
        state.owner.runtimeId !== params.runtimeId
      ) {
        // Foreign/stale runtime errors are never allowed to mutate the current
        // registry. The supervisor monitor surfaces read failures separately.
        throw new CoordinationError(
          "forbidden",
          "Runtime error evidence does not match the exact durable owner; no mutation was made.",
          { recoverable: false },
        );
      }
      state.runtimeError = {
        generation: params.generation,
        sessionFile: params.sessionFile,
        runtimeId: params.runtimeId,
        phase: optionalText(params.phase, "runtime error phase") ?? "unknown",
        message: optionalText(params.message, "runtime error message", 4_000) ?? "unknown",
        at: state.updatedAt,
      };
      return { result: state };
    },
    { io: params.io, requireExisting: true },
  );
}

export function clearRuntimeError(params: {
  coordinationDir: string;
  implementationId: string;
  generation: number;
  sessionFile: string;
  runtimeId: string;
  io?: CoordinationIo;
}): ImplementationState {
  return mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      if (
        !params.runtimeId ||
        !state.owner ||
        state.owner.generation !== params.generation ||
        resolve(state.owner.sessionFile) !== resolve(params.sessionFile) ||
        state.owner.runtimeId !== params.runtimeId
      ) {
        throw new CoordinationError(
          "forbidden",
          "Runtime error clearing does not match the exact durable owner; no mutation was made.",
          { recoverable: false },
        );
      }
      if (!state.runtimeError) return { result: state, persist: false };
      state.runtimeError = null;
      return { result: state };
    },
    { io: params.io, requireExisting: true },
  );
}

/** Explicit supervisor replacement for a crashed/exited owner. Reserves a new
 * generation from the high-water and synthesizes a recovery handover with the
 * old owner's saved loadout/task; the old owner is never resurrected. */
export function beginOwnerReplacement(params: {
  coordinationDir: string;
  implementationId: string;
  supervisorSessionId: string;
  supervisorSessionFile: string | null;
  reason: string;
  io?: CoordinationIo;
}): ImplementationState {
  const io = params.io ?? nodeCoordinationIo;
  return mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      if (state.supervisorSessionId !== params.supervisorSessionId) {
        throw new CoordinationError("forbidden", "Replacement is not authorized for this supervisor session.", {
          recoverable: false,
        });
      }
      if (
        params.supervisorSessionFile &&
        state.supervisorSessionFile &&
        resolve(params.supervisorSessionFile) !== resolve(state.supervisorSessionFile)
      ) {
        throw new CoordinationError("forbidden", "Replacement supervisor session file mismatch.", {
          recoverable: false,
        });
      }
      assertExecutionRunning(state, "Replacing an owner");
      // A pending cleanup on the terminal adopted journal is the only evidence of
      // that intent; replacement must not replace the journal out from under it.
      assertNoPendingPaneCleanup(state);
      // A terminal journal (adopted/cancelled/failed) is history, not pending
      // ownership. Only a genuinely pending journal blocks replacement.
      if (state.handover && !isTerminalHandoverPhase(state.handover.phase)) {
        throw new CoordinationError("conflict", "A handover is already pending; finish or abandon it first.");
      }
      if (!state.owner || state.owner.status !== "exited") {
        throw new CoordinationError(
          "not-ready",
          `Owner replacement requires a confirmed exited owner (current: ${state.owner?.status ?? "none"}). ` +
            `Use subagent_handover for a live owner.`,
        );
      }
      const now = io.now();
      // Preserve the real exited provenance: cancellation restores this exact
      // lease, and commit never needs a fabricated acknowledgement.
      const fromOwner: OwnerLease = { ...state.owner, ready: null, adoption: null };
      const toGeneration = Math.max(fromOwnerSafe(state), state.generationHighWater) + 1;
      const id = `recover-${now.toString(36)}-${randomUUID().slice(0, 8)}`;
      state.generationHighWater = toGeneration;
      if (state.handover) {
        state.handoverHistory.push({
          id: state.handover.id,
          phase: state.handover.phase,
          fromGeneration: state.handover.fromGeneration,
          toGeneration: state.handover.toGeneration,
          requestedAt: state.handover.requestedAt,
          updatedAt: state.handover.updatedAt,
        });
      }
      state.owner = { ...fromOwner, status: "paused" };
      state.handover = {
        id,
        phase: "prepared",
        origin: "owner-recovery",
        reason: optionalText(params.reason, "replacement reason") ?? "owner replacement",
        fromGeneration: fromOwner.generation,
        toGeneration,
        requestedAt: now,
        updatedAt: now,
        checkpointPath: null,
        fromOwner,
        toOwner: null,
        readyAck: null,
        adoptionAck: null,
        error: null,
      };
      state.runtimeError = null;
      return { result: state };
    },
    { io: params.io, requireExisting: true },
  );
}

export function markHandoverLaunchState(params: {
  coordinationDir: string;
  implementationId: string;
  handoverId: string;
  generation: number;
  state: "sending" | "sent" | "uncertain";
  error?: string;
  io?: CoordinationIo;
}): ImplementationState {
  return mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      const handover = state.handover;
      if (!handover || handover.id !== params.handoverId || !handover.toOwner) {
        throw new CoordinationError("not-found", "Committed fresh owner is missing for launch state update.");
      }
      if (handover.toOwner.generation !== params.generation) {
        throw new CoordinationError("stale-generation", "Launch state generation does not match the committed owner.");
      }
      const current = handover.toOwner.launchState ?? "sent";
      if (params.state === "sending") {
        // Atomic send gate: once stop intent is durable, no fresh-owner command
        // is sent. A send that already crossed stays recorded as sending/sent
        // and is never blindly replayed.
        assertExecutionRunning(state, "Sending a fresh-owner launch");
      }
      if (params.state === "sending" && current !== "pending" && current !== "sending") {
        throw new CoordinationError(
          "conflict",
          `Fresh-owner launch is already "${current}"; refusing another send attempt.`,
        );
      }
      if (params.state === "sent" && current !== "sending") {
        throw new CoordinationError("conflict", `Cannot mark launch sent from state "${current}".`);
      }
      if (params.state === "uncertain" && current !== "sending") {
        throw new CoordinationError("conflict", `Cannot mark launch uncertain from state "${current}".`);
      }
      handover.toOwner = { ...handover.toOwner, launchState: params.state };
      if (state.owner && state.owner.generation === params.generation) {
        state.owner = { ...state.owner, launchState: params.state };
      }
      handover.updatedAt = state.updatedAt;
      if (params.error) handover.error = optionalText(params.error, "launch error");
      return { result: state };
    },
    { io: params.io, requireExisting: true },
  );
}

/** Atomically claim the single safe retry window (never-attempted launch). */
export function claimFreshOwnerRetry(params: {
  coordinationDir: string;
  implementationId: string;
  handoverId: string;
  generation: number;
  io?: CoordinationIo;
}): { owner: OwnerLease; state: ImplementationState } | null {
  return mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      const handover = state.handover;
      if (!handover || handover.id !== params.handoverId || handover.phase !== "committed" || !handover.toOwner) {
        return { result: null, persist: false };
      }
      if (handover.toOwner.generation !== params.generation) return { result: null, persist: false };
      if ((handover.toOwner.launchState ?? "sent") !== "pending") return { result: null, persist: false };
      handover.toOwner = { ...handover.toOwner, launchState: "sending" };
      if (state.owner && state.owner.generation === params.generation) {
        state.owner = { ...state.owner, launchState: "sending" };
      }
      handover.updatedAt = state.updatedAt;
      return { result: { owner: handover.toOwner, state } };
    },
    { io: params.io, requireExisting: true },
  );
}

/** Record that the current owner successfully replied to a worker, closing the
 * latest open question(s) for that run. Called only after the steer was sent. */
export function markQuestionAnswered(params: {
  coordinationDir: string;
  implementationId: string;
  generation: number;
  workerId: string;
  runId?: string | null;
  io?: CoordinationIo;
}): PendingEvent[] {
  const io = params.io ?? nodeCoordinationIo;
  return mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      assertOwnerGeneration(state, params.generation, "markQuestionAnswered");
      const open = state.events
        .filter(
          (event) =>
            event.kind === "question" &&
            event.workerId === params.workerId &&
            event.response?.state === "open" &&
            (!params.runId || !event.runId || event.runId === params.runId),
        )
        .sort((a, b) => a.createdAt - b.createdAt);
      if (open.length === 0) return { result: [], persist: false };
      for (const event of open) {
        event.response = {
          state: "answered",
          answeredAt: io.now(),
          answeredByGeneration: params.generation,
        };
        event.lastError = null;
      }
      return { result: open };
    },
    { io: params.io, requireExisting: true },
  );
}

/**
 * The reply was sent but the durable answer record could not be written. Keep
 * the question visible as uncertain instead of replaying it blindly on adoption.
 */
export function markQuestionAnswerUncertain(params: {
  coordinationDir: string;
  implementationId: string;
  generation: number;
  workerId: string;
  runId?: string | null;
  reason: string;
  io?: CoordinationIo;
}): PendingEvent[] {
  const io = params.io ?? nodeCoordinationIo;
  return mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      const open = state.events
        .filter(
          (event) =>
            event.kind === "question" &&
            event.workerId === params.workerId &&
            event.response?.state === "open" &&
            (!params.runId || !event.runId || event.runId === params.runId),
        )
        .sort((a, b) => a.createdAt - b.createdAt);
      for (const event of open) {
        event.state = "uncertain";
        event.claim = null;
        event.attempts += 1;
        event.lastError = optionalText(params.reason, "answer uncertainty reason") ?? "answer outcome unknown";
        event.lastDeliveredGeneration = event.lastDeliveredGeneration ?? params.generation;
      }
      return { result: open, persist: open.length > 0 };
    },
    { io: params.io, requireExisting: true },
  );
}

export function markEventUncertain(params: {
  coordinationDir: string;
  implementationId: string;
  eventId: string;
  reason: string;
  io?: CoordinationIo;
}): PendingEvent {
  const io = params.io ?? nodeCoordinationIo;
  return mutateImplementation(
    params.coordinationDir,
    params.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${params.implementationId}".`);
      const event = state.events.find((candidate) => candidate.id === params.eventId);
      if (!event) throw new CoordinationError("not-found", `Unknown event "${params.eventId}".`);
      event.state = "uncertain";
      event.claim = null;
      event.attempts += 1;
      event.lastError = optionalText(params.reason, "uncertainty reason") ?? "delivery outcome unknown";
      event.deliveredAt = event.deliveredAt ?? io.now();
      return { result: event };
    },
    { io: params.io, requireExisting: true },
  );
}

export function pendingDeliverableEvents(state: ImplementationState): PendingEvent[] {
  return state.events
    .filter((event) => event.state === "pending")
    .sort((a, b) => a.createdAt - b.createdAt);
}

export function isEventKnown(state: ImplementationState, eventId: string): boolean {
  return state.events.some((event) => event.id === eventId);
}

export function isEventDelivered(state: ImplementationState, eventId: string): boolean {
  return state.events.some((event) => event.id === eventId && event.state === "delivered");
}

// ── Recovery of damaged persistence ─────────────────────────────────────────

function assertRecoverySupervisor(
  state: ImplementationState,
  expectedSupervisorSessionId: string | undefined,
  expectedSupervisorSessionFile: string | undefined,
): void {
  if (expectedSupervisorSessionId === undefined) return;
  if (state.supervisorSessionId !== expectedSupervisorSessionId) {
    throw new CoordinationError(
      "forbidden",
      "Recovery authority does not match the durable supervisor session; no recovery mutation was made.",
      { recoverable: false },
    );
  }
  if (
    expectedSupervisorSessionFile &&
    state.supervisorSessionFile &&
    resolve(state.supervisorSessionFile) !== resolve(expectedSupervisorSessionFile)
  ) {
    throw new CoordinationError(
      "forbidden",
      "Recovery authority session file does not match the durable supervisor lineage; no recovery mutation was made.",
      { recoverable: false },
    );
  }
}

export function clearStaleLock(params: {
  coordinationDir: string;
  implementationId: string;
  confirm: boolean;
  /** When supplied (registered supervisor tool), validate before any removal. */
  expectedSupervisorSessionId?: string;
  expectedSupervisorSessionFile?: string | null;
  io?: CoordinationIo;
}): void {
  if (!params.confirm) {
    throw new CoordinationError("forbidden", "Clearing a stale lock requires confirm=true.", { recoverable: false });
  }
  const io = params.io ?? nodeCoordinationIo;
  const paths = coordinationPaths(params.coordinationDir, params.implementationId);
  const held = readLock(paths, io);
  if (!held) return;
  const age = Math.max(0, io.now() - held.at);
  const dead = held.pid > 0 && !io.isProcessAlive(held.pid);
  if (!dead && age <= LOCK_STALE_MS) {
    throw new CoordinationError("busy", "Lock is not stale; refusing to clear a live lock.");
  }

  if (params.expectedSupervisorSessionId !== undefined) {
    // Authority must come from a trustworthy registry or its known-good backup
    // BEFORE any filesystem mutation. If neither validates, fail closed.
    let authority: ImplementationState | null = null;
    try {
      authority = readStateRaw(paths, io);
    } catch {}
    if (!authority) {
      const backupRaw = io.readFile(paths.backupPath);
      if (backupRaw != null) {
        try {
          authority = validateState(JSON.parse(backupRaw));
        } catch {}
      }
    }
    if (!authority) {
      throw new CoordinationError(
        "forbidden",
        "No trustworthy registry or backup can prove this session is the supervisor; refusing to clear the lock. Manual operator reconciliation is required.",
        { recoverable: false },
      );
    }
    assertRecoverySupervisor(
      authority,
      params.expectedSupervisorSessionId,
      params.expectedSupervisorSessionFile ?? undefined,
    );
  }
  io.remove(paths.lockPath);
}

export function restoreBackup(params: {
  coordinationDir: string;
  implementationId: string;
  confirm: boolean;
  /** When supplied (registered supervisor tool), validate BEFORE any mutation. */
  expectedSupervisorSessionId?: string;
  expectedSupervisorSessionFile?: string | null;
  io?: CoordinationIo;
}): ImplementationState {
  if (!params.confirm) {
    throw new CoordinationError("forbidden", "Restoring a backup requires confirm=true.", { recoverable: false });
  }
  const io = params.io ?? nodeCoordinationIo;
  const paths = coordinationPaths(params.coordinationDir, params.implementationId);
  const lock = acquireLock(paths, io);
  try {
    const raw = io.readFile(paths.backupPath);
    if (raw == null) {
      throw new CoordinationError(
        "corrupt",
        `No backup registry exists for "${params.implementationId}"; ownership cannot be reconstructed.`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw corrupt("backup JSON is unreadable");
    }
    const restored = validateState(parsed);
    if (restored.implementationId !== params.implementationId) {
      throw corrupt("backup belongs to a different implementation");
    }
    assertRecoverySupervisor(
      restored,
      params.expectedSupervisorSessionId,
      params.expectedSupervisorSessionFile ?? undefined,
    );
    // A backup predating a durable stop must never resurrect execution
    // authority. Preserve the newer stop evidence verbatim; this is recovery
    // bookkeeping, not a restart authorization. When unrelated fields make the
    // current registry unreadable, execution authority is validated on its own
    // so a valid stop is not silently replaced by the older backup's running
    // record.
    let superseded: ImplementationState | null = null;
    let currentExecution: ExecutionRecord | null = null;
    let currentShutdown: ShutdownAccountingRecord | null = null;
    let currentVerification: VerificationLedger | null = null;
    let currentRevision = 0;
    try {
      superseded = readStateRaw(paths, io);
      currentExecution = superseded?.execution ?? null;
      currentShutdown = superseded?.shutdown ?? null;
      currentVerification = superseded?.verification ?? null;
      currentRevision = superseded?.revision ?? 0;
    } catch {
      // The current registry is unreadable or unrelatedly corrupt. Fail closed
      // unless its execution authority can be validated independently: an
      // older backup must never replace unproven authority with "running".
      const evidence = readCurrentExecutionEvidence(io.readFile(paths.statePath));
      if (evidence.kind === "unproven") {
        throw new CoordinationError(
          "corrupt",
          `Refusing to restore backup for "${params.implementationId}": the current registry could not be validated (${evidence.reason}). ` +
            `Restoring here would replace unproven execution authority with an older record. No mutation was made.`,
          {
            recoverable: false,
            hint:
              "Inspect state.json and state.json.bak. If the damage holds no required stop/shutdown evidence, deliberately archive it yourself (move or rename state.json) and re-run restore-backup; no evidence is archived or removed automatically.",
          },
        );
      }
      if (evidence.kind === "valid") {
        currentExecution = evidence.execution;
        currentShutdown = evidence.shutdown;
        currentVerification = evidence.verification;
        currentRevision = Math.max(currentRevision, evidence.revision);
      }
    }
    const supersededFenced =
      currentExecution?.state === "stop_requested" || currentExecution?.state === "stopped";
    // The current registry is newer than the backup it rotates into, so its
    // fenced execution record (including newer shutdown evidence) is the more
    // authoritative one. A running current record never lifts a stopped backup.
    const preservedStop = supersededFenced;
    if (preservedStop) {
      restored.execution = currentExecution!;
      // Worker accounting is stop evidence too; never replace it with an older
      // backup that predates the stop. It is then reconciled against the
      // restored inventory: newly visible running workers remain unresolved.
      restored.shutdown = currentShutdown;
    }
    // Candidate evidence is append-only history too: the newer registry's
    // ledger wins over an older backup's, so recovery never silently erases
    // records that described a candidate.
    if (
      currentVerification &&
      (!restored.verification ||
        currentVerification.updatedAt >= restored.verification.updatedAt ||
        currentVerification.nextSequence > restored.verification.nextSequence)
    ) {
      restored.verification = currentVerification;
    }
    // Restart history is append-only history too. When the current registry is
    // running (for example after an authorized restart), restoring an older
    // backup must carry its newer authorizations forward instead of dropping
    // them with the backup's execution record. Union by id keeps every entry.
    restored.execution = {
      ...restored.execution,
      history: mergeExecutionHistory(restored.execution.history, currentExecution?.history ?? []),
    };
    // Freshness is monotonic on ANY restore, not only when stop evidence is
    // preserved. Restoring an older backup must not reuse an already-published
    // registry revision (or lose a higher independently valid revision beside
    // unrelated corruption).
    restored.revision = Math.max(restored.revision ?? 0, currentRevision);
    const now = io.now();
    if (io.exists(paths.statePath)) {
      io.ensureDir(paths.corruptDir);
      io.writeAtomic(join(paths.corruptDir, `state-${now}.json`), io.readFile(paths.statePath) ?? "");
    }
    refreshShutdownAccounting(restored, now);
    restored.lastError = {
      code: "restored-backup",
      message: preservedStop
        ? "Registry restored from state.json.bak by explicit supervisor recovery; the newer durable stop intent was preserved (recovery does not authorize restart)."
        : "Registry restored from state.json.bak by explicit supervisor recovery.",
      at: now,
    };
    // The backup must remain the last known-good registry, not the corrupt
    // state we just moved aside; a second recovery must still work.
    io.writeAtomic(paths.backupPath, raw);
    // Validate the exact restored replacement before writing. This prevents
    // recovery from publishing shutdown accounting built from a malformed
    // worker identity that the older (pre-amendment) validator tolerated.
    const validated = validateState(restored);
    writeState(paths, io, validated, { skipBackup: true });
    refreshShutdownProjectionAfterMutation(validated, io);
    return validated;
  } finally {
    lock.release();
  }
}
