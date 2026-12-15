/**
 * D3: the managed 127k trigger (plan §4.4, brief item 14), ported from `hand`
 * 3199–3828. Seam: the `tests/omp/harness.ts` fake host. The owner session
 * samples `setContextUsage` at `fire("turn_end")`, and captured `sent` shows
 * the self-steer. The supervisor's poll runs on `tick()`; its notices and the
 * commit it issues are observed through captured `sent` and the registry.
 * Registry preconditions are built through `src/core`, never through sibling
 * actions (§6.2 rule 4). D2's `commit` action and `subagent_adopt` tool are
 * called only as downstream steps of an automatic commit.
 */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import { getSubagentActivityFile, writeSubagentActivityFile } from "../../src/core/activity.ts";
import {
  CONTEXT_HANDOVER_TOKENS,
  CONTEXT_USAGE_FRESH_FOR_MS,
  evaluateManagedHandoverThreshold,
  type ContextUsageReading,
} from "../../src/core/context-policy.ts";
import {
  adoptGeneration,
  beginHandover,
  cancelHandover,
  commitHandover,
  coordinationPaths,
  establishImplementation,
  finishWorker,
  markHandoverLaunchState,
  markOwnerExited,
  mutateImplementation,
  ownerFromInput,
  readImplementation,
  recordReadyAck,
  registerWorker,
  requestStop,
  type ImplementationState,
  type OwnerLease,
  type WorkerRecord,
} from "../../src/core/coordination.ts";
import { launchPath } from "../../src/omp/actions/commit.ts";
import type { ContextUsage, ToolResult } from "../../src/omp/host.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";

const IMPL = "impl-1";
const WINDOW = 200_000;
const REQUEST = "subagent_handover_request";
const NOTICE = "subagent_handover";

describe("automatic context-threshold decision (core)", () => {
  const NOW = 1_700_000_000_000;
  const reading = (tokens: unknown, overrides: Partial<Record<keyof ContextUsageReading, unknown>> = {}) =>
    ({
      tokens,
      contextWindow: WINDOW,
      percent: typeof tokens === "number" ? (tokens / WINDOW) * 100 : null,
      observedAt: NOW - 1_000,
      modelId: "openai/gpt-6.1-sol",
      ...overrides,
    }) as ContextUsageReading;
  const decide = (value: ContextUsageReading | null | undefined) =>
    evaluateManagedHandoverThreshold({ reading: value, now: NOW });

  // hand 3212
  test("triggers only at or above 127000 current estimated context tokens", () => {
    assert.equal(CONTEXT_HANDOVER_TOKENS, 127_000, "the negotiated threshold is exact");
    const below = decide(reading(126_999));
    assert.equal(below.trigger, false);
    assert.equal(below.reason, "below-threshold");
    const exact = decide(reading(127_000));
    assert.equal(exact.trigger, true);
    assert.equal(exact.tokens, 127_000);
    assert.equal(decide(reading(127_001)).trigger, true);
    assert.equal(decide(reading(200_000)).trigger, true);
  });

  // hand 3224
  test("never triggers from unsupported, unknown, stale, or malformed usage readings", () => {
    assert.equal(decide(null).trigger, false);
    assert.equal(decide(null).reason, "unsupported");
    assert.equal(decide(undefined).reason, "unsupported");
    assert.equal(decide(reading(null)).trigger, false);
    assert.equal(decide(reading(null)).reason, "unknown");
    const stale = decide(reading(180_000, { observedAt: NOW - CONTEXT_USAGE_FRESH_FOR_MS - 1 }));
    assert.equal(stale.trigger, false);
    assert.equal(stale.reason, "stale");
    assert.equal(decide(reading("180000")).trigger, false);
    assert.equal(decide(reading(180_000, { contextWindow: 0 })).trigger, false);
    assert.equal(decide(reading(180_000, { modelId: "" })).trigger, false);
    assert.equal(decide({ tokens: 180_000 } as ContextUsageReading).trigger, false);
  });
});

