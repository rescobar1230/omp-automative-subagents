/**
 * D1 (#23): `prepare`, `subagent_ready`, `cancel`, `recover`, reload, relay
 * delivery and runtime-error notices. Ported from pi `phase3-handover.test.mjs`
 * (`hand`) 410–2654 (the D1 cases listed in the wave 2 brief) and 2654–3199
 * except 2971.
 *
 * Seam: the fake omp host (`tests/omp/harness.ts`). Actions and tools are
 * called through `callTool`, hooks through `fire`, and timers through `tick`.
 * Preconditions (registry, owner, workers, events, exits, commits) are built
 * through `src/core`; no sibling slice's action is called to build state.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import {
  adoptGeneration,
  beginHandover,
  canDispatch,
  claimEventsForDelivery,
  claimWorkerShutdownSend,
  clearRuntimeError,
  commitHandover,
  coordinationPaths,
  CoordinationError,
  ensureEvent,
  establishImplementation,
  markOwnerExited,
  markQuestionAnswerUncertain,
  mutateImplementation,
  ownerFromInput,
  readImplementation,
  reconcileClaimedEventsOnRestart,
  recordReadyAck,
  recordRuntimeError,
  registerWorker,
  requestStop,
  type ImplementationState,
  type WorkerRecord,
} from "../../src/core/coordination.ts";
import type { ToolResult } from "../../src/omp/host.ts";
import { noteRelayClaim } from "../../src/omp/hooks/relay-result.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";

const IMPL = "impl-1";

function establish(h: Harness, supervisor: FakeSession, owner: FakeSession): ImplementationState {
  return establishImplementation({
    coordinationDir: h.coordinationDir,
    implementationId: IMPL,
    supervisorSessionId: supervisor.sessionId,
    supervisorSessionFile: supervisor.sessionFile,
    owner: ownerFromInput(
      {
        generation: 1,
        name: owner.agentName,
        agent: "mp-orchestrator",
        // Invariant 2: runtimeId and surface are the omp agent id.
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

/** A running omp worker as B2 records it (invariant 3, K4 null host fields). */
function registerRunningWorker(h: Harness, worker: FakeSession, generation = 1): WorkerRecord {
  const record: WorkerRecord = {
    workerId: worker.agentId,
    runId: `call-${worker.agentId}`,
    runtimeId: worker.agentId,
    name: worker.agentId.split(".").at(-1)!,
    agent: "mp-worker",
    task: "long task",
    surface: null,
    sessionFile: worker.sessionFile,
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
  registerWorker({ coordinationDir: h.coordinationDir, implementationId: IMPL, generation, worker: record });
  return record;
}

function registry(h: Harness): ImplementationState {
  const state = readImplementation(h.coordinationDir, IMPL);
  assert.ok(state, "registry exists");
  return state;
}

function statePath(h: Harness): string {
  return coordinationPaths(h.coordinationDir, IMPL).statePath;
}

function text(result: ToolResult): string {
  return result.content.map((part) => part.text).join("\n");
}

function details(result: ToolResult): Record<string, any> {
  return (result.details ?? {}) as Record<string, any>;
}

/** Asserts a core registry read fails closed with `code` (the status action's read path). */
function assertReadRefused(h: Harness, code: string): void {
  assert.throws(
    () => readImplementation(h.coordinationDir, IMPL),
    (error: unknown) => error instanceof CoordinationError && error.code === code,
  );
}

interface Instruction {
  tool: string;
  path: string;
  content: string;
}

function handover(session: FakeSession, action: string, params: Record<string, unknown> = {}) {
  return session.callTool("subagent_handover", { action, implementation: IMPL, ...params });
}

describe("prepare and reload", () => {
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

  test("prepare fences the owner and returns the write agent:// checkpoint instruction", async () => {
    const prepared = await handover(main, "prepare", { reason: "context is large" });
    assert.ok(!prepared.isError, text(prepared));
    const state = registry(h);
    assert.equal(state.handover?.phase, "prepared");
    assert.equal(state.owner?.status, "retiring");
    const result = details(prepared);
    assert.equal(result.status, "prepared");
    assert.equal(result.handoverId, state.handover?.id);
    assert.equal(result.generation, 1);
    assert.equal(result.checkpointPath, state.handover?.checkpointPath);
    const instruction = result.instruction as Instruction;
    assert.equal(instruction.tool, "write");
    assert.equal(instruction.path, "agent://Orch");
    assert.match(instruction.content, new RegExp(state.handover!.id));
    assert.ok(instruction.content.includes(state.handover!.checkpointPath!), "names the checkpoint path");
    assert.match(instruction.content, /subagent_ready/);
    assert.match(instruction.content, /generation: 1/);
    assert.match(instruction.content, /Reason: context is large/);
    assert.ok(text(prepared).includes(`write agent://Orch`), "the text tells the supervisor what to send");
    assert.equal(main.sent.length, 0, "prepare sends nothing itself");

    const fenced = await owner.fire("tool_call", { toolName: "bash", toolCallId: "tc-1", input: {} });
    assert.equal(fenced?.block, true, "the prepared owner cannot dispatch");
  });

  test("prepare is supervisor-only and a second prepare of a fenced owner is refused", async () => {
    const before = readFileSync(statePath(h), "utf8");
    const foreign = await h.addSession({ id: "foreign", kind: "main" });
    const fromForeign = await handover(foreign, "prepare");
    assert.equal(details(fromForeign).code, "forbidden");
    const fromOwner = await handover(owner, "prepare");
    assert.equal(details(fromOwner).code, "forbidden");
    assert.equal(readFileSync(statePath(h), "utf8"), before, "refused prepares never write");

    const first = await handover(main, "prepare");
    assert.ok(!first.isError, text(first));
    const again = await handover(main, "prepare");
    assert.equal(details(again).code, "not-ready");
    assert.match(text(again), /owner is retiring/);
    assert.equal(details(again).instruction, undefined, "a refused prepare issues no instruction");
  });

  test("prepare is refused with the stop named when execution is fenced", async () => {
    requestStop({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      isSubagentProcess: false,
    });
    const refused = await handover(main, "prepare");
    assert.equal(details(refused).code, "conflict");
    assert.match(text(refused), /durable stop intent/);
    assert.equal(registry(h).handover, null);
  });

  test("a reload restores from the registry and never re-prepares or re-sends", async () => {
    const prepared = await handover(main, "prepare");
    assert.ok(!prepared.isError, text(prepared));
    const bytes = readFileSync(statePath(h), "utf8");

    // Reload = a fresh session_start in the same sessions.
    await main.fire("session_start", {});
    await owner.fire("session_start", {});
    main.tick();
    owner.tick();

    assert.equal(readFileSync(statePath(h), "utf8"), bytes, "reload does not rewrite the registry");
    assert.equal(main.sent.length, 0, "the supervisor reload sends nothing");
    assert.equal(owner.sent.length, 0, "the owner reload sends nothing");
    const fenced = await owner.fire("tool_call", { toolName: "bash", toolCallId: "tc-2", input: {} });
    assert.equal(fenced?.block, true, "the prepared fence survives the reload");
    const ready = await owner.callTool("subagent_ready", {
      handover_id: registry(h).handover!.id,
      generation: 1,
      checkpoint: "# after reload",
    });
    assert.ok(!ready.isError, text(ready));
  });
});

/** Supervisor-side prepare through core (§6.2 rule 4: no sibling action builds state). */
function corePrepare(h: Harness, supervisor: FakeSession): ImplementationState {
  return beginHandover({
    coordinationDir: h.coordinationDir,
    implementationId: IMPL,
    supervisorSessionId: supervisor.sessionId,
    isSubagentProcess: false,
  });
}

/** Core commit with a fresh-owner lease bound to `fresh`'s session (D2 builds this in omp). */
function coreCommit(h: Harness, supervisor: FakeSession, fresh: FakeSession): ImplementationState {
  const state = registry(h);
  const handoverRecord = state.handover!;
  return commitHandover({
    coordinationDir: h.coordinationDir,
    implementationId: IMPL,
    supervisorSessionId: supervisor.sessionId,
    isSubagentProcess: false,
    handoverId: handoverRecord.id,
    expectedFromGeneration: handoverRecord.fromGeneration,
    toOwner: {
      ...handoverRecord.fromOwner,
      generation: handoverRecord.toGeneration,
      runtimeId: fresh.agentId,
      surface: fresh.agentId,
      sessionFile: fresh.sessionFile,
      sessionId: fresh.sessionId,
      ownerIdentity: { agentId: fresh.agentId, sessionFile: fresh.sessionFile, runtimeId: "rt-fresh" },
    },
  });
}

function coreAdopt(h: Harness, fresh: FakeSession): ImplementationState {
  const state = registry(h);
  return adoptGeneration({
    coordinationDir: h.coordinationDir,
    implementationId: IMPL,
    generation: state.handover!.toGeneration,
    handoverId: state.handover!.id,
    sessionFile: fresh.sessionFile,
    sessionId: fresh.sessionId,
    surface: fresh.agentId,
  }).state;
}

function coreAck(h: Harness, generation = 1): ImplementationState {
  return recordReadyAck({
    coordinationDir: h.coordinationDir,
    implementationId: IMPL,
    generation,
    handoverId: registry(h).handover!.id,
    checkpoint: "# checkpoint",
  }).state;
}

describe("subagent_ready", () => {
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

  test("the exact current owner acknowledges once per generation and the checkpoint is persisted", async () => {
    const prepared = corePrepare(h, main);
    const ready = await owner.callTool("subagent_ready", {
      handover_id: prepared.handover!.id,
      generation: 1,
      checkpoint: "# stage 3\nremaining: review",
      summary: "short",
      pending_work: "review",
    });
    assert.ok(!ready.isError, text(ready));
    assert.equal(details(ready).status, "acknowledged");
    const state = registry(h);
    assert.equal(state.handover?.readyAck?.generation, 1);
    assert.equal(state.handover?.readyAck?.summary, "short");
    assert.equal(details(ready).checkpointPath, prepared.handover!.checkpointPath);
    assert.equal(readFileSync(prepared.handover!.checkpointPath!, "utf8"), "# stage 3\nremaining: review\n");
    assert.match(text(ready), /end your turn and wait/);

    // After the ack the owner may do nothing but acknowledge again.
    const read = await owner.fire("tool_call", { toolName: "read", toolCallId: "tc-r", input: { path: "x" } });
    assert.equal(read?.block, true, "an acknowledged owner must end its turn");
  });

  test("rejects workers, foreign sessions, the supervisor, and stale generations or handover ids", async () => {
    const worker = await h.addSession({ id: "Orch.W1", kind: "sub", parent: owner, agentName: "mp-worker" });
    registerRunningWorker(h, worker);
    const prepared = corePrepare(h, main);
    const stranger = await h.addSession({ id: "Stranger", kind: "sub", parent: main, agentName: "mp-orchestrator" });
    const args = { handover_id: prepared.handover!.id, generation: 1, checkpoint: "# must not persist" };
    const before = readFileSync(statePath(h), "utf8");

    const fromWorker = await worker.callTool("subagent_ready", args);
    assert.equal(details(fromWorker).code, "forbidden");
    assert.match(text(fromWorker), /workers must not acknowledge/);
    assert.equal(details(await stranger.callTool("subagent_ready", args)).code, "forbidden");
    assert.equal(details(await main.callTool("subagent_ready", args)).code, "forbidden");
    assert.equal(details(await owner.callTool("subagent_ready", { ...args, generation: 2 })).code, "stale-generation");
    assert.equal(details(await owner.callTool("subagent_ready", { ...args, handover_id: "h-other" })).code, "not-found");
    assert.equal(readFileSync(statePath(h), "utf8"), before, "refused acknowledgements never write");
    assert.equal(existsSync(prepared.handover!.checkpointPath!), false);
  });

  test("without a prepared handover there is nothing to acknowledge", async () => {
    const ready = await owner.callTool("subagent_ready", { handover_id: "h-none", generation: 1, checkpoint: "# x" });
    assert.equal(details(ready).code, "not-found");
    assert.equal(registry(h).owner?.ready, null);
  });

  // hand 1573 (ready half): a malformed authoritative owner identity fails closed.
  test("refuses ready for a malformed authoritative owner identity without rewriting the registry", async () => {
    const prepared = corePrepare(h, main);
    const raw = JSON.parse(readFileSync(statePath(h), "utf8"));
    raw.owner.runtimeId = "";
    writeFileSync(statePath(h), JSON.stringify(raw, null, 2), "utf8");
    const tampered = readFileSync(statePath(h), "utf8");

    const ready = await owner.callTool("subagent_ready", {
      handover_id: prepared.handover!.id,
      generation: 1,
      checkpoint: "# must not persist",
    });
    assert.equal(details(ready).code, "corrupt");
    assert.equal(readFileSync(statePath(h), "utf8"), tampered, "the malformed registry is not rewritten");
    assert.equal(JSON.parse(tampered).handover.readyAck, null, "no acknowledgement is recorded");
  });

  // hand 2421: stale or foreign generations, and no double resume.
  test("after transfer the old generation, foreign sessions and retained workers cannot acknowledge or dispatch", async () => {
    const worker = await h.addSession({ id: "Orch.W1", kind: "sub", parent: owner, agentName: "mp-worker" });
    registerRunningWorker(h, worker);
    corePrepare(h, main);
    coreAck(h);
    const fresh = await h.addSession({ id: "Orch2", kind: "sub", parent: main, agentName: "mp-orchestrator" });
    const committed = coreCommit(h, main, fresh);

    const oldReady = await owner.callTool("subagent_ready", {
      handover_id: committed.handover!.id,
      generation: 1,
      checkpoint: "# late",
    });
    assert.ok(oldReady.isError, "the committed-away generation cannot acknowledge");
    assert.equal(registry(h).handover?.phase, "committed");
    const oldWrite = await owner.fire("tool_call", { toolName: "write", toolCallId: "tc-w", input: { path: "a" } });
    assert.equal(oldWrite?.block, true, "the old generation cannot mutate");

    coreAdopt(h, fresh);
    const oldTask = await owner.fire("tool_call", { toolName: "task", toolCallId: "tc-t", input: {} });
    assert.equal(oldTask?.block, true, "the retired owner cannot dispatch");

    // A retained worker keeps ordinary tool work but cannot dispatch for the old generation.
    const workerBash = await worker.fire("tool_call", { toolName: "bash", toolCallId: "tc-b", input: {} });
    assert.equal(workerBash, undefined, "retained worker keeps ordinary tool work");
    const workerReady = await worker.callTool("subagent_ready", {
      handover_id: committed.handover!.id,
      generation: 2,
      checkpoint: "# worker",
    });
    assert.equal(details(workerReady).code, "forbidden");
    // A foreign session that only knows the fresh generation number is not authority.
    const stranger = await h.addSession({ id: "Stranger", kind: "sub", parent: main, agentName: "mp-orchestrator" });
    const strangerReady = await stranger.callTool("subagent_ready", {
      handover_id: committed.handover!.id,
      generation: 2,
      checkpoint: "# foreign",
    });
    assert.equal(details(strangerReady).code, "forbidden");
  });
});

function coreExit(h: Harness, lease: { generation: number; sessionFile: string }): ImplementationState {
  const exited = markOwnerExited({
    coordinationDir: h.coordinationDir,
    implementationId: IMPL,
    generation: lease.generation,
    sessionFile: lease.sessionFile,
    diagnostics: { source: "lifecycle", reason: "lifecycle-completed" },
  });
  assert.equal(exited?.owner?.status, "exited");
  return exited!;
}

function pendingResult(h: Harness, worker: WorkerRecord, id: string, generation = 1) {
  ensureEvent({
    coordinationDir: h.coordinationDir,
    implementationId: IMPL,
    expectedGeneration: generation,
    event: {
      id,
      kind: "result",
      workerId: worker.workerId,
      name: worker.name,
      runId: worker.runId,
      ownerGeneration: generation,
      payload: { summary: `result ${id}`, exitCode: 0, elapsed: 1 },
    },
  });
}

describe("cancel", () => {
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

  // hand 2613 (cancel half): pre-transfer cancel restores the live owner.
  test("cancels pre-transfer preparation, restores the live owner, and tells the supervisor to notify it", async () => {
    const prepared = corePrepare(h, main);
    const cancelled = await handover(main, "cancel");
    assert.ok(!cancelled.isError, text(cancelled));
    assert.equal(details(cancelled).status, "cancelled");
    const state = registry(h);
    assert.equal(state.handover?.phase, "cancelled");
    assert.equal(state.owner?.status, "active");
    assert.equal(state.owner?.generation, 1);
    assert.equal(canDispatch(state, 1, "bash").allowed, true);
    const instruction = details(cancelled).instruction as Instruction;
    assert.equal(instruction.path, "agent://Orch");
    assert.match(instruction.content, new RegExp(`HANDOVER ${prepared.handover!.id} CANCELLED`));
    assert.ok(text(cancelled).includes("write agent://Orch"));
    assert.equal(main.sent.length, 0, "cancel sends nothing itself");
    const bash = await owner.fire("tool_call", { toolName: "bash", toolCallId: "tc-b", input: {} });
    assert.equal(bash, undefined, "the restored owner may work again");

    // A new prepare is allowed after the terminal handover.
    const second = corePrepare(h, main);
    assert.equal(second.handover?.phase, "prepared");
    assert.notEqual(second.handover?.id, prepared.handover!.id);
  });

  test("cancel is supervisor-only, needs a handover, and refuses a committed transfer", async () => {
    assert.equal(details(await handover(main, "cancel")).code, "not-ready");
    corePrepare(h, main);
    const before = readFileSync(statePath(h), "utf8");
    assert.equal(details(await handover(owner, "cancel")).code, "forbidden");
    const foreign = await h.addSession({ id: "foreign", kind: "main" });
    assert.equal(details(await handover(foreign, "cancel")).code, "forbidden");
    assert.equal(details(await handover(main, "cancel", { handover_id: "h-other" })).code, "not-found");
    assert.equal(readFileSync(statePath(h), "utf8"), before);

    coreAck(h);
    const fresh = await h.addSession({ id: "Orch2", kind: "sub", parent: main, agentName: "mp-orchestrator" });
    coreCommit(h, main, fresh);
    const refused = await handover(main, "cancel");
    assert.equal(details(refused).code, "not-ready");
    assert.match(text(refused), /never resurrected/);
    assert.equal(registry(h).handover?.phase, "committed", "a committed handover is not cancelled");
  });

  // hand 2559.
  test("cancels preparation without resurrecting an owner that exited after the checkpoint request", async () => {
    const worker = await h.addSession({ id: "Orch.W1", kind: "sub", parent: owner, agentName: "mp-worker" });
    const record = registerRunningWorker(h, worker);
    const prepared = corePrepare(h, main);
    assert.equal(prepared.handover?.origin, "manual");
    coreExit(h, prepared.owner!);

    const cancelled = await handover(main, "cancel");
    assert.equal(details(cancelled).status, "cancelled");
    const state = registry(h);
    assert.equal(state.owner?.status, "exited", "cancel must not reactivate a dead manual owner");
    assert.equal(state.owner?.generation, 1);
    assert.equal(canDispatch(state, 1, "bash").allowed, false);
    assert.ok(state.workers[record.workerId], "workers are preserved");
    assert.equal(details(cancelled).instruction, null, "no resume message for a dead owner");
    assert.doesNotMatch(text(cancelled), /write agent:\/\//);
    assert.match(text(cancelled), /replace-owner/);
  });

  test("cancel under a durable stop restores the lease but issues no resume message", async () => {
    corePrepare(h, main);
    requestStop({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      isSubagentProcess: false,
    });
    const cancelled = await handover(main, "cancel");
    assert.equal(details(cancelled).status, "cancelled");
    assert.equal(details(cancelled).instruction, null, "a stopped owner is never told to resume");
    assert.match(text(cancelled), /stop/i);
  });

  test("cancel marks a result recorded during the fenced preparation delivered, and stopped results stay pending", async () => {
    const worker = await h.addSession({ id: "Orch.W1", kind: "sub", parent: owner, agentName: "mp-worker" });
    const record = registerRunningWorker(h, worker);
    corePrepare(h, main);
    // The result omp delivered natively while the handover fenced the ledger.
    pendingResult(h, record, "result:w1:r1");
    assert.equal(registry(h).events[0]?.state, "pending");

    const cancelled = await handover(main, "cancel");
    assert.equal(details(cancelled).status, "cancelled", text(cancelled));
    const event = registry(h).events.find((entry) => entry.id === "result:w1:r1");
    assert.equal(event?.state, "delivered", "the restored owner may deliver again, so the result is drained");
    assert.equal(event?.lastDeliveredGeneration, 1);
    assert.equal(owner.sent.length, 0, "the drain re-injects nothing");

    // Under a durable stop the restored lease still may not deliver.
    corePrepare(h, main);
    pendingResult(h, record, "result:w1:r2");
    requestStop({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      isSubagentProcess: false,
    });
    assert.equal(details(await handover(main, "cancel")).status, "cancelled");
    assert.equal(registry(h).events.find((entry) => entry.id === "result:w1:r2")?.state, "pending");
  });

  // hand 2872: handover writes never drop unresolved event evidence.
  test("prepare and cancel never prune unresolved event evidence past 256 entries", async () => {
    const now = Date.now();
    const base = (id: string, index: number, kind: "result" | "question", state: string, response: unknown) => ({
      id,
      kind,
      workerId: `w-${index}`,
      name: `w-${index}`,
      runId: `r-${index}`,
      ownerGeneration: 1,
      createdAt: now + index,
      state,
      claim: null,
      attempts: 0,
      deliveredAt: state === "delivered" ? now + index : null,
      lastDeliveredGeneration: state === "delivered" ? 1 : null,
      lastError: null,
      response,
      payload: { summary: id },
    });
    mutateImplementation(h.coordinationDir, IMPL, (current) => {
      for (let i = 0; i < 120; i++) {
        current!.events.push(base(`pending-${i}`, i, "result", "pending", null) as never);
        current!.events.push(base(`uncertain-${i}`, 1000 + i, "result", "uncertain", null) as never);
        current!.events.push(
          base(`open-question-${i}`, 2000 + i, "question", "delivered", {
            state: "open",
            answeredAt: null,
            answeredByGeneration: null,
          }) as never,
        );
      }
      for (let i = 0; i < 50; i++) {
        current!.events.push(
          base(`answered-${i}`, 3000 + i, "question", "delivered", {
            state: "answered",
            answeredAt: now,
            answeredByGeneration: 1,
          }) as never,
        );
      }
      return { result: current };
    });
    const unresolved = () =>
      registry(h).events.filter(
        (event) =>
          event.state === "pending" ||
          event.state === "claimed" ||
          event.state === "uncertain" ||
          (event.kind === "question" && event.response?.state === "open"),
      ).length;
    assert.equal(unresolved(), 360, "unresolved evidence is retained past the old 256 cap");
    const prepared = await handover(main, "prepare");
    assert.equal(details(prepared).status, "prepared", text(prepared));
    const cancelled = await handover(main, "cancel");
    assert.equal(details(cancelled).status, "cancelled", text(cancelled));
    // The cancel restores a lease that may deliver, so the 120 pending results
    // are drained to delivered (delivery.ts); none is dropped.
    assert.equal(unresolved(), 240, "uncertain results and open questions survive the handover writes");
    const drained = registry(h).events.filter((event) => event.id.startsWith("pending-"));
    assert.equal(drained.length, 120, "every drained result is retained");
    assert.ok(drained.every((event) => event.state === "delivered"));
    assert.equal(registry(h).events.filter((event) => event.state === "uncertain").length, 120, "uncertain is never drained");
    assert.equal(registry(h).events.filter((event) => event.id.startsWith("answered-")).length, 50);
  });
});

describe("recover", () => {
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

  async function replaceOwner(reason: string) {
    return handover(main, "recover", { mode: "replace-owner", confirm: true, reason });
  }

  // hand 1647: an exited owner is recovered only by explicit new-generation replacement.
  test("recovers an exited owner only by explicit new-generation replacement and never resurrects it", async () => {
    const worker = await h.addSession({ id: "Orch.W1", kind: "sub", parent: owner, agentName: "mp-worker" });
    const record = registerRunningWorker(h, worker);
    const exited = coreExit(h, registry(h).owner!);
    assert.equal(canDispatch(exited, 1, "bash").allowed, false);
    assert.equal(details(await handover(main, "prepare")).code, "not-ready", "a dead owner cannot be prepared");

    const unconfirmed = await handover(main, "recover", { mode: "replace-owner" });
    assert.equal(details(unconfirmed).code, "forbidden");
    assert.equal(registry(h).handover, null, "an unconfirmed replacement records nothing");

    const replaced = await replaceOwner("explicit crash recovery");
    assert.ok(!replaced.isError, text(replaced));
    assert.equal(details(replaced).status, "recovery-prepared");
    const state = registry(h);
    assert.equal(state.handover?.origin, "owner-recovery");
    assert.equal(state.handover?.phase, "prepared");
    assert.equal(state.handover?.fromOwner.status, "exited", "exited provenance is preserved");
    assert.equal(state.handover?.readyAck, null, "recovery never fabricates an acknowledgement");
    assert.ok(state.handover!.toGeneration > exited.generationHighWater, "a strictly higher generation is reserved");
    assert.equal(details(replaced).generation, state.handover!.toGeneration);
    assert.equal(state.owner?.status, "paused");
    assert.ok(state.workers[record.workerId], "workers survive");
    assert.match(text(replaced), /action=commit/, "the fresh owner is launched through commit");
    assert.equal(main.sent.length, 0, "recover sends nothing itself");

    // Core still allows read-only work while the recovery journal is prepared and unacknowledged.
    const fence = await owner.fire("tool_call", { toolName: "bash", toolCallId: "tc-x", input: {} });
    assert.equal(fence?.block, true, "the exited generation is never resurrected");
  });

  test("replace-owner refuses a live owner and a pending handover", async () => {
    const live = await replaceOwner("not dead");
    assert.equal(details(live).code, "not-ready");
    assert.match(text(live), /confirmed exited owner \(current: active\)/);
    corePrepare(h, main);
    coreExit(h, registry(h).owner!);
    const pending = await replaceOwner("prepared journal still pending");
    assert.equal(details(pending).code, "conflict");
    assert.equal(registry(h).handover?.origin, "manual");
  });

  // hand 893 + 1712 (replace-owner half): monotonic generations; foreign replacement refused.
  test("replaces an exited adopted owner with a strictly higher generation and refuses a foreign supervisor", async () => {
    const worker = await h.addSession({ id: "Orch.W1", kind: "sub", parent: owner, agentName: "mp-worker" });
    const record = registerRunningWorker(h, worker);
    corePrepare(h, main);
    coreAck(h);
    const fresh = await h.addSession({ id: "Orch2", kind: "sub", parent: main, agentName: "mp-orchestrator" });
    coreCommit(h, main, fresh);
    const adopted = coreAdopt(h, fresh);
    assert.equal(adopted.owner?.generation, 2);
    const adoptedJournal = adopted.handover!.id;
    const savedWorker = structuredClone(adopted.workers[record.workerId]);
    pendingResult(h, adopted.workers[record.workerId], "result:adopted-exit:pending", 2);
    const exited = coreExit(h, adopted.owner!);
    assert.equal(exited.handover?.phase, "adopted", "the adopted journal remains durable history");

    const reportResult = await handover(main, "recover");
    assert.equal(details(reportResult).status, "report");
    assert.match(details(reportResult).recommendation, /replace-owner/);

    const foreign = await h.addSession({ id: "foreign", kind: "main" });
    const before = readFileSync(statePath(h), "utf8");
    const foreignReplace = await handover(foreign, "recover", { mode: "replace-owner", confirm: true });
    assert.equal(details(foreignReplace).code, "forbidden");
    assert.equal(readFileSync(statePath(h), "utf8"), before, "foreign replace must not mutate bytes");
    assert.equal(details(await handover(fresh, "recover", { mode: "replace-owner", confirm: true })).code, "forbidden");
    const abandonAdopted = await handover(main, "recover", { mode: "abandon", confirm: true });
    assert.equal(details(abandonAdopted).code, "conflict", "an adopted journal is never abandoned");
    assert.equal(readFileSync(statePath(h), "utf8"), before);

    const replaced = await replaceOwner("explicit recovery after the adopted owner exited");
    assert.ok(!replaced.isError, text(replaced));
    const after = registry(h);
    assert.ok(after.handover!.toGeneration > exited.generationHighWater);
    assert.ok(after.handover!.toGeneration > 2);
    assert.deepEqual(after.workers[record.workerId], savedWorker, "worker evidence is preserved exactly");
    assert.equal(after.events.find((event) => event.id === "result:adopted-exit:pending")?.state, "pending");
    assert.equal(after.handoverHistory.find((entry) => entry.id === adoptedJournal)?.phase, "adopted");

    // The old generations stay fenced.
    assert.equal((await fresh.fire("tool_call", { toolName: "bash", toolCallId: "tc-2", input: {} }))?.block, true);
    assert.equal((await owner.fire("tool_call", { toolName: "bash", toolCallId: "tc-1", input: {} }))?.block, true);
  });

  // hand 1859: cancelling an uncommitted recovery restores the exited lease, never active.
  test("cancels an uncommitted recovery without resurrecting the exited owner, and still allows recovery", async () => {
    const worker = await h.addSession({ id: "Orch.W1", kind: "sub", parent: owner, agentName: "mp-worker" });
    const record = registerRunningWorker(h, worker);
    pendingResult(h, record, "result:recovery-cancel:pending");
    coreExit(h, registry(h).owner!);
    assert.ok(!(await replaceOwner("recovery that is never committed")).isError);
    assert.equal(canDispatch(registry(h), 1, "bash").allowed, false);
    const pendingReport = await handover(main, "recover");
    assert.match(details(pendingReport).recommendation, /mode=cancel/);
    assert.match(details(pendingReport).recommendation, /replace-owner/);
    const retry = await replaceOwner("second attempt while recovery is pending");
    assert.equal(details(retry).code, "not-ready");
    assert.match(text(retry), /Cancel it first/);

    const cancelled = await handover(main, "cancel");
    assert.equal(details(cancelled).status, "cancelled");
    const afterCancel = registry(h);
    assert.equal(afterCancel.owner?.status, "exited", "cancelling a recovery restores the exited lease, not active");
    assert.equal(afterCancel.owner?.generation, 1);
    assert.equal(canDispatch(afterCancel, 1, "bash").allowed, false);
    assert.equal(afterCancel.events.find((event) => event.id === "result:recovery-cancel:pending")?.state, "pending");
    assert.equal(details(cancelled).instruction, null, "no resume message is issued for the dead owner");

    const recovered = await replaceOwner("retry explicit recovery after cancellation");
    assert.ok(!recovered.isError, text(recovered));
    assert.ok(registry(h).handover!.toGeneration > afterCancel.generationHighWater);

    // Same safety through the recover-cancel alias.
    const alias = await handover(main, "recover", { mode: "cancel" });
    assert.equal(details(alias).status, "cancelled");
    assert.equal(registry(h).owner?.status, "exited");
    assert.equal(details(alias).instruction, null, "recover-cancel must not resume a dead owner either");
    assert.match(text(alias), /was not resumed/);
    assert.ok(registry(h).workers[record.workerId]);
  });

  // hand 2117.
  test("recover mode=cancel gives the restored live owner the same resume instruction as action=cancel", async () => {
    corePrepare(h, main);
    const cancelled = await handover(main, "recover", { mode: "cancel" });
    assert.equal(details(cancelled).status, "cancelled");
    assert.equal(registry(h).owner?.status, "active");
    const instruction = details(cancelled).instruction as Instruction;
    assert.equal(instruction.path, "agent://Orch");
    assert.match(instruction.content, /CANCELLED/);
  });

  // hand 2613 (abandon half).
  test("abandon needs confirm and never resurrects a committed old owner", async () => {
    corePrepare(h, main);
    coreAck(h);
    const fresh = await h.addSession({ id: "Orch2", kind: "sub", parent: main, agentName: "mp-orchestrator" });
    coreCommit(h, main, fresh);
    assert.equal(details(await handover(main, "recover", { mode: "abandon" })).code, "forbidden");
    const abandoned = await handover(main, "recover", { mode: "abandon", confirm: true, reason: "operator test abandon" });
    assert.equal(details(abandoned).status, "abandoned", text(abandoned));
    const state = registry(h);
    assert.equal(state.handover?.phase, "failed");
    assert.equal(state.owner, null, "no old generation is resurrected");
    assert.ok(existsSync(state.handover!.checkpointPath!), "the checkpoint is preserved");
    assert.equal((await owner.fire("tool_call", { toolName: "bash", toolCallId: "tc-1", input: {} }))?.block, true);
  });

  test("recover refuses unknown and launch-retry modes and non-supervisor callers", async () => {
    const retry = await handover(main, "recover", { mode: "retry-commit" });
    assert.equal(details(retry).code, "invalid");
    assert.match(text(retry), /never resent/);
    assert.equal(details(await handover(owner, "recover")).code, "forbidden");
  });

  // hand 2195 + 2791: uncertain evidence is reported, never resolved or replayed.
  test("the recovery report surfaces uncertain answers and claims and never sends or resolves them", async () => {
    const worker = await h.addSession({ id: "Orch.W1", kind: "sub", parent: owner, agentName: "mp-worker" });
    const record = registerRunningWorker(h, worker);
    ensureEvent({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      expectedGeneration: 1,
      event: {
        id: "q-uncertain",
        kind: "question",
        workerId: record.workerId,
        name: record.name,
        runId: record.runId,
        ownerGeneration: 1,
        payload: { question: "Answer with uncertain send boundary" },
      },
    });
    // Mark the question delivered-and-open, then the answer's send boundary uncertain.
    mutateImplementation(h.coordinationDir, IMPL, (current) => {
      const event = current!.events.find((entry) => entry.id === "q-uncertain")!;
      event.state = "delivered";
      event.response = { state: "open", answeredAt: null, answeredByGeneration: null };
      return { result: current };
    });
    markQuestionAnswerUncertain({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      generation: 1,
      workerId: record.workerId,
      reason: "answer send boundary uncertain",
    });
    pendingResult(h, record, "result:w1:r1");
    claimEventsForDelivery({ coordinationDir: h.coordinationDir, implementationId: IMPL, generation: 1 });
    // A same-generation restart turns the in-flight claim uncertain.
    reconcileClaimedEventsOnRestart({ coordinationDir: h.coordinationDir, implementationId: IMPL, generation: 1 });
    const before = readFileSync(statePath(h), "utf8");

    await main.fire("session_start", {});
    const reportResult = await handover(main, "recover");
    assert.equal(details(reportResult).status, "report");
    assert.match(text(reportResult), /2 uncertain/);
    assert.equal(readFileSync(statePath(h), "utf8"), before, "recovery inspection never resolves or replays");
    assert.equal(main.sent.length, 0, "recovery inspection sends nothing");
    assert.equal(owner.sent.length, 0);
  });
});

describe("persistence recovery", () => {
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

  // hand 2655.
  test("fails closed on stale locks and corruption, and recovers only by explicit confirmation", async () => {
    const workers = ["a", "b", "c"].map((name) => `Orch.${name}`);
    for (const id of workers) {
      registerRunningWorker(h, await h.addSession({ id, kind: "sub", parent: owner, agentName: "mp-worker" }));
    }
    assert.deepEqual(Object.keys(registry(h).workers).sort(), workers);
    const paths = coordinationPaths(h.coordinationDir, IMPL);
    const foreign = await h.addSession({ id: "foreign", kind: "main" });

    // A stale lock (dead pid, old timestamp) fails closed; an explicit clear works.
    writeFileSync(paths.lockPath, JSON.stringify({ token: "dead", pid: 999999, at: Date.now() - 3_600_000 }), "utf8");
    assertReadRefused(h, "stale-lock");
    const lockBytes = readFileSync(paths.lockPath, "utf8");
    const foreignClear = await handover(foreign, "recover", { mode: "clear-stale-lock", confirm: true });
    assert.equal(details(foreignClear).code, "forbidden");
    assert.equal(readFileSync(paths.lockPath, "utf8"), lockBytes, "a foreign clear must not mutate the lock");
    assert.equal(details(await handover(owner, "recover", { mode: "clear-stale-lock", confirm: true })).code, "forbidden");
    assert.equal(details(await handover(main, "recover", { mode: "clear-stale-lock" })).code, "forbidden");
    const cleared = await handover(main, "recover", { mode: "clear-stale-lock", confirm: true });
    assert.equal(details(cleared).status, "lock-cleared", text(cleared));
    assert.equal(registry(h).owner?.generation, 1, "the registry reads again once the lock is cleared");

    // Corrupt state fails closed; a foreign restore touches nothing.
    assert.ok(existsSync(paths.backupPath), "mutations keep a durable backup");
    writeFileSync(paths.statePath, "{ definitely not json", "utf8");
    const corruptBytes = readFileSync(paths.statePath, "utf8");
    const backupBytes = readFileSync(paths.backupPath, "utf8");
    assertReadRefused(h, "corrupt");
    const foreignRestore = await handover(foreign, "recover", { mode: "restore-backup", confirm: true });
    assert.equal(details(foreignRestore).code, "forbidden");
    assert.equal(readFileSync(paths.statePath, "utf8"), corruptBytes);
    assert.equal(readFileSync(paths.backupPath, "utf8"), backupBytes);

    // With corrupt state, authority comes from the validated backup before the lock is cleared.
    writeFileSync(paths.lockPath, JSON.stringify({ token: "dead-2", pid: 999999, at: Date.now() - 3_600_000 }), "utf8");
    const clearWhileCorrupt = await handover(main, "recover", { mode: "clear-stale-lock", confirm: true });
    assert.equal(details(clearWhileCorrupt).status, "lock-cleared", text(clearWhileCorrupt));
    assert.equal(existsSync(paths.lockPath), false);

    // Unparseable current state is unproven execution authority: restore refuses without mutating.
    const refused = await handover(main, "recover", { mode: "restore-backup", confirm: true });
    assert.equal(details(refused).code, "corrupt");
    assert.match(text(refused), /could not be validated/);
    assert.match(text(refused), /archive|move|rename/);
    assert.equal(readFileSync(paths.statePath, "utf8"), corruptBytes);
    assert.equal(readFileSync(paths.backupPath, "utf8"), backupBytes);
    assert.equal(details(await handover(main, "recover", { mode: "restore-backup" })).code, "forbidden");

    // Only a deliberate operator archive of the damaged registry lets restore proceed.
    renameSync(paths.statePath, join(paths.implementationDir, "state.json.unreadable"));
    const restored = await handover(main, "recover", { mode: "restore-backup", confirm: true });
    assert.equal(details(restored).status, "restored", text(restored));
    const after = registry(h);
    assert.equal(after.owner?.generation, 1);
    assert.deepEqual(Object.keys(after.workers).sort(), ["Orch.a", "Orch.b"], "the backup is one version behind");
  });

  // hand 3025 (registry half): a malformed owner record is corrupt; restore-backup recovers it.
  test("a malformed authoritative owner record reads as corrupt and restore-backup recovers it", async () => {
    registerRunningWorker(h, await h.addSession({ id: "Orch.a", kind: "sub", parent: owner, agentName: "mp-worker" }));
    const validBytes = readFileSync(statePath(h), "utf8");
    const malformed = JSON.parse(validBytes);
    malformed.owner.loadout = {};
    writeFileSync(statePath(h), JSON.stringify(malformed), "utf8");
    assertReadRefused(h, "corrupt");
    assert.equal(readFileSync(statePath(h), "utf8"), JSON.stringify(malformed), "a corrupt read must not mutate");
    const restored = await handover(main, "recover", { mode: "restore-backup", confirm: true });
    assert.equal(details(restored).status, "restored", text(restored));
    assert.equal(registry(h).owner?.loadout, null);
  });
});

describe("relay delivery outcome", () => {
  let h: Harness;
  let main: FakeSession;
  let owner: FakeSession;
  let worker: FakeSession;
  let record: WorkerRecord;

  beforeEach(async () => {
    h = await createHarness();
    main = await h.addSession({ id: "main", kind: "main" });
    owner = await h.addSession({ id: "Orch", kind: "sub", parent: main, agentName: "mp-orchestrator" });
    establish(h, main, owner);
    worker = await h.addSession({ id: "Orch.W1", kind: "sub", parent: owner, agentName: "mp-worker" });
    record = registerRunningWorker(h, worker);
    requestStop({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      isSubagentProcess: false,
    });
  });
  afterEach(() => h.dispose());

  /** What the fence does on an allowed relay: claim the send, then note the tool call. */
  function claimRelay(toolCallId: string) {
    const claim = claimWorkerShutdownSend({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      workerId: record.workerId,
      runId: record.runId,
      expectedSessionFile: record.sessionFile,
      expectedRuntimeId: record.workerId,
    });
    assert.equal(claim.claimed, true);
    noteRelayClaim(toolCallId, { implementationId: IMPL, workerId: record.workerId, runId: record.runId });
  }

  function delivery() {
    return registry(h).shutdown?.workers.find((entry) => entry.workerId === record.workerId)?.delivery ?? null;
  }

  function relayResult(toolCallId: string, isError: boolean, message = "ok") {
    return owner.fire("tool_result", {
      toolName: "write",
      toolCallId,
      input: { path: `agent://${record.workerId}`, content: "stop" },
      content: [{ type: "text", text: message }],
      isError,
    });
  }

  test("records delivered when the owner's claimed relay write completes", async () => {
    claimRelay("tc-relay");
    assert.equal(delivery()?.state, "sending");
    await relayResult("tc-relay", false);
    assert.equal(delivery()?.state, "delivered");
    assert.equal(delivery()?.targetSessionFile, record.sessionFile);
  });

  test("records failed with the error text when the relay write errors", async () => {
    claimRelay("tc-relay");
    await relayResult("tc-relay", true, "agent Orch.W1 is not reachable");
    assert.equal(delivery()?.state, "failed");
    assert.equal(delivery()?.error, "agent Orch.W1 is not reachable");
  });

  test("ignores unclaimed tool calls, other sessions, and repeated results", async () => {
    await relayResult("tc-unclaimed", false);
    assert.equal(delivery(), null, "an unclaimed write records nothing");

    claimRelay("tc-relay");
    await worker.fire("tool_result", {
      toolName: "write",
      toolCallId: "tc-relay",
      input: { path: `agent://${record.workerId}`, content: "stop" },
      content: [{ type: "text", text: "ok" }],
      isError: false,
    });
    assert.equal(delivery()?.state, "sending", "a non-owner session never records the outcome");

    await relayResult("tc-relay", true, "late failure");
    assert.equal(delivery()?.state, "sending", "the claim is consumed once, by the first result");
  });

  test("a recorded outcome is final: a second claimed result does not downgrade it", async () => {
    claimRelay("tc-relay");
    await relayResult("tc-relay", false);
    noteRelayClaim("tc-again", { implementationId: IMPL, workerId: record.workerId, runId: record.runId });
    await relayResult("tc-again", true, "should not overwrite");
    assert.equal(delivery()?.state, "delivered");
  });
});

// hand 1300 + 1412: runtime-error notices are deduplicated per distinct fault and rearm after a clear.
describe("runtime-error notices", () => {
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

  function recordFault(phase: string, message: string, generation = 1, lease: FakeSession = owner) {
    recordRuntimeError({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      generation,
      sessionFile: lease.sessionFile,
      runtimeId: lease.agentId,
      phase,
      message,
    });
  }

  function clearFault(generation = 1, lease: FakeSession = owner) {
    clearRuntimeError({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      generation,
      sessionFile: lease.sessionFile,
      runtimeId: lease.agentId,
    });
  }

  function notices(session: FakeSession, generation = 1) {
    return session.sent.filter(
      (entry) =>
        entry.message.customType === "subagent_handover" &&
        /Managed runtime error/.test(entry.message.content) &&
        new RegExp(`generation ${generation}`).test(entry.message.content),
    );
  }

  test("notifies once per distinct fault and rearms after the error clears", () => {
    recordFault("attach", "repeatable fault");
    main.tick();
    assert.equal(notices(main).length, 1, "the first fault is reported");
    const [first] = notices(main);
    assert.match(first!.message.content, /attach/);
    assert.match(first!.message.content, /repeatable fault/);
    assert.deepEqual(first!.options, { deliverAs: "steer", triggerTurn: true });
    main.tick();
    assert.equal(notices(main).length, 1, "an unchanged persisted fault is not repeated");
    recordFault("attach", "repeatable fault");
    main.tick();
    assert.equal(notices(main).length, 1, "an identical rewrite (retry) stays deduplicated");

    clearFault();
    main.tick();
    assert.equal(notices(main).length, 1, "observing absence does not itself notify");
    recordFault("attach", "repeatable fault");
    main.tick();
    assert.equal(notices(main).length, 2, "the same fault recurring after a clear is a new notice");
    main.tick();
    assert.equal(notices(main).length, 2);

    recordFault("adoption", "persistent adoption fault");
    main.tick();
    assert.equal(notices(main).length, 3, "a changed phase is a new notice");
    recordFault("adoption", "changed adoption fault detail");
    main.tick();
    assert.equal(notices(main).length, 4, "a changed message is a new notice");
    main.tick();
    assert.equal(notices(main).length, 4);
  });

  test("a fault of a later generation is a distinct notice", async () => {
    recordFault("attach", "same text");
    main.tick();
    corePrepare(h, main);
    coreAck(h);
    const fresh = await h.addSession({ id: "Orch2", kind: "sub", parent: main, agentName: "mp-orchestrator" });
    coreCommit(h, main, fresh);
    recordFault("attach", "same text", 2, fresh);
    main.tick();
    assert.equal(notices(main, 1).length, 1);
    assert.equal(notices(main, 2).length, 1, "the new generation's fault is reported once");
  });

  test("only the supervisor session is notified, with one poller across repeated session_start", async () => {
    await main.fire("session_start", {});
    await main.fire("session_start", {});
    recordFault("attach", "fault");
    main.tick();
    assert.equal(notices(main).length, 1, "a repeated session_start does not add a second poller");
    owner.tick();
    assert.equal(owner.sent.length, 0, "the owner session never notifies");
    const foreign = await h.addSession({ id: "foreign", kind: "main" });
    foreign.tick();
    assert.equal(foreign.sent.length, 0, "a foreign main session never notifies");
  });

  test("a registry established after session_start is picked up by the running poller", async () => {
    const later = await h.addSession({ id: "Orch-later", kind: "sub", parent: main, agentName: "mp-orchestrator" });
    establishImplementation({
      coordinationDir: h.coordinationDir,
      implementationId: "impl-2",
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      owner: ownerFromInput(
        {
          generation: 1,
          name: later.agentName,
          agent: "mp-orchestrator",
          runtimeId: later.agentId,
          surface: later.agentId,
          sessionFile: later.sessionFile,
          sessionId: later.sessionId,
          activityFile: null,
          contextStateFile: null,
          task: "brief",
          loadout: null,
        },
        Date.now(),
      ),
    });
    recordRuntimeError({
      coordinationDir: h.coordinationDir,
      implementationId: "impl-2",
      generation: 1,
      sessionFile: later.sessionFile,
      runtimeId: later.agentId,
      phase: "attach",
      message: "second implementation fault",
    });
    main.tick();
    assert.equal(main.sent.filter((entry) => /impl-2/.test(entry.message.content)).length, 1);
  });
});
