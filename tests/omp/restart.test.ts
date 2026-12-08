/**
 * `subagent_handover` action `restart` (slice D4), ported from pi
 * `phase3-handover.test.mjs` 7961–9359 ("fresh restart authorization (#6)").
 *
 * Seam: the `tests/omp/harness.ts` fake host. `restart` is called through
 * `callTool`; preconditions (owner, workers, mandates, reconciliations, stops,
 * shutdown evidence, handovers) are built with `src/core` APIs, never through a
 * sibling slice's action (§6.2 rule 4). Dispatch is observed at the owner's
 * `before_subagent_spawn` hook, late results through `emitLifecycle`, and
 * persisted effects through core reads.
 *
 * Pane-only parts dropped from pi: pane `steers`/`commands` counters and
 * `PI_SUBAGENT_ID` launch-command text. In omp no extension call can message
 * or launch, so "restart sends and resumes nothing" is asserted as: no session
 * captured a `sendMessage`, the only instruction is the one owner write, and
 * the worker inventory and runs are unchanged.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { afterEach, describe, test } from "node:test";
import { setImmediate } from "node:timers/promises";

import {
  beginHandover,
  beginOwnerReplacement,
  canDispatch,
  cancelHandover,
  claimWorkerShutdownSend,
  coordinationPaths,
  CoordinationError,
  establishImplementation,
  evaluateMandate,
  markOwnerExited,
  ownerFromInput,
  readImplementation,
  reconcileCommand,
  reconcileMandate,
  recordReadyAck,
  recordStopShutdown,
  recordWorkerShutdown,
  registerWorker,
  requestStop,
  restoreBackup,
  setMandateBaseline,
  type ExecutionRestartAuthorization,
  type ImplementationState,
  type MandateBaseline,
  type OwnerLease,
  type ShutdownEvidenceInput,
  type ShutdownManifest,
  type WorkerRecord,
} from "../../src/core/coordination.ts";
import { buildContinuation, continuationStatusText, type ContinuationView } from "../../src/omp/actions/continuation.ts";
import type { ToolResult } from "../../src/omp/host.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";

const IMPL = "impl-1";

// ── Fixtures ────────────────────────────────────────────────────────────────

let harnesses: Harness[] = [];
afterEach(() => {
  for (const h of harnesses) h.dispose();
  harnesses = [];
});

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

interface Fixture {
  h: Harness;
  supervisor: FakeSession;
  owner: FakeSession;
  sessions: FakeSession[];
}

/** A managed implementation with a generation-1 owner and no workers. */
async function managed(): Promise<Fixture> {
  const h = await createHarness();
  harnesses.push(h);
  const supervisor = await h.addSession({ id: "main", kind: "main" });
  const owner = await h.addSession({ id: "Orch", kind: "sub", parent: supervisor, agentName: "mp-orchestrator" });
  establishImplementation({
    coordinationDir: h.coordinationDir,
    implementationId: IMPL,
    supervisorSessionId: supervisor.sessionId,
    supervisorSessionFile: supervisor.sessionFile,
    owner: lease(owner, 1),
  });
  return { h, supervisor, owner, sessions: [supervisor, owner] };
}

/** pi `mandatePacket`, in core's packet shape. */
function packet(workerIds: string[] = [], overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    briefRef: "brief.md#approved-scope",
    frontierRef: "frontier/ticket-5",
    frontierContractIds: ["contract-core"],
    contracts: [{ id: "contract-core", revision: "r1" }],
    decisions: ["decision-use-existing-lifecycle-seam"],
    unresolvedChoices: [],
    integrated: ["candidate-integrated-1"],
    candidates: ["candidate-next-1"],
    assignments: workerIds.map((workerId) => ({ workerId, assignment: `continue bounded work for ${workerId}` })),
    nextActions: ["complete the approved frontier"],
    exclusions: ["no push, main merge, or unrelated ticket work"],
    ...overrides,
  };
}

/** Supervisor records a baseline through core (A3's `mandate` action is not called). */
function mandate(f: Fixture, workerIds: string[] = [], overrides: Record<string, unknown> = {}): MandateBaseline {
  return setMandateBaseline({
    coordinationDir: f.h.coordinationDir,
    implementationId: IMPL,
    supervisorSessionId: f.supervisor.sessionId,
    supervisorSessionFile: f.supervisor.sessionFile,
    packet: packet(workerIds, overrides),
  }).baseline;
}

/** The exact owner reconciles the current baseline through core. */
function reconcile(f: Fixture): void {
  const state = read(f.h);
  const baseline = state.mandate?.baseline;
  assert.ok(baseline && state.owner, "a baseline and an owner exist before reconciliation");
  reconcileMandate({
    coordinationDir: f.h.coordinationDir,
    implementationId: IMPL,
    generation: state.owner.generation,
    sessionFile: f.owner.sessionFile,
    runtimeId: f.owner.agentId,
    expectedRevision: baseline.revision,
    expectedDigest: baseline.digest,
  });
}

/** Durable stop through core (A2's `stop` action is not called); returns the registry as persisted. */
function stop(f: Fixture, reason: string): ImplementationState {
  requestStop({
    coordinationDir: f.h.coordinationDir,
    implementationId: IMPL,
    supervisorSessionId: f.supervisor.sessionId,
    supervisorSessionFile: f.supervisor.sessionFile,
    isSubagentProcess: false,
    reason,
  });
  return read(f.h);
}

function read(h: Harness): ImplementationState {
  const state = readImplementation(h.coordinationDir, IMPL);
  assert.ok(state, "registry exists");
  return state;
}

function restart(session: FakeSession, params: Record<string, unknown>): Promise<ToolResult> {
  return session.callTool("subagent_handover", { action: "restart", implementation: IMPL, ...params });
}

function cite(baseline: MandateBaseline, reason: string): Record<string, unknown> {
  return { expected_mandate_revision: baseline.revision, expected_mandate_digest: baseline.digest, reason };
}

function text(result: ToolResult): string {
  return result.content.map((part) => part.text).join("\n");
}

interface Instruction {
  tool: string;
  path: string;
  content: string;
}

