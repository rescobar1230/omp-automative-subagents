/**
 * Liveness check and notices (ticket #97, Spec #93 stories 1, 2, 7, 8, 9, 11,
 * 12). Seam: the `tests/omp/harness.ts` fake host (supervisor main session,
 * owner and worker subagents, injected clock, fixture activity files, temp git
 * worktree) and the exported environment parsers. No real sleeps.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { getSubagentActivityFile, type SubagentActivityState } from "../../src/core/activity.ts";
import {
  clearRuntimeError,
  ensureEvent,
  establishImplementation,
  mutateImplementation,
  ownerFromInput,
  readImplementation,
  recordRuntimeError,
  requestStop,
  resultEventId,
} from "../../src/core/coordination.ts";
import { DEFAULT_TOOL_BUDGETS, readQuietGaps } from "../../src/core/liveness.ts";
import { livenessStuckAfterFromEnv, livenessToolBudgetsFromEnv } from "../../src/omp/extension.ts";
import { SUBAGENT_HANDOVER_NOTICE } from "../../src/omp/results.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";
import { clockedCoordinationIo, createFakeClock, type FakeClock } from "../core/helpers.ts";

const IMPL = "impl-1";
const OWNER_AGENT = "mp-orchestrator";

let h: Harness | undefined;
afterEach(() => {
  h?.dispose();
  h = undefined;
});

async function setup(options: Parameters<typeof createHarness>[0] = {}) {
  const clock = createFakeClock();
  h = await createHarness({ now: () => clock.now(), ...options });
  const main = await h.addSession({ id: "main", kind: "main" });
  const owner = await h.addSession({ id: "Orch", kind: "sub", parent: main, agentName: OWNER_AGENT });
  return { h, main, owner, clock };
}

function establish(
  harness: Harness,
  supervisor: FakeSession,
  owner: FakeSession,
  clock: FakeClock,
  options: { implementationId?: string; agent?: string | null; worktree?: string } = {},
): void {
  const implementationId = options.implementationId ?? IMPL;
  const io = clockedCoordinationIo(clock);
  establishImplementation({
    coordinationDir: harness.coordinationDir,
    implementationId,
    supervisorSessionId: supervisor.sessionId,
    supervisorSessionFile: supervisor.sessionFile,
    owner: ownerFromInput(
      {
        generation: 1,
        name: owner.agentName,
        agent: options.agent === undefined ? OWNER_AGENT : options.agent,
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
      clock.now(),
    ),
    io,
  });
  if (options.worktree) {
    mutateImplementation(
      harness.coordinationDir,
      implementationId,
      (state) => {
        assert.ok(state, "registry exists");
        state.worktree = options.worktree!;
        return state;
      },
      { io },
    );
  }
}

function writeActivity(
  childId: string,
  file: string,
  updatedAt: number,
  overrides: Partial<SubagentActivityState> = {},
): void {
  const activity: SubagentActivityState = {
    version: 1,
    runningChildId: childId,
    createdAt: updatedAt,
    updatedAt,
    sequence: 1,
    latestEvent: "turn_start",
    phase: "active",
    agentActive: true,
    turnActive: false,
    providerActive: false,
    toolActive: false,
    ...overrides,
  };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(activity));
}

function ownerActivityFile(owner: FakeSession): string {
  return getSubagentActivityFile(dirname(owner.sessionFile), owner.agentId);
}

interface LivenessNotice {
  message: { customType: string; content: string; display?: boolean; details?: unknown };
  options?: { deliverAs?: string; triggerTurn?: boolean };
}

interface LivenessNoticeDetails {
  implementationId: string;
  agentId: string;
  kind: string;
  class: string;
  lastSideEffect: { source: string; at: number };
  stuckAfter: { ms: number; source: string; n: number };
}

function isLivenessNoticeDetails(value: unknown): value is LivenessNoticeDetails {
  return (
    typeof value === "object" &&
    value !== null &&
    "class" in value &&
    "lastSideEffect" in value &&
    "stuckAfter" in value
  );
}

function livenessNotices(session: FakeSession): LivenessNotice[] {
  return session.sent.filter((entry) => {
    if (entry.message.customType !== SUBAGENT_HANDOVER_NOTICE) return false;
    return isLivenessNoticeDetails(entry.message.details);
  });
}

function noticeDetails(notice: LivenessNotice): LivenessNoticeDetails {
  const details = notice.message.details;
  assert.ok(isLivenessNoticeDetails(details), "notice carries liveness details");
  return details;
}

function runGit(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
}

describe("supervisor liveness check", () => {
  test("an agent whose activity updates only with message_update is still stuck (story 2)", async () => {
    const { h: harness, main, owner, clock } = await setup();
    const started = clock.now();
    establish(harness, main, owner, clock);
    const file = ownerActivityFile(owner);
    writeActivity(owner.agentId, file, started + 800_000, {
      latestEvent: "message_update",
      messageEventType: "text_delta",
      sequence: 2,
    });
    clock.set(started + 900_001);
    writeActivity(owner.agentId, file, started + 900_000, {
      latestEvent: "message_update",
      messageEventType: "text_delta",
      sequence: 3,
    });

    main.tick();

    const notices = livenessNotices(main);
    assert.equal(notices.length, 1, "streaming message_update must not hide the stall");
    const details = noticeDetails(notices[0]!);
    assert.equal(details.class, "stuck");
    assert.notEqual(details.lastSideEffect.source, "activity");
  });

  test("an owner whose activity stops while active gets one stuck notice with the action pieces and no mutation (stories 1, 8, 11)", async () => {
    const { h: harness, main, owner, clock } = await setup();
    const started = clock.now();
    establish(harness, main, owner, clock);
    const file = ownerActivityFile(owner);
    const lastSideEffectAt = started + 10_000;
    writeActivity(owner.agentId, file, lastSideEffectAt, { latestEvent: "turn_start" });
    clock.set(lastSideEffectAt + 1_000);
    main.tick();
    assert.equal(livenessNotices(main).length, 0, "still within stuck-after");

    const before = readImplementation(harness.coordinationDir, IMPL)!;
    clock.set(lastSideEffectAt + 900_001);
    main.tick();

    const notices = livenessNotices(main);
    assert.equal(notices.length, 1);
    const notice = notices[0]!;
    assert.equal(notice.message.customType, SUBAGENT_HANDOVER_NOTICE);
    assert.equal(notice.message.display, true);
    assert.deepEqual(notice.options, { deliverAs: "steer", triggerTurn: true });
    assert.deepEqual(notice.message.details, {
      implementationId: IMPL,
      agentId: owner.agentId,
      kind: OWNER_AGENT,
      class: "stuck",
      lastSideEffect: { source: "activity", at: lastSideEffectAt },
      stuckAfter: { ms: 900_000, source: "default", n: 0 },
    });
    const content = notice.message.content;
    assert.match(content, /Orch/);
    assert.match(content, /owner/);
    assert.match(content, /mp-orchestrator/);
    assert.match(content, /stuck/);
    assert.match(content, /activity 15m ago/);
    assert.match(content, /Stuck-after: 15m \(default\)/);
    assert.ok(content.includes(`subagent_handover -j '{"action":"status","implementation":"impl-1"}'`), content);
    assert.ok(content.includes(`subagent_handover -j '{"action":"recover","implementation":"impl-1"}'`), content);
    assert.ok(
      content.includes(
        "To restart a stuck owner: stop, renew the mandate, then restart. Nothing was stopped, restarted or replaced automatically.",
      ),
      content,
    );

    clock.advance(10_000);
    main.tick();
    assert.equal(livenessNotices(main).length, 1, "no repeat notice inside the episode");

    const after = readImplementation(harness.coordinationDir, IMPL)!;
    assert.equal(after.revision, before.revision, "the liveness check writes no registry mutation");
    assert.deepEqual(after.execution, before.execution);
    assert.deepEqual(after.owner, before.owner);
    assert.deepEqual(after.workers, before.workers);
    assert.equal(main.execCalls.length, 0, "nothing was stopped or restarted");
    assert.equal(main.aborts + owner.aborts, 0);
  });

  test("an owner that recovers and stalls again gets a second notice (story 9)", async () => {
    const { h: harness, main, owner, clock } = await setup();
    const started = clock.now();
    establish(harness, main, owner, clock);
    const file = ownerActivityFile(owner);
    const firstSideEffectAt = started + 10_000;
    writeActivity(owner.agentId, file, firstSideEffectAt, { latestEvent: "turn_start" });
    clock.set(firstSideEffectAt + 900_001);
    main.tick();
    assert.equal(livenessNotices(main).length, 1, "first stall noticed");

    clock.advance(10_000);
    const recoveryAt = clock.now();
    writeActivity(owner.agentId, file, recoveryAt, { latestEvent: "turn_start", sequence: 2 });
    main.tick();
    assert.equal(livenessNotices(main).length, 1, "a progressing tick ends the episode without a notice");

    clock.set(recoveryAt + 900_001);
    main.tick();
    const notices = livenessNotices(main);
    assert.equal(notices.length, 2, "the second stall opens a new episode and notifies");
    assert.equal(noticeDetails(notices[1]!).lastSideEffect.at, recoveryAt);
  });

  test("an exited owner is noticed dead on the next tick, while a parked owner is not (story 7)", async () => {
    const { h: harness, main, owner, clock } = await setup();
    const started = clock.now();
    establish(harness, main, owner, clock);
    const parkedOwner = await harness.addSession({
      id: "Orch2",
      kind: "sub",
      parent: main,
      agentName: OWNER_AGENT,
    });
    establish(harness, main, parkedOwner, clock, { implementationId: "impl-2" });

    harness.emitLifecycle(owner, "aborted");
    harness.emitLifecycle(parkedOwner, "completed");
    await setImmediate();
    assert.equal(readImplementation(harness.coordinationDir, IMPL)?.owner?.status, "exited");
    assert.equal(readImplementation(harness.coordinationDir, "impl-2")?.owner?.status, "active");

    const beforeExited = readImplementation(harness.coordinationDir, IMPL)!;
    const beforeParked = readImplementation(harness.coordinationDir, "impl-2")!;
    clock.set(started + 10_000);
    main.tick();

    const notices = livenessNotices(main);
    assert.equal(notices.length, 1, "only the exited owner is dead; completed parking never counts");
    const notice = notices[0]!;
    const details = noticeDetails(notice);
    assert.equal(details.implementationId, IMPL);
    assert.equal(details.agentId, owner.agentId);
    assert.equal(details.class, "dead");
    assert.equal(details.kind, OWNER_AGENT);
    assert.match(notice.message.content, /dead/);

    const afterExited = readImplementation(harness.coordinationDir, IMPL)!;
    const afterParked = readImplementation(harness.coordinationDir, "impl-2")!;
    assert.equal(afterExited.revision, beforeExited.revision);
    assert.deepEqual(afterExited.owner, beforeExited.owner);
    assert.equal(afterParked.revision, beforeParked.revision);
    assert.deepEqual(afterParked.owner, beforeParked.owner);
  });

  test("a runtime-error owner death gets one notice across ticks, still shows dead, and notifies a later class change (register entry 16)", async () => {
    const { h: harness, main, owner, clock } = await setup();
    const started = clock.now();
    establish(harness, main, owner, clock);
    recordRuntimeError({
      coordinationDir: harness.coordinationDir,
      implementationId: IMPL,
      generation: 1,
      sessionFile: owner.sessionFile,
      runtimeId: owner.agentId,
      phase: "attach",
      message: "owner failed to attach",
      io: clockedCoordinationIo(clock),
    });

    clock.advance(3_000);
    main.tick();
    clock.advance(3_000);
    main.tick();
    assert.equal(main.sent.length, 1, "exactly one notice for the runtime-error death");
    assert.match(main.sent[0]!.message.content, /Managed runtime error/);
    assert.equal(livenessNotices(main).length, 0, "no liveness notice duplicates the runtime-error notice");

    const status = await main.callTool("subagent_handover", { action: "status", implementation: IMPL });
    assert.ok(!status.isError, status.content[0]?.text);
    assert.match(
      status.content[0]?.text ?? "",
      new RegExp(`- owner ${owner.agentId} \\(${OWNER_AGENT}\\): dead;`),
    );

    clearRuntimeError({
      coordinationDir: harness.coordinationDir,
      implementationId: IMPL,
      generation: 1,
      sessionFile: owner.sessionFile,
      runtimeId: owner.agentId,
      io: clockedCoordinationIo(clock),
    });
    clock.set(started + 900_001);
    main.tick();
    const later = livenessNotices(main);
    assert.equal(later.length, 1, "a later change into another class notifies normally");
    assert.equal(noticeDetails(later[0]!).class, "stuck");
  });

  test("an exited owner with a same-generation runtime error gets one notice across ticks (register entry 16)", async () => {
    const { h: harness, main, owner, clock } = await setup();
    establish(harness, main, owner, clock);
    recordRuntimeError({
      coordinationDir: harness.coordinationDir,
      implementationId: IMPL,
      generation: 1,
      sessionFile: owner.sessionFile,
      runtimeId: owner.agentId,
      phase: "attach",
      message: "owner failed to attach then exited",
      io: clockedCoordinationIo(clock),
    });
    harness.emitLifecycle(owner, "aborted");
    await setImmediate();
    const exited = readImplementation(harness.coordinationDir, IMPL);
    assert.equal(exited?.owner?.status, "exited");
    assert.ok(exited?.runtimeError, "the same-generation runtime error is still recorded");

    clock.advance(3_000);
    main.tick();
    clock.advance(3_000);
    main.tick();
    assert.equal(main.sent.length, 1, "exactly one notice for the runtime-error death");
    assert.match(main.sent[0]!.message.content, /Managed runtime error/);
    assert.equal(livenessNotices(main).length, 0, "no liveness notice duplicates the runtime-error notice");
  });

  test("a worker committing in the worktree with a silent activity file stays progressing until the worktree goes quiet (story 2)", async () => {
    const { h: harness, main, owner, clock } = await setup();
    const base = Date.now();
    clock.set(base);
    const worktree = join(harness.root, "worktree");
    mkdirSync(worktree, { recursive: true });
    runGit(worktree, ["init", "-q"]);
    writeFileSync(join(worktree, "file.txt"), "initial\n");
    runGit(worktree, ["add", "file.txt"]);
    runGit(worktree, ["-c", "user.name=Liveness Test", "-c", "user.email=liveness@example.test", "commit", "-qm", "initial"]);
    const refName = runGit(worktree, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
    const refPath = runGit(worktree, ["rev-parse", "--git-path", `refs/heads/${refName}`]).trim();
    const headChangedAt = base + 20_000;
    utimesSync(resolve(worktree, refPath), new Date(headChangedAt), new Date(headChangedAt));
    writeFileSync(join(worktree, "dirty.txt"), "wip\n");
    const dirtyAt = base + 15_000;
    utimesSync(join(worktree, "dirty.txt"), new Date(dirtyAt), new Date(dirtyAt));
    establish(harness, main, owner, clock, { worktree });

    const worker = await harness.addSession({
      id: "Orch.Builder",
      kind: "sub",
      parent: owner,
      agentName: "mp-worker",
    });
    harness.emitLifecycle(worker, "started");
    await setImmediate();
    writeActivity(worker.agentId, getSubagentActivityFile(dirname(worker.sessionFile), worker.agentId), base + 5_000, {
      latestEvent: "message_update",
      messageEventType: "text_delta",
      sequence: 2,
    });

    clock.set(base + 610_000);
    main.tick();
    assert.equal(livenessNotices(main).length, 0, "the worktree commit is a side effect; nothing is stuck yet");

    clock.set(base + 620_002);
    main.tick();
    const notices = livenessNotices(main);
    assert.equal(notices.length, 1);
    const details = noticeDetails(notices[0]!);
    assert.equal(details.agentId, worker.agentId);
    assert.equal(details.class, "stuck");
    assert.equal(details.lastSideEffect.source, "worktree-head");
    assert.ok(Math.abs(details.lastSideEffect.at - headChangedAt) < 1, "HEAD mtime read");
    assert.match(notices[0]!.message.content, /worktree-head 10m ago/);
  });

  test("a worker that finishes appends its quiet gaps to liveness/<kind>.jsonl once (story 12)", async () => {
    const { h: harness, main, owner, clock } = await setup();
    const started = clock.now();
    establish(harness, main, owner, clock);
    const worker = await harness.addSession({
      id: "Orch.Builder",
      kind: "sub",
      parent: owner,
      agentName: "mp-worker",
    });
    harness.emitLifecycle(worker, "started");
    await setImmediate();
    const file = getSubagentActivityFile(dirname(worker.sessionFile), worker.agentId);
    main.tick();

    clock.set(started + 10_000);
    writeActivity(worker.agentId, file, started + 10_000, { latestEvent: "turn_start", sequence: 2 });
    main.tick();

    clock.set(started + 30_000);
    writeActivity(worker.agentId, file, started + 30_000, { latestEvent: "tool_result", sequence: 3 });
    main.tick();

    harness.emitLifecycle(worker, "completed");
    await setImmediate();
    clock.set(started + 40_000);
    main.tick();

    assert.deepEqual(readQuietGaps(harness.coordinationDir, "mp-worker"), [10_000, 20_000]);
    const path = join(harness.coordinationDir, "liveness", "mp-worker.jsonl");
    const raw = readFileSync(path, "utf8");
    const lines = raw
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as { kind: string; agent: string; implementation: string; gapMs: number; at: number });
    assert.equal(lines.length, 2);
    for (const line of lines) {
      assert.equal(line.kind, "mp-worker");
      assert.equal(line.agent, worker.agentId);
      assert.equal(line.implementation, IMPL);
      assert.equal(typeof line.at, "number");
    }
    assert.deepEqual(lines.map((line) => line.gapMs), [10_000, 20_000]);

    clock.advance(10_000);
    main.tick();
    assert.equal(readFileSync(path, "utf8"), raw, "a finished worker's gaps are appended once");
  });

  test("a task tool in flight ends the gap chain so no recorded gap spans it (story 12)", async () => {
    const { h: harness, main, owner, clock } = await setup();
    const started = clock.now();
    establish(harness, main, owner, clock);
    const worker = await harness.addSession({
      id: "Orch.Builder",
      kind: "sub",
      parent: owner,
      agentName: "mp-worker",
    });
    harness.emitLifecycle(worker, "started");
    await setImmediate();
    const file = getSubagentActivityFile(dirname(worker.sessionFile), worker.agentId);
    main.tick();

    clock.set(started + 10_000);
    writeActivity(worker.agentId, file, started + 10_000, { latestEvent: "turn_start", sequence: 2 });
    main.tick();

    const toolStartedAt = started + 20_000;
    clock.set(toolStartedAt);
    writeActivity(worker.agentId, file, toolStartedAt, {
      latestEvent: "tool_execution_start",
      toolActive: true,
      toolName: "task",
      toolStartedAt,
      sequence: 3,
    });
    main.tick();

    clock.set(toolStartedAt + 900_000);
    main.tick();

    const toolEndedAt = started + 1_000_000;
    clock.set(toolEndedAt);
    writeActivity(worker.agentId, file, toolEndedAt, {
      latestEvent: "tool_result",
      toolActive: false,
      toolName: "task",
      toolStartedAt,
      toolEndedAt,
      sequence: 4,
    });
    main.tick();

    clock.set(toolEndedAt + 30_000);
    writeActivity(worker.agentId, file, toolEndedAt + 30_000, { latestEvent: "turn_start", sequence: 5 });
    main.tick();

    harness.emitLifecycle(worker, "completed");
    await setImmediate();
    clock.set(toolEndedAt + 40_000);
    main.tick();

    assert.deepEqual(readQuietGaps(harness.coordinationDir, "mp-worker"), [10_000, 10_000, 30_000]);
  });

  test("a waiting poll ends the gap chain so no recorded gap spans the wait (story 12)", async () => {
    const { h: harness, main, owner, clock } = await setup();
    const started = clock.now();
    establish(harness, main, owner, clock);
    const worker = await harness.addSession({
      id: "Orch.Builder",
      kind: "sub",
      parent: owner,
      agentName: "mp-worker",
    });
    harness.emitLifecycle(worker, "started");
    await setImmediate();
    const file = getSubagentActivityFile(dirname(worker.sessionFile), worker.agentId);
    main.tick();

    clock.set(started + 10_000);
    writeActivity(worker.agentId, file, started + 10_000, { latestEvent: "turn_start", sequence: 2 });
    main.tick();

    const parkAt = started + 50_000;
    clock.set(parkAt);
    writeActivity(worker.agentId, file, parkAt, {
      latestEvent: "agent_end",
      phase: "waiting",
      agentActive: false,
      waitingSince: parkAt,
      sequence: 3,
    });
    main.tick();

    const resumeAt = started + 600_000;
    clock.set(resumeAt);
    writeActivity(worker.agentId, file, resumeAt, { latestEvent: "turn_start", agentActive: true, sequence: 4 });
    main.tick();

    clock.set(resumeAt + 30_000);
    writeActivity(worker.agentId, file, resumeAt + 30_000, { latestEvent: "turn_start", sequence: 5 });
    main.tick();

    harness.emitLifecycle(worker, "completed");
    await setImmediate();
    clock.set(resumeAt + 40_000);
    main.tick();

    assert.deepEqual(readQuietGaps(harness.coordinationDir, "mp-worker"), [10_000, 30_000]);
  });

  test("a tracked worker's gaps are appended when it finishes during stop_requested (story 12)", async () => {
    const { h: harness, main, owner, clock } = await setup();
    const started = clock.now();
    establish(harness, main, owner, clock);
    const worker = await harness.addSession({
      id: "Orch.Builder",
      kind: "sub",
      parent: owner,
      agentName: "mp-worker",
    });
    harness.emitLifecycle(worker, "started");
    await setImmediate();
    const file = getSubagentActivityFile(dirname(worker.sessionFile), worker.agentId);
    main.tick();

    clock.set(started + 10_000);
    writeActivity(worker.agentId, file, started + 10_000, { latestEvent: "turn_start", sequence: 2 });
    main.tick();

    clock.set(started + 30_000);
    writeActivity(worker.agentId, file, started + 30_000, { latestEvent: "tool_result", sequence: 3 });
    main.tick();

    requestStop({
      coordinationDir: harness.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      isSubagentProcess: false,
    });
    harness.emitLifecycle(worker, "completed");
    await setImmediate();
    assert.notEqual(
      readImplementation(harness.coordinationDir, IMPL)?.execution.state,
      "running",
      "finishing the worker settled the stop",
    );
    assert.equal(readImplementation(harness.coordinationDir, IMPL)?.workers[worker.agentId]?.status, "finished");
    clock.set(started + 40_000);
    main.tick();

    assert.deepEqual(readQuietGaps(harness.coordinationDir, "mp-worker"), [10_000, 20_000]);
    const path = join(harness.coordinationDir, "liveness", "mp-worker.jsonl");
    const raw = readFileSync(path, "utf8");
    assert.equal(raw.trimEnd().split("\n").length, 2);

    clock.advance(10_000);
    main.tick();
    assert.equal(readFileSync(path, "utf8"), raw, "a finished worker's gaps are appended once");
    assert.equal(livenessNotices(main).length, 0, "no notice while execution is stop_requested");
  });

  test("a worker whose current run has an aborted result event is noticed dead while its status is running (story 7)", async () => {
    const { h: harness, main, owner, clock } = await setup();
    clock.set(1_000_000);
    establish(harness, main, owner, clock);
    const worker = await harness.addSession({
      id: "Orch.Builder",
      kind: "sub",
      parent: owner,
      agentName: "mp-worker",
    });
    harness.emitLifecycle(worker, "started");
    await setImmediate();
    const record = readImplementation(harness.coordinationDir, IMPL)!.workers[worker.agentId]!;
    ensureEvent({
      coordinationDir: harness.coordinationDir,
      implementationId: IMPL,
      event: {
        id: resultEventId(worker.agentId, record.runId),
        kind: "result",
        workerId: worker.agentId,
        name: record.name,
        runId: record.runId,
        ownerGeneration: 1,
        payload: { status: "aborted" },
      },
    });
    assert.equal(
      readImplementation(harness.coordinationDir, IMPL)?.workers[worker.agentId]?.status,
      "running",
      "the worker inventory still says running",
    );

    clock.advance(3_000);
    main.tick();

    const notices = livenessNotices(main);
    assert.equal(notices.length, 1);
    const details = noticeDetails(notices[0]!);
    assert.equal(details.agentId, worker.agentId);
    assert.equal(details.class, "dead");
    assert.equal(details.kind, "mp-worker");
  });

  test("a failed notice send leaves the episode unnotified and retries on the next tick (story 8)", async () => {
    const { h: harness, main, owner, clock } = await setup();
    const started = clock.now();
    establish(harness, main, owner, clock);
    const lastSideEffectAt = started + 10_000;
    writeActivity(owner.agentId, ownerActivityFile(owner), lastSideEffectAt, { latestEvent: "turn_start" });
    clock.set(lastSideEffectAt + 900_001);

    const originalSend = main.pi.sendMessage;
    let calls = 0;
    main.pi.sendMessage = (message, options) => {
      calls += 1;
      if (calls === 1) throw new Error("send failed");
      return originalSend(message, options);
    };

    main.tick();
    assert.equal(livenessNotices(main).length, 0, "the failed send delivered nothing");
    clock.advance(3_000);
    main.tick();
    assert.equal(livenessNotices(main).length, 1, "the next tick retries the same episode");
    assert.equal(calls, 2);
  });

  test("stuck turning dead inside one episode sends one more notice (story 8)", async () => {
    const { h: harness, main, owner, clock } = await setup();
    const started = clock.now();
    establish(harness, main, owner, clock);
    const lastSideEffectAt = started + 10_000;
    writeActivity(owner.agentId, ownerActivityFile(owner), lastSideEffectAt, { latestEvent: "turn_start" });
    clock.set(lastSideEffectAt + 900_001);
    main.tick();
    assert.equal(livenessNotices(main).length, 1);
    assert.equal(noticeDetails(livenessNotices(main)[0]!).class, "stuck");

    harness.emitLifecycle(owner, "aborted");
    await setImmediate();
    clock.advance(3_000);
    main.tick();
    const notices = livenessNotices(main);
    assert.equal(notices.length, 2, "dead is a different change in the same episode");
    assert.equal(noticeDetails(notices[1]!).class, "dead");

    clock.advance(3_000);
    main.tick();
    assert.equal(livenessNotices(main).length, 2, "dead is notified once per episode");
  });

  test("a stopped or stop_requested execution never reports an agent stuck or dead (story 11)", async () => {
    const { h: harness, main, owner, clock } = await setup();
    const started = clock.now();
    establish(harness, main, owner, clock);
    const lastSideEffectAt = started + 10_000;
    writeActivity(owner.agentId, ownerActivityFile(owner), lastSideEffectAt, { latestEvent: "turn_start" });
    requestStop({
      coordinationDir: harness.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      isSubagentProcess: false,
    });
    clock.set(lastSideEffectAt + 900_001);
    main.tick();
    assert.equal(livenessNotices(main).length, 0, "stop_requested execution is skipped");

    mutateImplementation(
      harness.coordinationDir,
      IMPL,
      (state) => {
        assert.ok(state, "registry exists");
        state.execution.state = "stopped";
        return state;
      },
      { io: clockedCoordinationIo(clock) },
    );
    main.tick();
    assert.equal(livenessNotices(main).length, 0, "stopped execution is skipped");
  });

  test("the liveness settings environment overrides replace stuck-after and merge tool budgets, ignoring malformed values (register entry 4)", () => {
    assert.equal(livenessStuckAfterFromEnv({}), null);
    assert.equal(livenessStuckAfterFromEnv({ OMP_LIVENESS_STUCK_AFTER_MS: "" }), null);
    assert.equal(livenessStuckAfterFromEnv({ OMP_LIVENESS_STUCK_AFTER_MS: "0" }), null);
    assert.equal(livenessStuckAfterFromEnv({ OMP_LIVENESS_STUCK_AFTER_MS: "-5" }), null);
    assert.equal(livenessStuckAfterFromEnv({ OMP_LIVENESS_STUCK_AFTER_MS: "12.5" }), null);
    assert.equal(livenessStuckAfterFromEnv({ OMP_LIVENESS_STUCK_AFTER_MS: "abc" }), null);
    assert.equal(livenessStuckAfterFromEnv({ OMP_LIVENESS_STUCK_AFTER_MS: "120000" }), 120_000);
    assert.equal(livenessStuckAfterFromEnv({ OMP_LIVENESS_STUCK_AFTER_MS: " 120000 " }), 120_000);

    assert.deepEqual(livenessToolBudgetsFromEnv({}), DEFAULT_TOOL_BUDGETS);
    assert.deepEqual(livenessToolBudgetsFromEnv({ OMP_LIVENESS_TOOL_BUDGETS: "" }), DEFAULT_TOOL_BUDGETS);
    assert.deepEqual(
      livenessToolBudgetsFromEnv({
        OMP_LIVENESS_TOOL_BUDGETS: "bash=1234,task=unbounded,wait=60000,edit=45000",
      }),
      { bash: 1234, task: null, wait: 60000, edit: 45000 },
    );
    assert.deepEqual(
      livenessToolBudgetsFromEnv({
        OMP_LIVENESS_TOOL_BUDGETS: "bash=0,task=12.5,wait=-3,bad,=5,abc=xyz,edit=45000,custom=unbounded",
      }),
      { ...DEFAULT_TOOL_BUDGETS, edit: 45000, custom: null },
    );
  });
});
