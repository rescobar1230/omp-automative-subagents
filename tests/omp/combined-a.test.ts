/**
 * Combined cross-feature scenarios 1–7 (issue #28, slice X1), ported from pi
 * `test/phase3-combined.test.mjs` 159–755 at 747e11b.
 *
 * Each scenario combines two or more durable controls (stop fence, handover
 * prepare/commit/adoption, retired-owner fence, mandate reconciliation,
 * verification ledger, shutdown accounting, reload) and asserts the combined
 * outcome black-box. Scenarios are named `combined scenario N: …` so TAP
 * output names every one of them.
 *
 * Seam (user-confirmed, waves 2–4): the `tests/omp/harness.ts` fake host.
 * Actions are called through `callTool`, hooks through `fire`, worker
 * inventory through `emitLifecycle`, polls through `tick()`, and messages are
 * observed through captured `sent`. Only the initial establishment is built
 * through `src/core`. A supervisor reload is a fresh `session_start` in the
 * same session; a lost owner process is a new module instance (`instance: 2`)
 * on the same session file.
 *
 * omp has no panes, no pane send, and no launch command: pi's `proc.closed`,
 * `proc.steers` and `proc.commands` assertions are replaced by the retired
 * owner's fence, captured `sent` in every session, the actions' `write
 * agent://` instructions, the owner's relay claims, and the launch record.
 * The per-scenario list is in the slice report (`reports/x1.md`).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { setImmediate } from "node:timers/promises";

import { getSubagentActivityFile } from "../../src/core/activity.ts";
import {
  establishImplementation,
  ownerFromInput,
  readImplementation,
  type ImplementationState,
  type ShutdownManifest,
  type WorkerRecord,
} from "../../src/core/coordination.ts";
import { launchPath } from "../../src/omp/actions/commit.ts";
import type { ToolResult } from "../../src/omp/host.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";

const IMPL = "impl-1";
const ORCHESTRATOR = "mp-orchestrator";

// ── Fixtures ────────────────────────────────────────────────────────────────

interface World {
  h: Harness;
  supervisor: FakeSession;
  owner: FakeSession;
  /** Every session of this world, for "nothing was sent anywhere" checks. */
  sessions: FakeSession[];
}

let harnesses: Harness[] = [];
afterEach(() => {
  for (const h of harnesses) h.dispose();
  harnesses = [];
});

/**
 * A managed implementation with a generation-1 owner (invariant 2: runtimeId
 * and surface are the omp agent id; the activity file is the one the owner's
 * own recorder writes, invariant 7).
 */
async function managed(): Promise<World> {
  const h = await createHarness();
  harnesses.push(h);
  const supervisor = await h.addSession({ id: "main", kind: "main" });
  const owner = await h.addSession({ id: "Orch", kind: "sub", parent: supervisor, agentName: ORCHESTRATOR });
  establishImplementation({
    coordinationDir: h.coordinationDir,
    implementationId: IMPL,
    supervisorSessionId: supervisor.sessionId,
    supervisorSessionFile: supervisor.sessionFile,
    owner: ownerFromInput(
      {
        generation: 1,
        name: owner.agentName,
        agent: ORCHESTRATOR,
        runtimeId: owner.agentId,
        surface: owner.agentId,
        sessionFile: owner.sessionFile,
        sessionId: owner.sessionId,
        activityFile: getSubagentActivityFile(dirname(owner.sessionFile), owner.agentId),
        contextStateFile: null,
        task: "Approved brief: build the thing",
        loadout: null,
        ownerIdentity: { agentId: owner.agentId, sessionFile: owner.sessionFile, runtimeId: "rt-owner" },
      },
      Date.now(),
    ),
  });
  return { h, supervisor, owner, sessions: [supervisor, owner] };
}

/** A running worker as B2 records it: a child of the owner whose `started` lifecycle event the owner received. */
async function startWorker(w: World, name = "W", agentName = "mp-worker") {
  const session = await w.h.addSession({ id: `${w.owner.agentId}.${name}`, kind: "sub", parent: w.owner, agentName });
  w.sessions.push(session);
  w.h.emitLifecycle(session, "started");
  await setImmediate();
  const worker = read(w).workers[session.agentId];
  assert.ok(worker, `${name} is registered`);
  assert.equal(worker.status, "running");
  return { session, worker };
}

/** pi `managedOwnerWithWorker`: the owner runs one live worker. */
async function ownerWithLiveWorker() {
  const w = await managed();
  const { session: workerSession, worker } = await startWorker(w);
  return { ...w, workerSession, worker };
}

/** The worker's terminal lifecycle event reaches its direct parent, the owner. */
async function finishWorker(w: World, workerSession: FakeSession): Promise<void> {
  w.h.emitLifecycle(workerSession, "completed");
  await setImmediate();
}

function read(w: Pick<World, "h">): ImplementationState {
  const state = readImplementation(w.h.coordinationDir, IMPL);
  assert.ok(state, "registry exists");
  return state;
}

function readManifest(w: Pick<World, "h">): ShutdownManifest {
  const path = join(w.h.coordinationDir, "implementations", IMPL, "shutdown-manifest.json");
  return JSON.parse(readFileSync(path, "utf8")) as ShutdownManifest;
}