interface Details {
  status: string;
  code?: string;
  error?: string;
  authorization: ExecutionRestartAuthorization;
  instruction: Instruction | null;
  execution: { state: string; shutdownAccounting: unknown };
  continuation: ContinuationView;
}

function details(result: ToolResult): Details {
  // Unchecked: each test asserts `status` or `code` before relying on a field.
  return (result.details ?? {}) as unknown as Details;
}

/** The current owner's spawn decision at B2's `before_subagent_spawn` gate. */
function ownerSpawn(f: Fixture) {
  return f.owner.fire("before_subagent_spawn", { agent: "mp-worker" });
}

function sentCount(f: Fixture): number {
  return f.sessions.reduce((total, session) => total + session.sent.length, 0);
}

/** A running worker as B2 records it: a child of the owner whose `started` lifecycle event the owner received. */
async function startWorker(f: Fixture, name: string): Promise<{ session: FakeSession; worker: WorkerRecord }> {
  const session = await f.h.addSession({ id: `Orch.${name}`, kind: "sub", parent: f.owner, agentName: "mp-worker" });
  f.sessions.push(session);
  f.h.emitLifecycle(session, "started");
  await setImmediate();
  const worker = read(f.h).workers[session.agentId];
  assert.ok(worker, `${name} is registered`);
  return { session, worker };
}

/** A worker shutdown relay whose outcome is unknown, as B1's claim plus a failed relay would leave it. */
function uncertainWorkerSend(f: Fixture, worker: WorkerRecord): void {
  const claim = claimWorkerShutdownSend({
    coordinationDir: f.h.coordinationDir,
    implementationId: IMPL,
    workerId: worker.workerId,
    runId: worker.runId,
  });
  assert.equal(claim.claimed, true, claim.reason ?? "");
  recordWorkerShutdown({
    coordinationDir: f.h.coordinationDir,
    implementationId: IMPL,
    workerId: worker.workerId,
    runId: worker.runId,
    state: "uncertain",
    error: "simulated relay boundary failure",
  });
}

/** pi `stoppedManagedFixture`: reconciled revision 1, then a final stop (no workers). */
async function stoppedFixture(reason: string) {
  const f = await managed();
  const baseline = mandate(f);
  reconcile(f);
  const afterStop = stop(f, reason);
  assert.equal(afterStop.execution.state, "stopped");
  return { f, baseline, afterStop };
}

/** Supervisor reload: a fresh `session_start` of the same main session in a separate module instance. */
async function reloadSupervisor(f: Fixture): Promise<FakeSession> {
  const reloaded = await f.h.addSession({ id: f.supervisor.agentId, kind: "main", instance: 2 });
  assert.equal(reloaded.sessionFile, f.supervisor.sessionFile);
  f.sessions.push(reloaded);
  return reloaded;
}

async function restartOk(session: FakeSession, baseline: MandateBaseline, reason: string): Promise<Details> {
  const result = await restart(session, cite(baseline, reason));
  assert.ok(!result.isError, text(result));
  assert.equal(details(result).status, "restarted", text(result));
  return details(result);
}

function view(h: Harness): { continuation: ContinuationView; text: string } {
  const continuation = buildContinuation(read(h));
  return { continuation, text: continuationStatusText(continuation) };
}

// ── Cases ───────────────────────────────────────────────────────────────────

