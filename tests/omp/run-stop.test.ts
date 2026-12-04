/**
 * Run-wide stop (Blueprint issue #36): one supervisor stop fences every
 * implementation of `blueprint-<slug>` and applies the existing
 * per-implementation stop semantics to each.
 *
 * Seam: the fake omp host. The action is called through `callTool` on the
 * session under test; preconditions (registries, owners, workers, evidence
 * paths) are built through `src/core`, and durable state is asserted through
 * core reads and the shutdown-manifest projection.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import {
  establishImplementation,
  ownerFromInput,
  readImplementation,
  registerWorker,
  type ImplementationState,
  type ShutdownManifest,
  type WorkerRecord,
} from "../../src/core/coordination.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";

function establish(
  h: Harness,
  supervisor: FakeSession,
  implementationId: string,
  ownerId: string,
  ownerSessionFile: string,
) {
  return establishImplementation({
    coordinationDir: h.coordinationDir,
    implementationId,
    supervisorSessionId: supervisor.sessionId,
    supervisorSessionFile: supervisor.sessionFile,
    owner: ownerFromInput(
      {
        generation: 1,
        name: ownerId,
        agent: "mp-orchestrator",
        runtimeId: ownerId,
        surface: ownerId,
        sessionFile: ownerSessionFile,
        sessionId: ownerId,
        activityFile: null,
        contextStateFile: null,
        task: `brief for ${implementationId}`,
        loadout: null,
        ownerIdentity: { agentId: ownerId, sessionFile: ownerSessionFile, runtimeId: `rt-${ownerId}` },
      },
      Date.now(),
    ),
  });
}

function registry(h: Harness, implementationId: string): ImplementationState {
  const state = readImplementation(h.coordinationDir, implementationId);
  assert.ok(state, `registry exists for ${implementationId}`);
  return state;
}

function text(result: { content: Array<{ text: string }> }): string {
  return result.content.map((part) => part.text).join("\n");
}

function registerRunningWorker(h: Harness, implementationId: string, workerId: string): WorkerRecord {
  const worker: WorkerRecord = {
    workerId,
    runId: `call-${workerId}`,
    runtimeId: workerId,
    name: workerId.split(".").at(-1)!,
    agent: "mp-worker",
    task: `bounded task for ${workerId}`,
    surface: null,
    sessionFile: join(h.root, `${implementationId}-${workerId}.jsonl`),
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
    startedAt: Date.now(),
    finishedAt: null,
    lastResultEventId: null,
  };
  registerWorker({ coordinationDir: h.coordinationDir, implementationId, generation: 1, worker });
  return worker;
}

interface Instruction {
  tool: string;
  path: string;
  content: string;
}

interface ImplementationStopDetail {
  implementation: string;
  status: string;
  created: boolean;
  instruction: Instruction | null;
  workersToStop: string[];
  execution: { state: string };
}

function readManifest(h: Harness, implementationId: string): ShutdownManifest {
  const path = join(h.coordinationDir, "implementations", implementationId, "shutdown-manifest.json");
  return JSON.parse(readFileSync(path, "utf8")) as ShutdownManifest;
}

/** Manifests differ only by identity and clock, never by shutdown semantics. */
function normalizeManifest(manifest: ShutdownManifest): ShutdownManifest {
  const copy = structuredClone(manifest);
  copy.implementationId = "<implementation>";
  copy.generatedAt = 0;
  copy.derivedFrom.registryRevision = 0;
  copy.derivedFrom.registryUpdatedAt = 0;
  copy.derivedFrom.stopRequestedAt = 0;
  copy.stop.requestedAt = 0;
  if (copy.owner) {
    copy.owner.name = "<owner>";
    copy.owner.sessionFile = "<owner-session>";
  }
  copy.workerDispositions = copy.workerDispositions.map((worker) => ({
    ...worker,
    workerId: "<worker>",
    runId: "<run>",
    name: "<name>",
    updatedAt: 0,
  }));
  copy.unresolvedWorkerIds = copy.unresolvedWorkerIds.map((worker) => ({
    ...worker,
    workerId: "<worker>",
    runId: "<run>",
    name: "<name>",
  }));
  return copy;
}

