/**
 * `subagent_handover` action `stop` (slice A2), ported from pi
 * `phase3-handover.test.mjs` 3871–3949, 3969–3991 and 4217–4506 (A2 cases only).
 *
 * Seam: the fake omp host. The action is called through `callTool` on the
 * session under test; preconditions (registry, owner, workers, prepared
 * handover, terminal worker evidence) are built through `src/core`, and the
 * registry is asserted through core reads.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import {
  beginHandover,
  establishImplementation,
  finishWorker,
  markOwnerExited,
  mutateImplementation,
  ownerFromInput,
  readImplementation,
  registerWorker,
  type ImplementationState,
  type ShutdownManifest,
  type WorkerRecord,
} from "../../src/core/coordination.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";

const IMPL = "impl-1";

function establish(h: Harness, supervisor: FakeSession, ownerId: string, ownerSessionFile: string) {
  return establishImplementation({
    coordinationDir: h.coordinationDir,
    implementationId: IMPL,
    supervisorSessionId: supervisor.sessionId,
    supervisorSessionFile: supervisor.sessionFile,
    owner: ownerFromInput(
      {
        generation: 1,
        name: ownerId,
        agent: "mp-orchestrator",
        runtimeId: ownerId,
        surface: ownerId,
        sessionFile: ownerSessionFile,
        sessionId: ownerId,
        activityFile: null,
        contextStateFile: null,
        task: "brief",
        loadout: null,
        ownerIdentity: { agentId: ownerId, sessionFile: ownerSessionFile, runtimeId: "rt-owner" },
      },
      Date.now(),
    ),
  });
}

function registry(h: Harness): ImplementationState {
  const state = readImplementation(h.coordinationDir, IMPL);
  assert.ok(state, "registry exists");
  return state;
}

function text(result: { content: Array<{ text: string }> }): string {
  return result.content.map((part) => part.text).join("\n");
}

/** A running omp worker as B2 would record it (brief invariant 3, K4 null host fields). */
function registerRunningWorker(h: Harness, workerId: string): WorkerRecord {
  const worker: WorkerRecord = {
    workerId,
    runId: `call-${workerId}`,
    runtimeId: workerId,
    name: workerId.split(".").at(-1)!,
    agent: "mp-worker",
    task: `bounded task for ${workerId}`,
    surface: null,
    sessionFile: join(h.root, `${workerId}.jsonl`),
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
  };
  registerWorker({ coordinationDir: h.coordinationDir, implementationId: IMPL, generation: 1, worker });
  return worker;
}

function finish(h: Harness, worker: WorkerRecord) {
  finishWorker({
    coordinationDir: h.coordinationDir,
    implementationId: IMPL,
    generation: 1,
    workerId: worker.workerId,
    expectedRunId: worker.runId,
    resultEventId: null,
  });
}

function manifestPath(h: Harness): string {
  return join(h.coordinationDir, "implementations", IMPL, "shutdown-manifest.json");
}

function readManifest(h: Harness): ShutdownManifest {
  return JSON.parse(readFileSync(manifestPath(h), "utf8")) as ShutdownManifest;
}

interface Instruction {
  tool: string;
  path: string;
  content: string;
}