describe("fresh restart authorization (#6)", () => {
  test("requires a renewed mandate, preserves stop evidence, and keeps dispatch fenced until the exact owner reconciles", async () => {
    const f = await managed();
    const first = mandate(f);
    assert.equal(first.revision, 1);
    reconcile(f);
    assert.equal(await ownerSpawn(f), undefined, "the reconciled owner could dispatch before the stop");

    const afterStop = stop(f, "operator stop before restart");
    assert.equal(afterStop.execution.state, "stopped", "no workers, so accounting is final");
    assert.equal(afterStop.execution.stop?.mandateRevisionAtStop, 1);

    const blockedOnOldApproval = await ownerSpawn(f);
    assert.equal(blockedOnOldApproval?.block, true, "a stopped implementation cannot resume on old approval");
    assert.match(blockedOnOldApproval?.reason ?? "", /stop/i);

    // The same mandate revision as at stop time is not a renewal; nothing is written.
    const refused = await restart(f.supervisor, cite(first, "same mandate must not restart"));
    assert.equal(refused.isError, true);
    assert.equal(details(refused).code, "conflict", text(refused));
    assert.match(text(refused), /renewed|renewal/i);
    assert.equal(details(refused).instruction, undefined, "a refusal issues no instruction");
    const afterRefusal = read(f.h);
    assert.equal(afterRefusal.revision, afterStop.revision, "a refused restart writes nothing");
    assert.deepEqual(afterRefusal.execution, afterStop.execution, "stop evidence and history are untouched");

    const renewed = mandate(f, [], {
      decisions: ["decision-use-existing-lifecycle-seam", "decision-renew-after-stop"],
      nextActions: ["complete the approved frontier after restart"],
    });
    assert.equal(renewed.revision, 2);

    // Supervisor-only and scope-free: foreign sessions, the owner, a worker,
    // and scope-bearing or pi-only inputs are refused without mutation.
    const foreign = await f.h.addSession({ id: "main-foreign", kind: "main" });
    const worker = await f.h.addSession({ id: "Orch.W", kind: "sub", parent: f.owner, agentName: "mp-worker" });
    f.sessions.push(foreign, worker);
    const renewalState = read(f.h);
    for (const caller of [foreign, f.owner, worker]) {
      const forbidden = await restart(caller, cite(renewed, `${caller.agentId} must not restart`));
      assert.equal(forbidden.isError, true, caller.agentId);
      assert.equal(details(forbidden).code, "forbidden", `${caller.agentId}: ${text(forbidden)}`);
      if (caller !== foreign) {
        assert.match(text(forbidden), /supervisor-only/, `${caller.agentId} gets pi's managed-child refusal`);
      }
    }
    for (const extra of [{ mandate: packet() }, { coordination_dir: f.h.coordinationDir }, { handover_id: "h-1" }]) {
      const scoped = await restart(f.supervisor, { ...cite(renewed, "scope-bearing restart"), ...extra });
      assert.equal(details(scoped).code, "forbidden", JSON.stringify(extra));
      assert.match(text(scoped), /accepts only implementation, expected_mandate_revision, expected_mandate_digest, and reason/);
    }
    const afterForbidden = read(f.h);
    assert.equal(afterForbidden.revision, renewalState.revision, "refused restarts write nothing");
    assert.equal(afterForbidden.execution.state, "stopped", "only the supervisor restart mutates execution");

    // The authorized restart cites the renewed mandate and archives the stop.
    const restarted = await restart(f.supervisor, cite(renewed, "supervisor authorized restart after renewal"));
    assert.ok(!restarted.isError, text(restarted));
    assert.equal(details(restarted).status, "restarted", text(restarted));
    const afterRestart = read(f.h);
    assert.equal(afterRestart.execution.state, "running");
    assert.equal(afterRestart.execution.stop, null);
    assert.equal(afterRestart.execution.shutdown, null);
    assert.equal(afterRestart.shutdown, null);
    assert.equal(afterRestart.execution.history.length, 1);
    const authorization = afterRestart.execution.history[0]!;
    assert.deepEqual(details(restarted).authorization, authorization);
    assert.match(authorization.authorizationId, /^restart-/);
    assert.equal(authorization.mandateRevision, 2);
    assert.equal(authorization.mandateDigest, renewed.digest);
    assert.equal(authorization.reason, "supervisor authorized restart after renewal");
    assert.equal(authorization.supervisorSessionId, f.supervisor.sessionId);
    assert.equal(authorization.supervisorSessionFile, f.supervisor.sessionFile);
    assert.deepEqual(authorization.priorStop, afterStop.execution.stop);
    assert.equal(authorization.priorShutdown, null, "omp's stop records no owner send; none is invented");
    assert.equal(authorization.priorAccounting?.kind, "final");
    assert.equal(authorization.priorAccounting?.workerCount, 0);

    // The one effect is the supervisor's instruction to the owner.
    const instruction = details(restarted).instruction;
    assert.ok(instruction, text(restarted));
    assert.equal(instruction.tool, "write");
    assert.equal(instruction.path, "agent://Orch");
    assert.match(instruction.content, /RESTART AUTHORIZED for implementation "impl-1"/);
    assert.match(instruction.content, /renewed mandate revision 2/);
    assert.ok(instruction.content.includes(renewed.digest), "the owner gets the exact digest to reconcile");
    assert.ok(
      instruction.content.includes(`\`${reconcileCommand("impl-1", 2, renewed.digest)}\``),
      "the owner gets the one bare reconcile command the fence lets through",
    );
    assert.match(instruction.content, /do not resume, retry, or re-message/i);
    assert.ok(text(restarted).includes("write agent://Orch"), "the text names the exact write");
    assert.ok(text(restarted).includes(instruction.content), "the text carries the exact message");
    assert.equal(sentCount(f), 0, "restart sends no message itself");
    assert.deepEqual(afterRestart.workers, {}, "restart launches nothing");

    // The continuation exposes the authorization for the next fresh context.
    const continuation = details(restarted).continuation;
    assert.equal(continuation.execution.restartHistory.count, 1);
    assert.equal(continuation.execution.restartHistory.items[0]?.mandateRevision, 2);
    assert.equal(continuation.execution.restartHistory.items[0]?.priorStop.requestedAt, afterStop.execution.stop?.requestedAt);
    assert.match(text(restarted), /Restart history: 1 authorization/);
    assert.match(text(restarted), /operator stop before restart/);

    // Restart does not authorize dispatch: the old reconciliation is stale.
    assert.equal(continuation.mandate.gate.status, "stale-reconciliation");
    assert.equal(continuation.mandate.gate.dispatchAllowed, false);
    assert.equal(continuation.approval.dispatchAuthorized, false);
    const blockedSpawn = await ownerSpawn(f);
    assert.equal(blockedSpawn?.block, true);
    assert.match(blockedSpawn?.reason ?? "", /mandate|reconcil/i);

    // The exact owner reconciles the renewed baseline; then dispatch is allowed.
    reconcile(f);
    assert.equal(read(f.h).mandate?.reconciliation?.baselineRevision, 2);
    assert.equal(await ownerSpawn(f), undefined);
    const finalState = read(f.h);
    assert.equal(finalState.execution.state, "running");
    assert.equal(finalState.execution.history.length, 1, "restart history is preserved");
  });
});

