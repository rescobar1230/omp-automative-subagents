/**
 * A1: `subagent_handover` actions `establish` and `status` (plan §5, brief
 * invariants 1, 2, 10). Ports pi `phase3-handover.test.mjs` 104–410,
 * 4679–5154, 6386–6487 and 3950–3968.
 *
 * Seam (user-confirmed, wave 1): the `tests/omp/harness.ts` fake host. Actions
 * are called via `callTool`, preconditions are built through core APIs, and the
 * registry is asserted through core reads.
 */
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import {
  beginHandover,
  commitHandover,
  coordinationPaths,
  establishImplementation,
  mutateImplementation,
  ownerFromInput,
  readImplementation,
  recordReadyAck,
  recordStopShutdown,
  registerWorker,
  requestStop,
  updateWorker,
  type ImplementationState,
  type WorkerRecord,
} from "../../src/core/coordination.ts";
import type { ImplementationStatus } from "../../src/core/projection.ts";
import { continuationStatusText, type ContinuationView } from "../../src/omp/actions/continuation.ts";
import type { ToolResult } from "../../src/omp/host.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";
import { isCompleteSubagentLoadout } from "../../src/core/session.ts";

const OWNER_AGENT = "mp-orchestrator";

function text(result: ToolResult): string {
  return result.content[0]?.text ?? "";
}

/** The `status` action's `details` contract: `{status: "ok", ...projectStatus, continuation}`. */
type StatusDetails = ImplementationStatus & { status: "ok"; continuation: ContinuationView };

function okStatus(result: ToolResult): StatusDetails {
  assert.equal(result.details?.status, "ok", text(result));
  // Asserted ok above; `details` is the untyped host field the action fills with StatusDetails.
  const details = result.details as unknown as StatusDetails;
  return details;
}

function establish(session: FakeSession, implementation: string, extra: Record<string, unknown> = {}) {
  return session.callTool("subagent_handover", {
    action: "establish",
    implementation,
    agent: OWNER_AGENT,
    task: "own the implementation",
    ...extra,
  });
}

/** The supervisor's `task` spawn as omp delivers it: the hook, then the child's session. */
async function spawnChild(
  h: Harness,
  parent: FakeSession,
  id: string,
  agentName: string = OWNER_AGENT,
): Promise<FakeSession> {
  const blocked = await parent.fire("before_subagent_spawn", { agent: agentName });
  assert.equal(blocked, undefined, "establish never blocks a spawn");
  return h.addSession({ id, kind: "sub", parent, agentName });
}