describe("run-wide supervisor stop", () => {
  let h: Harness;
  let main: FakeSession;

  beforeEach(async () => {
    h = await createHarness();
    main = await h.addSession({ id: "main", kind: "main" });
  });
  afterEach(() => h.dispose());

  test("fences every implementation of the run and leaves other slugs untouched", async () => {
    const inRun = [
      { id: "blueprint-foo-plan", owner: "PlanOwner" },
      { id: "blueprint-foo-s1-manager", owner: "ManagerOwner" },
      { id: "blueprint-foo-s1-u01", owner: "UnitOwner" },
    ];
    for (const implementation of inRun) {
      establish(h, main, implementation.id, implementation.owner, join(h.root, `${implementation.owner}.jsonl`));
    }
    const otherSlug = "blueprint-bar-plan";
    const sharedPrefix = "blueprint-foobar-plan";
    establish(h, main, otherSlug, "BarOwner", join(h.root, "BarOwner.jsonl"));
    establish(h, main, sharedPrefix, "FoobarOwner", join(h.root, "FoobarOwner.jsonl"));
    const otherRevisions = new Map<string, number>([
      [otherSlug, registry(h, otherSlug).revision],
      [sharedPrefix, registry(h, sharedPrefix).revision],
    ]);

    const stopped = await main.callTool("subagent_handover", {
      action: "stop",
      run: "foo",
      reason: "halt the run",
    });
    assert.ok(!stopped.isError, text(stopped));
    assert.equal(stopped.details?.status, "run-stop-requested");
    assert.equal(stopped.details?.run, "foo");
    assert.equal(stopped.details?.prefix, "blueprint-foo");
    const implementations = stopped.details?.implementations as ImplementationStopDetail[];
    assert.deepEqual(
      implementations.map((entry) => entry.implementation),
      inRun.map((entry) => entry.id),
    );
    for (const [index, entry] of implementations.entries()) {
      assert.equal(entry.status, "stop-requested");
      assert.equal(entry.created, true);
      assert.equal(entry.execution.state, "stopped");
      assert.equal(entry.instruction?.tool, "write");
      assert.equal(entry.instruction?.path, `agent://${inRun[index].owner}`);
      assert.match(entry.instruction?.content ?? "", new RegExp(`STOP REQUESTED for implementation "${entry.implementation}"`));
      assert.ok(text(stopped).includes(entry.instruction!.content), "the combined text carries each exact message");
    }

    for (const implementation of inRun) {
      const current = registry(h, implementation.id);
      assert.equal(current.execution.state, "stopped");
      assert.equal(current.execution.stop?.reason, "halt the run");
    }
    for (const untouched of [otherSlug, sharedPrefix]) {
      const current = registry(h, untouched);
      assert.equal(current.execution.stop, null, `${untouched} is outside the run`);
      assert.equal(current.execution.state, "running");
      assert.equal(current.revision, otherRevisions.get(untouched), `${untouched} was not written`);
    }
  });

  test("fences every run id form and leaves longer slugs untouched", async () => {
    const inRun = [
      "blueprint-foo-plan",
      "blueprint-foo-s1-amendment-q1",
      "blueprint-foo-s1-final-inspection",
      "blueprint-foo-s1-manager",
      "blueprint-foo-s2-u03",
    ];
    const otherRun = [
      "blueprint-foo-bar-plan",
      "blueprint-foo-bar-s1-manager",
      "blueprint-foo-bar-s1-u01",
      "blueprint-foo-bar-s1-amendment-q1",
      "blueprint-foo-bar-s1-final-inspection",
    ];
    for (const implementationId of [...inRun, ...otherRun]) {
      establish(h, main, implementationId, `Owner-${implementationId.slice(10)}`, join(h.root, `${implementationId}.jsonl`));
    }

    const stopped = await main.callTool("subagent_handover", { action: "stop", run: "foo", reason: "halt" });
    assert.ok(!stopped.isError, text(stopped));
    const implementations = stopped.details?.implementations as ImplementationStopDetail[];
    assert.deepEqual(
      implementations.map((entry) => entry.implementation),
      inRun,
    );
    for (const implementationId of inRun) {
      const current = registry(h, implementationId);
      assert.equal(current.execution.state, "stopped", implementationId);
      assert.equal(current.execution.stop?.reason, "halt", implementationId);
    }
    for (const implementationId of otherRun) {
      assert.equal(registry(h, implementationId).execution.stop, null, `${implementationId} belongs to slug foo-bar`);
    }
  });

  test("stops implementations whose ids fit the 64-character limit", async () => {
    const managerSlug = "a".repeat(43);
    const planSlug = "b".repeat(49);
    const managerId = `blueprint-${managerSlug}-s1-manager`;
    const planId = `blueprint-${planSlug}-plan`;
    establish(h, main, managerId, "ManagerOwner", join(h.root, "ManagerOwner.jsonl"));
    establish(h, main, planId, "PlanOwner", join(h.root, "PlanOwner.jsonl"));

    for (const slug of [managerSlug, planSlug]) {
      const stopped = await main.callTool("subagent_handover", { action: "stop", run: slug, reason: "halt" });
      assert.ok(!stopped.isError, text(stopped));
    }
    for (const implementationId of [managerId, planId]) {
      const current = registry(h, implementationId);
      assert.equal(current.execution.state, "stopped", implementationId);
      assert.equal(current.execution.stop?.reason, "halt", implementationId);
    }
  });

  test("each stop message remains a deliverable record for existing stop-delivery recording", async () => {
    const inRun = ["blueprint-foo-plan", "blueprint-foo-s1-u01"];
    for (const [index, implementationId] of inRun.entries()) {
      establish(h, main, implementationId, `Owner${index}`, join(h.root, `Owner${index}.jsonl`));
    }
    const stopped = await main.callTool("subagent_handover", { action: "stop", run: "foo", reason: "halt" });
    const implementations = stopped.details?.implementations as ImplementationStopDetail[];

    for (const [index, entry] of implementations.entries()) {
      const write = {
        toolName: "write",
        toolCallId: `tc-stop-${index}`,
        input: { path: entry.instruction!.path, content: entry.instruction!.content },
      };
      assert.equal(await main.fire("tool_call", write), undefined);
      assert.equal(registry(h, entry.implementation).execution.shutdown?.state, "sending", entry.implementation);
      await main.fire("tool_result", { ...write, content: [{ type: "text", text: "sent" }], isError: false });
      assert.equal(registry(h, entry.implementation).execution.shutdown?.state, "delivered", entry.implementation);
    }
  });

  test("produces the same shutdown manifest as a per-implementation stop", async () => {
    const worktree = join(h.root, "worktrees", "unit");
    const checkpoint = join(h.root, "checkpoints", "unit.md");
    mkdirSync(worktree, { recursive: true });
    writeFileSync(join(worktree, "dirty.ts"), "// uncommitted\n");
    mkdirSync(join(h.root, "checkpoints"), { recursive: true });
    writeFileSync(checkpoint, "# checkpoint\n");
    for (const [implementationId, owner] of [
      ["blueprint-foo-s1-u01", "RunOwner"],
      ["blueprint-bar-s1-u01", "SingleOwner"],
    ] as const) {
      establish(h, main, implementationId, owner, join(h.root, `${owner}.jsonl`));
    }
    registerRunningWorker(h, "blueprint-foo-s1-u01", "RunOwner.Unit");
    registerRunningWorker(h, "blueprint-bar-s1-u01", "SingleOwner.Unit");

    const evidence = {
      candidates: [
        { ref: "candidate-1", integrated: false, note: "unintegrated work" },
        { ref: "candidate-0", integrated: true },
      ],
      dirty_worktrees: [{ path: worktree, detail: "uncommitted change" }],
      check_gaps: ["final suite not rerun"],
      review_gaps: ["Spec review pending"],
    };
    const runStopped = await main.callTool("subagent_handover", {
      action: "stop",
      run: "foo",
      reason: "halt the run",
      ...evidence,
    });
    assert.ok(!runStopped.isError, text(runStopped));
    const single = await main.callTool("subagent_handover", {
      action: "stop",
      implementation: "blueprint-bar-s1-u01",
      reason: "halt the run",
      ...evidence,
    });
    assert.ok(!single.isError, text(single));
    assert.equal(single.details?.status, "stop-requested");

    const runManifest = readManifest(h, "blueprint-foo-s1-u01");
    const singleManifest = readManifest(h, "blueprint-bar-s1-u01");
    assert.equal(runManifest.kind, "incomplete");
    assert.equal(singleManifest.kind, "incomplete");
    assert.deepEqual(normalizeManifest(runManifest), normalizeManifest(singleManifest));

    // Preservation: no stop path removes worktrees, checkpoints, or files.
    assert.ok(existsSync(worktree), "worktree still exists");
    assert.ok(existsSync(join(worktree, "dirty.ts")), "dirty worktree content still exists");
    assert.ok(existsSync(checkpoint), "checkpoint still exists");
  });

  test("removes no git worktree, branch, or checkpoint", async () => {
    const repo = join(h.root, "repo");
    mkdirSync(repo, { recursive: true });
    const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
    const git = (...args: string[]) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", env });
    assert.equal(git("init", "-q", "-b", "main", ".").status, 0);
    writeFileSync(join(repo, "a.txt"), "base\n");
    assert.equal(git("add", "a.txt").status, 0);
    assert.equal(git("config", "user.email", "test@example.com").status, 0);
    assert.equal(git("config", "user.name", "Test").status, 0);
    assert.equal(git("commit", "-qm", "init").status, 0);
    assert.equal(git("branch", "bm/run").status, 0);
    const linked = join(h.root, "linked-worktree");
    assert.equal(git("worktree", "add", "-q", linked, "bm/run").status, 0);
    const checkpoint = join(linked, "checkpoint.md");
    writeFileSync(checkpoint, "# checkpoint\n");

    establish(h, main, "blueprint-foo-s1-u01", "UnitOwner", join(h.root, "UnitOwner.jsonl"));
    const stopped = await main.callTool("subagent_handover", {
      action: "stop",
      run: "foo",
      reason: "halt",
      dirty_worktrees: [{ path: linked, detail: "uncommitted checkpoint" }],
    });
    assert.ok(!stopped.isError, text(stopped));
    assert.equal(git("rev-parse", "--verify", "refs/heads/bm/run").status, 0, "branch still exists");
    assert.ok(existsSync(checkpoint), "checkpoint file still exists");
    assert.ok(git("worktree", "list", "--porcelain").stdout.includes(linked), "linked worktree still registered");
  });

  test("repeating the run stop preserves the original intent and issues no second message", async () => {
    establish(h, main, "blueprint-foo-plan", "PlanOwner", join(h.root, "PlanOwner.jsonl"));
    establish(h, main, "blueprint-foo-s1-u01", "UnitOwner", join(h.root, "UnitOwner.jsonl"));
    await main.callTool("subagent_handover", { action: "stop", run: "foo", reason: "first" });
    const original = registry(h, "blueprint-foo-plan").execution.stop;

    const repeat = await main.callTool("subagent_handover", { action: "stop", run: "foo", reason: "second" });
    assert.ok(!repeat.isError, text(repeat));
    assert.equal(repeat.details?.status, "run-stop-preserved");
    const implementations = repeat.details?.implementations as ImplementationStopDetail[];
    assert.deepEqual(
      implementations.map((entry) => entry.status),
      ["stop-preserved", "stop-preserved"],
    );
    assert.ok(implementations.every((entry) => entry.created === false && entry.instruction === null));
    assert.doesNotMatch(text(repeat), /write agent:\/\//);
    const afterRepeat = registry(h, "blueprint-foo-plan").execution.stop;
    assert.equal(afterRepeat?.requestedAt, original?.requestedAt);
    assert.equal(afterRepeat?.reason, "first");
  });

  test("a run stop adds a newly created implementation next to one already stopped", async () => {
    establish(h, main, "blueprint-foo-plan", "PlanOwner", join(h.root, "PlanOwner.jsonl"));
    establish(h, main, "blueprint-foo-s1-u01", "UnitOwner", join(h.root, "UnitOwner.jsonl"));
    const single = await main.callTool("subagent_handover", {
      action: "stop",
      implementation: "blueprint-foo-plan",
      reason: "planning finished",
    });
    assert.ok(!single.isError, text(single));

    const run = await main.callTool("subagent_handover", { action: "stop", run: "foo", reason: "halt the run" });
    assert.ok(!run.isError, text(run));
    assert.equal(run.details?.status, "run-stop-requested");
    const implementations = run.details?.implementations as ImplementationStopDetail[];
    assert.deepEqual(
      implementations.map((entry) => `${entry.implementation}:${entry.status}`),
      ["blueprint-foo-plan:stop-preserved", "blueprint-foo-s1-u01:stop-requested"],
    );
    assert.equal(registry(h, "blueprint-foo-plan").execution.stop?.reason, "planning finished");
    assert.equal(registry(h, "blueprint-foo-s1-u01").execution.stop?.reason, "halt the run");
  });
});

describe("run-wide stop refusals", () => {
  let h: Harness;
  let main: FakeSession;

  beforeEach(async () => {
    h = await createHarness();
    main = await h.addSession({ id: "main", kind: "main" });
  });
  afterEach(() => h.dispose());

  test("refuses a slug that matches nothing, an invalid slug, and a combined implementation selector", async () => {
    establish(h, main, "blueprint-foo-plan", "PlanOwner", join(h.root, "PlanOwner.jsonl"));

    const missing = await main.callTool("subagent_handover", { action: "stop", run: "absent" });
    assert.equal(missing.isError, true);
    assert.equal(missing.details?.code, "not-found");
    assert.match(text(missing), /nothing was changed/i);

    for (const run of ["", "-foo", "foo/bar", "foo bar", "foo*", ".foo"]) {
      const invalid = await main.callTool("subagent_handover", { action: "stop", run });
      assert.equal(invalid.isError, true, JSON.stringify(run));
      assert.equal(invalid.details?.code, "invalid", JSON.stringify(run));
    }

    // Any slug whose ids are valid implementation ids is accepted.
    establish(h, main, "blueprint-MVP_v2-plan", "MvpOwner", join(h.root, "MvpOwner.jsonl"));
    const mixedCase = await main.callTool("subagent_handover", { action: "stop", run: "MVP_v2" });
    assert.ok(!mixedCase.isError, text(mixedCase));
    assert.equal(registry(h, "blueprint-MVP_v2-plan").execution.stop?.requestedAt !== undefined, true);

    // 49 characters is the longest slug whose shortest run id (blueprint-<slug>-plan) fits 64.
    const maxSlug = await main.callTool("subagent_handover", { action: "stop", run: "a".repeat(49) });
    assert.equal(maxSlug.isError, true);
    assert.equal(maxSlug.details?.code, "not-found");
    const oversizedSlug = await main.callTool("subagent_handover", { action: "stop", run: "a".repeat(50) });
    assert.equal(oversizedSlug.isError, true);
    assert.equal(oversizedSlug.details?.code, "invalid");
    assert.match(text(oversizedSlug), /49/);

    // A slug is never a literal id prefix: this names blueprint-blueprint-foo.
    const literalId = await main.callTool("subagent_handover", { action: "stop", run: "blueprint-foo" });
    assert.equal(literalId.isError, true);
    assert.equal(literalId.details?.code, "not-found");

    const combined = await main.callTool("subagent_handover", {
      action: "stop",
      run: "foo",
      implementation: "blueprint-foo-plan",
    });
    assert.equal(combined.isError, true);
    assert.equal(combined.details?.code, "invalid");
    assert.equal(registry(h, "blueprint-foo-plan").execution.stop, null, "nothing was stopped");
  });

  test("refuses the whole call before writing when an implementation of the run is not supervised here", async () => {
    establish(h, main, "blueprint-foo-s1-u01", "UnitOwner", join(h.root, "UnitOwner.jsonl"));
    const foreignSupervisor = await h.addSession({ id: "main-foreign", kind: "main" });
    establish(h, foreignSupervisor, "blueprint-foo-plan", "ForeignOwner", join(h.root, "ForeignOwner.jsonl"));
    const localRevision = registry(h, "blueprint-foo-s1-u01").revision;

    const refused = await main.callTool("subagent_handover", { action: "stop", run: "foo", reason: "halt" });
    assert.equal(refused.isError, true);
    assert.equal(refused.details?.code, "forbidden");
    assert.match(text(refused), /blueprint-foo-plan/);
    assert.match(text(refused), /nothing was changed/i);
    assert.equal(registry(h, "blueprint-foo-s1-u01").revision, localRevision, "no partial stop was written");
    assert.equal(registry(h, "blueprint-foo-plan").execution.stop, null);
  });

  test("refuses a non-supervisor caller without stopping the run", async () => {
    const owner = await h.addSession({ id: "PlanOwner", kind: "sub", parent: main });
    establish(h, main, "blueprint-foo-plan", owner.agentId, owner.sessionFile);
    establish(h, main, "blueprint-foo-s1-u01", "UnitOwner", join(h.root, "UnitOwner.jsonl"));

    const refused = await owner.callTool("subagent_handover", { action: "stop", run: "foo", reason: "self stop" });
    assert.equal(refused.isError, true);
    assert.equal(refused.details?.code, "forbidden");
    for (const implementationId of ["blueprint-foo-plan", "blueprint-foo-s1-u01"]) {
      assert.equal(registry(h, implementationId).execution.stop, null);
    }
  });
});