describe("fresh restart authorization (#6) — unresolved worker dispositions", () => {
  test("refuses restart until every unresolved run is assigned, then archives it unresolved without resending or losing its late result", async () => {
    const f = await managed();
    const { session, worker } = await startWorker(f, "long-worker");
    assert.equal(mandate(f, [worker.workerId]).revision, 1);
    reconcile(f);

    // The worker relay crossed the boundary with an unknown outcome: the run stays unresolved.
    stop(f, "stop with unresolved worker");
    uncertainWorkerSend(f, worker);
    const afterStop = read(f.h);
    assert.equal(afterStop.execution.state, "stop_requested", "the uncertain worker keeps the stop incomplete");
    assert.equal(afterStop.execution.stop?.mandateRevisionAtStop, 1);
    const disposition = afterStop.shutdown?.workers.find((entry) => entry.workerId === worker.workerId);
    assert.equal(disposition?.delivery?.state, "uncertain");
    assert.equal(disposition?.terminal, null);

    // A renewal that does not assign the unresolved (still running) run is
    // refused at mandate time, naming it, so no restart can cite it.
    const beforeRefusal = read(f.h);
    assert.throws(
      () =>
        mandate(f, [], {
          decisions: ["decision-use-existing-lifecycle-seam", "decision-renew-after-stop"],
          nextActions: ["complete the approved frontier after restart"],
        }),
      (error: unknown) =>
        error instanceof CoordinationError && error.code === "conflict" && error.message.includes(worker.workerId),
    );
    const afterRefusal = read(f.h);
    assert.equal(afterRefusal.revision, beforeRefusal.revision, "a refused mandate writes nothing");
    assert.deepEqual(afterRefusal.execution, afterStop.execution);
    assert.deepEqual(afterRefusal.shutdown, afterStop.shutdown, "the uncertain send is not reclaimed");

    // Assigning the exact unresolved run authorizes the restart.
    const assigned = mandate(f, [worker.workerId], {
      decisions: ["decision-use-existing-lifecycle-seam", "decision-renew-after-stop"],
      nextActions: ["account for the unresolved run and continue"],
    });
    assert.equal(assigned.revision, 2);
    const restarted = await restartOk(f.supervisor, assigned, "supervisor reconciled the unresolved run explicitly");
    const afterRestart = read(f.h);
    assert.equal(afterRestart.execution.state, "running");
    const authorization = afterRestart.execution.history[0]!;
    assert.equal(authorization.priorAccounting?.kind, "incomplete");
    assert.equal(authorization.priorAccounting?.workerCount, 1);
    const archived = authorization.priorAccounting?.dispositions ?? [];
    assert.deepEqual(
      archived.map((run) => [run.workerId, run.runId, run.disposition, run.deliveryState]),
      [[worker.workerId, worker.runId, "requested", "uncertain"]],
    );
    assert.match(archived[0]?.deliveryError ?? "", /simulated relay boundary failure/);
    assert.deepEqual(authorization.priorStop, afterStop.execution.stop);
    assert.equal(sentCount(f), 0, "restart does not message the worker");
    assert.doesNotMatch(restarted.instruction?.content ?? "", /agent:\/\/Orch\.long-worker/, "the worker is not re-messaged");
    assert.deepEqual(afterRestart.workers[worker.workerId], afterStop.workers[worker.workerId], "the same run, not resumed");

    // The late result of the archived run lands through the normal event path.
    f.h.emitLifecycle(session, "completed");
    await setImmediate();
    const afterLate = read(f.h);
    assert.equal(afterLate.workers[worker.workerId]?.status, "finished");
    const lateEvent = afterLate.events.find((event) => event.kind === "result" && event.workerId === worker.workerId);
    assert.ok(lateEvent, "the late result is preserved in the ledger");
    assert.equal(afterLate.execution.state, "running", "the late result does not reopen the stop");
    assert.equal(afterLate.execution.history.length, 1);
    assert.equal(afterLate.execution.history[0]?.priorAccounting?.kind, "incomplete");
    assert.equal(sentCount(f), 0, "a late result never causes a resend");
  });
});

describe("fresh restart authorization (#6) — no implicit restart", () => {
  test("never restarts stopped work through cancellation, reload, or owner replacement", async () => {
    const f = await managed();
    mandate(f);
    reconcile(f);
    // A prepared, acknowledged handover is in flight at the stop.
    const prepared = beginHandover({
      coordinationDir: f.h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: f.supervisor.sessionId,
      isSubagentProcess: false,
      reason: "fresh context",
    });
    const handoverId = prepared.handover!.id;
    recordReadyAck({ coordinationDir: f.h.coordinationDir, implementationId: IMPL, generation: 1, handoverId, checkpoint: "checkpoint" });
    const afterStop = stop(f, "implicit restart guard");
    assert.equal(afterStop.execution.state, "stopped");
    assert.deepEqual(afterStop.execution.history, []);

    // Cancelling the transfer is not a restart.
    const cancelled = cancelHandover({
      coordinationDir: f.h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: f.supervisor.sessionId,
      isSubagentProcess: false,
      handoverId,
    });
    assert.equal(cancelled.handover?.phase, "cancelled");
    assert.equal(cancelled.execution.state, "stopped");
    assert.deepEqual(cancelled.execution.history, []);

    // A supervisor reload rediscovers the registry but never restarts it or replays the stop.
    const reloaded = await reloadSupervisor(f);
    reloaded.tick();
    let current = read(f.h);
    assert.equal(current.execution.state, "stopped");
    assert.deepEqual(current.execution.history, []);
    assert.equal(sentCount(f), 0, "reload sends nothing");

    // Explicit owner replacement after an exit is not a restart either.
    markOwnerExited({
      coordinationDir: f.h.coordinationDir,
      implementationId: IMPL,
      generation: current.owner!.generation,
      sessionFile: current.owner!.sessionFile,
    });
    assert.throws(
      () =>
        beginOwnerReplacement({
          coordinationDir: f.h.coordinationDir,
          implementationId: IMPL,
          supervisorSessionId: f.supervisor.sessionId,
          supervisorSessionFile: f.supervisor.sessionFile,
          reason: "replace the exited owner",
        }),
      (error: unknown) => error instanceof CoordinationError && error.code === "conflict" && /stop/i.test(error.message),
    );
    current = read(f.h);
    assert.equal(current.execution.state, "stopped");
    assert.deepEqual(current.execution.history, []);
    assert.equal(current.owner?.status, "exited", "the exited owner is not resurrected");

    // An explicit restart with no active owner tells no one to resume.
    const renewed = mandate(f, [], { decisions: ["decision-use-existing-lifecycle-seam", "decision-renew"] });
    const restarted = await restartOk(reloaded, renewed, "restart with an exited owner");
    assert.equal(restarted.instruction, null, "an exited owner is never told to resume");
    assert.equal(read(f.h).owner?.status, "exited");
    assert.equal(sentCount(f), 0);
  });
});