describe("managed establishment through before_subagent_spawn and the child's session_start", () => {
  let h: Harness;
  let main: FakeSession;

  beforeEach(async () => {
    h = await createHarness();
    main = await h.addSession({ id: "main", kind: "main" });
  });
  afterEach(() => h.dispose());

  test("binds the next spawn of the named agent as the supervisor-authoritative generation-1 owner", async () => {
    const reserved = await establish(main, "impl-1");
    assert.equal(reserved.details?.status, "reserved", text(reserved));
    assert.equal(reserved.details?.generation, 1);
    assert.match(text(reserved), /task/);
    assert.match(text(reserved), new RegExp(OWNER_AGENT));

    const skeleton = readImplementation(h.coordinationDir, "impl-1");
    assert.ok(skeleton, "the reservation is durable before any spawn");
    assert.equal(skeleton.owner, null);

    const owner = await spawnChild(h, main, "Owner");
    const state = readImplementation(h.coordinationDir, "impl-1");
    assert.ok(state?.owner);
    assert.equal(state.owner.generation, 1);
    assert.equal(state.owner.status, "active");
    assert.equal(state.supervisorSessionId, main.sessionId);
    assert.equal(state.supervisorSessionFile, main.sessionFile);
    // Invariant 2: omp identity, the per-runtime UUID is evidence only.
    assert.equal(state.owner.runtimeId, owner.agentId);
    assert.equal(state.owner.surface, owner.agentId);
    assert.equal(state.owner.sessionFile, owner.sessionFile);
    assert.equal(state.owner.agent, OWNER_AGENT);
    assert.equal(state.owner.task, "own the implementation");
    assert.equal(state.owner.ownerIdentity?.agentId, owner.agentId);
    assert.equal(state.owner.ownerIdentity?.sessionFile, owner.sessionFile);
    assert.match(state.owner.ownerIdentity?.runtimeId ?? "", /^[0-9a-f-]{36}$/);

    // Later children, of the same or another agent, stay unmanaged.
    await spawnChild(h, main, "Legacy", "mp-worker");
    await spawnChild(h, main, "Second", OWNER_AGENT);
    const after = readImplementation(h.coordinationDir, "impl-1");
    assert.equal(after?.owner?.sessionFile, owner.sessionFile, "the owner is bound once");
    assert.deepEqual(after?.workers, {}, "unmanaged spawns never enter the managed inventory");
    assert.equal(after?.revision, state.revision);
  });

  test("reserves before any spawn and lets exactly one of two racing establishments win", async () => {
    const [first, second] = await Promise.all([establish(main, "impl-race"), establish(main, "impl-race")]);
    const statuses = [first.details?.status, second.details?.status];
    assert.equal(statuses.filter((value) => value === "reserved").length, 1, JSON.stringify(statuses));
    const loser = [first, second].find((result) => result.details?.status !== "reserved");
    assert.equal(loser?.details?.code, "exists", loser && text(loser));
    assert.equal(readImplementation(h.coordinationDir, "impl-race")?.generationHighWater, 1);
  });

  test("completes a reservation in exactly one child, also across a worker-thread module instance", async () => {
    await establish(main, "impl-1");
    assert.equal(await main.fire("before_subagent_spawn", { agent: OWNER_AGENT }), undefined);
    const [a, b] = await Promise.all([
      h.addSession({ id: "OwnerA", kind: "sub", parent: main, agentName: OWNER_AGENT, instance: 2 }),
      h.addSession({ id: "OwnerB", kind: "sub", parent: main, agentName: OWNER_AGENT }),
    ]);
    const state = readImplementation(h.coordinationDir, "impl-1");
    assert.ok(state?.owner);
    assert.ok([a.sessionFile, b.sessionFile].includes(state.owner.sessionFile));
    const owners = [a, b].filter((child) => child.sessionFile === state.owner?.sessionFile);
    assert.equal(owners.length, 1, "exactly one child holds the lease");
  });

  test("records a complete loadout from the establishing spawn on the owner lease", async () => {
    await establish(main, "impl-1");
    assert.equal(
      await main.fire("before_subagent_spawn", { agent: OWNER_AGENT, patterns: ["anthropic/claude-opus-4:high", "openai/gpt-5"] }),
      undefined,
    );
    const owner = await h.addSession({ id: "Owner", kind: "sub", parent: main, agentName: OWNER_AGENT });
    const loadout = readImplementation(h.coordinationDir, "impl-1")?.owner?.loadout;
    assert.ok(isCompleteSubagentLoadout(loadout), `a complete loadout is recorded: ${JSON.stringify(loadout)}`);
    assert.deepEqual(loadout, {
      agent: OWNER_AGENT,
      toolAllowlist: null,
      model: "anthropic/claude-opus-4",
      thinking: "high",
      systemPromptMode: null,
      identity: null,
      spawnable: null,
      autoExit: false,
      cwd: owner.ctx.cwd,
      agentDir: null,
    });
  });

  test("records a null model and thinking when the spawn names no pattern, and a bare model without a level", async () => {
    await establish(main, "impl-1");
    await spawnChild(h, main, "Owner");
    const bare = readImplementation(h.coordinationDir, "impl-1")?.owner?.loadout;
    assert.ok(isCompleteSubagentLoadout(bare));
    assert.equal(bare.model, null);
    assert.equal(bare.thinking, null);

    await establish(main, "impl-2");
    await main.fire("before_subagent_spawn", { agent: OWNER_AGENT, patterns: ["openai/gpt-5"] });
    await h.addSession({ id: "Owner2", kind: "sub", parent: main, agentName: OWNER_AGENT });
    const unlevelled = readImplementation(h.coordinationDir, "impl-2")?.owner?.loadout;
    assert.ok(isCompleteSubagentLoadout(unlevelled));
    assert.equal(unlevelled.model, "openai/gpt-5");
    assert.equal(unlevelled.thinking, null);
  });

  test("binds only a direct child of the supervisor, of the named agent, after the spawn was observed", async () => {
    await establish(main, "impl-1");
    // A child that starts with no observed spawn is not the owner's spawn.
    await h.addSession({ id: "Early", kind: "sub", parent: main, agentName: OWNER_AGENT });
    assert.equal(readImplementation(h.coordinationDir, "impl-1")?.owner, null);

    // A spawn of another agent does not consume the reservation.
    await spawnChild(h, main, "Other", "mp-worker");
    assert.equal(readImplementation(h.coordinationDir, "impl-1")?.owner, null);

    // A grandchild of the named agent lives in another artifacts dir.
    assert.equal(await main.fire("before_subagent_spawn", { agent: OWNER_AGENT }), undefined);
    const middle = await h.addSession({ id: "Middle", kind: "sub", parent: main, agentName: "mp-worker" });
    await h.addSession({ id: "Middle.Nested", kind: "sub", parent: middle, agentName: OWNER_AGENT });
    assert.equal(readImplementation(h.coordinationDir, "impl-1")?.owner, null);

    // A sub session's own spawn never marks the supervisor's reservation.
    const fresh = await h.addSession({ id: "Fresh", kind: "main" });
    const reserved = await establish(fresh, "impl-2");
    assert.equal(reserved.details?.status, "reserved", text(reserved));
    assert.equal(await middle.fire("before_subagent_spawn", { agent: OWNER_AGENT }), undefined);
    await h.addSession({ id: "Middle.Other", kind: "sub", parent: middle, agentName: OWNER_AGENT });
    assert.equal(readImplementation(h.coordinationDir, "impl-2")?.owner, null);

    const owner = await h.addSession({ id: "Owner", kind: "sub", parent: main, agentName: OWNER_AGENT });
    assert.equal(readImplementation(h.coordinationDir, "impl-1")?.owner?.sessionFile, owner.sessionFile);
  });

  test("leaves the reservation ownerless when durable stop intent lands before the child starts", async () => {
    await establish(main, "impl-1");
    requestStop({
      coordinationDir: h.coordinationDir,
      implementationId: "impl-1",
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      isSubagentProcess: false,
      reason: "stopped before launch",
    });
    await spawnChild(h, main, "Owner");
    const state = readImplementation(h.coordinationDir, "impl-1");
    assert.equal(state?.owner, null, "a stopped implementation never gains a fresh owner");
    assert.equal(state?.execution.state, "stopped");
  });

  test("rejects establishment from a child and from a foreign main session, and refuses a second implementation of the same id", async () => {
    const { owner } = await establishOwner(h, main, "impl-1");
    const forbidden = await establish(owner, "impl-2");
    assert.equal(forbidden.details?.code, "forbidden");
    assert.match(text(forbidden), /Only the top-level supervisor/i);
    assert.equal(readImplementation(h.coordinationDir, "impl-2"), null, "a denial reserves nothing");

    const duplicate = await establish(main, "impl-1");
    assert.equal(duplicate.details?.code, "exists");
    assert.match(text(duplicate), /already managed/i);

    const foreign = await h.addSession({ id: "foreign-main", kind: "main" });
    const stolen = await establish(foreign, "impl-1");
    assert.equal(stolen.details?.code, "forbidden");
  });

  test("denies malformed establishment with a structured error and no durable reservation", async () => {
    for (const [label, params] of [
      ["missing agent", { agent: "" }],
      ["missing task", { task: "  " }],
      ["relative checkpoint_dir", { checkpoint_dir: "coord/impl-bad" }],
      ["non-boolean defer_user_questions", { defer_user_questions: "yes" }],
      ["invalid implementation", {}],
    ] as const) {
      const implementation = label === "invalid implementation" ? "../escape" : "impl-bad";
      const denied = await establish(main, implementation, params);
      assert.equal(denied.details?.code, "invalid", `${label}: ${text(denied)}`);
      assert.equal(denied.details?.recoverable, false);
    }
    assert.equal(readImplementation(h.coordinationDir, "impl-bad"), null);
    const valid = await establish(main, "impl-bad");
    assert.equal(valid.details?.status, "reserved", text(valid));
  });

  test("refuses a relative worktree as invalid and writes no registry", async () => {
    const denied = await establish(main, "impl-wt-bad", { worktree: "relative/worktree" });
    assert.equal(denied.details?.code, "invalid", text(denied));
    assert.equal(denied.details?.recoverable, false);
    assert.equal(readImplementation(h.coordinationDir, "impl-wt-bad"), null);
  });

  test("a pre-change registry without worktree loads as null, and an omitted worktree stores null", async () => {
    const reserved = await establish(main, "impl-1");
    assert.equal(reserved.details?.status, "reserved", text(reserved));
    const statePath = coordinationPaths(h.coordinationDir, "impl-1").statePath;
    const legacy = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
    delete legacy.worktree;
    writeFileSync(statePath, `${JSON.stringify(legacy, null, 2)}\n`);
    const loaded = readImplementation(h.coordinationDir, "impl-1");
    assert.ok(loaded);
    assert.equal(loaded.worktree, null);
    assert.equal((await establish(main, "impl-2")).details?.status, "reserved");
    assert.equal(readImplementation(h.coordinationDir, "impl-2")?.worktree, null);
  });

  test("records an absolute worktree on the reservation and keeps it through status and reload", async () => {
    const dir = join(h.root, "worktrees", "impl-1");
    const reserved = await establish(main, "impl-1", { worktree: dir });
    assert.equal(reserved.details?.status, "reserved", text(reserved));
    assert.equal(readImplementation(h.coordinationDir, "impl-1")?.worktree, dir);
    okStatus(await status(main, "impl-1"));
    assert.equal(readImplementation(h.coordinationDir, "impl-1")?.worktree, dir);
  });

  test("records an absolute checkpoint_dir, normalized, on the reservation", async () => {
    const dir = join(h.root, "coord", "..", "coord", "impl-1");
    const reserved = await establish(main, "impl-1", { checkpoint_dir: dir });
    assert.equal(reserved.details?.status, "reserved", text(reserved));
    assert.equal(readImplementation(h.coordinationDir, "impl-1")?.checkpointDir, join(h.root, "coord", "impl-1"));
    assert.equal((await establish(main, "impl-2")).details?.status, "reserved");
    assert.equal(readImplementation(h.coordinationDir, "impl-2")?.checkpointDir, null, "omitted means none");
  });

  test("records defer_user_questions on the reservation; omitted means questions are not deferred", async () => {
    assert.equal((await establish(main, "impl-1", { defer_user_questions: true })).details?.status, "reserved");
    assert.equal(readImplementation(h.coordinationDir, "impl-1")?.deferUserQuestions, true);
    assert.equal((await establish(main, "impl-2")).details?.status, "reserved");
    assert.equal(readImplementation(h.coordinationDir, "impl-2")?.deferUserQuestions, false);
  });

  test("establish, mandate, then spawn: the owner's first status carries the verbatim reconcile command", async () => {
    await establish(main, "impl-1");
    const recorded = await main.callTool("subagent_handover", {
      action: "mandate",
      implementation: "impl-1",
      mandate: {
        brief_ref: "brief.md",
        frontier_ref: "frontier",
        frontier_contract_ids: ["c1"],
        contracts: [{ id: "c1", revision: "r1" }],
        decisions: [],
        unresolved_choices: [],
        integrated: [],
        candidates: [],
        worker_assignments: [],
        next_actions: ["work"],
        exclusions: [],
      },
    });
    assert.equal(recorded.details?.status, "mandate-recorded", text(recorded));
    const owner = await spawnChild(h, main, "Owner");
    assert.equal(readImplementation(h.coordinationDir, "impl-1")?.owner?.sessionFile, owner.sessionFile);

    const status = await owner.callTool("subagent_handover", { action: "status", implementation: "impl-1" });
    okStatus(status);
    const command = /`(subagent_handover -j '[^']*')`/.exec(text(status))?.[1];
    assert.ok(command, `no runnable reconcile command in status: ${text(status)}`);
    const input = JSON.parse(/'([^']*)'/.exec(command)![1]) as Record<string, unknown>;
    assert.match(String(input.expected_digest), /^[0-9a-f]{64}$/, "the full digest, not a prefix");
    assert.ok(text(status).includes(`digest ${String(input.expected_digest)}`), "the baseline line shows the full digest");

    // The owner runs it verbatim: the fence lets it through and reconcile succeeds.
    assert.equal(await owner.fire("tool_call", { toolName: "bash", toolCallId: "rc", input: { command } }), undefined);
    const reconciled = await owner.callTool("subagent_handover", input);
    assert.equal(reconciled.details?.status, "reconciled", text(reconciled));
    const after = await owner.callTool("subagent_handover", { action: "status", implementation: "impl-1" });
    assert.doesNotMatch(text(after), /subagent_handover -j/, "no reconcile command once reconciled");
  });
});

