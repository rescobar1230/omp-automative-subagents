/**
 * Continuation, verification, mandate and restart core tests (slice T3).
 *
 * Ports pi `test/phase3-coordination.test.mjs` 4146–6132 with the fixtures it
 * needs from 67–240 (plus the stop/manifest helpers from 2474–2488 and
 * 3006–3012). Pane cleanup (6132–6385) is dropped: omp has no panes.
 *
 * Seam: `src/core` exports against temp coordination dirs and the real
 * filesystem. The two race cases spawn independent node processes (tsx instead
 * of pi's Jiti) that share one registry.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import * as coordinationModule from "../../src/core/coordination.ts";
import type {
  CoordinationIo,
  EstablishOwnerInput,
  ImplementationState,
  MandateBaseline,
  OwnerLease,
  PendingEvent,
  ShutdownEvidenceInput,
  WorkerRecord,
} from "../../src/core/coordination.ts";
import * as projectionModule from "../../src/core/projection.ts";
import type { SubagentLoadout } from "../../src/core/session.ts";
import * as verification from "../../src/core/verification.ts";
import type {
  CandidateSnapshot,
  CandidateSnapshotRef,
  VerificationLedger,
  VerificationRecordInput,
} from "../../src/core/verification.ts";
import { mergeModuleNamespaces, withTempDir } from "./helpers.ts";

const coordination = mergeModuleNamespaces({ coordination: coordinationModule, projection: projectionModule });

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const COORDINATION_PATH = join(REPO_ROOT, "src/core/coordination.ts");

// ── Fixtures (pi coord 67–240, trimmed to what these cases use) ──────────────

const IMPLEMENTATION = "impl-one";
const SUPERVISOR = "supervisor-session-a";

/** A complete, versioned saved sandbox. Model/thinking are load-bearing. */
function completeLoadout(): SubagentLoadout {
  return {
    agent: "orchestrator",
    toolAllowlist: "read,write,edit,bash,grep,find,ls",
    model: "openai/gpt-6.1-sol",
    thinking: "medium",
    systemPromptMode: "append",
    identity: "You are a test orchestrator.",
    spawnable: ["specialist"],
    autoExit: true,
    cwd: "/tmp/phase3-project",
    agentDir: "/tmp/phase3-agent-dir",
  };
}

function withRoot<T>(run: (root: string) => T | Promise<T>): Promise<T> {
  return withTempDir("core-continuation", run);
}

function coordDir(root: string): string {
  return join(root, "coord");
}

function statePath(root: string, implementationId = IMPLEMENTATION): string {
  return join(coordDir(root), "implementations", implementationId, "state.json");
}

function makeOwner(root: string, generation: number, overrides: Partial<EstablishOwnerInput> = {}): OwnerLease {
  return coordination.ownerFromInput(
    {
      generation,
      name: `orch-g${generation}`,
      agent: "orchestrator",
      runtimeId: `rt-g${generation}`,
      surface: `%${generation}`,
      sessionFile: join(root, "sessions", `orch-g${generation}.jsonl`),
      sessionId: `session-g${generation}`,
      activityFile: join(root, "activity", `g${generation}.json`),
      contextStateFile: null,
      task: "Approved brief: continue the implementation.",
      loadout: completeLoadout(),
      ...overrides,
    },
    1_700_000_000_000 + generation,
  );
}

function establishRegistry(root: string): ImplementationState {
  return coordination.establishImplementation({
    coordinationDir: coordDir(root),
    implementationId: IMPLEMENTATION,
    supervisorSessionId: SUPERVISOR,
    supervisorSessionFile: join(root, "sessions", "supervisor.jsonl"),
    owner: makeOwner(root, 1),
  });
}

function read(root: string, implementationId = IMPLEMENTATION): ImplementationState {
  const state = coordination.readImplementation(coordDir(root), implementationId);
  assert.ok(state, `registry "${implementationId}" exists`);
  return state;
}

function begin(root: string): ImplementationState {
  return coordination.beginHandover({
    coordinationDir: coordDir(root),
    implementationId: IMPLEMENTATION,
    supervisorSessionId: SUPERVISOR,
    isSubagentProcess: false,
    reason: "test handover",
  });
}

function acknowledge(root: string, options: { checkpoint?: string } = {}) {
  const current = read(root);
  return coordination.recordReadyAck({
    coordinationDir: coordDir(root),
    implementationId: IMPLEMENTATION,
    generation: current.owner!.generation,
    handoverId: current.handover!.id,
    checkpoint: options.checkpoint ?? "# Checkpoint\n\n- stage: coordination-test\n",
    summary: "coordination test",
    pendingWork: "finish the remaining test slice",
  });
}

function commit(root: string): ImplementationState {
  const current = read(root);
  return coordination.commitHandover({
    coordinationDir: coordDir(root),
    implementationId: IMPLEMENTATION,
    supervisorSessionId: SUPERVISOR,
    isSubagentProcess: false,
    handoverId: current.handover!.id,
    expectedFromGeneration: current.handover!.fromGeneration,
    toOwner: makeOwner(root, current.handover!.toGeneration),
  });
}

function adopt(root: string) {
  const current = read(root);
  return coordination.adoptGeneration({
    coordinationDir: coordDir(root),
    implementationId: IMPLEMENTATION,
    generation: current.handover!.toGeneration,
    handoverId: current.handover!.id,
    sessionFile: current.owner!.sessionFile,
    sessionId: current.owner!.sessionId,
    surface: current.owner!.surface,
  });
}

function runningWorker(generation: number, workerId: string, overrides: Partial<WorkerRecord> = {}): WorkerRecord {
  return {
    workerId,
    runId: `run-${workerId}`,
    runtimeId: `rt-${workerId}`,
    name: workerId,
    agent: "specialist",
    task: `task for ${workerId}`,
    surface: `%w-${workerId}`,
    sessionFile: `/tmp/phase3-workers/${workerId}.jsonl`,
    sessionId: `worker-session-${workerId}`,
    activityFile: `/tmp/phase3-workers/${workerId}.activity.json`,
    contextStateFile: null,
    loadout: completeLoadout(),
    status: "running",
    ownerGeneration: generation,
    spawnedByWorkerId: null,
    interactive: true,
    cli: null,
    sentinelFile: null,
    entryCountAtRunStart: 0,
    startedAt: 1_700_000_000_000,
    finishedAt: null,
    lastResultEventId: null,
    ...overrides,
  };
}

type EventInput = Parameters<typeof coordination.ensureEvent>[0]["event"];

function resultEvent(overrides: Partial<EventInput> = {}): EventInput {
  return {
    id: "result:w-one:run-w-one",
    kind: "result",
    workerId: "w-one",
    name: "w-one",
    runId: "run-w-one",
    ownerGeneration: 1,
    payload: { summary: "worker finished", exitCode: 0 },
    ...overrides,
  };
}

function expectError(fn: () => unknown, code: string) {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, `expected a CoordinationError with code "${code}", but nothing was thrown`);
  const error = thrown as { name?: unknown; code?: unknown; message?: string };
  assert.equal(error.name, "CoordinationError");
  assert.equal(error.code, code, error.message);
  return thrown;
}

/** Mutate the registry under its lock; the fixture always exists. */
function mutate(root: string, mutator: (state: ImplementationState) => ImplementationState): void {
  coordination.mutateImplementation(coordDir(root), IMPLEMENTATION, (state) => {
    assert.ok(state);
    return mutator(state);
  });
}

// Stop and manifest helpers (pi coord 2474–2488, 3006–3012).

function supervisorFile(root: string): string {
  return join(root, "sessions", "supervisor.jsonl");
}

function stopRegistry(root: string, options: { reason?: string; evidence?: ShutdownEvidenceInput } = {}) {
  return coordination.requestStop({
    coordinationDir: coordDir(root),
    implementationId: IMPLEMENTATION,
    supervisorSessionId: SUPERVISOR,
    supervisorSessionFile: supervisorFile(root),
    isSubagentProcess: false,
    ...(options.reason === undefined ? {} : { reason: options.reason }),
    ...(options.evidence === undefined ? {} : { evidence: options.evidence }),
  });
}

function git(cwd: string, ...args: string[]) {
  return spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
}

/** A fresh git worktree with one committed candidate (pi's inline git setup). */
function initWorktree(worktree: string, files: Record<string, string>, message = "candidate"): void {
  mkdirSync(worktree, { recursive: true });
  assert.equal(git(worktree, "init", "-q", "-b", "main").status, 0);
  assert.equal(git(worktree, "config", "user.email", "test@example.com").status, 0);
  assert.equal(git(worktree, "config", "user.name", "Test").status, 0);
  for (const [path, content] of Object.entries(files)) writeFileSync(join(worktree, path), content);
  assert.equal(git(worktree, "add", ".").status, 0);
  assert.equal(git(worktree, "commit", "-q", "-m", message).status, 0);
}