describe("fresh restart authorization (#6) — reload on either side", () => {
  test("restarts after a reload that happened before the authorization", async () => {
    const { f } = await stoppedFixture("restart-reload-before stop");
    const renewed = mandate(f, [], {
      decisions: ["decision-use-existing-lifecycle-seam", "decision-renew-before-reload"],
      nextActions: ["restart after the reload"],
    });
    assert.equal(renewed.revision, 2);
    const reloaded = await reloadSupervisor(f);
    const restarted = await restartOk(reloaded, renewed, "restart after supervisor reload");
    assert.equal(restarted.instruction?.path, "agent://Orch");
    const afterRestart = read(f.h);
    assert.equal(afterRestart.execution.state, "running");
    assert.equal(afterRestart.execution.history[0]?.mandateRevision, 2);
    reconcile(f);
    assert.equal(evaluateMandate(read(f.h)).status, "reconciled");
    assert.equal(await ownerSpawn(f), undefined);
  });

  test("preserves the restart authorization across a reload that happened after it and keeps dispatch fenced", async () => {
    const { f } = await stoppedFixture("restart-reload-after stop");
    const renewed = mandate(f, [], {
      decisions: ["decision-use-existing-lifecycle-seam", "decision-renew-before-restart"],
      nextActions: ["restart then reload"],
    });
    await restartOk(f.supervisor, renewed, "restart before supervisor reload");
    const authorization = read(f.h).execution.history[0];

    const reloaded = await reloadSupervisor(f);
    reloaded.tick();
    const reloadedState = read(f.h);
    assert.equal(reloadedState.execution.state, "running");
    assert.deepEqual(reloadedState.execution.history, [authorization], "history survives the reload");
    assert.equal(sentCount(f), 0, "the reload replays no restart, stop, or dispatch message");

    // The supervisor's status projection, read through core after the reload.
    const { continuation: statusContinuation, text: statusText } = view(f.h);
    assert.equal(statusContinuation.execution.restartHistory.count, 1);
    assert.equal(statusContinuation.execution.restartHistory.items[0]?.authorizationId, authorization?.authorizationId);
    assert.match(statusText, /Restart history: 1 authorization/);
    assert.equal(statusContinuation.mandate.gate.status, "stale-reconciliation");
    assert.equal(statusContinuation.approval.dispatchAuthorized, false);
    const blocked = await ownerSpawn(f);
    assert.equal(blocked?.block, true);
    assert.match(blocked?.reason ?? "", /mandate|reconcil/i);

    reconcile(f);
    assert.equal(read(f.h).mandate?.reconciliation?.baselineRevision, 2);
  });
});

describe("fresh restart authorization (#6) — repeated and stale restart", () => {
  test("refuses stale/repeated restarts, preserves earlier history across a new stop, and requires yet another renewal", async () => {
    const { f } = await stoppedFixture("restart-repeat first stop");
    const renewed = mandate(f, [], {
      decisions: ["decision-use-existing-lifecycle-seam", "decision-first-renewal"],
      nextActions: ["restart once"],
    });
    await restartOk(f.supervisor, renewed, "restart-repeat first restart");

    // Restart while running is refused and adds no history.
    const beforeRepeat = read(f.h);
    const repeated = await restart(f.supervisor, cite(renewed, "repeated restart while running"));
    assert.equal(details(repeated).code, "conflict", text(repeated));
    assert.match(text(repeated), /not stopped/i);
    assert.equal(read(f.h).revision, beforeRepeat.revision, "a refused restart writes nothing");

    // A stale owner session (same agent id, other session file) cannot restart.
    const stale = await f.h.addSession({ id: "Orch", kind: "sub", parent: f.owner, agentName: "mp-orchestrator" });
    assert.notEqual(stale.sessionFile, f.owner.sessionFile);
    const staleRestart = await restart(stale, cite(renewed, "stale owner must not restart"));
    assert.equal(details(staleRestart).code, "forbidden", text(staleRestart));
    assert.equal(read(f.h).execution.history.length, 1);

    // A second stop preserves the earlier authorization and captures revision 2.
    const afterSecondStop = stop(f, "second stop after restart");
    assert.equal(afterSecondStop.execution.state, "stopped");
    assert.equal(afterSecondStop.execution.stop?.mandateRevisionAtStop, 2);
    assert.equal(afterSecondStop.execution.history.length, 1, "the earlier restart authorization is preserved");

    // The revision that authorized the first restart is not a renewal for the second stop.
    const sameRevision = await restart(f.supervisor, cite(renewed, "the first renewal cannot restart the second stop"));
    assert.equal(details(sameRevision).code, "conflict", text(sameRevision));
    assert.match(text(sameRevision), /renewal|renewed/i);
    assert.equal(read(f.h).execution.history.length, 1);

    const third = mandate(f, [], {
      decisions: ["decision-use-existing-lifecycle-seam", "decision-second-renewal"],
      nextActions: ["restart a second time"],
    });
    assert.equal(third.revision, 3);
    await restartOk(f.supervisor, third, "second authorized restart");
    const finalState = read(f.h);
    assert.equal(finalState.execution.state, "running");
    assert.deepEqual(finalState.execution.history.map((entry) => entry.mandateRevision), [2, 3], "both authorizations are retained");
    assert.equal(finalState.execution.history[1]?.priorStop.mandateRevisionAtStop, 2);
  });

  test("refuses a mismatched or missing mandate citation without mutation", async () => {
    const { f, baseline } = await stoppedFixture("citation stop");
    const renewed = mandate(f, [], { decisions: ["decision-use-existing-lifecycle-seam", "decision-renew"] });
    const before = read(f.h);
    const cases: Array<[Record<string, unknown>, string, RegExp]> = [
      [{ reason: "no citation" }, "invalid", /expectedMandateRevision and expectedMandateDigest/],
      [{ ...cite(renewed, "wrong digest"), expected_mandate_digest: baseline.digest }, "conflict", /baseline changed/i],
      [{ ...cite(renewed, "stale revision"), expected_mandate_revision: 1 }, "conflict", /baseline changed/i],
      [{ ...cite(renewed, ""), reason: undefined }, "invalid", /reason/i],
    ];
    for (const [params, code, message] of cases) {
      const refused = await restart(f.supervisor, params);
      assert.equal(details(refused).code, code, `${JSON.stringify(params)}: ${text(refused)}`);
      assert.match(text(refused), message);
    }
    assert.equal(read(f.h).revision, before.revision, "refused restarts write nothing");
  });
});