function handover(session: FakeSession, action: string, params: Record<string, unknown> = {}): Promise<ToolResult> {
  return session.callTool("subagent_handover", { action, implementation: IMPL, ...params });
}

function text(result: ToolResult): string {
  return result.content.map((part) => part.text).join("\n");
}

/** Untyped `details` access; each test asserts `status` or `code` before relying on a field. */
type Loose = any;
function details(result: ToolResult): Loose {
  return result.details ?? {};
}

async function statusOf(session: FakeSession, params: Record<string, unknown> = {}) {
  const status = await handover(session, "status", params);
  assert.ok(!status.isError, text(status));
  return status;
}

function sentCount(w: World): number {
  return w.sessions.reduce((total, session) => total + session.sent.length, 0);
}

let toolCallSeq = 0;
function toolCall(session: FakeSession, toolName: string, input: Record<string, unknown>, toolCallId?: string) {
  toolCallSeq += 1;
  return session.fire("tool_call", { toolName, toolCallId: toolCallId ?? `tc-${toolCallSeq}`, input });
}

/**
 * The owner relays the stop to a worker: `write agent://<worker>` through the
 * fence (one claim per run), then, when `complete`, the same call's
 * `tool_result`, which records the outcome.
 */
async function relayStop(owner: FakeSession, workerId: string, complete = true) {
  toolCallSeq += 1;
  const toolCallId = `relay-${toolCallSeq}`;
  const input = { path: `agent://${workerId}`, content: "STOP REQUESTED: stop and preserve your work." };
  const decision = await owner.fire("tool_call", { toolName: "write", toolCallId, input });
  if (!decision && complete) {
    await owner.fire("tool_result", { toolName: "write", toolCallId, input, content: [{ type: "text", text: "sent" }], isError: false });
  }
  return decision;
}

/** Supervisor reload: a fresh `session_start` in the same session (user-confirmed seam). */
async function reloadSupervisor(w: World): Promise<void> {
  await w.supervisor.fire("session_start", {});
}

function launchBytes(w: World): string | null {
  const path = launchPath(w.h.coordinationDir, IMPL);
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

function tokenOf(result: ToolResult): string {
  const task = String(details(result).taskCall?.task ?? "");
  const token = /subagent_adopt \{"token":"([^"]+)"\}/.exec(task)?.[1];
  assert.ok(token, `the commit carries the launch token: ${text(result)}`);
  return token;
}

/**
 * pi `transferredFixture`, driven through the actions: prepare, the owner's
 * `subagent_ready`, owner quiescence (`agent_end` after the ack), commit, and
 * the supervisor's launch crossing its spawn gate. `adopted` then starts the
 * fresh owner and adopts with the token.
 *
 * Deliberate omp difference (plan §4.1 A): commit requires zero running
 * workers, because a worker's completion reaches only the session that spawned
 * it. pi retained a live worker across the transfer; here the worker finishes
 * before the commit, and the fixture checks that the commit waited for it.
 */
async function transferred(stage: "committed" | "adopted") {
  const w = await ownerWithLiveWorker();
  const prepared = await handover(w.supervisor, "prepare", { reason: "fresh context" });
  assert.equal(details(prepared).status, "prepared", text(prepared));
  const handoverId: string = details(prepared).handoverId;
  const ready = await w.owner.callTool("subagent_ready", {
    handover_id: handoverId,
    generation: 1,
    checkpoint: "# Checkpoint\n\n- stage: test\n- pending: finish",
  });
  assert.equal(details(ready).status, "acknowledged", text(ready));
  await w.owner.fire("agent_end", {});

  const waiting = await handover(w.supervisor, "commit");
  assert.equal(details(waiting).code, "not-ready", "a running worker keeps the transfer from committing");
  await finishWorker(w, w.workerSession);
  assert.equal(read(w).workers[w.worker.workerId]?.status, "finished");

  const committed = await handover(w.supervisor, "commit");
  assert.equal(details(committed).status, "committed", text(committed));
  const token = tokenOf(committed);
  assert.equal(await w.supervisor.fire("before_subagent_spawn", { agent: ORCHESTRATOR }), undefined, "the launch crosses once");
  assert.equal(read(w).owner?.launchState, "sending");
  const committedState = read(w);
  assert.equal(committedState.handover?.phase, "committed");
  if (stage === "committed") return { ...w, handoverId, token, committedState, fresh: null };

  const fresh = await w.h.addSession({ id: "Fresh", kind: "sub", parent: w.supervisor, agentName: ORCHESTRATOR });
  w.sessions.push(fresh);
  const adopted = await fresh.callTool("subagent_adopt", { token });
  assert.equal(details(adopted).status, "adopted", text(adopted));
  const state = read(w);
  assert.equal(state.handover?.phase, "adopted");
  assert.equal(state.owner?.status, "active");
  assert.equal(state.owner?.generation, 2);
  assert.equal(state.owner?.sessionFile, fresh.sessionFile);
  return { ...w, handoverId, token, committedState, fresh };
}

