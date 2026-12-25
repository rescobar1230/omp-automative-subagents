/**
 * D5 (#27): owner exit diagnostics from the supervisor's lifecycle events
 * (plan §4.5, brief item 13) and milestone/acceptance reporting. Ports pi
 * `test/phase3-handover.test.mjs` 9359–10170 and 5534–6386.
 *
 * Seam (user-confirmed, waves 2–4): the `tests/omp/harness.ts` fake host,
 * `emitLifecycle` to the direct parent, `fire`, and `instance: 2` as a
 * reloaded module. Preconditions come through `src/core`; reporting is
 * asserted through core reads (`projectStatus`, `buildContinuation`,
 * `continuationStatusText`, the verification ledger), never through other
 * slices' `status` / `record` actions.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { getSubagentActivityFile, writeSubagentActivityFile } from "../../src/core/activity.ts";
import {
  beginHandover,
  beginOwnerReplacement,
  canDispatch,
  commitHandover,
  coordinationPaths,
  establishImplementation,
  failHandover,
  markOwnerExited,
  mutateImplementation,
  nodeCoordinationIo,
  ownerFromInput,
  readImplementation,
  recordReadyAck,
  reconcileMandate,
  recordStopShutdown,
  registerWorker,
  requestStop,
  setMandateBaseline,
  type ImplementationState,
  type OwnerLease,
} from "../../src/core/coordination.ts";
import { projectStatus, type ImplementationStatus, type MilestonesProjection } from "../../src/core/projection.ts";
import {
  appendVerificationRecord,
  captureCandidate,
  persistCandidateSnapshot,
  VerificationInputError,
  type ReviewKind,
  type ReviewResult,
  type VerificationClassification,
  type VerificationKind,
  type VerificationRecord,
  type VerificationRecordInput,
  type VerificationResult,
} from "../../src/core/verification.ts";
import { buildContinuation, continuationStatusText, type ContinuationView } from "../../src/omp/actions/continuation.ts";
import { SUBAGENT_LIFECYCLE_CHANNEL, type SubagentLifecycleEvent } from "../../src/omp/host.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";

const IMPL = "impl-1";
const OWNER_AGENT = "mp-orchestrator";

// ── Fixtures ────────────────────────────────────────────────────────────────

let harnesses: Harness[] = [];
afterEach(() => {
  for (const h of harnesses) h.dispose();
  harnesses = [];
});

/** Invariant 2 lease; `activityFile` is where P2 writes the owner's telemetry. */
function lease(session: FakeSession, generation: number): OwnerLease {
  return ownerFromInput(
    {
      generation,
      name: session.agentName,
      agent: OWNER_AGENT,
      runtimeId: session.agentId,
      surface: session.agentId,
      sessionFile: session.sessionFile,
      sessionId: session.sessionId,
      activityFile: getSubagentActivityFile(dirname(session.sessionFile), session.agentId),
      contextStateFile: null,
      task: "own the implementation",
      loadout: null,
      ownerIdentity: { agentId: session.agentId, sessionFile: session.sessionFile, runtimeId: `rt-${session.agentId}` },
    },
    Date.now(),
  );
}

interface Fixture {
  h: Harness;
  supervisor: FakeSession;
  owner: FakeSession;
}

/** pi `liveOwnerFixture`: one managed implementation with a live generation-1 owner. */
async function liveOwner(): Promise<Fixture> {
  const h = await createHarness();
  harnesses.push(h);
  const supervisor = await h.addSession({ id: "main", kind: "main" });
  const owner = await h.addSession({ id: "Orch", kind: "sub", parent: supervisor, agentName: OWNER_AGENT });
  establishImplementation({
    coordinationDir: h.coordinationDir,
    implementationId: IMPL,
    supervisorSessionId: supervisor.sessionId,
    supervisorSessionFile: supervisor.sessionFile,
    owner: lease(owner, 1),
  });
  assert.equal(read(h).owner?.status, "active");
  return { h, supervisor, owner };
}

function read(h: Harness): ImplementationState {
  const state = readImplementation(h.coordinationDir, IMPL);
  assert.ok(state);
  return state;
}

/** The owner's telemetry snapshot, as P2's recorder would leave it mid-tool. */
function writeOwnerActivity(owner: FakeSession, toolName: string) {
  const now = Date.now();
  writeSubagentActivityFile(getSubagentActivityFile(dirname(owner.sessionFile), owner.agentId), {
    version: 1,
    runningChildId: owner.agentId,
    createdAt: now,
    updatedAt: now,
    sequence: 7,
    latestEvent: "tool_execution_start",
    phase: "active",
    agentActive: true,
    turnActive: true,
    providerActive: false,
    toolActive: true,
    toolName,
  });
}

async function lifecycle(h: Harness, child: FakeSession, status: "started" | "completed" | "failed" | "aborted") {
  h.emitLifecycle(child, status);
  await setImmediate();
}

type Report = ImplementationStatus & { continuation: ContinuationView };

/**
 * The facts the supervisor's `status` would report, read through core: the
 * status projection, the continuation view (ledger plus milestones), and the
 * continuation text. `status` itself belongs to another slice and is not
 * called here (decisions.md, 2026-11-26 triage, item 5).
 */
function report(h: Harness, params: { worktree?: string } = {}): { details: Report; text: string } {
  const state = read(h);
  const continuation = buildContinuation(state, params.worktree ?? null);
  return { details: { ...projectStatus(state), continuation }, text: continuationStatusText(continuation) };
}

function ownerDispatch(state: ImplementationState) {
  return canDispatch(state, state.owner!.generation, "bash", {
    sessionFile: state.owner!.sessionFile,
    runtimeId: state.owner!.runtimeId,
  });
}

// ── Owner exit diagnostics (pi #10, hand 9359–10170) ────────────────────────