describe("fresh restart authorization (#6) — dispatch scope after restart", () => {
  test("limits dispatch to the renewed revision and the exact current owner identity", async () => {
    const { f, baseline: firstBaseline } = await stoppedFixture("scope stop");
    const renewed = mandate(f, [], {
      decisions: ["decision-use-existing-lifecycle-seam", "decision-scoped-renewal"],
      nextActions: ["dispatch only within the renewed frontier"],
    });
    await restartOk(f.supervisor, renewed, "scoped restart");
    const afterRestart = read(f.h);

    // Reconciliation must target the renewed revision: the old one conflicts and writes nothing.
    assert.throws(
      () =>
        reconcileMandate({
          coordinationDir: f.h.coordinationDir,
          implementationId: IMPL,
          generation: afterRestart.owner!.generation,
          sessionFile: f.owner.sessionFile,
          runtimeId: f.owner.agentId,
          expectedRevision: 1,
          expectedDigest: firstBaseline.digest,
        }),
      (error: unknown) =>
        error instanceof CoordinationError && error.code === "conflict" && /revision 2|current revision/i.test(error.message),
    );
    assert.equal(read(f.h).revision, afterRestart.revision, "a stale reconciliation writes nothing");

    // Generation, session file, and runtime id are all load-bearing.
    const generation = afterRestart.owner!.generation;
    assert.equal(canDispatch(afterRestart, generation + 1, "task").allowed, false, "a stale generation cannot dispatch");
    assert.equal(
      canDispatch(afterRestart, generation, "task", { sessionFile: `${f.owner.sessionFile}.other`, runtimeId: f.owner.agentId })
        .allowed,
      false,
      "a different session file cannot dispatch",
    );
    assert.equal(
      canDispatch(afterRestart, generation, "task", { sessionFile: f.owner.sessionFile, runtimeId: "some-other-agent" }).allowed,
      false,
      "a different runtime id cannot dispatch",
    );

    reconcile(f);
    assert.equal(read(f.h).mandate?.reconciliation?.baselineRevision, 2);
    assert.equal(await ownerSpawn(f), undefined);
    const { worker } = await startWorker(f, "scoped-worker");

    // A later contradictory renewal fences new dispatch again.
    const contradictory = setMandateBaseline({
      coordinationDir: f.h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: f.supervisor.sessionId,
      supervisorSessionFile: f.supervisor.sessionFile,
      packet: packet([worker.workerId], {
        frontierContractIds: ["contract-missing"],
        decisions: ["decision-use-existing-lifecycle-seam", "decision-scoped-renewal", "decision-narrow-scope"],
        nextActions: ["repair the frontier before dispatching"],
      }),
    });
    assert.ok(contradictory.conflicts.length > 0);
    assert.equal(evaluateMandate(read(f.h)).status, "conflicts");
    const blocked = await ownerSpawn(f);
    assert.equal(blocked?.block, true);
    assert.match(blocked?.reason ?? "", /mandate|conflict|frontier/i);

    // The repaired packet must still be reconciled by the exact owner.
    mandate(f, [worker.workerId], {
      decisions: ["decision-use-existing-lifecycle-seam", "decision-scoped-renewal", "decision-narrow-scope"],
      nextActions: ["continue inside the repaired frontier"],
    });
    assert.equal(evaluateMandate(read(f.h)).status, "stale-reconciliation");
    reconcile(f);
    assert.equal(evaluateMandate(read(f.h)).status, "reconciled");
  });
});

describe("fresh restart authorization (#6) — shutdown manifest projection", () => {
  test("labels the derived shutdown manifest as superseded instead of reporting it as the current stop", async () => {
    const { f, afterStop } = await stoppedFixture("manifest stop");
    const manifestPath = coordinationPaths(f.h.coordinationDir, IMPL).shutdownManifestPath;
    // The manifest is core's own derived file, written by `requestStop` above.
    const readManifest = (): ShutdownManifest => JSON.parse(readFileSync(manifestPath, "utf8"));
    const priorManifest = readManifest();
    assert.equal(priorManifest.stop.requestedAt, afterStop.execution.stop?.requestedAt);
    assert.match(view(f.h).text, /manifest projection current/);

    const renewed = mandate(f, [], {
      decisions: ["decision-use-existing-lifecycle-seam", "decision-manifest-renewal"],
      nextActions: ["restart after the manifest stop"],
    });
    const restarted = await restartOk(f.supervisor, renewed, "restart after a manifest stop");
    const authorization = read(f.h).execution.history[0]!;

    // Evidence stays on disk but is never presented as the current stop.
    assert.equal(readManifest().stop.requestedAt, priorManifest.stop.requestedAt);
    assert.equal(restarted.execution.shutdownAccounting, null, "no current stop accounting is claimed");
    const superseded = restarted.continuation.execution.supersededShutdownManifest;
    assert.equal(superseded?.path, manifestPath);
    assert.equal(superseded?.authorizationId, authorization.authorizationId);
    assert.equal(superseded?.restartAt, authorization.at);
    assert.equal(superseded?.stopRequestedAt, priorManifest.stop.requestedAt);
    assert.equal(superseded?.filePresent, true);
    assert.equal(restarted.continuation.shutdown, null);
    const after = view(f.h).text;
    assert.match(after, /superseded by restart authorization/i);
    assert.doesNotMatch(after, /manifest projection current/);
  });
});

