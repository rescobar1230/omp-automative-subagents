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
  commitHandover,
  coordinationPaths,
  ensureEvent,
  establishImplementation,
  markOwnerExited,
  mutateImplementation,
  ownerFromInput,
  readImplementation,
  recordReadyAck,
  registerWorker,
  requestStop,
  type ImplementationState,
  type WorkerRecord,
} from "../../src/core/coordination.ts";
import type { ToolResult } from "../../src/omp/host.ts";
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
    assert.equal(unresolved(), 360, "handover writes never drop unresolved evidence");
    assert.equal(registry(h).events.filter((event) => event.id.startsWith("answered-")).length, 50);
  });
});