/** Run `script` in an independent node process with the TypeScript loader. */
function runChildScript(script: string, args: string[], label: string): Promise<Record<string, unknown>> {
  // Executor form: tsconfig targets ES2023, whose lib has no Promise.withResolvers.
  let resolve!: (value: Record<string, unknown>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<Record<string, unknown>>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  const child = spawn(process.execPath, ["--import", "tsx", script, ...args], {
    cwd: REPO_ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.on("error", reject);
  child.on("close", (code) => {
    if (code !== 0) {
      reject(new Error(`child ${label} exited ${code}: ${stderr}`));
      return;
    }
    try {
      resolve(JSON.parse(stdout));
    } catch (error) {
      reject(new Error(`child ${label} produced unparsable output ${stdout}: ${String(error)}`));
    }
  });
  return promise;
}

function mandatePacket(tag: string, nextAction: string) {
  return {
    briefRef: `brief.md#${tag}`,
    frontierRef: `frontier/${tag}`,
    frontierContractIds: ["contract-core"],
    contracts: [{ id: "contract-core", revision: "r1" }],
    decisions: ["decision-keep-stop-precedence"],
    unresolvedChoices: [],
    integrated: [],
    candidates: [],
    assignments: [],
    nextActions: [nextAction],
    exclusions: ["no push or unrelated work"],
  };
}

// ── Reconciled continuation view (#4) ───────────────────────────────────────

describe("reconciled continuation view", () => {
  it("labels routing, approval, candidate evidence, and narrative authorities with freshness", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const state = read(root);
      const view = coordination.projectContinuation(state);

      assert.equal(view.view, "continuation");
      assert.equal(view.implementationId, IMPLEMENTATION);
      assert.equal(view.authority.routing, "registry");
      assert.equal(view.authority.approval, "not-implemented");
      assert.equal(view.authority.candidateEvidence, "supervisor-provided-unverified");
      assert.equal(view.authority.narrative, "explanatory-only");
      assert.match(view.authority.note, /sole routing\/ownership authority/i);

      // Freshness is declared, not implied: one registry read plus a bounded
      // external read and an explicit non-atomic snapshot marker.
      assert.equal(view.freshness.snapshot, "single-registry-read");
      assert.equal(view.freshness.atomic, false);
      assert.equal(view.freshness.registryRevision, state.revision);
      assert.equal(view.freshness.registryUpdatedAt, state.updatedAt);
      assert.equal(view.freshness.concurrentChange, "none");
      assert.equal(view.freshness.recheck.registryRevision, state.revision);
      assert.equal(view.freshness.recheck.implementationId, IMPLEMENTATION);
      assert.equal(view.freshness.recheck.error, null);

      // Routing/ownership comes from the registry; liveness is explicitly not
      // claimed from a recorded status.
      assert.equal(view.execution.state, "running");
      assert.equal(view.execution.fenced, false);
      assert.ok(view.ownership);
      assert.equal(view.ownership.generation, 1);
      assert.equal(view.ownership.status, "active");
      assert.equal(view.ownership.recordedStatusIsNotLiveness, true);

      // Approval authority is a separate, not-yet-implemented slice.
      assert.equal(view.approval.authority, "none");
      assert.equal(view.approval.implemented, false);
      assert.equal(view.approval.dispatchAuthorized, false);
      assert.equal(view.approval.requiresFreshAuthorization, false);
      assert.match(view.approval.note, /does not grant|not implemented/i);

      // No checkpoint is fabricated.
      assert.equal(view.checkpoint.state, "no-checkpoint");
      assert.equal(view.checkpoint.generation, null);
      assert.equal(view.checkpoint.sample, null);
      assert.equal(view.checkpoint.stale, false);
      assert.equal(view.checkpoint.stopRelation, "no-stop");

      // Recorded inventory only; absence of a live process is never inferred.
      assert.equal(view.workers.authority, "registry-recorded-inventory");
      assert.equal(view.workers.count, 0);
      assert.equal(view.workers.omitted, 0);
      assert.equal(view.workers.liveProof, "none");
      assert.deepEqual(view.workers.items, []);
      assert.equal(view.events.pending, 0);

      // Candidate evidence is absent, not "verified clean".
      assert.equal(view.candidateEvidence.authority, "supervisor-provided-unverified");
      assert.equal(view.candidateEvidence.available, false);
      assert.deepEqual(view.candidateEvidence.candidates, { integrated: [], unintegrated: [] });
      assert.deepEqual(view.candidateEvidence.dirtyWorktrees, []);
      assert.equal(view.narrative.authority, "explanatory-only");
      assert.equal(view.narrative.checkpoint, null);
    });
  });

  it("selects the latest acknowledged generation checkpoint from registry evidence, not filename mtime", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const prepared = begin(root);
      const first = acknowledge(root, { checkpoint: "# Generation one checkpoint\n\ncontinue the old repair\n" });
      assert.equal(first.checkpointPath, prepared.handover!.checkpointPath);

      const firstView = coordination.projectContinuation(read(root));
      assert.equal(firstView.checkpoint.state, "present");
      assert.equal(firstView.checkpoint.source, "current-owner-ready");
      assert.equal(firstView.checkpoint.generation, 1);
      assert.equal(firstView.checkpoint.handoverId, prepared.handover!.id);
      assert.equal(firstView.checkpoint.path, prepared.handover!.checkpointPath);
      assert.ok(firstView.checkpoint.bytes! > 0);
      assert.equal(firstView.checkpoint.truncated, false);
      assert.match(firstView.checkpoint.sample!, /Generation one checkpoint/);
      assert.equal(firstView.checkpoint.stopRelation, "no-stop");
      assert.equal(firstView.checkpoint.stale, false);
      assert.equal(firstView.narrative.checkpoint!.generation, 1);
      assert.equal(firstView.narrative.checkpoint!.summary, "coordination test");
      assert.equal(firstView.narrative.checkpoint!.pendingWork, "finish the remaining test slice");

      commit(root);
      adopt(root);
      const secondPrepared = begin(root);
      acknowledge(root, { checkpoint: "# Generation two checkpoint\n\nlatest instructions\n" });

      // Touch the older checkpoint so its file mtime is newer. Selection must
      // follow registry acknowledgement generation, not directory metadata.
      const future = new Date(Date.now() + 60_000);
      utimesSync(first.checkpointPath, future, future);

      const view = coordination.projectContinuation(read(root));
      assert.equal(view.checkpoint.generation, 2);
      assert.equal(view.checkpoint.handoverId, secondPrepared.handover!.id);
      assert.match(view.checkpoint.sample!, /Generation two checkpoint/);
      assert.doesNotMatch(view.checkpoint.sample!, /Generation one checkpoint/);
      assert.equal(view.narrative.checkpoint!.generation, 2);

      // The sample is bounded even when the durable checkpoint is larger.
      const large = "# Large\n" + "x".repeat(10_000);
      acknowledge(root, { checkpoint: large });
      const bounded = coordination.projectContinuation(read(root));
      assert.equal(bounded.checkpoint.truncated, true);
      assert.ok(Buffer.byteLength(bounded.checkpoint.sample!, "utf8") <= 4_096);
      assert.ok(bounded.checkpoint.bytes! >= 10_000);
      assert.ok(bounded.checkpoint.sample!.length < large.length);
    });
  });

  it("retains the most recent generation checkpoint across successive handovers", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      begin(root);
      acknowledge(root, { checkpoint: "# Generation one\n\nnarrative one\n" });
      commit(root);
      adopt(root);
      begin(root);
      acknowledge(root, { checkpoint: "# Generation two\n\nnarrative two\n" });
      commit(root);
      adopt(root);
      // Generation three is only prepared; no new checkpoint has been written.
      begin(root);

      const view = coordination.projectContinuation(read(root));
      assert.equal(view.checkpoint.generation, 2);
      assert.equal(view.checkpoint.state, "present");
      assert.match(view.checkpoint.sample!, /Generation two/);
      assert.equal(view.narrative.checkpoint!.generation, 2);
      assert.equal(view.checkpoint.stopRelation, "no-stop");
    });
  });

  it("includes bounded shutdown accounting with explicit unresolved workers", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      coordination.registerWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        worker: runningWorker(1, "w-live"),
      });
      coordination.registerWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        worker: runningWorker(1, "w-finished", { status: "finished", finishedAt: Date.now() }),
      });
      stopRegistry(root, { reason: "accounting view" });
      const state = read(root);
      assert.equal(state.execution.state, "stop_requested", "a running worker keeps accounting incomplete");

      const view = coordination.projectContinuation(state);
      assert.ok(view.shutdown, "the continuation view includes shutdown accounting");
      assert.equal(view.shutdown.authority, "registry");
      assert.equal(view.shutdown.kind, "incomplete");
      assert.equal(view.shutdown.unresolvedCount, 1);
      assert.deepEqual(
        view.shutdown.unresolved.map((entry) => entry.name),
        ["w-live"],
      );
      assert.equal(view.shutdown.dispositions.length, 2);
      assert.equal(view.shutdown.dispositions.find((entry) => entry.name === "w-finished")!.disposition, "terminal");
      assert.equal(view.shutdown.projection.freshness, "current");
      assert.equal(view.shutdown.projection.registryRevision, state.revision);
      assert.match(view.shutdown.note, /silence is not completion|not completion/i);
      assert.equal(view.candidateEvidence.accountingRecorded, true);
      assert.equal(view.candidateEvidence.available, false, "no candidate refs means candidate evidence is unknown");
      assert.match(view.candidateEvidence.limitations.join(" "), /no candidate records/i);
    });
  });

  it("labels retained-event timestamps as non-monotonic while registry revision stays authoritative", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      coordination.ensureEvent({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        event: resultEvent({ id: "result:w-old:run-old", createdAt: 1_700_000_002_000 }),
      });
      coordination.ensureEvent({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        event: resultEvent({
          id: "result:w-new:run-new",
          workerId: "w-new",
          name: "w-new",
          runId: "run-new",
          createdAt: 1_700_000_003_000,
        }),
      });
      const state = read(root);
      const before = coordination.projectContinuation(state);
      assert.equal(before.freshness.retainedEventMaxCreatedAt, 1_700_000_003_000);
      assert.equal(before.freshness.eventTimestampIsMonotonic, false);
      assert.equal(before.freshness.registryRevision, state.revision);

      // Simulate bounded-history pruning of the newest retained event. The
      // max retained timestamp can regress; the registry revision cannot.
      const prunedState = {
        ...state,
        events: state.events.filter((event: PendingEvent) => event.id !== "result:w-new:run-new"),
      };
      const after = coordination.projectContinuation(prunedState);
      assert.equal(after.freshness.retainedEventMaxCreatedAt, 1_700_000_002_000);
      assert.equal(after.freshness.registryRevision, state.revision, "revision remains the authoritative marker");
      assert.equal(after.freshness.eventTimestampIsMonotonic, false);
      assert.match(after.freshness.note, /not.*monotonic|retained/i);
    });
  });

  it("bounds shutdown accounting items consistently and reports omitted counts", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      mutate(root, (state) => {
        for (let index = 0; index < 25; index += 1) {
          state.workers[`w-${index}`] = runningWorker(1, `w-${index}`);
        }
        return state;
      });
      stopRegistry(root, { reason: "bounded accounting" });
      const state = read(root);
      assert.equal(state.execution.state, "stop_requested");

      const status = coordination.projectStatus(state);
      const accounting = status.execution.shutdownAccounting!;
      assert.equal(accounting.unresolvedCount, 25);
      assert.equal(accounting.unresolved.length, 20);
      assert.equal(accounting.unresolvedOmitted, 5);
      assert.equal(accounting.dispositions.length, 20);
      assert.equal(accounting.dispositionsOmitted, 5);

      const view = coordination.projectContinuation(state);
      assert.ok(view.shutdown);
      assert.equal(view.shutdown.unresolvedCount, 25);
      assert.equal(view.shutdown.unresolved.length, 20);
      assert.equal(view.shutdown.unresolvedOmitted, 5);
      assert.equal(view.shutdown.dispositions.length, 20);
      assert.equal(view.shutdown.dispositionsOmitted, 5);
      assert.equal(view.shutdown.kind, "incomplete");
    });
  });

  it("bounds pathological display identifiers, paths, and errors in status and continuation", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const long = (label: string, length = 5_000) => label + "x".repeat(length);
      const workerId = long("w-");
      coordination.registerWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        worker: runningWorker(1, workerId, {
          runId: long("run-"),
          name: long("worker-"),
          sessionFile: long("/tmp/session-"),
          surface: long("%"),
        }),
      });
      begin(root);
      const acknowledged = acknowledge(root, { checkpoint: "# pathological\n" });
      coordination.ensureEvent({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        event: resultEvent({
          id: long("result:"),
          workerId,
          name: long("event-"),
          runId: long("run-event-"),
        }),
      });
      mutate(root, (state) => {
        const owner = state.owner!;
        const handover = state.handover!;
        owner.name = long("owner-");
        owner.sessionFile = long("/tmp/owner-");
        handover.id = long("handover-");
        handover.checkpointPath = long(join(dirname(acknowledged.checkpointPath), "path-"));
        handover.readyAck!.handoverId = long("ack-");
        handover.readyAck!.checkpointPath = long(join(dirname(acknowledged.checkpointPath), "ack-"));
        owner.ready!.handoverId = handover.readyAck!.handoverId;
        owner.ready!.checkpointPath = handover.readyAck!.checkpointPath;
        state.events[0]!.lastError = long("event-error-");
        state.lastError = { code: long("code-"), message: long("message-"), at: Date.now() };
        state.runtimeError = {
          generation: 1,
          sessionFile: long("/tmp/runtime-"),
          runtimeId: long("runtime-"),
          phase: long("phase-"),
          message: long("runtime-message-"),
          at: Date.now(),
        };
        return state;
      });
      stopRegistry(root, {
        reason: "pathological bounds",
        evidence: { candidates: [{ ref: "r".repeat(500), integrated: false }] },
      });
      mutate(root, (state) => {
        const entry = state.shutdown!.workers[0]!;
        entry.workerId = long("shutdown-worker-");
        entry.runId = long("shutdown-run-");
        entry.name = long("shutdown-name-");
        return state;
      });

      const state = read(root);
      const status = coordination.projectStatus(state);
      const view = coordination.projectContinuation(state);
      const strings: Array<{ path: string; value: string }> = [];
      const visit = (value: unknown, path = ""): void => {
        if (typeof value === "string") strings.push({ path, value });
        else if (Array.isArray(value)) value.forEach((entry, index) => visit(entry, `${path}[${index}]`));
        else if (value && typeof value === "object") {
          for (const [key, entry] of Object.entries(value)) visit(entry, path ? `${path}.${key}` : key);
        }
      };
      visit(status, "status");
      visit(view, "view");
      assert.ok(strings.length > 0);
      const longest = strings.reduce((worst, entry) => (entry.value.length > worst.value.length ? entry : worst));
      assert.equal(
        longest.value.length <= 4_096,
        true,
        `all display strings are bounded; longest is ${longest.path} (${longest.value.length})`,
      );

      const accounting = status.execution.shutdownAccounting!;
      assert.equal(status.owner!.name.length <= 401, true);
      assert.equal(status.owner!.sessionFile.length <= 401, true);
      assert.equal(status.handoverId!.length <= 401, true);
      assert.equal(status.workers[0]!.workerId.length <= 401, true);
      assert.equal(status.workers[0]!.runId.length <= 401, true);
      assert.equal(status.events.recent[0]!.id.length <= 401, true);
      assert.equal(status.events.recent[0]!.lastError!.length <= 401, true);
      assert.equal(accounting.unresolved[0]!.workerId.length <= 401, true);
      assert.equal(accounting.dispositions[0]!.runId.length <= 401, true);
      assert.equal(accounting.identitiesTruncated, true);

      assert.equal(view.workers.items[0]!.workerId.length <= 401, true);
      assert.equal(view.workers.items[0]!.runId.length <= 401, true);
      assert.equal(view.workers.identitiesTruncated, true);
      assert.equal(view.checkpoint.handoverId!.length <= 401, true);
      assert.equal(view.checkpoint.path!.length <= 401, true);
      assert.equal(view.checkpoint.error!.length <= 401, true);
      assert.equal(view.events.recent[0]!.id.length <= 401, true);
      assert.equal(view.shutdown!.unresolved[0]!.workerId.length <= 401, true);
      assert.equal(view.shutdown!.identitiesTruncated, true);
      assert.equal(view.candidateEvidence.manifestProjection!.error!.length <= 401, true);
      assert.equal(view.narrative.checkpoint!.handoverId!.length <= 401, true);
    });
  });

  it("lets newer durable stop evidence win over checkpoint narrative without parsing its prose", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      begin(root);
      acknowledge(root, { checkpoint: "# Continue repairing\n\nresume the implementation\n" });
      stopRegistry(root, { reason: "user stopped the run" });

      const stoppedView = coordination.projectContinuation(read(root));
      assert.equal(stoppedView.execution.fenced, true);
      assert.equal(stoppedView.checkpoint.state, "present");
      assert.equal(stoppedView.checkpoint.stopRelation, "stop-newer");
      assert.equal(stoppedView.checkpoint.stale, true);
      assert.match(stoppedView.checkpoint.conflict!, /stop intent|stop/i);
      assert.equal(stoppedView.approval.dispatchAuthorized, false);
      assert.equal(stoppedView.approval.requiresFreshAuthorization, true);
      assert.match(stoppedView.narrative.note, /never overrides/i);

      // A checkpoint preserved after the stop is newer, but still explanatory:
      // it can never lift the durable fence or authorize dispatch.
      await withRoot(async (rootAfter) => {
        establishRegistry(rootAfter);
        begin(rootAfter);
        stopRegistry(rootAfter, { reason: "stop before checkpoint preservation" });
        // Conservative equal-timestamp handling treats stop >= ack as stale;
        // wait so this fixture exercises the genuinely newer checkpoint case.
        // Real delay kept from pi: these helpers stamp with the default io clock.
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
        acknowledge(rootAfter, { checkpoint: "# Checkpoint written after the stop\n\ncontinue anyway?\n" });
        const newer = coordination.projectContinuation(read(rootAfter));
        assert.equal(newer.execution.fenced, true);
        assert.equal(newer.checkpoint.stopRelation, "checkpoint-newer");
        assert.equal(newer.checkpoint.stale, false);
        assert.equal(newer.approval.dispatchAuthorized, false);
        assert.equal(newer.approval.requiresFreshAuthorization, true);
        assert.match(newer.approval.note, /fenced|restart/i);
      });
    });
  });

  it("reports missing, outside, symlinked, and non-regular checkpoint references without reading them", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      begin(root);
      const acknowledged = acknowledge(root, { checkpoint: "# Safe checkpoint\n" });
      const checkpointsDir = dirname(acknowledged.checkpointPath);
      const secretPath = join(root, "outside-secret.md");
      writeFileSync(secretPath, "# SECRET outside content\n", "utf8");
      const setCheckpointPath = (path: string) => {
        mutate(root, (state) => {
          state.handover!.readyAck!.checkpointPath = path;
          state.owner!.ready!.checkpointPath = path;
          return state;
        });
      };

      unlinkSync(acknowledged.checkpointPath);
      const missing = coordination.projectContinuation(read(root));
      assert.equal(missing.checkpoint.state, "missing");
      assert.equal(missing.checkpoint.sample, null);
      assert.match(missing.checkpoint.error!, /missing/i);

      const outsidePath = join(root, "outside.md");
      writeFileSync(outsidePath, "# outside\n", "utf8");
      setCheckpointPath(outsidePath);
      const outside = coordination.projectContinuation(read(root));
      assert.equal(outside.checkpoint.state, "outside-checkpoint-dir");
      assert.equal(outside.checkpoint.sample, null);
      assert.match(outside.checkpoint.error!, /outside/i);

      const linkPath = join(checkpointsDir, "linked.md");
      symlinkSync(secretPath, linkPath);
      setCheckpointPath(linkPath);
      const linked = coordination.projectContinuation(read(root));
      assert.equal(linked.checkpoint.state, "symlink");
      assert.equal(linked.checkpoint.sample, null);
      assert.doesNotMatch(JSON.stringify(linked.checkpoint), /SECRET/);

      const dirPath = join(checkpointsDir, "directory.md");
      mkdirSync(dirPath, { recursive: true });
      setCheckpointPath(dirPath);
      const directory = coordination.projectContinuation(read(root));
      assert.equal(directory.checkpoint.state, "nonregular");
      assert.equal(directory.checkpoint.sample, null);

      const fifoPath = join(checkpointsDir, "fifo.md");
      const fifo = spawnSync("mkfifo", [fifoPath]);
      if (fifo.status === 0) {
        setCheckpointPath(fifoPath);
        // If the FIFO were opened for a normal read this would block; the
        // non-blocking, non-regular rejection must return promptly.
        const nonregular = coordination.projectContinuation(read(root));
        assert.equal(nonregular.checkpoint.state, "nonregular");
        assert.equal(nonregular.checkpoint.sample, null);
      }
    });
  });

  it("bounds legacy status and continuation inventories and reports what was omitted", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const longName = "worker-" + "n".repeat(5_000);
      mutate(root, (state) => {
        for (let index = 0; index < 60; index += 1) {
          state.workers[`w-${index}`] = runningWorker(1, `w-${index}`, {
            name: index === 59 ? longName : `worker-${index}`,
          });
        }
        return state;
      });
      const candidates = Array.from({ length: 15 }, (_, index) => ({
        ref: `candidate-${index}`,
        integrated: index % 2 === 0,
      }));
      const checkGaps = Array.from({ length: 15 }, (_, index) => `check gap ${index}`);
      stopRegistry(root, { evidence: { candidates, checkGaps } });

      const state = read(root);
      const status = coordination.projectStatus(state);
      assert.equal(status.workerCount, 60);
      assert.equal(status.workers.length, 50);
      assert.equal(status.workersOmitted, 10);
      assert.equal(status.workers[0]!.name.length <= 401, true);

      const view = coordination.projectContinuation(state);
      assert.equal(view.workers.count, 60);
      assert.equal(view.workers.items.length, 50);
      assert.equal(view.workers.omitted, 10);
      assert.equal(view.workers.items[49]!.name.length <= 401, true, "long names are clipped");
      assert.equal(view.candidateEvidence.available, true);
      assert.equal(view.candidateEvidence.accountingRecorded, true);
      assert.equal(view.candidateEvidence.candidates.integrated.length, 8);
      assert.equal(view.candidateEvidence.candidates.unintegrated.length, 7);
      assert.equal(view.candidateEvidence.checkGaps.length, 10);
      assert.match(view.candidateEvidence.limitations.join(" "), /omitted/i);

      assert.equal(view.events.recent.length <= 5, true);
    });
  });

  it("rechecks registry identity after external file reads and reports a missing registry as unknown", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      begin(root);
      acknowledge(root, { checkpoint: "# concurrent checkpoint\n" });
      stopRegistry(root, { reason: "concurrency fixture" });
      const state = read(root);
      const base = coordination.nodeCoordinationIo;
      let mutated = false;
      const io: CoordinationIo = {
        ...base,
        readFile(path) {
          const content = base.readFile(path);
          if (!mutated && path.endsWith("shutdown-manifest.json")) {
            mutated = true;
            mutate(root, (current) => {
              current.lastError = { code: "concurrent-write", message: "changed during inspection", at: Date.now() };
              return current;
            });
          }
          return content;
        },
      };
      const view = coordination.projectContinuation(state, io);
      assert.equal(mutated, true, "the derived manifest was independently read");
      assert.equal(view.freshness.concurrentChange, "detected");
      assert.notEqual(view.freshness.recheck.registryRevision, state.revision);
      assert.equal(view.freshness.recheck.implementationId, IMPLEMENTATION);
      assert.equal(view.freshness.atomic, false);
      assert.match(view.freshness.note, /not.*atomic|separate reads/i);
    });

    await withRoot(async (root) => {
      establishRegistry(root);
      begin(root);
      acknowledge(root, { checkpoint: "# disappearing registry\n" });
      stopRegistry(root, { reason: "disappearing registry fixture" });
      const state = read(root);
      const base = coordination.nodeCoordinationIo;
      let removed = false;
      const io: CoordinationIo = {
        ...base,
        readFile(path) {
          const content = base.readFile(path);
          if (!removed && path.endsWith("shutdown-manifest.json")) {
            removed = true;
            unlinkSync(statePath(root));
          }
          return content;
        },
      };
      const view = coordination.projectContinuation(state, io);
      assert.equal(removed, true);
      assert.equal(view.freshness.concurrentChange, "unknown");
      assert.match(view.freshness.recheck.error!, /disappeared/i);
    });
  });
});