/** The retired generation-1 owner gets no authority back: every mutating or dispatch tool is fenced as stale. */
async function assertRetiredOwnerFenced(w: World, workerId: string): Promise<void> {
  for (const [tool, input] of [
    ["task", { agent: "mp-worker" }],
    ["write", { path: `agent://${workerId}`, content: "resume" }],
    ["bash", { command: "echo" }],
  ] as const) {
    const blocked = await toolCall(w.owner, tool, input);
    assert.equal(blocked?.block, true, `${tool} is fenced for the retired owner`);
    assert.match(blocked!.reason, /generation \(1\) is no longer the owner/);
  }
  assert.equal((await w.owner.fire("before_subagent_spawn", { agent: "mp-worker" }))?.block, true);
}

// ── Scenarios ───────────────────────────────────────────────────────────────

describe("combined scenario 1: adoption, durable stop, supervisor reload", () => {
  it("keeps the retired owner fenced and unwoken while stopped, leaves stop accounting intact, and continues nothing", async () => {
    const w = await transferred("adopted");
    const fresh = w.fresh!;
    assert.notEqual(fresh.sessionFile, w.owner.sessionFile, "the replacement is its own session");
    assert.equal(read(w).previousOwners.at(-1)?.sessionFile, w.owner.sessionFile, "the outgoing owner is retired");
    const ownerSentBefore = w.owner.sent.length;
    const launchBefore = launchBytes(w);

    // 1. Durable stop of the adopted implementation: every worker has terminal evidence.
    const stopped = await handover(w.supervisor, "stop", { reason: "combined tracer stop" });
    assert.ok(!stopped.isError, text(stopped));
    assert.equal(details(stopped).status, "stop-requested");
    assert.equal(details(stopped).execution.state, "stopped", "every worker has terminal evidence");
    assert.equal(details(stopped).instruction.path, "agent://Fresh", "the stop addresses the adopted owner only");
    assert.deepEqual(details(stopped).workersToStop, [], "no running worker is messaged");

    const before = read(w);
    const manifestBefore = readManifest(w);
    assert.equal(manifestBefore.kind, "final", "the stop is fully accounted");
    const sentBefore = sentCount(w);

    // 2. Supervisor reload, then the supervisor's polls.
    await reloadSupervisor(w);
    w.supervisor.tick();
    await assertRetiredOwnerFenced(w, w.worker.workerId);
    assert.equal(w.owner.sent.length, ownerSentBefore, "the retired owner gets no wake");

    // 3. Stop authority and worker accounting are untouched by the reload.
    const reloaded = read(w);
    assert.equal(reloaded.execution.state, "stopped");
    assert.deepEqual(reloaded.execution, before.execution, "no stop provenance, shutdown evidence, or restart history changes");
    assert.deepEqual(reloaded.shutdown, before.shutdown, "worker accounting is unchanged");
    assert.deepEqual(reloaded.workers, before.workers, "no worker is restarted or re-run");
    assert.equal(reloaded.revision, before.revision, "the reload and the tick write nothing");
    const manifestAfter = readManifest(w);
    assert.equal(manifestAfter.kind, "final");
    assert.deepEqual(manifestAfter.workerDispositions, manifestBefore.workerDispositions);
    assert.deepEqual(manifestAfter.unresolvedWorkerIds, []);
    assert.equal(manifestAfter.derivedFrom.registryRevision, before.revision);

    // 4. Status while stopped keeps the stop and the handover apart.
    const status = await statusOf(w.supervisor);
    assert.equal(details(status).execution.state, "stopped");
    assert.equal(details(status).phase, "adopted");
    assert.match(text(status), /^Execution: stopped /m);
    assert.match(text(status), /Worker accounting: final \(all workers terminal\)/);

    // 5. A second tick continues nothing: no launch, no message, no write.
    w.supervisor.tick();
    assert.equal(read(w).revision, before.revision, "the repeat tick changes no accounting");
    assert.equal(launchBytes(w), launchBefore, "no launch, restart, or resume while stopped");
    assert.equal(sentCount(w), sentBefore, "no steer or dispatch while stopped");
    const freshTask = await toolCall(fresh, "task", { agent: "mp-worker" });
    assert.equal(freshTask?.block, true, "the adopted owner is fenced by the stop");
    assert.match(freshTask!.reason, /durable stop intent/);
  });
});

