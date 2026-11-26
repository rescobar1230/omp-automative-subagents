/**
 * D2: `commit`, the supervisor's fresh-owner launch gate, `subagent_adopt`,
 * and the retired old owner (brief item 11; `hand` 410–2654 D2 cases, 2971,
 * 10170–11026 "mark retired, no further wakes", 3992 commit/cancel/reload,
 * 4143). Seam: the `tests/omp/harness.ts` fake host (`callTool`,
 * `fire("before_subagent_spawn" | "tool_call" | "session_start")`).
 * Preconditions are built through `src/core`, never through sibling actions.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import { getSubagentActivityFile, writeSubagentActivityFile } from "../../src/core/activity.ts";
import {
  beginHandover,
  beginOwnerReplacement,
  cancelHandover,
  claimEventsForDelivery,
  coordinationPaths,
  ensureEvent,
  establishImplementation,
  finalizeEventDelivery,
  finishWorker,
  markHandoverLaunchState,
  markOwnerExited,
  markQuestionAnswered,
  ownerFromInput,
  questionEventId,
  readImplementation,
  recordReadyAck,
  registerWorker,
  requestStop,
  type ImplementationState,
  type WorkerRecord,
} from "../../src/core/coordination.ts";
import { commitPreparedHandover, launchPath } from "../../src/omp/actions/commit.ts";
import type { Runtime } from "../../src/omp/extension.ts";
import type { ToolResult } from "../../src/omp/host.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";

const IMPL = "impl-1";
const AGENT = "mp-orchestrator";

let h: Harness;
let main: FakeSession;
let owner: FakeSession;

function text(result: ToolResult): string {
  return result.content.map((entry) => entry.text).join("\n");
}

function registry(): ImplementationState {
  const state = readImplementation(h.coordinationDir, IMPL);
  assert.ok(state, "registry exists");
  return state;
}

function statePath(): string {
  return coordinationPaths(h.coordinationDir, IMPL).statePath;
}

function tamper(mutate: (raw: ImplementationState) => void): string {
  // Raw on-disk JSON, rewritten to simulate a tampered or legacy registry.
  const raw = JSON.parse(readFileSync(statePath(), "utf8")) as ImplementationState;
  mutate(raw);
  const bytes = JSON.stringify(raw, null, 2);
  writeFileSync(statePath(), bytes, "utf8");
  return bytes;
}

function activityFile(): string {
  return getSubagentActivityFile(dirname(owner.sessionFile), owner.agentId);
}

function establish(): void {
  establishImplementation({
    coordinationDir: h.coordinationDir,
    implementationId: IMPL,
    supervisorSessionId: main.sessionId,
    supervisorSessionFile: main.sessionFile,
    owner: ownerFromInput(
      {
        generation: 1,
        name: owner.agentId,
        agent: AGENT,
        runtimeId: owner.agentId,
        surface: owner.agentId,
        sessionFile: owner.sessionFile,
        sessionId: owner.sessionId,
        activityFile: activityFile(),
        contextStateFile: null,
        task: "Approved brief: build the thing",
        loadout: null,
        ownerIdentity: { agentId: owner.agentId, sessionFile: owner.sessionFile, runtimeId: "rt-owner" },
      },
      1_700_000_000_000,
    ),
  });
}

/** Owner telemetry as P2 writes it; `settled` means agent_end after the ack. */
function writeActivity(settled: boolean): void {
  writeSubagentActivityFile(activityFile(), {
    version: 1,
    runningChildId: owner.agentId,
    createdAt: 1,
    updatedAt: Date.now() + 10,
    sequence: 9,
    latestEvent: settled ? "agent_end" : "tool_execution_start",
    phase: settled ? "waiting" : "active",
    agentActive: !settled,
    turnActive: !settled,
    providerActive: false,
    toolActive: !settled,
  });
}

function prepare(): ImplementationState {
  return beginHandover({
    coordinationDir: h.coordinationDir,
    implementationId: IMPL,
    supervisorSessionId: main.sessionId,
    isSubagentProcess: false,
  });
}

function acknowledge(prepared: ImplementationState): void {
  recordReadyAck({
    coordinationDir: h.coordinationDir,
    implementationId: IMPL,
    generation: 1,
    handoverId: prepared.handover!.id,
    checkpoint: "# Checkpoint\n\n- stage: test",
  });
}