describe("owner exit diagnostics from the supervisor's lifecycle events (#10)", () => {
  for (const exitStatus of ["failed", "aborted"] as const) {
    test(`records the owner's lifecycle ${exitStatus} as lifecycle-${exitStatus} with no fabricated exit code`, async () => {
      const f = await liveOwner();
      await lifecycle(f.h, f.owner, exitStatus);

      const exited = read(f.h);
      assert.equal(exited.owner?.status, "exited");
      const diagnostics = exited.owner?.exitDiagnostics;
      assert.ok(diagnostics);
      assert.equal(diagnostics.source, "lifecycle");
      assert.deepEqual(diagnostics.observedBy, ["lifecycle"]);
      assert.equal(diagnostics.reason, `lifecycle-${exitStatus}`);
      assert.equal(diagnostics.exitCode, null, "a lifecycle status is not a shell exit code");
      assert.equal(diagnostics.signal, null);
      assert.equal(diagnostics.lifecycleState, "active");
    });
  }

  test("never treats lifecycle completed as exit evidence: it ends one run and the owner parks, revivable", async () => {
    const f = await liveOwner();
    const before = read(f.h).revision;
    await lifecycle(f.h, f.owner, "started");
    await lifecycle(f.h, f.owner, "completed");
    // A revival by `write agent://` re-emits started and completes again.
    await lifecycle(f.h, f.owner, "started");
    await lifecycle(f.h, f.owner, "completed");

    const state = read(f.h);
    assert.equal(state.owner?.status, "active", "a parked owner is still alive");
    assert.equal(state.owner?.exitDiagnostics, undefined);
    assert.equal(state.revision, before, "no registry write");
    assert.equal(ownerDispatch(state).allowed, true, "the parked owner keeps its authority");
  });

  test("reports the exit, reason and activity tool in status and keeps them across a supervisor reload and replacement", async () => {
    const f = await liveOwner();
    writeOwnerActivity(f.owner, "bash");
    await lifecycle(f.h, f.owner, "started");
    assert.equal(read(f.h).owner?.status, "active", "started is not an exit");
    await lifecycle(f.h, f.owner, "failed");

    const exited = read(f.h);
    assert.equal(exited.owner?.status, "exited");
    const first = report(f.h);
    const diagnostics = first.details.owner?.exitDiagnostics;
    assert.ok(diagnostics, "the status projection carries the recorded exit diagnostics");
    assert.equal(diagnostics.source, "lifecycle");
    assert.equal(diagnostics.reason, "lifecycle-failed");
    assert.equal(diagnostics.lifecycleState, "active");
    assert.equal(diagnostics.exitCode, null, "the exit code is unknown, never fabricated");
    assert.equal(diagnostics.expected, false, "running execution with no prepared handover is unexpected");
    assert.equal(diagnostics.lastTool, "bash", "the owner's telemetry supplies the last tool");
    assert.equal(diagnostics.lastRunId, f.owner.agentId);
    assert.equal(diagnostics.message, null, "the owner's own output is never copied in as exit evidence");
    assert.ok(Number.isFinite(diagnostics.observedAt));
    assert.deepEqual(first.details.continuation.ownership?.exitDiagnostics, diagnostics, "the continuation view agrees");

    // Reporting only: the exited lease authorizes nothing.
    assert.equal(ownerDispatch(exited).allowed, false);
    assert.equal(exited.owner?.generation, 1, "a reported exit never replaces the owner");

    // A reloaded supervisor module reads the same durable diagnostics.
    const reloaded = await f.h.addSession({ id: "main", kind: "main", instance: 2 });
    assert.equal(reloaded.instance, 2);
    const after = report(f.h);
    assert.deepEqual(after.details.owner?.exitDiagnostics, diagnostics);

    // The diagnostics survive the owner moving to bounded history.
    const replacement = beginOwnerReplacement({
      coordinationDir: f.h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: f.supervisor.sessionId,
      supervisorSessionFile: f.supervisor.sessionFile,
      reason: "explicit replacement after the reported exit",
    });
    const fresh = await f.h.addSession({ id: "Orch2", kind: "sub", parent: f.supervisor, agentName: OWNER_AGENT });
    commitHandover({
      coordinationDir: f.h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: f.supervisor.sessionId,
      isSubagentProcess: false,
      handoverId: replacement.handover!.id,
      expectedFromGeneration: 1,
      toOwner: lease(fresh, 2),
    });
    const archived = read(f.h).previousOwners.find((owner) => owner.generation === 1);
    assert.ok(archived, "the exited generation is retained in previousOwners");
    const { reportingOnly, ...durable } = diagnostics;
    assert.equal(reportingOnly, true);
    assert.deepEqual(archived.exitDiagnostics, durable, "history keeps the observed exit evidence");
  });

  test("never treats session_shutdown or agent_end as exit evidence", async () => {
    const f = await liveOwner();
    const before = read(f.h).revision;
    await f.owner.fire("agent_end", {});
    await f.owner.fire("agent_end", { willContinue: true } as never);
    for (const reason of ["quit", "reload", "new", "resume", "fork", "unknown-parking"]) {
      await f.owner.fire("session_shutdown", { reason } as never);
    }
    await f.supervisor.fire("agent_end", {});
    await f.supervisor.fire("session_shutdown", { reason: "quit" } as never);

    const state = read(f.h);
    assert.equal(state.owner?.status, "active", "a parked owner is still alive");
    assert.equal(state.owner?.exitDiagnostics, undefined);
    assert.equal(state.revision, before, "no registry write");
  });

  test("shows every field explicitly as unknown when an exit is recorded without evidence", async () => {
    const f = await liveOwner();
    markOwnerExited({
      coordinationDir: f.h.coordinationDir,
      implementationId: IMPL,
      generation: 1,
      sessionFile: f.owner.sessionFile,
    });

    const exited = read(f.h);
    assert.equal(exited.owner?.status, "exited");
    assert.equal(exited.owner?.exitDiagnostics, undefined, "an evidence-free exit records no invented cause");
    const unknown = report(f.h);
    assert.equal(unknown.details.owner?.status, "exited");
    assert.equal(unknown.details.owner?.exitDiagnostics, null, "every exit field projects as unknown, not a default cause");
    assert.equal(unknown.details.continuation.ownership?.exitDiagnostics, null);
    assert.equal(ownerDispatch(exited).allowed, false);
    assert.equal(exited.owner?.generation, 1);
  });

  test("reports an exit that durable stop intent plus the delivered shutdown message explains as expected", async () => {
    const f = await liveOwner();
    requestStop({
      coordinationDir: f.h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: f.supervisor.sessionId,
      supervisorSessionFile: f.supervisor.sessionFile,
      isSubagentProcess: false,
      reason: "operator stop",
    });
    for (const state of ["sending", "delivered"] as const) {
      recordStopShutdown({
        coordinationDir: f.h.coordinationDir,
        implementationId: IMPL,
        state,
        targetSessionFile: f.owner.sessionFile,
      });
    }
    await lifecycle(f.h, f.owner, "aborted");

    const exited = read(f.h);
    assert.equal(exited.owner?.status, "exited");
    assert.equal(exited.owner?.exitDiagnostics?.source, "lifecycle");
    assert.equal(exited.owner?.exitDiagnostics?.reason, "lifecycle-aborted");
    assert.equal(exited.owner?.exitDiagnostics?.expected, true);
    assert.equal(report(f.h).details.owner?.exitDiagnostics?.expected, true);
    // Explaining the exit never authorizes anything.
    assert.equal(ownerDispatch(exited).allowed, false);
    assert.equal(exited.owner?.generation, 1);
  });

  test("leaves the expectation unknown when stop intent never reached the owner or a handover is prepared", async () => {
    const stopped = await liveOwner();
    requestStop({
      coordinationDir: stopped.h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: stopped.supervisor.sessionId,
      supervisorSessionFile: stopped.supervisor.sessionFile,
      isSubagentProcess: false,
      reason: "stop without a delivered message",
    });
    await lifecycle(stopped.h, stopped.owner, "aborted");
    assert.equal(read(stopped.h).owner?.exitDiagnostics?.expected, null);
    assert.equal(report(stopped.h).details.owner?.exitDiagnostics?.expected, null, "the expectation stays unknown");

    const prepared = await liveOwner();
    beginHandover({
      coordinationDir: prepared.h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: prepared.supervisor.sessionId,
      isSubagentProcess: false,
      reason: "fresh context",
    });
    await lifecycle(prepared.h, prepared.owner, "aborted");
    const state = read(prepared.h);
    assert.equal(state.owner?.status, "exited");
    assert.equal(state.owner?.exitDiagnostics?.reason, "lifecycle-aborted");
    assert.equal(state.owner?.exitDiagnostics?.expected, null, "a prepared handover does not decide it");
  });

  test("fails closed on a malformed durable diagnostics record instead of reporting a partial exit", async () => {
    const f = await liveOwner();
    const statePath = coordinationPaths(f.h.coordinationDir, IMPL).statePath;
    const tamper = (mutate: (registry: { owner: Record<string, unknown>; updatedAt: number }) => void) => {
      const registry = JSON.parse(readFileSync(statePath, "utf8"));
      mutate(registry);
      writeFileSync(statePath, JSON.stringify(registry, null, 2), "utf8");
    };

    tamper((registry) => {
      registry.owner.exitDiagnostics = "not-an-object";
    });
    assert.throws(() => readImplementation(f.h.coordinationDir, IMPL), { code: "corrupt" });

    // An oversized field is corruption too: bounds are enforced on read.
    tamper((registry) => {
      registry.owner.exitDiagnostics = {
        observedAt: registry.updatedAt,
        source: "lifecycle",
        observedBy: ["lifecycle"],
        lifecycleState: "active",
        exitCode: null,
        signal: null,
        reason: "lifecycle-failed",
        expected: false,
        lastRunId: null,
        lastTool: null,
        message: "x".repeat(20_000),
      };
    });
    assert.throws(() => readImplementation(f.h.coordinationDir, IMPL), { code: "corrupt" });
  });

  test("stamps the observation time from the injected clock instead of the previous durable write", async () => {
    const f = await liveOwner();
    const FIXED_NOW = 1_700_000_000_000;
    assert.ok(read(f.h).updatedAt > FIXED_NOW, "the previous registry write used the real clock");
    markOwnerExited({
      coordinationDir: f.h.coordinationDir,
      implementationId: IMPL,
      generation: 1,
      sessionFile: f.owner.sessionFile,
      diagnostics: { source: "lifecycle", reason: "lifecycle-completed" },
      io: { ...nodeCoordinationIo, now: () => FIXED_NOW },
    });
    assert.equal(read(f.h).owner?.exitDiagnostics?.observedAt, FIXED_NOW);
  });

  test("reads a historical exited owner without diagnostics as unknown and never backfills evidence", async () => {
    const f = await liveOwner();
    const statePath = coordinationPaths(f.h.coordinationDir, IMPL).statePath;
    const registry = JSON.parse(readFileSync(statePath, "utf8"));
    // Exactly what a pre-#10 runtime wrote: exited, an owner-exited lastError, no record.
    registry.owner.status = "exited";
    delete registry.owner.exitDiagnostics;
    registry.lastError = {
      code: "owner-exited",
      message: "Owner generation 1 exited; workers and pending events are preserved.",
      at: registry.updatedAt,
    };
    writeFileSync(statePath, JSON.stringify(registry, null, 2), "utf8");

    const historical = report(f.h);
    assert.equal(historical.details.owner?.status, "exited");
    assert.equal(historical.details.owner?.exitDiagnostics, null, "no invented cause");
    assert.equal(historical.details.continuation.ownership?.exitDiagnostics, null);

    // A later lifecycle observation of the dead lease is not evidence about that exit.
    await lifecycle(f.h, f.owner, "aborted");
    assert.equal(read(f.h).owner?.exitDiagnostics, undefined, "an already-exited owner gains no retroactive diagnostics");
  });

  test("a repeated terminal event for the same exit only adds to unknown fields and never re-times the record", async () => {
    const f = await liveOwner();
    await lifecycle(f.h, f.owner, "failed");
    const first = read(f.h).owner?.exitDiagnostics;
    assert.ok(first);
    assert.equal(first.lastTool, null, "no telemetry was readable at the first observation");

    writeOwnerActivity(f.owner, "edit");
    await lifecycle(f.h, f.owner, "aborted");
    const merged = read(f.h).owner?.exitDiagnostics;
    assert.ok(merged);
    assert.equal(merged.reason, "lifecycle-failed", "a later observer never overwrites the recorded reason");
    assert.equal(merged.source, "lifecycle");
    assert.deepEqual(merged.observedBy, ["lifecycle"]);
    assert.equal(merged.observedAt, first.observedAt);
    assert.equal(merged.expected, first.expected);
    assert.equal(merged.lifecycleState, first.lifecycleState);
    assert.equal(merged.lastTool, "edit", "a still-unknown field may be filled");
  });

  test("ignores terminal events of other children, foreign supervisors, and non-supervisor receivers", async () => {
    const f = await liveOwner();
    const sibling = await f.h.addSession({ id: "Side", kind: "sub", parent: f.supervisor, agentName: OWNER_AGENT });
    await lifecycle(f.h, sibling, "aborted");

    const worker = await f.h.addSession({ id: "Orch.W", kind: "sub", parent: f.owner, agentName: "mp-worker" });
    await lifecycle(f.h, worker, "started");
    await lifecycle(f.h, worker, "failed");

    // A foreign main session (another supervisor) whose child happens to be named like the owner.
    const foreign = await f.h.addSession({ id: "main-foreign", kind: "main" });
    const foreignChild = await f.h.addSession({ id: "Orch", kind: "sub", parent: foreign, agentName: OWNER_AGENT });
    await lifecycle(f.h, foreignChild, "aborted");
    // Even the owner's exact event, delivered to a foreign main session or to
    // a sub session, is not this supervisor's evidence.
    const ownerEvent: SubagentLifecycleEvent = {
      id: f.owner.agentId,
      agent: OWNER_AGENT,
      parentToolCallId: `call-${f.owner.agentId}`,
      detached: false,
      agentSource: "project",
      status: "aborted",
      sessionFile: f.owner.sessionFile,
      index: 0,
    };
    foreign.emit(SUBAGENT_LIFECYCLE_CHANNEL, ownerEvent);
    sibling.emit(SUBAGENT_LIFECYCLE_CHANNEL, ownerEvent);
    await setImmediate();

    const state = read(f.h);
    assert.equal(state.owner?.status, "active");
    assert.equal(state.owner?.exitDiagnostics, undefined);
    assert.equal(state.workers["Orch.W"]?.status, "finished", "worker inventory is unaffected");
  });

  test("a supervisor on a worker-thread module instance records the exit too", async () => {
    const h = await createHarness();
    harnesses.push(h);
    const supervisor = await h.addSession({ id: "main", kind: "main", instance: 2 });
    const owner = await h.addSession({ id: "Orch", kind: "sub", parent: supervisor, agentName: OWNER_AGENT });
    establishImplementation({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: supervisor.sessionId,
      supervisorSessionFile: supervisor.sessionFile,
      owner: lease(owner, 1),
    });
    await lifecycle(h, owner, "aborted");
    assert.equal(read(h).owner?.exitDiagnostics?.reason, "lifecycle-aborted");
  });

  test("a retired owner's late terminal event never marks its successor exited", async () => {
    const f = await liveOwner();
    const prepared = beginHandover({
      coordinationDir: f.h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: f.supervisor.sessionId,
      isSubagentProcess: false,
      reason: "fresh context",
    });
    const handoverId = prepared.handover!.id;
    // Core ready ack, as D1's subagent_ready would record it.
    recordReadyAck({ coordinationDir: f.h.coordinationDir, implementationId: IMPL, generation: 1, handoverId, checkpoint: "cp" });
    const fresh = await f.h.addSession({ id: "Orch2", kind: "sub", parent: f.supervisor, agentName: OWNER_AGENT });
    commitHandover({
      coordinationDir: f.h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: f.supervisor.sessionId,
      isSubagentProcess: false,
      handoverId,
      expectedFromGeneration: 1,
      toOwner: lease(fresh, 2),
    });
    const before = read(f.h).revision;

    await lifecycle(f.h, f.owner, "aborted");
    const state = read(f.h);
    assert.equal(state.owner?.generation, 2);
    assert.equal(state.owner?.status, "pending_adoption");
    assert.equal(state.owner?.exitDiagnostics, undefined);
    assert.equal(state.revision, before, "no registry write");
  });
});