describe("combined scenario 2: stop during commit, before adoption", () => {
  it("fences adoption and continuation when a stop lands after the commit launched but before adoption", async () => {
    const w = await transferred("committed");
    const launchBefore = launchBytes(w);
    assert.ok(launchBefore, "the commit wrote the launch record");
    const sentBefore = sentCount(w);

    const stopped = await handover(w.supervisor, "stop", { reason: "stop between commit and adoption" });
    assert.ok(!stopped.isError, text(stopped));
    assert.equal(details(stopped).status, "stop-requested");
    const afterStop = read(w);
    assert.equal(afterStop.handover?.phase, "committed", "the stop never commits or rolls back the transfer");
    // omp: the worker finished before the commit (zero running workers, §4.1 A),
    // so accounting is final; pi's retained worker kept it `stop_requested`.
    assert.equal(afterStop.execution.state, "stopped");
    assert.equal(afterStop.shutdown?.workers.length, 1, "every worker in the inventory has a disposition");
    assert.equal(afterStop.shutdown?.workers[0]?.workerId, w.worker.workerId, "the disposition names the worker run");
    assert.equal(launchBytes(w), launchBefore, "the stop cancels nothing and re-mints no launch");
    assert.equal(sentCount(w), sentBefore, "the stop sends nothing itself");

    // Ticks, a reload, and a second spawn of the agent resend no launch while fenced.
    w.supervisor.tick();
    await reloadSupervisor(w);
    w.supervisor.tick();
    const resend = await w.supervisor.fire("before_subagent_spawn", { agent: ORCHESTRATOR });
    assert.equal(resend?.block, true, "no launch is resent while fenced");
    assert.equal(launchBytes(w), launchBefore);
    assert.equal(read(w).owner?.launchState, "sending", "the crossed launch is not replayed or rewritten");

    // The committed generation may attach technically, but adoption grants no
    // dispatch authority and no restart.
    const fresh = await w.h.addSession({ id: "Fresh", kind: "sub", parent: w.supervisor, agentName: ORCHESTRATOR });
    w.sessions.push(fresh);
    const adopted = await fresh.callTool("subagent_adopt", { token: w.token });
    assert.equal(details(adopted).status, "adopted", text(adopted));
    assert.match(text(adopted), /Durable stop intent is recorded/);
    const state = read(w);
    assert.equal(state.handover?.phase, "adopted");
    assert.equal(state.execution.state, "stopped");
    assert.deepEqual(state.execution.history, [], "adoption is never a restart authorization");
    assert.deepEqual(Object.keys(state.workers), [w.worker.workerId], "no duplicate assignment on adoption");

    // The refusal is specific: the durable stop fence names what remains available.
    const blocked = await toolCall(fresh, "task", { agent: "mp-worker", task: "fenced dispatch" });
    assert.equal(blocked?.block, true);
    assert.match(blocked!.reason, /durable stop intent .*No new dispatch/i);
    const blockedSpawn = await fresh.fire("before_subagent_spawn", { agent: "mp-worker" });
    assert.equal(blockedSpawn?.block, true, "the refused dispatch launches nothing");
    assert.deepEqual(Object.keys(read(w).workers), [w.worker.workerId]);

    // The transfer adopted with no structured mandate: that refusal reason is reported on its own.
    const mandateView = details(await statusOf(w.supervisor)).continuation.mandate;
    assert.equal(mandateView.baseline, null, "no mandate baseline was ever recorded");
    assert.equal(mandateView.gate.status, "missing");
    assert.equal(mandateView.gate.dispatchAllowed, false);
    assert.match(mandateView.gate.reasons.join(" "), /No structured mandate baseline/i);

    // The predecessor is retired and fenced; a reload and tick send and launch nothing.
    const sentAfterAdopt = sentCount(w);
    await reloadSupervisor(w);
    w.supervisor.tick();
    await assertRetiredOwnerFenced(w, w.worker.workerId);
    assert.equal(typeof JSON.parse(launchBytes(w)!).usedAt, "number", "the token was burned by the one adoption");
    assert.equal(sentCount(w), sentAfterAdopt, "no launch, restart, resume, steer, or dispatch");
    assert.equal(read(w).execution.state, "stopped");
  });
});

describe("combined scenario 3: urgent worker pressure, automatic 127k prepare, stop", () => {
  it("keeps one urgent warning and one prepared transfer when a stop interrupts an automatic 127k handover", async () => {
    const w = await managed();
    const { session: workerSession, worker } = await startWorker(w, "worker-under-pressure");
    assert.equal(worker.agent, "mp-worker", "the urgent threshold follows the configured agent role");
    const urgentWarnings = () =>
      w.owner.sent.filter(
        (entry) =>
          entry.message.customType === "subagent_context_warning" &&
          (entry.message.details as { level?: string } | undefined)?.level === "urgent",
      );
    const checkpointRequests = () => w.owner.sent.filter((entry) => entry.message.customType === "subagent_handover_request");
    const automaticNotices = () =>
      w.supervisor.sent.filter(
        (entry) => entry.message.customType === "subagent_handover" && /automatic managed handover/i.test(String(entry.message.content)),
      );

    // 1. The running worker crosses the absolute urgent context threshold (512k for a specialist).
    workerSession.setContextUsage({ tokens: 512_000, contextWindow: 1_000_000, percent: 51.2 });
    await workerSession.fire("turn_end", {});
    w.owner.tick();
    assert.equal(urgentWarnings().length, 1, "exactly one urgent warning before the transfer starts");
    assert.deepEqual(urgentWarnings()[0]?.options, { deliverAs: "aside", triggerTurn: true });

    // 2. The owner crosses the 127k auto-handover threshold: one prepare.
    w.owner.setContextUsage({ tokens: 127_000, contextWindow: 200_000, percent: 63.5 });
    await w.owner.fire("turn_end", {});
    let current = read(w);
    assert.equal(current.handover?.phase, "prepared", "the automatic handover prepared exactly at the threshold");
    assert.equal(current.contextHandover?.tokens, 127_000);
    assert.equal(checkpointRequests().length, 1);
    w.supervisor.tick();

    // 3. The owner acknowledges and settles: the running worker and the stop
    // now stand between this transfer and an automatic commit.
    const ready = await w.owner.callTool("subagent_ready", {
      handover_id: current.handover!.id,
      generation: 1,
      checkpoint: "# Checkpoint\n\n- stage: test",
    });
    assert.equal(details(ready).status, "acknowledged", text(ready));
    await w.owner.fire("agent_end", {});
    assert.ok(read(w).handover?.readyAck, "the checkpoint is acknowledged before the stop");
    const automaticBefore = automaticNotices().length;
    assert.ok(automaticBefore >= 1, "the supervisor explained the automatic preparation");

    const stopped = await handover(w.supervisor, "stop", { reason: "operator stop during the automatic transfer" });
    assert.ok(!stopped.isError, text(stopped));
    assert.equal(details(stopped).execution.state, "stop_requested", "the running worker stays unresolved");
    assert.match(details(stopped).instruction.content, /STOP REQUESTED/);
    assert.deepEqual(details(stopped).workersToStop, [`agent://${worker.workerId}`], "one fixed shutdown relay for the worker");
    assert.equal(await relayStop(w.owner, worker.workerId), undefined, "the owner relays the stop once");
    assert.equal(read(w).shutdown?.workers[0]?.delivery?.state, "delivered");
    const second = await relayStop(w.owner, worker.workerId);
    assert.equal(second?.block, true, "a second relay to the same run is refused");

    // The worker finishes: commit is no longer blocked by a running worker, only by the stop.
    await finishWorker(w, workerSession);
    assert.equal(read(w).execution.state, "stopped");
    const sentAfterStop = sentCount(w);

    // 4. Ticks and a supervisor reload must not auto-commit, resend, or repeat the warning.
    w.supervisor.tick();
    w.supervisor.tick();
    w.owner.tick();
    await reloadSupervisor(w);
    w.supervisor.tick();
    w.supervisor.tick();
    await w.owner.fire("turn_end", {});

    const after = read(w);
    assert.equal(after.handover?.phase, "prepared", "the stop prevents the automatic commit");
    assert.equal(after.execution.state, "stopped");
    assert.equal(launchBytes(w), null, "no fresh owner was launched");
    assert.equal(sentCount(w), sentAfterStop, "no prepare, stop, commit, or warning message is repeated");
    assert.equal(checkpointRequests().length, 1, "one checkpoint request for the whole run");
    assert.equal(urgentWarnings().length, 1, "the urgent warning stays single across stop, ticks, and reload");
    assert.equal(automaticNotices().length, automaticBefore, "no second automatic-handover explanation after the stop");
  });
});