// ── Candidate snapshots for verification (#7) ───────────────────────────────

describe("candidate snapshots for verification (#7)", () => {
  const captureSnapshot = (options: Parameters<typeof verification.captureCandidate>[0]) =>
    verification.captureCandidate(options).snapshot;

  it("captures reproducible clean and dirty identities without manufacturing commits", async () => {
    await withRoot(async (root) => {
      const worktree = join(root, "worktree");
      initWorktree(worktree, { "src.txt": "one\n" });
      const head = git(worktree, "rev-parse", "HEAD").stdout.trim();
      const commitCount = () => git(worktree, "rev-list", "--count", "HEAD").stdout.trim();

      const clean = captureSnapshot({ worktree, now: () => 1000 });
      assert.equal(clean.state, "clean");
      assert.equal(clean.exact, true);
      assert.equal(clean.dirty, false);
      assert.equal(clean.head, head);
      assert.match(clean.identity!, /^sha256:[0-9a-f]{64}$/);

      const cleanAgain = captureSnapshot({ worktree, now: () => 2000 });
      assert.equal(cleanAgain.identity, clean.identity, "unchanged content reproduces the identity");

      writeFileSync(join(worktree, "src.txt"), "two\n");
      const dirty = captureSnapshot({ worktree });
      assert.equal(dirty.state, "dirty");
      assert.equal(dirty.exact, true);
      assert.equal(dirty.dirty, true);
      assert.notEqual(dirty.identity, clean.identity, "the edit creates a new candidate");
      assert.equal(dirty.head, head, "HEAD is unchanged");
      assert.equal(commitCount(), "1", "no commit is manufactured for dirty work");

      writeFileSync(join(worktree, "untracked.txt"), "new\n");
      const withUntracked = captureSnapshot({ worktree });
      assert.notEqual(withUntracked.identity, dirty.identity, "untracked work is part of the candidate");
      assert.equal(commitCount(), "1", "untracked work needs no commit");

      rmSync(join(worktree, "untracked.txt"));
      assert.equal(
        captureSnapshot({ worktree }).identity,
        dirty.identity,
        "reverting the edit reproduces the earlier exact candidate",
      );

      const unavailable = captureSnapshot({ worktree: join(root, "not-a-repo") });
      assert.equal(unavailable.state, "unavailable");
      assert.equal(unavailable.identity, null);
      assert.equal(unavailable.exact, false, "an unavailable snapshot is never certified exact");
      assert.match(unavailable.error!, /fatal|cannot change/i, "the git failure is reported, not invented");
    });
  });

  it("fails closed for sensitive or unsupported candidates and scopes out ignored files", async () => {
    await withRoot(async (root) => {
      const worktree = join(root, "worktree");
      initWorktree(worktree, { ".gitignore": "ignored.log\n", "src.txt": "one\n" });

      // Ignored files are explicitly outside the candidate scope: changing one
      // never changes the identity. They are not silently included.
      writeFileSync(join(worktree, "ignored.log"), "ignored-one\n");
      const clean = captureSnapshot({ worktree });
      assert.equal(clean.state, "clean");
      assert.equal(clean.exact, true);
      writeFileSync(join(worktree, "ignored.log"), "ignored-two\n");
      assert.equal(captureSnapshot({ worktree }).identity, clean.identity, "ignored content is scoped out");

      const racing = captureSnapshot({
        worktree,
        beforeRecheck: () => writeFileSync(join(worktree, "src.txt"), "changed during capture\n"),
      });
      assert.equal(racing.state, "unsupported");
      assert.equal(racing.exact, false, "a worktree that changes during capture is not certified exact");
      assert.match(racing.error!, /changed during capture/i);

      // A sensitive untracked/tracked path makes the whole candidate inexact
      // rather than certifying an identity with a silent exclusion.
      writeFileSync(join(worktree, ".gh-token"), "s3cret-token-value\n");
      const sensitive = captureSnapshot({ worktree });
      assert.equal(sensitive.state, "unsupported");
      assert.equal(sensitive.exact, false, "sensitive paths cannot be certified exact");
      assert.equal(sensitive.identity, null);
      assert.equal(sensitive.sensitivePathsDetected, 1);
      assert.match(sensitive.error!, /sensitive/i);
      assert.equal(JSON.stringify(sensitive).includes("s3cret-token-value"), false);
      rmSync(join(worktree, ".gh-token"));

      // A tracked sensitive path is unsupported even when clean.
      writeFileSync(join(worktree, ".env"), "TOKEN=tracked-secret\n");
      assert.equal(git(worktree, "add", "-f", ".env").status, 0);
      assert.equal(git(worktree, "commit", "-q", "-m", "tracked env").status, 0);
      const trackedSensitive = captureSnapshot({ worktree });
      assert.equal(trackedSensitive.state, "unsupported");
      assert.equal(trackedSensitive.exact, false);
      assert.match(trackedSensitive.error!, /sensitive/i);
      assert.equal(JSON.stringify(trackedSensitive).includes("tracked-secret"), false);
      assert.equal(git(worktree, "rm", "-q", "--cached", ".env").status, 0);
      assert.equal(git(worktree, "commit", "-q", "-m", "remove env").status, 0);
      rmSync(join(worktree, ".env"));

      // Submodules/gitlinks are unsupported even when clean.
      const sub = join(worktree, "sub");
      mkdirSync(sub, { recursive: true });
      assert.equal(spawnSync("git", ["-C", sub, "init", "-q"], { encoding: "utf8" }).status, 0);
      assert.equal(spawnSync("git", ["-C", sub, "config", "user.email", "test@example.com"]).status, 0);
      assert.equal(spawnSync("git", ["-C", sub, "config", "user.name", "Test"]).status, 0);
      writeFileSync(join(sub, "inner.txt"), "inner\n");
      assert.equal(spawnSync("git", ["-C", sub, "add", "."]).status, 0);
      assert.equal(spawnSync("git", ["-C", sub, "commit", "-q", "-m", "inner"]).status, 0);
      assert.equal(git(worktree, "add", "sub").status, 0);
      assert.equal(git(worktree, "commit", "-q", "-m", "gitlink").status, 0);
      const gitlink = captureSnapshot({ worktree });
      assert.equal(gitlink.state, "unsupported");
      assert.equal(gitlink.exact, false);
      assert.match(gitlink.error!, /submodule|gitlink/i);
    });
  });

  it("bounds candidate size and fails closed instead of certifying a partial snapshot", async () => {
    await withRoot(async (root) => {
      const worktree = join(root, "worktree");
      initWorktree(worktree, { "src.txt": "one\n" });
      for (let index = 0; index < 2001; index += 1) {
        writeFileSync(join(worktree, `many-${String(index).padStart(4, "0")}.txt`), "x");
      }
      const bounded = captureSnapshot({ worktree });
      assert.equal(bounded.state, "unsupported");
      assert.equal(bounded.truncated, true);
      assert.equal(bounded.exact, false);
      assert.equal(bounded.identity, null);
      assert.match(bounded.error!, /bounded/i);
    });
  });

  it("tracks executable modes and edits hidden by assume-unchanged while treating staging as content-only", async () => {
    await withRoot(async (root) => {
      const worktree = join(root, "worktree");
      initWorktree(worktree, { "src.txt": "one\n", "script.sh": "#!/bin/sh\n" });
      const clean = captureSnapshot({ worktree });

      chmodSync(join(worktree, "script.sh"), 0o755);
      const executable = verification.captureCandidate({ worktree });
      assert.equal(executable.snapshot.state, "dirty");
      assert.notEqual(executable.snapshot.identity, clean.identity, "a mode change creates a new candidate");
      assert.equal(
        executable.manifest!.entries.find((entry) => entry.path === "script.sh")!.mode,
        "100755",
        "the executable mode is recorded",
      );
      chmodSync(join(worktree, "script.sh"), 0o644);

      assert.equal(git(worktree, "update-index", "--assume-unchanged", "src.txt").status, 0);
      writeFileSync(join(worktree, "src.txt"), "hidden-edit\n");
      assert.equal(git(worktree, "status", "--porcelain").stdout.trim(), "", "git itself hides the assume-unchanged edit");
      const hidden = captureSnapshot({ worktree });
      assert.equal(hidden.state, "dirty");
      assert.notEqual(hidden.identity, clean.identity, "the hidden edit is still part of the candidate");

      // Content-only identity: staging the same worktree bytes does not create
      // another candidate, and unstaging them does not change it.
      const beforeStage = captureSnapshot({ worktree });
      assert.equal(git(worktree, "add", "src.txt").status, 0);
      assert.equal(captureSnapshot({ worktree }).identity, beforeStage.identity);
      assert.equal(git(worktree, "reset", "-q", "src.txt").status, 0);
      assert.equal(captureSnapshot({ worktree }).identity, beforeStage.identity);

      assert.equal(git(worktree, "update-index", "--skip-worktree", "src.txt").status, 0);
      writeFileSync(join(worktree, "src.txt"), "skip-worktree-edit\n");
      const skipped = captureSnapshot({ worktree });
      assert.equal(skipped.exact, true);
      assert.notEqual(skipped.identity, beforeStage.identity, "skip-worktree edits are still captured");
    });
  });

  it("rejects symlinked ancestors, FIFO candidates, and symlink-swapped persistence sources", async () => {
    await withRoot(async (root) => {
      const worktree = join(root, "worktree");
      initWorktree(worktree, { "pipe.txt": "regular\n", "src-config.txt": "inside\n" });
      const before = captureSnapshot({ worktree });
      assert.equal(before.exact, true);

      // A tracked path swapped for a FIFO must fail closed without blocking.
      rmSync(join(worktree, "pipe.txt"));
      const fifo = spawnSync("mkfifo", [join(worktree, "pipe.txt")], { encoding: "utf8" });
      if (fifo.status === 0) {
        const start = Date.now();
        const candidateFifo = captureSnapshot({ worktree });
        assert.equal(candidateFifo.state, "unsupported");
        assert.equal(candidateFifo.exact, false);
        assert.match(candidateFifo.error!, /special|regular|FIFO/i);
        assert.equal(Date.now() - start < 5_000, true, "FIFO detection does not block");
        rmSync(join(worktree, "pipe.txt"));
        assert.equal(git(worktree, "checkout", "--", "pipe.txt").status, 0);
      }

      // Reproduce the supervisor's parent-symlink attack: a tracked path's
      // ancestor is replaced by a symlink to an outside directory.
      const outside = join(root, "outside");
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, "config.txt"), "outside-secret-bytes\n");
      const srcDir = join(worktree, "src");
      mkdirSync(srcDir, { recursive: true });
      writeFileSync(join(srcDir, "config.txt"), "inside-config\n");
      assert.equal(git(worktree, "add", "src").status, 0);
      assert.equal(git(worktree, "commit", "-q", "-m", "tracked config").status, 0);
      rmSync(srcDir, { recursive: true });
      symlinkSync(outside, srcDir);
      const attacked = verification.captureCandidate({ worktree });
      assert.equal(attacked.snapshot.state, "unsupported");
      assert.equal(attacked.snapshot.exact, false);
      assert.equal(attacked.snapshot.identity, null);
      // Kept unnarrowed so pi's defensive entry check below still typechecks.
      const attackedManifest: verification.CandidateManifest | null = attacked.manifest;
      assert.equal(attacked.manifest, null);
      assert.match(attacked.snapshot.error!, /symlink ancestor/i);
      assert.equal(JSON.stringify(attacked).includes("outside-secret-bytes"), false, "outside bytes are not read");
      assert.equal(
        attackedManifest == null ? true : attackedManifest.entries.some((entry) => entry.path.startsWith("src/")),
        true,
        "no external src/config.txt entry is produced",
      );

      // A capture taken before the ancestor swap cannot be persisted by reading
      // through the symlinked ancestor.
      rmSync(srcDir);
      mkdirSync(srcDir, { recursive: true });
      writeFileSync(join(srcDir, "config.txt"), "dirty-inside\n");
      const captured = verification.captureCandidate({ worktree });
      assert.equal(captured.snapshot.exact, true);
      rmSync(srcDir, { recursive: true });
      symlinkSync(outside, srcDir);
      assert.throws(
        () =>
          verification.persistCandidateSnapshot({
            capture: captured,
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            now: () => 7_000,
          }),
        /symlink ancestor/i,
      );
    });
  });

  it("refuses symlinked artifact directories and FIFO blobs without blocking", async () => {
    await withRoot(async (root) => {
      const worktree = join(root, "worktree");
      initWorktree(worktree, { "src.txt": "one\n" });
      writeFileSync(join(worktree, "src.txt"), "dirty-artifact\n");
      const capture = verification.captureCandidate({ worktree });
      const ref = verification.persistCandidateSnapshot({
        capture,
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        now: () => 8_000,
      });

      // Replacing the immutable artifact directory with a symlink must be
      // refused, not followed.
      const snapshotsRoot = verification.candidateSnapshotsRoot(coordDir(root), IMPLEMENTATION);
      const movedRoot = `${snapshotsRoot}-real`;
      renameSync(snapshotsRoot, movedRoot);
      symlinkSync(movedRoot, snapshotsRoot);
      const symlinkedDir = verification.inspectCandidateSnapshot({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        candidateIdentity: ref.identity,
      });
      assert.equal(symlinkedDir.ok, false);
      assert.match(symlinkedDir.ok ? "" : symlinkedDir.reason, /symlink/i);
      unlinkSync(snapshotsRoot);
      renameSync(movedRoot, snapshotsRoot);

      // A FIFO blob must be rejected via O_NONBLOCK|fstat without hanging.
      const blobDir = join(snapshotsRoot, "blobs");
      const blobName = readdirSync(blobDir)[0]!;
      rmSync(join(blobDir, blobName));
      const fifo = spawnSync("mkfifo", [join(blobDir, blobName)], { encoding: "utf8" });
      assert.equal(fifo.status, 0, "mkfifo is available in this environment");
      const start = Date.now();
      const fifoBlob = verification.inspectCandidateSnapshot({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        candidateIdentity: ref.identity,
      });
      assert.equal(fifoBlob.ok, false);
      assert.match(fifoBlob.ok ? "" : fifoBlob.reason, /regular|FIFO|special/i);
      assert.equal(Date.now() - start < 5_000, true, "FIFO artifact validation does not block");
    });
  });

  it("persists content-addressed dirty snapshots and restores the recorded bytes after later edits", async () => {
    await withRoot(async (root) => {
      const worktree = join(root, "worktree");
      initWorktree(
        worktree,
        { "keep.txt": "base\n", "delete.txt": "remove me\n", "script.sh": "#!/bin/sh\n" },
        "candidate base",
      );

      // Dirty candidate: modified bytes, executable mode, untracked file,
      // untracked symlink, and a tracked deletion.
      writeFileSync(join(worktree, "keep.txt"), "recorded-dirty\n");
      chmodSync(join(worktree, "script.sh"), 0o755);
      writeFileSync(join(worktree, "extra.txt"), "untracked-recorded\n");
      symlinkSync("keep.txt", join(worktree, "link.txt"));
      rmSync(join(worktree, "delete.txt"));
      const capture = verification.captureCandidate({ worktree });
      assert.equal(capture.snapshot.state, "dirty");
      assert.equal(capture.snapshot.exact, true);
      const manifest = capture.manifest!;
      const kinds = Object.fromEntries(manifest.entries.map((entry) => [entry.path, entry.kind]));
      assert.equal(kinds["keep.txt"], "file");
      assert.equal(kinds["script.sh"], "file");
      assert.equal(kinds["extra.txt"], "file");
      assert.equal(kinds["link.txt"], "symlink");
      assert.equal(kinds["delete.txt"], "deleted");
      assert.equal(manifest.entries.find((entry) => entry.path === "script.sh")!.mode, "100755");

      const identity = capture.snapshot.identity!;
      const ref = verification.persistCandidateSnapshot({
        capture,
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        now: () => 5_000,
      });
      assert.equal(ref.identity, identity);
      assert.match(ref.manifestSha, /^[0-9a-f]{64}$/);
      const snapshotsRoot = verification.candidateSnapshotsRoot(coordDir(root), IMPLEMENTATION);
      const snapshotDir = join(snapshotsRoot, identity.slice("sha256:".length));
      assert.equal(existsSync(join(snapshotDir, "manifest.json")), true);
      const blobsBefore = readdirSync(join(snapshotsRoot, "blobs")).sort();
      assert.equal(blobsBefore.length, 4, "one blob per non-deleted entry (dedup would collapse equal bytes)");
      const inspected = verification.inspectCandidateSnapshot({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        candidateIdentity: identity,
      });
      assert.equal(inspected.ok, true);
      assert.equal(inspected.ok && inspected.manifest.entries.length, manifest.entries.length);

      // Later edits must not change the recorded artifact.
      writeFileSync(join(worktree, "keep.txt"), "later-edits\n");
      chmodSync(join(worktree, "script.sh"), 0o644);
      rmSync(join(worktree, "extra.txt"));
      rmSync(join(worktree, "link.txt"));
      writeFileSync(join(worktree, "delete.txt"), "recreated later\n");
      assert.notEqual(captureSnapshot({ worktree }).identity, identity);

      // Restore workflow: a fresh clone at the recorded HEAD plus the snapshot
      // overlay reproduces the recorded dirty bytes, modes, symlink, and deletion.
      const restore = join(root, "restore");
      assert.equal(spawnSync("git", ["clone", "-q", worktree, restore], { encoding: "utf8" }).status, 0);
      const applied = verification.applyCandidateSnapshot({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        candidateIdentity: identity,
        targetDir: restore,
      });
      assert.equal(applied.files >= 2, true);
      assert.equal(applied.symlinks, 1);
      assert.equal(applied.deleted, 1);
      assert.equal(readFileSync(join(restore, "keep.txt"), "utf8"), "recorded-dirty\n");
      assert.equal(readFileSync(join(restore, "extra.txt"), "utf8"), "untracked-recorded\n");
      assert.equal(readlinkSync(join(restore, "link.txt")), "keep.txt");
      assert.equal(existsSync(join(restore, "delete.txt")), false);
      assert.equal((statSync(join(restore, "script.sh")).mode & 0o111) !== 0, true);
      assert.equal(
        captureSnapshot({ worktree: restore }).identity,
        identity,
        "the restored worktree reproduces the recorded candidate identity",
      );

      // Tampering and missing blobs must fail integrity validation.
      const blobDir = join(snapshotsRoot, "blobs");
      const keepBlob = manifest.entries.find((entry) => entry.path === "keep.txt")!.sha256!;
      writeFileSync(join(blobDir, keepBlob), Buffer.concat([readFileSync(join(blobDir, keepBlob)), Buffer.from("x")]));
      const tampered = verification.inspectCandidateSnapshot({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        candidateIdentity: identity,
      });
      assert.equal(tampered.ok, false);
      assert.match(tampered.ok ? "" : tampered.reason, /integrity|size|exceeds|bound/i);
      const extraBlob = manifest.entries.find((entry) => entry.path === "extra.txt")!.sha256!;
      rmSync(join(blobDir, extraBlob));
      const missing = verification.inspectCandidateSnapshot({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        candidateIdentity: identity,
      });
      assert.equal(missing.ok, false);
      assert.match(missing.ok ? "" : missing.reason, /missing/i);

      // A content change between capture and persistence is refused.
      const changed = verification.captureCandidate({ worktree });
      writeFileSync(join(worktree, "keep.txt"), "changed-before-persist\n");
      assert.throws(
        () =>
          verification.persistCandidateSnapshot({
            capture: changed,
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            now: () => 6_000,
          }),
        /changed before snapshot persistence/i,
      );
    });
  });
});

