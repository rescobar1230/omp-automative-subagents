/**
 * `subagent_handover` actions `mandate`, `reconcile` and `record` (slice A3).
 * Ports pi `test/phase3-handover.test.mjs` 5154–5534 (candidate-bound
 * verification) and 6487–7961 (mandate reconciliation).
 *
 * Seam: the `tests/omp/harness.ts` fake host. Actions are called through
 * `callTool`; preconditions (owners, workers, handovers, stops) are built with
 * `src/core` APIs and persisted effects are asserted through core reads.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";

import {
  adoptGeneration,
  beginHandover,
  canDispatch,
  commitHandover,
  establishImplementation,
  mutateImplementation,
  ownerFromInput,
  readImplementation,
  recordReadyAck,
  registerWorker,
  requestStop,
  type ImplementationState,
  type MandateBaseline,
  type MandateReconciliation,
  type OwnerLease,
  type WorkerRecord,
} from "../../src/core/coordination.ts";
import { projectContinuation } from "../../src/core/projection.ts";
import {
  applyCandidateSnapshot,
  captureCandidate,
  inspectCandidateSnapshot,
  projectVerification,
  type VerificationProjection,
  type VerificationRecord,
} from "../../src/core/verification.ts";
import {
  buildContinuation,
  continuationStatusText,
  verificationStatusText,
  type ContinuationView,
} from "../../src/omp/actions/continuation.ts";
import type { ToolResult } from "../../src/omp/host.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";

const IMPL = "impl-1";

/** Durable stop through core (A2's `stop` action is not called, §6.2 rule 4). */
function stop(f: Pick<Fixture, "h" | "supervisor">): void {
  requestStop({
    coordinationDir: f.h.coordinationDir,
    implementationId: IMPL,
    supervisorSessionId: f.supervisor.sessionId,
    supervisorSessionFile: f.supervisor.sessionFile,
    isSubagentProcess: false,
    reason: "policy reconsideration",
  });
}

// ── Fixtures ────────────────────────────────────────────────────────────────

/** Invariant 2: runtimeId and surface are the omp agent id. */
function lease(session: FakeSession, generation: number): OwnerLease {
  return ownerFromInput(
    {
      generation,
      name: session.agentName,
      agent: "mp-orchestrator",
      runtimeId: session.agentId,
      surface: session.agentId,
      sessionFile: session.sessionFile,
      sessionId: session.sessionId,
      activityFile: null,
      contextStateFile: null,
      task: "brief",
      loadout: null,
      ownerIdentity: { agentId: session.agentId, sessionFile: session.sessionFile, runtimeId: `rt-${session.agentId}` },
    },
    Date.now(),
  );
}

/** Invariant 3: worker identity from a lifecycle event of `session`. */
function workerRecord(session: FakeSession, generation: number, runId = `call-${session.agentId}`): WorkerRecord {
  return {
    workerId: session.agentId,
    runId,
    runtimeId: session.agentId,
    name: session.agentId.split(".").at(-1) ?? session.agentId,
    agent: session.agentName,
    task: "slice work",
    surface: null,
    sessionFile: session.sessionFile,
    sessionId: null,
    activityFile: null,
    contextStateFile: null,
    loadout: null,
    status: "running",
    ownerGeneration: generation,
    spawnedByWorkerId: null,
    interactive: null,
    cli: null,
    sentinelFile: null,
    entryCountAtRunStart: null,
    startedAt: Date.now(),
    finishedAt: null,
    lastResultEventId: null,
  };
}

interface Fixture {
  h: Harness;
  supervisor: FakeSession;
  owner: FakeSession;
  worker: WorkerRecord;
}

let harnesses: Harness[] = [];
afterEach(() => {
  for (const h of harnesses) h.dispose();
  harnesses = [];
});

async function harness(): Promise<Harness> {
  const h = await createHarness();
  harnesses.push(h);
  return h;
}

/** A managed implementation whose generation-1 owner runs one worker. */
async function managedOwnerWithWorker(): Promise<Fixture & { workerSession: FakeSession }> {
  const h = await harness();
  const supervisor = await h.addSession({ id: "main", kind: "main" });
  const owner = await h.addSession({ id: "Orch", kind: "sub", parent: supervisor, agentName: "mp-orchestrator" });
  establishImplementation({
    coordinationDir: h.coordinationDir,
    implementationId: IMPL,
    supervisorSessionId: supervisor.sessionId,
    supervisorSessionFile: supervisor.sessionFile,
    owner: lease(owner, 1),
  });
  const workerSession = await h.addSession({ id: "Orch.W", kind: "sub", parent: owner, agentName: "mp-worker" });
  const worker = workerRecord(workerSession, 1);
  registerWorker({ coordinationDir: h.coordinationDir, implementationId: IMPL, generation: 1, worker });
  return { h, supervisor, owner, worker, workerSession };
}

/**
 * Prepare → ready → commit through the core: `to` is the committed owner
 * pending adoption. `adopt()` then adopts it, as D2's `subagent_adopt` would.
 */
function commitTo(f: Pick<Fixture, "h" | "supervisor">, from: number, to: FakeSession): () => ImplementationState {
  const dir = f.h.coordinationDir;
  const prepared = beginHandover({
    coordinationDir: dir,
    implementationId: IMPL,
    supervisorSessionId: f.supervisor.sessionId,
    isSubagentProcess: false,
    reason: "fresh context",
  });
  const handoverId = prepared.handover!.id;
  recordReadyAck({ coordinationDir: dir, implementationId: IMPL, generation: from, handoverId, checkpoint: "checkpoint" });
  commitHandover({
    coordinationDir: dir,
    implementationId: IMPL,
    supervisorSessionId: f.supervisor.sessionId,
    isSubagentProcess: false,
    handoverId,
    expectedFromGeneration: from,
    toOwner: lease(to, from + 1),
  });
  return () =>
    adoptGeneration({
      coordinationDir: dir,
      implementationId: IMPL,
      generation: from + 1,
      handoverId,
      sessionFile: to.sessionFile,
      sessionId: to.sessionId,
      surface: to.agentId,
    }).state;
}

/** pi `handoverWithWorker`: committed, not yet adopted; the fresh owner will retain the worker. */
async function committedWithWorker() {
  const base = await managedOwnerWithWorker();
  const fresh = await base.h.addSession({ id: "Orch2", kind: "sub", parent: base.supervisor, agentName: "mp-orchestrator" });
  const adopt = commitTo(base, 1, fresh);
  return { ...base, old: base.owner, fresh, owner: fresh, adopt };
}

/** `committedWithWorker` plus adoption. */
async function adoptedWithWorker() {
  const f = await committedWithWorker();
  f.adopt();
  return f;
}

function mandatePacket(worker: WorkerRecord | null = null, overrides: Record<string, unknown> = {}) {
  return {
    brief_ref: "brief.md#approved-scope",
    frontier_ref: "frontier/ticket-5",
    frontier_contract_ids: ["contract-core"],
    contracts: [{ id: "contract-core", revision: "r1" }],
    decisions: ["decision-use-existing-lifecycle-seam"],
    unresolved_choices: [],
    integrated: ["candidate-integrated-1"],
    candidates: ["candidate-next-1"],
    worker_assignments: worker
      ? [{ worker_id: worker.workerId, assignment: `continue bounded work: ${worker.task}` }]
      : [],
    next_actions: ["complete the approved frontier"],
    exclusions: ["no push, main merge, or unrelated ticket work"],
    ...overrides,
  };
}

function handover(session: FakeSession, action: string, params: Record<string, unknown> = {}): Promise<ToolResult> {
  return session.callTool("subagent_handover", { action, implementation: IMPL, ...params });
}

function text(result: ToolResult): string {
  return result.content[0]?.text ?? "";
}

/** The A3 actions' `details`; which fields are present depends on `status`. */
interface Details {
  status: string;
  error?: string;
  code?: string;
  baseline: MandateBaseline;
  conflicts: string[];
  reconciliation: MandateReconciliation;
  record: VerificationRecord;
  verification: VerificationProjection;
  continuation: ContinuationView;
}

