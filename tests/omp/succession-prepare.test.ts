/**
 * S2-02: quiet point, driving the prepare/checkpoint steps, the freeze and the
 * failure path (Spec #44 stories 8, 9, 11, 13, 14, 34, 35, 36, 46; Spec #74
 * story 16).
 *
 * Seam (user-confirmed): the `tests/omp/harness.ts` fake host. Registries,
 * workers, stops and handover journals are built through `src/core`; the arming
 * and prepare steps run through the product's own `/succession` command and
 * `subagent_handover` tool. Time is injected by backdating `preparedAt` through
 * `mutateSuccessionRecord`, because the harness clock is `Date.now`.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, test } from "node:test";

import {
  beginHandover,
  commitHandover,
  establishImplementation,
  finishWorker,
  mutateImplementation,
  ownerFromInput,
  readImplementation,
  recordReadyAck,
  recordStopShutdown,
  registerWorker,
  requestStop,
  type ImplementationState,
  type WorkerRecord,
} from "../../src/core/coordination.ts";
import {
  armSuccession,
  createChain,
  findChainForSession,
  mutateSuccessionRecord,
  readSuccessionRecord,
  type SuccessionRecord,
} from "../../src/core/succession.ts";
import { DEFAULT_SUCCESSION_THRESHOLD_TOKENS } from "../../src/omp/extension.ts";
import { successionScribePath } from "../../src/omp/hooks/succession-watch.ts";
import type { ToolResult } from "../../src/omp/host.ts";
import { createHarness, type FakeSession, type Harness, type SentMessage } from "./harness.ts";

const THRESHOLD = DEFAULT_SUCCESSION_THRESHOLD_TOKENS;
const MAIN = "main";

interface OwnerSpec {
  implementation: string;
  agent: string;
  session: string;
}

const ORCH: OwnerSpec = { implementation: "impl-1", agent: "mp-orchestrator", session: "Orch" };
const MP_WORKER: OwnerSpec = { implementation: "impl-2", agent: "mp-worker", session: "WorkerOwner" };
const STOPPED: OwnerSpec = { implementation: "impl-3", agent: "mp-orchestrator", session: "Stopped" };

const harnesses: Harness[] = [];

afterEach(() => {
  for (const h of harnesses.splice(0)) h.dispose();
});

function installScribe(h: Harness): void {
  mkdirSync(h.agentsDir, { recursive: true });
  writeFileSync(successionScribePath(h.agentsDir), "---\nname: succession-scribe\n---\n");
}

function establish(h: Harness, supervisor: FakeSession, owner: FakeSession, spec: OwnerSpec): ImplementationState {
  return establishImplementation({
    coordinationDir: h.coordinationDir,
    implementationId: spec.implementation,
    supervisorSessionId: supervisor.sessionId,
    supervisorSessionFile: supervisor.sessionFile,
    owner: ownerFromInput(
      {
        generation: 1,
        name: owner.agentName,
        agent: spec.agent,
        runtimeId: owner.agentId,
        surface: owner.agentId,
        sessionFile: owner.sessionFile,
        sessionId: owner.sessionId,
        activityFile: null,
        contextStateFile: null,
        task: "own the implementation",
        loadout: null,
        ownerIdentity: { agentId: owner.agentId, sessionFile: owner.sessionFile, runtimeId: "rt-owner" },
      },
      Date.now(),
    ),
  });
}

async function setup(
  specs: readonly OwnerSpec[] = [ORCH],
): Promise<{ h: Harness; main: FakeSession; owners: Map<string, FakeSession> }> {
  const h = await createHarness();
  harnesses.push(h);
  installScribe(h);
  const main = await h.addSession({ id: MAIN, kind: "main" });
  main.setContextUsage({ tokens: THRESHOLD, contextWindow: 200_000, percent: 63.5 });
  const owners = new Map<string, FakeSession>();
  for (const spec of specs) {
    const owner = await h.addSession({ id: spec.session, kind: "sub", parent: main, agentName: spec.agent });
    establish(h, main, owner, spec);
    owners.set(spec.implementation, owner);
  }
  return { h, main, owners };
}

function workerRecord(worker: FakeSession, generation = 1): WorkerRecord {
  return {
    workerId: worker.agentId,
    runId: `call-${worker.agentId}`,
    runtimeId: worker.agentId,
    name: worker.agentId.split(".").at(-1) ?? worker.agentId,
    agent: "mp-worker",
    task: "slice",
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
}

function registerRunningWorker(h: Harness, implementation: string, worker: FakeSession): WorkerRecord {
  const record = workerRecord(worker);
  registerWorker({ coordinationDir: h.coordinationDir, implementationId: implementation, generation: 1, worker: record });
  return record;
}

function chainOf(h: Harness, session: FakeSession): string {
  const chain = findChainForSession(h.coordinationDir, session.sessionId);
  assert.ok(chain, "the session heads a chain");
  return chain;
}

function recordOf(h: Harness, session: FakeSession): SuccessionRecord {
  const record = readSuccessionRecord(h.coordinationDir, chainOf(h, session));
  assert.ok(record, "the chain has a record");
  return record;
}

function registry(h: Harness, implementation: string): ImplementationState {
  const state = readImplementation(h.coordinationDir, implementation);
  assert.ok(state, `registry ${implementation} exists`);
  return state;
}

async function arm(h: Harness, main: FakeSession): Promise<void> {
  await main.runCommand("succession");
  assert.equal(recordOf(h, main).succession?.state, "armed");
}

function followUps(session: FakeSession): SentMessage[] {
  return session.sent.filter(
    (sent) => sent.options?.deliverAs === "followUp" && sent.options?.triggerTurn === true,
  );
}

function prepareCommand(implementation: string): string {
  return `subagent_handover -j '{"action":"prepare","implementation":"${implementation}","reason":"supervisor succession"}'`;
}

function text(result: ToolResult): string {
  return result.content.map((entry) => entry.text).join("\n");
}

function details(result: ToolResult): Record<string, any> {
  return (result.details ?? {}) as Record<string, any>;
}

function toolCall(session: FakeSession, action: string, extra: Record<string, unknown> = {}) {
  return session.fire("tool_call", {
    toolName: "subagent_handover",
    toolCallId: `tc-${action}`,
    input: { action, implementation: ORCH.implementation, ...extra },
  });
}

function taskCall(session: FakeSession, input: Record<string, unknown>) {
  return session.fire("tool_call", { toolName: "task", toolCallId: "tc-task", input });
}

function backdatePreparedAt(h: Harness, chain: string, preparedForMs: number): void {
  mutateSuccessionRecord<void>(h.coordinationDir, chain, (record) => {
    assert.ok(record.succession, "the attempt exists");
    return {
      result: undefined,
      record: {
        ...record,
        succession: { ...record.succession, preparedAt: Date.now() - preparedForMs },
      },
    };
  });
}

describe("quiet point waiting", () => {
  test("a running worker keeps succession armed; the notice names it and finishing plus a settled turn prepares (stories 8, 9)", async () => {
    const { h, main, owners } = await setup();
    const owner = owners.get(ORCH.implementation)!;
    const worker = await h.addSession({ id: "Orch.W1", kind: "sub", parent: owner, agentName: "mp-worker" });
    const workerState = registerRunningWorker(h, ORCH.implementation, worker);
    await arm(h, main);

    main.tick();
    assert.equal(recordOf(h, main).succession?.state, "armed", "no agent_end yet, so the turn is not over");
    assert.ok(
      main.notifies.some((notice) => /quiet point/.test(notice.message) && notice.message.includes("Orch.W1")),
      JSON.stringify(main.notifies),
    );

    await main.fire("agent_end", {});
    main.tick();
    assert.equal(recordOf(h, main).succession?.state, "armed", "the running worker still blocks");

    finishWorker({
      coordinationDir: h.coordinationDir,
      implementationId: ORCH.implementation,
      generation: 1,
      workerId: workerState.workerId,
      expectedRunId: workerState.runId,
      resultEventId: null,
    });
    await main.fire("agent_end", {});
    main.tick();
    assert.equal(recordOf(h, main).succession?.state, "preparing");
  });

  test("an open establishment reservation opened before arming waits, an armed establish is refused, and the notice names it (story 9)", async () => {
    const { h, main } = await setup();
    const reserved = await main.callTool("subagent_handover", {
      action: "establish",
      implementation: "impl-2",
      agent: "mp-worker",
      task: "await the spawn",
    });
    assert.equal(details(reserved).status, "reserved", text(reserved));
    await arm(h, main);
    const chain = chainOf(h, main);

    const late = await main.fire("tool_call", {
      toolName: "subagent_handover",
      toolCallId: "tc-armed-establish",
      input: { action: "establish", implementation: "impl-3", agent: "mp-orchestrator", task: "too late" },
    });
    assert.equal(late?.block, true, "establish is frozen while armed");
    assert.ok(late!.reason.includes(chain), late!.reason);
    assert.match(late!.reason, /armed/);

    await main.fire("agent_end", {});
    main.tick();
    assert.equal(recordOf(h, main).succession?.state, "armed");
    assert.ok(
      main.notifies.some(
        (notice) => /quiet point/.test(notice.message) && /impl-2/.test(notice.message) && /reservation/.test(notice.message),
      ),
      JSON.stringify(main.notifies),
    );
  });

  test("a reservation's spawn passes the armed task freeze and then no longer holds the quiet point (story 9)", async () => {
    const { h, main } = await setup();
    const reserved = await main.callTool("subagent_handover", {
      action: "establish",
      implementation: "impl-2",
      agent: "mp-worker",
      task: "await the spawn",
    });
    assert.equal(details(reserved).status, "reserved", text(reserved));
    await arm(h, main);

    const other = await taskCall(main, { agent: "mp-orchestrator", task: "new work must not start" });
    assert.equal(other?.block, true, "new work is refused while armed");
    assert.equal(
      await taskCall(main, { agent: "mp-worker", task: "await the spawn" }),
      undefined,
      "the reserved owner's spawn passes the armed freeze",
    );

    await main.fire("before_subagent_spawn", { agent: "mp-worker" });
    await main.fire("agent_end", {});
    main.tick();
    assert.equal(recordOf(h, main).succession?.state, "preparing");
  });

  test("an unresolved stop delivery waits; a delivered one lets the stopped registry go identity-only to briefing (story 9)", async () => {
    const { h, main } = await setup();
    requestStop({
      coordinationDir: h.coordinationDir,
      implementationId: ORCH.implementation,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      isSubagentProcess: false,
    });
    recordStopShutdown({ coordinationDir: h.coordinationDir, implementationId: ORCH.implementation, state: "sending" });
    await arm(h, main);

    await main.fire("agent_end", {});
    main.tick();
    assert.equal(recordOf(h, main).succession?.state, "armed");
    assert.ok(
      main.notifies.some((notice) => /quiet point/.test(notice.message) && /stop awaiting owner delivery/.test(notice.message)),
      JSON.stringify(main.notifies),
    );

    recordStopShutdown({ coordinationDir: h.coordinationDir, implementationId: ORCH.implementation, state: "delivered" });
    main.tick();
    const attempt = recordOf(h, main).succession;
    assert.equal(attempt?.state, "briefing");
    assert.deepEqual(attempt?.identityOnly, [ORCH.implementation]);
    assert.deepEqual(attempt?.handovers, []);
    assert.equal(followUps(main).length, 0, "a fully stopped registry sends no prepare command");
    assert.equal(registry(h, ORCH.implementation).execution.state, "stopped", "succession never restarts it");
  });

  test("a settled stop without delivery evidence no longer holds the quiet point (issue 72)", async () => {
    const { h, main } = await setup([ORCH, STOPPED]);
    requestStop({
      coordinationDir: h.coordinationDir,
      implementationId: STOPPED.implementation,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      isSubagentProcess: false,
    });
    const settled = registry(h, STOPPED.implementation);
    assert.equal(settled.execution.state, "stopped", "no workers means final accounting");
    assert.equal(settled.execution.shutdown, null, "and no delivery evidence");

    await arm(h, main);
    await main.fire("agent_end", {});
    main.tick();

    const attempt = recordOf(h, main).succession;
    assert.equal(attempt?.state, "preparing", "the settled stop no longer blocks the quiet point");
    assert.deepEqual(attempt?.identityOnly, [STOPPED.implementation], "the stopped registry goes identity-only");
  });

  test("a stop_requested registry still blocks; settling its worker without delivery evidence lets the next tick prepare (issue 72)", async () => {
    const { h, main, owners } = await setup([ORCH, MP_WORKER]);
    const owner = owners.get(ORCH.implementation)!;
    const workerSession = await h.addSession({ id: "Orch.W1", kind: "sub", parent: owner, agentName: "mp-worker" });
    const worker = registerRunningWorker(h, ORCH.implementation, workerSession);
    requestStop({
      coordinationDir: h.coordinationDir,
      implementationId: ORCH.implementation,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      isSubagentProcess: false,
    });
    assert.equal(registry(h, ORCH.implementation).execution.state, "stop_requested");

    await arm(h, main);
    await main.fire("agent_end", {});
    main.tick();
    assert.equal(recordOf(h, main).succession?.state, "armed", "stop_requested still blocks");
    assert.ok(
      main.notifies.some((notice) => /quiet point/.test(notice.message) && /stop_requested/.test(notice.message)),
      JSON.stringify(main.notifies),
    );

    finishWorker({
      coordinationDir: h.coordinationDir,
      implementationId: ORCH.implementation,
      generation: 1,
      workerId: worker.workerId,
      expectedRunId: worker.runId,
      resultEventId: null,
    });
    const stopped = registry(h, ORCH.implementation);
    assert.equal(stopped.execution.state, "stopped");
    assert.equal(stopped.execution.shutdown, null, "still no delivery evidence");
    main.tick();
    assert.equal(recordOf(h, main).succession?.state, "preparing", "the settled stop no longer blocks");
  });

  test("a stop delivery still sending blocks the quiet point even when accounting is final (issue 72)", async () => {
    const { h, main } = await setup([ORCH, MP_WORKER]);
    requestStop({
      coordinationDir: h.coordinationDir,
      implementationId: ORCH.implementation,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      isSubagentProcess: false,
    });
    recordStopShutdown({ coordinationDir: h.coordinationDir, implementationId: ORCH.implementation, state: "sending" });
    assert.equal(registry(h, ORCH.implementation).execution.state, "stopped", "accounting is final");

    await arm(h, main);
    await main.fire("agent_end", {});
    main.tick();

    assert.equal(recordOf(h, main).succession?.state, "armed", "a sending delivery still blocks");
    assert.ok(
      main.notifies.some((notice) => /quiet point/.test(notice.message) && /shutdown sending/.test(notice.message)),
      JSON.stringify(main.notifies),
    );
  });

  test("a settled stop without delivery evidence leaves the owner exit record unchanged (issue 72)", async () => {
    const { h, main, owners } = await setup([ORCH]);
    const owner = owners.get(ORCH.implementation)!;
    requestStop({
      coordinationDir: h.coordinationDir,
      implementationId: ORCH.implementation,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      isSubagentProcess: false,
    });
    const settled = registry(h, ORCH.implementation);
    assert.equal(settled.execution.state, "stopped");
    assert.equal(settled.execution.shutdown, null);

    h.emitLifecycle(owner, "aborted");
    await setImmediate();

    const after = registry(h, ORCH.implementation);
    assert.equal(after.owner?.status, "exited");
    assert.equal(after.owner?.exitDiagnostics?.source, "lifecycle");
    assert.equal(after.owner?.exitDiagnostics?.expected, null, "no delivery evidence, so the exit is not expected");
    assert.equal(after.execution.shutdown, null, "the exit does not fabricate stop delivery evidence");
  });

  test("a prepared handover waits and the notice names it (story 9)", async () => {
    const { h, main } = await setup();
    beginHandover({
      coordinationDir: h.coordinationDir,
      implementationId: ORCH.implementation,
      supervisorSessionId: main.sessionId,
      isSubagentProcess: false,
    });
    await arm(h, main);
    await main.fire("agent_end", {});
    main.tick();

    assert.equal(recordOf(h, main).succession?.state, "armed");
    assert.ok(
      main.notifies.some(
        (notice) => /quiet point/.test(notice.message) && /impl-1/.test(notice.message) && /prepared/.test(notice.message),
      ),
      JSON.stringify(main.notifies),
    );
  });

  test("a committed handover waits (story 9)", async () => {
    const { h, main } = await setup();
    const prepared = beginHandover({
      coordinationDir: h.coordinationDir,
      implementationId: ORCH.implementation,
      supervisorSessionId: main.sessionId,
      isSubagentProcess: false,
    });
    const handover = prepared.handover!;
    recordReadyAck({
      coordinationDir: h.coordinationDir,
      implementationId: ORCH.implementation,
      generation: handover.fromGeneration,
      handoverId: handover.id,
      checkpoint: "# checkpoint",
    });
    commitHandover({
      coordinationDir: h.coordinationDir,
      implementationId: ORCH.implementation,
      supervisorSessionId: main.sessionId,
      isSubagentProcess: false,
      handoverId: handover.id,
      expectedFromGeneration: handover.fromGeneration,
      toOwner: { ...handover.fromOwner, generation: handover.toGeneration },
    });
    await arm(h, main);
    await main.fire("agent_end", {});
    main.tick();

    assert.equal(recordOf(h, main).succession?.state, "armed");
    assert.ok(
      main.notifies.some(
        (notice) => /quiet point/.test(notice.message) && /impl-1/.test(notice.message) && /committed/.test(notice.message),
      ),
      JSON.stringify(main.notifies),
    );
  });

  test("a mid-turn agent_end waits until a settled agent_end (story 9)", async () => {
    const { h, main } = await setup();
    await arm(h, main);
    await main.fire("agent_end", { willContinue: true });
    main.tick();
    assert.equal(recordOf(h, main).succession?.state, "armed");
    assert.ok(
      main.notifies.some((notice) => /quiet point/.test(notice.message) && /turn has not ended/.test(notice.message)),
      JSON.stringify(main.notifies),
    );

    await main.fire("agent_end", {});
    main.tick();
    assert.equal(recordOf(h, main).succession?.state, "preparing");
  });

  test("a new turn after a settled agent_end keeps the attempt armed until that turn settles (story 8)", async () => {
    const { h, main } = await setup();
    await arm(h, main);

    await main.fire("agent_end", {});
    await main.fire("agent_start", {});
    main.tick();
    assert.equal(recordOf(h, main).succession?.state, "armed", "the new turn has not ended");
    assert.ok(
      main.notifies.some((notice) => /quiet point/.test(notice.message) && /turn has not ended/.test(notice.message)),
      JSON.stringify(main.notifies),
    );

    await main.fire("agent_end", {});
    main.tick();
    assert.equal(recordOf(h, main).succession?.state, "preparing");
  });
});

describe("driving the steps", () => {
  test("two owners of different agents both prepare; sends are followUp+triggerTurn and checkpoint writes are exact (stories 11, 13, 14)", async () => {
    const { h, main, owners } = await setup([ORCH, MP_WORKER, STOPPED]);
    const orch = owners.get(ORCH.implementation)!;
    const mpWorker = owners.get(MP_WORKER.implementation)!;
    const stoppedOwner = owners.get(STOPPED.implementation)!;
    requestStop({
      coordinationDir: h.coordinationDir,
      implementationId: STOPPED.implementation,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      isSubagentProcess: false,
    });
    recordStopShutdown({ coordinationDir: h.coordinationDir, implementationId: STOPPED.implementation, state: "sending" });
    recordStopShutdown({ coordinationDir: h.coordinationDir, implementationId: STOPPED.implementation, state: "delivered" });

    await arm(h, main);
    await main.fire("agent_end", {});
    main.tick();

    const preparing = recordOf(h, main).succession;
    assert.equal(preparing?.state, "preparing");
    assert.deepEqual(preparing?.identityOnly, [STOPPED.implementation]);

    const prepareSends = followUps(main);
    assert.equal(prepareSends.length, 1, "one follow-up carries every prepare command");
    assert.match(prepareSends[0]!.message.content, /quiet point|prepar/i);
    for (const spec of [ORCH, MP_WORKER]) {
      assert.ok(
        prepareSends[0]!.message.content.includes(prepareCommand(spec.implementation)),
        `missing exact command for ${spec.implementation}: ${prepareSends[0]!.message.content}`,
      );
    }
    assert.ok(
      !prepareSends[0]!.message.content.includes(`"implementation":"${STOPPED.implementation}"`),
      "a stopped registry gets no prepare command",
    );

    const first = await main.callTool("subagent_handover", {
      action: "prepare",
      implementation: ORCH.implementation,
      reason: "supervisor succession",
    });
    const second = await main.callTool("subagent_handover", {
      action: "prepare",
      implementation: MP_WORKER.implementation,
      reason: "supervisor succession",
    });
    assert.equal(details(first).status, "prepared", text(first));
    assert.equal(details(second).status, "prepared", text(second));
    const firstInstruction = details(first).instruction as { path: string; content: string };
    const secondInstruction = details(second).instruction as { path: string; content: string };
    assert.equal(firstInstruction.path, "agent://Orch");
    assert.equal(secondInstruction.path, "agent://WorkerOwner");

    main.tick();
    const attempt = recordOf(h, main).succession;
    assert.equal(attempt?.state, "preparing");
    assert.deepEqual(attempt?.handovers, [
      {
        implementationId: ORCH.implementation,
        handoverId: registry(h, ORCH.implementation).handover!.id,
        owner: "agent://Orch",
      },
      {
        implementationId: MP_WORKER.implementation,
        handoverId: registry(h, MP_WORKER.implementation).handover!.id,
        owner: "agent://WorkerOwner",
      },
    ]);

    const sends = followUps(main);
    assert.equal(sends.length, 2, "one checkpoint follow-up");
    const checkpoint = sends[1]!.message.content;
    assert.ok(checkpoint.includes(`write ${firstInstruction.path}`), checkpoint);
    assert.ok(checkpoint.includes(firstInstruction.content), "the first checkpoint text is exact");
    assert.ok(checkpoint.includes(`write ${secondInstruction.path}`), checkpoint);
    assert.ok(checkpoint.includes(secondInstruction.content), "the second checkpoint text is exact");

    main.tick();
    assert.equal(followUps(main).length, 2, "a step is sent once per attempt");

    await orch.callTool("subagent_ready", {
      handover_id: attempt!.handovers[0]!.handoverId,
      generation: 1,
      checkpoint: "# orch",
    });
    await mpWorker.callTool("subagent_ready", {
      handover_id: attempt!.handovers[1]!.handoverId,
      generation: 1,
      checkpoint: "# worker owner",
    });
    main.tick();
    assert.equal(recordOf(h, main).succession?.state, "briefing");

    assert.equal(registry(h, ORCH.implementation).execution.state, "running", "succession never stops a running owner");
    assert.equal(registry(h, MP_WORKER.implementation).execution.state, "running");
    assert.equal(registry(h, STOPPED.implementation).execution.state, "stopped");
    assert.equal(registry(h, ORCH.implementation).owner?.status, "retiring", "prepare fences the outgoing owner");
    assert.equal(registry(h, MP_WORKER.implementation).owner?.status, "retiring");
    assert.equal(registry(h, STOPPED.implementation).owner?.status, "active", "the stopped owner is untouched");
  });

  test("prepare and checkpoint follow-ups are not re-sent after a reload (story 11)", async () => {
    const { h, main } = await setup();
    await arm(h, main);
    await main.fire("agent_end", {});
    main.tick();
    assert.equal(followUps(main).length, 1);

    await main.fire("session_start", {});
    main.tick();
    assert.equal(followUps(main).length, 1, "the prepare step is durable across a reload");

    const prepared = await main.callTool("subagent_handover", {
      action: "prepare",
      implementation: ORCH.implementation,
      reason: "supervisor succession",
    });
    assert.equal(details(prepared).status, "prepared", text(prepared));
    main.tick();
    assert.equal(followUps(main).length, 2);

    await main.fire("session_start", {});
    main.tick();
    assert.equal(followUps(main).length, 2, "the checkpoint step is durable across a reload");
  });

  test("cancelling a prepared handover during preparing fails the attempt and cancels the rest (stories 34, 35, 36)", async () => {
    const { h, main } = await setup([ORCH, MP_WORKER]);
    await arm(h, main);
    await main.fire("agent_end", {});
    main.tick();
    for (const spec of [ORCH, MP_WORKER]) {
      const prepared = await main.callTool("subagent_handover", {
        action: "prepare",
        implementation: spec.implementation,
        reason: "supervisor succession",
      });
      assert.equal(details(prepared).status, "prepared", text(prepared));
    }
    main.tick();
    const recorded = recordOf(h, main).succession;
    assert.equal(recorded?.handovers.length, 2);

    const cancelledEntry = recorded!.handovers[0]!;
    const cancelled = await main.callTool("subagent_handover", {
      action: "cancel",
      implementation: cancelledEntry.implementationId,
      handover_id: cancelledEntry.handoverId,
    });
    assert.equal(details(cancelled).status, "cancelled", text(cancelled));

    main.tick();
    const failed = recordOf(h, main).succession;
    assert.equal(failed?.state, "failed");
    assert.match(failed?.failure ?? "", new RegExp(cancelledEntry.handoverId));
    assert.match(failed?.failure ?? "", new RegExp(cancelledEntry.implementationId));
    for (const spec of [ORCH, MP_WORKER]) {
      assert.equal(registry(h, spec.implementation).handover?.phase, "cancelled", spec.implementation);
    }
    const errors = main.notifies.filter((notice) => notice.type === "error");
    assert.equal(errors.length, 1, JSON.stringify(main.notifies));
    assert.match(errors[0]!.message, /cancelled/i);
    assert.ok(
      followUps(main).at(-1)!.message.content.includes("write agent://WorkerOwner"),
      "the restored second owner is told to resume",
    );
  });
});

describe("freeze", () => {
  test("during preparing the frozen supervisor actions are refused and prepare/cancel/status stay open (story 46)", async () => {
    const { h, main } = await setup();
    await arm(h, main);
    await main.fire("agent_end", {});
    main.tick();
    const chain = chainOf(h, main);
    assert.equal(recordOf(h, main).succession?.state, "preparing");

    for (const action of ["establish", "mandate", "record", "stop", "restart", "recover", "commit"] as const) {
      const blocked = await toolCall(main, action);
      assert.equal(blocked?.block, true, `${action} is frozen`);
      assert.match(blocked!.reason, /succession/i);
      assert.ok(blocked!.reason.includes(chain), `${action} names the chain: ${blocked!.reason}`);
      assert.match(blocked!.reason, /preparing/);
    }

    for (const action of ["prepare", "cancel", "status"] as const) {
      assert.equal(await toolCall(main, action), undefined, `${action} stays open`);
    }

    const bash = await main.fire("tool_call", {
      toolName: "bash",
      toolCallId: "tc-bash-stop",
      input: { command: `subagent_handover -j '{"action":"stop","implementation":"impl-1"}'` },
    });
    assert.equal(bash?.block, true, "the bare bash form is the same call");
  });

  test("the freeze also holds in briefing (story 46)", async () => {
    const { h, main } = await setup();
    await arm(h, main);
    await main.fire("agent_end", {});
    main.tick();
    const chain = chainOf(h, main);
    mutateSuccessionRecord<void>(h.coordinationDir, chain, (record) => {
      assert.ok(record.succession);
      return {
        result: undefined,
        record: { ...record, succession: { ...record.succession, state: "briefing" } },
      };
    });

    const blocked = await toolCall(main, "stop");
    assert.equal(blocked?.block, true);
    assert.ok(blocked!.reason.includes(chain), blocked!.reason);
    assert.match(blocked!.reason, /briefing/);
    assert.equal(await toolCall(main, "prepare"), undefined, "prepare stays open");
  });

  test("the freeze also covers establishing a new id when no registry is found (story 46)", async () => {
    const h = await createHarness();
    harnesses.push(h);
    const main = await h.addSession({ id: MAIN, kind: "main" });
    const supervisor = { sessionId: main.sessionId, sessionFile: main.sessionFile };
    const chain = createChain({ coordinationDir: h.coordinationDir, supervisor }).chain;
    armSuccession({ coordinationDir: h.coordinationDir, chain, supervisor, reason: "command", form: "managed" });
    mutateSuccessionRecord<void>(h.coordinationDir, chain, (record) => {
      assert.ok(record.succession);
      return {
        result: undefined,
        record: { ...record, succession: { ...record.succession, state: "preparing", preparedAt: Date.now() } },
      };
    });

    const blocked = await main.fire("tool_call", {
      toolName: "subagent_handover",
      toolCallId: "tc-establish",
      input: { action: "establish", implementation: "brand-new", agent: "mp-orchestrator", task: "x" },
    });
    assert.equal(blocked?.block, true);
    assert.ok(blocked!.reason.includes(chain), blocked!.reason);
    assert.match(blocked!.reason, /preparing/);
  });
});

describe("armed freeze (story 16)", () => {
  test("while armed, establish (also a brand-new id), mandate and restart are refused naming the chain and armed (story 16)", async () => {
    const { h, main } = await setup();
    await arm(h, main);
    const chain = chainOf(h, main);

    for (const action of ["establish", "mandate", "restart"] as const) {
      const blocked = await toolCall(main, action);
      assert.equal(blocked?.block, true, `${action} is frozen while armed`);
      assert.ok(blocked!.reason.includes(chain), `${action} names the chain: ${blocked!.reason}`);
      assert.match(blocked!.reason, /armed/);
    }

    const fresh = await main.fire("tool_call", {
      toolName: "subagent_handover",
      toolCallId: "tc-armed-brand-new",
      input: { action: "establish", implementation: "brand-new", agent: "mp-orchestrator", task: "x" },
    });
    assert.equal(fresh?.block, true, "a brand-new id with no registry is covered");
    assert.ok(fresh!.reason.includes(chain), fresh!.reason);
    assert.match(fresh!.reason, /armed/);
  });

  test("while armed, a task call that starts new work is refused naming the chain and armed (story 16)", async () => {
    const { h, main } = await setup();
    await arm(h, main);
    const chain = chainOf(h, main);

    for (const input of [
      { agent: "mp-worker", task: "slice" },
      { task: "no agent names the default agent" },
      {},
      { agent: "mp-worker", tasks: [{ agent: "mp-worker", task: "a" }, { agent: "mp-orchestrator", task: "b" }] },
    ]) {
      const blocked = await taskCall(main, input);
      assert.equal(blocked?.block, true, `refused: ${JSON.stringify(input)}`);
      assert.ok(blocked!.reason.includes(chain), `names the chain: ${blocked!.reason}`);
      assert.match(blocked!.reason, /armed/);
    }
  });

  test("while armed, a task call whose every agent matches a committed owner launch passes (story 16)", async () => {
    const { h, main } = await setup();
    const prepared = beginHandover({
      coordinationDir: h.coordinationDir,
      implementationId: ORCH.implementation,
      supervisorSessionId: main.sessionId,
      isSubagentProcess: false,
    });
    const handover = prepared.handover!;
    recordReadyAck({
      coordinationDir: h.coordinationDir,
      implementationId: ORCH.implementation,
      generation: handover.fromGeneration,
      handoverId: handover.id,
      checkpoint: "# checkpoint",
    });
    commitHandover({
      coordinationDir: h.coordinationDir,
      implementationId: ORCH.implementation,
      supervisorSessionId: main.sessionId,
      isSubagentProcess: false,
      handoverId: handover.id,
      expectedFromGeneration: handover.fromGeneration,
      toOwner: { ...handover.fromOwner, generation: handover.toGeneration },
    });
    await arm(h, main);

    const other = await taskCall(main, { agent: "mp-worker", task: "new work must not start" });
    assert.equal(other?.block, true, "an agent with no committed launch stays refused");
    assert.equal(
      await taskCall(main, { agent: "mp-orchestrator", task: "launch the committed owner" }),
      undefined,
      "the committed owner launch passes",
    );
  });

  test("while armed, a task call whose every agent matches an open unspawned reservation passes and the reservation still waits (story 16)", async () => {
    const { h, main } = await setup();
    const reserved = await main.callTool("subagent_handover", {
      action: "establish",
      implementation: "impl-2",
      agent: "mp-worker",
      task: "await the spawn",
    });
    assert.equal(details(reserved).status, "reserved", text(reserved));
    await arm(h, main);

    const other = await taskCall(main, { agent: "mp-orchestrator", task: "new work must not start" });
    assert.equal(other?.block, true, "an agent with no reservation stays refused");
    assert.equal(
      await taskCall(main, { agent: "mp-worker", task: "await the spawn" }),
      undefined,
      "the reserved owner's spawn passes",
    );

    await main.fire("agent_end", {});
    main.tick();
    assert.equal(recordOf(h, main).succession?.state, "armed", "the reservation holds until its spawn is observed");
  });

  test("while armed, stop, prepare, cancel, status, reconcile, record, commit, recover and write agent stay open (story 16)", async () => {
    const { h, main } = await setup();
    await arm(h, main);

    const frozen = await toolCall(main, "mandate");
    assert.equal(frozen?.block, true, "the armed freeze is active");

    for (const action of ["stop", "prepare", "cancel", "status", "reconcile", "record", "commit", "recover"] as const) {
      assert.equal(await toolCall(main, action), undefined, `${action} stays open while armed`);
    }
    for (const path of ["agent://WorkerOwner", "agent://Orch"]) {
      assert.equal(
        await main.fire("tool_call", {
          toolName: "write",
          toolCallId: "tc-armed-write",
          input: { path, content: "steer the running owner" },
        }),
        undefined,
        `write ${path} stays open while armed`,
      );
    }
  });

  test("the armed task freeze never touches a subagent's task (story 16)", async () => {
    const { h, main, owners } = await setup();
    const owner = owners.get(ORCH.implementation)!;
    await arm(h, main);

    assert.equal((await taskCall(main, { agent: "mp-worker", task: "slice" }))?.block, true, "the main session is frozen");
    assert.equal(
      await owner.fire("tool_call", {
        toolName: "task",
        toolCallId: "tc-owner-task",
        input: { agent: "mp-worker", task: "slice" },
      }),
      undefined,
      "the owner dispatches its own workers",
    );
  });

  test("a main session without a chain and a preparing attempt both keep dispatch (story 16)", async () => {
    const bare = await createHarness();
    harnesses.push(bare);
    const bareMain = await bare.addSession({ id: MAIN, kind: "main" });
    assert.equal(await taskCall(bareMain, { agent: "mp-worker", task: "unmanaged" }), undefined, "no chain: unaffected");

    const { h, main } = await setup();
    await arm(h, main);
    assert.match((await taskCall(main, { agent: "mp-worker", task: "armed" }))?.reason ?? "", /armed/);
    await main.fire("agent_end", {});
    main.tick();
    assert.equal(recordOf(h, main).succession?.state, "preparing");
    assert.equal(await taskCall(main, { agent: "mp-worker", task: "slice" }), undefined, "preparing freezes no task");
  });

  test("a tasks[] batch mixing an exempt entry with new work is refused while armed (story 16)", async () => {
    const { h, main } = await setup();
    await main.callTool("subagent_handover", {
      action: "establish",
      implementation: "impl-2",
      agent: "mp-worker",
      task: "await the spawn",
    });
    await arm(h, main);
    const chain = chainOf(h, main);

    const blocked = await taskCall(main, {
      tasks: [
        { agent: "mp-worker", task: "exempt" },
        { agent: "mp-orchestrator", task: "new work" },
      ],
    });
    assert.equal(blocked?.block, true);
    assert.ok(blocked!.reason.includes(chain), blocked!.reason);
    assert.match(blocked!.reason, /armed/);
  });

  test("a tasks[] entry without an agent inherits the call's agent (story 16)", async () => {
    const { h, main } = await setup();
    await main.callTool("subagent_handover", {
      action: "establish",
      implementation: "impl-2",
      agent: "mp-worker",
      task: "await the spawn",
    });
    await arm(h, main);

    assert.equal(
      await taskCall(main, { agent: "mp-worker", tasks: [{ task: "inherit the exempt agent" }] }),
      undefined,
      "the batch entry inherits the exempt agent",
    );
    const blocked = await taskCall(main, {
      agent: "mp-orchestrator",
      tasks: [{ agent: "mp-worker", task: "exempt" }, { task: "inherits mp-orchestrator" }],
    });
    assert.equal(blocked?.block, true, "the entry without an agent inherits the non-exempt agent");
  });
});

describe("ready timeout and failure path", () => {
  test("600 s without every ready ack fails the attempt, cancels handovers, restores the old supervisor and never retries (stories 34, 35, 36)", async () => {
    const { h, main } = await setup();
    await arm(h, main);
    const chain = chainOf(h, main);
    await main.fire("agent_end", {});
    main.tick();
    const prepared = await main.callTool("subagent_handover", {
      action: "prepare",
      implementation: ORCH.implementation,
      reason: "supervisor succession",
    });
    assert.equal(details(prepared).status, "prepared", text(prepared));
    main.tick();
    const handoverId = registry(h, ORCH.implementation).handover!.id;
    assert.deepEqual(recordOf(h, main).succession?.handovers.map((entry) => entry.handoverId), [handoverId]);

    backdatePreparedAt(h, chain, 599_000);
    main.tick();
    assert.equal(recordOf(h, main).succession?.state, "preparing", "just under 600 s still waits");
    assert.equal(registry(h, ORCH.implementation).handover?.phase, "prepared");

    backdatePreparedAt(h, chain, 600_000);
    main.tick();

    const failed = recordOf(h, main).succession;
    assert.equal(failed?.state, "failed");
    assert.match(failed?.failure ?? "", /600|ready|timeout/i);
    assert.equal(failed?.tokenDigest, null, "the token is revoked");
    assert.deepEqual(failed?.handovers.map((entry) => entry.handoverId), [handoverId]);

    const restored = registry(h, ORCH.implementation);
    assert.equal(restored.handover?.phase, "cancelled", "the prepared handover is cancelled through core");
    assert.equal(restored.owner?.status, "active", "the owner is live again");
    assert.equal(restored.execution.state, "running", "the old supervisor keeps authority and the owner was never stopped");

    assert.equal(await toolCall(main, "stop"), undefined, "the frozen actions are accepted again");
    const errors = main.notifies.filter((notice) => notice.type === "error");
    assert.equal(errors.length, 1, JSON.stringify(main.notifies));
    assert.match(errors[0]!.message, /fail|timeout/i);

    const resume = followUps(main).at(-1)!;
    assert.ok(resume.message.content.includes("write agent://Orch"), resume.message.content);
    assert.ok(resume.message.content.includes("CANCELLED"), "the owner is told to resume");

    const revision = recordOf(h, main).revision;
    const sent = main.sent.length;
    main.tick();
    main.tick();
    assert.equal(recordOf(h, main).revision, revision, "no later tick writes");
    assert.equal(main.sent.length, sent, "no later tick prepares or notifies again");
    assert.equal(main.notifies.filter((notice) => notice.type === "error").length, 1);
  });

  test("acks that landed before 600 s reach briefing even when the poll runs after the deadline (story 14)", async () => {
    const { h, main, owners } = await setup();
    const owner = owners.get(ORCH.implementation)!;
    await arm(h, main);
    await main.fire("agent_end", {});
    main.tick();
    const prepared = await main.callTool("subagent_handover", {
      action: "prepare",
      implementation: ORCH.implementation,
      reason: "supervisor succession",
    });
    assert.equal(details(prepared).status, "prepared", text(prepared));
    main.tick();
    const attempt = recordOf(h, main).succession;
    assert.ok(attempt, "the attempt exists");
    const handoverId = attempt.handovers[0]!.handoverId;

    await owner.callTool("subagent_ready", {
      handover_id: handoverId,
      generation: 1,
      checkpoint: "# orch",
    });
    assert.equal(registry(h, ORCH.implementation).handover?.readyAck?.handoverId, handoverId);

    // The ack lands 300 s before the new deadline; only this poll runs after it.
    const acknowledgedAt = Date.now() - 300_000;
    mutateImplementation(h.coordinationDir, ORCH.implementation, (current) => {
      assert.ok(current?.handover?.readyAck && current.owner?.ready);
      current.handover.readyAck = { ...current.handover.readyAck, acknowledgedAt };
      current.owner.ready = current.handover.readyAck;
      return current;
    });
    backdatePreparedAt(h, chainOf(h, main), 600_500);

    main.tick();
    assert.equal(recordOf(h, main).succession?.state, "briefing");
  });

  test("a running owner that never prepares fails the attempt at 600 s (story 14)", async () => {
    const { h, main } = await setup();
    await arm(h, main);
    await main.fire("agent_end", {});
    main.tick();
    const chain = chainOf(h, main);
    assert.equal(recordOf(h, main).succession?.state, "preparing");
    assert.deepEqual(recordOf(h, main).succession?.handovers, [], "the prepare command was never run");
    assert.equal(registry(h, ORCH.implementation).handover, null);

    backdatePreparedAt(h, chain, 600_000);
    main.tick();

    assert.equal(recordOf(h, main).succession?.state, "failed");
    assert.match(recordOf(h, main).succession?.failure ?? "", /600|ready|timeout/i);
    assert.equal(main.notifies.filter((notice) => notice.type === "error").length, 1);
  });
});