// ── Candidate-bound verification ledger (#7) ────────────────────────────────

describe("candidate-bound verification ledger (#7)", () => {
  const identity = (fill: string) => `sha256:${fill.repeat(64)}`;
  const candidate = (fill: string, overrides: Partial<CandidateSnapshot> = {}): CandidateSnapshot => ({
    state: "dirty",
    identity: identity(fill),
    exact: true,
    dirty: true,
    head: "1111111111111111111111111111111111111111",
    worktree: "/tmp/verification-worktree",
    entries: 1,
    truncated: false,
    sensitivePathsDetected: 0,
    error: null,
    observedAt: 1_000,
    ...overrides,
  });
  const A = candidate("a");
  const B = candidate("b");
  const snapshotRef = (candidateValue: CandidateSnapshot): CandidateSnapshotRef | null =>
    candidateValue.identity == null
      ? null
      : {
          identity: candidateValue.identity,
          manifestSha: candidateValue.identity.slice("sha256:".length),
          createdAt: 1_500,
        };
  const projectView = (
    ledger: VerificationLedger | null,
    currentCandidate: CandidateSnapshot,
    validateSnapshot: () => { ok: true } | { ok: false; reason: string } = () => ({ ok: true }),
  ) => verification.projectVerification(ledger, { currentCandidate, validateSnapshot });

  /**
   * Deliberately loose overrides: several cases feed invalid shapes that the
   * ledger must reject at runtime.
   */
  function check(overrides: Record<string, unknown> = {}): VerificationRecordInput {
    const base: Record<string, unknown> = {
      kind: "check",
      contract: { ref: "rescobar1230/pi-automative-subagents#7", revision: "a243154" },
      candidate: A,
      checkCommand: "node --test test/phase3-coordination.test.mjs",
      classification: "behavioral-pass",
      result: "passed",
      behavioralClaim: "records survive reload",
      evidenceRef: "docs/verification/issue-7.md",
      reviewKind: null,
      reviewResult: null,
      totals: { tests: 10, passed: 10, failed: 0 },
      ...overrides,
    };
    if (!("snapshot" in overrides)) base.snapshot = snapshotRef(base.candidate as CandidateSnapshot);
    return base as unknown as VerificationRecordInput;
  }

  function review(kind: string, result: string, overrides: Record<string, unknown> = {}): VerificationRecordInput {
    return check({
      kind: "review",
      checkCommand: null,
      classification: result === "pass" ? "behavioral-pass" : "behavioral-red",
      result: result === "pass" ? "passed" : "failed",
      behavioralClaim: `${kind} review of the candidate`,
      evidenceRef: `review/${kind}`,
      reviewKind: kind,
      reviewResult: result,
      totals: null,
      ...overrides,
    });
  }

  it("keeps evidence applicable while the candidate reproduces and stale after an edit", () => {
    const first = verification.appendVerificationRecord(null, check(), { now: () => 2_000, sessionId: "sup" });
    assert.equal(first.version, 1);
    assert.equal(first.records.length, 1);
    assert.equal(first.records[0]!.candidate.identity, A.identity);
    assert.equal(first.records[0]!.environment.runtime, "node");

    const applicable = projectView(first, A);
    assert.equal(applicable.checks.status, "applicable");
    assert.equal(applicable.checks.passing, true);
    assert.equal(applicable.records[0]!.status, "applicable");

    // Missing/tampered snapshot artifacts unverify evidence even when the
    // current worktree still reproduces the recorded identity.
    const missingArtifact = projectView(first, A, () => ({ ok: false, reason: "snapshot blob is missing" }));
    assert.equal(missingArtifact.checks.status, "unverified");
    assert.equal(missingArtifact.records[0]!.status, "unverified");
    assert.equal(missingArtifact.candidateBinding, "unverified");
    assert.match(missingArtifact.records[0]!.statusReason!, /missing/i);
    const unvalidated = verification.projectVerification(first, { currentCandidate: A });
    assert.equal(unvalidated.records[0]!.status, "unverified");

    // The edit creates candidate B; A's evidence is historical, not current.
    const second = verification.appendVerificationRecord(first, check({ candidate: B }), {
      now: () => 3_000,
      sessionId: "sup",
    });
    const afterEdit = projectView(second, B);
    assert.equal(afterEdit.records.length, 2, "older evidence stays inspectable");
    assert.equal(afterEdit.records[0]!.status, "stale");
    assert.equal(afterEdit.records[1]!.status, "applicable");
    assert.equal(afterEdit.checks.status, "applicable");
    assert.equal(afterEdit.checks.stale, 1);

    const laterEdit = projectView(second, candidate("c"));
    assert.equal(laterEdit.checks.status, "stale");
    assert.equal(laterEdit.checks.passing, null, "stale evidence never reports a pass");
    assert.equal(
      laterEdit.records.every((record) => record.status === "stale"),
      true,
    );

    const unknown = projectView(second, {
      ...candidate("d"),
      state: "unsupported",
      identity: null,
      exact: false,
    });
    assert.equal(unknown.checks.status, "unverified", "an inexact worktree cannot certify evidence");
    assert.equal(
      unknown.records.every((record) => record.status === "unverified"),
      true,
      "records are unverified rather than silently applied",
    );
  });

  it("distinguishes missing, unverified, and separate review evidence", () => {
    const empty = projectView(null, A);
    assert.equal(empty.checks.status, "missing");
    assert.equal(empty.reviews.standards.status, "missing");
    assert.equal(empty.reviews.spec.status, "missing");
    assert.equal(empty.claims.status, "missing");
    assert.equal(empty.acceptance.established, false);

    const claimOnly = verification.appendVerificationRecord(
      null,
      check({
        kind: "claim",
        checkCommand: null,
        classification: "unverified-claim",
        result: "passed",
        behavioralClaim: "worker says it is done",
        evidenceRef: "worker-result:w-1",
        totals: null,
        snapshot: null,
      }),
      { now: () => 2_000, sessionId: "sup" },
    );
    const claimed = projectView(claimOnly, A);
    assert.equal(claimed.claims.status, "unverified");
    assert.equal(claimed.checks.status, "missing", "a worker claim is not check evidence");
    assert.equal(claimed.records[0]!.status, "unverified");
    assert.equal(claimed.checks.passing, null);

    const reviewed = verification.appendVerificationRecord(
      verification.appendVerificationRecord(claimOnly, review("standards", "pass"), {
        now: () => 3_000,
        sessionId: "sup",
      }),
      review("spec", "defect"),
      { now: () => 4_000, sessionId: "sup" },
    );
    const view = projectView(reviewed, A);
    assert.equal(view.reviews.standards.status, "applicable");
    assert.equal(view.reviews.standards.passing, true);
    assert.equal(view.reviews.spec.status, "applicable");
    assert.equal(view.reviews.spec.passing, false, "a separate Spec defect is current evidence");
    assert.equal(view.checks.status, "missing");
    assert.equal(view.blockingEvidence.length, 1);
    assert.equal(view.blockingEvidence[0]!.kind, "review");

    const staleReview = projectView(reviewed, B);
    assert.equal(staleReview.reviews.standards.status, "stale");
    assert.equal(staleReview.reviews.standards.passing, null);
  });

  it("keeps behavioral red, fixture, infrastructure, and worker-claim evidence distinguishable", () => {
    const red = verification.appendVerificationRecord(
      null,
      check({ classification: "behavioral-red", result: "failed", behavioralClaim: "checkout rejects a valid cart" }),
      { now: () => 1_000, sessionId: "sup" },
    );
    const fixture = verification.appendVerificationRecord(
      red,
      check({
        classification: "fixture-failure",
        result: "failed",
        behavioralClaim: "fixture teardown failed",
        evidenceRef: "log/fixture",
        totals: { tests: 12, passed: 12, failed: 0 },
      }),
      { now: () => 2_000, sessionId: "sup" },
    );
    const infrastructure = verification.appendVerificationRecord(
      fixture,
      check({
        classification: "infrastructure-failure",
        result: "failed",
        behavioralClaim: "runner lost the workspace",
        evidenceRef: "log/infrastructure",
      }),
      { now: () => 3_000, sessionId: "sup" },
    );
    const claim = verification.appendVerificationRecord(
      infrastructure,
      check({
        kind: "claim",
        checkCommand: null,
        classification: "unverified-claim",
        result: "passed",
        behavioralClaim: "worker says everything passes",
        evidenceRef: "worker-result:w-9",
        totals: { tests: 999, passed: 999, failed: 0 },
      }),
      { now: () => 4_000, sessionId: "sup" },
    );

    const view = projectView(claim, A);
    const byClaim = Object.fromEntries(view.records.map((record) => [record.behavioralClaim, record]));
    assert.equal(byClaim["checkout rejects a valid cart"]!.classification, "behavioral-red");
    assert.equal(byClaim["fixture teardown failed"]!.classification, "fixture-failure");
    assert.equal(byClaim["runner lost the workspace"]!.classification, "infrastructure-failure");
    assert.equal(byClaim["worker says everything passes"]!.classification, "unverified-claim");
    assert.equal(byClaim["worker says everything passes"]!.status, "unverified");
    assert.equal(byClaim["fixture teardown failed"]!.aggregateTotalsAreProof, false);
    assert.equal(byClaim["checkout rejects a valid cart"]!.aggregateTotalsAreProof, false);

    // An applicable behavioral red is a blocking known defect. A fixture or
    // infrastructure failure is inconclusive, not a reproduced defect.
    assert.deepEqual(
      view.blockingEvidence.map((entry) => entry.reason),
      ["checkout rejects a valid cart"],
    );
    assert.equal(view.claims.status, "unverified");
    assert.equal(view.checks.passing, null, "the latest applicable check is inconclusive, not passing");
  });

  it("stores only structured safe metadata and rejects credentials or inexact candidates", () => {
    const previous = {
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      DB_PASSWORD: process.env.DB_PASSWORD,
      CI: process.env.CI,
      NODE_ENV: process.env.NODE_ENV,
    };
    process.env.OPENAI_API_KEY = "sk-live-super-secret-value";
    process.env.DB_PASSWORD = "hunter2-also-secret";
    process.env.CI = "true";
    process.env.NODE_ENV = "test";
    try {
      const ledger = verification.appendVerificationRecord(null, check(), { now: () => 2_000, sessionId: "sup" });
      const serialized = JSON.stringify(ledger);
      assert.equal(serialized.includes("sk-live-super-secret-value"), false);
      assert.equal(serialized.includes("hunter2-also-secret"), false);
      assert.equal(serialized.includes("OPENAI_API_KEY"), false);
      assert.equal(serialized.includes("DB_PASSWORD"), false);
      const environment = ledger.records[0]!.environment;
      assert.deepEqual(Object.keys(environment).sort(), ["arch", "ci", "nodeEnv", "nodeVersion", "platform", "runtime"]);
      assert.equal(environment.runtime, "node");
      assert.equal(environment.nodeVersion, process.version);
      assert.equal(environment.ci, true);
      assert.equal(environment.nodeEnv, "test");

      assert.equal(verification.describeSafeEnvironment({ NODE_ENV: "test token=abc" }).nodeEnv, null);

      assert.throws(
        () =>
          verification.appendVerificationRecord(
            null,
            check({ checkCommand: "OPENAI_API_KEY=sk-inline-secret npm test" }),
            { now: () => 2_000, sessionId: "sup" },
          ),
        /credential/i,
        "secrets are not accepted in free-text evidence fields",
      );
      assert.throws(
        () =>
          verification.appendVerificationRecord(
            null,
            check({ candidate: { ...A, state: "unavailable", identity: null, exact: false } }),
            { now: () => 2_000, sessionId: "sup" },
          ),
        /exact/i,
        "an unavailable snapshot cannot be certified",
      );
      for (const command of [
        "npm test -- --token abc123",
        "curl https://user:password@example.com/check",
        "curl -H 'Authorization: Bearer abcdefghijklmnop'",
        "tool --password=hunter2",
      ]) {
        assert.throws(
          () =>
            verification.appendVerificationRecord(null, check({ checkCommand: command }), {
              now: () => 1,
              sessionId: "s",
            }),
          /credential/i,
          `credential-shaped command is rejected: ${command}`,
        );
      }

      // Strict candidate normalization: only a clean/dirty, exact,
      // non-truncated, HEAD-bearing, sensitive-free snapshot is recordable.
      for (const invalid of [
        { ...A, state: "unsupported" as const },
        { ...A, state: "unavailable" as const },
        { ...A, truncated: true },
        { ...A, head: null },
        { ...A, sensitivePathsDetected: 1 },
      ]) {
        assert.throws(
          () =>
            verification.appendVerificationRecord(
              null,
              check({ candidate: invalid, snapshot: snapshotRef({ ...invalid, identity: A.identity }) }),
              { now: () => 1, sessionId: "s" },
            ),
          /candidate|exact|truncated|sensitive|head/i,
          `inexact candidate is rejected: ${JSON.stringify(invalid)}`,
        );
      }
      assert.throws(
        () =>
          verification.appendVerificationRecord(null, check({ result: "failed" }), { now: () => 1, sessionId: "s" }),
        /behavioral-pass/i,
      );
      assert.throws(
        () =>
          verification.appendVerificationRecord(
            null,
            review("standards", "pass", { result: "failed", classification: "fixture-failure" }),
            { now: () => 1, sessionId: "s" },
          ),
        /agree/i,
      );
      assert.throws(
        () =>
          verification.appendVerificationRecord(null, check({ classification: "unverified-claim" }), {
            now: () => 1,
            sessionId: "s",
          }),
        /unverified-claim/i,
      );

      // Loading preserves the recorded environment; it is never regenerated
      // from whatever environment happens to read the registry later.
      process.env.CI = "false";
      process.env.NODE_ENV = "production";
      const loaded = verification.validateVerificationLedger(JSON.parse(serialized));
      assert.equal(loaded.ok, true);
      assert.ok(loaded.ok);
      assert.equal(loaded.ledger.records.length, 1);
      assert.equal(loaded.ledger.records[0]!.environment.ci, true);
      assert.equal(loaded.ledger.records[0]!.environment.nodeEnv, "test");

      const tampered = JSON.parse(serialized);
      tampered.records[0].candidate.identity = "sha256:not-a-digest";
      const rejected = verification.validateVerificationLedger(tampered);
      assert.equal(rejected.ok, false);
      assert.match(rejected.ok ? "" : rejected.reason, /invalid/i);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

// ── Verification evidence preservation (#7) ─────────────────────────────────

describe("verification evidence preservation (#7)", () => {
  const candidate: CandidateSnapshot = {
    state: "dirty",
    identity: `sha256:${"e".repeat(64)}`,
    exact: true,
    dirty: true,
    head: "1111111111111111111111111111111111111111",
    worktree: "/tmp/verification-preserve",
    entries: 1,
    truncated: false,
    sensitivePathsDetected: 0,
    error: null,
    observedAt: 1_000,
  };
  const snapshot: CandidateSnapshotRef = {
    identity: candidate.identity!,
    manifestSha: candidate.identity!.slice("sha256:".length),
    createdAt: 1_500,
  };

  function recordLedger(): VerificationLedger {
    return verification.appendVerificationRecord(
      null,
      {
        kind: "check",
        contract: { ref: "issue-7", revision: null },
        candidate,
        snapshot,
        checkCommand: "node --test test/phase3-coordination.test.mjs",
        classification: "behavioral-pass",
        result: "passed",
        behavioralClaim: "recovery preserves recorded verification",
        evidenceRef: "docs/verification/issue-7.md",
        reviewKind: null,
        reviewResult: null,
        totals: { tests: 88, passed: 88, failed: 0 },
        base: null,
        patchId: null,
      },
      { now: () => 2_000, sessionId: "sup" },
    );
  }

  it("preserves the newer verification ledger across backup recovery, including unreadable current state", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      mutate(root, (state) => {
        state.verification = recordLedger();
        return state;
      });
      const persisted = JSON.parse(readFileSync(statePath(root), "utf8"));
      assert.equal(persisted.verification.records.length, 1);
      assert.equal(persisted.verification.records[0].candidate.identity, candidate.identity);

      // Unrelated corruption makes the current registry unreadable; the
      // independently valid execution/verification evidence must survive.
      persisted.events = { not: "an array" };
      writeFileSync(statePath(root), JSON.stringify(persisted), "utf8");
      const restored = coordination.restoreBackup({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        confirm: true,
      });
      assert.ok(restored.verification, "verification evidence is preserved");
      assert.equal(restored.verification.records.length, 1);
      assert.equal(restored.verification.records[0]!.candidate.identity, candidate.identity);
      const recovered = JSON.parse(readFileSync(statePath(root), "utf8"));
      assert.equal(recovered.verification.records[0].candidate.identity, candidate.identity);
    });
  });
});

// ── Mandate persistence and legacy migration (#5) ───────────────────────────

describe("mandate persistence and legacy migration (#5)", () => {
  it("upgrades v4/v3 adopted registries to an explicit missing mandate, fences dispatch until an exact baseline is reconciled, and rejects a hand-edited packet", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const adoptedState = () => {
        const current = JSON.parse(readFileSync(statePath(root), "utf8"));
        // Model an owner that adopted a handover before this schema existed.
        current.owner.adoption = {
          handoverId: "legacy-handover",
          generation: current.owner.generation,
          sessionFile: current.owner.sessionFile,
          sessionId: current.owner.sessionId,
          surface: current.owner.surface,
          adoptedAt: 1_700_000_000_500,
          workerIds: [],
        };
        return current;
      };

      // v4 (verification ledger, no mandate) stays readable and gains an
      // explicit null mandate on read: absence never implies approval.
      const v4 = adoptedState();
      v4.version = 4;
      delete v4.mandate;
      writeFileSync(statePath(root), JSON.stringify(v4, null, 2), "utf8");
      const migratedV4 = read(root);
      assert.equal(migratedV4.version, 7, "the supported v4 schema is upgraded in memory");
      assert.equal(migratedV4.mandate, null, "legacy v4 registries carry no inferred mandate");

      // v3 (shutdown accounting, no verification/mandate) is likewise supported.
      const v3 = adoptedState();
      v3.version = 3;
      delete v3.mandate;
      delete v3.verification;
      writeFileSync(statePath(root), JSON.stringify(v3, null, 2), "utf8");
      const migratedV3 = read(root);
      assert.equal(migratedV3.version, 7, "the supported v3 schema is upgraded in memory");
      assert.equal(migratedV3.mandate, null, "legacy v3 registries carry no inferred mandate");

      const evaluation = coordination.evaluateMandate(migratedV3);
      assert.equal(evaluation.applies, true, "an adopted owner is subject to the mandate gate");
      assert.equal(evaluation.status, "missing");
      assert.equal(evaluation.dispatchAllowed, false);
      assert.match(evaluation.reasons.join(" "), /No structured mandate baseline/i);
      const generation = migratedV3.owner!.generation;
      const blocked = coordination.canDispatch(migratedV3, generation, "subagent");
      assert.equal(blocked.allowed, false);
      assert.match(blocked.reason!, /unreconciled execution mandate|mandate/i);
      assert.equal(coordination.canDispatch(migratedV3, generation, "read").allowed, true);
      assert.equal(coordination.canDispatch(migratedV3, generation, "subagent_ready").allowed, true);

      const recorded = coordination.setMandateBaseline({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        supervisorSessionId: SUPERVISOR,
        supervisorSessionFile: supervisorFile(root),
        packet: {
          ...mandatePacket("legacy-upgrade", "continue the approved frontier"),
        },
      });
      assert.deepEqual(recorded.conflicts, []);
      assert.equal(coordination.evaluateMandate(recorded.state).status, "unreconciled");
      assert.equal(
        JSON.parse(readFileSync(statePath(root), "utf8")).version,
        7,
        "the next durable mutation persists the upgraded schema",
      );

      const reconcilable = read(root);
      const owner = reconcilable.owner!;
      assert.equal(coordination.canDispatch(reconcilable, owner.generation, "subagent").allowed, false);
      const reconciled = coordination.reconcileMandate({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: owner.generation,
        sessionFile: owner.sessionFile,
        runtimeId: owner.runtimeId,
        expectedRevision: reconcilable.mandate!.baseline!.revision,
        expectedDigest: reconcilable.mandate!.baseline!.digest,
      });
      assert.equal(reconciled.evaluation.status, "reconciled");
      assert.equal(
        coordination.canDispatch(reconciled.state, reconciled.state.owner!.generation, "subagent").allowed,
        true,
      );

      // The digest is integrity evidence, not decoration: hand-editing packet
      // content while keeping the digest fails closed as corruption.
      const tampered = JSON.parse(readFileSync(statePath(root), "utf8"));
      tampered.mandate.baseline.briefRef = "brief.md#silently-different";
      writeFileSync(statePath(root), JSON.stringify(tampered, null, 2), "utf8");
      const tamperError = expectError(() => read(root), "corrupt") as Error;
      assert.match(tamperError.message, /digest does not match/i);
    });
  });
});

