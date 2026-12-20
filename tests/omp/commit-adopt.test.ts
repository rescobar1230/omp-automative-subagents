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
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { getSubagentActivityFile, writeSubagentActivityFile } from "../../src/core/activity.ts";
import { CONTEXT_HANDOVER_TOKENS } from "../../src/core/context-policy.ts";
import { DEFAULT_TOOL_BUDGETS } from "../../src/core/liveness.ts";
import {
  beginHandover,
  beginOwnerReplacement,
  cancelHandover,
  claimEventsForDelivery,
  commitHandover,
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
  reserveManagedEstablishment,
  type ImplementationState,
  type WorkerRecord,
} from "../../src/core/coordination.ts";
import { commitPreparedHandover, launchPath, placeholderRuntimeId, placeholderSessionFile } from "../../src/omp/actions/commit.ts";
import { DEFAULT_AUTOMATIC_HANDOVER_AGENTS, type Runtime } from "../../src/omp/extension.ts";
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

/** The returned `task` call, checked at runtime before use. */
function taskCallOf(result: ToolResult): { agent: string; task: string } {
  const taskCall = result.details?.taskCall;
  assert.ok(taskCall && typeof taskCall === "object" && "agent" in taskCall && "task" in taskCall, text(result));
  const { agent, task } = taskCall;
  assert.ok(typeof agent === "string" && typeof task === "string");
  return { agent, task };
}

function tokenOf(result: ToolResult): string {
  const taskCall = taskCallOf(result);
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
    const taskCall = taskCallOf(result);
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
      automaticHandoverAgents: DEFAULT_AUTOMATIC_HANDOVER_AGENTS,
      handoverThresholdTokens: CONTEXT_HANDOVER_TOKENS,
      successionThresholdTokens: 127_000,
      successionPlain: false,
      agentsDir: join(h.root, "agents"),
      livenessStuckAfterMs: null,
      livenessToolBudgets: DEFAULT_TOOL_BUDGETS,
      now: Date.now,
      sendMessage: () => {},
      exec: (command, args, options) => main.pi.exec(command, args, options),
      getThinkingLevel: () => main.pi.getThinkingLevel(),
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

/** Committed, launched through the supervisor's spawn gate, and the fresh session started. */
async function launched(id = "Fresh"): Promise<{ token: string; fresh: FakeSession }> {
  const committed = await commit();
  assert.equal(committed.details?.status, "committed", text(committed));
  assert.equal(await spawn(main), undefined, "the committed launch crosses the gate once");
  return { token: tokenOf(committed), fresh: await freshOwner(id) };
}

describe("fresh-owner launch gate (before_subagent_spawn, hand 2971, 4143)", () => {
  test("marks the committed launch sending once and blocks a second launch of that agent only", async () => {
    readyToCommit();
    await commit();
    assert.equal(registry().owner?.launchState, "pending");
    assert.equal(await spawn(main), undefined);
    assert.equal(registry().owner?.launchState, "sending");
    assert.equal(registry().handover?.toOwner?.launchState, "sending");

    const second = await spawn(main);
    assert.equal(second?.block, true);
    assert.match(second!.reason, /already sending; a second "mp-orchestrator" launch is refused/);
    assert.equal(await spawn(main, "mp-worker"), undefined, "spawns of other agents are untouched");
    const foreignMain = await h.addSession({ id: "other-main", kind: "main" });
    assert.equal(await spawn(foreignMain), undefined, "a session that supervises nothing is untouched");
    assert.equal(registry().owner?.launchState, "sending");
  });

  test("never resends a launch whose outcome is uncertain (hand 2971)", async () => {
    readyToCommit();
    await commit();
    await spawn(main);
    const prepared = registry();
    markHandoverLaunchState({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      handoverId: prepared.handover!.id,
      generation: 2,
      state: "uncertain",
    });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const retry = await spawn(main);
      assert.equal(retry?.block, true);
      assert.match(retry!.reason, /already uncertain/);
    }
    assert.equal((await commit()).details?.code, "not-ready", "a committed handover is not re-committed");
    const after = registry();
    assert.equal(after.owner?.launchState, "uncertain");
    assert.equal(after.handover?.phase, "committed");
    assert.ok(existsSync(after.handover!.checkpointPath!), "the checkpoint is preserved");
  });

  test("a stop before the spawn blocks the launch from crossing", async () => {
    readyToCommit();
    await commit();
    requestStop({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      isSubagentProcess: false,
      reason: "operator stop",
    });
    const blocked = await spawn(main);
    assert.equal(blocked?.block, true);
    assert.match(blocked!.reason, /stop/i);
    assert.equal(registry().owner?.launchState, "pending", "no send was recorded");
  });

  test("an already-crossed launch is reported, never replayed, and its adoption stays fenced (hand 4143)", async () => {
    readyToCommit();
    const committed = await commit();
    await spawn(main);
    requestStop({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      isSubagentProcess: false,
      reason: "stop crossed the launch send",
    });
    const crossed = registry();
    assert.equal(crossed.handover?.phase, "committed");
    assert.equal(crossed.owner?.launchState, "sending");
    assert.deepEqual(crossed.execution.history, [], "a crossed launch is not a restart authorization");
    assert.equal((await spawn(main))?.block, true, "no resend after the stop");
    await main.fire("session_start", {});
    assert.equal((await spawn(main))?.block, true, "no resend after a supervisor reload");

    const fresh = await freshOwner();
    const adopted = await adopt(fresh, tokenOf(committed));
    assert.equal(adopted.details?.status, "adopted", text(adopted));
    assert.match(text(adopted), /Durable stop intent is recorded/);
    const state = registry();
    assert.equal(state.handover?.phase, "adopted");
    assert.equal(state.owner?.generation, 2);
    assert.equal(state.execution.state, "stopped");
    assert.deepEqual(state.execution.history, [], "adoption never authorizes a restart");
    const freshTask = await toolCall(fresh, "task", { agent: "mp-worker" });
    assert.equal(freshTask?.block, true);
    assert.match(freshTask!.reason, /stop/i);
    const freshSpawn = await spawn(fresh, "mp-worker");
    assert.equal(freshSpawn?.block, true);
    assert.match(freshSpawn!.reason, /stop/i);
  });
});

