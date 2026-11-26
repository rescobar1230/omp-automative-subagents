/**
 * The one supervisor poller (decisions.md "2026-11-26 — Wave 3 repair
 * triage", item 5; RC). Seam: the `tests/omp/harness.ts` fake host —
 * `fire("session_start")` (reload), `tick()`, and captured `sent`. Registry
 * preconditions are built through `src/core`.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import {
  beginHandover,
  cancelHandover,
  ensureEvent,
  establishImplementation,
  inspectShutdownProjection,
  ownerFromInput,
  readImplementation,
  recordRuntimeError,
  requestStop,
} from "../../src/core/coordination.ts";
import type { TimerHandle } from "../../src/omp/host.ts";
import { SUPERVISOR_POLL_MS } from "../../src/omp/hooks/supervisor-poll.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";

const IMPL = "impl-1";

function establish(h: Harness, supervisor: FakeSession, owner: FakeSession): void {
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
        task: "brief",
        loadout: null,
        ownerIdentity: { agentId: owner.agentId, sessionFile: owner.sessionFile, runtimeId: "rt-owner" },
      },
      Date.now(),
    ),
  });
}

function recordFault(h: Harness, owner: FakeSession, message: string): void {
  recordRuntimeError({
    coordinationDir: h.coordinationDir,
    implementationId: IMPL,
    generation: 1,
    sessionFile: owner.sessionFile,
    runtimeId: owner.agentId,
    phase: "attach",
    message,
  });
}

function runtimeNotices(session: FakeSession) {
  return session.sent.filter((entry) => /Managed runtime error/.test(entry.message.content));
}

function pendingResult(h: Harness, id: string): void {
  ensureEvent({
    coordinationDir: h.coordinationDir,
    implementationId: IMPL,
    expectedGeneration: 1,
    event: { id, kind: "result", workerId: "Orch.W", name: "W", runId: id, ownerGeneration: 1, payload: { status: "completed" } },
  });
}

function eventState(h: Harness, id: string): string | undefined {
  return readImplementation(h.coordinationDir, IMPL)?.events.find((event) => event.id === id)?.state;
}

describe("supervisor poller", () => {
  let h: Harness;
  let main: FakeSession;
  let owner: FakeSession;

  beforeEach(async () => {
    h = await createHarness();
    main = await h.addSession({ id: "main", kind: "main" });
    owner = await h.addSession({ id: "Orch", kind: "sub", parent: main, agentName: "mp-orchestrator" });
  });
  afterEach(() => h.dispose());

  test("a supervisor session_start arms exactly one interval at the documented cadence; owners arm none", async () => {
    const armed: Array<{ session: string; ms: number }> = [];
    for (const session of [main, owner]) {
      const original = session.ctx.setInterval.bind(session.ctx);
      session.ctx.setInterval = (fn: () => void, ms: number): TimerHandle => {
        armed.push({ session: session.agentId, ms });
        return original(fn, ms);
      };
    }
    await main.fire("session_start", {});
    await owner.fire("session_start", {});
    assert.deepEqual(armed, [{ session: "main", ms: SUPERVISOR_POLL_MS }]);
    assert.equal(SUPERVISOR_POLL_MS, 3_000);
  });

  test("a reload replaces the timer: one tick still checks each registry once and dedup survives", async () => {
    establish(h, main, owner);
    recordFault(h, owner, "first fault");
    await main.fire("session_start", {});
    await main.fire("session_start", {});
    main.tick();
    assert.equal(runtimeNotices(main).length, 1, "one poller after two reloads, not three");
    await main.fire("session_start", {});
    main.tick();
    assert.equal(runtimeNotices(main).length, 1, "a reload never repeats a notice already sent");
  });

  test("an unreadable registry is skipped and the other supervised registries are still checked", () => {
    establish(h, main, owner);
    mkdirSync(join(h.coordinationDir, "implementations", "impl-0"), { recursive: true });
    writeFileSync(join(h.coordinationDir, "implementations", "impl-0", "state.json"), "{not json");
    recordFault(h, owner, "fault behind a corrupt sibling");
    main.tick();
    assert.equal(runtimeNotices(main).length, 1);
    assert.match(runtimeNotices(main)[0]!.message.content, /fault behind a corrupt sibling/);
  });

  test("an unlistable implementations directory ends the tick without throwing out of the timer", () => {
    mkdirSync(h.coordinationDir, { recursive: true });
    writeFileSync(join(h.coordinationDir, "implementations"), "not a directory");
    assert.doesNotThrow(() => main.tick());
    assert.equal(main.sent.length, 0);
  });

  test("each tick marks results delivered once the owner may deliver again, and never while stopped", () => {
    establish(h, main, owner);
    const prepared = beginHandover({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      isSubagentProcess: false,
    });
    pendingResult(h, "result:Orch.W:fenced");
    main.tick();
    assert.equal(eventState(h, "result:Orch.W:fenced"), "pending", "a prepared handover fences delivery");

    // A transition observed only through the registry (no action of this session).
    cancelHandover({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      isSubagentProcess: false,
      handoverId: prepared.handover!.id,
    });
    assert.equal(eventState(h, "result:Orch.W:fenced"), "pending");
    main.tick();
    assert.equal(eventState(h, "result:Orch.W:fenced"), "delivered", "the tick drains the result");
    assert.equal(owner.sent.length, 0, "the drain re-injects nothing");

    requestStop({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      isSubagentProcess: false,
    });
    pendingResult(h, "result:Orch.W:stopped");
    const before = readImplementation(h.coordinationDir, IMPL)!.revision;
    main.tick();
    assert.equal(eventState(h, "result:Orch.W:stopped"), "pending", "a stop keeps the result pending");
    assert.equal(readImplementation(h.coordinationDir, IMPL)!.revision, before, "a fenced tick writes nothing");
  });

  test("a fenced tick refreshes a stale shutdown manifest projection from the registry (pi tick parity)", () => {
    establish(h, main, owner);
    requestStop({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      isSubagentProcess: false,
    });
    assert.equal(inspectShutdownProjection(readImplementation(h.coordinationDir, IMPL)!).freshness, "current");
    // A later registry mutation that does not rewrite the projection (here a recorded result).
    pendingResult(h, "result:Orch.W:late");
    assert.equal(inspectShutdownProjection(readImplementation(h.coordinationDir, IMPL)!).freshness, "stale");
    main.tick();
    const after = readImplementation(h.coordinationDir, IMPL)!;
    assert.equal(inspectShutdownProjection(after).freshness, "current", "the tick rewrites the derived manifest");
    assert.equal(eventState(h, "result:Orch.W:late"), "pending", "the refresh delivers nothing while stopped");
  });
});