describe("carried-forward unresolved choices (#5 R3)", () => {
  it("covers the derived carried list with the packet digest so a hand-edited carry-forward fails closed", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const packet = (overrides: Record<string, unknown> = {}) => ({
        briefRef: "brief.md#r3",
        frontierRef: "frontier/r3",
        frontierContractIds: ["contract-core"],
        contracts: [{ id: "contract-core", revision: "r1" }],
        decisions: ["decision-use-existing-lifecycle-seam"],
        unresolvedChoices: [],
        integrated: [],
        candidates: [],
        assignments: [],
        nextActions: ["continue the approved frontier"],
        exclusions: ["no push or unrelated work"],
        ...overrides,
      });
      const record = (overrides: Record<string, unknown>) =>
        coordination.setMandateBaseline({
          coordinationDir: coordDir(root),
          implementationId: IMPLEMENTATION,
          supervisorSessionId: SUPERVISOR,
          supervisorSessionFile: supervisorFile(root),
          packet: packet(overrides),
        });

      const choice = "choice-carry-persisted";
      const first = record({ unresolvedChoices: [choice] });
      assert.deepEqual(first.baseline.carriedForwardChoices, [], "revision 1 records the choice as unresolved");

      // Revision 2 omits the choice: it is carried forward, and the derived list
      // participates in the digest so it cannot be edited away.
      const second = record({});
      assert.equal(second.baseline.revision, 2);
      assert.deepEqual(second.baseline.carriedForwardChoices, [choice]);
      assert.deepEqual(
        coordination
          .evaluateMandate(second.state)
          .conflicts.filter((entry) => /omitted without a recorded decision/i.test(entry)).length,
        1,
      );

      const tampered = JSON.parse(readFileSync(statePath(root), "utf8"));
      assert.deepEqual(tampered.mandate.baseline.carriedForwardChoices, [choice]);
      tampered.mandate.baseline.carriedForwardChoices = [];
      writeFileSync(statePath(root), JSON.stringify(tampered, null, 2), "utf8");
      const tamperError = expectError(
        () => coordination.readImplementation(coordDir(root), IMPLEMENTATION),
        "corrupt",
      ) as Error;
      assert.match(tamperError.message, /digest does not match/i);
    });
  });
});