describe("spawn claim exclusivity between a fresh-owner launch and an establishment (two implementations)", () => {
  const OTHER = "impl-2";

  /**
   * An open reservation for `agent`, built through core (§6.2 rule 4: no other
   * slice's action builds state): `reserveManagedEstablishment` plus the
   * reservation record `establish` writes next to the registry.
   */
  function reserveOther(agent = AGENT, implementation = OTHER): void {
    const { generation } = reserveManagedEstablishment({
      coordinationDir: h.coordinationDir,
      implementationId: implementation,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
    });
    const reservation = { implementationId: implementation, generation, agent, task: "own impl-2", reservedAt: Date.now(), spawnObservedAt: null };
    writeFileSync(reservationPathOf(implementation), `${JSON.stringify(reservation, null, 2)}\n`, "utf8");
  }

  /** The `establish` action itself, called only where its refusal is the behaviour under test. */
  function establishOther(agent = AGENT, implementation = OTHER): Promise<ToolResult> {
    return main.callTool("subagent_handover", { action: "establish", implementation, agent, task: "own impl-2" });
  }

  function reservationPathOf(implementation: string): string {
    return join(coordinationPaths(h.coordinationDir, implementation).implementationDir, "establishment.json");
  }

  function reservationOf(implementation = OTHER): { spawnObservedAt: number | null } {
    return JSON.parse(readFileSync(reservationPathOf(implementation), "utf8"));
  }

  test("a spawn claimed by a pending fresh-owner launch never marks an establishment reservation", async () => {
    reserveOther();
    // The overlap the actions now refuse, built through core: impl-1's launch
    // is committed while impl-2's reservation for the same agent is open.
    const prepared = readyToCommit();
    const handoverId = prepared.handover!.id;
    commitHandover({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      isSubagentProcess: false,
      handoverId,
      expectedFromGeneration: 1,
      toOwner: ownerFromInput(
        {
          generation: 2,
          name: placeholderRuntimeId(handoverId),
          agent: AGENT,
          runtimeId: placeholderRuntimeId(handoverId),
          surface: placeholderRuntimeId(handoverId),
          sessionFile: placeholderSessionFile(h.coordinationDir, IMPL, handoverId),
          sessionId: null,
          activityFile: null,
          contextStateFile: null,
          task: "fresh owner",
          loadout: null,
        },
        Date.now(),
        "pending_adoption",
      ),
    });

    assert.equal(await spawn(main), undefined, "the launch crosses the gate");
    assert.equal(registry().owner?.launchState, "sending", "impl-1's launch claimed the spawn");
    assert.equal(reservationOf().spawnObservedAt, null, "the claimed spawn never also marks impl-2's reservation");
    await freshOwner();
    assert.equal(readImplementation(h.coordinationDir, OTHER)?.owner, null, "the fresh owner never becomes impl-2's owner");
  });

  test("establish is refused while a committed launch for that agent is pending in another supervised implementation", async () => {
    readyToCommit();
    const committed = await commit();
    assert.equal(committed.details?.status, "committed", text(committed));

    const refused = await establishOther();
    assert.equal(refused.details?.code, "conflict", text(refused));
    assert.match(text(refused), new RegExp(`${IMPL}.*${AGENT}|${AGENT}.*${IMPL}`));
    assert.equal(readImplementation(h.coordinationDir, OTHER), null, "a refused establish reserves nothing");
    const otherAgent = await establishOther("mp-worker", "impl-3");
    assert.equal(otherAgent.details?.status, "reserved", "another agent is not affected");

    // Once the launch is adopted, the agent is free to establish again.
    await spawn(main);
    const fresh = await freshOwner();
    assert.equal((await adopt(fresh, tokenOf(committed))).details?.status, "adopted");
    const after = await establishOther();
    assert.equal(after.details?.status, "reserved", text(after));
  });

  test("commit is refused while an open reservation for that agent exists", async () => {
    reserveOther();
    readyToCommit();
    const refused = await commit();
    assert.equal(refused.details?.code, "conflict", text(refused));
    assert.match(text(refused), new RegExp(OTHER));
    assert.equal(registry().handover?.phase, "prepared", "nothing was committed");
    assert.equal(existsSync(launchPath(h.coordinationDir, IMPL)), false, "no launch record was written");

    // The reservation completes through its own spawn; then commit proceeds.
    assert.equal(await spawn(main), undefined);
    await freshOwner("Other");
    assert.ok(readImplementation(h.coordinationDir, OTHER)?.owner, "impl-2 is established by its own spawn");
    const committed = await commit();
    assert.equal(committed.details?.status, "committed", text(committed));
  });
});

