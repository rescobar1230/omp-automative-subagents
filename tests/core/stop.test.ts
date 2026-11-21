/**
 * Stop intent, execution fencing and shutdown accounting (slice T2).
 *
 * Ports pi `test/phase3-coordination.test.mjs` 2494–4146 ("durable stop intent"
 * through "review-stage terminal proof survives event pruning") with the
 * fixtures they need from 67–240 and 2474–2492, 3006–3012.
 *
 * Seam: `src/core` exports against temp coordination dirs. Cross-process races
 * run separate node processes over one registry, as in pi; the children load
 * the TypeScript core through `--import tsx` instead of pi's Jiti loader.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as coordinationModule from "../../src/core/coordination.ts";
import type {
  CoordinationIo,
  EstablishOwnerInput,
  OwnerLease,
  PendingEvent,
  ShutdownEvidenceInput,
  WorkerRecord,
} from "../../src/core/coordination.ts";
import * as projectionModule from "../../src/core/projection.ts";
import type { SubagentLoadout } from "../../src/core/session.ts";
import { mergeModuleNamespaces, withTempDir } from "./helpers.ts";

const coordination = mergeModuleNamespaces({ coordination: coordinationModule, projection: projectionModule });

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const COORDINATION_URL = pathToFileURL(join(REPO_ROOT, "src", "core", "coordination.ts")).href;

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
  return withTempDir("core-stop", run);
}

function coordDir(root: string): string {
  return join(root, "coord");
}

function makeOwner(root: string, generation: number, overrides: Partial<EstablishOwnerInput> = {}) {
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

function establishRegistry(
  root: string,
  options: { implementationId?: string; supervisorSessionId?: string; owner?: OwnerLease } = {},
) {
  return coordination.establishImplementation({
    coordinationDir: coordDir(root),
    implementationId: options.implementationId ?? IMPLEMENTATION,
    supervisorSessionId: options.supervisorSessionId ?? SUPERVISOR,
    supervisorSessionFile: join(root, "sessions", "supervisor.jsonl"),
    owner: options.owner ?? makeOwner(root, 1),
  });
}

/** Every case reads an established registry; absence is a test failure. */
function read(root: string, implementationId = IMPLEMENTATION) {
  const state = coordination.readImplementation(coordDir(root), implementationId);
  assert.ok(state, `registry "${implementationId}" exists`);
  return state;
}

function begin(root: string, implementationId = IMPLEMENTATION) {
  return coordination.beginHandover({
    coordinationDir: coordDir(root),
    implementationId,
    supervisorSessionId: SUPERVISOR,
    isSubagentProcess: false,
    reason: "test handover",
  });
}

function acknowledge(root: string, options: { implementationId?: string } = {}) {
  const implementationId = options.implementationId ?? IMPLEMENTATION;
  const current = read(root, implementationId);
  return coordination.recordReadyAck({
    coordinationDir: coordDir(root),
    implementationId,
    generation: current.owner!.generation,
    handoverId: current.handover!.id,
    checkpoint: "# Checkpoint\n\n- stage: coordination-test\n",
    summary: "coordination test",
    pendingWork: "finish the remaining test slice",
  });
}

function commit(
  root: string,
  options: { implementationId?: string; expectedFromGeneration?: number; toOwner?: OwnerLease } = {},
) {
  const implementationId = options.implementationId ?? IMPLEMENTATION;
  const current = read(root, implementationId);
  return coordination.commitHandover({
    coordinationDir: coordDir(root),
    implementationId,
    supervisorSessionId: SUPERVISOR,
    isSubagentProcess: false,
    handoverId: current.handover!.id,
    expectedFromGeneration: options.expectedFromGeneration ?? current.handover!.fromGeneration,
    toOwner: options.toOwner ?? makeOwner(root, current.handover!.toGeneration),
  });
}

function adopt(root: string, options: { implementationId?: string } = {}) {
  const implementationId = options.implementationId ?? IMPLEMENTATION;
  const current = read(root, implementationId);
  return coordination.adoptGeneration({
    coordinationDir: coordDir(root),
    implementationId,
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

function expectError(fn: () => unknown, code: string): Error {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, `expected a CoordinationError with code "${code}", but nothing was thrown`);
  const error = thrown as Error & { code?: unknown };
  assert.equal(error.name, "CoordinationError");
  assert.equal(error.code, code, error.message);
  return error;
}

// ── Stop fixtures (pi coord 2474–2492) ──────────────────────────────────────

function supervisorFile(root: string): string {
  return join(root, "sessions", "supervisor.jsonl");
}

function stopRegistry(
  root: string,
  options: {
    implementationId?: string;
    supervisorSessionId?: string;
    isSubagentProcess?: boolean;
    reason?: string;
    evidence?: ShutdownEvidenceInput;
  } = {},
) {
  return coordination.requestStop({
    coordinationDir: coordDir(root),
    implementationId: options.implementationId ?? IMPLEMENTATION,
    supervisorSessionId: options.supervisorSessionId ?? SUPERVISOR,
    supervisorSessionFile: supervisorFile(root),
    isSubagentProcess: options.isSubagentProcess ?? false,
    ...(options.reason === undefined ? {} : { reason: options.reason }),
    ...(options.evidence === undefined ? {} : { evidence: options.evidence }),
  });
}

/** The caller identity `canDispatch` compares against the owner lease. */
function dispatchIdentity(owner: OwnerLease | null) {
  assert.ok(owner, "an owner lease is present");
  return { sessionFile: owner.sessionFile, runtimeId: owner.runtimeId };
}

function statePathOf(root: string, implementationId = IMPLEMENTATION): string {
  return join(coordDir(root), "implementations", implementationId, "state.json");
}

// Tampered registry fixtures and child-process output are raw JSON,
// deliberately outside the typed registry shape.
type RawJson = any;

function readRaw(path: string): RawJson {
  return JSON.parse(readFileSync(path, "utf8"));
}

/**
 * Run a script in a separate node process that loads the TypeScript core
 * through tsx (pi used a Jiti loader) and parse its single JSON stdout line.
 * The scripts `await import(coordinationUrl)`: the child has no static import
 * because the core's absolute URL is only known at test runtime.
 * Executor-form promise: the ES2023 lib in tsconfig has no
 * `Promise.withResolvers` typing.
 */
function runNodeScript(script: string, args: string[]): Promise<RawJson> {
  let resolve!: (value: RawJson) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<RawJson>((onResolve, onReject) => {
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
  child.on("exit", (code) => {
    if (code !== 0) {
      reject(new Error(`${args.join(" ")} exited ${code}: ${stderr}`));
      return;
    }
    try {
      resolve(JSON.parse(stdout));
    } catch {
      reject(new Error(`${args.join(" ")} produced unreadable output: ${stdout} ${stderr}`));
    }
  });
  return promise;
}

// ── Durable stop intent (pi coord 2494–2601) ────────────────────────────────

describe("durable stop intent", () => {
  it("persists supervisor provenance and timestamp before any external message, and repeats preserve the original evidence", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);

      // Unauthorized callers cannot stop: foreign supervisor sessions and
      // subagent/orchestrator processes are rejected before any mutation.
      expectError(() => stopRegistry(root, { supervisorSessionId: "foreign-supervisor" }), "forbidden");
      expectError(() => stopRegistry(root, { isSubagentProcess: true }), "forbidden");
      assert.equal(read(root).execution.state, "running", "a rejected stop mutates nothing");

      const first = stopRegistry(root, { reason: "user requested stop" });
      assert.equal(first.created, true);
      const stopped = read(root);
      assert.equal(stopped.execution.state, "stopped", "no workers exist, so worker accounting is complete");
      assert.ok(Number.isFinite(stopped.execution.stop!.requestedAt));
      assert.equal(stopped.execution.stop!.supervisorSessionId, SUPERVISOR);
      assert.equal(stopped.execution.stop!.supervisorSessionFile, supervisorFile(root));
      assert.equal(stopped.execution.stop!.reason, "user requested stop");
      // Execution, owner lifecycle, and handover phase stay distinct.
      assert.equal(stopped.owner!.status, "active");
      assert.equal(stopped.generationHighWater, 1);
      assert.equal(stopped.handover, null);

      const status = coordination.projectStatus(stopped);
      assert.equal(status.execution.state, "stopped");
      assert.equal(status.execution.requestedAt, stopped.execution.stop!.requestedAt);
      assert.equal(status.execution.requestedBySessionId, SUPERVISOR);
      assert.equal(status.execution.reason, "user requested stop");
      assert.equal(status.owner!.status, "active");
      assert.equal(status.phase, "none");

      const repeat = stopRegistry(root, { reason: "second stop request" });
      assert.equal(repeat.created, false);
      const after = read(root);
      assert.equal(after.execution.state, "stopped");
      assert.equal(
        after.execution.stop!.requestedAt,
        stopped.execution.stop!.requestedAt,
        "the original stop timestamp is preserved",
      );
      assert.equal(after.execution.stop!.reason, "user requested stop");
      assert.equal(after.execution.stop!.supervisorSessionId, SUPERVISOR);
    });
  });

  it("reads a pre-amendment registry as running but refuses malformed or contradictory execution authority", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const statePath = statePathOf(root);

      // Supported legacy schema: the execution field did not exist yet.
      const legacy = readRaw(statePath);
      legacy.version = 1;
      delete legacy.execution;
      writeFileSync(statePath, JSON.stringify(legacy, null, 2), "utf8");
      const readLegacy = read(root);
      assert.equal(readLegacy.execution.state, "running");
      assert.equal(readLegacy.execution.stop, null);
      assert.equal(
        coordination.canDispatch(readLegacy, 1, "subagent", dispatchIdentity(readLegacy.owner)).allowed,
        true,
        "legacy active behavior is preserved rather than guessed stopped",
      );

      const validStop = {
        supervisorSessionId: SUPERVISOR,
        supervisorSessionFile: supervisorFile(root),
        reason: "stop",
        requestedAt: 1_700_000_000_000,
      };
      const malformed: Array<[string, unknown]> = [
        ["unknown execution state", { state: "paused", stop: null, shutdown: null, updatedAt: 1 }],
        ["null execution", null],
        ["fenced without provenance", { state: "stop_requested", stop: null, shutdown: null, updatedAt: 1 }],
        ["running with stop provenance", { state: "running", stop: validStop, shutdown: null, updatedAt: 1 }],
        [
          "unknown shutdown state",
          {
            state: "stop_requested",
            stop: validStop,
            shutdown: { state: "maybe", at: 1, targetSessionFile: null, error: null },
            updatedAt: 1,
          },
        ],
        [
          "shutdown evidence without stop",
          {
            state: "running",
            stop: null,
            shutdown: { state: "sending", at: 1, targetSessionFile: null, error: null },
            updatedAt: 1,
          },
        ],
      ];
      for (const [label, execution] of malformed) {
        const tampered = readRaw(statePath);
        tampered.execution = execution;
        writeFileSync(statePath, JSON.stringify(tampered, null, 2), "utf8");
        const error = expectError(() => read(root), "corrupt");
        assert.match(error.message, /execution/i, label);
      }
    });
  });
});