function details(result: ToolResult): Details {
  // Unchecked: each test asserts `status` (or reads `code`) before relying on a field.
  return (result.details ?? {}) as unknown as Details;
}

async function recordMandate(supervisor: FakeSession, packet: Record<string, unknown>) {
  const result = await handover(supervisor, "mandate", { mandate: packet });
  assert.ok(!details(result).error, text(result));
  assert.equal(details(result).status, "mandate-recorded", text(result));
  return details(result);
}

function read(h: Harness): ImplementationState {
  const state = readImplementation(h.coordinationDir, IMPL);
  assert.ok(state);
  return state;
}

/** pi `reconcileOwner`: the exact owner acknowledges the current baseline. */
async function reconcileOwner(owner: FakeSession, state: ImplementationState) {
  const baseline = projectContinuation(state).mandate.baseline;
  assert.ok(baseline, "a baseline must exist before reconciliation");
  const result = await handover(owner, "reconcile", {
    expected_revision: baseline.revision,
    expected_digest: baseline.digest,
  });
  assert.ok(!details(result).error, text(result));
  assert.equal(details(result).status, "reconciled", text(result));
  return details(result);
}

/**
 * The core dispatch gate that B2's `before_subagent_spawn` consults, called
 * with the owner's identity (invariant 2: runtimeId = agent id).
 */
function ownerDispatch(h: Harness, owner: FakeSession) {
  const state = read(h);
  return canDispatch(state, state.owner!.generation, "subagent", {
    sessionFile: owner.sessionFile,
    runtimeId: owner.agentId,
  });
}

// ── Mandate reconciliation (pi #5, hand 6487–7961) ──────────────────────────