describe("subagent_adopt (hand 433, 740, 1019, 1112, 1573, 1712, 2137, 2285)", () => {
  test("adopts the launched session, binds its identity, burns the token, and marks the fenced result delivered (hand 433)", async () => {
    const prepared = readyToCommit();
    // Evidence recorded during the fenced window waits for the new owner.
    ensureEvent({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      expectedGeneration: 1,
      event: {
        id: "result:Orch.W:run-1",
        kind: "result",
        workerId: "Orch.W",
        name: "W",
        runId: "run-1",
        ownerGeneration: 1,
        payload: { summary: "worker completed the long task" },
      },
    });
    const { token, fresh } = await launched();
    assert.equal(await toolCall(fresh, "subagent_adopt", { token }), undefined, "the fence lets the adoption call through");
    const adopted = await adopt(fresh, token);
    assert.equal(adopted.details?.status, "adopted", text(adopted));
    assert.ok(text(adopted).includes(prepared.handover!.checkpointPath!));

    const state = registry();
    assert.equal(state.handover?.phase, "adopted");
    assert.equal(state.owner?.status, "active");
    assert.equal(state.owner?.generation, 2);
    assert.equal(state.owner?.launchState, "sent");
    assert.equal(state.owner?.sessionFile, fresh.sessionFile);
    assert.equal(state.owner?.runtimeId, fresh.agentId);
    assert.equal(state.owner?.surface, fresh.agentId);
    assert.equal(state.owner?.ownerIdentity?.agentId, fresh.agentId);
    assert.equal(state.owner?.ownerIdentity?.sessionFile, fresh.sessionFile);
    assert.equal(state.handover?.adoptionAck?.generation, 2);
    assert.equal(state.handover?.adoptionAck?.sessionFile, fresh.sessionFile);
    assert.equal(state.runtimeError, null);
    assert.equal(typeof launchRecord().usedAt, "number", "the token is burned");

    // omp delivered the result natively; adoption lifts the fence, so the
    // ledger records it as delivered to the adopted generation.
    const event = state.events.find((entry) => entry.id === "result:Orch.W:run-1");
    assert.equal(event?.state, "delivered");
    assert.equal(event?.lastDeliveredGeneration, 2);
    assert.deepEqual(fresh.sent, [], "the drain re-injects nothing");
    assert.deepEqual(claimEventsForDelivery({ coordinationDir: h.coordinationDir, implementationId: IMPL, generation: 2 }), []);

    const replay = await adopt(fresh, token);
    assert.equal(replay.details?.code, "forbidden");
    assert.match(text(replay), /single-use/);
  });

  test("re-presents only the unanswered question to the adopted owner (hand 740)", async () => {
    const ask = (identity: string, question: string) => {
      const id = questionEventId("Orch.W", identity);
      ensureEvent({
        coordinationDir: h.coordinationDir,
        implementationId: IMPL,
        expectedGeneration: 1,
        event: { id, kind: "question", workerId: "Orch.W", name: "W", runId: "run-1", ownerGeneration: 1, payload: { question } },
      });
      const [claimed] = claimEventsForDelivery({ coordinationDir: h.coordinationDir, implementationId: IMPL, generation: 1 });
      finalizeEventDelivery({ coordinationDir: h.coordinationDir, implementationId: IMPL, eventId: id, token: claimed!.token, delivered: true });
      return id;
    };
    const answered = ask("q-before", "Question answered before transfer");
    markQuestionAnswered({ coordinationDir: h.coordinationDir, implementationId: IMPL, generation: 1, workerId: "Orch.W" });
    const open = ask("q-open", "Question still open at transfer");

    readyToCommit();
    const { token, fresh } = await launched();
    assert.equal((await adopt(fresh, token)).details?.status, "adopted");
    const state = registry();
    assert.equal(state.events.find((event) => event.id === answered)?.state, "delivered", "answered questions are not replayed");
    assert.equal(state.events.find((event) => event.id === open)?.state, "pending");
    const delivered = claimEventsForDelivery({ coordinationDir: h.coordinationDir, implementationId: IMPL, generation: 2 });
    assert.deepEqual(delivered.map((entry) => entry.event.id), [open]);
  });

  test("persists an authorized adoption failure and retries in the same session without a relaunch (hand 1019, 1112, 1195)", async () => {
    readyToCommit();
    const { token, fresh } = await launched();
    // Fault: the registry names another coordination dir, so core adoption refuses.
    tamper((raw) => {
      raw.coordinationDir = `${h.coordinationDir}-elsewhere`;
    });
    const failed = await adopt(fresh, token);
    assert.equal(failed.details?.code, "forbidden", text(failed));
    let state = registry();
    assert.equal(state.handover?.phase, "committed");
    assert.equal(state.owner?.status, "pending_adoption");
    assert.equal(state.runtimeError?.phase, "adoption");
    assert.match(state.runtimeError!.message, /coordination directory does not match/);
    assert.equal(launchRecord().usedAt, null, "a failed adoption keeps the token for a same-session retry");
    assert.equal((await toolCall(fresh, "task", { agent: "mp-worker" }))?.block, true, "pending adoption cannot dispatch");

    const other = await freshOwner("Fresh2");
    const stolen = await adopt(other, token);
    assert.equal(stolen.details?.code, "forbidden");
    assert.match(text(stolen), /already bound to another session/);

    tamper((raw) => {
      raw.coordinationDir = h.coordinationDir;
    });
    const retried = await adopt(fresh, token);
    assert.equal(retried.details?.status, "adopted", text(retried));
    state = registry();
    assert.equal(state.handover?.phase, "adopted");
    assert.equal(state.runtimeError, null);
    assert.equal((await spawn(main))?.block, undefined, "no launch is pending after adoption");
  });

  test("fails closed on an unreadable registry without rewriting it (hand 1112)", async () => {
    readyToCommit();
    const { token, fresh } = await launched();
    const valid = readFileSync(statePath(), "utf8");
    writeFileSync(statePath(), "not-json-at-startup", "utf8");
    const refused = await adopt(fresh, token);
    assert.equal(refused.isError, true);
    assert.equal(readFileSync(statePath(), "utf8"), "not-json-at-startup");
    writeFileSync(statePath(), valid, "utf8");
    assert.equal((await adopt(fresh, token)).details?.status, "adopted");
  });

  test("refuses adoption for a malformed authoritative owner identity (hand 1573)", async () => {
    readyToCommit();
    const { token, fresh } = await launched();
    const malformed = tamper((raw) => {
      raw.owner!.runtimeId = "";
    });
    const refused = await adopt(fresh, token);
    assert.equal(refused.details?.code, "corrupt", text(refused));
    assert.equal(readFileSync(statePath(), "utf8"), malformed, "no adoption mutation is allowed");
    assert.equal(launchRecord().usedAt, null);
  });

  test("uses the actual session, not the token alone, as adoption authority (hand 2137)", async () => {
    readyToCommit();
    const { token } = await launched();
    const before = readFileSync(statePath(), "utf8");
    const callers = [
      await h.addSession({ id: "Orch.Imposter", kind: "sub", parent: owner, agentName: AGENT }),
      await freshOwner("Wrong", main, "mp-worker"),
      await h.addSession({ id: "other-main", kind: "main" }),
    ];
    for (const caller of callers) {
      const refused = await adopt(caller, token);
      assert.equal(refused.details?.code, "forbidden", `${caller.agentId}: ${text(refused)}`);
    }
    assert.equal((await adopt(callers[0]!, "forged-token")).details?.code, "forbidden");
    assert.equal(readFileSync(statePath(), "utf8"), before, "refused callers change nothing");
  });

  test("the fresh launch keeps the saved agent, task, and loadout; agent_end while prepared changes nothing (hand 2285)", async () => {
    const prepared = prepare();
    await owner.fire("agent_end", {});
    assert.equal(registry().owner?.status, "retiring", "a parked owner stays the retiring lease");
    acknowledge(prepared);
    writeActivity(true);
    const committed = await commit();
    const state = registry();
    assert.equal(state.owner?.agent, prepared.handover!.fromOwner.agent);
    assert.equal(state.owner?.task, prepared.handover!.fromOwner.task);
    assert.deepEqual(state.owner?.loadout, prepared.handover!.fromOwner.loadout);
    assert.equal(taskCallOf(committed).agent, AGENT);
  });

  test("commit carries the owner's recorded spawn loadout into the fresh owner, and adoption keeps it", async () => {
    const loadout = {
      agent: AGENT,
      toolAllowlist: null,
      model: "anthropic/claude-opus-4",
      thinking: "high",
      systemPromptMode: null,
      identity: null,
      spawnable: null,
      autoExit: false,
      cwd: h.root,
      agentDir: null,
    };
    tamper((raw) => {
      raw.owner!.loadout = loadout;
    });
    readyToCommit();
    const { token, fresh } = await launched();
    assert.deepEqual(registry().owner?.loadout, loadout, "the committed lease carries the loadout");
    assert.deepEqual(registry().handover?.toOwner?.loadout, loadout);
    assert.equal((await adopt(fresh, token)).details?.status, "adopted");
    assert.deepEqual(registry().owner?.loadout, loadout, "the adopted owner keeps it");
  });

  test("an exited adopted owner is replaced by a strictly higher generation; the old one stays fenced (hand 1712)", async () => {
    readyToCommit();
    const first = await launched();
    assert.equal((await adopt(first.fresh, first.token)).details?.status, "adopted");
    markOwnerExited({ coordinationDir: h.coordinationDir, implementationId: IMPL, generation: 2, sessionFile: first.fresh.sessionFile });
    beginOwnerReplacement({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      reason: "adopted owner exited",
    });
    const second = await launched("Fresh3");
    const adopted = await adopt(second.fresh, second.token);
    assert.equal(adopted.details?.status, "adopted", text(adopted));
    const state = registry();
    assert.equal(state.owner?.generation, 3);
    assert.equal(state.owner?.sessionFile, second.fresh.sessionFile);
    assert.equal(state.handover?.origin, "owner-recovery");
    const stale = await toolCall(first.fresh, "bash", { command: "echo" });
    assert.equal(stale?.block, true, "the exited adopted generation is never re-authorized");
    assert.match(stale!.reason, /no longer the owner/);
  });
});