// ── Execution fences (pi coord 2603–2817) ───────────────────────────────────

describe("stop fences managed execution without erasing evidence", () => {
  it("blocks dispatch, delivery, handover progression, registration, replacement, and launch sends", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      stopRegistry(root, { reason: "fence test" });
      const state = read(root);
      const identity = dispatchIdentity(state.owner);

      assert.equal(
        coordination.canDispatch(state, 1, "read", identity).allowed,
        true,
        "read-only evidence collection stays available while stopped",
      );
      assert.equal(coordination.canDispatch(state, 1, "subagents_list", identity).allowed, true);
      assert.equal(
        coordination.canDispatch(state, 1, "subagent_ready", identity).allowed,
        true,
        "checkpoint preservation is shutdown accounting, not new work",
      );
      for (const tool of ["subagent", "subagent_message", "write", "bash"]) {
        const decision = coordination.canDispatch(state, 1, tool, identity);
        assert.equal(decision.allowed, false, tool);
        assert.equal(decision.stop, true, tool);
        assert.match(decision.reason ?? "", /stop/i, tool);
      }
      assert.equal(coordination.canCurrentOwnerDeliver(state), false);

      expectError(() => begin(root), "conflict");
      assert.equal(read(root).handover, null, "no handover journal was prepared");

      expectError(
        () =>
          coordination.registerWorker({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            generation: 1,
            worker: runningWorker(1, "post-stop"),
          }),
        "conflict",
      );

      expectError(
        () =>
          coordination.beginOwnerReplacement({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            supervisorSessionId: SUPERVISOR,
            supervisorSessionFile: supervisorFile(root),
            reason: "try replacement",
          }),
        "conflict",
      );

      expectError(
        () =>
          coordination.reserveManagedEstablishment({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            supervisorSessionId: SUPERVISOR,
            supervisorSessionFile: supervisorFile(root),
            allowOwnerlessReplacement: true,
          }),
        "conflict",
      );

      // Delivery is suspended, not discarded: the event stays durable.
      const event = coordination.ensureEvent({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        event: resultEvent({ workerId: "w-one", name: "w-one" }),
      });
      assert.equal(event.created, true);
      assert.deepEqual(
        coordination.claimEventsForDelivery({
          coordinationDir: coordDir(root),
          implementationId: IMPLEMENTATION,
          generation: 1,
        }),
        [],
      );
      assert.equal(
        read(root).events.find((candidate: PendingEvent) => candidate.id === event.event.id)!.state,
        "pending",
      );
    });
  });

  it("refuses commit and the fresh-owner send gate after a stop, but adoption still attaches preserved workers", async () => {
    await withRoot(async (root) => {
      const implementationId = "impl-two";
      establishRegistry(root, {
        implementationId,
        owner: makeOwner(root, 1, { sessionFile: join(root, "sessions", "impl-two-owner.jsonl") }),
      });
      const prepared = begin(root, implementationId);
      acknowledge(root, { implementationId });
      stopRegistry(root, { implementationId, reason: "stop during preparation" });
      expectError(
        () =>
          commit(root, {
            implementationId,
            expectedFromGeneration: prepared.handover!.fromGeneration,
            toOwner: makeOwner(root, 2, { sessionFile: join(root, "sessions", "impl-two-owner-2.jsonl") }),
          }),
        "conflict",
      );
      const afterRefusedCommit = read(root, implementationId);
      assert.equal(afterRefusedCommit.handover!.phase, "prepared");
      assert.equal(
        afterRefusedCommit.execution.state,
        "stopped",
        "no workers exist for this implementation, so worker accounting is complete",
      );

      // A committed transfer that races a stop keeps its exact launched owner,
      // but the fence is claimed before any new send can start.
      const thirdId = "impl-three";
      establishRegistry(root, {
        implementationId: thirdId,
        owner: makeOwner(root, 1, { sessionFile: join(root, "sessions", "impl-three-owner.jsonl") }),
      });
      coordination.registerWorker({
        coordinationDir: coordDir(root),
        implementationId: thirdId,
        generation: 1,
        worker: runningWorker(1, "w-survive", { sessionFile: join(root, "sessions", "w-survive.jsonl") }),
      });
      const thirdPrepared = begin(root, thirdId);
      acknowledge(root, { implementationId: thirdId });
      const committed = commit(root, {
        implementationId: thirdId,
        expectedFromGeneration: thirdPrepared.handover!.fromGeneration,
        toOwner: makeOwner(root, 2, { sessionFile: join(root, "sessions", "impl-three-owner-2.jsonl") }),
      });
      stopRegistry(root, { implementationId: thirdId, reason: "stop after commit" });
      expectError(
        () =>
          coordination.markHandoverLaunchState({
            coordinationDir: coordDir(root),
            implementationId: thirdId,
            handoverId: committed.handover!.id,
            generation: committed.handover!.toOwner!.generation,
            state: "sending",
          }),
        "conflict",
      );
      assert.equal(
        read(root, thirdId).handover!.toOwner!.launchState,
        "pending",
        "stop was persisted before the send boundary, so no command may be claimed",
      );

      const adopted = adopt(root, { implementationId: thirdId });
      assert.equal(adopted.restored, false);
      assert.deepEqual(
        adopted.workers.map((worker: WorkerRecord) => worker.workerId),
        ["w-survive"],
        "technical adoption preserves the worker inventory",
      );
      const afterAdoption = read(root, thirdId);
      assert.equal(afterAdoption.owner!.status, "active");
      assert.equal(afterAdoption.execution.state, "stop_requested");
      assert.equal(
        coordination.canDispatch(
          afterAdoption,
          afterAdoption.owner!.generation,
          "subagent",
          dispatchIdentity(afterAdoption.owner),
        ).allowed,
        false,
        "ownership transfer does not lift the stop fence",
      );
    });
  });

  it("refuses to complete a reserved managed launch after a stop, and backup recovery preserves stop evidence", async () => {
    await withRoot(async (root) => {
      const implementationId = "impl-reserved";
      const reserved = coordination.reserveManagedEstablishment({
        coordinationDir: coordDir(root),
        implementationId,
        supervisorSessionId: SUPERVISOR,
        supervisorSessionFile: supervisorFile(root),
      });
      stopRegistry(root, { implementationId, reason: "stop before launch completion" });
      expectError(
        () =>
          coordination.establishImplementation({
            coordinationDir: coordDir(root),
            implementationId,
            supervisorSessionId: SUPERVISOR,
            supervisorSessionFile: supervisorFile(root),
            owner: makeOwner(root, 1, { sessionFile: join(root, "sessions", "reserved-owner.jsonl") }),
            expectedGeneration: reserved.generation,
          }),
        "conflict",
      );
      assert.equal(read(root, implementationId).owner, null, "the reserved launch stays unestablished");

      // Backup rotation happens before the stop write, so the backup still says
      // running. Explicit recovery must not resurrect execution authority.
      const stoppedAt = read(root, implementationId).execution.stop!.requestedAt;
      const restored = coordination.restoreBackup({
        coordinationDir: coordDir(root),
        implementationId,
        confirm: true,
        expectedSupervisorSessionId: SUPERVISOR,
        expectedSupervisorSessionFile: supervisorFile(root),
      });
      assert.equal(restored.execution.state, "stopped");
      assert.equal(restored.execution.stop!.requestedAt, stoppedAt);
      assert.equal(restored.execution.stop!.reason, "stop before launch completion");
      assert.match(restored.lastError!.message, /stop intent was preserved/i);
      assert.equal(read(root, implementationId).execution.state, "stopped");
    });
  });
});

