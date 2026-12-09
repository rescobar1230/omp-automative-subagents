/**
 * S2-02: the quiet-point predicate (Spec #44 stories 8, 9).
 *
 * Rule seam: `evaluateQuietPoint` over plain `ImplementationState` values built
 * in this file. Each case holds every condition except the one under test, so a
 * reason names exactly that condition.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type {
  HandoverRecord,
  ImplementationState,
  OwnerLease,
  StopShutdownRecord,
  WorkerRecord,
} from "../../src/core/coordination.ts";
import { evaluateQuietPoint, type QuietPoint } from "../../src/omp/succession-quiet.ts";

const AT = 1_700_000_000_000;

function owner(overrides: Partial<OwnerLease> = {}): OwnerLease {
  return {
    generation: 1,
    status: "active",
    name: "Owner",
    agent: "mp-orchestrator",
    runtimeId: "Owner",
    surface: "Owner",
    sessionFile: "/tmp/owner.jsonl",
    sessionId: "Owner",
    activityFile: null,
    contextStateFile: null,
    task: "own the implementation",
    loadout: null,
    startedAt: AT,
    ready: null,
    adoption: null,
    launchState: "sent",
    ownerIdentity: { agentId: "Owner", sessionFile: "/tmp/owner.jsonl", runtimeId: "rt-owner" },
    ...overrides,
  };
}

function worker(overrides: Partial<WorkerRecord> = {}): WorkerRecord {
  return {
    workerId: "Owner.W1",
    runId: "call-Owner.W1",
    runtimeId: "Owner.W1",
    name: "W1",
    agent: "mp-worker",
    task: "slice",
    surface: null,
    sessionFile: "/tmp/worker.jsonl",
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
    startedAt: AT,
    finishedAt: null,
    lastResultEventId: null,
    ...overrides,
  };
}

function handover(phase: HandoverRecord["phase"], overrides: Partial<HandoverRecord> = {}): HandoverRecord {
  return {
    id: `handover-${phase}`,
    phase,
    origin: "manual",
    reason: null,
    fromGeneration: 1,
    toGeneration: 2,
    requestedAt: AT,
    updatedAt: AT,
    checkpointPath: "/tmp/checkpoint.md",
    fromOwner: owner(),
    toOwner: null,
    readyAck: null,
    adoptionAck: null,
    error: null,
    ...overrides,
  };
}

function stopShutdown(state: StopShutdownRecord["state"]): StopShutdownRecord {
  return { state, at: AT, targetSessionFile: "/tmp/owner.jsonl", error: null };
}

function state(overrides: Partial<ImplementationState> = {}): ImplementationState {
  return {
    version: 7,
    implementationId: "impl-1",
    coordinationDir: "/tmp/coordination",
    supervisorSessionId: "main",
    supervisorSessionFile: "/tmp/main.jsonl",
    supervisorChain: null,
    checkpointDir: null,
    deferUserQuestions: false,
    createdAt: AT,
    updatedAt: AT,
    generationHighWater: 2,
    revision: 1,
    execution: { state: "running", stop: null, shutdown: null, history: [], updatedAt: AT },
    shutdown: null,
    verification: null,
    mandate: null,
    runtimeError: null,
    owner: owner(),
    previousOwners: [],
    workers: {},
    handover: null,
    contextHandover: null,
    handoverHistory: [],
    events: [],
    lastError: null,
    ...overrides,
  };
}

function stoppedState(
  overrides: Partial<ImplementationState> = {},
  shutdown: StopShutdownRecord | null = null,
  executionState: "stop_requested" | "stopped" = "stopped",
) {
  return state({
    execution: {
      state: executionState,
      stop: {
        supervisorSessionId: "main",
        supervisorSessionFile: "/tmp/main.jsonl",
        reason: "operator stop",
        requestedAt: AT,
        mandateRevisionAtStop: null,
        issuedWorkerPaths: [],
      },
      shutdown,
      history: [],
      updatedAt: AT,
    },
    ...overrides,
  });
}

function reasonMatching(point: QuietPoint, pattern: RegExp): string {
  assert.equal(point.quiet, false, `expected a blocked quiet point, got ${JSON.stringify(point)}`);
  const reason = point.reasons.find((entry) => pattern.test(entry));
  assert.ok(reason, `no reason matched ${pattern}: ${JSON.stringify(point.reasons)}`);
  return reason;
}

describe("quiet point (stories 8, 9)", () => {
  test("holds only when the turn ended, no handover, no reservation, no pending stop and no running workers (stories 8, 9)", () => {
    const point = evaluateQuietPoint({ turnEnded: true, states: [state()], unspawnedReservationIds: [] });
    assert.deepEqual(point, { quiet: true, reasons: [] });
  });

  test("a supervisor turn that has not ended blocks and says so (story 8)", () => {
    const point = evaluateQuietPoint({ turnEnded: false, states: [state()], unspawnedReservationIds: [] });
    assert.match(reasonMatching(point, /turn/), /quiet point/);
  });

  test("a prepared handover waits and names the registry and handover (story 9)", () => {
    const point = evaluateQuietPoint({
      turnEnded: true,
      states: [state({ handover: handover("prepared") })],
      unspawnedReservationIds: [],
    });
    const reason = reasonMatching(point, /prepared/);
    assert.match(reason, /impl-1/);
    assert.match(reason, /handover-prepared/);
  });

  test("a committed handover waits and names the registry and handover (story 9)", () => {
    const point = evaluateQuietPoint({
      turnEnded: true,
      states: [
        state({
          handover: handover("committed", {
            readyAck: {
              handoverId: "handover-committed",
              generation: 2,
              checkpointPath: "/tmp/checkpoint.md",
              summary: null,
              pendingWork: null,
              acknowledgedAt: AT,
              runtimePid: 1,
            },
          }),
        }),
      ],
      unspawnedReservationIds: [],
    });
    const reason = reasonMatching(point, /committed/);
    assert.match(reason, /impl-1/);
    assert.match(reason, /handover-committed/);
  });

  test("a cancelled or adopted handover does not block (story 9)", () => {
    for (const phase of ["cancelled", "adopted"] as const) {
      const point = evaluateQuietPoint({
        turnEnded: true,
        states: [state({ handover: handover(phase) })],
        unspawnedReservationIds: [],
      });
      assert.equal(point.quiet, true, phase);
    }
  });

  test("an open establishment reservation waits and names the registry (story 9)", () => {
    const point = evaluateQuietPoint({
      turnEnded: true,
      states: [state({ owner: null })],
      unspawnedReservationIds: ["impl-1"],
    });
    const reason = reasonMatching(point, /reservation/);
    assert.match(reason, /impl-1/);
  });

  test("a settled stop without delivery evidence does not wait; stop_requested and sending still do (story 9, issue 72)", () => {
    const settled = evaluateQuietPoint({
      turnEnded: true,
      states: [stoppedState()],
      unspawnedReservationIds: [],
    });
    assert.equal(settled.quiet, true, "stopped with final accounting and no delivery evidence no longer blocks");

    const requested = evaluateQuietPoint({
      turnEnded: true,
      states: [stoppedState({}, null, "stop_requested")],
      unspawnedReservationIds: [],
    });
    const requestedReason = reasonMatching(requested, /stop_requested/);
    assert.match(requestedReason, /impl-1/);
    assert.ok(requestedReason.includes("write agent://Owner"), "an undelivered stop names the exact write");
    assert.ok(requestedReason.includes("STOP REQUESTED for implementation"), "and quotes the exact message");

    const requestedDelivered = evaluateQuietPoint({
      turnEnded: true,
      states: [stoppedState({}, stopShutdown("delivered"), "stop_requested")],
      unspawnedReservationIds: [],
    });
    assert.match(reasonMatching(requestedDelivered, /stop_requested/), /impl-1/);

    const sending = evaluateQuietPoint({
      turnEnded: true,
      states: [stoppedState({}, stopShutdown("sending"))],
      unspawnedReservationIds: [],
    });
    const sendingReason = reasonMatching(sending, /stop awaiting owner delivery/);
    assert.match(sendingReason, /sending/);

    for (const delivered of ["delivered", "failed", "uncertain", "not_sent"] as const) {
      const point = evaluateQuietPoint({
        turnEnded: true,
        states: [stoppedState({}, stopShutdown(delivered))],
        unspawnedReservationIds: [],
      });
      assert.equal(point.quiet, true, delivered);
    }
  });

  test("a running owner with a running worker waits and names the worker (story 8)", () => {
    const point = evaluateQuietPoint({
      turnEnded: true,
      states: [state({ workers: { "Owner.W1": worker() } })],
      unspawnedReservationIds: [],
    });
    const reason = reasonMatching(point, /running worker/);
    assert.match(reason, /impl-1/);
    assert.match(reason, /Owner\.W1/);
  });

  test("a finished worker or a non-active owner does not block (story 8)", () => {
    const finished = evaluateQuietPoint({
      turnEnded: true,
      states: [state({ workers: { "Owner.W1": worker({ status: "finished", finishedAt: AT }) } })],
      unspawnedReservationIds: [],
    });
    assert.equal(finished.quiet, true);

    const exited = evaluateQuietPoint({
      turnEnded: true,
      states: [state({ owner: owner({ status: "exited" }), workers: { "Owner.W1": worker() } })],
      unspawnedReservationIds: [],
    });
    assert.equal(exited.quiet, true, "only a running owner's workers block");
  });

  test("every unmet condition contributes its own reason (stories 8, 9)", () => {
    const point = evaluateQuietPoint({
      turnEnded: false,
      states: [
        state({ workers: { "Owner.W1": worker() } }),
        state({ implementationId: "impl-2", handover: handover("prepared") }),
        stoppedState({ implementationId: "impl-3" }, stopShutdown("sending")),
      ],
      unspawnedReservationIds: ["impl-4"],
    });
    assert.equal(point.quiet, false);
    assert.equal(point.reasons.length, 5);
    for (const pattern of [/turn/, /Owner\.W1/, /impl-2/, /impl-3/, /impl-4/]) {
      assert.ok(point.reasons.some((reason) => pattern.test(reason)), `${pattern}: ${JSON.stringify(point.reasons)}`);
    }
  });
});