// ── Restart (#6) ────────────────────────────────────────────────────────────

describe("concurrent stop and restart serialize without erasing stop evidence", () => {
  it("ends stopped with the earlier restart history intact in either ordering", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const record = (nextAction: string) =>
        coordination.setMandateBaseline({
          coordinationDir: coordDir(root),
          implementationId: IMPLEMENTATION,
          supervisorSessionId: SUPERVISOR,
          supervisorSessionFile: supervisorFile(root),
          packet: mandatePacket("restart-race", nextAction),
        });
      record("first authorization basis");
      stopRegistry(root, { reason: "first stop" });
      const first = record("renewed authorization basis");
      assert.equal(first.baseline.revision, 2);
      const firstRestart = coordination.restartExecution({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        supervisorSessionId: SUPERVISOR,
        supervisorSessionFile: supervisorFile(root),
        isSubagentProcess: false,
        expectedMandateRevision: 2,
        expectedMandateDigest: first.baseline.digest,
        reason: "first restart",
      });
      assert.equal(firstRestart.state.execution.state, "running");
      assert.equal(firstRestart.state.execution.history.length, 1);
      const originalAuthorization = firstRestart.authorization;

      const script = join(root, "restart-race.mjs");
      writeFileSync(
        script,
        [
          'import { pathToFileURL } from "node:url";',
          "const [coordinationPath, coordinationDir, implementationId, role, revision, digest] = process.argv.slice(2);",
          "// The core path is passed in at runtime, so a static import cannot name it.",
          "const coordination = await import(pathToFileURL(coordinationPath).href);",
          "try {",
          "  if (role === 'stop') {",
          "    const result = coordination.requestStop({",
          "      coordinationDir,",
          "      implementationId,",
          "      supervisorSessionId: 'supervisor-session-a',",
          "      supervisorSessionFile: null,",
          "      isSubagentProcess: false,",
          "      reason: 'race stop',",
          "    });",
          "    process.stdout.write(JSON.stringify({ role, ok: true, created: result.created }));",
          "  } else {",
          "    const result = coordination.restartExecution({",
          "      coordinationDir,",
          "      implementationId,",
          "      supervisorSessionId: 'supervisor-session-a',",
          "      supervisorSessionFile: null,",
          "      isSubagentProcess: false,",
          "      expectedMandateRevision: Number(revision),",
          "      expectedMandateDigest: digest,",
          "      reason: 'race restart',",
          "    });",
          "    process.stdout.write(JSON.stringify({ role, ok: true, history: result.state.execution.history.length }));",
          "  }",
          "} catch (error) {",
          "  process.stdout.write(JSON.stringify({ role, ok: false, code: error.code, message: error.message }));",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );

      const runChild = (role: string) =>
        runChildScript(
          script,
          [COORDINATION_PATH, coordDir(root), IMPLEMENTATION, role, "2", first.baseline.digest],
          role,
        );

      const results = await Promise.all([runChild("stop"), runChild("restart")]);
      const stopResult = results.find((entry) => entry.role === "stop")!;
      const restartResult = results.find((entry) => entry.role === "restart")!;
      assert.equal(stopResult.ok, true, JSON.stringify(stopResult));
      assert.equal(stopResult.created, true, "the concurrent stop records new intent");
      assert.equal(restartResult.ok, false, "a concurrent restart cannot win on the old mandate revision");
      assert.equal(restartResult.code, "conflict", JSON.stringify(restartResult));

      const final = read(root);
      assert.equal(final.execution.state, "stopped", "stop always wins or the restart is refused");
      assert.equal(final.execution.stop!.reason, "race stop");
      assert.equal(final.execution.history.length, 1, "the concurrent restart added no authorization");
      assert.deepEqual(final.execution.history[0], originalAuthorization);
      assert.ok(final.execution.stop!.requestedAt >= originalAuthorization.priorStop.requestedAt);
      assert.equal(final.execution.stop!.mandateRevisionAtStop, 2);
    });
  });
});

