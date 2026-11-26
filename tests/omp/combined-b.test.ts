/**
 * Combined cross-feature scenarios 8–13 (issue #29), ported from pi
 * `test/phase3-combined.test.mjs` 822–1298 at 747e11b.
 *
 * Each scenario combines two or more durable controls (stop fence, handover
 * prepare/commit/adoption, owner exit evidence, reload, worker inventory,
 * shutdown accounting) and asserts the combined outcome black-box.
 *
 * Seam (user-confirmed, waves 2–4): the `tests/omp/harness.ts` fake host —
 * `callTool`, `fire`, `emitLifecycle` to the direct parent, `tick`, captured
 * `sent`, and reload as a fresh `session_start` in the same session.
 * Preconditions that pi built through its pane runtime are built through
 * `src/core` exports. Pane-only assertions (closed panes, steers, launch
 * command text, multiplexer failures) are dropped; see the X2 report.
 *
 * Owner exits are simulated with lifecycle `aborted`/`failed`, never
 * `completed`: real omp fires `completed` at the end of every run, including
 * when an agent parks and stays revivable (supervisor probe 2026-11-26).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { setImmediate } from "node:timers/promises";

import { getSubagentActivityFile, writeSubagentActivityFile } from "../../src/core/activity.ts";
import {
  canDispatch,
  establishImplementation,
  ownerFromInput,
  readImplementation,
  type ImplementationState,
  type ShutdownManifest,
} from "../../src/core/coordination.ts";
import type { ToolResult } from "../../src/omp/host.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";

const IMPL = "impl-1";
const OWNER_AGENT = "mp-orchestrator";

// ── Fixtures (copied per brief: shared fixtures are not extracted) ──────────

let harnesses: Harness[] = [];
afterEach(() => {
  for (const h of harnesses) h.dispose();
  harnesses = [];
});

interface Fixture {
  h: Harness;
  supervisor: FakeSession;
  owner: FakeSession;
}

function ownerActivityFile(owner: FakeSession): string {
  return getSubagentActivityFile(dirname(owner.sessionFile), owner.agentId);
}

/** pi `createSupervisor` + `establishManaged` + `startOwnerRuntime`: a live generation-1 owner. */
async function managedOwner(): Promise<Fixture> {
  const h = await createHarness();
  harnesses.push(h);
  const supervisor = await h.addSession({ id: "main", kind: "main" });
  const owner = await h.addSession({ id: "Orch", kind: "sub", parent: supervisor, agentName: OWNER_AGENT });
  establishImplementation({
    coordinationDir: h.coordinationDir,
    implementationId: IMPL,
    supervisorSessionId: supervisor.sessionId,
    supervisorSessionFile: supervisor.sessionFile,
    owner: ownerFromInput(
      {
        generation: 1,
        name: owner.agentName,
        agent: OWNER_AGENT,
        runtimeId: owner.agentId,
        surface: owner.agentId,
        sessionFile: owner.sessionFile,
        sessionId: owner.sessionId,
        activityFile: ownerActivityFile(owner),
        contextStateFile: null,
        task: "Approved brief: build the thing",
        loadout: null,
        ownerIdentity: { agentId: owner.agentId, sessionFile: owner.sessionFile, runtimeId: "rt-owner" },
      },
      Date.now(),
    ),
  });
  return { h, supervisor, owner };
}

function state(h: Harness): ImplementationState {
  const current = readImplementation(h.coordinationDir, IMPL);
  assert.ok(current, "registry exists");
  return current;
}

function readManifest(h: Harness): ShutdownManifest {
  return JSON.parse(
    readFileSync(join(h.coordinationDir, "implementations", IMPL, "shutdown-manifest.json"), "utf8"),
  ) as ShutdownManifest;
}

function text(result: ToolResult): string {
  return result.content.map((part) => part.text).join("\n");
}

function handover(session: FakeSession, action: string, params: Record<string, unknown> = {}): Promise<ToolResult> {
  return session.callTool("subagent_handover", { action, implementation: IMPL, ...params });
}

async function statusOf(session: FakeSession): Promise<ToolResult> {
  const status = await handover(session, "status");
  assert.ok(!status.details?.error, text(status));
  return status;
}