// ── Shutdown evidence and dispatch races (pi coord 2819–3002) ───────────────

describe("stop shutdown evidence and concurrent dispatch races", () => {
  it("records an attempted shutdown before the outcome and never rewrites terminal evidence", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      expectError(
        () =>
          coordination.recordStopShutdown({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            state: "sending",
          }),
        "not-ready",
      );
      stopRegistry(root, { reason: "shutdown evidence" });
      coordination.recordStopShutdown({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        state: "sending",
        targetSessionFile: read(root).owner!.sessionFile,
      });
      let current = read(root);
      assert.equal(current.execution.shutdown!.state, "sending");
      assert.equal(current.execution.shutdown!.targetSessionFile, current.owner!.sessionFile);
      assert.equal(
        coordination.projectStatus(current).execution.shutdown!.state,
        "sending",
        "an interrupted send stays visibly unresolved instead of reading as cancelled",
      );

      coordination.recordStopShutdown({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        state: "delivered",
      });
      const deliveredAt = read(root).execution.shutdown!.at;
      current = coordination.recordStopShutdown({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        state: "failed",
        error: "must not overwrite already-crossed evidence",
      });
      assert.equal(current.execution.shutdown!.state, "delivered");
      assert.equal(current.execution.shutdown!.at, deliveredAt);
      assert.equal(current.execution.shutdown!.error, null);
    });
  });

  it("serializes concurrent stop and worker registration from independent processes behind one durable fence", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const script = join(root, "stop-race.mjs");
      writeFileSync(
        script,
        [
          "const [coordinationUrl, coordinationDir, implementationId, role, label] = process.argv.slice(2);",
          "const coordination = await import(coordinationUrl);",
          "try {",
          "  if (role === 'stop') {",
          "    const result = coordination.requestStop({",
          "      coordinationDir,",
          "      implementationId,",
          "      supervisorSessionId: 'supervisor-session-a',",
          "      supervisorSessionFile: null,",
          "      isSubagentProcess: false,",
          "      reason: 'race-' + label,",
          "    });",
          "    process.stdout.write(JSON.stringify({ role, label, created: result.created, at: result.state.execution.stop.requestedAt }));",
          "  } else {",
          "    const startedAt = Date.now();",
          "    coordination.registerWorker({",
          "      coordinationDir,",
          "      implementationId,",
          "      generation: 1,",
          "      worker: {",
          "        workerId: 'race-' + label,",
          "        runId: 'run-race-' + label,",
          "        name: 'race-' + label,",
          "        surface: '%race-' + label,",
          "        sessionFile: '/tmp/phase3-race/' + label + '.jsonl',",
          "        loadout: null,",
          "        startedAt,",
          "      },",
          "    });",
          "    process.stdout.write(JSON.stringify({ role, label, ok: true, startedAt }));",
          "  }",
          "} catch (error) {",
          "  process.stdout.write(JSON.stringify({ role, label, ok: false, code: error.code, message: error.message }));",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );

      const results = await Promise.all(
        [
          ["stop", "s1"],
          ["stop", "s2"],
          ["stop", "s3"],
          ["worker", "w1"],
          ["worker", "w2"],
          ["worker", "w3"],
        ].map(([role, label]) =>
          runNodeScript(script, [COORDINATION_URL, coordDir(root), IMPLEMENTATION, role!, label!]),
        ),
      );
      const stops = results.filter((entry) => entry.role === "stop");
      assert.equal(stops.filter((entry) => entry.created).length, 1, "exactly one stop created the original evidence");
      const creator = stops.find((entry) => entry.created);
      for (const stop of stops) {
        assert.ok(!stop.code, `stop ${stop.label} failed: ${stop.message}`);
        assert.equal(stop.at, creator.at, "every racing stop reports the same original timestamp");
      }

      // Every pre-fence registration that won the lock is still present; every
      // post-fence registration is refused. Neither is silently dropped.
      const registered = results.filter((entry) => entry.role === "worker" && entry.ok);
      const final = read(root);
      assert.ok(coordination.isExecutionFenced(final), "the race cannot lift the stop fence");
      // Pre-fence registrations are unresolved worker runs; if every
      // registration lost the race there are zero workers to account for.
      assert.equal(final.execution.state, registered.length > 0 ? "stop_requested" : "stopped");
      assert.equal(final.execution.stop!.reason, `race-${creator.label}`);
      assert.equal(coordination.canDispatch(final, 1, "subagent", dispatchIdentity(final.owner)).allowed, false);
      assert.ok(!existsSync(join(coordDir(root), "implementations", IMPLEMENTATION, "state.lock")));
      for (const entry of registered) {
        assert.ok(final.workers[`race-${entry.label}`], `lost worker ${entry.label}`);
      }
      for (const entry of results.filter((candidate) => candidate.role === "worker" && !candidate.ok)) {
        assert.equal(entry.code, "conflict", `${entry.label}: ${entry.message}`);
      }
      expectError(
        () =>
          coordination.registerWorker({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            generation: 1,
            worker: runningWorker(1, "post-race"),
          }),
        "conflict",
      );
    });
  });
});