async function establishOwner(h: Harness, main: FakeSession, implementation = "impl-1") {
  const reserved = await establish(main, implementation);
  assert.equal(reserved.details?.status, "reserved", text(reserved));
  const owner = await spawnChild(h, main, "Owner");
  const state = readImplementation(h.coordinationDir, implementation);
  assert.ok(state?.owner, "the spawned child holds the lease");
  return { owner, state };
}

function status(session: FakeSession, implementation = "impl-1", extra: Record<string, unknown> = {}) {
  return session.callTool("subagent_handover", { action: "status", implementation, ...extra });
}

function workerRecord(h: Harness, index: number, overrides: Partial<WorkerRecord> = {}): WorkerRecord {
  return {
    workerId: `w-${index}`,
    runId: `run-${index}`,
    runtimeId: `Owner.W${index}`,
    name: `worker-${index}`,
    agent: "mp-worker",
    task: "bounded fixture",
    surface: null,
    sessionFile: join(h.root, `w-${index}.jsonl`),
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
    startedAt: 1_700_000_000_000 + index,
    finishedAt: null,
    lastResultEventId: null,
    ...overrides,
  };
}

function stop(h: Harness, main: FakeSession, reason: string) {
  return requestStop({
    coordinationDir: h.coordinationDir,
    implementationId: "impl-1",
    supervisorSessionId: main.sessionId,
    supervisorSessionFile: main.sessionFile,
    isSubagentProcess: false,
    reason,
  });
}