// ── Milestone and acceptance reporting (pi #8, hand 5534–6386) ──────────────

const CONTRACT = "rescobar1230/pi-automative-subagents#8";

function initCandidateWorktree(root: string, name = "candidate-worktree") {
  const worktree = join(root, name);
  mkdirSync(worktree, { recursive: true });
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
  const git = (...args: string[]) => spawnSync("git", ["-C", worktree, ...args], { encoding: "utf8", env });
  assert.equal(git("init", "-q", "-b", "main").status, 0);
  assert.equal(git("config", "user.email", "test@example.com").status, 0);
  assert.equal(git("config", "user.name", "Test").status, 0);
  writeFileSync(join(worktree, "src.txt"), "one\n");
  assert.equal(git("add", ".").status, 0);
  assert.equal(git("commit", "-q", "-m", "candidate").status, 0);
  return worktree;
}

interface Candidate {
  worktree: string;
  identity: string;
}

/** pi `pinCandidate`: the exact identity a status read would pin. */
async function pinCandidate(f: Fixture, existing: string | null = null): Promise<Candidate> {
  const worktree = existing ?? initCandidateWorktree(f.h.root);
  if (!existing) writeFileSync(join(worktree, "src.txt"), "two-dirty\n");
  const identity = report(f.h, { worktree }).details.continuation.verification.currentCandidate?.identity;
  assert.match(identity ?? "", /^sha256:[0-9a-f]{64}$/);
  return { worktree, identity: identity! };
}