// ── Shutdown accounting and derived manifest (pi coord 3004–3130) ───────────

function shutdownManifestPath(root: string, implementationId = IMPLEMENTATION): string {
  return coordination.coordinationPaths(coordDir(root), implementationId).shutdownManifestPath;
}

function readShutdownManifest(root: string, implementationId = IMPLEMENTATION): RawJson {
  return readRaw(shutdownManifestPath(root, implementationId));
}

type ManifestEntry = { workerId: string; runId: string; disposition: string; ref: string; path: string };

describe("shutdown accounting before reporting a completed stop", () => {
  it("records a disposition for every worker and only reports stopped after terminal evidence, then projects a final manifest", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      // One worker already finished before the stop; one is still running.
      coordination.registerWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        worker: runningWorker(1, "w-finished"),
      });
      coordination.finishWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        workerId: "w-finished",
        resultEventId: "result:w-finished:run-w-finished",
      });
      const finishedAt = read(root).workers["w-finished"]!.finishedAt;
      coordination.registerWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        worker: runningWorker(1, "w-running", {
          loadout: completeLoadout(),
          surface: "%w-running",
        }),
      });

      const evidence: ShutdownEvidenceInput = {
        candidates: [
          { ref: "abc1234", integrated: true, note: "merged candidate" },
          { ref: "dirty-7f2a", integrated: false },
        ],
        dirtyWorktrees: [{ path: "/tmp/worktree-a", detail: "uncommitted src change" }],
        checkGaps: ["full suite not rerun after the final test edit"],
        reviewGaps: ["Spec review pending"],
      };
      const stopped = stopRegistry(root, { reason: "user asked to stop", evidence });
      assert.equal(stopped.created, true);

      let current = read(root);
      assert.equal(current.execution.state, "stop_requested", "silence is not completion");
      assert.ok(current.shutdown, "worker accounting is durable with the stop intent");
      assert.equal(current.shutdown.scope, "worker-accounting");
      const dispositions = Object.fromEntries(
        current.shutdown.workers.map((worker) => [`${worker.workerId}:${worker.runId}`, worker]),
      );
      const finished = dispositions["w-finished:run-w-finished"];
      assert.ok(finished, "the finished worker has an explicit disposition");
      assert.equal(finished.terminal!.at, finishedAt);
      assert.equal(finished.terminal!.resultEventId, "result:w-finished:run-w-finished");
      assert.equal(finished.delivery, null, "finished workers are never messaged");
      const running = dispositions["w-running:run-w-running"];
      assert.ok(running, "the running worker has an explicit disposition");
      assert.equal(running.terminal, null);
      assert.equal(running.delivery, null);

      const registryRevision = current.revision;
      let manifest = readShutdownManifest(root);
      assert.equal(manifest.derived, true, "the file is a derived projection, not a second authority");
      assert.equal(manifest.authority, "registry");
      assert.equal(manifest.scope, "worker-accounting");
      assert.equal(manifest.kind, "incomplete");
      assert.equal(manifest.derivedFrom.registryRevision, registryRevision);
      assert.equal(manifest.stop.requestedAt, current.execution.stop!.requestedAt);
      assert.equal(manifest.stop.supervisorSessionId, SUPERVISOR);
      assert.equal(manifest.stop.reason, "user asked to stop");
      assert.deepEqual(
        manifest.unresolvedWorkerIds.map((entry: ManifestEntry) => `${entry.workerId}:${entry.runId}`),
        ["w-running:run-w-running"],
      );
      assert.deepEqual(manifest.candidates.integrated.map((entry: ManifestEntry) => entry.ref), ["abc1234"]);
      assert.deepEqual(manifest.candidates.unintegrated.map((entry: ManifestEntry) => entry.ref), ["dirty-7f2a"]);
      assert.equal(manifest.candidates.source, "supervisor-provided-unverified");
      assert.deepEqual(manifest.dirtyWorktrees.paths.map((entry: ManifestEntry) => entry.path), ["/tmp/worktree-a"]);
      assert.equal(manifest.dirtyWorktrees.source, "supervisor-provided-unverified");
      assert.deepEqual(manifest.checkGaps.items, ["full suite not rerun after the final test edit"]);
      assert.deepEqual(manifest.reviewGaps.items, ["Spec review pending"]);
      assert.equal(manifest.requiresFreshAuthorization, true);
      assert.match(manifest.freshAuthorization, /renewed mandate/i);
      assert.equal(manifest.preserved.workerRecords, 2);
      assert.equal(manifest.preserved.savedSandboxes, 3, "owner + both workers keep their saved sandbox");
      assert.equal(manifest.preserved.pendingEvents, 0);
      assert.equal(manifest.owner.shutdown, null, "owner messaging is tracked separately from worker accounting");

      // A late terminal observation resolves the worker and completes the stop.
      coordination.finishWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        workerId: "w-running",
        resultEventId: "result:w-running:run-w-running",
      });
      current = read(root);
      assert.equal(current.execution.state, "stopped");
      const settled = current.shutdown!.workers.find(
        (worker) => worker.workerId === "w-running" && worker.runId === "run-w-running",
      );
      assert.equal(settled!.terminal!.resultEventId, "result:w-running:run-w-running");
      manifest = readShutdownManifest(root);
      assert.equal(manifest.kind, "final");
      assert.deepEqual(manifest.unresolvedWorkerIds, []);
      assert.equal(manifest.derivedFrom.registryRevision, current.revision);

      // Repeating the stop preserves the original evidence and does not
      // manufacture a new effect or downgrade the completed accounting.
      const repeat = stopRegistry(root, { reason: "repeat" });
      assert.equal(repeat.created, false);
      current = read(root);
      assert.equal(current.execution.state, "stopped");
      assert.equal(current.execution.stop!.reason, "user asked to stop");
      assert.equal(current.shutdown!.workers.length, 2);
      assert.equal(readShutdownManifest(root).kind, "final");
    });
  });
});

// ── Late work and recovery (pi coord 3132–3250) ─────────────────────────────