describe("durable supervisor stop", () => {
  let h: Harness;
  let main: FakeSession;
  let owner: FakeSession;

  beforeEach(async () => {
    h = await createHarness();
    main = await h.addSession({ id: "main", kind: "main" });
    owner = await h.addSession({ id: "Orch", kind: "sub", parent: main });
  });
  afterEach(() => h.dispose());

  test("refuses the removed `run` parameter before touching any registry", async () => {
    establish(h, main, owner.agentId, owner.sessionFile);
    const before = registry(h);
    for (const params of [
      { action: "stop", run: "demo-run" },
      { action: "stop", implementation: IMPL, run: "demo-run" },
    ]) {
      const refused = await main.callTool("subagent_handover", params);
      assert.equal(refused.isError, true);
      assert.equal(refused.details?.code, "invalid");
      assert.match(text(refused), /`run`/);
    }
    const after = registry(h);
    assert.equal(after.execution.state, "running", "the refused stop did not run");
    assert.equal(after.revision, before.revision, "a refused stop writes nothing");
  });

  test("the stop instruction tells the owner to save its checkpoint inside checkpoint_dir with write/edit", async () => {
    establish(h, main, owner.agentId, owner.sessionFile);
    const dir = join(h.root, "coord", "impl-1");
    mutateImplementation(h.coordinationDir, IMPL, (state) => ({ ...state!, checkpointDir: dir }));
    const stopped = await main.callTool("subagent_handover", { action: "stop", implementation: IMPL, reason: "r" });
    const content = (stopped.details?.instruction as Instruction).content;
    assert.ok(content.includes(`Update your checkpoint inside ${dir} with the write or edit tool`), content);
    assert.match(content, /bash writes stay refused/);
  });

  test("persists stop provenance, issues exactly one owner instruction, and preserves evidence on repeats and unauthorized callers", async () => {
    establish(h, main, owner.agentId, owner.sessionFile);

    const stopped = await main.callTool("subagent_handover", {
      action: "stop",
      implementation: IMPL,
      reason: "user asked to stop",
    });
    assert.ok(!stopped.isError, text(stopped));
    assert.equal(stopped.details?.status, "stop-requested");
    assert.equal(stopped.details?.created, true);
    assert.equal(
      (stopped.details?.execution as { state: string }).state,
      "stopped",
      "worker accounting is complete with no workers",
    );

    const current = registry(h);
    assert.equal(current.execution.state, "stopped");
    assert.equal(current.execution.stop?.supervisorSessionId, main.sessionId);
    assert.equal(current.execution.stop?.reason, "user asked to stop");
    assert.ok(Number.isFinite(current.execution.stop?.requestedAt));
    assert.equal(current.owner?.status, "active", "stop does not fabricate an owner exit");

    // The single shutdown message is the supervisor's write to the owner.
    const instruction = stopped.details?.instruction as Instruction;
    assert.equal(instruction.tool, "write");
    assert.equal(instruction.path, "agent://Orch");
    assert.match(instruction.content, /STOP REQUESTED for implementation "impl-1"/);
    assert.match(instruction.content, /user asked to stop/);
    assert.match(instruction.content, /end your turn/i);
    assert.ok(text(stopped).includes("write agent://Orch"), "the text names the exact write");
    assert.ok(text(stopped).includes(instruction.content), "the text carries the exact message");

    const repeat = await main.callTool("subagent_handover", {
      action: "stop",
      implementation: IMPL,
      reason: "second request",
    });
    assert.ok(!repeat.isError, text(repeat));
    assert.equal(repeat.details?.status, "stop-preserved");
    assert.equal(repeat.details?.created, false);
    assert.equal(repeat.details?.instruction, null, "no second shutdown message");
    assert.doesNotMatch(text(repeat), /write agent:\/\//);
    const afterRepeat = registry(h);
    assert.equal(afterRepeat.execution.stop?.requestedAt, current.execution.stop?.requestedAt);
    assert.equal(afterRepeat.execution.stop?.reason, "user asked to stop");

    // A foreign main session, the owner itself, and a worker are refused.
    const foreign = await h.addSession({ id: "main-foreign", kind: "main" });
    const worker = await h.addSession({ id: "Orch.W", kind: "sub", parent: owner });
    for (const caller of [foreign, owner, worker]) {
      const refused = await caller.callTool("subagent_handover", {
        action: "stop",
        implementation: IMPL,
        reason: "must not stop",
      });
      assert.equal(refused.isError, true, caller.agentId);
      assert.equal(refused.details?.code, "forbidden", caller.agentId);
      assert.equal(refused.details?.instruction, undefined);
    }
    const afterRefusals = registry(h);
    assert.equal(afterRefusals.execution.stop?.reason, "user asked to stop");
    assert.equal(afterRefusals.execution.stop?.requestedAt, current.execution.stop?.requestedAt);
    assert.equal(afterRefusals.revision, afterRepeat.revision, "refusals do not mutate the registry");
  });

  test("records durable intent and the instruction when the owner session is not reachable", async () => {
    // The owner was never started in this host (parked or unreachable in omp).
    establish(h, main, "Parked", join(h.root, "Parked.jsonl"));
    const stopped = await main.callTool("subagent_handover", {
      action: "stop",
      implementation: IMPL,
      reason: "unreachable owner",
    });
    assert.ok(!stopped.isError, text(stopped));
    assert.equal(stopped.details?.status, "stop-requested");
    assert.equal((stopped.details?.instruction as Instruction).path, "agent://Parked");
    const current = registry(h);
    assert.equal(current.execution.state, "stopped");
    assert.equal(current.execution.stop?.reason, "unreachable owner");
    assert.equal(current.owner?.status, "active", "stop does not fabricate an owner exit");
  });

  test("records the supervisor's stop write as delivery evidence once: sending, then failed with the error text", async () => {
    establish(h, main, owner.agentId, owner.sessionFile);
    const unrelated = { toolName: "write", toolCallId: "tc-other", input: { path: "agent://Orch", content: "hi" } };
    await main.fire("tool_call", unrelated);
    assert.equal(registry(h).execution.shutdown, null, "a write before any stop is not stop evidence");

    const stopped = await main.callTool("subagent_handover", { action: "stop", implementation: IMPL, reason: "operator stop" });
    const instruction = stopped.details?.instruction as Instruction;
    const write = { toolName: "write", toolCallId: "tc-stop", input: { path: instruction.path, content: instruction.content } };
    assert.equal(await main.fire("tool_call", write), undefined);
    const sending = registry(h).execution.shutdown;
    assert.equal(sending?.state, "sending", "sending is durable before the write runs");
    assert.equal(sending?.targetSessionFile, owner.sessionFile);

    await main.fire("tool_result", { ...write, content: [{ type: "text", text: "agent Orch not found" }], isError: true });
    const failed = registry(h).execution.shutdown;
    assert.equal(failed?.state, "failed");
    assert.equal(failed?.error, "agent Orch not found");

    // A second write to the owner never overwrites the recorded outcome.
    const again = { ...write, toolCallId: "tc-stop-2" };
    await main.fire("tool_call", again);
    await main.fire("tool_result", { ...again, content: [{ type: "text", text: "sent" }], isError: false });
    assert.deepEqual(registry(h).execution.shutdown, failed, "at most one delivery record per stop");
  });

  test("records the issued stop write after its running worker finishes before the send", async () => {
    establish(h, main, owner.agentId, owner.sessionFile);
    const worker = registerRunningWorker(h, "Orch.LateWorker");
    const stopped = await main.callTool("subagent_handover", {
      action: "stop",
      implementation: IMPL,
      reason: "late worker finish",
    });
    assert.ok(!stopped.isError, text(stopped));
    const instruction = stopped.details?.instruction as Instruction;
    assert.ok(instruction.content.includes("agent://Orch.LateWorker"), "the running worker is named at stop time");

    // The worker finishes before the supervisor sends the exact issued message.
    // A live rebuild would now say "No running workers are registered."
    finish(h, worker);
    assert.equal(registry(h).execution.state, "stopped", "the late finish completes accounting");

    const write = { toolName: "write", input: { path: instruction.path, content: instruction.content } };
    await main.fire("tool_call", { ...write, toolCallId: "tc-late-stop" });
    const sending = registry(h).execution.shutdown;
    assert.equal(sending?.state, "sending", "the issued message stays the stop delivery after worker state changed");
    assert.equal(sending?.targetSessionFile, owner.sessionFile);
    await main.fire("tool_result", {
      ...write,
      toolCallId: "tc-late-stop",
      content: [{ type: "text", text: "sent" }],
      isError: false,
    });
    assert.equal(registry(h).execution.shutdown?.state, "delivered");

    markOwnerExited({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      generation: 1,
      sessionFile: owner.sessionFile,
      diagnostics: { source: "lifecycle", reason: "lifecycle-aborted" },
    });
    assert.equal(registry(h).owner?.exitDiagnostics?.expected, true, "the delivered stop explains the owner exit");
  });
});

describe("shutdown accounting through the stop action", () => {
  let h: Harness;
  let main: FakeSession;

  beforeEach(async () => {
    h = await createHarness();
    main = await h.addSession({ id: "main", kind: "main" });
    establish(h, main, "Orch", join(h.root, "Orch.jsonl"));
  });
  afterEach(() => h.dispose());

  test("instructs the owner to stop only running workers, keeps unfinished accounting visible, and completes on a late terminal result", async () => {
    const live = registerRunningWorker(h, "Orch.LiveWorker");
    const done = registerRunningWorker(h, "Orch.FinishedWorker");
    finish(h, done);

    const stopped = await main.callTool("subagent_handover", {
      action: "stop",
      implementation: IMPL,
      reason: "operator stop with live worker",
      candidates: [
        { ref: "candidate-1", integrated: true, note: "merged before the stop" },
        { ref: "candidate-dirty", integrated: false },
      ],
      dirty_worktrees: [{ path: "/tmp/dirty-worktree", detail: "uncommitted change" }],
      check_gaps: ["final suite not rerun"],
      review_gaps: ["Spec review pending"],
    });
    assert.ok(!stopped.isError, text(stopped));
    const execution = stopped.details?.execution as { state: string; shutdownAccounting: { kind: string } };
    assert.equal(execution.state, "stop_requested", "the live worker is unresolved");
    assert.equal(execution.shutdownAccounting.kind, "incomplete");

    const instruction = stopped.details?.instruction as Instruction;
    assert.deepEqual(stopped.details?.workersToStop, ["agent://Orch.LiveWorker"]);
    assert.ok(instruction.content.includes("agent://Orch.LiveWorker"), "the running worker is named");
    assert.ok(!instruction.content.includes("Orch.FinishedWorker"), "finished workers are never messaged");
    assert.match(instruction.content, /not a new task/i);
    assert.match(instruction.content, /Preserve dirty files/i);

    let manifest = readManifest(h);
    assert.equal(manifest.kind, "incomplete");
    assert.equal(manifest.scope, "worker-accounting");
    assert.deepEqual(
      manifest.unresolvedWorkerIds.map((entry) => `${entry.workerId}:${entry.runId}`),
      [`${live.workerId}:${live.runId}`],
    );
    const finishedDisposition = manifest.workerDispositions.find((entry) => entry.workerId === done.workerId);
    assert.equal(finishedDisposition?.disposition, "terminal");
    assert.equal(finishedDisposition?.delivery, null);
    assert.deepEqual(manifest.candidates.integrated.map((entry) => entry.ref), ["candidate-1"]);
    assert.deepEqual(manifest.candidates.unintegrated.map((entry) => entry.ref), ["candidate-dirty"]);
    assert.deepEqual(manifest.dirtyWorktrees.paths.map((entry) => entry.path), ["/tmp/dirty-worktree"]);
    assert.deepEqual(manifest.checkGaps.items, ["final suite not rerun"]);
    assert.deepEqual(manifest.reviewGaps.items, ["Spec review pending"]);
    assert.equal(manifest.requiresFreshAuthorization, true);

    const repeat = await main.callTool("subagent_handover", { action: "stop", implementation: IMPL, reason: "repeat" });
    assert.equal(repeat.details?.status, "stop-preserved");
    assert.equal(repeat.details?.instruction, null, "no second shutdown instruction");
    assert.deepEqual(repeat.details?.workersToStop, []);

    // Late terminal evidence (B2's finishWorker) completes the accounting.
    finish(h, live);
    const finalState = registry(h);
    assert.equal(finalState.execution.state, "stopped");
    manifest = readManifest(h);
    assert.equal(manifest.kind, "final");
    assert.deepEqual(manifest.unresolvedWorkerIds, []);
    assert.equal(manifest.derivedFrom.registryRevision, finalState.revision);
  });

  test("accounts for workers when stop lands during a prepared handover without committing it", async () => {
    const worker = registerRunningWorker(h, "Orch.HandoverWorker");
    beginHandover({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      isSubagentProcess: false,
      reason: "planned transfer",
    });
    assert.equal(registry(h).handover?.phase, "prepared");

    const stopped = await main.callTool("subagent_handover", {
      action: "stop",
      implementation: IMPL,
      reason: "stop during handover",
    });
    assert.ok(!stopped.isError, text(stopped));
    assert.equal((stopped.details?.execution as { state: string }).state, "stop_requested");
    assert.deepEqual(stopped.details?.workersToStop, ["agent://Orch.HandoverWorker"]);
    assert.equal((stopped.details?.instruction as Instruction).path, "agent://Orch");
    let current = registry(h);
    assert.equal(current.handover?.phase, "prepared", "stop does not commit the handover");
    assert.equal(readManifest(h).kind, "incomplete");

    finish(h, worker);
    current = registry(h);
    assert.equal(current.handover?.phase, "prepared");
    assert.equal(current.execution.state, "stopped");
    assert.equal(readManifest(h).kind, "final");
  });

  test("does not claim a current manifest projection when the derived file cannot be written", async () => {
    registerRunningWorker(h, "Orch.ProjectionWorker");
    // Occupy the projection path with a directory so the atomic rename fails.
    mkdirSync(manifestPath(h), { recursive: true });
    const stopped = await main.callTool("subagent_handover", {
      action: "stop",
      implementation: IMPL,
      reason: "projection failure",
    });
    const body = text(stopped);
    assert.ok(!stopped.isError, body);
    assert.match(body, /manifest projection is (missing|unreadable|invalid|stale)/i, body);
    assert.doesNotMatch(body, /manifest projection is current/i, "stop must not imply the file is current");
    assert.match(body, /durable worker accounting remains in the registry/i);
    assert.match(body, /shutdown manifest projection could not be written/i, "the projection failure is surfaced");
    const accounting = (stopped.details?.execution as { shutdownAccounting: { projection: { freshness: string } } })
      .shutdownAccounting;
    assert.notEqual(accounting.projection.freshness, "current");
    assert.equal(registry(h).shutdown?.workers.length, 1, "durable accounting is in the registry");

    // Removing the obstruction lets a repeated stop repair the projection.
    rmSync(manifestPath(h), { recursive: true, force: true });
    const repeat = await main.callTool("subagent_handover", {
      action: "stop",
      implementation: IMPL,
      reason: "retry projection",
    });
    assert.match(text(repeat), /manifest projection is current/i);
    assert.equal(repeat.details?.instruction, null, "no instruction is replayed");
  });
});