interface EvidenceFields {
  kind: VerificationKind;
  classification: VerificationClassification;
  result: VerificationResult;
  reviewKind?: ReviewKind;
  reviewResult?: ReviewResult;
  checkCommand?: string;
  behavioralClaim?: string;
  evidenceRef?: string;
  ownerGeneration?: number;
}

/**
 * A ledger record written through core, as the supervisor's `record` would
 * (a precondition; `record` itself is A3's action).
 */
function recordEvidence(f: Fixture, candidate: Pick<Candidate, "worktree">, fields: EvidenceFields): VerificationRecord {
  const capture = captureCandidate({ worktree: candidate.worktree });
  assert.ok(capture.snapshot.exact && capture.manifest);
  const snapshot = persistCandidateSnapshot({ capture, coordinationDir: f.h.coordinationDir, implementationId: IMPL });
  const state = mutateImplementation(
    f.h.coordinationDir,
    IMPL,
    (current) => {
      assert.ok(current);
      current.verification = appendVerificationRecord(
        current.verification,
        {
          kind: fields.kind,
          contract: { ref: CONTRACT, revision: null },
          candidate: capture.snapshot,
          snapshot,
          checkCommand: fields.checkCommand ?? null,
          classification: fields.classification,
          result: fields.result,
          behavioralClaim: fields.behavioralClaim ?? `${fields.kind} evidence`,
          evidenceRef: fields.evidenceRef ?? `evidence/${fields.kind}`,
          reviewKind: fields.reviewKind ?? null,
          reviewResult: fields.reviewResult ?? null,
          totals: null,
          base: null,
          patchId: null,
          ownerGeneration: fields.ownerGeneration ?? null,
        },
        { now: Date.now, sessionId: f.supervisor.sessionId },
      );
      return current;
    },
    { requireExisting: true },
  );
  const records = state.verification!.records;
  return records[records.length - 1];
}

const recordCheck = (f: Fixture, c: Candidate, overrides: Partial<EvidenceFields> = {}) =>
  recordEvidence(f, c, {
    kind: "check",
    classification: "behavioral-pass",
    result: "passed",
    checkCommand: "node --test",
    ...overrides,
  });
const recordReview = (f: Fixture, c: Candidate, reviewKind: ReviewKind, reviewResult: ReviewResult) =>
  recordEvidence(f, c, {
    kind: "review",
    reviewKind,
    reviewResult,
    classification: reviewResult === "defect" ? "behavioral-red" : "behavioral-pass",
    result: reviewResult === "defect" ? "failed" : "passed",
  });
const recordAcceptance = (f: Fixture, c: Candidate) =>
  recordEvidence(f, c, { kind: "acceptance", classification: "supervisor-acceptance", result: "passed" });
const recordCompletion = (f: Fixture, c: Candidate, ownerGeneration: number) =>
  recordEvidence(f, c, {
    kind: "completion",
    classification: "owner-completion",
    result: "passed",
    ownerGeneration,
    evidenceRef: "history://Orch",
  });

/** Check, both passing reviews and acceptance for one candidate: everything a live owner's ticket needs. */
function recordFullAcceptance(f: Fixture, c: Candidate) {
  recordCheck(f, c);
  recordReview(f, c, "standards", "pass");
  recordReview(f, c, "spec", "pass");
  recordAcceptance(f, c);
}