describe("fresh restart authorization (#6) — legacy stop accounting", () => {
  test("reconstructs missing worker accounting before restarting a pre-v3 stopped registry", async () => {
    const f = await managed();
    const { worker } = await startWorker(f, "legacy-worker");
    mandate(f, [worker.workerId]);
    reconcile(f);
    stop(f, "legacy stop");
    const renewed = mandate(f, [worker.workerId], {
      decisions: ["decision-use-existing-lifecycle-seam", "decision-legacy-renewal"],
      nextActions: ["restart the legacy stop"],
    });
    assert.equal(renewed.revision, 2);

    // A pre-v3 stopped registry: inventory present, no shutdown accounting,
    // no restart history, no stop-time mandate revision. Its inventory holds a
    // second running run the renewal never saw (mandate time refuses a packet
    // that omits a running worker, so only legacy inventory can carry one).
    const statePath = coordinationPaths(f.h.coordinationDir, IMPL).statePath;
    const legacy = JSON.parse(readFileSync(statePath, "utf8"));
    legacy.version = 2;
    delete legacy.shutdown;
    delete legacy.verification;
    delete legacy.execution.history;
    delete legacy.execution.stop.mandateRevisionAtStop;
    legacy.mandate.baseline.setAt = legacy.execution.stop.requestedAt + 1;
    const lateId = `${worker.workerId}-late`;
    legacy.workers[lateId] = {
      ...legacy.workers[worker.workerId],
      workerId: lateId,
      runId: `${worker.runId}-late`,
      runtimeId: lateId,
      name: `${worker.name}-late`,
      sessionFile: `${worker.sessionFile}.late`,
    };
    writeFileSync(statePath, `${JSON.stringify(legacy, null, 2)}\n`, "utf8");
    const rawBefore = readFileSync(statePath, "utf8");

    const refused = await restart(f.supervisor, cite(renewed, "legacy restart must account for every running worker"));
    assert.equal(details(refused).code, "conflict", text(refused));
    assert.ok(text(refused).includes(lateId), `the refusal names the reconstructed worker:\n${text(refused)}`);
    assert.equal(readFileSync(statePath, "utf8"), rawBefore, "a refused legacy restart writes nothing");

    const reassigned = mandate(f, [worker.workerId, lateId], {
      decisions: ["decision-use-existing-lifecycle-seam", "decision-legacy-renewal"],
      nextActions: ["restart after reconstructing accounting"],
    });
    assert.equal(reassigned.revision, 3);
    await restartOk(f.supervisor, reassigned, "legacy restart with the reconstructed run assigned");
    const afterRestart = read(f.h);
    assert.equal(afterRestart.execution.state, "running");
    const accounting = afterRestart.execution.history[0]?.priorAccounting;
    assert.equal(accounting?.kind, "incomplete");
    assert.deepEqual(
      accounting?.dispositions.map((entry) => [entry.workerId, entry.runId, entry.disposition]).sort(),
      [
        [worker.workerId, worker.runId, "pending"],
        [lateId, `${worker.runId}-late`, "pending"],
      ].sort(),
      "the reconstructed runs are archived as unresolved dispositions",
    );
  });
});

describe("fresh restart authorization (#6) — archived stop evidence", () => {
  test("keeps stop-time references and per-run dispositions readable after restart and reload", async () => {
    const f = await managed();
    const live = await startWorker(f, "live-worker");
    const finished = await startWorker(f, "finished-worker");
    f.h.emitLifecycle(finished.session, "completed");
    await setImmediate();
    assert.equal(read(f.h).workers[finished.worker.workerId]?.status, "finished");
    mandate(f, [live.worker.workerId]);
    reconcile(f);

    const evidence: ShutdownEvidenceInput = {
      candidates: [
        { ref: "candidate-integrated", integrated: true, note: "merged before the stop" },
        { ref: "candidate-open", integrated: false },
      ],
      dirtyWorktrees: [{ path: "/tmp/restart-evidence-dirty", detail: "uncommitted change" }],
      checkGaps: ["final suite not rerun"],
      reviewGaps: ["Spec review pending"],
    };
    requestStop({
      coordinationDir: f.h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: f.supervisor.sessionId,
      supervisorSessionFile: f.supervisor.sessionFile,
      isSubagentProcess: false,
      reason: "stop with archived evidence",
      evidence,
    });
    uncertainWorkerSend(f, live.worker);
    assert.equal(read(f.h).execution.state, "stop_requested");

    const renewed = mandate(f, [live.worker.workerId], {
      decisions: ["decision-use-existing-lifecycle-seam", "decision-archive-evidence"],
      nextActions: ["restart with the archived evidence"],
    });
    await restartOk(f.supervisor, renewed, "restart preserves archived stop evidence");
    const accounting = read(f.h).execution.history[0]?.priorAccounting;
    assert.ok(accounting);
    assert.equal(accounting.kind, "incomplete");
    assert.deepEqual(accounting.evidence.candidates, [
      { ref: "candidate-integrated", integrated: true, note: "merged before the stop" },
      { ref: "candidate-open", integrated: false, note: null },
    ]);
    assert.deepEqual(accounting.evidence.dirtyWorktrees, [{ path: "/tmp/restart-evidence-dirty", detail: "uncommitted change" }]);
    assert.deepEqual(accounting.evidence.checkGaps, ["final suite not rerun"]);
    assert.deepEqual(accounting.evidence.reviewGaps, ["Spec review pending"]);
    const byWorker = Object.fromEntries(
      accounting.dispositions.map((entry) => [entry.workerId, [entry.disposition, entry.deliveryState, entry.terminalProvenance]]),
    );
    assert.deepEqual(byWorker, {
      [live.worker.workerId]: ["requested", "uncertain", null],
      [finished.worker.workerId]: ["terminal", null, "result_event"],
    });
    const finishedRun = accounting.dispositions.find((entry) => entry.workerId === finished.worker.workerId);
    assert.ok((finishedRun?.terminalAt ?? 0) > 0);
    assert.notEqual(finishedRun?.terminalResultEventId, null);

    // After a supervisor reload the archived evidence stays readable in the status projection.
    await reloadSupervisor(f);
    const { continuation: reloadedContinuation, text: statusText } = view(f.h);
    const archived = reloadedContinuation.execution.restartHistory.items[0]?.priorAccounting;
    assert.ok(archived);
    assert.deepEqual(archived.evidence.candidates, {
      integrated: ["candidate-integrated"],
      unintegrated: ["candidate-open"],
      omitted: 0,
    });
    assert.deepEqual(archived.evidence.dirtyWorktrees, ["/tmp/restart-evidence-dirty"]);
    assert.equal(archived.kind, "incomplete");
    assert.equal(archived.unresolvedCount, 1);
    assert.match(statusText, /Restart history: 1 authorization/);
    assert.match(statusText, /archived stop evidence: 1 integrated, 1 unintegrated candidate\(s\)/);
    assert.match(statusText, /1 dirty worktree\(s\)/);
    assert.match(statusText, /1 check gap\(s\)/);
    assert.match(statusText, /1 review gap\(s\)/);
    assert.ok(statusText.includes(live.worker.workerId), "the unresolved archived run stays visible");
  });
});

