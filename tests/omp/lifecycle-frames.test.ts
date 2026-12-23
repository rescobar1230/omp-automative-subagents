/**
 * Lifecycle frames as omp 19.4.0 and 19.8.x emit them: a re-emitted `started`
 * (`republishStarted`), `ctx.startAgent` frames (`detached`, `agentSource:
 * "user"`, no call id) and every end status. Seam: the owner's event bus.
 */
import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { setImmediate } from "node:timers/promises";

import {
  establishImplementation,
  ownerFromInput,
  readImplementation,
  type ImplementationState,
} from "../../src/core/coordination.ts";
import { SUBAGENT_LIFECYCLE_CHANNEL, type SubagentLifecycleEvent } from "../../src/omp/host.ts";
import { runPhase } from "../../src/omp/run-end.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";

const IMPL = "impl-1";

let harnesses: Harness[] = [];
afterEach(() => {
  for (const h of harnesses) h.dispose();
  harnesses = [];
});

async function ownerFixture(): Promise<{ h: Harness; owner: FakeSession }> {
  const h = await createHarness();
  harnesses.push(h);
  const supervisor = await h.addSession({ id: "main", kind: "main" });
  const owner = await h.addSession({ id: "Orch", kind: "sub", parent: supervisor, agentName: "mp-orchestrator" });
  establishImplementation({
    coordinationDir: h.coordinationDir,
    implementationId: IMPL,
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
        task: "Approved brief",
        loadout: null,
        ownerIdentity: { agentId: owner.agentId, sessionFile: owner.sessionFile, runtimeId: "rt-owner" },
      },
      Date.now(),
    ),
  });
  return { h, owner };
}

function state(h: Harness): ImplementationState {
  const current = readImplementation(h.coordinationDir, IMPL);
  assert.ok(current);
  return current;
}

async function frame(parent: FakeSession, child: FakeSession, patch: Partial<Record<keyof SubagentLifecycleEvent, unknown>>) {
  const event = {
    id: child.agentId,
    agent: child.agentName,
    parentToolCallId: `call-${child.agentId}`,
    detached: false,
    agentSource: "project",
    status: "started",
    sessionFile: child.sessionFile,
    index: 0,
    ...patch,
  };
  parent.emit(SUBAGENT_LIFECYCLE_CHANNEL, event);
  await setImmediate();
}

describe("worker lifecycle frames", () => {
  test("a re-emitted started frame changes nothing for a running worker", async () => {
    const { h, owner } = await ownerFixture();
    const worker = await h.addSession({ id: "Orch.W", kind: "sub", parent: owner, agentName: "mp-worker" });
    await frame(owner, worker, {});
    const first = state(h).workers[worker.agentId];
    assert.equal(first?.status, "running");
    await frame(owner, worker, {});
    await frame(owner, worker, {});
    assert.deepEqual(state(h).workers[worker.agentId], first);
  });

  test("a re-emitted started frame after a finished run opens exactly one new run", async () => {
    const { h, owner } = await ownerFixture();
    const worker = await h.addSession({ id: "Orch.W", kind: "sub", parent: owner, agentName: "mp-worker" });
    await frame(owner, worker, {});
    await frame(owner, worker, { status: "completed" });
    assert.equal(state(h).workers[worker.agentId]?.status, "finished");
    await frame(owner, worker, { parentToolCallId: undefined });
    await frame(owner, worker, { parentToolCallId: undefined });
    const record = state(h).workers[worker.agentId];
    assert.equal(record?.status, "running");
    assert.equal(record?.runId, `call-${worker.agentId}#r1`);
  });

  test("a ctx.startAgent frame (detached, user source, no call id) registers no worker", async () => {
    const { h, owner } = await ownerFixture();
    const agent = await h.addSession({ id: "Orch.Ext", kind: "sub", parent: owner, agentName: "ext-agent" });
    await frame(owner, agent, { parentToolCallId: undefined, detached: true, agentSource: "user" });
    await frame(owner, agent, { parentToolCallId: undefined, detached: true, agentSource: "user", status: "completed" });
    assert.equal(state(h).workers[agent.agentId], undefined);
    assert.equal(state(h).events.length, 0, "no result evidence is recorded for a run the registry never owned");
  });

  test("a terminal frame for a child that never registered is ignored", async () => {
    const { h, owner } = await ownerFixture();
    const stranger = await h.addSession({ id: "Orch.S", kind: "sub", parent: owner, agentName: "mp-worker" });
    await frame(owner, stranger, { status: "failed" });
    assert.equal(state(h).workers[stranger.agentId], undefined);
    assert.equal(state(h).events.length, 0);
  });

  for (const status of ["completed", "failed", "aborted", "cancelled"]) {
    test(`end status ${status} finishes the run with one result event`, async () => {
      const { h, owner } = await ownerFixture();
      const worker = await h.addSession({ id: "Orch.W", kind: "sub", parent: owner, agentName: "mp-worker" });
      await frame(owner, worker, {});
      await frame(owner, worker, { status });
      await frame(owner, worker, { status });
      const current = state(h);
      assert.equal(current.workers[worker.agentId]?.status, "finished");
      const results = current.events.filter((event) => event.kind === "result");
      assert.equal(results.length, 1);
      assert.equal((results[0]?.payload as { status: string }).status, status === "cancelled" ? "aborted" : status);
    });
  }

  test("an unknown end status is neither a result nor an owner exit", async () => {
    const { h, owner } = await ownerFixture();
    const worker = await h.addSession({ id: "Orch.W", kind: "sub", parent: owner, agentName: "mp-worker" });
    await frame(owner, worker, {});
    await frame(owner, worker, { status: "suspended" });
    assert.equal(state(h).workers[worker.agentId]?.status, "running");
    assert.equal(state(h).events.length, 0);
  });
});

describe("owner exit frames", () => {
  for (const status of ["aborted", "cancelled"]) {
    test(`an owner ${status} frame records lifecycle-aborted`, async () => {
      const { h, owner } = await ownerFixture();
      await frame(owner.parent!, owner, { status });
      const current = state(h);
      assert.equal(current.owner?.status, "exited");
      assert.equal(current.owner?.exitDiagnostics?.reason, "lifecycle-aborted");
    });
  }

  test("a completed owner frame is a parked turn, not an exit", async () => {
    const { h, owner } = await ownerFixture();
    await frame(owner.parent!, owner, { status: "completed" });
    assert.equal(state(h).owner?.status, "active");
  });
});

describe("runPhase", () => {
  test("maps cancelled to aborted and refuses unknown statuses", () => {
    assert.deepEqual(
      ["started", "completed", "failed", "aborted", "cancelled", "canceled", "x"].map(runPhase),
      ["started", "completed", "failed", "aborted", "aborted", "aborted", "unknown"],
    );
  });
});
