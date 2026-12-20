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
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { getSubagentActivityFile, writeSubagentActivityFile } from "../../src/core/activity.ts";
import {
  canDispatch,
  ensureEvent,
  establishImplementation,
  isExecutionFenced,
  markQuestionAnswerUncertain,
  ownerFromInput,
  questionEventId,
  readImplementation,
  type ImplementationState,
  type ShutdownManifest,
} from "../../src/core/coordination.ts";
import type { ToolResult } from "../../src/omp/host.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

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
    // Register entry 17: an exited owner is dead and gets one liveness notice
    // naming only status and recover, never commit or resume.
    assert.equal(f.supervisor.sent.length, 1, "the supervisor gets exactly one liveness dead notice");
    const notice = f.supervisor.sent[0]!;
    const details = notice.message.details as { implementationId?: string; class?: string } | undefined;
    assert.equal(details?.implementationId, IMPL);
    assert.equal(details?.class, "dead");
    assert.ok(
      notice.message.content.includes(`subagent_handover -j '{"action":"status","implementation":"impl-1"}'`),
      notice.message.content,
    );
    assert.ok(
      notice.message.content.includes(`subagent_handover -j '{"action":"recover","implementation":"impl-1"}'`),
      notice.message.content,
    );
    assert.doesNotMatch(notice.message.content, /\bcommit\b/i);
    assert.doesNotMatch(notice.message.content, /\bresume\b/i);
  });

  it("the same exit explained by a durable stop changes only the explanation, never the authority", async () => {
    const f = await managedOwner();
    const stopped = await handover(f.supervisor, "stop", { reason: "operator stop" });
    assert.equal(stopped.details?.status, "stop-requested", text(stopped));
    // The supervisor relays the returned instruction with its own `write`;
    // that call and its result are the stop delivery evidence (F1).
    const instruction = stopped.details?.instruction as { tool: string; path: string; content: string };
    const write = { toolName: instruction.tool, toolCallId: "tc-stop", input: { path: instruction.path, content: instruction.content } };
    assert.equal(await f.supervisor.fire("tool_call", write), undefined, "the supervisor's stop write is not fenced");
    await f.supervisor.fire("tool_result", { ...write, content: [{ type: "text", text: "sent" }], isError: false });
    await lifecycle(f.h, f.owner, "aborted");
    const exited = state(f.h);
    assert.equal(exited.owner?.status, "exited");
    assert.equal(ownerDispatch(exited).allowed, false);
    const status = await statusOf(f.supervisor);
    assert.equal(exited.owner?.exitDiagnostics?.expected, true, "durable stop intent explains this exit");
    assert.match(text(status), /expected yes/);
  });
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

/** The `subagent_adopt` token embedded in a commit's returned task call. */
function launchToken(committed: ToolResult): string {
  const taskCall = committed.details?.taskCall as { task?: string } | undefined;
  const token = /subagent_adopt \{"token":"([^"]+)"\}/.exec(taskCall?.task ?? "")?.[1];
  assert.ok(token, `the commit embeds a launch token: ${text(committed)}`);
  return token;
}

/**
 * pi `transferredFixture` for omp: the live worker finishes first (commit
 * requires zero running workers, plan §4.1 A), then prepare, the owner's ready
 * ack, settled telemetry, commit, the supervisor's one launch spawn, and the
 * fresh owner's `subagent_adopt`. Generation 2 is the adopted owner.
 */
async function transferredFixture(): Promise<
  Fixture & { worker: FakeSession; runId: string; prepared: ImplementationState; fresh: FakeSession }
> {
  const f = await ownerWithLiveWorker();
  await lifecycle(f.h, f.worker, "completed");
  const prepared = await prepareHandover(f);
  await acknowledgeReady(f.owner, prepared);
  writeSettledActivity(f.owner);
  const committed = await handover(f.supervisor, "commit");
  assert.equal(committed.details?.status, "committed", text(committed));
  assert.equal(await f.supervisor.fire("before_subagent_spawn", { agent: OWNER_AGENT }), undefined);
  const fresh = await f.h.addSession({ id: "Fresh", kind: "sub", parent: f.supervisor, agentName: OWNER_AGENT });
  const adopted = await fresh.callTool("subagent_adopt", { token: launchToken(committed) });
  assert.equal(adopted.details?.status, "adopted", text(adopted));
  const after = state(f.h);
  assert.equal(after.handover?.phase, "adopted");
  assert.equal(after.owner?.generation, 2);
  assert.equal(after.owner?.sessionFile, fresh.sessionFile);
  return { ...f, prepared, fresh };
}