function prepare(h: Harness, main: FakeSession) {
  return beginHandover({
    coordinationDir: h.coordinationDir,
    implementationId: "impl-1",
    supervisorSessionId: main.sessionId,
    isSubagentProcess: false,
    reason: "fixture handover",
  });
}

function acknowledge(h: Harness, prepared: ImplementationState, checkpoint = "# Checkpoint\n\nfixture\n") {
  assert.ok(prepared.handover);
  return recordReadyAck({
    coordinationDir: h.coordinationDir,
    implementationId: "impl-1",
    generation: prepared.handover.fromGeneration,
    handoverId: prepared.handover.id,
    checkpoint,
  });
}

function snapshotDirectoryTree(root: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        entries[`${relative}/`] = "directory";
        walk(join(dir, entry.name), relative);
      } else {
        entries[relative] = readFileSync(join(dir, entry.name)).toString("base64");
      }
    }
  };
  walk(root, "");
  return entries;
}

describe("reconciled continuation status", () => {
  let h: Harness;
  let main: FakeSession;

  beforeEach(async () => {
    h = await createHarness();
    main = await h.addSession({ id: "main", kind: "main" });
  });
  afterEach(() => h.dispose());

  test("is read-only from a cold supervisor module instance: no registry write, derived file, or message", async () => {
    await establishOwner(h, main);
    // A fresh supervisor module instance with the same session identity.
    const cold = await h.addSession({ id: "main", kind: "main", instance: 2 });
    assert.equal(cold.sessionFile, main.sessionFile);

    const implementationDir = join(h.coordinationDir, "implementations", "impl-1");
    const before = snapshotDirectoryTree(implementationDir);
    const result = await status(cold);
    assert.ok(!result.details?.error, text(result));
    assert.equal(result.details?.status, "ok");
    const continuation = okStatus(result).continuation;
    assert.ok(continuation, "status includes the reconciled continuation view");
    assert.equal(continuation.freshness.atomic, false);
    assert.match(text(result), /continuation/i);

    assert.deepEqual(snapshotDirectoryTree(implementationDir), before, "status never mutates durable state");
    assert.equal(cold.sent.length, 0, "status emits no message");
    assert.equal(main.sent.length, 0);
  });

  test("reports a missing implementation as not-found", async () => {
    const missing = await status(main, "impl-none");
    assert.equal(missing.details?.code, "not-found", text(missing));
  });
});