/** pi `mandatePacket`, in the tool's snake_case shape. */
function mandatePacket(worker: WorkerRecord | null = null, overrides: Record<string, unknown> = {}) {
  return {
    brief_ref: "brief.md#approved-scope",
    frontier_ref: "frontier/ticket-5",
    frontier_contract_ids: ["contract-core"],
    contracts: [{ id: "contract-core", revision: "r1" }],
    decisions: ["decision-use-existing-lifecycle-seam"],
    unresolved_choices: [],
    integrated: ["candidate-integrated-1"],
    candidates: ["candidate-next-1"],
    worker_assignments: worker ? [{ worker_id: worker.workerId, assignment: `continue bounded work: ${worker.task}` }] : [],
    next_actions: ["complete the approved frontier"],
    exclusions: ["no push, main merge, or unrelated ticket work"],
    ...overrides,
  };
}

async function recordMandate(supervisor: FakeSession, packet: Record<string, unknown>) {
  const result = await handover(supervisor, "mandate", { mandate: packet });
  assert.equal(details(result).status, "mandate-recorded", text(result));
  return details(result);
}

describe("combined scenario 4: contradictory mandate, stop, restart", () => {
  it("keeps dispatch unauthorized and refuses restart until a renewed baseline assigns the unresolved run", async () => {
    const w = await ownerWithLiveWorker();
    const { worker } = w;

    // 1. A contradictory packet: baseline recorded, gate closed, dispatch fenced.
    const contradictory = await recordMandate(
      w.supervisor,
      mandatePacket(worker, {
        brief_ref: "",
        frontier_contract_ids: ["contract-a", "contract-missing"],
        contracts: [
          { id: "contract-a", revision: "r1" },
          { id: "contract-a", revision: "r2" },
        ],
        decisions: ["choice-x"],
        unresolved_choices: ["choice-x"],
        worker_assignments: [
          { worker_id: worker.workerId, assignment: "first assignment" },
          { worker_id: worker.workerId, assignment: "duplicate assignment" },
        ],
      }),
    );
    assert.ok(contradictory.conflicts.length > 0, "the contradiction is explained, not hidden");
    const gate = details(await statusOf(w.supervisor)).continuation.mandate.gate;
    assert.equal(gate.dispatchAllowed, false, "the contradicted mandate fences dispatch before any tool call");

    const blocked = await w.owner.fire("before_subagent_spawn", { agent: "mp-worker" });
    assert.equal(blocked?.block, true, "dispatch stays unauthorized while the mandate is contradicted");
    assert.match(blocked!.reason, /mandate|contradictory|contract/i);
    assert.equal((await toolCall(w.owner, "task", { agent: "mp-worker" }))?.block, true);
    assert.deepEqual(Object.keys(read(w).workers), [worker.workerId], "the refusal launched nothing");

    // 2. Stop: the unresolved run is recorded and the stop decides restart.
    const stopped = await handover(w.supervisor, "stop", { reason: "stop under a contradicted mandate" });
    assert.ok(!stopped.isError, text(stopped));
    const afterStop = read(w);
    assert.equal(afterStop.execution.state, "stop_requested", "the live run keeps the stop incomplete");
    assert.equal(afterStop.execution.stop?.mandateRevisionAtStop, 1);
    assert.deepEqual(details(stopped).workersToStop, [`agent://${worker.workerId}`], "one shutdown relay for the worker");

    // 3. Restart citing the pre-stop revision is refused outright.
    const staleRestart = await handover(w.supervisor, "restart", {
      expected_mandate_revision: 1,
      expected_mandate_digest: contradictory.baseline.digest,
      reason: "restart from the pre-stop baseline",
    });
    assert.equal(staleRestart.isError, true, "a pre-stop baseline can never restart the implementation");
    assert.equal(read(w).revision, afterStop.revision, "the refused restart wrote nothing");

    // 4. A renewed baseline that does not assign the unresolved run is refused.
    const unassigned = await recordMandate(
      w.supervisor,
      mandatePacket(null, {
        decisions: ["decision-use-existing-lifecycle-seam", "decision-renew-after-stop"],
        next_actions: ["complete the approved frontier after restart"],
      }),
    );
    assert.equal(unassigned.baseline.revision, 2);
    const beforeRefusal = read(w);
    const refused = await handover(w.supervisor, "restart", {
      expected_mandate_revision: 2,
      expected_mandate_digest: unassigned.baseline.digest,
      reason: "renewal without the unresolved assignment",
    });
    assert.equal(refused.isError, true, "restart is refused while an unresolved run is unassigned");
    assert.ok(text(refused).includes(worker.workerId), "the refusal names the unresolved worker");
    assert.equal(read(w).revision, beforeRefusal.revision, "the refusal mutates nothing");
    assert.deepEqual(read(w).execution, beforeRefusal.execution);

    // 5. A renewed baseline that assigns the exact run authorizes the restart —
    // and still sends nothing and resumes no worker.
    const assigned = await recordMandate(
      w.supervisor,
      mandatePacket(worker, {
        // The repair records the decision for the choice the contradicted packet carried forward.
        decisions: ["decision-use-existing-lifecycle-seam", "decision-renew-after-stop", "choice-x"],
        next_actions: ["continue the assigned bounded work after restart"],
      }),
    );
    assert.equal(assigned.baseline.revision, 3);
    const sentBefore = sentCount(w);
    const restarted = await handover(w.supervisor, "restart", {
      expected_mandate_revision: 3,
      expected_mandate_digest: assigned.baseline.digest,
      reason: "renewed and assigned",
    });
    assert.ok(!restarted.isError, text(restarted));
    assert.equal(details(restarted).status, "restarted");
    const afterRestart = read(w);
    assert.equal(afterRestart.execution.state, "running");
    assert.equal(afterRestart.execution.history.length, 1, "the restart authorization is archived");
    assert.equal(sentCount(w), sentBefore, "restart sends no message itself");
    assert.equal(details(restarted).instruction.path, "agent://Orch", "the one effect is the owner instruction");
    assert.doesNotMatch(details(restarted).instruction.content, new RegExp(`agent://${worker.workerId}`), "no worker is re-messaged");
    assert.deepEqual(Object.keys(afterRestart.workers), [worker.workerId], "the restart neither duplicates nor re-runs the worker");
    assert.deepEqual(afterRestart.workers[worker.workerId], afterStop.workers[worker.workerId], "the same run, not resumed");

    // Dispatch is still gated until the exact owner reconciles the renewal.
    const status = details(await statusOf(w.supervisor));
    assert.equal(status.execution.state, "running");
    assert.equal(status.continuation.mandate.gate.dispatchAllowed, false, "restart grants no scope");
    assert.equal(status.continuation.approval.dispatchAuthorized, false);
    assert.equal((await w.owner.fire("before_subagent_spawn", { agent: "mp-worker" }))?.block, true);
    const reconciled = await handover(w.owner, "reconcile", {
      expected_revision: assigned.baseline.revision,
      expected_digest: assigned.baseline.digest,
    });
    assert.equal(details(reconciled).status, "reconciled", text(reconciled));
    assert.equal(details(reconciled).continuation.mandate.gate.status, "reconciled");
    assert.equal(details(reconciled).continuation.approval.dispatchAuthorized, true);
    assert.equal(await w.owner.fire("before_subagent_spawn", { agent: "mp-worker" }), undefined, "the reconciled owner may dispatch");
  });
});

