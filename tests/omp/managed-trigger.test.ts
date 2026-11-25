/**
 * D3: the managed 127k trigger (plan §4.4, brief item 14), ported from `hand`
 * 3199–3828. Seam: the `tests/omp/harness.ts` fake host. The owner session
 * samples `setContextUsage` at `fire("turn_end")`, and captured `sent` shows
 * the self-steer. Registry preconditions are built through `src/core`, never
 * through sibling actions (§6.2 rule 4).
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import {
  CONTEXT_HANDOVER_TOKENS,
  CONTEXT_USAGE_FRESH_FOR_MS,
  evaluateManagedHandoverThreshold,
  type ContextUsageReading,
} from "../../src/core/context-policy.ts";
import {
  adoptGeneration,
  cancelHandover,
  commitHandover,
  establishImplementation,
  markOwnerExited,
  ownerFromInput,
  readImplementation,
  recordReadyAck,
  registerWorker,
  requestStop,
  type ImplementationState,
  type OwnerLease,
  type WorkerRecord,
} from "../../src/core/coordination.ts";
import type { ContextUsage } from "../../src/omp/host.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";

const IMPL = "impl-1";
const WINDOW = 200_000;
const REQUEST = "subagent_handover_request";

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

describe("automatic context-threshold handover (owner turn_end)", () => {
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
      activityFile: null,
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