describe("exact-owner read-only continuation status", () => {
  let h: Harness;
  let main: FakeSession;

  beforeEach(async () => {
    h = await createHarness();
    main = await h.addSession({ id: "main", kind: "main" });
  });
  afterEach(() => h.dispose());

  test("allows only the exact live owner and denies foreign, stale, worker, paused and mutating calls", async () => {
    const { owner, state } = await establishOwner(h, main);

    const beforeRevision = state.revision;
    const result = await status(owner);
    assert.ok(!result.details?.error, text(result));
    assert.equal(result.details?.status, "ok");
    const continuation = okStatus(result).continuation;
    assert.equal(continuation.ownership?.generation, state.owner?.generation);
    assert.equal(continuation.approval.dispatchAuthorized, false);
    assert.match(text(result), /Continuation view/i);
    assert.equal(readImplementation(h.coordinationDir, "impl-1")?.revision, beforeRevision, "inspection does not mutate");

    // A foreign session of the same agent is not authority.
    const foreign = await h.addSession({ id: "Foreign", kind: "sub", parent: main, agentName: OWNER_AGENT });
    assert.equal((await status(foreign)).details?.code, "forbidden");

    // A stale owner: the lease moved to another session at a newer generation.
    mutateImplementation(h.coordinationDir, "impl-1", (current) => {
      assert.ok(current?.owner);
      current.owner = { ...current.owner, sessionFile: foreign.sessionFile, ownerIdentity: undefined };
      return current;
    });
    assert.equal((await status(owner)).details?.code, "forbidden", "the previous owner cannot inspect the new lease");
    mutateImplementation(h.coordinationDir, "impl-1", (current) => {
      assert.ok(current?.owner && state.owner);
      current.owner = state.owner;
      return current;
    });

    // Workers are never owners.
    const worker = await h.addSession({ id: "Owner.W1", kind: "sub", parent: owner, agentName: "mp-worker" });
    registerWorker({
      coordinationDir: h.coordinationDir,
      implementationId: "impl-1",
      generation: 1,
      worker: workerRecord(h, 1, { workerId: worker.agentId, runtimeId: worker.agentId, sessionFile: worker.sessionFile }),
    });
    assert.equal((await status(worker)).details?.code, "forbidden");

    // A paused lease is not a live owner even with matching identity.
    mutateImplementation(h.coordinationDir, "impl-1", (current) => {
      assert.ok(current?.owner);
      current.owner.status = "paused";
      return current;
    });
    assert.equal((await status(owner)).details?.code, "forbidden");
    mutateImplementation(h.coordinationDir, "impl-1", (current) => {
      assert.ok(current?.owner);
      current.owner.status = "active";
      return current;
    });

    // Mutating supervisor actions stay denied to the owner (this slice owns establish).
    const denied = await establish(owner, "impl-1");
    assert.equal(denied.details?.code, "forbidden", text(denied));
  });

  test("allows the owner status while stopped, prepared, and adopting", async () => {
    const { owner } = await establishOwner(h, main);
    stop(h, main, "owner status fence test");
    assert.equal(readImplementation(h.coordinationDir, "impl-1")?.execution.state, "stopped");
    const stopped = await status(owner);
    assert.ok(!stopped.details?.error, text(stopped));
    const stoppedView = okStatus(stopped).continuation;
    assert.equal(stoppedView.execution.fenced, true);
    assert.equal(stoppedView.approval.dispatchAuthorized, false);
  });

  test("allows the retiring and the incoming owner status through a prepared and committed handover", async () => {
    const { owner } = await establishOwner(h, main);
    const prepared = prepare(h, main);
    const preparedStatus = await status(owner);
    assert.ok(!preparedStatus.details?.error, text(preparedStatus));
    const preparedView = okStatus(preparedStatus).continuation;
    assert.equal(preparedView.execution.fenced, false);
    assert.equal(preparedView.ownership?.status, "retiring");

    acknowledge(h, prepared);
    const incoming = await h.addSession({ id: "Incoming", kind: "sub", parent: main, agentName: OWNER_AGENT });
    assert.ok(prepared.handover);
    const committed = commitHandover({
      coordinationDir: h.coordinationDir,
      implementationId: "impl-1",
      supervisorSessionId: main.sessionId,
      isSubagentProcess: false,
      handoverId: prepared.handover.id,
      expectedFromGeneration: prepared.handover.fromGeneration,
      toOwner: ownerFromInput(
        {
          generation: prepared.handover.toGeneration,
          name: incoming.agentName,
          agent: OWNER_AGENT,
          runtimeId: incoming.agentId,
          surface: incoming.agentId,
          sessionFile: incoming.sessionFile,
          sessionId: incoming.sessionId,
          activityFile: null,
          contextStateFile: null,
          task: "continue",
          loadout: null,
          ownerIdentity: { agentId: incoming.agentId, sessionFile: incoming.sessionFile, runtimeId: "rt-incoming" },
        },
        1_700_000_000_000,
      ),
    });
    assert.equal(committed.owner?.status, "pending_adoption");

    const adopting = await status(incoming);
    assert.ok(!adopting.details?.error, text(adopting));
    const adoptingView = okStatus(adopting).continuation;
    assert.equal(adoptingView.ownership?.status, "pending_adoption");
    assert.equal(adoptingView.ownership?.generation, committed.owner?.generation);
    assert.equal((await status(owner)).details?.code, "forbidden", "the retired owner no longer holds the lease");
  });
});