describe("shutdown accounting reconciles late work instead of concealing it", () => {
  it("invalidates a final stop when a late run update reveals unresolved work, retaining the earlier terminal evidence", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      coordination.registerWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        worker: runningWorker(1, "w-late"),
      });
      stopRegistry(root, { reason: "stop before the crossed run update" });
      coordination.finishWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        workerId: "w-late",
        expectedRunId: "run-w-late",
        resultEventId: "result:w-late:run-w-late",
      });
      assert.equal(read(root).execution.state, "stopped");
      assert.equal(readShutdownManifest(root).kind, "final");

      // A run update whose send crossed the stop fence is preserved, and it
      // must invalidate the tidy conclusion rather than being hidden.
      coordination.updateWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        workerId: "w-late",
        patch: {
          runId: "run-w-late-2",
          runtimeId: "rt-w-late-2",
          status: "running",
          finishedAt: null,
          lastResultEventId: null,
        },
      });
      const reopened = read(root);
      assert.equal(reopened.execution.state, "stop_requested", "unresolved pre-fence work reopens the stop");
      const manifest = readShutdownManifest(root);
      assert.equal(manifest.kind, "incomplete");
      assert.deepEqual(
        manifest.unresolvedWorkerIds.map((entry: ManifestEntry) => entry.runId),
        ["run-w-late-2"],
      );
      assert.deepEqual(
        manifest.workerDispositions.map((entry: ManifestEntry) => `${entry.runId}:${entry.disposition}`).sort(),
        ["run-w-late-2:pending", "run-w-late:terminal"],
        "the earlier terminal run remains inspectable history",
      );

      // Observing the new run terminal completes the stop again.
      coordination.finishWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        workerId: "w-late",
        expectedRunId: "run-w-late-2",
        resultEventId: "result:w-late:run-w-late-2",
      });
      assert.equal(read(root).execution.state, "stopped");
      const final = readShutdownManifest(root);
      assert.equal(final.kind, "final");
      assert.deepEqual(final.unresolvedWorkerIds, []);
      assert.equal(final.workerDispositions.length, 2);
    });
  });

  it("keeps an unresolved running worker visible when recovery restores older inventory over a final stop", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const implementationDir = join(coordDir(root), "implementations", IMPLEMENTATION);
      const statePath = join(implementationDir, "state.json");
      coordination.registerWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        worker: runningWorker(1, "w-recovered"),
      });
      stopRegistry(root, { reason: "stop before recovery" });
      // The backup rotates on every write, so capture a stopped backup that
      // still shows the worker running before finishing it.
      const runningWorkerBackup = readFileSync(join(implementationDir, "state.json.bak"), "utf8");
      coordination.finishWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        workerId: "w-recovered",
        resultEventId: "result:w-recovered:run-w-recovered",
      });
      assert.equal(read(root).execution.state, "stopped");
      assert.equal(readShutdownManifest(root).kind, "final");

      // Unrelated damage forces explicit recovery from the older stopped backup
      // (which predates the terminal observation). The newer stop and its
      // accounting are preserved, and the older inventory invalidates final.
      const damaged = readRaw(statePath);
      damaged.events = { not: "an array" };
      writeFileSync(statePath, JSON.stringify(damaged, null, 2), "utf8");
      writeFileSync(join(implementationDir, "state.json.bak"), runningWorkerBackup, "utf8");

      const restored = coordination.restoreBackup({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        confirm: true,
        expectedSupervisorSessionId: SUPERVISOR,
        expectedSupervisorSessionFile: supervisorFile(root),
      });
      assert.equal(restored.execution.state, "stop_requested", "older inventory leaves unresolved work visible");
      assert.equal(restored.workers["w-recovered"]!.status, "running");
      const manifest = readShutdownManifest(root);
      assert.equal(manifest.kind, "incomplete");
      assert.deepEqual(
        manifest.unresolvedWorkerIds.map((entry: ManifestEntry) => entry.workerId),
        ["w-recovered"],
      );
    });
  });
});

// ── Worker shutdown delivery evidence (pi coord 3252–3385) ──────────────────

describe("worker shutdown delivery evidence stays uncertain until terminal", () => {
  it("keeps an interrupted send unresolved across reconciliation, never replays it, and refuses evidence for another run", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      coordination.registerWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        worker: runningWorker(1, "w-uncertain", { sessionFile: "/tmp/phase3-workers/w-uncertain.jsonl" }),
      });
      stopRegistry(root, { reason: "send crossed then crashed" });
      coordination.recordWorkerShutdown({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        workerId: "w-uncertain",
        runId: "run-w-uncertain",
        state: "sending",
        targetSessionFile: "/tmp/phase3-workers/w-uncertain.jsonl",
      });

      // A reload/reconciliation must not turn a crash-interrupted send into a
      // delivered message, cancel it, or replay it.
      const reconciled = coordination.reconcileShutdown({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
      });
      assert.equal(reconciled.changed, false, "reconciliation of unchanged evidence writes no new state");
      assert.equal(reconciled.state.execution.state, "stop_requested");
      let manifest = readShutdownManifest(root);
      assert.equal(manifest.kind, "incomplete");
      assert.equal(manifest.workerDispositions[0].delivery.state, "sending");
      assert.equal(manifest.workerDispositions[0].disposition, "requested");

      // A mismatched run cannot borrow this disposition.
      expectError(
        () =>
          coordination.recordWorkerShutdown({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            workerId: "w-uncertain",
            runId: "run-someone-else",
            state: "delivered",
          }),
        "conflict",
      );

      // The original sender may still report its outcome; transport evidence is
      // not terminal evidence, so the stop remains incomplete.
      coordination.recordWorkerShutdown({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        workerId: "w-uncertain",
        runId: "run-w-uncertain",
        state: "delivered",
      });
      let current = read(root);
      assert.equal(current.execution.state, "stop_requested");
      manifest = readShutdownManifest(root);
      assert.equal(manifest.workerDispositions[0].delivery.state, "delivered");
      assert.equal(manifest.workerDispositions[0].disposition, "requested");
      assert.equal(manifest.kind, "incomplete");

      // Terminal evidence wins; an attempted later delivery cannot downgrade it.
      coordination.finishWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        workerId: "w-uncertain",
        resultEventId: "result:w-uncertain:run-w-uncertain",
      });
      current = read(root);
      assert.equal(current.execution.state, "stopped");
      const settled = readShutdownManifest(root);
      assert.equal(settled.workerDispositions[0].disposition, "terminal");
      assert.equal(settled.kind, "final");
      coordination.recordWorkerShutdown({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        workerId: "w-uncertain",
        runId: "run-w-uncertain",
        state: "failed",
        error: "must not rewrite a terminal disposition",
      });
      current = read(root);
      assert.equal(current.execution.state, "stopped");
      assert.equal(
        current.shutdown!.workers[0]!.delivery!.state,
        "delivered",
        "terminal evidence is not downgraded by later delivery evidence",
      );
    });
  });

  it("marks a never-attempted send unreachable and only terminal evidence resolves it", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      coordination.registerWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        worker: runningWorker(1, "w-unreachable"),
      });
      stopRegistry(root, { reason: "worker unreachable" });
      coordination.recordWorkerShutdown({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        workerId: "w-unreachable",
        runId: "run-w-unreachable",
        state: "not_sent",
        error: "no reachable worker; send was never attempted",
      });
      assert.equal(read(root).execution.state, "stop_requested");
      const manifest = readShutdownManifest(root);
      assert.equal(manifest.workerDispositions[0].disposition, "unreachable");
      assert.equal(manifest.workerDispositions[0].delivery.state, "not_sent");
      assert.deepEqual(
        manifest.unresolvedWorkerIds.map((entry: ManifestEntry) => entry.disposition),
        ["unreachable"],
      );

      // An unreachable worker that later reports terminal evidence is resolved
      // by that observation alone; no blind replay is required.
      coordination.finishWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        workerId: "w-unreachable",
        resultEventId: "result:w-unreachable:run-w-unreachable",
      });
      assert.equal(read(root).execution.state, "stopped");
      assert.equal(readShutdownManifest(root).kind, "final");
    });
  });
});

// ── Reload, migration, concurrent evidence (pi coord 3387–3537) ─────────────