describe("restart history survives backup restore", () => {
  it("carries the newer append-only restart history forward instead of dropping it with the backup", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const record = (nextAction: string) =>
        coordination.setMandateBaseline({
          coordinationDir: coordDir(root),
          implementationId: IMPLEMENTATION,
          supervisorSessionId: SUPERVISOR,
          supervisorSessionFile: supervisorFile(root),
          packet: mandatePacket("restore-history", nextAction),
        });
      const restart = (renewal: { baseline: MandateBaseline }, reason: string) =>
        coordination.restartExecution({
          coordinationDir: coordDir(root),
          implementationId: IMPLEMENTATION,
          supervisorSessionId: SUPERVISOR,
          supervisorSessionFile: supervisorFile(root),
          isSubagentProcess: false,
          expectedMandateRevision: renewal.baseline.revision,
          expectedMandateDigest: renewal.baseline.digest,
          reason,
        });
      record("first authorization basis");
      stopRegistry(root, { reason: "restore first stop" });
      const firstRestart = restart(record("first renewal"), "first restart before restore");
      stopRegistry(root, { reason: "restore second stop" });
      const secondRestart = restart(record("second renewal"), "second restart before restore");
      assert.equal(secondRestart.state.execution.history.length, 2);

      // The rotated backup predates the second restart and carries only the
      // first authorization; restoring it must not drop the newer one.
      const backup = JSON.parse(readFileSync(`${statePath(root)}.bak`, "utf8"));
      assert.equal(backup.execution.state, "stopped");
      assert.deepEqual(
        backup.execution.history.map((entry: { authorizationId: string }) => entry.authorizationId),
        [firstRestart.authorization.authorizationId],
      );

      const restored = coordination.restoreBackup({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        confirm: true,
        expectedSupervisorSessionId: SUPERVISOR,
        expectedSupervisorSessionFile: supervisorFile(root),
      });
      assert.equal(restored.execution.state, "stopped", "the backup's execution authority is restored");
      assert.deepEqual(
        restored.execution.history.map((entry) => entry.authorizationId),
        [firstRestart.authorization.authorizationId, secondRestart.authorization.authorizationId],
        "the append-only history is the union of the backup and the newer durable registry, in order",
      );
      assert.deepEqual(restored.execution.history, secondRestart.state.execution.history);
    });
  });
});

