/**
 * B2: worker inventory from `task:subagent:lifecycle` and the owner's
 * `before_subagent_spawn` gates.
 * Seam: fake host `emitLifecycle` (direct parent only) and
 * `fire("before_subagent_spawn")`; preconditions and assertions go through
 * `src/core`.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { setImmediate } from "node:timers/promises";

import {
  beginHandover,
  establishImplementation,
  ownerFromInput,
  readImplementation,
  reconcileMandate,
  requestStop,
  setMandateBaseline,
  type ImplementationState,
} from "../../src/core/coordination.ts";
import { projectStatus } from "../../src/core/projection.ts";
import { SUBAGENT_LIFECYCLE_CHANNEL, type SubagentLifecycleEvent } from "../../src/omp/host.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";

const IMPL = "impl-1";

function establish(h: Harness, supervisor: FakeSession, owner: FakeSession, implementationId = IMPL) {
  return establishImplementation({
    coordinationDir: h.coordinationDir,
    implementationId,
    supervisorSessionId: supervisor.sessionId,
    supervisorSessionFile: supervisor.sessionFile,
    owner: ownerFromInput(
      {
        generation: 1,
        name: owner.agentName,
        agent: "mp-orchestrator",
        runtimeId: owner.agentId,
        surface: owner.agentId,
        sessionFile: owner.sessionFile,
        sessionId: owner.sessionId,
        activityFile: null,
        contextStateFile: null,
        task: "brief",
        loadout: null,
        ownerIdentity: { agentId: owner.agentId, sessionFile: owner.sessionFile, runtimeId: "rt-owner" },
      },
      1_700_000_000_000,
    ),
  });
}

function registry(h: Harness): ImplementationState {
  const state = readImplementation(h.coordinationDir, IMPL);
  assert.ok(state, "registry exists");
  return state;
}

/** Capture `console.error` lines (the lifecycle handler logs refusals there). */
function captureErrors(): { lines: string[]; restore(): void } {
  const original = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  return {
    lines,
    restore() {
      console.error = original;
    },
  };
}