describe("shutdown accounting survives reload, migration, and concurrent evidence", () => {
  it("upgrades a version-2 stop registry on reconciliation and accounts for its already-running workers", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      coordination.registerWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        worker: runningWorker(1, "w-legacy-stop"),
      });
      stopRegistry(root, { reason: "version-2 era stop" });
      const statePath = statePathOf(root);
      const stoppedAt = read(root).execution.stop!.requestedAt;
      // Model the #2-era registry: no shutdown accounting or revision.
      const legacyStop = readRaw(statePath);
      legacyStop.version = 2;
      delete legacyStop.shutdown;
      delete legacyStop.revision;
      writeFileSync(statePath, JSON.stringify(legacyStop, null, 2), "utf8");

      const loaded = read(root);
      assert.equal(loaded.execution.state, "stop_requested");
      assert.equal(loaded.shutdown, null, "the older schema had no worker accounting");

      const reconciled = coordination.reconcileShutdown({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
      });
      assert.equal(reconciled.changed, true, "reconciliation creates the missing accounting");
      assert.equal(reconciled.state.version, 6);
      assert.equal(reconciled.state.execution.state, "stop_requested");
      assert.equal(reconciled.state.execution.stop!.requestedAt, stoppedAt);
      const manifest = readShutdownManifest(root);
      assert.equal(manifest.kind, "incomplete");
      assert.deepEqual(
        manifest.unresolvedWorkerIds.map((entry: ManifestEntry) => entry.workerId),
        ["w-legacy-stop"],
      );
      assert.equal(manifest.derivedFrom.registryRevision, read(root).revision);
    });
  });

  it("serializes a terminal observation against a delivery outcome without losing either evidence", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      coordination.registerWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        worker: runningWorker(1, "w-race"),
      });
      stopRegistry(root, { reason: "race terminal vs delivery" });
      coordination.recordWorkerShutdown({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        workerId: "w-race",
        runId: "run-w-race",
        state: "sending",
        targetSessionFile: "/tmp/phase3-workers/w-race.jsonl",
      });

      const script = join(root, "shutdown-race.mjs");
      writeFileSync(
        script,
        [
          "const [coordinationUrl, coordinationDir, role] = process.argv.slice(2);",
          "const coordination = await import(coordinationUrl);",
          "try {",
          "  if (role === 'finish') {",
          "    coordination.finishWorker({",
          "      coordinationDir, implementationId: 'impl-one', generation: 1,",
          "      workerId: 'w-race', expectedRunId: 'run-w-race',",
          "      resultEventId: 'result:w-race:run-w-race',",
          "    });",
          "  } else {",
          "    coordination.recordWorkerShutdown({",
          "      coordinationDir, implementationId: 'impl-one',",
          "      workerId: 'w-race', runId: 'run-w-race', state: 'delivered',",
          "    });",
          "  }",
          "  process.stdout.write(JSON.stringify({ role, ok: true }));",
          "} catch (error) {",
          "  process.stdout.write(JSON.stringify({ role, ok: false, code: error.code, message: error.message }));",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );

      const results = await Promise.all(
        ["finish", "deliver"].map((role) => runNodeScript(script, [COORDINATION_URL, coordDir(root), role])),
      );
      for (const result of results) assert.equal(result.ok, true, JSON.stringify(result));
      const state = read(root);
      assert.equal(state.execution.state, "stopped");
      const disposition = state.shutdown!.workers[0]!;
      assert.equal(disposition.terminal!.resultEventId, "result:w-race:run-w-race");
      assert.ok(
        ["sending", "delivered"].includes(disposition.delivery!.state),
        `delivery evidence is preserved, not invented: ${disposition.delivery!.state}`,
      );
      const manifest = readShutdownManifest(root);
      assert.equal(manifest.kind, "final");
      assert.equal(manifest.derivedFrom.registryRevision, state.revision);
    });
  });
});

// ── Bounded evidence and manifest recovery (pi coord 3539–3711) ─────────────

describe("bounded shutdown evidence and derived-manifest recovery", () => {
  it("rejects oversized or overlong supervisor references without mutating the registry", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const tooManyCandidates = Array.from({ length: 101 }, (_, index) => ({
        ref: `candidate-${index}`,
        integrated: true,
      }));
      expectError(() => stopRegistry(root, { evidence: { candidates: tooManyCandidates } }), "invalid");
      assert.equal(read(root).execution.state, "running", "a rejected stop mutates nothing");
      assert.equal(read(root).shutdown, null);
      assert.ok(!existsSync(shutdownManifestPath(root)), "no manifest is fabricated for a rejected stop");

      expectError(
        () => stopRegistry(root, { evidence: { candidates: [{ ref: "x".repeat(501), integrated: false }] } }),
        "invalid",
      );
      expectError(() => stopRegistry(root, { evidence: { checkGaps: ["y".repeat(1_001)] } }), "invalid");
      expectError(() => stopRegistry(root, { evidence: { dirtyWorktrees: [{ path: "" }] } }), "invalid");
      expectError(
        () =>
          stopRegistry(root, {
            // Deliberately ill-typed: the core validates untrusted tool input.
            evidence: { candidates: [{ ref: "x", integrated: "yes" as unknown as boolean }] },
          }),
        "invalid",
      );
      assert.equal(read(root).execution.state, "running");
    });
  });

  it("appends repeated evidence, reports contradictory integration claims, and labels absent references as unknown", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      stopRegistry(root, {
        reason: "append evidence",
        evidence: { candidates: [{ ref: "same-ref", integrated: true }], checkGaps: ["first gap"] },
      });
      stopRegistry(root, {
        evidence: {
          candidates: [{ ref: "same-ref", integrated: false }],
          checkGaps: ["second gap"],
          reviewGaps: ["review after stop"],
        },
      });
      const manifest = readShutdownManifest(root);
      assert.deepEqual(manifest.candidates.integrated.map((entry: ManifestEntry) => entry.ref), ["same-ref"]);
      assert.deepEqual(manifest.candidates.unintegrated.map((entry: ManifestEntry) => entry.ref), ["same-ref"]);
      assert.equal(manifest.conflicts.length, 1);
      assert.match(manifest.conflicts[0], /both integrated and unintegrated/);
      assert.deepEqual(manifest.checkGaps.items, ["first gap", "second gap"]);
      assert.deepEqual(manifest.reviewGaps.items, ["review after stop"]);
      assert.equal(
        manifest.limitations.some((entry: string) =>
          /dirty worktree references were supplied|cleanliness is unknown/i.test(entry),
        ),
        true,
      );
    });

    await withRoot(async (root) => {
      establishRegistry(root);
      stopRegistry(root, { reason: "no supplied references" });
      const manifest = readShutdownManifest(root);
      assert.deepEqual(manifest.candidates.integrated, []);
      assert.deepEqual(manifest.candidates.unintegrated, []);
      assert.deepEqual(manifest.dirtyWorktrees.paths, []);
      assert.deepEqual(manifest.checkGaps.items, []);
      assert.deepEqual(manifest.reviewGaps.items, []);
      assert.equal(manifest.candidates.source, "supervisor-provided-unverified");
      assert.equal(manifest.dirtyWorktrees.source, "supervisor-provided-unverified");
      assert.equal(
        manifest.limitations.some((entry: string) => /No candidate references were supplied/i.test(entry)),
        true,
      );
      assert.equal(
        manifest.limitations.some((entry: string) => /cleanliness is unknown, not verified clean/i.test(entry)),
        true,
      );
      assert.equal(
        manifest.limitations.some((entry: string) => /absence is unknown/i.test(entry)),
        true,
      );
    });
  });

  it("recreates a missing or stale derived manifest from durable accounting and reports a write failure without losing state", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      coordination.registerWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        worker: runningWorker(1, "w-projection"),
      });
      stopRegistry(root, { reason: "projection recovery" });
      const before = read(root);
      const manifestPath = shutdownManifestPath(root);
      assert.ok(existsSync(manifestPath));

      // A missing projection is regenerated; accounting/state revision do not
      // change and no send exists on this path.
      unlinkSync(manifestPath);
      const recreated = coordination.reconcileShutdown({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
      });
      assert.equal(recreated.changed, false, "regenerating the projection does not mutate state");
      assert.equal(recreated.state.revision, before.revision);
      assert.equal(recreated.projectionError, null);
      assert.equal(readShutdownManifest(root).derivedFrom.registryRevision, before.revision);

      // A stale projection is replaced with one derived from the registry.
      writeFileSync(
        manifestPath,
        JSON.stringify({ authority: "registry", derivedFrom: { registryRevision: before.revision - 1 } }),
        "utf8",
      );
      const refreshed = coordination.reconcileShutdown({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
      });
      assert.equal(refreshed.changed, false);
      assert.equal(readShutdownManifest(root).derivedFrom.registryRevision, before.revision);

      // A projection write failure is reported but cannot erase accounting or
      // switch the durable execution state.
      unlinkSync(manifestPath);
      const failingIo: CoordinationIo = {
        ...coordination.nodeCoordinationIo,
        writeAtomic(path, contents) {
          if (path === manifestPath) throw new Error("simulated disk full");
          return coordination.nodeCoordinationIo.writeAtomic(path, contents);
        },
      };
      const failed = coordination.reconcileShutdown({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        io: failingIo,
      });
      assert.match(failed.projectionError ?? "", /simulated disk full/);
      const after = read(root);
      assert.equal(after.execution.state, "stop_requested");
      assert.equal(after.shutdown!.workers[0]!.workerId, "w-projection");
      assert.equal(after.shutdown!.workers[0]!.terminal, null);
      assert.ok(!existsSync(manifestPath), "the failed projection was not partially written");
    });
  });
});