/** pi `managedWithReconciledOwner`: mandate baseline plus the owner's reconciliation, through core. */
async function reconciledOwner(integrated: string[] = ["candidate-integrated-1"]): Promise<Fixture> {
  const f = await liveOwner();
  const { baseline } = setMandateBaseline({
    coordinationDir: f.h.coordinationDir,
    implementationId: IMPL,
    supervisorSessionId: f.supervisor.sessionId,
    supervisorSessionFile: f.supervisor.sessionFile,
    packet: {
      briefRef: "brief.md#approved-scope",
      frontierRef: "frontier/ticket-8",
      frontierContractIds: ["contract-core"],
      contracts: [{ id: "contract-core", revision: "r1" }],
      decisions: ["decision-use-existing-lifecycle-seam"],
      unresolvedChoices: [],
      integrated,
      candidates: ["candidate-next-1"],
      assignments: [],
      nextActions: ["complete the approved frontier"],
      exclusions: ["no push, main merge, or unrelated ticket work"],
    },
  });
  reconcileMandate({
    coordinationDir: f.h.coordinationDir,
    implementationId: IMPL,
    generation: 1,
    sessionFile: f.owner.sessionFile,
    runtimeId: f.owner.agentId,
    expectedRevision: baseline.revision,
    expectedDigest: baseline.digest,
  });
  return f;
}

function milestones(f: Fixture, params: { worktree?: string } = {}) {
  const { details, text } = report(f.h, params);
  const view: MilestonesProjection = details.continuation.milestones;
  assert.ok(view, "the continuation view includes the derived milestones");
  return { milestones: view, verification: details.continuation.verification, text, details };
}

