/**
 * Owner quiescence for omp (plan §4.1 A), shared by D1 (`prepare`/`ready`)
 * and D2 (`commit`). Seam: core registry state built through `src/core` plus
 * the owner's telemetry file, read through `ownerQuiescence`.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

import { getSubagentActivityFile, writeSubagentActivityFile, type SubagentActivityState } from "../../src/core/activity.ts";
import type { ImplementationState, OwnerLease, ReadyAck, WorkerRecord } from "../../src/core/coordination.ts";
import { ownerQuiescence } from "../../src/omp/quiescence.ts";

const ACKED_AT = 1_700_000_001_000;

function owner(root: string): OwnerLease {
  const sessionFile = join(root, "main", "Orch.jsonl");
  return {
    generation: 1,
    status: "retiring",
    name: "Orch",
    agent: "mp-orchestrator",
    runtimeId: "Orch",
    surface: "Orch",
    sessionFile,
    sessionId: "Orch",
    activityFile: getSubagentActivityFile(join(root, "main"), "Orch"),
    contextStateFile: null,
    task: "brief",
    loadout: null,
    startedAt: 1,
    ready: null,
    adoption: null,
    launchState: "sent",
  } as OwnerLease;
}

function ack(): ReadyAck {
  return {
    handoverId: "h-1",
    generation: 1,
    checkpointPath: "/tmp/cp.md",
    summary: null,
    pendingWork: null,
    acknowledgedAt: ACKED_AT,
    runtimePid: 1,
  };
}

function worker(status: WorkerRecord["status"]): WorkerRecord {
  return { workerId: "Orch.W", runId: "r1", status } as WorkerRecord;
}

function state(root: string, overrides: { readyAck?: ReadyAck | null; workers?: WorkerRecord[] } = {}): ImplementationState {
  const lease = owner(root);
  return {
    implementationId: "impl",
    owner: lease,
    workers: Object.fromEntries((overrides.workers ?? []).map((w) => [w.workerId, w])),
    handover: {
      id: "h-1",
      phase: "prepared",
      fromGeneration: 1,
      fromOwner: lease,
      readyAck: overrides.readyAck === undefined ? ack() : overrides.readyAck,
    },
  } as unknown as ImplementationState;
}

function activity(overrides: Partial<SubagentActivityState> = {}): SubagentActivityState {
  return {
    version: 1,
    runningChildId: "Orch",
    createdAt: 1,
    updatedAt: ACKED_AT + 10,
    sequence: 3,
    latestEvent: "agent_end",
    phase: "waiting",
    agentActive: false,
    turnActive: false,
    providerActive: false,
    toolActive: false,
    ...overrides,
  };
}

describe("ownerQuiescence", () => {
  let root: string;
  before(() => {
    root = mkdtempSync(join(tmpdir(), "quiescence-"));
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  function writeOwnerActivity(value: SubagentActivityState): void {
    writeSubagentActivityFile(owner(root).activityFile!, value);
  }

  test("acknowledged, settled at agent_end after the ack, and no running workers is quiescent", () => {
    writeOwnerActivity(activity());
    assert.deepEqual(ownerQuiescence(state(root)).quiescent, true);
  });

  test("a running worker blocks quiescence even when the owner is settled (§4.1 A)", () => {
    writeOwnerActivity(activity());
    const result = ownerQuiescence(state(root, { workers: [worker("running")] }));
    assert.equal(result.quiescent, false);
    assert.match(result.reason, /1 running worker/);
  });

  test("finished workers do not block quiescence", () => {
    writeOwnerActivity(activity());
    assert.equal(ownerQuiescence(state(root, { workers: [worker("finished")] })).quiescent, true);
  });

  test("no checkpoint acknowledgement is not quiescent", () => {
    writeOwnerActivity(activity());
    const result = ownerQuiescence(state(root, { readyAck: null }));
    assert.equal(result.quiescent, false);
    assert.match(result.reason, /acknowledgement/);
  });

  test("an owner still in a turn after the ack is not quiescent", () => {
    writeOwnerActivity(activity({ turnActive: true, latestEvent: "turn_end", phase: "active" }));
    assert.equal(ownerQuiescence(state(root)).quiescent, false);
  });

  test("telemetry older than the ack is not quiescent", () => {
    writeOwnerActivity(activity({ updatedAt: ACKED_AT - 1 }));
    assert.match(ownerQuiescence(state(root)).reason, /predates/);
  });

  test("a missing telemetry file is not quiescent (fail closed)", () => {
    rmSync(owner(root).activityFile!, { force: true });
    const result = ownerQuiescence(state(root));
    assert.equal(result.quiescent, false);
    assert.match(result.reason, /unavailable/);
  });
});