describe("managed mandate reconciliation (#5)", () => {
  test("the supervisor records a structured baseline that leaves an adopted fresh owner unreconciled", async () => {
    const f = await adoptedWithWorker();
    const recorded = await recordMandate(f.supervisor, mandatePacket(f.worker));
    assert.equal(recorded.baseline.revision, 1);
    assert.deepEqual(recorded.conflicts, []);
    assert.match(recorded.baseline.digest, /^[0-9a-f]{64}$/);
    const baseline = recorded.continuation.mandate.baseline;
    assert.ok(baseline);
    assert.match(baseline.briefRef, /brief\.md/);
    assert.deepEqual(baseline.frontierContractIds, ["contract-core"]);
    assert.deepEqual(baseline.contracts, [{ id: "contract-core", revision: "r1" }]);
    assert.deepEqual(baseline.decisions, ["decision-use-existing-lifecycle-seam"]);
    assert.deepEqual(baseline.unresolvedChoices, []);
    assert.deepEqual(baseline.nextActions, ["complete the approved frontier"]);
    assert.deepEqual(baseline.exclusions, ["no push, main merge, or unrelated ticket work"]);
    assert.deepEqual(baseline.assignments, [
      { workerId: f.worker.workerId, assignment: `continue bounded work: ${f.worker.task}` },
    ]);
    const gate = recorded.continuation.mandate.gate;
    assert.equal(gate.applies, true);
    assert.equal(gate.status, "unreconciled");
    assert.equal(gate.dispatchAllowed, false);
    assert.equal(recorded.continuation.approval.dispatchAuthorized, false);
    assert.equal(read(f.h).mandate?.baseline?.revision, 1);
  });

  test("the exact fresh owner reconciles the exact baseline, which unlocks dispatch without duplicating retained workers", async () => {
    const f = await adoptedWithWorker();
    const recorded = await recordMandate(f.supervisor, mandatePacket(f.worker));
    const adopted = read(f.h);
    assert.equal(adopted.handover?.phase, "adopted");
    assert.deepEqual(adopted.handover?.adoptionAck?.workerIds, [f.worker.workerId]);
    assert.equal(Object.keys(adopted.workers).length, 1, "adoption must not duplicate the retained worker");

    const blocked = ownerDispatch(f.h, f.fresh);
    assert.equal(blocked.allowed, false);
    assert.match(blocked.reason ?? "", /mandate|reconcil/i);

    const reconciled = await reconcileOwner(f.fresh, adopted);
    assert.equal(reconciled.continuation.mandate.gate.status, "reconciled");
    assert.equal(reconciled.continuation.mandate.gate.dispatchAllowed, true);
    assert.equal(reconciled.continuation.approval.dispatchAuthorized, true);
    assert.equal(reconciled.reconciliation.generation, adopted.owner!.generation);
    assert.equal(reconciled.reconciliation.baselineRevision, recorded.baseline.revision);
    assert.equal(reconciled.reconciliation.runtimeId, f.fresh.agentId, "invariant 2: the agent id is the runtime id");
    assert.equal(ownerDispatch(f.h, f.fresh).allowed, true);
    const after = read(f.h);
    assert.equal(Object.keys(after.workers).length, 1);
    assert.equal(after.workers[f.worker.workerId].runId, f.worker.runId);
  });

  test("authority: only the supervisor records a mandate, and the supervisor cannot reconcile for the owner", async () => {
    const f = await adoptedWithWorker();
    const foreignMain = await f.h.addSession({ id: "main2", kind: "main" });
    for (const caller of [f.fresh, f.workerSession, foreignMain]) {
      const refused = await handover(caller, "mandate", { mandate: mandatePacket(f.worker) });
      assert.equal(details(refused).code, "forbidden", `${caller.agentId}: ${text(refused)}`);
      assert.equal(refused.isError, true);
      // Children get pi's supervisor-only refusal; a foreign main the
      // foreign-session one. Both come from the caller-class gate.
      assert.match(text(refused), caller.ctx.agent.kind === "main" ? /not the supervisor/ : /supervisor-only/);
    }
    assert.equal(read(f.h).mandate, null, "a refused mandate writes nothing");
    const missingPacket = await handover(f.supervisor, "mandate");
    assert.equal(details(missingPacket).code, "invalid");

    const recorded = await recordMandate(f.supervisor, mandatePacket(f.worker));
    const bySupervisor = await handover(f.supervisor, "reconcile", {
      expected_revision: recorded.baseline.revision,
      expected_digest: recorded.baseline.digest,
    });
    assert.equal(details(bySupervisor).code, "forbidden");
    assert.match(text(bySupervisor), /reserved for the exact current managed owner/);
    for (const caller of [f.workerSession, f.old, foreignMain]) {
      const refused = await handover(caller, "reconcile", {
        expected_revision: recorded.baseline.revision,
        expected_digest: recorded.baseline.digest,
      });
      assert.equal(details(refused).code, "forbidden", `${caller.agentId}: ${text(refused)}`);
    }
    assert.equal(read(f.h).mandate?.reconciliation, null);
  });

  test("a missing mandate keeps the adopted owner fenced, and the supervisor can still stop", async () => {
    const f = await adoptedWithWorker();
    const blocked = ownerDispatch(f.h, f.fresh);
    assert.equal(blocked.allowed, false);
    assert.match(blocked.reason ?? "", /no structured mandate baseline|mandate/i);
    const view = buildContinuation(read(f.h));
    assert.equal(view.mandate.baseline, null);
    assert.equal(view.mandate.gate.status, "missing");
    assert.match(view.mandate.gate.reasons.join(" "), /No structured mandate baseline/i);
    assert.equal(view.approval.implemented, false);
    assert.equal(view.approval.dispatchAuthorized, false);
    assert.match(continuationStatusText(view), /Mandate gate: missing/);
    const noBaseline = await handover(f.fresh, "reconcile", { expected_revision: 1, expected_digest: "0".repeat(64) });
    assert.equal(details(noBaseline).code, "not-ready");
    assert.match(text(noBaseline), /No mandate baseline is recorded/);
    stop(f);
    assert.equal(read(f.h).execution.state, "stop_requested");
    assert.equal(read(f.h).mandate, null);
  });

  test("records contradictory packets, explains every conflict, refuses reconciliation, and permits an explicit repair", async () => {
    const f = await committedWithWorker();
    const recorded = await recordMandate(
      f.supervisor,
      mandatePacket(f.worker, {
        brief_ref: "",
        frontier_contract_ids: ["contract-a", "contract-missing"],
        contracts: [
          { id: "contract-a", revision: "r1" },
          { id: "contract-a", revision: "r2" },
        ],
        decisions: ["choice-x"],
        unresolved_choices: ["choice-x"],
        integrated: ["candidate-shared"],
        candidates: ["candidate-shared"],
        worker_assignments: [
          { worker_id: f.worker.workerId, assignment: "first assignment" },
          { worker_id: f.worker.workerId, assignment: "duplicate assignment" },
        ],
        next_actions: [],
      }),
    );
    const conflictText = recorded.conflicts.join("\n");
    assert.match(conflictText, /briefRef.*missing/i);
    assert.match(conflictText, /contract identity "contract-a" is recorded more than once/i);
    assert.match(conflictText, /contract "contract-missing" which is absent/i);
    assert.match(conflictText, /both decided and unresolved/i);
    assert.match(conflictText, /both integrated and an unintegrated candidate/i);
    assert.match(conflictText, /more than one assignment/i);
    assert.match(conflictText, /No next permitted actions/i);

    const adopted = f.adopt();
    assert.equal(adopted.handover?.phase, "adopted");
    assert.equal(adopted.mandate?.reconciliation, null);
    const view = buildContinuation(adopted);
    assert.equal(view.mandate.gate.status, "conflicts");
    assert.equal(view.mandate.gate.dispatchAllowed, false);
    assert.ok(view.mandate.gate.conflicts.length >= 6);
    assert.deepEqual(view.mandate.baseline?.contracts, [
      { id: "contract-a", revision: "r1" },
      { id: "contract-a", revision: "r2" },
    ]);
    assert.match(ownerDispatch(f.h, f.fresh).reason ?? "", /contradictory or incomplete|contract/i);

    const refused = await handover(f.fresh, "reconcile", {
      expected_revision: view.mandate.baseline?.revision,
      expected_digest: view.mandate.baseline?.digest,
    });
    assert.equal(details(refused).code, "conflict");
    assert.match(text(refused), /cannot be reconciled until the supervisor repairs/i);
    assert.equal(read(f.h).mandate?.reconciliation, null);

    // The repair records the previously unresolved choice as a decision: under
    // the carry-forward rule, omitting it would keep it a conflict.
    const repaired = await recordMandate(
      f.supervisor,
      mandatePacket(f.worker, { decisions: ["decision-use-existing-lifecycle-seam", "choice-x"] }),
    );
    assert.equal(repaired.baseline.revision, 2);
    assert.deepEqual(repaired.conflicts, []);
    const reconciled = await reconcileOwner(f.fresh, read(f.h));
    assert.equal(reconciled.continuation.mandate.gate.status, "reconciled");
    assert.equal(ownerDispatch(f.h, f.fresh).allowed, true);
  });

  test("a replaced baseline stales reconciliation, and reconcile refuses owner-supplied scope", async () => {
    const f = await committedWithWorker();
    const first = await recordMandate(f.supervisor, mandatePacket(f.worker));
    const adopted = f.adopt();
    assert.equal((await reconcileOwner(f.fresh, adopted)).continuation.mandate.gate.status, "reconciled");

    const replacement = await recordMandate(
      f.supervisor,
      mandatePacket(f.worker, {
        frontier_ref: "frontier/ticket-5-revised",
        frontier_contract_ids: ["contract-core", "contract-extra"],
        contracts: [
          { id: "contract-core", revision: "r1" },
          { id: "contract-extra", revision: "r2" },
        ],
        exclusions: ["no push, main merge, unrelated ticket work, or unapproved contract-extra work"],
      }),
    );
    assert.equal(replacement.baseline.revision, 2);
    assert.notEqual(replacement.baseline.digest, first.baseline.digest);
    const staleGate = replacement.continuation.mandate.gate;
    assert.equal(staleGate.status, "stale-reconciliation");
    assert.equal(staleGate.dispatchAllowed, false);
    assert.match(staleGate.reasons.join(" "), /targets baseline revision 1[\s\S]*current baseline is revision 2/i);
    assert.equal(replacement.continuation.mandate.reconciliation?.baselineRevision, 1);
    assert.match(ownerDispatch(f.h, f.fresh).reason ?? "", /stale|reconcil/i);

    // The owner cannot smuggle scope into reconciliation, even with a correct
    // revision/digest.
    const expanded = await handover(f.fresh, "reconcile", {
      expected_revision: 2,
      expected_digest: replacement.baseline.digest,
      frontier_ref: "frontier/ticket-5-owner-expanded",
      exclusions: [],
    });
    assert.equal(details(expanded).code, "forbidden");
    assert.match(text(expanded), /scope|reconcile/i);
    const unchanged = read(f.h);
    assert.equal(unchanged.mandate?.reconciliation?.baselineRevision, 1, "scope-bearing reconcile made no durable change");
    assert.equal(unchanged.mandate?.baseline?.frontierRef, "frontier/ticket-5-revised");

    // A wrong revision is a conflict without mutation.
    const wrongRevision = await handover(f.fresh, "reconcile", {
      expected_revision: 1,
      expected_digest: replacement.baseline.digest,
    });
    assert.equal(details(wrongRevision).code, "conflict");
    assert.match(text(wrongRevision), /changed before reconciliation/);

    const reReconciled = await reconcileOwner(f.fresh, unchanged);
    const baseline = reReconciled.continuation.mandate.baseline;
    assert.equal(reReconciled.continuation.mandate.gate.status, "reconciled");
    assert.equal(baseline?.frontierRef, "frontier/ticket-5-revised");
    assert.deepEqual(baseline?.frontierContractIds, ["contract-core", "contract-extra"]);
    assert.equal(ownerDispatch(f.h, f.fresh).allowed, true);
  });

  test("every retained running worker needs an assignment, and reconciliation never overrides a durable stop", async () => {
    const f = await committedWithWorker();
    // A packet that leaves a running worker unassigned is refused at mandate
    // time, naming the worker, and no revision is written.
    const gap = await handover(f.supervisor, "mandate", { mandate: mandatePacket(null) });
    assert.equal(details(gap).code, "conflict");
    assert.match(text(gap), new RegExp(`running worker\\(s\\): ${f.worker.workerId}\\b`));
    assert.match(text(gap), /every worker status shows as running/);
    assert.equal(read(f.h).mandate, null);

    const first = await recordMandate(f.supervisor, mandatePacket(f.worker));
    assert.equal(first.baseline.revision, 1);
    const adopted = f.adopt();
    assert.equal(adopted.mandate?.reconciliation, null);

    // Reconcile keeps the check: a worker that starts between mandate and
    // reconcile is unassigned in the recorded baseline.
    const lateSession = await f.h.addSession({ id: "Orch2.Late", kind: "sub", parent: f.fresh, agentName: "mp-worker" });
    const late = workerRecord(lateSession, 2);
    registerWorker({ coordinationDir: f.h.coordinationDir, implementationId: IMPL, generation: 2, worker: late });
    const view = projectContinuation(read(f.h));
    assert.deepEqual(view.mandate.gate.unassignedRunningWorkerIds, [late.workerId]);
    assert.equal(view.mandate.gate.status, "unreconciled");
    assert.match(view.mandate.gate.reasons.join(" "), new RegExp(`without an assignment: ${late.workerId}`));

    const refused = await handover(f.fresh, "reconcile", {
      expected_revision: view.mandate.baseline?.revision,
      expected_digest: view.mandate.baseline?.digest,
    });
    assert.equal(details(refused).code, "conflict");
    assert.match(text(refused), /assigns no work for retained running worker/i);
    assert.equal(read(f.h).mandate?.reconciliation, null);

    const repaired = await recordMandate(f.supervisor, {
      ...mandatePacket(f.worker),
      worker_assignments: [f.worker, late].map((worker) => ({
        worker_id: worker.workerId,
        assignment: `continue bounded work: ${worker.task}`,
      })),
    });
    assert.equal(repaired.baseline.revision, 2);
    const reconciled = await reconcileOwner(f.fresh, read(f.h));
    assert.equal(reconciled.continuation.mandate.gate.status, "reconciled");
    assert.deepEqual(reconciled.continuation.mandate.baseline?.unresolvedChoices, []);
    assert.deepEqual(reconciled.continuation.mandate.baseline?.decisions, ["decision-use-existing-lifecycle-seam"]);

    // Durable stop wins: the owner may still acknowledge while stopped, but
    // that authorizes nothing.
    stop(f);
    const stopView = projectContinuation(read(f.h));
    assert.equal(stopView.execution.fenced, true);
    assert.equal(stopView.approval.dispatchAuthorized, false);
    const whileStopped = await handover(f.fresh, "reconcile", {
      expected_revision: 2,
      expected_digest: stopView.mandate.baseline?.digest,
    });
    assert.equal(details(whileStopped).status, "reconciled", text(whileStopped));
    assert.equal(details(whileStopped).continuation.execution.fenced, true);
    assert.equal(details(whileStopped).continuation.approval.dispatchAuthorized, false);
    assert.equal(details(whileStopped).continuation.approval.requiresFreshAuthorization, true);
    assert.match(ownerDispatch(f.h, f.fresh).reason ?? "", /durable stop intent/i);
  });

  test("fails closed on an unresolved consequential choice until a supervisor revision records the decision", async () => {
    const f = await committedWithWorker();
    const choice = "choice-consequential-policy";
    const recorded = await recordMandate(f.supervisor, mandatePacket(f.worker, { unresolved_choices: [choice] }));
    const adopted = f.adopt();
    const gate = projectContinuation(adopted).mandate.gate;
    assert.equal(gate.status, "conflicts");
    assert.equal(gate.dispatchAllowed, false);
    assert.match(gate.reasons.join(" "), new RegExp(`Unresolved consequential choice .*${choice}`));

    const refused = await handover(f.fresh, "reconcile", {
      expected_revision: recorded.baseline.revision,
      expected_digest: recorded.baseline.digest,
    });
    assert.equal(details(refused).code, "conflict");
    assert.match(text(refused), /Unresolved consequential choice|cannot be reconciled/i);
    assert.equal(read(f.h).mandate?.reconciliation, null);
    assert.match(ownerDispatch(f.h, f.fresh).reason ?? "", /Unresolved consequential choice|mandate/i);

    const decided = await recordMandate(
      f.supervisor,
      mandatePacket(f.worker, { decisions: ["decision-use-existing-lifecycle-seam", choice], unresolved_choices: [] }),
    );
    assert.equal(decided.baseline.revision, recorded.baseline.revision + 1);
    assert.deepEqual(decided.conflicts, []);
    const reconciled = await reconcileOwner(f.fresh, read(f.h));
    assert.equal(reconciled.continuation.mandate.gate.status, "reconciled");
    assert.deepEqual(reconciled.continuation.mandate.baseline?.decisions, ["decision-use-existing-lifecycle-seam", choice]);
    assert.equal(ownerDispatch(f.h, f.fresh).allowed, true);
  });

  test("carries an omitted unresolved choice forward until a supervisor revision records the exact decision", async () => {
    const f = await committedWithWorker();
    const choice = "choice-carry-policy";
    const first = await recordMandate(f.supervisor, mandatePacket(f.worker, { unresolved_choices: [choice] }));
    assert.deepEqual(first.baseline.carriedForwardChoices, []);
    f.adopt();

    const second = await recordMandate(f.supervisor, mandatePacket(f.worker));
    assert.equal(second.baseline.revision, 2);
    assert.deepEqual(second.baseline.carriedForwardChoices, [choice]);
    assert.ok(
      second.conflicts.some((entry) => entry.includes(choice) && /omitted without a recorded decision/i.test(entry)),
      second.conflicts.join("\n"),
    );
    const carriedGate = second.continuation.mandate.gate;
    assert.equal(carriedGate.status, "conflicts");
    assert.match(carriedGate.reasons.join(" "), /omitted without a recorded decision/i);
    assert.deepEqual(second.continuation.mandate.baseline?.carriedForwardChoices, [choice]);
    assert.equal(second.continuation.mandate.baseline?.listOmissions.carriedForwardChoices, 0);

    const refused = await handover(f.fresh, "reconcile", {
      expected_revision: second.baseline.revision,
      expected_digest: second.baseline.digest,
    });
    assert.equal(details(refused).code, "conflict");
    assert.match(text(refused), /omitted without a recorded decision|carried/i);
    assert.equal(read(f.h).mandate?.reconciliation, null);
    assert.match(ownerDispatch(f.h, f.fresh).reason ?? "", /omitted without a recorded decision|mandate/i);

    // Near-miss references are different identities.
    const nearMiss = await recordMandate(
      f.supervisor,
      mandatePacket(f.worker, { decisions: ["decision-use-existing-lifecycle-seam", `${choice} `, choice.toUpperCase()] }),
    );
    assert.deepEqual(nearMiss.baseline.carriedForwardChoices, [choice], "matching is exact reference equality");
    const transitive = await recordMandate(f.supervisor, mandatePacket(f.worker));
    assert.equal(transitive.baseline.revision, nearMiss.baseline.revision + 1);
    assert.deepEqual(transitive.baseline.carriedForwardChoices, [choice]);

    const decided = await recordMandate(
      f.supervisor,
      mandatePacket(f.worker, { decisions: ["decision-use-existing-lifecycle-seam", choice] }),
    );
    assert.deepEqual(decided.baseline.carriedForwardChoices, []);
    assert.equal(decided.continuation.mandate.gate.status, "unreconciled");
    assert.equal((await reconcileOwner(f.fresh, read(f.h))).continuation.mandate.gate.status, "reconciled");
    assert.equal(ownerDispatch(f.h, f.fresh).allowed, true);

    // Re-listing keeps it an ordinary unresolved choice, not a carried one.
    const relisted = await recordMandate(f.supervisor, mandatePacket(f.worker, { unresolved_choices: [choice] }));
    assert.deepEqual(relisted.baseline.carriedForwardChoices, []);
    assert.ok(relisted.conflicts.some((entry) => /Unresolved consequential choice/i.test(entry) && entry.includes(choice)));
    assert.ok(!relisted.conflicts.some((entry) => /omitted without a recorded decision/i.test(entry)));
  });

  test("never carries a blank unresolved choice, so an empty entry stays repairable by omission", async () => {
    const f = await committedWithWorker();
    const blank = await recordMandate(f.supervisor, mandatePacket(f.worker, { unresolved_choices: [""] }));
    assert.ok(blank.conflicts.some((entry) => /Unresolved choice reference is empty/i.test(entry)), blank.conflicts.join("\n"));
    const repaired = await recordMandate(f.supervisor, mandatePacket(f.worker));
    assert.equal(repaired.baseline.revision, 2);
    assert.deepEqual(repaired.baseline.carriedForwardChoices, []);
    assert.deepEqual(repaired.conflicts, []);
    const choice = "choice-blank-neighbour";
    await recordMandate(f.supervisor, mandatePacket(f.worker, { unresolved_choices: [choice] }));
    const carried = await recordMandate(f.supervisor, mandatePacket(f.worker));
    assert.deepEqual(carried.baseline.carriedForwardChoices, [choice]);
  });

  test("rejects a revision whose carried list would exceed the bound instead of making the registry unreadable", async () => {
    const f = await committedWithWorker();
    const batch = (prefix: string) => Array.from({ length: 100 }, (_, index) => `${prefix}-${index}`);
    const packet = (choices: string[]) =>
      mandatePacket(f.worker, { unresolved_choices: choices, decisions: ["decision-use-existing-lifecycle-seam"] });
    assert.equal((await recordMandate(f.supervisor, packet(batch("choice-a")))).baseline.carriedForwardChoices.length, 0);
    assert.equal((await recordMandate(f.supervisor, packet(batch("choice-b")))).baseline.carriedForwardChoices.length, 100);
    const third = await recordMandate(f.supervisor, packet(batch("choice-c")));
    assert.equal(third.baseline.carriedForwardChoices.length, 200, "the bound itself is allowed");

    const rejected = await handover(f.supervisor, "mandate", { mandate: packet(batch("choice-d")) });
    assert.equal(details(rejected).code, "invalid", text(rejected));
    assert.match(text(rejected), /more than the 200 allowed/i);
    assert.match(text(rejected), /carried|decisions/i);
    const unchanged = read(f.h);
    assert.equal(unchanged.mandate?.baseline?.revision, 3, "the rejected write made no durable change");
    assert.equal(unchanged.mandate?.baseline?.carriedForwardChoices.length, 200);
    assert.equal(projectContinuation(unchanged).mandate.gate.status, "conflicts");
    assert.equal(f.adopt().handover?.phase, "adopted", "adoption still works after a rejected write");
  });

  test("a reconciliation from a different runtime identity is stale until the exact new runtime re-reconciles", async () => {
    const f = await committedWithWorker();
    await recordMandate(f.supervisor, mandatePacket(f.worker));
    const reconciled = await reconcileOwner(f.fresh, f.adopt());
    const oldRuntimeId = reconciled.reconciliation.runtimeId;
    const baseline = read(f.h).mandate!.baseline!;
    const reconcileParams = { expected_revision: baseline.revision, expected_digest: baseline.digest };

    // Invariant 2: an omp revival mints a new per-runtime UUID but keeps the
    // agent id and session file. That is evidence only, so the reconciliation
    // stays valid and the revived owner may re-acknowledge.
    const revived = await f.h.addSession({ id: f.fresh.agentId, kind: "sub", parent: f.supervisor, instance: 2 });
    assert.equal(revived.sessionFile, f.fresh.sessionFile);
    assert.equal(projectContinuation(read(f.h)).mandate.gate.status, "reconciled");
    assert.equal(details(await handover(revived, "reconcile", reconcileParams)).status, "reconciled");

    // pi's rotation: the lease's runtime id changes under the same generation
    // and session file. The stored acknowledgement goes stale, and the old
    // agent id can no longer reconcile (core refuses the runtime mismatch).
    mutateImplementation(f.h.coordinationDir, IMPL, (current) => {
      current!.owner!.runtimeId = "Orch2-rotated";
      delete current!.owner!.ownerIdentity;
      return current;
    });
    const rotated = read(f.h);
    assert.equal(rotated.mandate?.reconciliation?.runtimeId, oldRuntimeId);
    const gate = projectContinuation(rotated).mandate.gate;
    assert.equal(gate.status, "stale-reconciliation");
    assert.equal(gate.dispatchAllowed, false);
    assert.match(gate.reasons.join(" "), /runtime/i);
    assert.match(ownerDispatch(f.h, f.fresh).reason ?? "", /runtime|stale|reconcil/i);
    const stale = await handover(f.fresh, "reconcile", reconcileParams);
    assert.equal(details(stale).code, "forbidden", text(stale));
    assert.match(text(stale), /runtime id does not match/);
    assert.equal(read(f.h).mandate?.reconciliation?.runtimeId, oldRuntimeId, "a refused reconcile writes nothing");

    // The exact new runtime holding the lease reconciles the unchanged baseline.
    const next = await f.h.addSession({ id: "Orch2-rotated", kind: "sub", parent: f.supervisor });
    mutateImplementation(f.h.coordinationDir, IMPL, (current) => {
      current!.owner!.sessionFile = next.sessionFile;
      return current;
    });
    const refreshed = await handover(next, "reconcile", reconcileParams);
    assert.equal(details(refreshed).reconciliation.runtimeId, "Orch2-rotated", text(refreshed));
    assert.equal(details(refreshed).continuation.mandate.gate.status, "reconciled");
    assert.equal(ownerDispatch(f.h, next).allowed, true);
  });

  test("assignment coverage reports a post-reconciliation spawn as changed, and the next adopted owner must re-reconcile every run", async () => {
    const f = await committedWithWorker();
    await recordMandate(f.supervisor, mandatePacket(f.worker));
    const reconciled = await reconcileOwner(f.fresh, f.adopt());
    assert.equal(reconciled.continuation.mandate.gate.assignmentCoverage, "complete");
    assert.deepEqual(reconciled.continuation.mandate.gate.uncoveredRunningWorkers, []);
    assert.deepEqual(reconciled.reconciliation.workerRuns, [{ workerId: f.worker.workerId, runId: f.worker.runId }]);

    // A worker spawned under the reconciled baseline (B2 registers it).
    const addedSession = await f.h.addSession({ id: "Orch2.W2", kind: "sub", parent: f.fresh, agentName: "mp-worker" });
    const added = workerRecord(addedSession, 2);
    registerWorker({ coordinationDir: f.h.coordinationDir, implementationId: IMPL, generation: 2, worker: added });
    const changedView = buildContinuation(read(f.h));
    const changedGate = changedView.mandate.gate;
    assert.equal(changedGate.status, "reconciled");
    assert.equal(changedGate.dispatchAllowed, true, "current owner may continue under baseline authority");
    assert.equal(changedGate.assignmentCoverage, "changed");
    assert.deepEqual(changedGate.uncoveredRunningWorkers, [{ workerId: added.workerId, runId: added.runId }]);
    assert.match(continuationStatusText(changedView), /assignment coverage: changed/i);

    // The next adoption gets a new generation, so the old reconciliation is
    // stale and cannot cover the added run.
    const fresh2 = await f.h.addSession({ id: "Orch3", kind: "sub", parent: f.supervisor, agentName: "mp-orchestrator" });
    const adopted2 = commitTo(f, 2, fresh2)();
    assert.equal(adopted2.handover?.adoptionAck?.workerIds.length, 2, "both retained running workers adopt");
    const view2 = projectContinuation(adopted2);
    assert.equal(view2.mandate.gate.status, "stale-reconciliation");
    const incomplete = await handover(fresh2, "reconcile", {
      expected_revision: view2.mandate.baseline?.revision,
      expected_digest: view2.mandate.baseline?.digest,
    });
    assert.equal(details(incomplete).code, "conflict");
    assert.match(text(incomplete), /retained running worker/i);
    assert.equal(read(f.h).mandate?.reconciliation?.generation, 2);

    const repaired = await recordMandate(
      f.supervisor,
      mandatePacket(null, {
        worker_assignments: [
          { worker_id: f.worker.workerId, assignment: "continue original work" },
          { worker_id: added.workerId, assignment: "continue post-reconcile work" },
        ],
      }),
    );
    assert.deepEqual(repaired.conflicts, []);
    const reconciled2 = await reconcileOwner(fresh2, read(f.h));
    assert.equal(reconciled2.continuation.mandate.gate.assignmentCoverage, "complete");
    assert.deepEqual(
      reconciled2.reconciliation.workerRuns.map((entry) => entry.workerId).sort(),
      [f.worker.workerId, added.workerId].sort(),
    );

    // A changed run under a covered worker is not silently covered.
    mutateImplementation(f.h.coordinationDir, IMPL, (current) => {
      current!.workers[added.workerId].runId = "run-rotated-after-reconcile";
      return current;
    });
    const rotatedGate = projectContinuation(read(f.h)).mandate.gate;
    assert.equal(rotatedGate.assignmentCoverage, "changed");
    assert.deepEqual(rotatedGate.uncoveredRunningWorkers, [{ workerId: added.workerId, runId: "run-rotated-after-reconcile" }]);
    assert.equal(ownerDispatch(f.h, fresh2).allowed, true);
  });

  test("status text labels the mandate gate separately from effective dispatch when reconciled but stopped or prepared", async () => {
    const f = await committedWithWorker();
    await recordMandate(f.supervisor, mandatePacket(f.worker));
    await reconcileOwner(f.fresh, f.adopt());
    const before = continuationStatusText(buildContinuation(read(f.h)));
    assert.match(before, /mandate gate permits work: yes/i);
    assert.match(before, /effective dispatch authorized: yes/i);

    // Prepared handover: effective dispatch is off although the gate permits.
    beginHandover({
      coordinationDir: f.h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: f.supervisor.sessionId,
      isSubagentProcess: false,
    });
    const preparedView = buildContinuation(read(f.h));
    assert.equal(read(f.h).owner?.status, "retiring");
    assert.equal(preparedView.mandate.gate.dispatchAllowed, true);
    assert.equal(preparedView.approval.dispatchAuthorized, false);
    const prepared = continuationStatusText(preparedView);
    assert.match(prepared, /mandate gate permits work: yes/i);
    assert.match(prepared, /effective dispatch authorized: no/i);
    assert.doesNotMatch(prepared, /dispatch authorized: yes/i);

    stop(f);
    const stopped = continuationStatusText(buildContinuation(read(f.h)));
    assert.match(stopped, /mandate gate permits work: yes/i);
    assert.match(stopped, /effective dispatch authorized: no/i);
    assert.doesNotMatch(stopped, /dispatch authorized: yes/i);
  });

  test("does not present legacy no-mandate gate non-applicability as authorized dispatch", async () => {
    const f = await managedOwnerWithWorker();
    const view = buildContinuation(read(f.h));
    assert.equal(view.mandate.gate.status, "not-applicable");
    assert.equal(view.approval.authority, "none");
    assert.equal(view.approval.dispatchAuthorized, false);
    const statusText = continuationStatusText(view);
    assert.match(statusText, /mandate gate permits work: not applicable/i);
    assert.match(statusText, /effective dispatch authorized: no/i);
    assert.doesNotMatch(statusText, /dispatch authorized: yes/i);
  });

  test("bounds mandate run and conflict lists with explicit omitted counts", async () => {
    const f = await committedWithWorker();
    await recordMandate(f.supervisor, mandatePacket(f.worker));
    // Eleven more running workers, recorded directly in the registry after the
    // mandate (mandate time refuses unassigned running workers).
    const addedIds: string[] = [];
    mutateImplementation(f.h.coordinationDir, IMPL, (current) => {
      const base = current!.workers[f.worker.workerId];
      for (let index = 0; index < 11; index += 1) {
        const workerId = `Orch.W-bounds-${index}`;
        addedIds.push(workerId);
        current!.workers[workerId] = {
          ...base,
          workerId,
          runId: `run-bounds-${index}`,
          name: `bounds-${index}`,
          runtimeId: workerId,
          sessionFile: `${base.sessionFile}.bounds-${index}`,
        };
      }
      return current;
    });
    const unassignedView = buildContinuation(f.adopt());
    assert.equal(unassignedView.mandate.gate.unassignedRunningWorkerIds.length, 10, "the bounded list stays bounded");
    assert.equal(unassignedView.mandate.gate.unassignedRunningWorkerIdsOmitted, 1, "the omitted count is explicit");
    assert.match(continuationStatusText(unassignedView), /Omitted from this bounded view: 1 unassigned worker id/i);

    const choices = Array.from({ length: 12 }, (_, index) => `choice-bounded-${index}`);
    const everyAssignment = [
      { worker_id: f.worker.workerId, assignment: `continue bounded work: ${f.worker.task}` },
      ...addedIds.map((workerId) => ({ worker_id: workerId, assignment: `continue ${workerId} work` })),
    ];
    const conflictedPacket = mandatePacket(null, { worker_assignments: everyAssignment, unresolved_choices: choices });
    const conflicted = await recordMandate(f.supervisor, conflictedPacket);
    assert.equal(conflicted.continuation.mandate.gate.conflicts.length, 10);
    assert.equal(conflicted.continuation.mandate.gate.conflictsOmitted, 2);
    assert.match(text(await handover(f.supervisor, "mandate", { mandate: conflictedPacket })), /Omitted from this bounded view: 2 conflict/i);

    await recordMandate(
      f.supervisor,
      mandatePacket(null, {
        worker_assignments: everyAssignment,
        decisions: ["decision-use-existing-lifecycle-seam", ...choices],
      }),
    );
    const reconciled = await reconcileOwner(f.fresh, read(f.h));
    assert.equal(reconciled.reconciliation.workerRuns.length, 12, "the durable reconciliation keeps every covered run");
    assert.equal(reconciled.continuation.mandate.reconciliation?.workerRuns.length, 10);
    assert.equal(reconciled.continuation.mandate.reconciliation?.workerRunsOmitted, 2);
    assert.equal(reconciled.continuation.mandate.baseline?.assignments.length, 10);
    assert.equal(reconciled.continuation.mandate.baseline?.assignmentsOmitted, 2);
    assert.match(continuationStatusText(reconciled.continuation), /Omitted from this bounded view: 2 covered run/i);
    assert.match(continuationStatusText(reconciled.continuation), /2 assignment\(s\)/i);

    mutateImplementation(f.h.coordinationDir, IMPL, (current) => {
      for (const workerId of addedIds) current!.workers[workerId].runId = `run-rotated-${workerId}`;
      return current;
    });
    const uncovered = buildContinuation(read(f.h));
    assert.equal(uncovered.mandate.gate.assignmentCoverage, "changed");
    assert.equal(uncovered.mandate.gate.uncoveredRunningWorkers.length, 10);
    assert.equal(uncovered.mandate.gate.uncoveredRunningWorkersOmitted, 1);
    assert.match(continuationStatusText(uncovered), /1 uncovered run/i);
  });

  test("stamps the baseline and reconciliation with the mutation clock rather than the previous registry write", async () => {
    // Real delay: core stamps through `nodeCoordinationIo.now` (wall clock) and
    // the tool path has no clock injection, so stamps must be separated in time.
    // Executor form: the project `lib` predates `Promise.withResolvers`.
    const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 10));
    const f = await committedWithWorker();
    const beforeRecord = read(f.h);
    await pause();
    const recorded = await recordMandate(f.supervisor, mandatePacket(f.worker));
    assert.ok(recorded.baseline.setAt > beforeRecord.updatedAt, "the baseline is stamped when it is written");
    const adopted = f.adopt();
    assert.equal(adopted.mandate?.baseline?.setAt, recorded.baseline.setAt, "the durable value is unchanged");
    await pause();
    const reconciled = await reconcileOwner(f.fresh, adopted);
    assert.ok(reconciled.reconciliation.reconciledAt > adopted.updatedAt, "the reconciliation is stamped when it is written");
    assert.ok(reconciled.reconciliation.reconciledAt >= recorded.baseline.setAt);
    const durable = read(f.h);
    assert.equal(durable.mandate?.reconciliation?.reconciledAt, reconciled.reconciliation.reconciledAt);
    assert.equal(durable.mandate?.baseline?.setAt, recorded.baseline.setAt);
  });

  test("renders baseline-level omissions instead of presenting truncated scope lists as complete", async () => {
    const f = await committedWithWorker();
    const recorded = await recordMandate(
      f.supervisor,
      mandatePacket(f.worker, {
        contracts: Array.from({ length: 12 }, (_, index) => ({ id: `contract-bounded-${index}`, revision: `r${index + 1}` })),
        frontier_contract_ids: ["contract-bounded-0"],
        unresolved_choices: Array.from({ length: 12 }, (_, index) => `choice-bounded-scope-${index}`),
        exclusions: Array.from({ length: 12 }, (_, index) => `exclusion-bounded-${index}`),
      }),
    );
    const baseline = recorded.continuation.mandate.baseline;
    assert.equal(baseline?.contracts.length, 10);
    assert.equal(baseline?.contractsOmitted, 2);
    assert.equal(baseline?.unresolvedChoices.length, 10);
    assert.equal(baseline?.exclusions.length, 10);
    assert.equal(baseline?.listOmissions.unresolvedChoices, 2);
    assert.equal(baseline?.listOmissions.exclusions, 2);
    const statusText = continuationStatusText(recorded.continuation);
    assert.match(statusText, /contracts: contract-bounded-0@r1/);
    assert.match(statusText, /Omitted from this bounded view: 2 contract\(s\)/i);
    assert.match(statusText, /2 unresolved choice\(s\)/i);
    assert.match(statusText, /2 exclusion\(s\)/i);
    assert.doesNotMatch(statusText, /exclusion-bounded-11/);
  });
});