/** Prepared, acknowledged and quiescent: ready to commit. */
function readyToCommit(): ImplementationState {
  const prepared = prepare();
  acknowledge(prepared);
  writeActivity(true);
  return registry();
}

function commit(session: FakeSession = main): Promise<ToolResult> {
  return session.callTool("subagent_handover", { action: "commit", implementation: IMPL });
}

function tokenOf(result: ToolResult): string {
  const taskCall = result.details?.taskCall as { task: string };
  const token = /subagent_adopt \{"token":"([^"]+)"\}/.exec(taskCall.task)?.[1];
  assert.ok(token, "the task text embeds the launch token");
  return token;
}

function spawn(session: FakeSession, agent = AGENT) {
  return session.fire("before_subagent_spawn", { agent });
}

function freshOwner(id = "Fresh", parent: FakeSession = main, agentName = AGENT): Promise<FakeSession> {
  return h.addSession({ id, kind: "sub", parent, agentName });
}

function adopt(session: FakeSession, token: string): Promise<ToolResult> {
  return session.callTool("subagent_adopt", { token });
}

function toolCall(session: FakeSession, toolName: string, input: Record<string, unknown> = {}) {
  return session.fire("tool_call", { toolName, toolCallId: `tc-${toolName}`, input });
}

function launchRecord(): Record<string, unknown> {
  return JSON.parse(readFileSync(launchPath(h.coordinationDir, IMPL), "utf8"));
}