describe("milestone and acceptance reporting through the continuation view (#8)", () => {
  test("derives milestones from evidence and never infers acceptance from green checks and both reviews", async () => {
    const f = await reconciledOwner();
    const candidate = await pinCandidate(f);
    const { identity } = candidate;
    recordCheck(f, candidate);
    const standards = recordReview(f, candidate, "standards", "pass");
    const spec = recordReview(f, candidate, "spec", "pass");

    const { milestones: m, verification, text: out } = milestones(f);
    assert.equal(verification.candidateBinding, "current");
    assert.equal(verification.checks.passing, true);
    assert.equal(verification.acceptance.status, "missing");
    assert.equal(verification.acceptance.established, false, "the ledger projection never establishes acceptance");

    assert.equal(m.authorized.established, true);
    assert.equal(m.inProgress.established, true);
    assert.equal(m.candidate.established, true);
    assert.equal(m.candidate.candidateIdentity, identity);
    assert.equal(m.checks.established, true);
    assert.equal(m.checks.inconclusive, false);
    assert.equal(m.reviewed.established, true);
    assert.equal(m.reviewed.standards.recordId, standards.id);
    assert.equal(m.reviewed.standards.candidateIdentity, identity);
    assert.equal(m.reviewed.spec.recordId, spec.id);
    assert.equal(m.integrated.established, true);
    assert.deepEqual(m.integrated.refs, ["candidate-integrated-1"]);
    assert.equal(m.integrated.authority, "supervisor-supplied-unverified");
    assert.equal(m.accepted.established, false);
    assert.ok(
      m.accepted.missing.some((entry) => entry.includes("supervisor acceptance record")),
      `acceptance names the missing supervisor acceptance record: ${m.accepted.missing.join(", ")}`,
    );
    assert.equal(m.outcomes.blocked.reported, false);
    assert.equal(m.outcomes.stopped.reported, false);
    assert.equal(m.outcomes.superseded.reported, false);

    assert.match(out, /Milestones \(derived/);
    assert.match(out, /owner lifecycle never sets a milestone/);
    assert.match(out, /authorized: yes/);
    assert.match(out, /in progress: yes/);
    assert.match(out, /checks: yes/);
    assert.match(out, new RegExp(`reviewed: standards yes \\(review ${standards.id} against ${identity}\\)`));
    assert.match(out, new RegExp(`spec yes \\(review ${spec.id} against ${identity}\\)`));
    assert.match(out, /integrated: yes \(supervisor-supplied, unverified:/);
    assert.match(out, /accepted: NOT established/);
    assert.match(out, /supervisor acceptance record/);
    assert.match(out, /Outcomes: blocked: no/);
  });

  test("establishes acceptance only for the exact candidate and drops it when the candidate changes", async () => {
    const f = await reconciledOwner([]);
    const candidate = await pinCandidate(f);
    const { identity, worktree } = candidate;
    const check = recordCheck(f, candidate);
    const standards = recordReview(f, candidate, "standards", "pass");
    recordReview(f, candidate, "spec", "pass");
    const acceptance = recordAcceptance(f, candidate);

    const first = milestones(f);
    assert.equal(first.milestones.integrated.established, false, "acceptance never requires integration");
    assert.equal(first.milestones.reviewed.established, true);
    assert.equal(first.milestones.accepted.established, true);
    assert.deepEqual(first.milestones.accepted.missing, []);
    assert.match(first.text, /accepted: established/);
    assert.equal(first.verification.acceptance.status, "applicable");
    assert.equal(first.verification.acceptance.latestApplicableId, acceptance.id);
    assert.equal(first.verification.acceptance.established, false, "the milestone, not the ledger projection, decides");

    writeFileSync(join(worktree, "src.txt"), "three-after-acceptance\n");
    const stale = milestones(f);
    assert.equal(stale.milestones.candidate.established, true);
    assert.notEqual(stale.milestones.candidate.candidateIdentity, identity);
    assert.equal(stale.milestones.checks.established, false);
    assert.equal(stale.milestones.reviewed.established, false);
    assert.equal(stale.milestones.accepted.established, false);
    assert.ok(stale.milestones.accepted.missing.some((entry) => entry.includes("supervisor acceptance record")));
    assert.equal(stale.milestones.outcomes.superseded.reported, true);
    const kinds = new Set(stale.milestones.outcomes.superseded.records.map((entry) => entry.kind));
    assert.deepEqual([...kinds].sort(), ["acceptance", "check", "review"]);
    assert.equal(
      stale.milestones.outcomes.superseded.records.filter((entry) => entry.candidateIdentity === identity).length,
      4,
      "every superseded record names the older candidate",
    );
    assert.match(stale.text, /superseded: yes/);
    assert.match(stale.text, new RegExp(`check ${check.id}`));
    assert.match(stale.text, new RegExp(`review ${standards.id}`));
    assert.match(stale.text, new RegExp(`acceptance ${acceptance.id}`));
    assert.match(stale.text, /accepted: NOT established/);

    const repaired = await pinCandidate(f, worktree);
    assert.notEqual(repaired.identity, identity);
    recordCheck(f, repaired);
    recordReview(f, repaired, "standards", "pass");
    recordReview(f, repaired, "spec", "pass");
    recordAcceptance(f, repaired);
    const after = milestones(f);
    assert.equal(after.milestones.accepted.established, true);
    assert.match(after.text, /accepted: established/);
    const history = after.verification.records.filter((record) => record.kind === "acceptance");
    assert.equal(history.length, 2, "the older acceptance stays inspectable history");
    assert.equal(history.filter((record) => record.status === "stale").length, 1);
    assert.equal(after.verification.acceptance.applicable, 1);
  });

  test("keeps Standards and Spec separate: one passing review never satisfies the other", async () => {
    const f = await reconciledOwner();
    const candidate = await pinCandidate(f);
    recordCheck(f, candidate);
    recordReview(f, candidate, "standards", "pass");

    const partial = milestones(f);
    assert.equal(partial.verification.reviews.standards.passing, true);
    assert.equal(partial.verification.reviews.spec.status, "missing");
    assert.equal(partial.milestones.reviewed.standards.established, true);
    assert.equal(partial.milestones.reviewed.spec.established, false);
    assert.equal(partial.milestones.reviewed.established, false);
    assert.ok(partial.milestones.accepted.missing.some((entry) => entry.includes("spec review")));
    assert.match(partial.text, /reviewed: standards yes/);
    assert.match(partial.text, /spec no/);

    recordReview(f, candidate, "spec", "pass");
    assert.equal((milestones(f)).milestones.reviewed.established, true);
  });

  test("reports a passing Spec review without Standards as not reviewed", async () => {
    const f = await reconciledOwner();
    const candidate = await pinCandidate(f);
    recordCheck(f, candidate);
    recordReview(f, candidate, "spec", "pass");

    const { milestones: m, text: out } = milestones(f);
    assert.equal(m.reviewed.spec.established, true);
    assert.equal(m.reviewed.standards.established, false);
    assert.equal(m.reviewed.established, false, "one review never satisfies the other");
    assert.ok(m.accepted.missing.some((entry) => entry.includes("standards review")));
    assert.match(out, /reviewed: standards no/);
    assert.match(out, /spec yes/);
    assert.equal(m.accepted.established, false);
  });

  test("reports an applicable defect review as blocking even with an acceptance record and a green suite", async () => {
    const f = await reconciledOwner();
    const candidate = await pinCandidate(f);
    recordCheck(f, candidate);
    recordReview(f, candidate, "standards", "pass");
    recordReview(f, candidate, "spec", "pass");
    recordAcceptance(f, candidate);
    const defect = recordReview(f, candidate, "spec", "defect");

    const { milestones: m, text: out } = milestones(f);
    assert.equal(m.checks.established, true, "the suite really is green");
    assert.equal(m.outcomes.blocked.reported, true);
    assert.equal(m.outcomes.blocked.records.length, 1);
    assert.equal(m.outcomes.blocked.records[0].id, defect.id);
    assert.equal(m.outcomes.blocked.records[0].kind, "review");
    assert.equal(m.reviewed.standards.established, true);
    assert.equal(m.reviewed.spec.established, false);
    assert.equal(m.accepted.established, false);
    assert.match(m.accepted.detail, /blocked/i);
    assert.match(out, /Outcomes: blocked: YES/);
    assert.match(out, /spec defect/);
    assert.ok(out.includes(defect.id), "the blocking record is named in the status text");
    assert.match(out, /accepted: NOT established/);
    assert.match(out, /blocked by/);
  });

  test("reports fixture and infrastructure check results as inconclusive, never as blocking", async () => {
    const f = await reconciledOwner();
    const candidate = await pinCandidate(f);
    const fixture = recordCheck(f, candidate, {
      classification: "fixture-failure",
      result: "failed",
      behavioralClaim: "the fixture teardown failed before the suite could speak",
      evidenceRef: "log/fixture",
    });
    recordReview(f, candidate, "standards", "pass");
    recordReview(f, candidate, "spec", "pass");
    recordAcceptance(f, candidate);

    const { milestones: m, verification, text: out } = milestones(f);
    assert.equal(verification.checks.status, "applicable");
    assert.equal(verification.checks.passing, null, "a fixture failure is neither a pass nor behavioural red");
    assert.equal(verification.blockingEvidence.length, 0);
    assert.equal(m.checks.established, false);
    assert.equal(m.checks.inconclusive, true);
    assert.equal(m.checks.classification, "fixture-failure");
    assert.match(m.checks.detail, /inconclusive/i);
    assert.equal(m.outcomes.blocked.reported, false);
    assert.equal(m.accepted.established, false);
    assert.ok(m.accepted.missing.some((entry) => /inconclusive/i.test(entry)));
    assert.match(out, /checks: inconclusive/);
    assert.match(out, /fixture-failure/);
    assert.match(out, /Outcomes: blocked: no/);
    assert.ok(out.includes(fixture.id));
  });

  test("does not establish reviewed or accepted from worker claims, owner lifecycle, or documentation-only integration", async () => {
    const f = await reconciledOwner(["docs/README.md-only-change"]);
    const candidate = await pinCandidate(f);
    const claim = recordEvidence(f, candidate, {
      kind: "claim",
      classification: "unverified-claim",
      result: "passed",
      behavioralClaim: "the worker says everything passes",
      evidenceRef: "worker-result:w-9",
    });
    assert.equal(claim.kind, "claim");

    // A finished worker is recorded inventory, never a review or acceptance.
    const workerSession = await f.h.addSession({ id: "Orch.done", kind: "sub", parent: f.owner, agentName: "mp-worker" });
    await lifecycle(f.h, workerSession, "started");
    await lifecycle(f.h, workerSession, "completed");
    assert.equal(read(f.h).workers["Orch.done"]?.status, "finished");

    const { milestones: m, verification, text: out, details } = milestones(f);
    assert.equal(m.authorized.established, true);
    assert.equal(m.integrated.established, true);
    assert.deepEqual(m.integrated.refs, ["docs/README.md-only-change"]);
    assert.match(out, /integrated: yes \(supervisor-supplied, unverified: docs\/README\.md-only-change\)/);
    assert.equal(verification.claims.status, "unverified");
    assert.equal(verification.checks.status, "missing", "a claim is not check evidence");
    assert.equal(m.checks.established, false);
    assert.equal(m.reviewed.established, false);
    assert.equal(m.accepted.established, false);
    assert.equal(m.candidate.established, true);
    assert.match(out, /accepted: NOT established/);
    assert.equal(details.continuation.workers.count, 1);

    // An owner exit is reported, never a milestone.
    await lifecycle(f.h, f.owner, "aborted");
    const afterExit = milestones(f);
    assert.equal(afterExit.details.owner?.status, "exited");
    assert.equal(afterExit.milestones.reviewed.established, false);
    assert.equal(afterExit.milestones.accepted.established, false, "an owner exit is not acceptance");
  });

  test("withholds acceptance from an exited owner's candidate until its Complete report is recorded", async () => {
    const f = await reconciledOwner([]);
    const candidate = await pinCandidate(f);
    await lifecycle(f.h, f.owner, "aborted");
    assert.equal(read(f.h).owner?.status, "exited");
    recordFullAcceptance(f, candidate);

    const withheld = milestones(f);
    assert.equal(withheld.milestones.accepted.established, false, "an exited owner without Complete never merges");
    assert.ok(
      withheld.milestones.accepted.missing.some((entry) => /completion record .*owner exited/.test(entry)),
      withheld.milestones.accepted.missing.join(", "),
    );
    assert.match(withheld.text, /accepted: NOT established/);

    const completion = recordCompletion(f, candidate, 1);
    assert.equal(completion.ownerGeneration, 1);
    const after = milestones(f);
    assert.equal(after.verification.completion.status, "applicable");
    assert.equal(after.milestones.accepted.established, true);
    assert.match(after.text, /accepted: established/);
  });

  test("needs the Complete report for the exact candidate: a completion for an older candidate is superseded", async () => {
    const f = await reconciledOwner([]);
    const candidate = await pinCandidate(f);
    recordCompletion(f, candidate, 1);
    await lifecycle(f.h, f.owner, "failed");
    writeFileSync(join(candidate.worktree, "src.txt"), "edited-after-complete\n");
    const edited = await pinCandidate(f, candidate.worktree);
    recordFullAcceptance(f, edited);

    const { milestones: m } = milestones(f);
    assert.equal(m.accepted.established, false);
    assert.ok(m.outcomes.superseded.records.some((entry) => entry.kind === "completion"));
  });

  test("requires the Complete report when an abandoned handover leaves no owner", async () => {
    const f = await reconciledOwner([]);
    const candidate = await pinCandidate(f);
    const prepared = beginHandover({
      coordinationDir: f.h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: f.supervisor.sessionId,
      isSubagentProcess: false,
      reason: "fresh context",
    });
    const handoverId = prepared.handover!.id;
    recordReadyAck({ coordinationDir: f.h.coordinationDir, implementationId: IMPL, generation: 1, handoverId, checkpoint: "cp" });
    const fresh = await f.h.addSession({ id: "Orch2", kind: "sub", parent: f.supervisor, agentName: OWNER_AGENT });
    commitHandover({
      coordinationDir: f.h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: f.supervisor.sessionId,
      isSubagentProcess: false,
      handoverId,
      expectedFromGeneration: 1,
      toOwner: lease(fresh, 2),
    });
    failHandover({
      coordinationDir: f.h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: f.supervisor.sessionId,
      isSubagentProcess: false,
      handoverId,
      reason: "generation 2 launch refused",
      abandon: true,
    });
    assert.equal(read(f.h).owner, null);
    recordFullAcceptance(f, candidate);
    const ownerless = milestones(f);
    assert.equal(ownerless.milestones.accepted.established, false);
    assert.ok(ownerless.milestones.accepted.missing.some((entry) => /owner absent/.test(entry)));

    recordCompletion(f, candidate, 1);
    assert.equal(milestones(f).milestones.accepted.established, true);
  });

  test("validates completion records in the core ledger: owner generation required, no check/review fields", async () => {
    const f = await reconciledOwner();
    const candidate = await pinCandidate(f);
    const capture = captureCandidate({ worktree: candidate.worktree });
    const snapshot = persistCandidateSnapshot({ capture, coordinationDir: f.h.coordinationDir, implementationId: IMPL });
    const completion: VerificationRecordInput = {
      kind: "completion",
      contract: { ref: CONTRACT, revision: null },
      candidate: capture.snapshot,
      snapshot,
      checkCommand: null,
      classification: "owner-completion",
      result: "passed",
      behavioralClaim: "the owner reported Complete",
      evidenceRef: "history://Orch",
      reviewKind: null,
      reviewResult: null,
      totals: null,
      base: null,
      patchId: null,
      ownerGeneration: 1,
    };
    const meta = { now: Date.now, sessionId: f.supervisor.sessionId };
    for (const extra of [
      { ownerGeneration: null },
      { ownerGeneration: 0 },
      { checkCommand: "npm test" },
      { reviewKind: "spec", reviewResult: "pass" },
      { classification: "supervisor-acceptance" },
      { result: "failed" },
    ] as const) {
      assert.throws(
        () => appendVerificationRecord(null, { ...completion, ...extra }, meta),
        VerificationInputError,
        JSON.stringify(extra),
      );
    }
    assert.throws(
      () =>
        appendVerificationRecord(
          null,
          { ...completion, kind: "check", checkCommand: "npm test", ownerGeneration: null },
          meta,
        ),
      VerificationInputError,
      "owner-completion is only valid for kind=completion",
    );
    assert.throws(
      () =>
        appendVerificationRecord(
          null,
          { ...completion, kind: "acceptance", classification: "supervisor-acceptance" },
          meta,
        ),
      VerificationInputError,
      "owner_generation is only valid for kind=completion",
    );
  });

  test("validates acceptance records in the core ledger: no check/review fields, always passed, bound to the exact candidate", async () => {
    const f = await reconciledOwner();
    const candidate = await pinCandidate(f);
    const capture = captureCandidate({ worktree: candidate.worktree });
    assert.equal(capture.snapshot.identity, candidate.identity, "the pinned identity is the captured candidate");
    const snapshot = persistCandidateSnapshot({ capture, coordinationDir: f.h.coordinationDir, implementationId: IMPL });
    const acceptance: VerificationRecordInput = {
      kind: "acceptance",
      contract: { ref: CONTRACT, revision: "t2" },
      candidate: capture.snapshot,
      snapshot,
      checkCommand: null,
      classification: "supervisor-acceptance",
      result: "passed",
      behavioralClaim: "the supervisor accepts this exact candidate",
      evidenceRef: "reports/acceptance-1.md",
      reviewKind: null,
      reviewResult: null,
      totals: null,
      base: null,
      patchId: null,
    };
    const meta = { now: Date.now, sessionId: f.supervisor.sessionId };
    for (const extra of [
      { reviewKind: "spec", reviewResult: "pass" },
      { checkCommand: "npm test" },
      { classification: "behavioral-pass" },
      { result: "failed" },
    ] as const) {
      assert.throws(
        () => appendVerificationRecord(null, { ...acceptance, ...extra }, meta),
        VerificationInputError,
        JSON.stringify(extra),
      );
    }
    assert.throws(
      () => appendVerificationRecord(null, { ...acceptance, kind: "check", checkCommand: "npm test" }, meta),
      VerificationInputError,
      "supervisor-acceptance is only valid for kind=acceptance",
    );
    assert.equal(read(f.h).verification?.records.length ?? 0, 0, "rejected acceptance records write nothing");

    // A post-pin edit is a different candidate: the pinned identity no longer matches.
    writeFileSync(join(candidate.worktree, "post-pin.txt"), "edit after pin\n");
    assert.notEqual(captureCandidate({ worktree: candidate.worktree }).snapshot.identity, candidate.identity);
    rmSync(join(candidate.worktree, "post-pin.txt"));

    const record = recordAcceptance(f, candidate);
    assert.equal(record.kind, "acceptance");
    assert.equal(record.classification, "supervisor-acceptance");
    assert.equal(record.result, "passed");
    assert.equal(record.reviewKind, null);
    assert.equal(record.checkCommand, null);
    assert.equal(record.candidate.identity, candidate.identity);
    assert.equal(record.recordedBySessionId, f.supervisor.sessionId);
    const { verification } = milestones(f);
    assert.equal(verification.acceptance.status, "applicable");
    assert.equal(verification.acceptance.established, false, "the ledger records the claim; it never establishes acceptance");
  });

  test("round-trips an acceptance record through a reloaded supervisor module", async () => {
    const f = await reconciledOwner();
    const candidate = await pinCandidate(f);
    const check = recordCheck(f, candidate);
    recordReview(f, candidate, "standards", "pass");
    recordReview(f, candidate, "spec", "pass");
    const acceptance = recordAcceptance(f, candidate);
    const persisted = read(f.h);
    assert.equal(persisted.version, 7, "the registry schema is unchanged");
    assert.equal(persisted.verification?.version, 1);
    assert.equal(persisted.verification?.records.length, 4);

    const reloaded = await f.h.addSession({ id: "main", kind: "main", instance: 2 });
    assert.equal(reloaded.instance, 2, "a reloaded supervisor module reads the same durable ledger");
    const { milestones: m, verification } = milestones(f);
    assert.equal(verification.acceptance.status, "applicable");
    assert.equal(verification.acceptance.latestApplicableId, acceptance.id);
    assert.equal(verification.checks.latestApplicableId, check.id);
    assert.equal(m.checks.established, true);
    assert.equal(m.accepted.established, true);
  });

  test("does not establish acceptance from an acceptance record alone", async () => {
    const f = await reconciledOwner();
    const candidate = await pinCandidate(f);
    const acceptance = recordAcceptance(f, candidate);

    const { milestones: m, verification, text: out } = milestones(f);
    assert.equal(verification.acceptance.status, "applicable");
    assert.equal(verification.acceptance.latestApplicableId, acceptance.id);
    assert.equal(m.candidate.established, true);
    assert.equal(m.checks.established, false);
    assert.equal(m.reviewed.established, false);
    assert.equal(m.accepted.established, false, "the acceptance record is not self-supporting");
    assert.ok(m.accepted.missing.some((entry) => entry.includes("passing check")));
    assert.ok(m.accepted.missing.some((entry) => entry.includes("standards review")));
    assert.ok(m.accepted.missing.some((entry) => entry.includes("spec review")));
    assert.match(out, /accepted: NOT established/);
    assert.match(out, /missing applicable supervisor acceptance record|missing an applicable passing check/);
    assert.doesNotMatch(out, /Acceptance [^;\n]*PASSING/, "acceptance never renders a passing verdict");
    assert.match(out, /Acceptance recorded/);
  });

  test("reports evidence recorded in another worktree as superseded with a reason", async () => {
    const f = await reconciledOwner();
    const candidateA = await pinCandidate(f);
    const ids = [
      recordCheck(f, candidateA).id,
      recordReview(f, candidateA, "standards", "pass").id,
      recordReview(f, candidateA, "spec", "pass").id,
      recordAcceptance(f, candidateA).id,
    ];

    // A broken snapshot artifact with a reproducing worktree is unverified, not superseded.
    const blobDir = join(f.h.coordinationDir, "implementations", IMPL, "snapshots", "blobs");
    const blobs = readdirSync(blobDir);
    assert.ok(blobs.length > 0);
    rmSync(join(blobDir, blobs[0]));
    const broken = milestones(f);
    assert.equal(broken.verification.checks.status, "unverified");
    assert.equal(broken.milestones.outcomes.superseded.reported, false);
    assert.equal(broken.milestones.accepted.established, false);

    const worktreeB = initCandidateWorktree(f.h.root, "second-worktree");
    writeFileSync(join(worktreeB, "src.txt"), "worktree-b-content\n");
    const { milestones: m, verification, text: out } = milestones(f, { worktree: worktreeB });
    assert.notEqual(verification.currentCandidate?.identity, candidateA.identity);
    assert.equal(m.candidate.established, true);
    assert.equal(m.checks.established, false);
    assert.equal(m.reviewed.established, false);
    assert.equal(m.accepted.established, false);
    assert.equal(m.outcomes.superseded.reported, true);
    assert.deepEqual(
      m.outcomes.superseded.records.map((entry) => entry.kind).sort(),
      ["acceptance", "check", "review", "review"],
    );
    assert.deepEqual([...new Set(m.outcomes.superseded.records.map((entry) => entry.reason))], [
      "different worktree/candidate",
    ]);
    for (const id of ids) assert.ok(m.outcomes.superseded.records.some((entry) => entry.id === id), id);
    assert.match(out, /superseded: yes/);
    assert.match(out, /different worktree\/candidate/);
    assert.match(out, /accepted: NOT established/);
  });

  test("reports the exact stop state and does not claim stopped while a stop is only requested", async () => {
    const stopRequest = (f: Fixture, reason: string) =>
      requestStop({
        coordinationDir: f.h.coordinationDir,
        implementationId: IMPL,
        supervisorSessionId: f.supervisor.sessionId,
        supervisorSessionFile: f.supervisor.sessionFile,
        isSubagentProcess: false,
        reason,
      }).state;

    const settled = await reconciledOwner();
    assert.equal(stopRequest(settled, "no workers left").execution.state, "stopped");
    const done = milestones(settled);
    assert.equal(done.milestones.outcomes.stopped.executionState, "stopped");
    assert.equal(done.milestones.outcomes.stopped.reported, true);
    assert.equal(done.milestones.inProgress.established, false);
    assert.match(done.text, /stopped: yes — execution stopped/);

    const live = await reconciledOwner();
    const workerSession = await live.h.addSession({ id: "Orch.live", kind: "sub", parent: live.owner, agentName: "mp-worker" });
    registerWorker({
      coordinationDir: live.h.coordinationDir,
      implementationId: IMPL,
      generation: 1,
      worker: {
        workerId: workerSession.agentId,
        runId: `call-${workerSession.agentId}`,
        runtimeId: workerSession.agentId,
        name: "live",
        agent: "mp-worker",
        task: "bounded task",
        surface: null,
        sessionFile: workerSession.sessionFile,
        sessionId: null,
        activityFile: null,
        contextStateFile: null,
        loadout: null,
        status: "running",
        ownerGeneration: 1,
        spawnedByWorkerId: null,
        interactive: null,
        cli: null,
        sentinelFile: null,
        entryCountAtRunStart: null,
        startedAt: Date.now(),
        finishedAt: null,
        lastResultEventId: null,
      },
    });
    assert.equal(stopRequest(live, "live worker still running").execution.state, "stop_requested");
    const requested = milestones(live);
    assert.equal(requested.milestones.outcomes.stopped.executionState, "stop_requested");
    assert.equal(requested.milestones.outcomes.stopped.reported, false, "a requested stop is not a completed stop");
    assert.match(requested.text, /stopped: no — execution stop_requested/);
    assert.match(requested.text, /stop requested, not stopped/);
    assert.equal(requested.milestones.accepted.established, false);
  });
});