/** Run `script` in an independent node process with the TypeScript loader. */
function runChild(script: string, args: string[], label: string): Promise<Record<string, unknown>> {
  // Local bound: a hung child fails this test instead of the suite.
  const CHILD_TIMEOUT_MS = 30_000;
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, ["--import", "tsx", script, ...args], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectPromise(new Error(`${label} exceeded ${CHILD_TIMEOUT_MS} ms: ${stderr}`));
    }, CHILD_TIMEOUT_MS);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        rejectPromise(new Error(`${label} exited ${code}: ${stderr}`));
        return;
      }
      try {
        resolvePromise(JSON.parse(stdout));
      } catch {
        rejectPromise(new Error(`${label} produced unreadable output: ${stdout} ${stderr}`));
      }
    });
  });
}

describe("combined scenario 10: racing stops around worker dispatch", () => {
  it("keeps one durable stop, an exact worker inventory, and one disposition per worker while stops race a dispatch", async () => {
    // An adopted implementation: the race below must not disturb the
    // retirement of the previous owner either.
    const f = await transferredFixture();
    const retired = state(f.h);
    const previousOwnersBefore = retired.previousOwners;
    const ownerSessionBefore = retired.owner?.sessionFile;
    const fixtureWorkers = Object.keys(retired.workers).sort();
    assert.equal(fixtureWorkers.length, 1, "the fixture owns exactly one worker");

    // The true concurrent stop-versus-dispatch race is covered at the registry
    // level by tests/core/continuation.test.ts. This combined scenario keeps
    // the lifecycle question: a durable dispatch is recorded first, then two
    // independent stop processes race around it.
    const script = join(f.h.root, "stop-dispatch-race.mjs");
    writeFileSync(
      script,
      [
        'import { pathToFileURL } from "node:url";',
        "const [coordinationPath, coordinationDir, role, label, supervisorSessionId] = process.argv.slice(2);",
        "const coordination = await import(pathToFileURL(coordinationPath).href);",
        "try {",
        "  if (role === 'stop') {",
        "    const result = coordination.requestStop({",
        "      coordinationDir,",
        `      implementationId: '${IMPL}',`,
        "      supervisorSessionId,",
        "      supervisorSessionFile: null,",
        "      isSubagentProcess: false,",
        "      reason: 'race-' + label,",
        "    });",
        "    process.stdout.write(JSON.stringify({ role, label, created: result.created, at: result.state.execution.stop.requestedAt }));",
        "  } else {",
        "    coordination.registerWorker({",
        "      coordinationDir,",
        `      implementationId: '${IMPL}',`,
        "      generation: 2,",
        "      worker: {",
        "        workerId: 'Fresh.RaceA', runId: 'r-race-' + label, runtimeId: 'Fresh.RaceA', name: 'RaceA',",
        "        agent: 'mp-worker', task: 'race', surface: null, sessionFile: coordinationDir + '/Fresh.RaceA.jsonl',",
        "        sessionId: null, activityFile: null, contextStateFile: null, loadout: null, status: 'running',",
        "        ownerGeneration: 2, spawnedByWorkerId: null, interactive: null, cli: null, sentinelFile: null,",
        "        entryCountAtRunStart: null, startedAt: Date.now(), finishedAt: null, lastResultEventId: null,",
        "      },",
        "    });",
        "    process.stdout.write(JSON.stringify({ role, label, ok: true }));",
        "  }",
        "} catch (error) {",
        "  process.stdout.write(JSON.stringify({ role, label, ok: false, code: error.code }));",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    const coordinationPath = join(REPO_ROOT, "src/core/coordination.ts");
    const run = (role: string, label: string) =>
      runChild(script, [coordinationPath, f.h.coordinationDir, role, label, f.supervisor.sessionId], `${role} ${label}`);
    const sentBefore = f.supervisor.sent.length + f.fresh.sent.length + f.owner.sent.length;

    // 1. The pre-fence registration wins the lock on its own.
    const registered = await run("worker", "a");
    assert.equal(registered.ok, true, `the pre-fence registration must be durable: ${JSON.stringify(registered)}`);
    const current = state(f.h);
    assert.deepEqual(Object.keys(current.workers).sort(), [...fixtureWorkers, "Fresh.RaceA"].sort());
    assert.equal(current.workers["Fresh.RaceA"]?.runId, "r-race-a");

    // 2. Two independent stops race for the same durable fence.
    const stops = await Promise.all([run("stop", "s1"), run("stop", "s2")]);
    assert.equal(stops.filter((entry) => entry.created).length, 1, "exactly one racing stop created the durable stop intent");
    const creator = stops.find((entry) => entry.created)!;
    for (const stop of stops) {
      assert.ok(!stop.code, `stop ${String(stop.label)} failed: ${String(stop.code)}`);
      assert.equal(stop.at, creator.at, "every racing stop reports the same original timestamp");
    }
    // A duplicate dispatch of the same workerId after the fence is refused.
    const duplicate = await run("worker", "dup");
    assert.equal(duplicate.ok, false, "the duplicate workerId registration is refused while fenced");
    assert.equal(typeof duplicate.code, "string", `structured refusal expected: ${JSON.stringify(duplicate)}`);
    // The adapter path is fenced too: the adopted owner's spawn is refused.
    const spawnAfterStop = await f.fresh.fire("before_subagent_spawn", { agent: "mp-worker" });
    assert.equal(spawnAfterStop?.block, true, "the owner's dispatch after the race is refused");

    f.supervisor.tick();
    const after = state(f.h);

    // 3. Exact inventory and accounting: every workerId once, one disposition
    // each, the original run never replaced by the duplicate attempt.
    assert.deepEqual(Object.keys(after.workers).sort(), [...fixtureWorkers, "Fresh.RaceA"].sort(), "exact worker set");
    assert.equal(after.workers["Fresh.RaceA"]?.runId, "r-race-a", "the duplicate attempt never replaced the run");
    for (const workerId of Object.keys(after.workers)) {
      assert.equal(
        after.shutdown?.workers.filter((record) => record.workerId === workerId).length,
        1,
        `exactly one disposition for ${workerId}`,
      );
    }
    assert.equal(after.shutdown?.workers.length, Object.keys(after.workers).length, "no disposition for an unregistered worker");
    assert.equal(after.execution.state, "stop_requested", "the registered run keeps the stop unresolved");
    assert.equal(isExecutionFenced(after), true, "the durable fence holds after the race");
    assert.deepEqual(after.previousOwners, previousOwnersBefore, "the race disturbs no retirement record");
    assert.equal(after.owner?.sessionFile, ownerSessionBefore, "ownership is unchanged by the race");
    const retiredCall = await f.owner.fire("tool_call", { toolName: "bash", toolCallId: "tc-retired", input: {} });
    assert.equal(retiredCall?.block, true, "the retired owner stays fenced");
    assert.equal(
      f.supervisor.sent.length + f.fresh.sent.length + f.owner.sent.length,
      sentBefore,
      "the race sends no owner or worker message",
    );
  });
});

describe("combined scenario 11: stop-stale checkpoint after adoption", () => {
  it("rejects a stop-stale checkpoint after adoption and continues nothing", async () => {
    // The generation-tied checkpoint acknowledgement predates the stop below,
    // which is what makes it stale as authorization.
    const f = await transferredFixture();
    const stopped = await handover(f.supervisor, "stop", { reason: "stop after the checkpoint was written" });
    assert.ok(!stopped.details?.error, text(stopped));
    assert.equal((stopped.details?.execution as { state: string }).state, "stopped");
    const before = state(f.h);
    assert.equal(before.handover?.phase, "adopted");

    await reloadSupervisor(f);
    f.supervisor.tick();
    const status = await statusOf(f.supervisor);
    const details = status.details as {
      execution: { state: string };
      phase: string;
      continuation: {
        checkpoint: { state: string; stopRelation: string; stale: boolean };
        approval: { dispatchAuthorized: boolean; requiresFreshAuthorization: boolean };
      };
    };
    const continuation = details.continuation;

    // The checkpoint is preserved evidence, not authority.
    assert.equal(details.execution.state, "stopped");
    assert.equal(details.phase, "adopted");
    assert.equal(continuation.checkpoint.state, "present");
    assert.equal(continuation.checkpoint.stopRelation, "stop-newer");
    assert.equal(continuation.checkpoint.stale, true, "the stop-stale checkpoint is rejected as authorization");
    assert.equal(continuation.approval.dispatchAuthorized, false);
    assert.equal(continuation.approval.requiresFreshAuthorization, true);
    assert.match(text(status), /STALE\/CONFLICTING/);
    assert.match(text(status), /stop intent/i);
    assert.equal(readManifest(f.h).kind, "final");
    const after = state(f.h);
    assert.equal(after.execution.state, "stopped");
    assert.deepEqual(after.workers, before.workers, "no worker is resumed from the stale checkpoint");
    assert.equal(f.supervisor.sent.length, 0, "nothing is continued or relaunched");
    assert.equal(f.fresh.sent.length, 0, "nothing is resumed");
    const freshSpawn = await f.fresh.fire("before_subagent_spawn", { agent: "mp-worker" });
    assert.equal(freshSpawn?.block, true, "the adopted owner cannot dispatch from the stale checkpoint");
    // Pane retirement becomes: the previous owner is retired and fenced.
    assert.equal(after.previousOwners.at(-1)?.sessionFile, f.owner.sessionFile);
    const retiredCall = await f.owner.fire("tool_call", { toolName: "bash", toolCallId: "tc-retired", input: {} });
    assert.equal(retiredCall?.block, true, "the retired owner stays fenced");
  });
});

describe("combined scenario 12: uncertain fresh-owner launch, stop, reload", () => {
  it("reports a crossed commit launch as unresolved and never relaunches or duplicates the owner", async () => {
    // omp commits only with zero running workers (plan §4.1 A), so the worker
    // finishes first; pi kept it live and the stop stayed `stop_requested`.
    const f = await ownerWithLiveWorker();
    await lifecycle(f.h, f.worker, "completed");
    const prepared = await prepareHandover(f);
    await acknowledgeReady(f.owner, prepared);
    writeSettledActivity(f.owner);
    const committed = await handover(f.supervisor, "commit");
    assert.equal(committed.details?.status, "committed", text(committed));

    // The model issues the returned task call: the supervisor's spawn crosses
    // the launch boundary once. No adoption follows, so the outcome is unknown
    // (omp's equivalent of pi's throw-after-send).
    assert.equal(await f.supervisor.fire("before_subagent_spawn", { agent: OWNER_AGENT }), undefined);
    const crossed = state(f.h);
    assert.equal(crossed.owner?.launchState, "sending", "the crossed launch is recorded as in flight");
    const resend = await f.supervisor.fire("before_subagent_spawn", { agent: OWNER_AGENT });
    assert.equal(resend?.block, true, "a second launch is refused");
    assert.match(resend!.reason, /never resent/);
    const recommit = await handover(f.supervisor, "commit");
    assert.equal(recommit.details?.code, "not-ready", "a committed handover is not re-committed");
    assert.equal(recommit.details?.taskCall, undefined, "no second task call is issued");

    // The stop lands on top of the unresolved launch.
    const stopped = await handover(f.supervisor, "stop", { reason: "stop over an uncertain launch" });
    assert.ok(!stopped.details?.error, text(stopped));
    const before = state(f.h);
    const workerIdsBefore = Object.keys(before.workers).sort();

    // Reload, ticks, and a recovery inspection: nothing is relaunched, no
    // second owner or worker appears, and the unresolved launch is reported.
    await reloadSupervisor(f);
    f.supervisor.tick();
    f.supervisor.tick();
    const afterReload = await f.supervisor.fire("before_subagent_spawn", { agent: OWNER_AGENT });
    assert.equal(afterReload?.block, true, "the reloaded supervisor never relaunches");
    const report = await handover(f.supervisor, "recover");
    assert.equal(report.details?.status, "report", text(report));
    assert.match(text(report), /fresh-owner launch is never resent/);

    const after = state(f.h);
    assert.equal(after.owner?.launchState, "sending", "the unknown outcome survives the reload");
    assert.equal(after.owner?.sessionFile, before.owner?.sessionFile, "no second owner replaced the pending one");
    assert.equal(after.owner?.generation, before.owner?.generation, "no duplicate owner generation");
    assert.equal(after.handover?.phase, "committed");
    assert.deepEqual(Object.keys(after.workers).sort(), workerIdsBefore, "no duplicate worker was assigned");
    assert.equal(after.execution.state, "stopped", "the reload never resumes the stopped work");
    assert.equal(after.workers[f.worker.agentId]?.runId, f.runId, "the worker run is unchanged");
    assert.equal(f.supervisor.sent.length, 0, "no notice or resume after the reload");
    assert.equal(f.owner.sent.length, 0);
  });

  it("recovery and status name the unresolved launch state", async () => {
    const f = await managedOwner();
    const prepared = await prepareHandover(f);
    await acknowledgeReady(f.owner, prepared);
    writeSettledActivity(f.owner);
    assert.equal((await handover(f.supervisor, "commit")).details?.status, "committed");
    await f.supervisor.fire("before_subagent_spawn", { agent: OWNER_AGENT });
    const report = await handover(f.supervisor, "recover");
    assert.match(text(report), /launch[^\n]*(sending|uncertain)/i, "recovery reports the unresolved launch");
    const status = await statusOf(f.supervisor);
    assert.match(text(status), /launch[^\n]*(sending|uncertain)/i, "status reports the unresolved launch");
  });
});

describe("combined scenario 13: uncertain question answer, stop, reload", () => {
  it("keeps an uncertain answer unresolved across a stop and reload without re-delivering it", async () => {
    // omp has no ask_question/subagent_message (plan §3), so the question and
    // its uncertain answer are recorded through core, as the owner's runtime
    // would have recorded them.
    const f = await ownerWithLiveWorker();
    const questionId = questionEventId(f.worker.agentId, "combined-answer-question");
    ensureEvent({
      coordinationDir: f.h.coordinationDir,
      implementationId: IMPL,
      expectedGeneration: 1,
      event: {
        id: questionId,
        kind: "question",
        workerId: f.worker.agentId,
        name: "Builder",
        runId: f.runId,
        ownerGeneration: 1,
        payload: { question: "May the combined scenario continue?" },
      },
    });
    assert.equal(state(f.h).events.find((event) => event.id === questionId)?.response?.state, "open");
    markQuestionAnswerUncertain({
      coordinationDir: f.h.coordinationDir,
      implementationId: IMPL,
      generation: 1,
      workerId: f.worker.agentId,
      runId: f.runId,
      reason: "answer send crossed the boundary; possible delivery",
    });
    const uncertainAnswer = state(f.h).events.find((event) => event.id === questionId);
    assert.equal(uncertainAnswer?.state, "uncertain", "the answer is recorded as uncertain");
    assert.match(String(uncertainAnswer?.lastError), /possible delivery/);

    const stopped = await handover(f.supervisor, "stop", { reason: "stop with an uncertain answer" });
    assert.ok(!stopped.details?.error, text(stopped));
    assert.equal((stopped.details?.execution as { state: string }).state, "stop_requested");

    await reloadSupervisor(f);
    await f.owner.fire("session_start", {});
    f.supervisor.tick();
    f.owner.tick();
    f.supervisor.tick();

    const after = state(f.h);
    const preserved = after.events.find((event) => event.id === questionId);
    assert.equal(preserved?.state, "uncertain", "the reload never resolves or replays the answer");
    assert.equal(after.execution.state, "stop_requested", "the unresolved worker keeps the stop open");
    assert.equal(f.owner.sent.length, 0, "the reload re-presents nothing to the owner");
    assert.equal(f.supervisor.sent.length, 0, "the reload re-delivers nothing");
    const status = await statusOf(f.supervisor);
    assert.match(text(status), /1 uncertain/, "status reports the unresolved answer");
    const manifest = readManifest(f.h);
    assert.equal(manifest.kind, "incomplete", "the unresolved worker keeps the accounting incomplete");
    assert.deepEqual(
      manifest.unresolvedWorkerIds.map((entry) => entry.workerId),
      [f.worker.agentId],
    );
    // The stopped owner may relay the stop to its worker exactly once.
    const relay = { toolName: "write", input: { path: `agent://${f.worker.agentId}`, content: "stop" } };
    assert.equal(await f.owner.fire("tool_call", { ...relay, toolCallId: "tc-relay-1" }), undefined);
    const second = await f.owner.fire("tool_call", { ...relay, toolCallId: "tc-relay-2" });
    assert.equal(second?.block, true, "one stop relay per worker run");
  });
});
