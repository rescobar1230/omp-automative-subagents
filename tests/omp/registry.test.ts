/**
 * Registry lookup for a calling session (integrator, pre-wave-1).
 * Seam: fake host sessions over one temp coordination dir; registry state is
 * built with `src/core` APIs.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

import {
  establishImplementation,
  ownerFromInput,
  registerWorker,
  type WorkerRecord,
} from "../../src/core/coordination.ts";
import { findCallerImplementation } from "../../src/omp/registry.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";

function establish(h: Harness, implementationId: string, supervisor: FakeSession, owner: FakeSession) {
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

function worker(session: FakeSession): WorkerRecord {
  return {
    workerId: session.agentId,
    runId: "run-1",
    runtimeId: session.agentId,
    name: session.agentName,
    agent: "mp-worker",
    task: "slice",
    surface: null,
    sessionFile: session.sessionFile,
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
    startedAt: 1_700_000_000_100,
    finishedAt: null,
    lastResultEventId: null,
  };
}

describe("findCallerImplementation", () => {
  let h: Harness;
  let main: FakeSession;
  let owner: FakeSession;
  let w: FakeSession;
  let stranger: FakeSession;

  before(async () => {
    h = await createHarness();
    main = await h.addSession({ id: "main", kind: "main" });
    owner = await h.addSession({ id: "Orch", kind: "sub", parent: main });
    w = await h.addSession({ id: "Orch.W", kind: "sub", parent: owner });
    stranger = await h.addSession({ id: "Other", kind: "sub", parent: main });
    const otherMain = await h.addSession({ id: "main2", kind: "main" });
    const otherOwner = await h.addSession({ id: "Orch2", kind: "sub", parent: otherMain });
    establish(h, "impl-b", otherMain, otherOwner);
    establish(h, "impl-a", main, owner);
    registerWorker({ coordinationDir: h.coordinationDir, implementationId: "impl-a", generation: 1, worker: worker(w) });
  });
  after(() => h.dispose());

  test("the owner session finds its implementation as current owner", () => {
    const found = findCallerImplementation(owner.ctx, h.coordinationDir);
    assert.equal(found?.state.implementationId, "impl-a");
    assert.equal(found?.caller, "current-owner");
  });

  test("the supervisor finds the implementation it established", () => {
    const found = findCallerImplementation(main.ctx, h.coordinationDir);
    assert.equal(found?.state.implementationId, "impl-a");
    assert.equal(found?.caller, "supervisor");
  });

  test("a registered worker finds its implementation with its worker id", () => {
    const found = findCallerImplementation(w.ctx, h.coordinationDir);
    assert.equal(found?.state.implementationId, "impl-a");
    assert.equal(found?.caller, "worker");
    assert.equal(found?.workerId, "Orch.W");
  });

  test("a session in no registry is unmanaged", () => {
    assert.equal(findCallerImplementation(stranger.ctx, h.coordinationDir), null);
  });

  test("a missing coordination dir is unmanaged, not an error", () => {
    assert.equal(findCallerImplementation(owner.ctx, join(h.root, "absent")), null);
  });

  test("an unreadable registry is reported, not skipped", () => {
    const dir = join(h.root, "corrupt-coord");
    mkdirSync(join(dir, "implementations", "impl-x"), { recursive: true });
    writeFileSync(join(dir, "implementations", "impl-x", "state.json"), "{not json");
    assert.throws(() => findCallerImplementation(owner.ctx, dir), { name: "CoordinationError" });
  });
});