// ── Review-stage validator regressions (pi coord 3713–3776) ─────────────────

describe("review-stage shutdown validator regressions", () => {
  it("rejects overbound persisted evidence as corrupt instead of silently truncating it", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      stopRegistry(root, {
        evidence: {
          candidates: [{ ref: "one", integrated: true }],
          checkGaps: ["one gap"],
        },
      });
      const statePath = statePathOf(root);
      const original = readRaw(statePath);

      const overboundCandidates = structuredClone(original);
      overboundCandidates.shutdown.evidence.candidates = Array.from({ length: 101 }, (_, index) => ({
        ref: `candidate-${index}`,
        integrated: index % 2 === 0,
        note: null,
      }));
      writeFileSync(statePath, JSON.stringify(overboundCandidates), "utf8");
      const overboundBytes = readFileSync(statePath, "utf8");
      expectError(() => read(root), "corrupt");
      assert.equal(readFileSync(statePath, "utf8"), overboundBytes, "corrupt evidence is never truncated or rewritten");

      const overboundGaps = structuredClone(original);
      overboundGaps.shutdown.evidence.checkGaps = Array.from({ length: 101 }, (_, index) => `gap-${index}`);
      writeFileSync(statePath, JSON.stringify(overboundGaps), "utf8");
      expectError(() => read(root), "corrupt");

      const nonBooleanIntegration = structuredClone(original);
      nonBooleanIntegration.shutdown.evidence.candidates[0].integrated = "yes";
      writeFileSync(statePath, JSON.stringify(nonBooleanIntegration), "utf8");
      expectError(() => read(root), "corrupt");

      // A valid registry still reads after the rejected fixtures.
      writeFileSync(statePath, JSON.stringify(original), "utf8");
      assert.equal(read(root).execution.state, "stopped");
    });
  });

  it("rejects malformed worker identities before stop can construct unreadable accounting", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      coordination.registerWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        worker: runningWorker(1, "w-malformed"),
      });
      const statePath = statePathOf(root);
      const malformed = readRaw(statePath);
      malformed.workers["w-malformed"].runId = "";
      malformed.workers["w-malformed"].name = "";
      writeFileSync(statePath, JSON.stringify(malformed), "utf8");
      const malformedBytes = readFileSync(statePath, "utf8");

      expectError(() => read(root), "corrupt");
      expectError(() => stopRegistry(root, { reason: "must not write invalid accounting" }), "corrupt");
      assert.equal(readFileSync(statePath, "utf8"), malformedBytes, "no shutdown accounting was written");
      assert.ok(!existsSync(shutdownManifestPath(root)), "no manifest is fabricated from malformed identity");
    });
  });
});

// ── Review-stage revision high-water regressions (pi coord 3778–3842) ───────

describe("review-stage revision high-water regressions", () => {
  it("preserves an independently valid high revision beside unrelated corruption", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const statePath = statePathOf(root);
      stopRegistry(root, { reason: "revision high water" });
      const current = readRaw(statePath);
      current.revision = 42;
      current.events = { not: "an array" };
      writeFileSync(statePath, JSON.stringify(current, null, 2), "utf8");

      const restored = coordination.restoreBackup({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        confirm: true,
        expectedSupervisorSessionId: SUPERVISOR,
        expectedSupervisorSessionFile: supervisorFile(root),
      });
      assert.ok(restored.revision > 42, `restored revision ${restored.revision} must advance past the high water`);
      const persisted = readRaw(statePath);
      assert.ok(persisted.revision > 42);
      assert.equal(persisted.execution.state, "stopped");
      assert.equal(
        readShutdownManifest(root).derivedFrom.registryRevision,
        persisted.revision,
        "the derived projection uses the actual restored registry revision",
      );
    });
  });

  it("does not lower the revision when a running current registry restores an older stopped backup", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const implementationDir = join(coordDir(root), "implementations", IMPLEMENTATION);
      const statePath = join(implementationDir, "state.json");
      const backupPath = join(implementationDir, "state.json.bak");
      stopRegistry(root, { reason: "older stopped backup" });
      const stoppedBackup = readRaw(statePath);
      // Restore the registry to a running, higher-revision state with a stale
      // stopped backup (the backup predates this write).
      const running = readRaw(statePath);
      running.execution = { state: "running", stop: null, shutdown: null, updatedAt: 1 };
      running.shutdown = null;
      running.revision = 55;
      running.events = { not: "an array" };
      writeFileSync(statePath, JSON.stringify(running, null, 2), "utf8");
      writeFileSync(backupPath, JSON.stringify(stoppedBackup), "utf8");

      const restored = coordination.restoreBackup({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        confirm: true,
        expectedSupervisorSessionId: SUPERVISOR,
        expectedSupervisorSessionFile: supervisorFile(root),
      });
      assert.ok(restored.revision > 55, `restored revision ${restored.revision} must not regress`);
      assert.equal(restored.execution.state, "stopped", "the selected stopped backup still wins");
      assert.equal(
        readShutdownManifest(root).derivedFrom.registryRevision,
        read(root).revision,
        "no freshness collision after restore",
      );
    });
  });
});

// ── Review-stage projection freshness regressions (pi coord 3844–3898) ──────

describe("review-stage projection freshness regressions", () => {
  it("reports missing, stale, and same-revision-invalid projections from the actual registry revision", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      stopRegistry(root, { reason: "projection freshness" });
      const state = read(root);
      const manifestPath = shutdownManifestPath(root);
      const accounting = coordination.projectStatus(state).execution.shutdownAccounting;
      assert.ok(accounting, "accounting is projected");
      assert.equal(accounting.projection.freshness, "current");
      assert.equal(accounting.projection.registryRevision, state.revision);
      assert.equal(accounting.projection.fileRevision, state.revision);

      unlinkSync(manifestPath);
      assert.equal(
        coordination.projectStatus(read(root)).execution.shutdownAccounting!.projection.freshness,
        "missing",
      );

      writeFileSync(
        manifestPath,
        JSON.stringify({ authority: "registry", derivedFrom: { registryRevision: state.revision - 1 } }),
        "utf8",
      );
      assert.equal(
        coordination.projectStatus(read(root)).execution.shutdownAccounting!.projection.freshness,
        "stale",
      );

      // Same revision but malformed content must not read as current.
      writeFileSync(
        manifestPath,
        JSON.stringify({ derived: true, authority: "registry", derivedFrom: { registryRevision: state.revision } }),
        "utf8",
      );
      const invalid = coordination.projectStatus(read(root)).execution.shutdownAccounting!.projection;
      assert.equal(invalid.freshness, "invalid");
      assert.match(invalid.error ?? "", /does not match|malformed/i);

      // Reconciliation replaces the malformed same-revision projection.
      const reconciled = coordination.reconcileShutdown({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
      });
      assert.equal(reconciled.changed, false, "projection repair is not a durable accounting mutation");
      assert.equal(
        coordination.projectStatus(reconciled.state).execution.shutdownAccounting!.projection.freshness,
        "current",
      );
    });
  });
});

// ── Review-stage terminal evidence before sends (pi coord 3900–3934) ────────