/** pi `initCandidateWorktree` plus `dirty`: a one-commit git worktree with an uncommitted edit. */
function dirtyCandidateWorktree(root: string) {
  const worktree = join(root, "candidate-worktree");
  mkdirSync(worktree, { recursive: true });
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
  const git = (...args: string[]) => spawnSync("git", ["-C", worktree, ...args], { encoding: "utf8", env });
  assert.equal(git("init", "-q", "-b", "main").status, 0);
  assert.equal(git("config", "user.email", "test@example.com").status, 0);
  assert.equal(git("config", "user.name", "Test").status, 0);
  writeFileSync(join(worktree, "src.txt"), "one\n");
  assert.equal(git("add", ".").status, 0);
  assert.equal(git("commit", "-q", "-m", "candidate").status, 0);
  writeFileSync(join(worktree, "src.txt"), "two-dirty\n");
  return { worktree, head: () => git("rev-parse", "HEAD").stdout.trim() };
}

describe("combined scenario 5: post-review edit, stop, reload", () => {
  it("reads post-review evidence as stale after a stop and reload without claiming acceptance", async () => {
    const w = await managed();
    const { worktree, head } = dirtyCandidateWorktree(w.h.root);
    const headBefore = head();

    const pinned = await statusOf(w.supervisor, { worktree });
    const identity: string = details(pinned).continuation.verification.currentCandidate.identity;
    assert.match(identity, /^sha256:[0-9a-f]{64}$/);

    const recorded = await handover(w.supervisor, "record", {
      kind: "check",
      contract_ref: "rescobar1230/pi-automative-subagents#11",
      contract_revision: "20bb2d4",
      check_command: "node --test test/phase3-combined.test.mjs",
      classification: "behavioral-pass",
      result: "passed",
      behavioral_claim: "combined scenarios stay bound to the exact candidate",
      evidence_ref: "docs/verification/issue-11.md",
      totals: { tests: 11, passed: 11, failed: 0 },
      candidate_identity: identity,
      worktree,
    });
    assert.ok(!recorded.isError, text(recorded));
    assert.equal(details(recorded).record.candidate.exact, true);
    assert.equal(details(recorded).verification.acceptance.established, false);
    assert.equal(head(), headBefore, "recording evidence never manufactures a commit");

    // The review's own repair: a post-review edit makes the record history.
    writeFileSync(join(worktree, "post-review-fix.txt"), "repair\n");

    // Stop with the stale-but-recorded evidence present: the stop must not claim acceptance either.
    const stopped = await handover(w.supervisor, "stop", { reason: "stop after the review-stage repair" });
    assert.ok(!stopped.isError, text(stopped));
    assert.equal(details(stopped).execution.state, "stopped");
    assert.doesNotMatch(text(stopped), /acceptance established/i);
    const sentBefore = sentCount(w);

    // Reload: the ledger still reads stale, the record stays inspectable, and nothing establishes acceptance.
    await reloadSupervisor(w);
    w.supervisor.tick();
    const status = await statusOf(w.supervisor);
    const view = details(status).continuation.verification;
    assert.equal(details(status).execution.state, "stopped", "the reload keeps the durable stop");
    assert.equal(view.records.length, 1, "the earlier record remains inspectable");
    assert.equal(view.records[0].candidate.identity, identity);
    assert.equal(view.records[0].status, "stale");
    assert.equal(view.checks.status, "stale");
    assert.equal(view.checks.passing, null, "a stale check never reads as passing");
    assert.equal(view.acceptance.established, false, "no acceptance is inferred from stale evidence");
    assert.notEqual(view.currentCandidate.identity, identity, "the post-review edit is a different candidate");
    assert.equal(details(status).continuation.milestones.accepted.established, false);
    assert.match(text(status), /Checks stale/);
    assert.match(text(status), /acceptance not established/);
    assert.doesNotMatch(text(status), /acceptance established/i);
    assert.equal(sentCount(w), sentBefore, "the reload sends nothing");
    assert.equal(launchBytes(w), null, "the reload launches nothing");
  });
});