describe("automatic context-threshold handover", () => {
  let h: Harness;
  let supervisor: FakeSession;
  let owner: FakeSession;

  beforeEach(async () => {
    h = await createHarness();
    supervisor = await h.addSession({ id: "Main", kind: "main" });
    owner = await h.addSession({ id: "Orch", kind: "sub", parent: supervisor, agentName: "mp-orchestrator" });
    establishImplementation({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: supervisor.sessionId,
      supervisorSessionFile: supervisor.sessionFile,
      owner: ownerFromInput(leaseInput(owner, 1), 1_700_000_000_000),
    });
  });

  afterEach(() => h.dispose());

  /** Invariant 2 owner identity: runtimeId and surface are the omp agent id. */
  function leaseInput(session: FakeSession, generation: number) {
    return {
      generation,
      name: session.agentName,
      agent: "mp-orchestrator",
      runtimeId: session.agentId,
      surface: session.agentId,
      sessionFile: session.sessionFile,
      sessionId: session.sessionId,
      // The P2 path (invariant 7): the owner's own recorder writes it.
      activityFile: getSubagentActivityFile(dirname(session.sessionFile), session.agentId),
      contextStateFile: null,
      task: "brief",
      loadout: null,
      ownerIdentity: { agentId: session.agentId, sessionFile: session.sessionFile, runtimeId: `rt-${session.agentId}` },
    };
  }

  function usage(tokens: number | null): ContextUsage {
    return { tokens, contextWindow: WINDOW, percent: tokens == null ? null : (tokens / WINDOW) * 100 };
  }

  async function turnAt(session: FakeSession, value: ContextUsage | undefined): Promise<void> {
    session.setContextUsage(value);
    await session.fire("turn_end", {});
  }

  function current(): ImplementationState {
    const state = readImplementation(h.coordinationDir, IMPL);
    assert.ok(state);
    return state;
  }

  const requests = (session: FakeSession) => session.sent.filter((entry) => entry.message.customType === REQUEST);
  const notices = (pattern: RegExp, session: FakeSession = supervisor) =>
    session.sent.filter((entry) => entry.message.customType === NOTICE && pattern.test(String(entry.message.content)));

  function acknowledge(state: ImplementationState): void {
    recordReadyAck({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      generation: state.handover!.fromGeneration,
      handoverId: state.handover!.id,
      checkpoint: "# Checkpoint\n\n- stage: test",
    });
  }

  /** Prepare automatically, acknowledge, and settle the owner (agent_end after the ack). */
  async function readyAutomatic(tokens = 131_000): Promise<ImplementationState> {
    await turnAt(owner, usage(tokens));
    const prepared = current();
    assert.equal(prepared.handover?.phase, "prepared");
    acknowledge(prepared);
    await owner.fire("agent_end", {});
    return current();
  }

  /** Raw on-disk rewrite, simulating a tampered or partially restored registry. */
  function tamper(mutate: (raw: ImplementationState) => void): void {
    const path = coordinationPaths(h.coordinationDir, IMPL).statePath;
    const raw = JSON.parse(readFileSync(path, "utf8")) as ImplementationState;
    mutate(raw);
    writeFileSync(path, JSON.stringify(raw, null, 2), "utf8");
  }

  function commitText(result: ToolResult): string {
    return result.content.map((part) => part.text).join("\n");
  }

  // hand 3283 (owner half; the supervisor warning moves to the supervisor poll)
  test("prepares an automatic handover at 127000 tokens and self-steers one checkpoint request", async () => {
    await turnAt(owner, usage(126_999));
    let state = current();
    assert.equal(state.handover, null, "below the threshold nothing is prepared");
    assert.equal(state.contextHandover, null);
    assert.equal(state.owner?.status, "active");
    assert.equal(requests(owner).length, 0);

    await turnAt(owner, usage(127_000));
    state = current();
    assert.equal(state.handover?.phase, "prepared", "exactly at the threshold prepares a handover");
    assert.equal(state.owner?.status, "retiring", "the old owner is fenced only for dispatch/checkpoint");
    assert.equal(state.contextHandover?.handoverId, state.handover?.id);
    assert.equal(state.contextHandover?.tokens, 127_000);
    assert.equal(state.contextHandover?.contextWindow, WINDOW);
    assert.equal(state.contextHandover?.generation, 1);
    assert.equal(state.contextHandover?.sessionFile, owner.sessionFile);
    assert.equal(state.contextHandover?.runtimeId, owner.agentId);
    assert.equal(state.handover?.fromOwner.sessionFile, state.contextHandover?.sessionFile);
    assert.match(String(state.handover?.reason), /automatic managed handover/i);

    const sent = requests(owner);
    assert.equal(sent.length, 1, "exactly one checkpoint request");
    assert.deepEqual(sent[0]?.options, { deliverAs: "steer", triggerTurn: true });
    const content = String(sent[0]?.message.content);
    assert.match(content, /127,000/);
    assert.ok(content.includes(String(state.handover?.checkpointPath)), "names the checkpoint path");
    assert.ok(content.includes(String(state.handover?.id)), "names the handover id");
    assert.match(content, /subagent_ready/);
    assert.deepEqual(sent[0]?.message.details, {
      implementation: IMPL,
      handoverId: state.handover?.id,
      generation: 1,
      toGeneration: state.handover?.toGeneration,
      checkpointPath: state.handover?.checkpointPath,
      tokens: 127_000,
      threshold: 127_000,
    });
    assert.equal(supervisor.sent.length, 0, "the owner delivers into its own session only");

    // Idempotent across turns and a session reload: no duplicate prepare.
    const first = state;
    await turnAt(owner, usage(140_000));
    await owner.fire("session_start", {});
    await turnAt(owner, usage(150_000));
    state = current();
    assert.equal(state.handover?.id, first.handover?.id, "one automatic handover per owner generation");
    assert.equal(state.contextHandover?.triggeredAt, first.contextHandover?.triggeredAt);
    assert.equal(requests(owner).length, 1, "the checkpoint request is never duplicated");
  });

  test("story 1: a fenced owner with a checkpoint directory is told bash writes are refused and write/edit stay open inside it", async () => {
    const checkpointDir = join(h.root, "coord", "impl-1");
    mutateImplementation(h.coordinationDir, IMPL, (state) => ({ ...state!, checkpointDir }));
    await turnAt(owner, usage(127_000));
    const sent = requests(owner);
    assert.equal(sent.length, 1, "exactly one checkpoint request");
    const content = String(sent[0]?.message.content);
    assert.ok(content.includes(checkpointDir), content);
    assert.ok(
      content.includes(
        `(bash writes are refused now; the write and edit tools stay open only for files inside ${checkpointDir} until you call subagent_ready)`,
      ),
      content,
    );
    assert.ok(content.includes("bash writes are refused now"), content);
    assert.ok(content.includes("until you call subagent_ready"), content);
    assert.equal(content.includes("file writes are fenced"), false, content);
  });

  test("story 1: a fenced owner without a checkpoint directory is told file writes are refused without a directory clause", async () => {
    await turnAt(owner, usage(127_000));
    const sent = requests(owner);
    assert.equal(sent.length, 1, "exactly one checkpoint request");
    const content = String(sent[0]?.message.content);
    assert.ok(content.includes("(file writes are refused now)"), content);
    assert.equal(content.includes("stay open only for files inside"), false, content);
    assert.equal(content.includes("bash writes are refused now"), false, content);
  });

  // hand 3338
  test("never triggers from unknown or malformed usage, nor from supervisor or worker context", async () => {
    const malformed = { tokens: "190000", contextWindow: WINDOW, percent: 95 } as unknown as ContextUsage;
    for (const [label, value] of [
      ["unknown", usage(null)],
      ["malformed", malformed],
      ["zero window", { tokens: 190_000, contextWindow: 0, percent: null }],
      ["absent", undefined],
    ] as const) {
      await turnAt(owner, value);
      const state = current();
      assert.equal(state.handover, null, `${label} usage must not initiate a handover`);
      assert.equal(state.contextHandover, null, `${label} usage must not record intent`);
    }

    // The supervisor's own context never replaces itself.
    await turnAt(supervisor, usage(199_000));
    assert.equal(current().handover, null);

    // A worker's context is out of scope too.
    const workerSession = await h.addSession({ id: "Orch.Hot", kind: "sub", parent: owner, agentName: "mp-worker" });
    registerWorker({ coordinationDir: h.coordinationDir, implementationId: IMPL, generation: 1, worker: workerRecord(workerSession) });
    await turnAt(workerSession, usage(195_000));
    assert.equal(current().handover, null, "a worker crossing the threshold must not replace the orchestrator");

    // An unrelated, unmanaged child is never acted on either.
    const stranger = await h.addSession({ id: "Stranger", kind: "sub", parent: supervisor, agentName: "mp-orchestrator" });
    await turnAt(stranger, usage(195_000));
    assert.equal(current().handover, null);
    assert.equal(requests(supervisor).length + requests(workerSession).length + requests(stranger).length, 0);

    // Positive control: a valid owner reading still triggers.
    await turnAt(owner, usage(127_100));
    const triggered = current();
    assert.equal(triggered.handover?.phase, "prepared");
    assert.equal(triggered.contextHandover?.tokens, 127_100);
  });

  // hand 3519 (second half)
  test("never replaces an exited owner automatically", async () => {
    markOwnerExited({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      generation: 1,
      sessionFile: owner.sessionFile,
    });
    await turnAt(owner, usage(190_000));
    const state = current();
    assert.equal(state.handover, null, "an exited owner is never replaced automatically");
    assert.equal(state.contextHandover, null);
    assert.equal(state.owner?.status, "exited");
    assert.equal(requests(owner).length, 0);
  });

  // Stop provenance wins over telemetry (pi `startAutomaticContextHandover`).
  test("never triggers once a durable stop is recorded", async () => {
    requestStop({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: supervisor.sessionId,
      supervisorSessionFile: supervisor.sessionFile,
      isSubagentProcess: false,
      reason: "operator stop",
    });
    await turnAt(owner, usage(190_000));
    assert.equal(current().handover, null);
    assert.equal(current().contextHandover, null);
    assert.equal(requests(owner).length, 0);
  });

  // hand 3581 (owner half; the manual-commit half is supervisor-side)
  test("respects an operator cancel: the same generation is not re-triggered", async () => {
    await turnAt(owner, usage(130_000));
    const prepared = current();
    assert.equal(prepared.handover?.phase, "prepared");
    cancelHandover({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: supervisor.sessionId,
      isSubagentProcess: false,
      handoverId: String(prepared.handover?.id),
    });
    assert.equal(current().owner?.status, "active", "cancel restores the old owner");

    await turnAt(owner, usage(160_000));
    const state = current();
    assert.equal(state.handover?.phase, "cancelled");
    assert.equal(state.handover?.id, prepared.handover?.id);
    assert.equal(requests(owner).length, 1, "a cancelled automatic handover is not re-prepared for the same generation");
  });

  // hand 3676 (owner half: re-arm for the adopted generation)
  test("re-arms for the adopted generation and triggers exactly once for it", async () => {
    const workerSession = await h.addSession({ id: "Orch.Keeper", kind: "sub", parent: owner, agentName: "mp-worker" });
    const worker = workerRecord(workerSession);
    registerWorker({ coordinationDir: h.coordinationDir, implementationId: IMPL, generation: 1, worker });

    await turnAt(owner, usage(128_000));
    const first = current();
    assert.equal(first.handover?.phase, "prepared");
    const firstId = String(first.handover?.id);

    // Ack, commit and adopt through core (D1/D2 own those actions).
    recordReadyAck({ coordinationDir: h.coordinationDir, implementationId: IMPL, generation: 1, handoverId: firstId, checkpoint: "cp" });
    const fresh = await h.addSession({ id: "Orch2", kind: "sub", parent: supervisor, agentName: "mp-orchestrator" });
    commitHandover({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: supervisor.sessionId,
      isSubagentProcess: false,
      handoverId: firstId,
      expectedFromGeneration: 1,
      toOwner: ownerFromInput(leaseInput(fresh, Number(first.handover?.toGeneration)), 1_700_000_000_500, "pending_adoption") as OwnerLease,
    });
    adoptGeneration({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      generation: 2,
      handoverId: firstId,
      sessionFile: fresh.sessionFile,
      sessionId: fresh.sessionId,
      surface: fresh.agentId,
    });
    assert.equal(current().handover?.phase, "adopted");

    // The retired owner's later turns never trigger anything.
    await turnAt(owner, usage(190_000));
    assert.equal(current().handover?.id, firstId);
    assert.equal(requests(owner).length, 1);

    // The adopted journal is terminal and must not suppress the next generation.
    await turnAt(fresh, usage(127_400));
    const second = current();
    assert.equal(second.handover?.phase, "prepared");
    assert.notEqual(second.handover?.id, firstId);
    assert.equal(second.handover?.fromGeneration, 2);
    assert.equal(second.owner?.status, "retiring");
    assert.equal(second.contextHandover?.handoverId, second.handover?.id);
    assert.equal(second.contextHandover?.generation, 2);
    assert.equal(second.contextHandover?.sessionFile, fresh.sessionFile);
    assert.equal(requests(fresh).length, 1, "generation 2 is asked to checkpoint once");

    await turnAt(fresh, usage(150_000));
    await turnAt(fresh, usage(160_000));
    const again = current();
    assert.equal(again.handover?.id, second.handover?.id);
    assert.equal(requests(fresh).length, 1);
    assert.equal(requests(owner).length, 1, "the first generation's request is not repeated");
    assert.equal(Object.keys(again.workers).length, 1, "no duplicate worker was created");
    assert.equal(again.workers[worker.workerId]?.status, "running", "the adopted worker is not restarted");
  });

  // ── Supervisor auto-commit poll (hand 3283 warning, 3411–3828) ──

  const launchExists = () => {
    try {
      readFileSync(launchPath(h.coordinationDir, IMPL), "utf8");
      return true;
    } catch {
      return false;
    }
  };

  function tokenOf(details: unknown): string {
    const taskCall = details && typeof details === "object" && "taskCall" in details ? details.taskCall : undefined;
    const task = taskCall && typeof taskCall === "object" && "task" in taskCall ? String(taskCall.task) : "";
    const token = /subagent_adopt \{"token":"([^"]+)"\}/.exec(task)?.[1];
    assert.ok(token, "the committed notice carries the exact task call with the launch token");
    return token;
  }

  // hand 3283 (supervisor half)
  test("the supervisor explains the automatic preparation exactly once, across ticks and a reload", async () => {
    supervisor.tick();
    assert.equal(notices(/./).length, 0, "nothing to explain before a trigger");
    await turnAt(owner, usage(127_000));
    supervisor.tick();
    const warnings = notices(/automatic managed handover started/i);
    assert.equal(warnings.length, 1, "the threshold crossing is explained exactly once");
    assert.match(String(warnings[0]?.message.content), /127,000/);
    assert.match(String(warnings[0]?.message.content), /checkpoint/i);
    assert.deepEqual(warnings[0]?.options, { deliverAs: "steer", triggerTurn: true });
    assert.equal(owner.sent.filter((entry) => entry.message.customType === NOTICE).length, 0, "notices stay in the supervisor");

    supervisor.tick();
    await supervisor.fire("session_start", {});
    supervisor.tick();
    assert.equal(notices(/automatic managed handover started/i).length, 1);
    assert.equal(current().handover?.phase, "prepared", "the supervisor never prepares by itself");
    assert.equal(launchExists(), false, "preparation must not launch a replacement");
  });

  // hand 3411
  test("commits automatically only after the ack and quiescence, then the fresh owner adopts", async () => {
    const workerSession = await h.addSession({ id: "Orch.Keeper", kind: "sub", parent: owner, agentName: "mp-worker" });
    const worker = workerRecord(workerSession);
    registerWorker({ coordinationDir: h.coordinationDir, implementationId: IMPL, generation: 1, worker });

    await turnAt(owner, usage(131_000));
    const prepared = current();
    const handoverId = String(prepared.handover?.id);

    // No acknowledgement yet: never commit, even though the reading stays high.
    supervisor.tick();
    assert.equal(current().handover?.phase, "prepared");
    assert.equal(launchExists(), false, "a replacement must never launch before the checkpoint ack");
    assert.equal(notices(/waiting for quiescence/i).length, 0, "no quiescence wait is reported before the ack");

    // Acknowledged, but the owner has not settled since the ack.
    acknowledge(prepared);
    supervisor.tick();
    assert.equal(current().handover?.phase, "prepared", "ack alone is not enough");
    assert.ok(notices(/waiting for quiescence/i).length >= 1, "the supervisor is told why the commit waits");

    // Settled, but a worker still runs (§4.1 A: commit requires zero running workers).
    await owner.fire("agent_end", {});
    supervisor.tick();
    assert.equal(current().handover?.phase, "prepared");
    assert.ok(notices(/running worker/i).length >= 1);
    assert.equal(launchExists(), false);

    // A foreign main session on the same coordination dir never commits.
    const foreign = await h.addSession({ id: "OtherMain", kind: "main" });
    finishWorker({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      generation: 1,
      workerId: worker.workerId,
      expectedRunId: worker.runId,
      resultEventId: null,
    });
    foreign.tick();
    assert.equal(current().handover?.phase, "prepared");
    assert.equal(foreign.sent.length, 0);

    // Quiescent: the supervisor commits by itself through D2's commit.
    supervisor.tick();
    const committed = current();
    assert.equal(committed.handover?.id, handoverId);
    assert.equal(committed.handover?.phase, "committed");
    assert.equal(committed.owner?.generation, 2);
    assert.equal(committed.owner?.status, "pending_adoption");
    assert.equal(committed.owner?.agent, "mp-orchestrator", "the fresh owner is the same agent definition");
    assert.equal(committed.contextHandover?.handoverId, handoverId, "the durable intent remains as evidence");
    const committedNotices = notices(/committed after the checkpoint acknowledgement/i);
    assert.equal(committedNotices.length, 1);
    const token = tokenOf(committedNotices[0]?.message.details);
    const launch = readFileSync(launchPath(h.coordinationDir, IMPL), "utf8");

    // Repeated ticks never commit or mint again.
    supervisor.tick();
    supervisor.tick();
    assert.equal(notices(/committed after the checkpoint acknowledgement/i).length, 1);
    assert.equal(readFileSync(launchPath(h.coordinationDir, IMPL), "utf8"), launch, "the launch is never re-minted");

    // The supervisor issues the task call; the fresh owner adopts with the token.
    assert.equal(await supervisor.fire("before_subagent_spawn", { agent: "mp-orchestrator" }), undefined);
    const fresh = await h.addSession({ id: "Fresh", kind: "sub", parent: supervisor, agentName: "mp-orchestrator" });
    const adopted = await fresh.callTool("subagent_adopt", { token });
    assert.ok(!adopted.isError, commitText(adopted));
    const after = current();
    assert.equal(after.handover?.phase, "adopted");
    assert.equal(after.owner?.status, "active");
    assert.equal(after.owner?.generation, 2);
    assert.equal(after.owner?.sessionFile, fresh.sessionFile);

    supervisor.tick();
    supervisor.tick();
    assert.equal(notices(/complete/i).length, 1, "the supervisor reports completion once");
  });

  // Rehearsal D6: a resumed supervisor replayed "complete" for handovers adopted long before.
  test("does not announce a handover adopted before this supervisor process started", async () => {
    const ready = await readyAutomatic();
    supervisor.tick();
    const token = tokenOf(notices(/committed after the checkpoint acknowledgement/i)[0]?.message.details);
    await supervisor.fire("before_subagent_spawn", { agent: "mp-orchestrator" });
    const fresh = await h.addSession({ id: "Fresh", kind: "sub", parent: supervisor, agentName: "mp-orchestrator" });
    assert.ok(!(await fresh.callTool("subagent_adopt", { token })).isError);
    assert.equal(current().handover?.id, ready.handover?.id);
    tamper((raw) => {
      raw.handover!.adoptionAck!.adoptedAt = 1_700_000_000_000;
    });

    supervisor.tick();
    assert.equal(notices(/complete/i).length, 0);
  });

  // hand 3519 (first half)
  test("never resends an uncertain automatic launch and never retries a failed commit", async () => {
    await readyAutomatic(127_500);
    supervisor.tick();
    const committed = current();
    assert.equal(committed.handover?.phase, "committed");
    const launch = readFileSync(launchPath(h.coordinationDir, IMPL), "utf8");

    // The launch crosses the send boundary, and its outcome becomes unknown.
    assert.equal(await supervisor.fire("before_subagent_spawn", { agent: "mp-orchestrator" }), undefined);
    markHandoverLaunchState({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      handoverId: String(committed.handover?.id),
      generation: 2,
      state: "uncertain",
      error: "launch send outcome unknown",
    });
    supervisor.tick();
    supervisor.tick();
    const state = current();
    assert.equal(state.owner?.launchState, "uncertain");
    assert.equal(state.owner?.generation, 2, "the old generation is not resurrected");
    assert.equal(state.owner?.status, "pending_adoption");
    assert.equal(readFileSync(launchPath(h.coordinationDir, IMPL), "utf8"), launch, "nothing is re-minted");
    assert.equal(notices(/committed after the checkpoint acknowledgement/i).length, 1);
    const second = await supervisor.fire("before_subagent_spawn", { agent: "mp-orchestrator" });
    assert.ok(second && second.block, "a second launch is blocked");
  });

  // hand 3519 (first half: the commit boundary itself fails)
  test("reports a failed automatic commit once and never retries it automatically", async () => {
    await readyAutomatic();
    // A commit-time refusal after quiescence: no agent definition to relaunch (§4.3).
    tamper((raw) => {
      raw.handover!.fromOwner.agent = null;
    });
    supervisor.tick();
    supervisor.tick();
    const state = current();
    assert.equal(state.handover?.phase, "prepared", "nothing was committed");
    assert.equal(state.owner?.generation, 1);
    assert.equal(launchExists(), false);
    const failed = notices(/could not be committed/i);
    assert.equal(failed.length, 1, "the failure is reported once");
    assert.match(String(failed[0]?.message.content), /not retried automatically/);
    assert.match(String(failed[0]?.message.content), /recorded no agent definition/);

    // Even once the cause is repaired, this session does not retry by itself.
    tamper((raw) => {
      raw.handover!.fromOwner.agent = "mp-orchestrator";
    });
    supervisor.tick();
    assert.equal(current().handover?.phase, "prepared", "a failed automatic commit is never retried automatically");
    assert.equal(launchExists(), false);
  });

  test("a durable stop fences the automatic commit", async () => {
    await readyAutomatic();
    requestStop({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: supervisor.sessionId,
      supervisorSessionFile: supervisor.sessionFile,
      isSubagentProcess: false,
      reason: "operator stop",
    });
    supervisor.tick();
    assert.equal(current().handover?.phase, "prepared");
    assert.equal(launchExists(), false);
    assert.equal(notices(/could not be committed|committed after/i).length, 0, "no commit is even attempted");
  });

  // hand 3581 (supervisor half)
  test("never auto-commits a manual handover; the explicit commit still works", async () => {
    await turnAt(owner, usage(130_000));
    const automatic = current();
    cancelHandover({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: supervisor.sessionId,
      isSubagentProcess: false,
      handoverId: String(automatic.handover?.id),
    });

    const manual = beginHandover({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: supervisor.sessionId,
      isSubagentProcess: false,
    });
    assert.equal(manual.handover?.phase, "prepared");
    assert.equal(manual.contextHandover?.handoverId, automatic.handover?.id, "the old intent names the cancelled handover");
    acknowledge(manual);
    await owner.fire("agent_end", {});
    supervisor.tick();
    supervisor.tick();
    assert.equal(current().handover?.phase, "prepared", "manual handovers keep the explicit commit step");
    assert.equal(launchExists(), false);

    const committed = await supervisor.callTool("subagent_handover", { action: "commit", implementation: IMPL });
    assert.equal(committed.details?.status, "committed", commitText(committed));
  });

  // hand 3626
  test("continues an already-triggered automatic handover after a supervisor reload", async () => {
    await turnAt(owner, usage(129_000));
    const prepared = current();
    supervisor.tick();

    // Reload: a fresh session_start in the same session restores from the registry.
    await supervisor.fire("session_start", {});
    supervisor.tick();
    const afterReload = current();
    assert.equal(afterReload.handover?.id, prepared.handover?.id, "reload must not prepare a second handover");
    assert.equal(afterReload.contextHandover?.triggeredAt, prepared.contextHandover?.triggeredAt);
    assert.equal(requests(owner).length, 1, "the checkpoint request is not repeated after a reload");

    acknowledge(afterReload);
    await owner.fire("agent_end", {});
    supervisor.tick();
    const committed = current();
    assert.equal(committed.handover?.phase, "committed");
    assert.equal(committed.owner?.generation, 2);
    assert.equal(notices(/committed after the checkpoint acknowledgement/i).length, 1, "exactly one commit");
  });

  // hand 3765
  test("does not auto-commit when the durable intent no longer matches the current owner", async () => {
    await readyAutomatic(129_000);
    // Journal and intent still describe generation 1's owner, but the live lease
    // points at a different, itself quiescent session.
    const otherSession = join(dirname(owner.sessionFile), "OtherOwner.jsonl");
    const otherActivity = getSubagentActivityFile(dirname(owner.sessionFile), "OtherOwner");
    writeSubagentActivityFile(otherActivity, {
      version: 1,
      runningChildId: "OtherOwner",
      createdAt: 1,
      updatedAt: Date.now() + 30,
      sequence: 3,
      latestEvent: "agent_end",
      phase: "waiting",
      agentActive: false,
      turnActive: false,
      providerActive: false,
      toolActive: false,
    });
    tamper((raw) => {
      raw.owner!.sessionFile = otherSession;
      raw.owner!.runtimeId = "OtherOwner";
      raw.owner!.activityFile = otherActivity;
      delete raw.owner!.ownerIdentity;
    });
    assert.equal(current().handover?.phase, "prepared", "the divergent registry is readable");

    supervisor.tick();
    supervisor.tick();
    assert.equal(current().handover?.phase, "prepared", "a mismatched intent must never auto-commit");
    assert.equal(launchExists(), false);
    assert.equal(notices(/does not match the current owner/i).length, 1, "the mismatch is surfaced once");

    // Manual commit semantics are preserved: the supervisor still decides.
    const committed = await supervisor.callTool("subagent_handover", { action: "commit", implementation: IMPL });
    assert.equal(committed.details?.status, "committed", commitText(committed));
  });
});

/** Invariant 3 worker identity: runtimeId = workerId, K4 host fields null. */
function workerRecord(session: FakeSession): WorkerRecord {
  return {
    workerId: session.agentId,
    runId: `call-${session.agentId}`,
    runtimeId: session.agentId,
    name: session.agentId.split(".").at(-1) ?? session.agentId,
    agent: "mp-worker",
    task: "slice",
    surface: null,
    sessionFile: session.sessionFile,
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