describe("review-stage terminal evidence before shutdown sends", () => {
  it("treats a durable result event for the exact run as terminal evidence", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      coordination.registerWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        worker: runningWorker(1, "w-result-event"),
      });
      const event = coordination.ensureEvent({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        event: resultEvent({
          id: "result:w-result-event:run-w-result-event",
          workerId: "w-result-event",
          name: "w-result-event",
          runId: "run-w-result-event",
          payload: { summary: "completed before the stop was observed" },
        }),
      }).event;
      stopRegistry(root, { reason: "completion evidence already present" });
      const state = read(root);
      assert.equal(state.execution.state, "stopped", "result evidence resolves the run without a shutdown send");
      const disposition = state.shutdown!.workers.find((entry) => entry.workerId === "w-result-event")!;
      assert.equal(disposition.terminal!.resultEventId, event.id);
      assert.equal(disposition.terminal!.source, "finished");
      assert.equal(disposition.delivery, null, "no shutdown message is recorded for an already-completed run");
      assert.equal(readShutdownManifest(root).kind, "final");
    });
  });
});

// ── Review-stage atomic shutdown send claim (pi coord 3936–4059) ────────────

describe("review-stage atomic shutdown send claim", () => {
  it("returns claimed:false on every no-op instead of pretending an attempt was recorded", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      coordination.registerWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        worker: runningWorker(1, "w-claim"),
      });
      coordination.registerWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        worker: runningWorker(1, "w-completed-race"),
      });
      stopRegistry(root, { reason: "claim once" });
      const target = {
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        workerId: "w-claim",
        runId: "run-w-claim",
        expectedSurface: "%w-w-claim",
        expectedSessionFile: "/tmp/phase3-workers/w-claim.jsonl",
      };
      const first = coordination.claimWorkerShutdownSend(target);
      assert.equal(first.claimed, true);
      assert.equal(read(root).shutdown!.workers[0]!.delivery!.state, "sending");
      const second = coordination.claimWorkerShutdownSend(target);
      assert.equal(second.claimed, false, "a second stale snapshot cannot claim the same send");
      assert.match(second.reason ?? "", /already claimed|sending/i);

      coordination.recordWorkerShutdown({
        ...target,
        state: "delivered",
        targetSessionFile: target.expectedSessionFile,
      });
      const afterDelivery = coordination.claimWorkerShutdownSend(target);
      assert.equal(afterDelivery.claimed, false);
      assert.match(afterDelivery.reason ?? "", /delivered/i);

      // A completion event that lands after the dispatcher snapshot makes the
      // claim return false with terminal evidence instead of a fake attempt.
      coordination.ensureEvent({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        event: resultEvent({
          id: "result:w-completed-race:run-w-completed-race",
          workerId: "w-completed-race",
          name: "w-completed-race",
          runId: "run-w-completed-race",
          payload: { summary: "completed before the claim" },
        }),
      });
      const completedClaim = coordination.claimWorkerShutdownSend({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        workerId: "w-completed-race",
        runId: "run-w-completed-race",
        expectedSurface: "%w-w-completed-race",
        expectedSessionFile: "/tmp/phase3-workers/w-completed-race.jsonl",
      });
      assert.equal(completedClaim.claimed, false);
      assert.match(completedClaim.reason ?? "", /terminal evidence/i);
      const completed = read(root).shutdown!.workers.find((entry) => entry.workerId === "w-completed-race")!;
      assert.equal(completed.terminal!.provenance, "result_event");
      assert.equal(completed.delivery, null, "no send claim was persisted for a completed run");
    });
  });

  it("allows exactly one claim across concurrent independent processes", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      coordination.registerWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        worker: runningWorker(1, "w-concurrent-claim"),
      });
      stopRegistry(root, { reason: "concurrent claim" });
      const script = join(root, "claim-race.mjs");
      writeFileSync(
        script,
        [
          "const [coordinationUrl, coordinationDir, label] = process.argv.slice(2);",
          "const coordination = await import(coordinationUrl);",
          "try {",
          "  const result = coordination.claimWorkerShutdownSend({",
          "    coordinationDir, implementationId: 'impl-one',",
          "    workerId: 'w-concurrent-claim', runId: 'run-w-concurrent-claim',",
          "    expectedSurface: '%w-w-concurrent-claim',",
          "    expectedSessionFile: '/tmp/phase3-workers/w-concurrent-claim.jsonl',",
          "  });",
          "  process.stdout.write(JSON.stringify({ label, claimed: result.claimed, reason: result.reason }));",
          "} catch (error) {",
          "  process.stdout.write(JSON.stringify({ label, error: error.message, code: error.code }));",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      const results = await Promise.all(
        ["a", "b", "c"].map((label) => runNodeScript(script, [COORDINATION_URL, coordDir(root), label])),
      );
      assert.equal(results.filter((entry) => entry.claimed === true).length, 1);
      assert.equal(results.filter((entry) => entry.claimed === false).length, 2);
      assert.equal(read(root).shutdown!.workers[0]!.delivery!.state, "sending");
    });
  });
});

// ── Review-stage terminal proof survives pruning (pi coord 4061–4146) ───────

describe("review-stage terminal proof survives event pruning", () => {
  it("keeps a result-event terminal final after the historical event is pruned, while a new run still reopens the stop", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      coordination.registerWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        worker: runningWorker(1, "w-prune"),
      });
      const target = coordination.ensureEvent({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        event: resultEvent({
          id: "result:w-prune:run-w-prune",
          workerId: "w-prune",
          name: "w-prune",
          runId: "run-w-prune",
          payload: { summary: "completed" },
        }),
      }).event;
      stopRegistry(root, { reason: "completion before pruning" });
      let state = read(root);
      assert.equal(state.execution.state, "stopped");
      assert.equal(state.shutdown!.workers[0]!.terminal!.provenance, "result_event");
      assert.equal(state.shutdown!.workers[0]!.terminal!.runId, "run-w-prune");

      // Model history aging out: the result event is delivered, then more than
      // MAX_DELIVERED_EVENTS later delivered events push it out on the next
      // durable write.
      const statePath = statePathOf(root);
      const tampered = readRaw(statePath);
      const base = Date.now();
      tampered.events = tampered.events.map((event: RawJson) =>
        event.id === target.id
          ? {
              ...event,
              state: "delivered",
              deliveredAt: base,
              lastDeliveredGeneration: 1,
            }
          : event,
      );
      for (let index = 0; index < 300; index += 1) {
        tampered.events.push({
          id: `result:prune-${index}:run-prune-${index}`,
          kind: "result",
          workerId: `prune-${index}`,
          name: `prune-${index}`,
          runId: `run-prune-${index}`,
          ownerGeneration: 1,
          createdAt: base + index + 1,
          state: "delivered",
          claim: null,
          attempts: 0,
          deliveredAt: base + index + 1,
          lastDeliveredGeneration: 1,
          lastError: null,
          response: null,
          payload: { summary: "retained history" },
        });
      }
      writeFileSync(statePath, JSON.stringify(tampered, null, 2), "utf8");
      coordination.updateWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        workerId: "w-prune",
        patch: { entryCountAtRunStart: 0 },
      });

      state = read(root);
      assert.equal(
        state.events.some((event: PendingEvent) => event.id === target.id),
        false,
        "the referenced event was pruned by delivered-history retention",
      );
      assert.equal(state.execution.state, "stopped", "persisted terminal proof does not depend on the pruned event");
      assert.equal(state.shutdown!.workers[0]!.terminal!.provenance, "result_event");
      assert.equal(readShutdownManifest(root).kind, "final");

      // A genuinely new run is still unresolved and invalidates final.
      coordination.updateWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        workerId: "w-prune",
        patch: {
          runId: "run-w-prune-2",
          runtimeId: "rt-w-prune-2",
          status: "running",
          finishedAt: null,
          lastResultEventId: null,
        },
      });
      state = read(root);
      assert.equal(state.execution.state, "stop_requested");
      assert.equal(readShutdownManifest(root).kind, "incomplete");
      assert.deepEqual(
        readShutdownManifest(root).unresolvedWorkerIds.map((entry: ManifestEntry) => entry.runId),
        ["run-w-prune-2"],
      );
      const oldProof = state.shutdown!.workers.find((entry) => entry.runId === "run-w-prune")!;
      assert.equal(oldProof.terminal!.provenance, "result_event", "historical terminal proof remains inspectable");
    });
  });
});