describe("worker lifecycle in the owner session", () => {
  let h: Harness;
  let main: FakeSession;
  let owner: FakeSession;

  beforeEach(async () => {
    h = await createHarness();
    main = await h.addSession({ id: "main", kind: "main" });
    owner = await h.addSession({ id: "Orch", kind: "sub", parent: main, agentName: "mp-orchestrator" });
    establish(h, main, owner);
  });
  afterEach(() => h.dispose());

  test("a started child is registered as a running worker with its omp identity", async () => {
    const worker = await h.addSession({ id: "Orch.Builder", kind: "sub", parent: owner, agentName: "mp-worker" });
    h.emitLifecycle(worker, "started");
    await setImmediate();

    const record = registry(h).workers["Orch.Builder"];
    assert.ok(record, "worker registered");
    assert.equal(record.status, "running");
    assert.equal(record.runId, "call-Orch.Builder");
    assert.equal(record.runtimeId, "Orch.Builder");
    assert.equal(record.name, "Builder");
    assert.equal(record.agent, "mp-worker");
    assert.equal(record.sessionFile, worker.sessionFile);
    assert.equal(record.ownerGeneration, 1);
    assert.equal(record.surface, null);
    assert.equal(record.interactive, null);
    assert.equal(record.cli, null);
    assert.equal(record.sentinelFile, null);
    assert.equal(record.entryCountAtRunStart, null);
    assert.equal(record.loadout, null);
    assert.equal(record.finishedAt, null);
  });

  test("a completed child finishes its run and records the run's result event", async () => {
    const worker = await h.addSession({ id: "Orch.Builder", kind: "sub", parent: owner, agentName: "mp-worker" });
    h.emitLifecycle(worker, "started");
    await setImmediate();
    h.emitLifecycle(worker, "completed");
    await setImmediate();

    const state = registry(h);
    const record = state.workers["Orch.Builder"];
    assert.equal(record?.status, "finished");
    assert.equal(typeof record?.finishedAt, "number");
    assert.equal(record?.lastResultEventId, "result:Orch.Builder:call-Orch.Builder");
    const event = state.events.find((e) => e.id === "result:Orch.Builder:call-Orch.Builder");
    assert.ok(event, "result event recorded");
    assert.equal(event.kind, "result");
    assert.equal(event.workerId, "Orch.Builder");
    assert.equal(event.runId, "call-Orch.Builder");
    assert.equal(event.name, "Builder");
    assert.equal(event.ownerGeneration, 1);
    assert.equal(event.payload.status, "completed");

    // A repeated terminal event for the finished run is a no-op.
    const errors = captureErrors();
    try {
      h.emitLifecycle(worker, "completed");
      await setImmediate();
    } finally {
      errors.restore();
    }
    assert.equal(registry(h).revision, state.revision);
    assert.deepEqual(errors.lines, []);
  });

  for (const status of ["failed", "aborted"] as const) {
    test(`a ${status} child finishes its run with ${status} result evidence`, async () => {
      const worker = await h.addSession({ id: "Orch.Builder", kind: "sub", parent: owner, agentName: "mp-worker" });
      h.emitLifecycle(worker, "started");
      await setImmediate();
      h.emitLifecycle(worker, status);
      await setImmediate();

      const state = registry(h);
      assert.equal(state.workers["Orch.Builder"]?.status, "finished");
      const event = state.events.find((e) => e.id === "result:Orch.Builder:call-Orch.Builder");
      assert.equal(event?.payload.status, status);
    });
  }

  test("a recorded result is claimed and finalized as delivered at once, with no re-injected message", async () => {
    const worker = await h.addSession({ id: "Orch.Builder", kind: "sub", parent: owner, agentName: "mp-worker" });
    h.emitLifecycle(worker, "started");
    await setImmediate();
    h.emitLifecycle(worker, "completed");
    await setImmediate();

    const state = registry(h);
    const event = state.events.find((e) => e.id === "result:Orch.Builder:call-Orch.Builder");
    assert.equal(event?.state, "delivered", "omp delivers the result natively; the ledger records it as delivered");
    assert.equal(event?.claim, null);
    assert.equal(event?.attempts, 1);
    assert.equal(event?.lastDeliveredGeneration, 1);
    assert.equal(typeof event?.deliveredAt, "number");
    const projected = projectStatus(state).events;
    assert.equal(projected.pending, 0, "status no longer counts the result as pending");
    assert.equal(projected.claimed, 0);
    assert.equal(projected.delivered, 1);
    assert.deepEqual(owner.sent, [], "the adapter never re-injects the result with sendMessage");
    assert.deepEqual(main.sent, []);
  });

  test("a result recorded while delivery is fenced stays pending", async () => {
    const worker = await h.addSession({ id: "Orch.Builder", kind: "sub", parent: owner, agentName: "mp-worker" });
    h.emitLifecycle(worker, "started");
    await setImmediate();
    beginHandover({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      isSubagentProcess: false,
      reason: "context",
    });
    h.emitLifecycle(worker, "completed");
    await setImmediate();

    const event = registry(h).events.find((e) => e.id === "result:Orch.Builder:call-Orch.Builder");
    assert.equal(event?.state, "pending", "core withholds delivery during a prepared handover");
    assert.deepEqual(owner.sent, []);
  });

  test("a new run of a known worker gets a distinct run id and a late result of the old run is refused", async () => {
    const worker = await h.addSession({ id: "Orch.Builder", kind: "sub", parent: owner, agentName: "mp-worker" });
    h.emitLifecycle(worker, "started");
    await setImmediate();
    h.emitLifecycle(worker, "completed");
    await setImmediate();
    // The harness reuses one run id per child; a second run is emitted on the
    // owner's bus directly with its own parent tool call.
    const secondRun: SubagentLifecycleEvent = {
      id: worker.agentId,
      agent: worker.agentName,
      parentToolCallId: "call-second-run",
      detached: false,
      agentSource: "project",
      status: "started",
      sessionFile: worker.sessionFile,
      index: 0,
    };
    owner.emit(SUBAGENT_LIFECYCLE_CHANNEL, secondRun);
    await setImmediate();

    let record = registry(h).workers["Orch.Builder"];
    assert.equal(record?.runId, "call-second-run#r1", "the adapter mints the new run's id from its call id and revival count");
    assert.equal(record?.status, "running");
    assert.equal(record?.finishedAt, null);
    assert.equal(record?.lastResultEventId, null);

    const errors = captureErrors();
    try {
      owner.emit(SUBAGENT_LIFECYCLE_CHANNEL, { ...secondRun, parentToolCallId: "call-Orch.Builder", status: "completed" });
      await setImmediate();
    } finally {
      errors.restore();
    }
    record = registry(h).workers["Orch.Builder"];
    assert.equal(record?.status, "running", "the old run's terminal event does not finish the new run");
    assert.equal(registry(h).events.length, 1, "no result evidence is recorded for the stale run");
    assert.equal(errors.lines.length, 1);
    assert.match(errors.lines[0] ?? "", /run/);

    owner.emit(SUBAGENT_LIFECYCLE_CHANNEL, { ...secondRun, status: "completed" });
    await setImmediate();
    record = registry(h).workers["Orch.Builder"];
    assert.equal(record?.status, "finished");
    assert.equal(record?.lastResultEventId, "result:Orch.Builder:call-second-run#r1");
  });

  test("each warm revival with the original parentToolCallId is a new run with its own run id and result event", async () => {
    const worker = await h.addSession({ id: "Orch.Builder", kind: "sub", parent: owner, agentName: "mp-worker" });
    h.emitLifecycle(worker, "started");
    await setImmediate();
    h.emitLifecycle(worker, "completed");
    await setImmediate();

    // Real omp (lifecycle probe, run C): `write agent://` revives a parked
    // agent, and every revival repeats the original parentToolCallId and index.
    const warm: SubagentLifecycleEvent = {
      id: worker.agentId,
      agent: worker.agentName,
      parentToolCallId: "call-Orch.Builder",
      detached: false,
      agentSource: "project",
      status: "started",
      sessionFile: worker.sessionFile,
      index: 0,
    };
    const errors = captureErrors();
    try {
      for (const n of [1, 2]) {
        owner.emit(SUBAGENT_LIFECYCLE_CHANNEL, warm);
        await setImmediate();
        let record = registry(h).workers["Orch.Builder"];
        assert.equal(record?.status, "running", `revival ${n} re-opens the worker`);
        assert.equal(record?.runId, `call-Orch.Builder#r${n}`, `revival ${n} is a distinct run`);
        assert.equal(record?.lastResultEventId, null);

        // A repeated started while the run is running changes nothing.
        const before = registry(h).revision;
        owner.emit(SUBAGENT_LIFECYCLE_CHANNEL, warm);
        await setImmediate();
        assert.equal(registry(h).revision, before, "a repeated started is a no-op");

        owner.emit(SUBAGENT_LIFECYCLE_CHANNEL, { ...warm, status: "completed" });
        await setImmediate();
        record = registry(h).workers["Orch.Builder"];
        assert.equal(record?.status, "finished", `revival ${n}'s terminal event finishes its run`);
        assert.equal(record?.lastResultEventId, `result:Orch.Builder:call-Orch.Builder#r${n}`);
      }
    } finally {
      errors.restore();
    }
    assert.deepEqual(errors.lines, []);
    const state = registry(h);
    assert.deepEqual(Object.keys(state.workers), ["Orch.Builder"], "no second worker is registered");
    assert.deepEqual(
      state.events.map((event) => [event.id, event.runId, event.payload.status]),
      [
        ["result:Orch.Builder:call-Orch.Builder", "call-Orch.Builder", "completed"],
        ["result:Orch.Builder:call-Orch.Builder#r1", "call-Orch.Builder#r1", "completed"],
        ["result:Orch.Builder:call-Orch.Builder#r2", "call-Orch.Builder#r2", "completed"],
      ],
      "each run's terminal status has its own result event",
    );
  });

  test("the stop relay to a revived run is claimable", async () => {
    const worker = await h.addSession({ id: "Orch.Builder", kind: "sub", parent: owner, agentName: "mp-worker" });
    h.emitLifecycle(worker, "started");
    await setImmediate();
    h.emitLifecycle(worker, "completed");
    await setImmediate();
    requestStop({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      isSubagentProcess: false,
      reason: "operator stop",
    });
    // A warm revival crosses the stop: the revived run is unresolved again.
    owner.emit(SUBAGENT_LIFECYCLE_CHANNEL, {
      id: worker.agentId,
      agent: worker.agentName,
      parentToolCallId: "call-Orch.Builder",
      detached: false,
      agentSource: "project",
      status: "started",
      sessionFile: worker.sessionFile,
      index: 0,
    } satisfies SubagentLifecycleEvent);
    await setImmediate();
    assert.equal(registry(h).workers["Orch.Builder"]?.runId, "call-Orch.Builder#r1");

    const input = { path: `agent://${worker.agentId}`, content: "STOP REQUESTED" };
    const decision = await owner.fire("tool_call", { toolName: "write", toolCallId: "relay-revived", input });
    assert.equal(decision, undefined, "the revived run's shutdown send is claimed, not refused as already terminal");
    const disposition = registry(h).shutdown?.workers.find((entry) => entry.runId === "call-Orch.Builder#r1");
    assert.equal(disposition?.delivery?.state, "sending");
  });

  test("a cold revival started with no parentToolCallId is a new run of the known worker, and its terminal event finishes it", async () => {
    const worker = await h.addSession({ id: "Orch.Builder", kind: "sub", parent: owner, agentName: "mp-worker" });
    h.emitLifecycle(worker, "started");
    await setImmediate();
    h.emitLifecycle(worker, "aborted");
    await setImmediate();
    assert.equal(registry(h).workers["Orch.Builder"]?.status, "finished");

    // Real omp (lifecycle probe, run B): a killed agent revived by
    // `write agent://` re-emits started, and later its terminal status, with
    // parentToolCallId undefined.
    const revival: SubagentLifecycleEvent = {
      id: worker.agentId,
      agent: worker.agentName,
      parentToolCallId: undefined,
      detached: false,
      agentSource: "project",
      status: "started",
      sessionFile: worker.sessionFile,
      index: 0,
    };
    const errors = captureErrors();
    try {
      owner.emit(SUBAGENT_LIFECYCLE_CHANNEL, revival);
      await setImmediate();
      let state = registry(h);
      assert.deepEqual(Object.keys(state.workers), ["Orch.Builder"], "no second worker is registered");
      let record = state.workers["Orch.Builder"];
      assert.equal(record?.status, "running", "the revival re-opens the worker");
      assert.equal(record?.runId, "call-Orch.Builder#r1", "the revived run's id is minted from the recorded base");
      assert.equal(record?.finishedAt, null);
      assert.equal(record?.lastResultEventId, null);

      owner.emit(SUBAGENT_LIFECYCLE_CHANNEL, { ...revival, status: "completed" });
      await setImmediate();
      state = registry(h);
      record = state.workers["Orch.Builder"];
      assert.equal(record?.status, "finished", "the undefined-call terminal event finishes the revived run");
      assert.equal(record?.runId, "call-Orch.Builder#r1");
      assert.equal(record?.lastResultEventId, "result:Orch.Builder:call-Orch.Builder#r1");
      assert.deepEqual(Object.keys(state.workers), ["Orch.Builder"]);
      assert.deepEqual(
        state.events.map((event) => [event.id, event.payload.status]),
        [
          ["result:Orch.Builder:call-Orch.Builder", "aborted"],
          ["result:Orch.Builder:call-Orch.Builder#r1", "completed"],
        ],
        "the revived run's terminal status gets its own result event",
      );
    } finally {
      errors.restore();
    }
    assert.deepEqual(errors.lines, []);
  });

  test("a started with no parentToolCallId for a running worker changes nothing, and for an unknown child registers nothing", async () => {
    const worker = await h.addSession({ id: "Orch.Builder", kind: "sub", parent: owner, agentName: "mp-worker" });
    h.emitLifecycle(worker, "started");
    await setImmediate();
    const before = registry(h).revision;
    const stranger = await h.addSession({ id: "Orch.Unknown", kind: "sub", parent: owner, agentName: "mp-worker" });
    const base = {
      agent: "mp-worker",
      parentToolCallId: undefined,
      detached: false,
      agentSource: "project",
      index: 5,
    };
    const errors = captureErrors();
    try {
      assert.doesNotThrow(() => {
        owner.emit(SUBAGENT_LIFECYCLE_CHANNEL, { ...base, id: worker.agentId, status: "started", sessionFile: worker.sessionFile });
        owner.emit(SUBAGENT_LIFECYCLE_CHANNEL, { ...base, id: stranger.agentId, status: "started", sessionFile: stranger.sessionFile });
        owner.emit(SUBAGENT_LIFECYCLE_CHANNEL, { ...base, id: stranger.agentId, status: "aborted", sessionFile: stranger.sessionFile });
      });
      await setImmediate();
    } finally {
      errors.restore();
    }
    const state = registry(h);
    assert.equal(state.revision, before, "no registry write");
    assert.deepEqual(Object.keys(state.workers), ["Orch.Builder"], "an unknown child with no run id is never registered");
    assert.equal(state.workers["Orch.Builder"]?.runId, "call-Orch.Builder");
    assert.equal(state.events.length, 0);
  });

  test("the supervisor ignores the owner's lifecycle and a worker ignores its own children's", async () => {
    const worker = await h.addSession({ id: "Orch.Builder", kind: "sub", parent: owner, agentName: "mp-worker" });
    h.emitLifecycle(worker, "started");
    await setImmediate();
    const grandchild = await h.addSession({ id: "Orch.Builder.Helper", kind: "sub", parent: worker });
    const before = registry(h).revision;

    // The owner's terminal status is exit evidence in the supervisor (D5), so
    // only its `started` is emitted here: worker inventory is never touched.
    h.emitLifecycle(owner, "started");
    h.emitLifecycle(grandchild, "started");
    await setImmediate();
    h.emitLifecycle(grandchild, "completed");
    await setImmediate();

    const state = registry(h);
    assert.deepEqual(Object.keys(state.workers), ["Orch.Builder"]);
    assert.equal(state.events.length, 0);
    assert.equal(state.revision, before, "no registry write");
  });

  test("an owner records only into its own implementation", async () => {
    const otherMain = await h.addSession({ id: "main2", kind: "main" });
    const otherOwner = await h.addSession({ id: "Orch2", kind: "sub", parent: otherMain });
    establish(h, otherMain, otherOwner, "impl-2");
    const otherWorker = await h.addSession({ id: "Orch2.Builder", kind: "sub", parent: otherOwner });
    h.emitLifecycle(otherWorker, "started");
    await setImmediate();

    assert.deepEqual(Object.keys(registry(h).workers), []);
    assert.deepEqual(Object.keys(readImplementation(h.coordinationDir, "impl-2")?.workers ?? {}), ["Orch2.Builder"]);
  });

  test("a registry refusal is logged, not thrown, and records nothing", async () => {
    requestStop({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      isSubagentProcess: false,
      reason: "operator stop",
    });
    const worker = await h.addSession({ id: "Orch.Late", kind: "sub", parent: owner });
    const errors = captureErrors();
    try {
      h.emitLifecycle(worker, "started");
      await setImmediate();
    } finally {
      errors.restore();
    }
    assert.equal(registry(h).workers["Orch.Late"], undefined);
    assert.equal(errors.lines.length, 1);
    assert.match(errors.lines[0] ?? "", /Orch\.Late.*stop/is);
  });

  test("a terminal result during a stop completes shutdown accounting for that run", async () => {
    const worker = await h.addSession({ id: "Orch.Builder", kind: "sub", parent: owner, agentName: "mp-worker" });
    h.emitLifecycle(worker, "started");
    await setImmediate();
    const stopped = requestStop({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      isSubagentProcess: false,
      reason: "operator stop",
    });
    assert.equal(stopped.state.execution.state, "stop_requested");

    h.emitLifecycle(worker, "completed");
    await setImmediate();

    const state = registry(h);
    assert.equal(state.execution.state, "stopped");
    const disposition = state.shutdown?.workers.find((entry) => entry.runId === "call-Orch.Builder");
    assert.equal(disposition?.terminal?.provenance, "result_event");
    assert.equal(disposition?.terminal?.resultEventId, "result:Orch.Builder:call-Orch.Builder");
  });
});