describe("combined scenario 6: late worker result after stop, then reload", () => {
  it("completes stop accounting from one late result and keeps the final manifest after a reload", async () => {
    const w = await ownerWithLiveWorker();
    const { worker, workerSession } = w;
    const resultEvents = () =>
      read(w).events.filter((event) => event.kind === "result" && event.workerId === worker.workerId);

    const stopped = await handover(w.supervisor, "stop", { reason: "stop before the late result" });
    assert.equal(details(stopped).status, "stop-requested", text(stopped));
    assert.deepEqual(details(stopped).workersToStop, [`agent://${worker.workerId}`]);
    assert.equal(await relayStop(w.owner, worker.workerId), undefined, "the owner relays the stop once");
    assert.equal(readManifest(w).kind, "incomplete");

    // The late terminal result arrives while the stop fence is up.
    await finishWorker(w, workerSession);
    const accounted = read(w);
    assert.equal(accounted.execution.state, "stopped", "late terminal evidence completes the accounting");
    assert.equal(resultEvents().length, 1, "one result event is the single terminal evidence");
    assert.equal(resultEvents()[0]?.state, "pending", "the fenced stop delivers no new work to the owner");
    assert.equal(accounted.workers[worker.workerId]?.status, "finished");
    assert.equal(readManifest(w).kind, "final");
    const relayAfterResult = await relayStop(w.owner, worker.workerId);
    assert.equal(relayAfterResult?.block, true, "the late result never opens a new shutdown send");
    const sentBefore = sentCount(w);
    const ownerSentBefore = w.owner.sent.length;

    // Reload, then ticks; a repeated terminal event is the same evidence.
    await reloadSupervisor(w);
    w.supervisor.tick();
    w.supervisor.tick();
    w.owner.tick();
    await finishWorker(w, workerSession);
    const after = read(w);
    assert.equal(after.execution.state, "stopped", "the reload never reopens the stop");
    assert.equal(resultEvents().length, 1, "the reload does not duplicate the terminal evidence");
    assert.equal(resultEvents()[0]?.state, "pending", "the result stays pending while the stop fences delivery");
    const manifest = readManifest(w);
    assert.equal(manifest.kind, "final", "the final manifest is not regressed to incomplete");
    assert.deepEqual(manifest.unresolvedWorkerIds, []);
    assert.equal(manifest.derivedFrom.registryRevision, after.revision, "the projection is current");
    assert.equal(sentCount(w), sentBefore, "no worker or owner message is replayed after reload");
    assert.equal(w.owner.sent.length, ownerSentBefore, "the reload re-presents nothing to the owner");
    assert.equal(launchBytes(w), null, "no launch or resume after reload");
    const repeat = await handover(w.supervisor, "stop", { reason: "repeat after reload" });
    assert.equal(details(repeat).status, "stop-preserved");
    assert.equal(details(repeat).instruction, null, "the original send stays one-shot");

    // A restart lifts the fence: the result omp already delivered natively is
    // marked delivered, so status stops counting it as pending.
    const renewed = await recordMandate(w.supervisor, mandatePacket());
    const restarted = await handover(w.supervisor, "restart", {
      expected_mandate_revision: renewed.baseline.revision,
      expected_mandate_digest: renewed.baseline.digest,
      reason: "renewed after the late result",
    });
    assert.equal(details(restarted).status, "restarted", text(restarted));
    assert.equal(resultEvents()[0]?.state, "delivered", "the restart drains the fenced result");
    assert.equal(resultEvents()[0]?.lastDeliveredGeneration, 1);
    assert.equal(details(await statusOf(w.supervisor)).events.pending, 0, "status no longer counts it as pending");
    assert.equal(w.owner.sent.length, ownerSentBefore, "the drain re-injects nothing into the owner");
  });
});