// ── Candidate-bound verification (pi #7, hand 5154–5534) ────────────────────

/** pi `initCandidateWorktree`: a one-commit git worktree under the harness root. */
function initCandidateWorktree(root: string) {
  const worktree = join(root, "candidate-worktree");
  mkdirSync(worktree, { recursive: true });
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
  const git = (...args: string[]) => spawnSync("git", ["-C", worktree, ...args], { encoding: "utf8", env });
  assert.equal(git("init", "-q", "-b", "main").status, 0);
  assert.equal(git("config", "user.email", "test@example.com").status, 0);
  assert.equal(git("config", "user.name", "Test").status, 0);
  writeFileSync(join(worktree, "src.txt"), "one\n");
  assert.equal(git("add", ".").status, 0);
  assert.equal(git("commit", "-q", "-m", "candidate").status, 0);
  return {
    worktree,
    git,
    head: () => git("rev-parse", "HEAD").stdout.trim(),
    commits: () => git("rev-list", "--count", "HEAD").stdout.trim(),
  };
}

function dirty(worktree: string) {
  writeFileSync(join(worktree, "src.txt"), "two-dirty\n");
}

/**
 * What pi's `status worktree=…` pre-pin read returned, built from core:
 * `status` is A1's action and is not called here (plan §6.2 rule 4).
 */