describe("worker dispatch gate in the owner session", () => {
  let h: Harness;
  let main: FakeSession;
  let owner: FakeSession;
  const spawn = { agent: "mp-worker" };

  beforeEach(async () => {
    h = await createHarness();
    main = await h.addSession({ id: "main", kind: "main" });
    owner = await h.addSession({ id: "Orch", kind: "sub", parent: main, agentName: "mp-orchestrator" });
    establish(h, main, owner);
  });
  afterEach(() => h.dispose());

  test("a running owner may spawn", async () => {
    assert.equal(await owner.fire("before_subagent_spawn", spawn), undefined);
  });

  test("an unmanaged session is never blocked", async () => {
    const stranger = await h.addSession({ id: "Other", kind: "sub", parent: main });
    requestStop({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      isSubagentProcess: false,
    });
    assert.equal(await stranger.fire("before_subagent_spawn", spawn), undefined);
  });

  test("after a stop the owner's spawn is refused with the stop reason and no worker is registered", async () => {
    const worker = await h.addSession({ id: "Orch.Builder", kind: "sub", parent: owner, agentName: "mp-worker" });
    h.emitLifecycle(worker, "started");
    await setImmediate();
    h.emitLifecycle(worker, "completed");
    await setImmediate();
    const stopped = requestStop({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      isSubagentProcess: false,
      reason: "operator stop",
    });
    assert.equal(stopped.state.execution.state, "stopped", "worker accounting is complete in this fixture");

    const refused = await owner.fire("before_subagent_spawn", { agent: "mp-worker", spawnKey: "post-stop-worker" });
    assert.equal(refused?.block, true);
    assert.match(refused?.reason ?? "", /stop/i);
    assert.match(refused?.reason ?? "", /impl-1/);

    // Even if omp started the child regardless, it is not registered.
    const late = await h.addSession({ id: "Orch.PostStop", kind: "sub", parent: owner });
    const errors = captureErrors();
    try {
      h.emitLifecycle(late, "started");
      await setImmediate();
    } finally {
      errors.restore();
    }
    assert.deepEqual(Object.keys(registry(h).workers), ["Orch.Builder"], "no duplicate worker was registered");
  });

  test("a prepared handover refuses the outgoing owner's spawn", async () => {
    beginHandover({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      isSubagentProcess: false,
      reason: "context",
    });
    const refused = await owner.fire("before_subagent_spawn", spawn);
    assert.equal(refused?.block, true);
    assert.match(refused?.reason ?? "", /handover .*prepared/i);
  });

  test("an unreconciled mandate refuses the spawn until the owner reconciles it", async () => {
    const { baseline } = setMandateBaseline({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      packet: {
        briefRef: "brief.md",
        frontierRef: "frontier.md",
        frontierContractIds: ["slice-b2"],
        contracts: [{ id: "slice-b2", revision: "r1" }],
        nextActions: ["dispatch slice"],
      },
    });
    const refused = await owner.fire("before_subagent_spawn", spawn);
    assert.equal(refused?.block, true);
    assert.match(refused?.reason ?? "", /mandate/i);

    reconcileMandate({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      generation: 1,
      sessionFile: owner.sessionFile,
      runtimeId: owner.agentId,
      expectedRevision: baseline.revision,
      expectedDigest: baseline.digest,
    });
    assert.equal(await owner.fire("before_subagent_spawn", spawn), undefined);
  });
});