describe("fresh restart authorization (#6) — interrupted owner shutdown send", () => {
  test("archives an owner shutdown send left sending without resending, retrying, or resuming anything", async () => {
    const f = await managed();
    const { worker } = await startWorker(f, "interrupted-worker");
    assert.equal(mandate(f, [worker.workerId]).revision, 1);
    reconcile(f);

    // The supervisor crashed at the owner send boundary: `sending` is durable, no outcome is.
    stop(f, "supervisor died while telling the owner to stop");
    recordStopShutdown({
      coordinationDir: f.h.coordinationDir,
      implementationId: IMPL,
      state: "sending",
      targetSessionFile: f.owner.sessionFile,
    });
    const afterCrash = read(f.h);
    assert.equal(afterCrash.execution.state, "stop_requested", "the live worker keeps the stop incomplete");
    assert.equal(afterCrash.execution.shutdown?.state, "sending");
    assert.deepEqual(afterCrash.execution.history, []);

    const renewed = mandate(f, [worker.workerId], {
      decisions: ["decision-use-existing-lifecycle-seam", "decision-restart-after-crash"],
      nextActions: ["account for the interrupted run and continue"],
    });
    assert.equal(renewed.revision, 2);
    const restarted = await restartOk(f.supervisor, renewed, "supervisor authorized restart after the interrupted shutdown send");
    assert.doesNotMatch(restarted.instruction?.content ?? "", /STOP REQUESTED/, "the old stop is never re-sent");

    const afterRestart = read(f.h);
    assert.equal(afterRestart.execution.state, "running");
    assert.equal(afterRestart.execution.stop, null);
    assert.equal(afterRestart.execution.shutdown, null);
    const authorization = afterRestart.execution.history[0]!;
    assert.equal(authorization.priorStop.reason, "supervisor died while telling the owner to stop");
    assert.equal(authorization.priorStop.mandateRevisionAtStop, 1);
    assert.deepEqual(authorization.priorShutdown, {
      state: "sending",
      at: afterCrash.execution.shutdown?.at,
      targetSessionFile: f.owner.sessionFile,
      error: null,
    });
    assert.equal(authorization.priorAccounting?.kind, "incomplete");
    assert.deepEqual(
      authorization.priorAccounting?.dispositions.map((run) => [run.workerId, run.runId, run.disposition, run.deliveryState]),
      [[worker.workerId, worker.runId, "pending", null]],
      "the unresolved run is archived exactly as interrupted",
    );
    assert.equal(sentCount(f), 0, "restart sends nothing");
    assert.equal(afterRestart.workers[worker.workerId]?.runId, worker.runId, "the interrupted run is not replayed");
    assert.equal(afterRestart.workers[worker.workerId]?.status, "running", "the archived run is neither finished nor resumed");

    const { continuation, text: statusText } = view(f.h);
    assert.equal(continuation.execution.restartHistory.items[0]?.priorAccounting?.unresolvedCount, 1);
    assert.match(statusText, /Restart history: 1 authorization/);
    assert.match(statusText, /shutdown sending at/);
    assert.equal(continuation.approval.dispatchAuthorized, false, "dispatch stays fenced until reconciliation");
  });
});

describe("fresh restart authorization (#6) — consumed renewal after backup restore", () => {
  test("refuses an already-consumed renewal after a backup restore and requires a new renewed revision", async () => {
    const { f, baseline, afterStop } = await stoppedFixture("restart-consumed stop");
    assert.equal(afterStop.execution.stop?.mandateRevisionAtStop, baseline.revision);
    const renewal = mandate(f, [], { decisions: ["decision-use-existing-lifecycle-seam", "decision-first-renewal"] });
    assert.equal(renewal.revision, baseline.revision + 1);
    await restartOk(f.supervisor, renewal, "first restart consumes the renewal");
    const consumed = read(f.h).execution.history[0]!;
    assert.equal(consumed.mandateRevision, renewal.revision);

    // The rotated backup still holds the stopped registry, so a restore rewinds the stop.
    const paths = coordinationPaths(f.h.coordinationDir, IMPL);
    assert.ok(existsSync(paths.backupPath));
    const backupState = JSON.parse(readFileSync(paths.backupPath, "utf8")) as ImplementationState;
    assert.equal(backupState.execution.state, "stopped", "the backup carries the still-current first stop");
    restoreBackup({
      coordinationDir: f.h.coordinationDir,
      implementationId: IMPL,
      confirm: true,
      expectedSupervisorSessionId: f.supervisor.sessionId,
      expectedSupervisorSessionFile: f.supervisor.sessionFile,
    });
    const afterRestore = read(f.h);
    assert.equal(afterRestore.execution.state, "stopped");
    assert.equal(afterRestore.execution.stop?.mandateRevisionAtStop, baseline.revision);
    assert.deepEqual(afterRestore.execution.history.map((entry) => entry.authorizationId), [consumed.authorizationId]);
    assert.equal(afterRestore.mandate?.baseline?.revision, renewal.revision);

    // The consumed renewal still looks newer than the rewound stop, but it is refused.
    const reused = await restart(f.supervisor, cite(renewal, "reuse a consumed renewal"));
    assert.equal(details(reused).code, "conflict", text(reused));
    assert.match(text(reused), /consumed|already/i);
    assert.match(text(reused), /new renewed mandate revision/i);
    const afterRefusal = read(f.h);
    assert.equal(afterRefusal.revision, afterRestore.revision, "a refused restart writes nothing");
    assert.deepEqual(afterRefusal.execution, afterRestore.execution);

    const next = mandate(f, [], { decisions: ["decision-use-existing-lifecycle-seam", "decision-second-renewal"] });
    assert.equal(next.revision, renewal.revision + 1);
    await restartOk(f.supervisor, next, "second restart cites a new renewal");
    assert.deepEqual(
      read(f.h).execution.history.map((entry) => [entry.mandateRevision, entry.mandateDigest]),
      [
        [renewal.revision, renewal.digest],
        [next.revision, next.digest],
      ],
      "both authorizations stay in the append-only history",
    );
  });
});