describe("combined scenario 7: uncertain delivery, stop, reload", () => {
  it("never replays or re-presents an unresolved worker shutdown send across a stop and reload", async () => {
    const w = await ownerWithLiveWorker();
    const { worker } = w;

    const stopped = await handover(w.supervisor, "stop", { reason: "uncertain shutdown sends" });
    assert.ok(!stopped.isError, text(stopped));
    assert.equal(details(stopped).instruction.path, "agent://Orch", "one owner instruction");

    // The owner's relay crosses the claim boundary and its process is lost
    // before the `tool_result`: the claim is durable, its outcome unknown.
    assert.equal(await relayStop(w.owner, worker.workerId, false), undefined, "the relay crossed the fence once");
    let current = read(w);
    assert.equal(current.execution.state, "stop_requested");
    assert.equal(current.shutdown?.workers[0]?.workerId, worker.workerId);
    assert.equal(current.shutdown?.workers[0]?.delivery?.state, "sending", "the worker send outcome is unknown");
    assert.equal(current.shutdown?.workers[0]?.terminal, null);
    assert.equal(readManifest(w).kind, "incomplete");
    const stopRequestedAt = current.execution.stop?.requestedAt;

    // Owner process loss: the same session restarts on a new module instance,
    // so the in-memory claim is gone; supervisor reload and ticks follow.
    const revived = await w.h.addSession({ id: "Orch", kind: "sub", parent: w.supervisor, agentName: ORCHESTRATOR, instance: 2 });
    assert.equal(revived.sessionFile, w.owner.sessionFile);
    w.sessions.push(revived);
    await revived.fire("tool_result", {
      toolName: "write",
      toolCallId: "relay-lost",
      input: { path: `agent://${worker.workerId}`, content: "STOP REQUESTED" },
      content: [{ type: "text", text: "sent" }],
      isError: false,
    });
    await reloadSupervisor(w);
    w.supervisor.tick();
    w.supervisor.tick();
    const sentBefore = sentCount(w);

    current = read(w);
    assert.equal(current.execution.state, "stop_requested", "unresolved evidence keeps the stop open");
    assert.equal(current.shutdown?.workers[0]?.delivery?.state, "sending", "the unknown claim is never rewritten");
    for (const session of [w.owner, revived]) {
      const replay = await relayStop(session, worker.workerId);
      assert.equal(replay?.block, true, `${session.instance}: no worker shutdown replay after reload`);
      assert.match(replay!.reason, /already claimed/);
    }
    assert.equal(read(w).shutdown?.workers[0]?.delivery?.state, "sending");

    const status = await statusOf(w.supervisor);
    assert.equal(details(status).execution.state, "stop_requested");
    assert.equal(details(status).execution.shutdownAccounting.kind, "incomplete");
    assert.match(text(status), /Worker accounting: incomplete/);
    assert.equal(readManifest(w).kind, "incomplete");
    assert.equal(sentCount(w), sentBefore, "nothing is re-presented to the owner or anyone else");

    // A repeated stop after the reload keeps the unknown outcome as evidence:
    // an unknown send is never retried, cleared, or reconciled by replay.
    const repeat = await handover(w.supervisor, "stop", { reason: "repeat after reload" });
    assert.equal(details(repeat).status, "stop-preserved");
    assert.equal(details(repeat).instruction, null, "the repeat sends no owner message");
    assert.deepEqual(details(repeat).workersToStop, [], "the repeat names no worker to message");
    const afterRepeat = read(w);
    assert.equal(afterRepeat.shutdown?.workers[0]?.delivery?.state, "sending", "the unknown outcome is preserved");
    assert.equal(afterRepeat.execution.stop?.requestedAt, stopRequestedAt);
    assert.equal(sentCount(w), sentBefore);
  });
});