function pinIdentity(worktree: string): string {
  const identity = captureCandidate({ worktree }).snapshot.identity;
  assert.ok(identity);
  return identity;
}

/** The ledger as status would project it, read through core against the worktree. */
function ledgerView(h: Harness, worktree: string): VerificationProjection {
  return projectVerification(read(h).verification, {
    currentCandidate: captureCandidate({ worktree }).snapshot,
    validateSnapshot: (record) => {
      if (!record.snapshot) return { ok: false, reason: "no durable snapshot reference was recorded" };
      const inspected = inspectCandidateSnapshot({
        coordinationDir: h.coordinationDir,
        implementationId: IMPL,
        candidateIdentity: record.snapshot.identity,
      });
      return inspected.ok ? { ok: true } : { ok: false, reason: inspected.reason };
    },
  });
}

describe("candidate-bound verification through the managed tool (#7)", () => {
  test("records exact dirty evidence through the tool, stales it after edits, and survives reload", async () => {
    const f = await managedOwnerWithWorker();
    const { worktree, head, commits } = initCandidateWorktree(f.h.root);
    dirty(worktree);
    const headBefore = head();
    const identity = pinIdentity(worktree);
    assert.match(identity, /^sha256:[0-9a-f]{64}$/);
    const snapshotsDir = join(f.h.coordinationDir, "implementations", IMPL, "snapshots");
    assert.equal(existsSync(snapshotsDir), false, "pre-pinning writes no snapshot artifact");

    const recorded = await handover(f.supervisor, "record", {
      kind: "check",
      contract_ref: "rescobar1230/pi-automative-subagents#7",
      contract_revision: "a243154",
      check_command: "node --test test/phase3-coordination.test.mjs",
      classification: "behavioral-pass",
      result: "passed",
      behavioral_claim: "verification stays bound to the exact dirty candidate",
      evidence_ref: "docs/verification/issue-7.md",
      totals: { tests: 10, passed: 10, failed: 0 },
      candidate_identity: identity,
      worktree,
    });
    const out = details(recorded);
    assert.ok(!out.error, text(recorded));
    assert.equal(out.status, "recorded");
    assert.equal(out.record.snapshot?.identity, identity);
    assert.match(out.record.snapshot?.manifestSha ?? "", /^[0-9a-f]{64}$/);
    assert.equal(out.record.candidate.state, "dirty");
    assert.equal(out.record.candidate.exact, true);
    assert.equal(out.record.candidate.head, headBefore);
    assert.equal(out.record.contract.ref, "rescobar1230/pi-automative-subagents#7");
    assert.equal(out.record.contract.revision, "a243154");
    assert.equal(out.record.environment.runtime, "node");
    assert.equal(out.verification.checks.status, "applicable");
    assert.equal(out.verification.checks.passing, true);
    assert.equal(out.verification.acceptance.established, false);
    assert.match(text(recorded), /does not establish acceptance/);
    assert.match(text(recorded), /Verification \(candidate-bound evidence, never acceptance\)/);
    assert.match(text(recorded), /Checks applicable/);
    assert.equal(head(), headBefore, "recording never manufactures a commit");
    assert.equal(commits(), "1");

    const persisted = read(f.h);
    assert.equal(persisted.version, 7);
    assert.equal(persisted.verification?.records.length, 1);
    assert.equal(persisted.verification?.records[0].candidate.identity, identity);
    const snapshotDir = join(snapshotsDir, identity.slice("sha256:".length));
    assert.equal(existsSync(join(snapshotDir, "manifest.json")), true, "the snapshot artifact is durable");

    // A post-check edit is a new candidate; the old record is history.
    writeFileSync(join(worktree, "post-review-fix.txt"), "repair\n");
    const stale = ledgerView(f.h, worktree);
    assert.equal(stale.candidateBinding, "stale");
    assert.equal(stale.checks.status, "stale");
    assert.equal(stale.checks.passing, null);
    assert.equal(stale.records.length, 1, "the older record remains inspectable");
    assert.equal(stale.records[0].status, "stale");
    assert.equal(stale.records[0].candidate.identity, identity);
    assert.notEqual(stale.currentCandidate?.identity, identity);

    // A second, separately evaluated module instance (reload / worker thread)
    // reads the same durable record: a later record sees the first one.
    const reloaded = await f.h.addSession({ id: "main", kind: "main", instance: 2 });
    rmSync(join(worktree, "post-review-fix.txt"));
    const claim = await handover(reloaded, "record", {
      kind: "claim",
      contract_ref: "rescobar1230/pi-automative-subagents#7",
      behavioral_claim: "worker says the candidate is done",
      result: "passed",
      evidence_ref: "worker-result",
      worktree,
    });
    assert.ok(!details(claim).error, text(claim));
    assert.equal(details(claim).verification.records.length, 2);
    assert.equal(details(claim).verification.records[0].candidate.identity, identity);
    assert.equal(details(claim).verification.checks.status, "applicable");

    // The durable artifact restores the recorded dirty candidate after edits.
    writeFileSync(join(worktree, "src.txt"), "other\n");
    applyCandidateSnapshot({
      coordinationDir: f.h.coordinationDir,
      implementationId: IMPL,
      candidateIdentity: identity,
      targetDir: worktree,
    });
    const restored = ledgerView(f.h, worktree);
    assert.equal(restored.checks.status, "applicable");
    assert.equal(restored.currentCandidate?.identity, identity);

    // A missing snapshot blob unverifies the record although the worktree
    // still reproduces the identity.
    const blobDir = join(snapshotsDir, "blobs");
    const blobs = readdirSync(blobDir);
    assert.ok(blobs.length > 0);
    rmSync(join(blobDir, blobs[0]));
    const missing = ledgerView(f.h, worktree);
    assert.equal(missing.checks.status, "unverified");
    assert.equal(missing.records[0].status, "unverified");
    assert.match(missing.records[0].statusReason, /missing/i);
  });

  test("keeps Standards and Spec separate, denies non-supervisors, rejects malformed records, and stores no secrets", async () => {
    const secret = "sk-tool-secret-value-should-never-appear";
    const previous = { OPENAI_API_KEY: process.env.OPENAI_API_KEY, CI: process.env.CI };
    process.env.OPENAI_API_KEY = secret;
    process.env.CI = "true";
    try {
      const f = await managedOwnerWithWorker();
      const { worktree } = initCandidateWorktree(f.h.root);
      dirty(worktree);
      const identity = pinIdentity(worktree);

      const standards = await handover(f.supervisor, "record", {
        kind: "review",
        contract_ref: "issue-7",
        review_kind: "standards",
        review_result: "pass",
        behavioral_claim: "standards review passed",
        evidence_ref: "review/standards",
        candidate_identity: identity,
        worktree,
      });
      assert.ok(!details(standards).error, text(standards));
      const spec = await handover(f.supervisor, "record", {
        kind: "review",
        contract_ref: "issue-7",
        review_kind: "spec",
        review_result: "defect",
        result: "failed",
        classification: "behavioral-red",
        behavioral_claim: "spec review found a defect",
        evidence_ref: "review/spec",
        candidate_identity: identity,
        worktree,
      });
      assert.ok(!details(spec).error, text(spec));
      const verification = details(spec).verification;
      assert.equal(verification.reviews.standards.status, "applicable");
      assert.equal(verification.reviews.standards.passing, true);
      assert.equal(verification.reviews.spec.status, "applicable");
      assert.equal(verification.reviews.spec.passing, false);
      assert.equal(verification.blockingEvidence.length, 1, "an applicable Spec defect is blocking evidence");
      assert.equal(verification.checks.status, "missing");
      assert.equal(verification.acceptance.established, false);

      const serialized = JSON.stringify(spec);
      assert.equal(serialized.includes(secret), false, "no secret value is exposed through the result");
      assert.equal(serialized.includes("OPENAI_API_KEY"), false, "no credential environment key is recorded");
      const persisted = JSON.stringify(read(f.h));
      assert.equal(persisted.includes(secret), false);
      assert.equal(persisted.includes("OPENAI_API_KEY"), false);

      // Evidence recording is supervisor-only: the owner, a worker and a
      // foreign main session are refused (S1: the tool reaches every child).
      const foreign = await f.h.addSession({ id: "main2", kind: "main" });
      for (const caller of [f.owner, f.workerSession, foreign]) {
        const refused = await handover(caller, "record", {
          kind: "claim",
          contract_ref: "issue-7",
          behavioral_claim: "worker says done",
          result: "passed",
          evidence_ref: "worker-result",
          worktree,
        });
        assert.equal(details(refused).code, "forbidden", `${caller.agentId}: ${text(refused)}`);
        assert.match(text(refused), /supervisor-only|not the supervisor/);
      }

      // Missing classification, a missing or changed pin, and an unavailable
      // worktree fail closed without writing a record.
      const recordsNow = () => read(f.h).verification?.records.length;
      const before = recordsNow();
      const check = {
        kind: "check",
        contract_ref: "issue-7",
        check_command: "npm test",
        classification: "behavioral-pass",
        result: "passed",
        behavioral_claim: "rejected check",
        evidence_ref: "x",
        worktree,
      };
      const missingClassification = await handover(f.supervisor, "record", { ...check, classification: undefined });
      assert.equal(details(missingClassification).code, "invalid");
      const missingPin = await handover(f.supervisor, "record", check);
      assert.equal(details(missingPin).code, "invalid");
      writeFileSync(join(worktree, "post-pin-fix.txt"), "repair\n");
      const changedPin = await handover(f.supervisor, "record", { ...check, candidate_identity: identity });
      assert.equal(details(changedPin).code, "conflict");
      assert.match(details(changedPin).error ?? "", /changed since it was pinned/i);
      assert.equal(recordsNow(), before, "a changed candidate writes no record");
      rmSync(join(worktree, "post-pin-fix.txt"));
      const unavailable = await handover(f.supervisor, "record", {
        ...check,
        candidate_identity: identity,
        worktree: join(f.h.root, "not-a-git-worktree"),
      });
      assert.equal(details(unavailable).code, "conflict");
      assert.equal(recordsNow(), before, "a rejected record writes nothing");
      // Acceptance never borrows check fields.
      const acceptanceWithResult = await handover(f.supervisor, "record", {
        kind: "acceptance",
        contract_ref: "issue-7",
        result: "passed",
        behavioral_claim: "accepted",
        evidence_ref: "x",
        candidate_identity: identity,
        worktree,
      });
      assert.equal(details(acceptanceWithResult).code, "invalid");
      assert.equal(recordsNow(), before);
      // A completion cites a real owner generation of this implementation.
      const completion = {
        kind: "completion",
        contract_ref: "issue-7",
        behavioral_claim: "owner reported Complete",
        evidence_ref: "history://Orch",
        candidate_identity: identity,
        worktree,
      };
      for (const params of [completion, { ...completion, owner_generation: 9 }, { ...completion, owner_generation: 1, result: "passed" }]) {
        const refused = await handover(f.supervisor, "record", params);
        assert.equal(details(refused).code, "invalid", JSON.stringify(params));
      }
      assert.equal(recordsNow(), before, "a rejected completion writes nothing");
      const recorded = await handover(f.supervisor, "record", { ...completion, owner_generation: 1 });
      assert.equal(details(recorded).record?.kind, "completion", text(recorded));
      assert.equal(details(recorded).record?.ownerGeneration, 1);
      assert.match(text(recorded), /Complete report/);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("keeps an exact earlier full-suite record stale and inspectable after a final test-fixture edit", async () => {
    const f = await managedOwnerWithWorker();
    const { worktree, git } = initCandidateWorktree(f.h.root);
    const fixture = join(worktree, "test", "phase3-coordination.test.mjs");
    mkdirSync(join(worktree, "test"), { recursive: true });
    writeFileSync(
      fixture,
      [
        'import { test } from "node:test";',
        'import assert from "node:assert/strict";',
        'import { readFileSync } from "node:fs";',
        'test("baseline source is preserved", () => {',
        '  assert.equal(readFileSync(new URL("../src.txt", import.meta.url), "utf8"), "one\\n");',
        "});",
        "",
      ].join("\n"),
    );
    assert.equal(git("add", ".").status, 0);
    assert.equal(git("commit", "-q", "-m", "fixture").status, 0);

    const identity = pinIdentity(worktree);
    // Run the complete temporary fixture suite at the pinned candidate, then
    // record its real outcome before the final test edit.
    const suiteEnv = { ...process.env };
    // The child is an independent test runner, not this runner's IPC child.
    delete suiteEnv.NODE_TEST_CONTEXT;
    const suite = spawnSync(process.execPath, ["--test", "--test-reporter=tap"], {
      cwd: worktree,
      env: suiteEnv,
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.equal(suite.status, 0, suite.stderr || suite.stdout);
    assert.match(suite.stdout, /# tests 1\b/);
    assert.match(suite.stdout, /# pass 1\b/);
    const evidencePath = join(f.h.root, "fixture-suite.tap");
    writeFileSync(evidencePath, suite.stdout);
    const recorded = await handover(f.supervisor, "record", {
      kind: "check",
      contract_ref: "issue-7",
      check_command: "node --test --test-reporter=tap",
      classification: "behavioral-pass",
      result: "passed",
      behavioral_claim: "the complete temporary fixture suite passed before the final test edit",
      evidence_ref: evidencePath,
      totals: { tests: 1, passed: 1, failed: 0 },
      candidate_identity: identity,
      worktree,
    });
    assert.ok(!details(recorded).error, text(recorded));
    assert.equal(details(recorded).verification.checks.status, "applicable");
    assert.equal(details(recorded).verification.checks.passing, true);

    appendFileSync(fixture, 'test("final test added after the suite", () => { assert.fail("not yet verified"); });\n');
    const verification = ledgerView(f.h, worktree);
    assert.equal(verification.candidateBinding, "stale");
    assert.equal(verification.checks.status, "stale");
    assert.equal(verification.checks.passing, null);
    assert.equal(verification.records.length, 1, "the earlier suite record is retained");
    assert.equal(verification.records[0].status, "stale");
    assert.equal(verification.records[0].candidate.identity, identity);
    assert.equal(verification.records[0].checkCommand, "node --test --test-reporter=tap");
    assert.deepEqual(verification.records[0].totals, { tests: 1, passed: 1, failed: 0 });
    assert.equal(readFileSync(verification.records[0].evidenceRef, "utf8"), suite.stdout);
    assert.equal(verification.records[0].aggregateTotalsAreProof, false);
    assert.notEqual(verification.currentCandidate?.identity, identity);
    assert.match(verificationStatusText(verification), /Checks stale/);
    assert.equal(read(f.h).verification?.records.length, 1);
  });
});