describe("lifecycle continuation reconciliation (#4 repair)", () => {
  let h: Harness;
  let main: FakeSession;

  beforeEach(async () => {
    h = await createHarness();
    main = await h.addSession({ id: "main", kind: "main" });
  });
  afterEach(() => h.dispose());

  test("reports a stop-newer checkpoint conflict and changing worker inventory through status", async () => {
    await establishOwner(h, main);
    registerWorker({ coordinationDir: h.coordinationDir, implementationId: "impl-1", generation: 1, worker: workerRecord(h, 1) });

    const revisionBefore = readImplementation(h.coordinationDir, "impl-1")?.revision;
    const first = await status(main);
    assert.ok(!first.details?.error, text(first));
    const firstView = okStatus(first).continuation;
    assert.equal(firstView.workers.count, 1);
    assert.equal(firstView.workers.items[0]?.runId, "run-1");
    assert.equal(readImplementation(h.coordinationDir, "impl-1")?.revision, revisionBefore);

    updateWorker({
      coordinationDir: h.coordinationDir,
      implementationId: "impl-1",
      generation: 1,
      workerId: "w-1",
      patch: { runId: "run-2", runtimeId: "Owner.W1b", status: "running", finishedAt: null },
    });
    const revisionAfterUpdate = readImplementation(h.coordinationDir, "impl-1")?.revision;
    const second = await status(main);
    assert.equal(okStatus(second).continuation.workers.items[0]?.runId, "run-2");
    assert.notEqual(revisionAfterUpdate, revisionBefore, "the explicit worker update is durable");
    assert.equal(readImplementation(h.coordinationDir, "impl-1")?.revision, revisionAfterUpdate);

    acknowledge(h, prepare(h, main), "# Continue repairing\n\nresume implementation\n");
    stop(h, main, "user stopped after checkpoint");

    const conflicted = await status(main);
    assert.ok(!conflicted.details?.error, text(conflicted));
    const view = okStatus(conflicted).continuation;
    assert.equal(view.checkpoint.stopRelation, "stop-newer");
    assert.equal(view.checkpoint.stale, true);
    assert.match(text(conflicted), /STALE\/CONFLICTING/);
    assert.match(text(conflicted), /stop intent/i);
    assert.match(text(conflicted), /no candidate records/i);
    assert.doesNotMatch(text(conflicted), /candidate evidence present/i);
    assert.equal(view.approval.dispatchAuthorized, false);
  });
});

describe("bounded status text (#4 repair)", () => {
  test("shows worker totals and omissions in status, before and after a stop", async () => {
    const h = await createHarness();
    try {
      const main = await h.addSession({ id: "main", kind: "main" });
      await establishOwner(h, main);
      mutateImplementation(h.coordinationDir, "impl-1", (current) => {
        assert.ok(current);
        for (let index = 0; index < 60; index += 1) current.workers[`w-${index}`] = workerRecord(h, index);
        return current;
      });

      const result = await status(main);
      assert.ok(!result.details?.error, text(result));
      assert.equal(result.details?.workerCount, 60);
      assert.equal(result.details?.workersOmitted, 10);
      assert.equal(okStatus(result).workers.length, 50);
      assert.match(text(result), /Workers:[^\n]*60 recorded/);
      assert.match(text(result), /10 omitted/);

      stop(h, main, "bounded text");
      const stopped = await status(main);
      assert.ok(!stopped.details?.error, text(stopped));
      assert.match(text(stopped), /Shutdown accounting: incomplete/);
      assert.match(text(stopped), /55 more omitted/);
    } finally {
      h.dispose();
    }
  });
});