function worker(id: string): WorkerRecord {
  return {
    workerId: id,
    runId: `call-${id}`,
    runtimeId: id,
    name: id.split(".").at(-1)!,
    agent: "mp-worker",
    task: "slice",
    surface: null,
    sessionFile: `${owner.sessionFile.replace(/\.jsonl$/, "")}/${id}.jsonl`,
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

beforeEach(async () => {
  h = await createHarness();
  main = await h.addSession({ id: "main", kind: "main" });
  owner = await h.addSession({ id: "Orch", kind: "sub", parent: main, agentName: AGENT });
  establish();
});

afterEach(() => h.dispose());

describe("commit (hand 433, 2024, 3992 commit/cancel/reload)", () => {
  test("refuses with a running worker, before the ack, and while the owner is busy", async () => {
    registerWorker({ coordinationDir: h.coordinationDir, implementationId: IMPL, generation: 1, worker: worker("Orch.W") });
    const prepared = prepare();
    acknowledge(prepared);
    writeActivity(true);
    const busyWorker = await commit();
    assert.equal(busyWorker.details?.code, "not-ready");
    assert.match(text(busyWorker), /1 running worker must finish first/);
    finishWorker({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      generation: 1,
      workerId: "Orch.W",
      expectedRunId: "call-Orch.W",
      resultEventId: null,
    });
    assert.equal((await commit()).details?.status, "committed", "a finished worker no longer blocks commit");
  });

  test("refuses before the ack and while the owner still has a run in flight", async () => {
    const prepared = prepare();
    const beforeAck = await commit();
    assert.equal(beforeAck.details?.code, "not-ready");
    assert.match(text(beforeAck), /no generation-tied checkpoint acknowledgement/);

    acknowledge(prepared);
    writeActivity(false);
    const inFlight = await commit();
    assert.equal(inFlight.details?.code, "not-ready");
    assert.match(text(inFlight), /active run or in-flight tool work/);
    assert.equal(registry().handover?.phase, "prepared");
    assert.equal(existsSync(launchPath(h.coordinationDir, IMPL)), false, "a refused commit writes no launch record");
  });

  test("commits a quiescent handover, stores only the token hash, and returns the exact task call", async () => {
    const prepared = readyToCommit();
    const result = await commit();
    assert.ok(!result.isError, text(result));
    assert.equal(result.details?.status, "committed");

    const state = registry();
    assert.equal(state.handover?.phase, "committed");
    assert.equal(state.owner?.generation, 2);
    assert.equal(state.owner?.status, "pending_adoption");
    assert.equal(state.owner?.launchState, "pending");
    assert.equal(state.owner?.agent, AGENT, "the fresh owner is the same agent definition (§4.3)");
    assert.notEqual(state.owner?.sessionFile, owner.sessionFile);
    assert.deepEqual(state.previousOwners.map((lease) => lease.generation), [1]);

    const token = tokenOf(result);
    const taskCall = result.details?.taskCall as { agent: string; task: string };
    assert.equal(taskCall.agent, AGENT);
    assert.ok(taskCall.task.includes(prepared.handover!.checkpointPath!), "the task names the checkpoint path");
    assert.match(taskCall.task, /Approved brief: build the thing/);
    assert.ok(Buffer.from(token, "base64url").length >= 16, "the token carries at least 128 bits");

    const record = launchRecord();
    assert.equal(record.handoverId, prepared.handover!.id);
    assert.equal(record.generation, 2);
    assert.equal(record.agent, AGENT);
    assert.equal(record.tokenHash, createHash("sha256").update(token).digest("hex"));
    assert.equal(readFileSync(launchPath(h.coordinationDir, IMPL), "utf8").includes(token), false, "the token is never stored");
  });

  test("is supervisor-only", async () => {
    readyToCommit();
    const foreignMain = await h.addSession({ id: "other-main", kind: "main" });
    for (const caller of [owner, foreignMain]) {
      const refused = await commit(caller);
      assert.equal(refused.details?.code, "forbidden", text(refused));
    }
    assert.equal(registry().handover?.phase, "prepared");
  });

  test("commitPreparedHandover commits for an automatic caller with the supervisor's runtime (D3 export)", () => {
    const state = readyToCommit();
    const runtime: Runtime = {
      identity: { agentId: main.agentId, sessionFile: main.sessionFile, runtimeId: "rt-main" },
      coordinationDir: h.coordinationDir,
      now: Date.now,
      sendMessage: () => {},
    };
    const result = commitPreparedHandover(state, main.ctx, runtime);
    assert.equal(result.details?.status, "committed", text(result));
    assert.equal(registry().owner?.status, "pending_adoption");
    tokenOf(result);
  });

  test("commits an owner-recovery journal without a live owner, but refuses legacy inferred provenance (hand 2024)", async () => {
    markOwnerExited({ coordinationDir: h.coordinationDir, implementationId: IMPL, generation: 1, sessionFile: owner.sessionFile });
    beginOwnerReplacement({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      reason: "owner exited",
    });
    const valid = readFileSync(statePath(), "utf8");
    const legacy = tamper((raw) => {
      raw.handover!.fromOwner.status = "retiring";
    });
    const refused = await commit();
    assert.equal(refused.isError, true);
    assert.match(text(refused), /does not preserve a confirmed exited owner/);
    assert.equal(readFileSync(statePath(), "utf8"), legacy, "the refused commit does not mutate the registry");
    assert.equal(existsSync(launchPath(h.coordinationDir, IMPL)), false);

    writeFileSync(statePath(), valid, "utf8");
    const committed = await commit();
    assert.equal(committed.details?.status, "committed", text(committed));
  });

  test("a stop refuses commit; cancel and a supervisor reload never commit or launch (hand 3992)", async () => {
    const prepared = readyToCommit();
    requestStop({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      isSubagentProcess: false,
      reason: "operator stop",
    });
    const refused = await commit();
    assert.equal(refused.isError, true);
    assert.match(text(refused), /stop/i);
    assert.equal(registry().handover?.id, prepared.handover!.id);
    assert.equal(registry().handover?.phase, "prepared");
    assert.equal(existsSync(launchPath(h.coordinationDir, IMPL)), false);

    cancelHandover({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      isSubagentProcess: false,
      handoverId: prepared.handover!.id,
    });
    await main.fire("session_start", {});
    const reloaded = registry();
    assert.equal(reloaded.execution.state, "stopped");
    assert.equal(reloaded.handover?.phase, "cancelled");
    assert.equal(existsSync(launchPath(h.coordinationDir, IMPL)), false, "reload never launches a fresh owner");
    assert.equal(await spawn(main), undefined, "no launch is pending, so the supervisor's spawn is not gated");
    assert.equal((await commit()).details?.code, "not-ready", "a cancelled handover cannot be committed");
  });
});
