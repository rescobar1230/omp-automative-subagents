/**
 * A retired owner (the previous generation after an adopted handover) is
 * managed, not unmanaged: the shared lookup classifies it, the fence blocks
 * its tools as a stale generation (pi `canDispatch` stale path), and the
 * spawn gate refuses its spawns. Seam: fake host; registry state through core.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import {
  adoptGeneration,
  beginHandover,
  commitHandover,
  establishImplementation,
  ownerFromInput,
  readImplementation,
  recordReadyAck,
} from "../../src/core/coordination.ts";
import { findCallerImplementation } from "../../src/omp/registry.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";

const IMPL = "impl-retired";

function lease(session: FakeSession, generation: number) {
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
      ownerIdentity: { agentId: session.agentId, sessionFile: session.sessionFile, runtimeId: `rt-${generation}` },
    },
    1_700_000_000_000 + generation,
  );
}

describe("retired owner after an adopted handover", () => {
  let h: Harness;
  let main: FakeSession;
  let oldOwner: FakeSession;
  let freshOwner: FakeSession;

  before(async () => {
    h = await createHarness();
    main = await h.addSession({ id: "main", kind: "main" });
    oldOwner = await h.addSession({ id: "Orch1", kind: "sub", parent: main, agentName: "mp-orchestrator" });
    freshOwner = await h.addSession({ id: "Orch2", kind: "sub", parent: main, agentName: "mp-orchestrator" });
    const coordinationDir = h.coordinationDir;
    establishImplementation({
      coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      owner: lease(oldOwner, 1),
    });
    const prepared = beginHandover({
      coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      isSubagentProcess: false,
    });
    recordReadyAck({
      coordinationDir,
      implementationId: IMPL,
      generation: 1,
      handoverId: prepared.handover!.id,
      checkpoint: "# Checkpoint\n",
    });
    commitHandover({
      coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      isSubagentProcess: false,
      handoverId: prepared.handover!.id,
      expectedFromGeneration: 1,
      toOwner: lease(freshOwner, prepared.handover!.toGeneration),
    });
    adoptGeneration({
      coordinationDir,
      implementationId: IMPL,
      generation: prepared.handover!.toGeneration,
      handoverId: prepared.handover!.id,
      sessionFile: freshOwner.sessionFile,
      sessionId: freshOwner.sessionId,
      surface: freshOwner.agentId,
    });
    assert.equal(readImplementation(coordinationDir, IMPL)?.handover?.phase, "adopted");
  });
  after(() => h.dispose());

  test("the shared lookup classifies the old owner as retired, with its own lease", () => {
    const found = findCallerImplementation(oldOwner.ctx, h.coordinationDir);
    assert.equal(found?.caller, "retired-owner");
    assert.equal(found?.state.implementationId, IMPL);
    assert.equal(found?.retiredLease?.generation, 1);
  });

  test("the adopted owner is still the current owner", () => {
    assert.equal(findCallerImplementation(freshOwner.ctx, h.coordinationDir)?.caller, "current-owner");
  });

  test("the retired owner's dispatch and mutation tools are blocked as a stale generation", async () => {
    for (const event of [
      { toolName: "task", toolCallId: "t1", input: { agent: "mp-worker" } },
      { toolName: "write", toolCallId: "t2", input: { path: "agent://Orch1.W", content: "go" } },
      { toolName: "edit", toolCallId: "t3", input: {} },
    ]) {
      const result = await oldOwner.fire("tool_call", event);
      assert.equal(result?.block, true, `${event.toolName} must be blocked`);
      assert.match(result?.reason ?? "", /no longer the owner/);
    }
  });

  test("the retired owner's spawns are refused", async () => {
    const result = await oldOwner.fire("before_subagent_spawn", { agent: "mp-worker" });
    assert.equal(result?.block, true);
    assert.match(result?.reason ?? "", /no longer the owner/);
  });

  test("the adopted owner is fenced only by the mandate gate, never as a stale generation", async () => {
    // pi: an adopted fresh owner may dispatch only after the supervisor records
    // a mandate baseline and the owner reconciles it.
    const result = await freshOwner.fire("tool_call", { toolName: "edit", toolCallId: "t4", input: {} });
    assert.equal(result?.block, true);
    assert.match(result?.reason ?? "", /unreconciled execution mandate/);
    assert.doesNotMatch(result?.reason ?? "", /no longer the owner/);
    const read = await freshOwner.fire("tool_call", { toolName: "read", toolCallId: "t5", input: { path: "x" } });
    assert.equal(read, undefined);
  });
});