describe("status output", () => {
  test("has no requests section", async () => {
    const h = await createHarness();
    try {
      const main = await h.addSession({ id: "main", kind: "main" });
      await establishOwner(h, main);
      const result = await status(main);
      assert.ok(!result.details?.error, text(result));
      assert.doesNotMatch(text(result), /requests/i, "removed owner requests are not reported");
      assert.equal(result.details?.requests, undefined, "status details carry no requests view");
    } finally {
      h.dispose();
    }
  });
});

describe("stop provenance in status text", () => {
  test("renders durable stop provenance, reason, and shutdown evidence", async () => {
    const h = await createHarness();
    try {
      const main = await h.addSession({ id: "main", kind: "main" });
      const { owner } = await establishOwner(h, main);
      const reason = "visible provenance for operators";
      const { created } = stop(h, main, reason);
      assert.equal(created, true);
      for (const state of ["sending", "delivered"] as const) {
        recordStopShutdown({
          coordinationDir: h.coordinationDir,
          implementationId: "impl-1",
          state,
          targetSessionFile: owner.sessionFile,
        });
      }

      const result = await status(main);
      const rendered = text(result);
      assert.match(rendered, /^Execution: stopped /m, "status keeps the execution state visible");
      assert.match(rendered, /requested \d{4}-\d{2}-\d{2}T/, "the durable request timestamp is rendered");
      assert.ok(rendered.includes(`by ${main.sessionId}`), `stop provenance is rendered in:\n${rendered}`);
      assert.match(rendered, /reason: visible provenance for operators/);
      assert.match(rendered, /shutdown message delivered/, "shutdown evidence stays visible");
      assert.equal(okStatus(result).execution.state, "stopped");
    } finally {
      h.dispose();
    }
  });
});

describe("inherited managed-parent isolation", () => {
  /** A registry of another supervisor in the same coordination dir (pi 6223, adapted). */
  function createInheritedFixture(h: Harness, options: { version: 1 | 6; stopped?: boolean }) {
    const implementationId = "inherited-parent";
    const supervisorSessionFile = join(h.root, "sessions", "inherited-supervisor.jsonl");
    const sessionFile = join(h.root, "sessions", "inherited-supervisor", "Inherited.jsonl");
    establishImplementation({
      coordinationDir: h.coordinationDir,
      implementationId,
      supervisorSessionId: "inherited-supervisor-session",
      supervisorSessionFile,
      owner: ownerFromInput(
        {
          generation: 3,
          name: "Inherited",
          agent: OWNER_AGENT,
          runtimeId: "Inherited",
          surface: "Inherited",
          sessionFile,
          sessionId: "Inherited",
          activityFile: null,
          contextStateFile: null,
          task: "Inherited parent fixture.",
          loadout: null,
        },
        1_700_000_000_000,
      ),
    });
    const paths = coordinationPaths(h.coordinationDir, implementationId);
    if (options.stopped) {
      requestStop({
        coordinationDir: h.coordinationDir,
        implementationId,
        supervisorSessionId: "inherited-supervisor-session",
        supervisorSessionFile,
        isSubagentProcess: false,
        reason: "inherited parent durable stop",
        evidence: { checkGaps: ["inherited stop evidence must survive"] },
      });
      for (const state of ["sending", "delivered"] as const) {
        recordStopShutdown({ coordinationDir: h.coordinationDir, implementationId, state, targetSessionFile: sessionFile });
      }
    } else if (options.version === 1) {
      const legacy = JSON.parse(readFileSync(paths.statePath, "utf8"));
      legacy.version = 1;
      delete legacy.execution;
      writeFileSync(paths.statePath, `${JSON.stringify(legacy, null, 2)}\n`, "utf8");
    }
    mkdirSync(paths.checkpointsDir, { recursive: true });
    writeFileSync(join(paths.checkpointsDir, "inherited-checkpoint.md"), "# Inherited checkpoint\n", "utf8");
    return { implementationId, implementationDir: paths.implementationDir };
  }

  for (const fixture of [
    { label: "schema-1", version: 1 as const, stopped: false, execution: "running" },
    { label: "stopped schema-6", version: 6 as const, stopped: true, execution: "stopped" },
  ]) {
    test(`keeps a ${fixture.label} registry of another supervisor byte-identical across establish, spawn, and status`, async () => {
      const h = await createHarness();
      try {
        const inherited = createInheritedFixture(h, fixture);
        const readable = readImplementation(h.coordinationDir, inherited.implementationId);
        assert.equal(readable?.execution.state, fixture.execution);
        const before = snapshotDirectoryTree(inherited.implementationDir);

        const main = await h.addSession({ id: "main", kind: "main" });
        const { owner } = await establishOwner(h, main);
        await spawnChild(h, main, "Unmanaged", OWNER_AGENT);
        assert.ok(!(await status(owner)).details?.error);
        assert.ok(!(await status(main)).details?.error);
        // Neither session is the inherited registry's supervisor or owner.
        assert.equal((await status(main, inherited.implementationId)).details?.code, "forbidden");
        assert.equal((await establish(main, inherited.implementationId)).details?.code, "forbidden");

        assert.deepEqual(snapshotDirectoryTree(inherited.implementationDir), before, "the inherited registry is untouched");
        assert.equal(readImplementation(h.coordinationDir, "impl-1")?.owner?.sessionFile, owner.sessionFile);
      } finally {
        h.dispose();
      }
    });
  }
});