async function lifecycle(h: Harness, child: FakeSession, status: "started" | "completed" | "failed" | "aborted") {
  h.emitLifecycle(child, status);
  await setImmediate();
}

/** pi `prepareHandover`: the supervisor's `prepare` action. */
async function prepareHandover(f: Fixture): Promise<ImplementationState> {
  const prepared = await handover(f.supervisor, "prepare");
  assert.equal(prepared.details?.status, "prepared", text(prepared));
  return state(f.h);
}

/** pi `reloadSupervisor`: a fresh `session_start` in the same supervisor session. */
async function reloadSupervisor(f: Fixture): Promise<void> {
  await f.supervisor.fire("session_start", {});
}

function ownerDispatch(current: ImplementationState) {
  return canDispatch(current, current.owner!.generation, "bash", {
    sessionFile: current.owner!.sessionFile,
    runtimeId: current.owner!.runtimeId,
  });
}

/**
 * pi `managedOwnerWithWorker`: the owner spawned one live worker, recorded by
 * B2 from the owner's lifecycle `started` event.
 */
async function ownerWithLiveWorker(): Promise<Fixture & { worker: FakeSession; runId: string }> {
  const f = await managedOwner();
  const worker = await f.h.addSession({ id: "Orch.Builder", kind: "sub", parent: f.owner, agentName: "mp-worker" });
  await lifecycle(f.h, worker, "started");
  const record = state(f.h).workers[worker.agentId];
  assert.equal(record?.status, "running", "the fixture has one live worker");
  return { ...f, worker, runId: record.runId };
}

/** Owner telemetry as P2 writes it, settled (agent_end) after the ready ack. */
function writeSettledActivity(owner: FakeSession): void {
  writeSubagentActivityFile(ownerActivityFile(owner), {
    version: 1,
    runningChildId: owner.agentId,
    createdAt: 1,
    updatedAt: Date.now() + 10,
    sequence: 9,
    latestEvent: "agent_end",
    phase: "waiting",
    agentActive: false,
    turnActive: false,
    providerActive: false,
    toolActive: false,
  });
}

/** pi `acknowledgeReady`: the owner's own `subagent_ready` call. */
async function acknowledgeReady(owner: FakeSession, prepared: ImplementationState): Promise<void> {
  const ready = await owner.callTool("subagent_ready", {
    handover_id: prepared.handover!.id,
    generation: prepared.handover!.fromGeneration,
    checkpoint: "# Checkpoint\n\n- stage: test\n- pending: finish",
  });
  assert.ok(!ready.isError, text(ready));
}

// ── Scenarios ───────────────────────────────────────────────────────────────

describe("combined scenario 8: unknown-cause owner exit during a prepared handover", () => {
  it("an owner exit during a prepared handover is unexplained, commits nothing, and resumes nothing", async () => {
    const f = await managedOwner();
    const prepared = await prepareHandover(f);
    assert.equal(prepared.handover?.phase, "prepared");

    // pi failed the owner's pane watcher; omp's only exit evidence is the
    // supervisor's lifecycle event for the owner child.
    await lifecycle(f.h, f.owner, "aborted");

    const after = state(f.h);
    assert.equal(after.owner?.status, "exited", "the owner is not resurrected");
    assert.equal(after.owner?.exitDiagnostics?.source, "lifecycle");
    assert.equal(after.owner?.exitDiagnostics?.reason, "lifecycle-aborted");
    assert.equal(after.owner?.exitDiagnostics?.exitCode, null, "no exit status was observable");
    assert.equal(
      after.owner?.exitDiagnostics?.expected,
      null,
      "an unknown-cause exit is neither expected nor explained by a stop",
    );
    assert.equal(after.handover?.phase, "prepared", "the prepared journal is not committed by the exit");

    const refusedCommit = await handover(f.supervisor, "commit");
    assert.ok(refusedCommit.details?.error, "an exited owner cannot commit a prepared handover");
    assert.equal(refusedCommit.details?.taskCall, undefined, "the refused commit launches nothing");

    f.supervisor.tick();
    const afterTick = state(f.h);
    assert.equal(afterTick.handover?.phase, "prepared", "a tick never resumes or commits it");
    assert.equal(afterTick.handover?.paneCleanup, undefined, "no retirement record is written without adoption");
    const status = await statusOf(f.supervisor);
    assert.match(text(status), /expected unknown/);
    assert.match(text(status), /Owner exit: .*reason lifecycle-aborted/);
    assert.equal(ownerDispatch(afterTick).allowed, false);
    assert.equal(f.owner.sent.length, 0, "the exited owner receives no resume");
    assert.equal(f.supervisor.sent.length, 0, "the supervisor is told nothing that implies a resume");
  });

  it(
    "the same exit explained by a durable stop changes only the explanation, never the authority",
    {
      todo:
        "finding F1: after action=stop and an owner lifecycle exit, exitDiagnostics.expected is null, not true; " +
        "omp never records the owner stop delivery (execution.shutdown stays null), so core expectedOwnerExit " +
        "cannot explain the exit (src/omp/actions/stop.ts)",
    },
    async () => {
      const f = await managedOwner();
      const stopped = await handover(f.supervisor, "stop", { reason: "operator stop" });
      assert.equal(stopped.details?.status, "stop-requested", text(stopped));
      await lifecycle(f.h, f.owner, "aborted");
      const exited = state(f.h);
      assert.equal(exited.owner?.status, "exited");
      assert.equal(ownerDispatch(exited).allowed, false);
      const status = await statusOf(f.supervisor);
      assert.equal(exited.owner?.exitDiagnostics?.expected, true, "durable stop intent explains this exit");
      assert.match(text(status), /expected yes/);
    },
  );
});