describe("concurrent restarts against one renewed baseline", () => {
  it("records exactly one restart authorization and refuses the other without mutation", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const record = (nextAction: string) =>
        coordination.setMandateBaseline({
          coordinationDir: coordDir(root),
          implementationId: IMPLEMENTATION,
          supervisorSessionId: SUPERVISOR,
          supervisorSessionFile: supervisorFile(root),
          packet: mandatePacket("restart-race", nextAction),
        });
      record("first authorization basis");
      stopRegistry(root, { reason: "stop before concurrent restarts" });
      const renewal = record("renewed authorization basis");
      assert.equal(renewal.baseline.revision, 2);

      // Two independent processes both hold the same renewed baseline and
      // restart it concurrently. Exactly one may consume the durable stop.
      const script = join(root, "restart-race-two.mjs");
      writeFileSync(
        script,
        [
          'import { pathToFileURL } from "node:url";',
          "const [coordinationPath, coordinationDir, implementationId, revision, digest] = process.argv.slice(2);",
          "// The core path is passed in at runtime, so a static import cannot name it.",
          "const coordination = await import(pathToFileURL(coordinationPath).href);",
          "try {",
          "  const result = coordination.restartExecution({",
          "    coordinationDir,",
          "    implementationId,",
          "    supervisorSessionId: 'supervisor-session-a',",
          "    supervisorSessionFile: null,",
          "    isSubagentProcess: false,",
          "    expectedMandateRevision: Number(revision),",
          "    expectedMandateDigest: digest,",
          "    reason: 'concurrent restart',",
          "  });",
          "  process.stdout.write(JSON.stringify({",
          "    ok: true,",
          "    authorizationId: result.authorization.authorizationId,",
          "    history: result.state.execution.history.length,",
          "    state: result.state.execution.state,",
          "    revision: result.state.revision,",
          "  }));",
          "} catch (error) {",
          "  const current = coordination.readImplementation(coordinationDir, implementationId);",
          "  process.stdout.write(JSON.stringify({",
          "    ok: false,",
          "    code: error.code,",
          "    message: error.message,",
          "    history: current.execution.history.length,",
          "    state: current.execution.state,",
          "    revision: current.revision,",
          "  }));",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );

      const runChild = () =>
        runChildScript(
          script,
          [COORDINATION_PATH, coordDir(root), IMPLEMENTATION, "2", renewal.baseline.digest],
          "restart",
        );

      const results = await Promise.all([runChild(), runChild()]);
      const winners = results.filter((entry) => entry.ok);
      const refused = results.filter((entry) => !entry.ok);
      assert.equal(winners.length, 1, `exactly one restart may win: ${JSON.stringify(results)}`);
      assert.equal(refused.length, 1, `the other restart is refused: ${JSON.stringify(results)}`);
      const winner = winners[0]!;
      const loser = refused[0]!;
      assert.equal(winner.history, 1, "the successful restart appended exactly one authorization");
      assert.equal(winner.state, "running");
      assert.equal(loser.code, "conflict", JSON.stringify(loser));
      assert.match(String(loser.message), /not stopped/i);
      assert.equal(loser.history, 1, "the refused restart added no authorization");
      assert.equal(loser.state, "running");

      const final = read(root);
      assert.equal(final.execution.state, "running");
      // pi asserted `final.stop ?? null`: the state carries no top-level stop.
      assert.equal("stop" in final, false);
      assert.equal(final.execution.history.length, 1, "exactly one restart authorization in the history");
      assert.equal(final.execution.history[0]!.authorizationId, winner.authorizationId);
      assert.equal(final.execution.history[0]!.mandateRevision, 2);
      assert.equal(final.execution.history[0]!.priorStop.reason, "stop before concurrent restarts");
      assert.equal(final.revision, loser.revision, "the refused restart observed the winner's single durable write");

      // The refusal path stays mutation-free: repeating the same restart now
      // changes nothing at all.
      expectError(
        () =>
          coordination.restartExecution({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            supervisorSessionId: SUPERVISOR,
            supervisorSessionFile: supervisorFile(root),
            isSubagentProcess: false,
            expectedMandateRevision: 2,
            expectedMandateDigest: renewal.baseline.digest,
            reason: "concurrent restart",
          }),
        "conflict",
      );
      const afterRepeat = read(root);
      assert.equal(afterRepeat.revision, final.revision, "a refused restart writes nothing");
      assert.deepEqual(afterRepeat.execution, final.execution);
    });
  });
});