describe("retired old owner: no further wakes (hand 10170–11026)", () => {
  test("after adoption the old owner is a previous owner, fenced, and never receives deliveries", async () => {
    readyToCommit();
    const { token, fresh } = await launched();
    assert.equal((await adopt(fresh, token)).details?.status, "adopted");
    const state = registry();
    assert.equal(state.previousOwners.at(-1)?.sessionFile, owner.sessionFile);
    assert.equal(state.previousOwners.at(-1)?.generation, 1);

    for (const [tool, input] of [
      ["task", { agent: "mp-worker" }],
      ["write", { path: "agent://Orch.W", content: "resume" }],
      ["bash", { command: "echo" }],
    ] as const) {
      const blocked = await toolCall(owner, tool, input);
      assert.equal(blocked?.block, true, `${tool} is fenced for the retired owner`);
      assert.match(blocked!.reason, /generation \(1\) is no longer the owner/);
    }
    assert.equal((await spawn(owner, "mp-worker"))?.block, true, "the retired owner cannot spawn");
    assert.throws(
      () => claimEventsForDelivery({ coordinationDir: h.coordinationDir, implementationId: IMPL, generation: 1 }),
      /stale|generation/i,
      "no delivery is ever claimed for the retired generation",
    );
    // A late child of the retired owner is never recorded as the current owner's worker.
    const late = await h.addSession({ id: "Orch.Late", kind: "sub", parent: owner, agentName: "mp-worker" });
    h.emitLifecycle(late, "started");
    await setImmediate();
    assert.equal(registry().workers["Orch.Late"], undefined);
    assert.equal(registry().owner?.sessionFile, fresh.sessionFile, "the replacement keeps ownership");
  });
});