describe("story 2 narrative sample marker", () => {
  let h: Harness;
  let main: FakeSession;

  beforeEach(async () => {
    h = await createHarness();
    main = await h.addSession({ id: "main", kind: "main" });
    await establishOwner(h, main);
  });
  afterEach(() => h.dispose());

  async function acknowledgedStatus(checkpoint: string) {
    acknowledge(h, prepare(h, main), checkpoint);
    const result = await status(main);
    assert.ok(!result.details?.error, text(result));
    return { result, view: okStatus(result).continuation };
  }

  test("story 2: renders a 300-character sample whole and marks a 301-character sample with length and checkpoint path", async () => {
    const atLimitBody = `${"a".repeat(299)}\n`;
    const { result: whole, view: wholeView } = await acknowledgedStatus(atLimitBody);
    assert.equal(wholeView.checkpoint.sample, atLimitBody);
    assert.ok(text(whole).includes(`Narrative sample: ${"a".repeat(299)} \n`), text(whole));
    assert.doesNotMatch(text(whole), /cut at 300/);

    const path = wholeView.checkpoint.path;
    assert.ok(path, "acknowledged checkpoint carries a path");
    writeFileSync(path, `${"a".repeat(300)}\n`, "utf8");
    const cut = await status(main);
    assert.ok(!cut.details?.error, text(cut));
    assert.equal(okStatus(cut).continuation.checkpoint.path, path);
    assert.ok(
      text(cut).includes(
        `Narrative sample: ${"a".repeat(300)}… (cut at 300 of 301 characters; full checkpoint at ${path})`,
      ),
      text(cut),
    );
  });

  test("story 2: shows both (sample truncated) and the 300-character marker for a checkpoint over the 4,096-byte cap", async () => {
    const oversized = "z".repeat(4_096 + 64);
    const { result, view } = await acknowledgedStatus(oversized);
    assert.equal(view.checkpoint.truncated, true);
    assert.ok(text(result).includes("(sample truncated)"), text(result));
    assert.ok(
      text(result).includes(
        `… (cut at 300 of 4096 characters; full checkpoint at ${view.checkpoint.path})`,
      ),
      text(result),
    );
  });

  test("story 2: counts characters after whitespace collapse and leaves a raw-long but collapsed-short sample whole", async () => {
    const rawLongCollapsedCut = `${"a".repeat(150)}\n\n${"b".repeat(150)}`;
    assert.ok(rawLongCollapsedCut.length > 300);
    const { result, view } = await acknowledgedStatus(rawLongCollapsedCut);
    const path = view.checkpoint.path;
    assert.ok(
      text(result).includes(
        `Narrative sample: ${"a".repeat(150)} ${"b".repeat(149)}… (cut at 300 of 302 characters; full checkpoint at ${path})`,
      ),
      text(result),
    );

    const rawLongCollapsedWhole = `${"a".repeat(150)}\n\n\n${"b".repeat(148)}`;
    assert.ok(rawLongCollapsedWhole.length > 300);
    writeFileSync(String(path), `${rawLongCollapsedWhole}\n`, "utf8");
    const whole = await status(main);
    assert.ok(!whole.details?.error, text(whole));
    assert.ok(
      text(whole).includes(`Narrative sample: ${"a".repeat(150)} ${"b".repeat(148)} \n`),
      text(whole),
    );
    assert.doesNotMatch(text(whole), /cut at 300/);
  });

  test("story 2: omits the full-checkpoint clause from the marker when the checkpoint path is null", async () => {
    const { view } = await acknowledgedStatus("x".repeat(301));
    assert.ok(view.checkpoint.path, "status view carries the checkpoint path");
    const withoutPath = continuationStatusText({
      ...view,
      checkpoint: { ...view.checkpoint, path: null },
    });
    assert.ok(withoutPath.includes("… (cut at 300 of 302 characters)"), withoutPath);
    assert.ok(!withoutPath.includes("full checkpoint at"), withoutPath);
  });
});