describe("combined scenario 9: pre-transfer cancel, then reload", () => {
  it("restores the pre-transfer owner after a cancel and reload without duplicating the worker", async () => {
    const f = await ownerWithLiveWorker();
    const prepared = await prepareHandover(f);
    assert.equal(prepared.handover?.phase, "prepared");

    const cancelled = await handover(f.supervisor, "cancel");
    assert.equal(cancelled.details?.status, "cancelled", text(cancelled));
    // omp has no pane steer: the restored owner's resume is the one write the
    // supervisor issues, returned exactly once by the cancel.
    const resume = cancelled.details?.instruction as { path: string } | null;
    assert.equal(resume?.path, `agent://${f.owner.agentId}`, "only the restored owner is told to resume");
    const afterCancel = state(f.h);
    assert.equal(afterCancel.handover?.phase, "cancelled");
    assert.equal(afterCancel.owner?.status, "active");
    assert.equal(afterCancel.owner?.generation, 1, "the pre-transfer owner keeps ownership");
    assert.equal(afterCancel.owner?.sessionFile, f.owner.sessionFile);
    assert.deepEqual(Object.keys(afterCancel.workers), [f.worker.agentId], "no worker is copied or re-spawned");
    assert.equal(afterCancel.workers[f.worker.agentId]?.runId, f.runId, "the worker run is unchanged");
    assert.equal(ownerDispatch(afterCancel).allowed, true);

    // Reload: the same owner is restored; nothing is launched, re-sent, or
    // retired, and the worker is neither resurrected nor duplicated.
    await reloadSupervisor(f);
    f.supervisor.tick();
    f.supervisor.tick();
    const after = state(f.h);
    assert.equal(after.handover?.phase, "cancelled", "the cancel stays terminal");
    assert.equal(after.owner?.status, "active");
    assert.equal(after.owner?.generation, 1);
    assert.deepEqual(after.previousOwners, [], "a cancelled transfer retires no owner");
    assert.deepEqual(Object.keys(after.workers), [f.worker.agentId]);
    assert.equal(after.workers[f.worker.agentId]?.runId, f.runId);
    assert.equal(after.handover?.paneCleanup, undefined, "no retirement record was ever written");
    assert.equal(
      await f.supervisor.fire("before_subagent_spawn", { agent: OWNER_AGENT }),
      undefined,
      "no fresh-owner launch is pending, so the reload gates nothing",
    );
    assert.equal(f.supervisor.sent.length, 0, "the reload sends nothing to the supervisor");
    assert.equal(f.owner.sent.length, 0, "the reload re-sends nothing to the owner");
    assert.equal(
      await f.owner.fire("tool_call", { toolName: "bash", toolCallId: "tc-after-cancel", input: {} }),
      undefined,
      "the restored owner is not fenced",
    );
  });
});
