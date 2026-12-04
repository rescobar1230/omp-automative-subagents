/**
 * Registry core tests (slice T1).
 *
 * Ports pi `test/phase3-coordination.test.mjs` 336–2494: serialized
 * persistence and fail-closed recovery, handover transitions, supervisor
 * authority and stale generations, owner replacement, durable pending events,
 * the saved loadout, authoritative owner identity and the context-threshold
 * handover intent. Fixtures are copied from pi coord 67–262 and 2474–2489.
 *
 * Seam: `src/core` exports against temp coordination dirs (`tests/core/helpers.ts`).
 * The cross-process writer runs the TypeScript core through `tsx` instead of
 * pi's project-local Jiti loader.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as coordinationModule from "../../src/core/coordination.ts";
import type {
  CoordinationError,
  EstablishOwnerInput,
  ImplementationState,
  OwnerLease,
  WorkerRecord,
} from "../../src/core/coordination.ts";
import * as projectionModule from "../../src/core/projection.ts";
import { isCompleteSubagentLoadout, type SubagentLoadout } from "../../src/core/session.ts";
import { mergeModuleNamespaces, withTempDir } from "./helpers.ts";

const coordination = mergeModuleNamespaces({ coordination: coordinationModule, projection: projectionModule });

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const COORDINATION_PATH = join(REPO_ROOT, "src", "core", "coordination.ts");

// ── Fixtures (pi coord 67–262) ──────────────────────────────────────────────

const IMPLEMENTATION = "impl-one";
const SUPERVISOR = "supervisor-session-a";

type EventInput = Parameters<typeof coordinationModule.ensureEvent>[0]["event"];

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
  return withTempDir("core-registry", run);
}

function coordDir(root: string): string {
  return join(root, "coord");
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

function establishRegistry(
  root: string,
  options: { implementationId?: string; supervisorSessionId?: string; owner?: OwnerLease } = {},
): ImplementationState {
  return coordination.establishImplementation({
    coordinationDir: coordDir(root),
    implementationId: options.implementationId ?? IMPLEMENTATION,
    supervisorSessionId: options.supervisorSessionId ?? SUPERVISOR,
    supervisorSessionFile: join(root, "sessions", "supervisor.jsonl"),
    owner: options.owner ?? makeOwner(root, 1),
  });
}

/** Reads the registry; every pi call site assumes it exists (null fails the test). */
function read(root: string, implementationId = IMPLEMENTATION): ImplementationState {
  const state = coordination.readImplementation(coordDir(root), implementationId);
  assert.ok(state, `registry ${implementationId} is missing`);
  return state;
}

function begin(root: string, implementationId = IMPLEMENTATION): ImplementationState {
  return coordination.beginHandover({
    coordinationDir: coordDir(root),
    implementationId,
    supervisorSessionId: SUPERVISOR,
    isSubagentProcess: false,
    reason: "test handover",
  });
}

function acknowledge(
  root: string,
  options: { implementationId?: string; generation?: number; handoverId?: string; checkpoint?: string } = {},
) {
  const current = read(root, options.implementationId ?? IMPLEMENTATION);
  return coordination.recordReadyAck({
    coordinationDir: coordDir(root),
    implementationId: options.implementationId ?? IMPLEMENTATION,
    generation: options.generation ?? current.owner!.generation,
    handoverId: options.handoverId ?? current.handover!.id,
    checkpoint: options.checkpoint ?? "# Checkpoint\n\n- stage: coordination-test\n",
    summary: "coordination test",
    pendingWork: "finish the remaining test slice",
  });
}

function commit(
  root: string,
  options: {
    implementationId?: string;
    supervisorSessionId?: string;
    isSubagentProcess?: boolean;
    handoverId?: string;
    expectedFromGeneration?: number;
    toOwner?: OwnerLease;
  } = {},
): ImplementationState {
  const current = read(root, options.implementationId ?? IMPLEMENTATION);
  return coordination.commitHandover({
    coordinationDir: coordDir(root),
    implementationId: options.implementationId ?? IMPLEMENTATION,
    supervisorSessionId: options.supervisorSessionId ?? SUPERVISOR,
    isSubagentProcess: options.isSubagentProcess ?? false,
    handoverId: options.handoverId ?? current.handover!.id,
    expectedFromGeneration: options.expectedFromGeneration ?? current.handover!.fromGeneration,
    toOwner: options.toOwner ?? makeOwner(root, current.handover!.toGeneration),
  });
}

function adopt(
  root: string,
  options: {
    implementationId?: string;
    generation?: number;
    handoverId?: string;
    sessionFile?: string;
    sessionId?: string | null;
    surface?: string | null;
  } = {},
) {
  const current = read(root, options.implementationId ?? IMPLEMENTATION);
  return coordination.adoptGeneration({
    coordinationDir: coordDir(root),
    implementationId: options.implementationId ?? IMPLEMENTATION,
    generation: options.generation ?? current.handover!.toGeneration,
    handoverId: options.handoverId ?? current.handover!.id,
    sessionFile: options.sessionFile ?? current.owner!.sessionFile,
    sessionId: options.sessionId ?? current.owner!.sessionId,
    surface: options.surface ?? current.owner!.surface,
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

function expectError(fn: () => unknown, code: string): CoordinationError {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, `expected a CoordinationError with code "${code}", but nothing was thrown`);
  const error = thrown as CoordinationError;
  assert.equal(error.name, "CoordinationError");
  assert.equal(error.code, code, error.message);
  return error;
}

function caught(fn: () => unknown): CoordinationError | undefined {
  try {
    fn();
  } catch (error) {
    return error as CoordinationError;
  }
  return undefined;
}

/**
 * Contract fixture for the pre-upgrade runtime: its registry reader accepted
 * only `version: 1`. Downgrading the installed code must fail closed on the
 * upgraded file rather than silently dropping the fields it does not know.
 */
function previousRuntimeV1Reader(raw: unknown) {
  const value = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("state must be an object");
  }
  if (value.version !== 1) throw new Error(`unsupported state version ${String(value.version)}`);
  return value;
}

/** Contract fixture for the #2-era runtime: it accepts only versions 1 and 2. */
function previousRuntimeV2Reader(raw: unknown) {
  const value = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("state must be an object");
  }
  if (value.version !== 1 && value.version !== 2) {
    throw new Error(`unsupported state version ${String(value.version)}`);
  }
  return value;
}

// Stop fixtures (pi coord 2474–2489), used by the recovery cases below.

function supervisorFile(root: string): string {
  return join(root, "sessions", "supervisor.jsonl");
}

function stopRegistry(
  root: string,
  options: { implementationId?: string; supervisorSessionId?: string; isSubagentProcess?: boolean; reason?: string } = {},
) {
  return coordination.requestStop({
    coordinationDir: coordDir(root),
    implementationId: options.implementationId ?? IMPLEMENTATION,
    supervisorSessionId: options.supervisorSessionId ?? SUPERVISOR,
    supervisorSessionFile: supervisorFile(root),
    isSubagentProcess: options.isSubagentProcess ?? false,
    ...(options.reason === undefined ? {} : { reason: options.reason }),
  });
}

// ── Locking, corruption, and fail-closed recovery (pi coord 336–1032) ───────

describe("serialized persistence fails closed", () => {
  it("serializes concurrent mutations from independent processes without losing writes", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const workerScript = join(root, "concurrent-writer.mjs");
      writeFileSync(
        workerScript,
        [
          "const [coordinationUrl, coordinationDir, implementationId, label, iterations] = process.argv.slice(2);",
          "// The core's URL is only known at run time (the parent passes it), so the import is dynamic.",
          "const coordination = await import(coordinationUrl);",
          "let sharedCreated = 0;",
          "const shared = coordination.ensureEvent({",
          "  coordinationDir,",
          "  implementationId,",
          "  event: { id: 'result:shared:run-shared', kind: 'result', workerId: 'shared', name: 'shared', runId: 'run-shared', ownerGeneration: 1, payload: { label } },",
          "});",
          "if (shared.created) sharedCreated += 1;",
          "for (let index = 0; index < Number(iterations); index += 1) {",
          "  coordination.mutateImplementation(",
          "    coordinationDir,",
          "    implementationId,",
          "    (state) => {",
          "      if (!state) throw new Error('registry disappeared mid-write');",
          "      state.lastError = { code: 'concurrent', message: (state.lastError?.message ?? '') + label, at: Date.now() };",
          "      return { result: state };",
          "    },",
          "    { retryAttempts: 800, staleMs: 120000 },",
          "  );",
          "  coordination.ensureEvent({",
          "    coordinationDir,",
          "    implementationId,",
          "    event: { id: 'result:' + label + ':' + index, kind: 'result', workerId: label, name: label, runId: String(index), ownerGeneration: 1, payload: { index } },",
          "  });",
          "}",
          "process.stdout.write(JSON.stringify({ sharedCreated }));",
          "",
        ].join("\n"),
        "utf8",
      );

      const labels = ["a", "b", "c", "d", "e", "f"];
      const iterations = 10;
      const runs = labels.map(async (label) => {
        const child = spawn(
          process.execPath,
          [
            "--import",
            "tsx",
            workerScript,
            pathToFileURL(COORDINATION_PATH).href,
            coordDir(root),
            IMPLEMENTATION,
            label,
            String(iterations),
          ],
          { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => {
          stdout += chunk;
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk;
        });
        // `close` (not `exit`) so both pipes are drained before parsing.
        const [code] = await once(child, "close");
        if (code !== 0) throw new Error(`writer ${label} exited ${code}: ${stderr}`);
        try {
          return JSON.parse(stdout) as { sharedCreated: number };
        } catch {
          throw new Error(`writer ${label} produced unreadable output: ${stdout} ${stderr}`);
        }
      });

      const results = await Promise.all(runs);
      const state = read(root);

      // Every serialized read-modify-write survived: 6 writers x 10 appends.
      const message = state.lastError?.message ?? "";
      assert.equal(message.length, labels.length * iterations, `lost updates in "${message}"`);
      for (const label of labels) {
        assert.equal(
          message.split("").filter((character) => character === label).length,
          iterations,
          `writer ${label} lost an update`,
        );
      }
      // Cross-process dedup: the same event identity was created exactly once.
      assert.equal(
        results.reduce((sum, result) => sum + result.sharedCreated, 0),
        1,
      );
      assert.equal(state.events.filter((event) => event.id === "result:shared:run-shared").length, 1);
      assert.equal(state.events.length, labels.length * iterations + 1);
      assert.ok(!existsSync(join(coordDir(root), "implementations", IMPLEMENTATION, "state.lock")));
    });
  });

  it("refuses a corrupt registry instead of silently resetting ownership", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const statePath = join(coordDir(root), "implementations", IMPLEMENTATION, "state.json");
      const corrupted = '{"version": 1, "implementationId": "impl-one", "owner": {';
      writeFileSync(statePath, corrupted, "utf8");

      expectError(() => read(root), "corrupt");
      expectError(
        () =>
          coordination.registerWorker({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            generation: 1,
            worker: runningWorker(1, "w-one"),
          }),
        "corrupt",
      );
      // Fail closed means "no mutation", so the damaged evidence is untouched.
      assert.equal(readFileSync(statePath, "utf8"), corrupted);
      assert.ok(!existsSync(join(coordDir(root), "implementations", IMPLEMENTATION, "state.lock")));
    });
  });

  it("rejects registry states that parse but are structurally invalid", async () => {
    await withRoot(async (root) => {
      const state = establishRegistry(root);
      const statePath = join(coordDir(root), "implementations", IMPLEMENTATION, "state.json");

      writeFileSync(statePath, JSON.stringify({ ...state, version: 99 }), "utf8");
      expectError(() => read(root), "corrupt");

      writeFileSync(statePath, JSON.stringify({ ...state, coordinationDir: "relative/dir" }), "utf8");
      expectError(() => read(root), "corrupt");

      writeFileSync(statePath, JSON.stringify({ ...state, owner: { ...state.owner, generation: 0 } }), "utf8");
      expectError(() => read(root), "corrupt");

      writeFileSync(statePath, JSON.stringify({ ...state, events: {} }), "utf8");
      expectError(() => read(root), "corrupt");

      writeFileSync(statePath, JSON.stringify({ ...state, supervisorSessionId: "" }), "utf8");
      expectError(() => read(root), "corrupt");
    });
  });

  it("keeps the last good backup recoverable across repeated interruption after explicit operator archival", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      // A later mutation refreshes state.json.bak with a known-good registry.
      begin(root);
      const base = join(coordDir(root), "implementations", IMPLEMENTATION);
      const statePath = join(base, "state.json");
      writeFileSync(statePath, "corrupt-one", "utf8");
      expectError(
        () =>
          coordination.restoreBackup({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            confirm: true,
          }),
        "corrupt",
      );
      renameSync(statePath, join(base, "state.json.unreadable-one"));
      coordination.restoreBackup({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        confirm: true,
      });

      // Recovery must not consume the only good copy: a second interruption has
      // to be recoverable too, otherwise "recoverable error" is a one-shot.
      writeFileSync(statePath, "corrupt-two", "utf8");
      expectError(
        () =>
          coordination.restoreBackup({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            confirm: true,
          }),
        "corrupt",
      );
      renameSync(statePath, join(base, "state.json.unreadable-two"));
      const secondRecoveryError = caught(() =>
        coordination.restoreBackup({
          coordinationDir: coordDir(root),
          implementationId: IMPLEMENTATION,
          confirm: true,
        }),
      );
      assert.equal(
        secondRecoveryError,
        undefined,
        `second recovery failed with ${secondRecoveryError?.code}: ${secondRecoveryError?.message}`,
      );
      const state = read(root);
      assert.equal(state.owner!.status, "active");
      assert.equal(state.handover, null);
    });
  });

  it("preserves a durable stop when unrelated corruption makes the current registry unreadable", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const implementationDir = join(coordDir(root), "implementations", IMPLEMENTATION);
      const statePath = join(implementationDir, "state.json");
      // The stop write rotates state.json.bak to the pre-stop running registry.
      const stopped = stopRegistry(root, { reason: "preserve across recovery" });
      const stoppedAt = stopped.state.execution.stop!.requestedAt;

      // Damage only an unrelated field: execution authority stays independently
      // valid and carries the durable stop.
      const damaged = JSON.parse(readFileSync(statePath, "utf8"));
      damaged.events = { not: "an array" };
      writeFileSync(statePath, JSON.stringify(damaged, null, 2), "utf8");
      expectError(() => read(root), "corrupt");

      const restored = coordination.restoreBackup({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        confirm: true,
        expectedSupervisorSessionId: SUPERVISOR,
        expectedSupervisorSessionFile: supervisorFile(root),
      });
      assert.equal(restored.owner!.status, "active", "unrelated ownership evidence is restored");
      assert.equal(
        restored.execution.state,
        "stopped",
        "recovery cannot resurrect running authority; zero workers are accounted for",
      );
      assert.equal(restored.execution.stop!.requestedAt, stoppedAt);
      assert.equal(restored.execution.stop!.reason, "preserve across recovery");
      assert.equal(restored.execution.stop!.supervisorSessionId, SUPERVISOR);
      assert.match(restored.lastError!.message, /stop intent was preserved/i);
      assert.equal(read(root).execution.state, "stopped", "the preserved fence survives reload");
    });
  });

  it("preserves newer shutdown evidence when the current registry and the backup both carry a stop", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const implementationDir = join(coordDir(root), "implementations", IMPLEMENTATION);
      const statePath = join(implementationDir, "state.json");
      const backupPath = join(implementationDir, "state.json.bak");
      const stopped = stopRegistry(root, { reason: "newer evidence" });
      const stoppedAt = stopped.state.execution.stop!.requestedAt;
      const targetSessionFile = read(root).owner!.sessionFile;
      coordination.recordStopShutdown({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        state: "sending",
        targetSessionFile,
      });
      coordination.recordStopShutdown({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        state: "delivered",
        targetSessionFile,
      });
      assert.equal(read(root).execution.shutdown!.state, "delivered");
      // Rotation means the backup is the previous stopped write, still `sending`.
      assert.equal(JSON.parse(readFileSync(backupPath, "utf8")).execution.shutdown.state, "sending");

      const damaged = JSON.parse(readFileSync(statePath, "utf8"));
      damaged.events = { not: "an array" };
      writeFileSync(statePath, JSON.stringify(damaged, null, 2), "utf8");
      expectError(() => read(root), "corrupt");

      const restored = coordination.restoreBackup({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        confirm: true,
        expectedSupervisorSessionId: SUPERVISOR,
        expectedSupervisorSessionFile: supervisorFile(root),
      });
      assert.equal(restored.execution.state, "stopped", "zero workers are accounted for");
      assert.equal(restored.execution.stop!.requestedAt, stoppedAt);
      assert.equal(
        restored.execution.shutdown!.state,
        "delivered",
        "recovery keeps the newer shutdown evidence instead of the older backup",
      );
      assert.equal(restored.execution.shutdown!.targetSessionFile, targetSessionFile);
      assert.equal(read(root).execution.shutdown!.state, "delivered");
      assert.equal(restored.shutdown!.scope, "worker-accounting", "worker accounting is preserved beside stop evidence");
    });
  });

  it("refuses a wholly unreadable registry and recovers only after explicit operator archival", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      begin(root);
      const base = join(coordDir(root), "implementations", IMPLEMENTATION);
      const statePath = join(base, "state.json");
      const backupPath = join(base, "state.json.bak");
      const backupBefore = readFileSync(backupPath, "utf8");
      writeFileSync(statePath, "corrupt-one", "utf8");

      const refused = expectError(
        () =>
          coordination.restoreBackup({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            confirm: true,
          }),
        "corrupt",
      );
      assert.match(refused.message, /could not be validated/i);
      assert.match(refused.hint ?? "", /archive|move|rename/i);
      assert.equal(readFileSync(statePath, "utf8"), "corrupt-one", "refusal preserves the damaged evidence");
      assert.equal(readFileSync(backupPath, "utf8"), backupBefore, "refusal preserves the known-good backup");
      assert.ok(!existsSync(join(base, "corrupt")), "no automatic archive/removal happens on refusal");

      // The operator must deliberately archive the damaged registry; only then
      // does the explicit backup restore proceed.
      renameSync(statePath, join(base, "state.json.unreadable-1"));
      const first = coordination.restoreBackup({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        confirm: true,
      });
      assert.equal(first.owner!.status, "active");
      assert.equal(read(root).owner!.status, "active");

      // Recovery does not consume the only good copy: a second interruption is
      // recoverable by the same explicit operator action.
      writeFileSync(statePath, "corrupt-two", "utf8");
      expectError(
        () =>
          coordination.restoreBackup({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            confirm: true,
          }),
        "corrupt",
      );
      renameSync(statePath, join(base, "state.json.unreadable-2"));
      const second = coordination.restoreBackup({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        confirm: true,
      });
      assert.equal(second.owner!.status, "active");
    });
  });

  it("refuses recovery when a parseable registry cannot prove execution authority", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      begin(root);
      const implementationDir = join(coordDir(root), "implementations", IMPLEMENTATION);
      const statePath = join(implementationDir, "state.json");
      const good = JSON.parse(readFileSync(statePath, "utf8"));

      // Contradictory stop authority: a fenced state without provenance.
      const contradictory = {
        ...good,
        execution: { state: "stop_requested", stop: null, shutdown: null, updatedAt: Date.now() },
      };
      writeFileSync(statePath, JSON.stringify(contradictory), "utf8");
      expectError(
        () =>
          coordination.restoreBackup({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            confirm: true,
          }),
        "corrupt",
      );
      assert.equal(readFileSync(statePath, "utf8"), JSON.stringify(contradictory), "refusal mutates nothing");

      // An unsupported schema version cannot be interpreted safely.
      writeFileSync(statePath, JSON.stringify({ ...good, version: 99 }), "utf8");
      expectError(
        () =>
          coordination.restoreBackup({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            confirm: true,
          }),
        "corrupt",
      );

      // Supported pre-execution legacy: no stop could have been recorded, so
      // explicit recovery keeps working.
      const legacy = { ...good, version: 1 };
      delete legacy.execution;
      writeFileSync(statePath, JSON.stringify(legacy), "utf8");
      const restored = coordination.restoreBackup({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        confirm: true,
      });
      assert.equal(restored.execution.state, "running");
      assert.equal(restored.owner!.status, "active");
    });
  });

  it("upgrades a supported legacy registry atomically and a previous runtime refuses the upgraded file", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const implementationDir = join(coordDir(root), "implementations", IMPLEMENTATION);
      const statePath = join(implementationDir, "state.json");
      const backupPath = join(implementationDir, "state.json.bak");
      // A registry written before execution authority existed (supported v1).
      const legacy = JSON.parse(readFileSync(statePath, "utf8"));
      legacy.version = 1;
      delete legacy.execution;
      writeFileSync(statePath, JSON.stringify(legacy, null, 2), "utf8");

      // Compatibility read: missing execution authority in v1 means "running".
      assert.equal(read(root).execution.state, "running");

      // The next durable mutation persists the upgraded schema.
      const stopped = stopRegistry(root, { reason: "migrated stop" });
      assert.equal(stopped.state.version, 7, "the in-memory registry is upgraded");
      const persisted = JSON.parse(readFileSync(statePath, "utf8"));
      assert.equal(persisted.version, 7, "the upgrade is persisted");
      assert.equal(persisted.execution.state, "stopped", "no workers exist, so worker accounting is complete");
      assert.ok(persisted.revision >= 1, "the upgrade establishes the monotonic revision");
      assert.equal(persisted.execution.stop.reason, "migrated stop");
      assert.equal(read(root).version, 7);

      // Rotation kept the previous schema as the recoverable backup; only the
      // current file is upgraded.
      assert.equal(JSON.parse(readFileSync(backupPath, "utf8")).version, 1);

      // The previous runtime's v1-only reader fails closed on the upgrade; it
      // never rewrites or silently strips execution authority.
      assert.throws(() => previousRuntimeV1Reader(persisted), /unsupported state version 7/);
      assert.throws(() => previousRuntimeV1Reader(readFileSync(statePath, "utf8")), /unsupported state version 7/);
      // The #2-era runtime stops at version 2, so it cannot silently drop the
      // v3 shutdown accounting, v4 verification, or v5 mandate fields.
      assert.throws(() => previousRuntimeV2Reader(persisted), /unsupported state version 7/);
    });
  });

  it("upgrades a version-6 registry with no requests and persists the empty list", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const statePath = join(coordDir(root), "implementations", IMPLEMENTATION, "state.json");
      // A registry written before owner requests existed.
      const v6 = JSON.parse(readFileSync(statePath, "utf8"));
      v6.version = 6;
      delete v6.requests;
      writeFileSync(statePath, JSON.stringify(v6, null, 2), "utf8");

      const migrated = read(root);
      assert.equal(migrated.version, 7, "the supported v6 schema is upgraded in memory");
      assert.deepEqual(migrated.requests, [], "an absent requests field means no requests");

      stopRegistry(root, { reason: "persist the requests upgrade" });
      const persisted = JSON.parse(readFileSync(statePath, "utf8"));
      assert.equal(persisted.version, 7, "the next durable mutation persists the upgraded schema");
      assert.deepEqual(persisted.requests, [], "the upgraded registry records the field");
    });
  });

  it("never prunes resolved relays, and keeps pending requests", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      establishRegistry(root, {
        implementationId: "impl-two",
        owner: makeOwner(root, 1, { sessionFile: join(root, "sessions", "target.jsonl") }),
      });
      const owner = read(root).owner!;
      const expectedOwner = { sessionFile: owner.sessionFile, runtimeId: owner.runtimeId };
      const relayIds: string[] = [];
      for (let index = 0; index < 129; index += 1) {
        relayIds.push(
          coordination.fileRequest({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            generation: owner.generation,
            expectedOwner,
            kind: "relay",
            targetImplementationId: "impl-two",
            body: `relay ${index}`,
          }).id,
        );
      }
      for (const requestId of relayIds) {
        coordination.acknowledgeRequest({
          coordinationDir: coordDir(root),
          implementationId: IMPLEMENTATION,
          requestId,
          outcome: "declined",
          reason: "test decline",
        });
      }
      const pendingId = coordination.fileRequest({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: owner.generation,
        expectedOwner,
        kind: "relay",
        targetImplementationId: "impl-two",
        body: "pending relay stays listed",
      }).id;

      const persisted = read(root);
      const persistedRelays = persisted.requests.filter((request) => request.kind === "relay");
      assert.equal(persistedRelays.length, 130, "resolved and pending relays stay listed");
      assert.equal(
        persistedRelays.filter((request) => request.state !== "pending").length,
        129,
        "every resolved relay stays listed",
      );
      assert.equal(persistedRelays.find((request) => request.id === pendingId)?.state, "pending");
      const statusView = coordination.requestsForImplementation(coordDir(root), IMPLEMENTATION);
      assert.equal(
        statusView.requests.filter((request) => request.kind === "relay" && request.state !== "pending").length,
        129,
        "the status view lists every resolved relayed message",
      );
      assert.equal(
        statusView.requests.find((request) => request.id === pendingId)?.state,
        "pending",
        "the status view lists the pending request",
      );
    });
  });

  it("preserves legacy stop and shutdown evidence when migrating and recovering from an older backup", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const implementationDir = join(coordDir(root), "implementations", IMPLEMENTATION);
      const statePath = join(implementationDir, "state.json");
      const backupPath = join(implementationDir, "state.json.bak");
      // Snapshot the pre-stop running registry to model an older backup.
      const runningRaw = readFileSync(statePath, "utf8");
      const stopped = stopRegistry(root, { reason: "legacy durable stop" });
      const requestedAt = stopped.state.execution.stop!.requestedAt;
      const targetSessionFile = read(root).owner!.sessionFile;
      coordination.recordStopShutdown({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        state: "sending",
        targetSessionFile,
      });
      coordination.recordStopShutdown({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        state: "delivered",
        targetSessionFile,
      });

      // Model an interim v1 runtime: stop authority present, unrelated damage,
      // plus an older v1 backup that predates the stop and has no execution
      // field. Recovery must keep the stop and upgrade both to the new schema.
      const current = JSON.parse(readFileSync(statePath, "utf8"));
      current.version = 1;
      current.events = { not: "an array" };
      writeFileSync(statePath, JSON.stringify(current), "utf8");
      const legacyBackup = JSON.parse(runningRaw);
      legacyBackup.version = 1;
      delete legacyBackup.execution;
      writeFileSync(backupPath, JSON.stringify(legacyBackup), "utf8");

      const restored = coordination.restoreBackup({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        confirm: true,
      });
      assert.equal(restored.version, 7, "recovery persists the upgraded schema");
      assert.equal(restored.execution.state, "stopped");
      assert.equal(restored.execution.stop!.requestedAt, requestedAt);
      assert.equal(restored.execution.stop!.reason, "legacy durable stop");
      assert.equal(restored.execution.shutdown!.state, "delivered");
      assert.equal(restored.execution.shutdown!.targetSessionFile, targetSessionFile);
      assert.equal(restored.owner!.status, "active", "unrelated ownership evidence is restored");

      const persisted = JSON.parse(readFileSync(statePath, "utf8"));
      assert.equal(persisted.version, 7);
      assert.throws(() => previousRuntimeV1Reader(persisted), /unsupported state version 7/);
      // The preserved fence is still effective after the recovery/reload path.
      assert.equal(read(root).execution.state, "stopped");
      assert.equal(persisted.shutdown.scope, "worker-accounting", "worker accounting survives migration/recovery");
    });
  });

  it("fails closed on stale and unreadable locks, and clears one only on explicit confirmation", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const lockPath = join(coordDir(root), "implementations", IMPLEMENTATION, "state.lock");

      // Dead owner: stale lock is never treated as "free".
      writeFileSync(lockPath, JSON.stringify({ token: "t", pid: 2 ** 30, at: Date.now() - 120_000 }), "utf8");
      expectError(
        () =>
          coordination.mutateImplementation(coordDir(root), IMPLEMENTATION, (state) => ({ result: state }), {
            retryAttempts: 1,
          }),
        "stale-lock",
      );
      expectError(
        () =>
          coordination.clearStaleLock({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            confirm: false,
          }),
        "forbidden",
      );
      coordination.clearStaleLock({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        confirm: true,
      });
      assert.ok(!existsSync(lockPath));

      // Unreadable lock content is never assumed free. Its age is old, so this
      // is unambiguously a damaged lock, not a creation still in flight.
      writeFileSync(lockPath, "{not json", "utf8");
      const ancient = new Date(Date.now() - 120_000);
      utimesSync(lockPath, ancient, ancient);
      expectError(
        () =>
          coordination.mutateImplementation(coordDir(root), IMPLEMENTATION, (state) => ({ result: state }), {
            retryAttempts: 1,
          }),
        "stale-lock",
      );
      coordination.clearStaleLock({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        confirm: true,
      });

      // A live lock is busy, and is never "stale".
      writeFileSync(lockPath, JSON.stringify({ token: "live", pid: process.pid, at: Date.now() }), "utf8");
      expectError(
        () =>
          coordination.mutateImplementation(coordDir(root), IMPLEMENTATION, (state) => ({ result: state }), {
            retryAttempts: 1,
          }),
        "busy",
      );
      expectError(
        () =>
          coordination.clearStaleLock({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            confirm: true,
          }),
        "busy",
      );
      rmSync(lockPath, { force: true });
      coordination.clearStaleLock({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        confirm: true,
      });
    });
  });

  it("recovers a corrupt registry only from a confirmed backup after explicit operator archival", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      // A later mutation refreshes state.json.bak with the pre-mutation state.
      begin(root);
      const implementationDir = join(coordDir(root), "implementations", IMPLEMENTATION);
      const statePath = join(implementationDir, "state.json");
      writeFileSync(statePath, "definitely not json", "utf8");

      expectError(
        () =>
          coordination.restoreBackup({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            confirm: false,
          }),
        "forbidden",
      );
      // An unreadable current registry is unproven authority: refusal happens
      // before any mutation, and no automatic archive/removal occurs.
      expectError(
        () =>
          coordination.restoreBackup({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            confirm: true,
          }),
        "corrupt",
      );
      assert.equal(readFileSync(statePath, "utf8"), "definitely not json");
      assert.ok(!existsSync(join(implementationDir, "corrupt")), "nothing is archived automatically");

      // Deliberate operator action, after inspecting the damaged evidence.
      renameSync(statePath, join(implementationDir, "state.json.unreadable"));
      const restored = coordination.restoreBackup({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        confirm: true,
      });
      assert.equal(restored.owner!.generation, 1);
      assert.equal(restored.owner!.status, "active");
      assert.equal(restored.handover, null);
      assert.equal(restored.lastError!.code, "restored-backup");
      assert.equal(read(root).owner!.status, "active");
      // Recovery is not ownership invention: a fresh handover now works.
      assert.equal(begin(root).handover!.phase, "prepared");
    });
  });

  it("validates the exact transaction replacement before rotating backup or writing", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      begin(root); // creates state.json.bak with the valid owner snapshot
      const implementationDir = join(coordDir(root), "implementations", IMPLEMENTATION);
      const statePath = join(implementationDir, "state.json");
      const backupPath = join(implementationDir, "state.json.bak");
      const stateBefore = readFileSync(statePath, "utf8");
      const backupBefore = readFileSync(backupPath, "utf8");

      expectError(
        () =>
          coordination.mutateImplementation(coordDir(root), IMPLEMENTATION, () => ({
            result: { version: 1 },
          })),
        "corrupt",
      );
      assert.equal(readFileSync(statePath, "utf8"), stateBefore, "malformed replacement did not write state");
      assert.equal(readFileSync(backupPath, "utf8"), backupBefore, "malformed replacement did not rotate backup");

      const domainInvalid = JSON.parse(stateBefore);
      domainInvalid.generationHighWater = 0;
      expectError(
        () =>
          coordination.mutateImplementation(coordDir(root), IMPLEMENTATION, () => ({
            result: domainInvalid,
          })),
        "corrupt",
      );
      assert.equal(readFileSync(statePath, "utf8"), stateBefore);
      assert.equal(readFileSync(backupPath, "utf8"), backupBefore);

      const missingHighWater = JSON.parse(stateBefore);
      delete missingHighWater.generationHighWater;
      writeFileSync(statePath, JSON.stringify(missingHighWater), "utf8");
      expectError(() => read(root), "corrupt");
      writeFileSync(statePath, stateBefore, "utf8");

      // A malformed authoritative loadout (the classic `{}` widening bug) is
      // rejected on read; explicit backup recovery remains available.
      const malformed = JSON.parse(stateBefore);
      malformed.owner.loadout = {};
      writeFileSync(statePath, JSON.stringify(malformed), "utf8");
      expectError(() => read(root), "corrupt");
      const restored = coordination.restoreBackup({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        confirm: true,
      });
      assert.ok(restored.owner!.loadout);
      assert.equal(restored.owner!.loadout.model, "openai/gpt-6.1-sol");
      assert.equal(read(root).owner!.status, "active");
    });
  });
});

// ── Handover transitions (pi coord 1034–1333) ───────────────────────────────

describe("prepare → ready → commit → adopt → cancel/recover transitions", () => {
  it("prepares a handover journal that fences the old owner and targets the next generation", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const prepared = begin(root);
      assert.equal(prepared.handover!.phase, "prepared");
      assert.equal(prepared.handover!.fromGeneration, 1);
      assert.equal(prepared.handover!.toGeneration, 2);
      assert.equal(prepared.handover!.fromOwner.generation, 1);
      assert.equal(prepared.owner!.status, "retiring");
      assert.equal(prepared.owner!.generation, 1);
      assert.equal(prepared.handover!.toOwner, null);
      assert.match(prepared.handover!.checkpointPath ?? "", /checkpoints[\\/]h-.*\.md$/);

      // A second concurrent prepare must be rejected without replacing the
      // in-flight journal. The invariant is the rejection; the diagnostic code
      // is implementation detail (currently "not-ready: owner is retiring").
      const secondPrepare = caught(() => begin(root));
      assert.ok(secondPrepare, "a second concurrent prepare must be rejected");
      assert.ok(
        secondPrepare.code === "conflict" || secondPrepare.code === "not-ready",
        `unexpected rejection code ${secondPrepare.code}: ${secondPrepare.message}`,
      );
      const afterRejectedPrepare = read(root);
      assert.equal(afterRejectedPrepare.handover!.id, prepared.handover!.id);
      assert.equal(afterRejectedPrepare.handover!.phase, "prepared");
    });
  });

  it("requires a generation-tied checkpoint acknowledgement before commit", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      begin(root);

      expectError(() => commit(root), "not-ready");
      expectError(() => acknowledge(root, { handoverId: "h-unknown" }), "not-found");
      expectError(() => acknowledge(root, { generation: 2 }), "stale-generation");

      const { state, checkpointPath } = acknowledge(root);
      assert.equal(state.handover!.phase, "prepared");
      assert.equal(state.handover!.readyAck!.generation, 1);
      assert.equal(state.handover!.readyAck!.handoverId, state.handover!.id);
      assert.equal(state.handover!.readyAck!.checkpointPath, checkpointPath);
      assert.ok(existsSync(checkpointPath));
      assert.match(readFileSync(checkpointPath, "utf8"), /stage: coordination-test/);
      assert.equal(state.owner!.ready!.generation, 1);

      expectError(() => commit(root, { expectedFromGeneration: 2 }), "stale-generation");
      expectError(() => commit(root, { toOwner: makeOwner(root, 3) }), "invalid");

      const committed = commit(root);
      assert.equal(committed.handover!.phase, "committed");
      assert.equal(committed.owner!.generation, 2);
      assert.equal(committed.owner!.status, "pending_adoption");
      assert.equal(committed.handover!.toOwner!.generation, 2);
      assert.deepEqual(
        committed.previousOwners.map((owner) => owner.generation),
        [1],
      );
      assert.deepEqual(committed.previousOwners[0]!.loadout, completeLoadout());
    });
  });

  it("declares quiescence only for an acknowledgement newer than an idle owner snapshot", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      begin(root);
      const owner = read(root).owner!;
      const { state } = acknowledge(root);
      const ack = state.handover!.readyAck!;

      const idle = {
        runningChildId: owner.runtimeId,
        updatedAt: ack.acknowledgedAt + 1,
        latestEvent: "agent_end",
        phase: "waiting",
        agentActive: false,
        turnActive: false,
        providerActive: false,
        toolActive: false,
      };

      assert.equal(coordination.evaluateQuiescence(owner, null, idle).quiescent, false);
      assert.equal(coordination.evaluateQuiescence(owner, ack, null).quiescent, false);
      assert.equal(
        coordination.evaluateQuiescence(owner, ack, { ...idle, updatedAt: ack.acknowledgedAt - 1 }).quiescent,
        false,
      );
      assert.equal(coordination.evaluateQuiescence(owner, ack, { ...idle, toolActive: true }).quiescent, false);
      assert.equal(coordination.evaluateQuiescence(owner, ack, { ...idle, agentActive: true }).quiescent, false);
      assert.equal(coordination.evaluateQuiescence(owner, ack, { ...idle, providerActive: true }).quiescent, false);
      assert.equal(
        coordination.evaluateQuiescence(owner, ack, { ...idle, runningChildId: "another-runtime" }).quiescent,
        false,
      );
      assert.equal(
        coordination.evaluateQuiescence(owner, ack, { ...idle, latestEvent: "tool_start", phase: "running" })
          .quiescent,
        false,
      );
      assert.equal(coordination.evaluateQuiescence(owner, ack, idle).quiescent, true);
    });
  });

  it("cancels a pre-transfer preparation and restores the same active owner", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const prepared = begin(root);
      const cancelled = coordination.cancelHandover({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        supervisorSessionId: SUPERVISOR,
        isSubagentProcess: false,
        handoverId: prepared.handover!.id,
      });
      assert.equal(cancelled.handover!.phase, "cancelled");
      assert.equal(cancelled.owner!.generation, 1);
      assert.equal(cancelled.owner!.status, "active");
      assert.equal(cancelled.owner!.ready, null);
      assert.equal(cancelled.owner!.adoption, null);

      // A fresh preparation is allowed after cancellation and shadows history.
      const second = begin(root);
      assert.notEqual(second.handover!.id, prepared.handover!.id);
      assert.equal(read(root).handoverHistory.at(-1)!.phase, "cancelled");
    });
  });

  it("cancels preparation without resurrecting an owner that exited while preparing", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const prepared = begin(root);
      coordination.markOwnerExited({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        sessionFile: makeOwner(root, 1).sessionFile,
      });
      assert.equal(read(root).owner!.status, "exited");
      const cancelled = coordination.cancelHandover({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        supervisorSessionId: SUPERVISOR,
        isSubagentProcess: false,
        handoverId: prepared.handover!.id,
      });
      assert.equal(cancelled.handover!.phase, "cancelled");
      assert.equal(cancelled.owner!.generation, 1);
      assert.equal(cancelled.owner!.status, "exited", "a dead owner must never be restored as active");
      assert.equal(coordination.canDispatch(cancelled, 1, "bash").allowed, false);
    });
  });

  it("refuses to cancel a committed transfer and never resurrects the old owner", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      begin(root);
      acknowledge(root);
      const committed = commit(root);

      expectError(
        () =>
          coordination.cancelHandover({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            supervisorSessionId: SUPERVISOR,
            isSubagentProcess: false,
            handoverId: committed.handover!.id,
          }),
        "not-ready",
      );
      expectError(
        () =>
          coordination.failHandover({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            supervisorSessionId: SUPERVISOR,
            isSubagentProcess: false,
            handoverId: committed.handover!.id,
            reason: "abandon",
            abandon: false,
          }),
        "conflict",
      );

      const failed = coordination.failHandover({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        supervisorSessionId: SUPERVISOR,
        isSubagentProcess: false,
        handoverId: committed.handover!.id,
        reason: "adoption could not be completed",
        abandon: true,
      });
      assert.equal(failed.handover!.phase, "failed");
      assert.equal(failed.owner, null);
      assert.equal(failed.lastError, null);
      // Paused, not resurrected: the old generation cannot coordinate again.
      expectError(
        () =>
          coordination.registerWorker({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            generation: 1,
            worker: runningWorker(1, "w-resurrect"),
          }),
        "stale-generation",
      );
      expectError(() => begin(root), "not-ready");
      assert.ok(!read(root).workers["w-resurrect"]);
      // Yet an explicit supervisor replacement of the ownerless registry is allowed.
      const replaced = coordination.establishImplementation({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        supervisorSessionId: SUPERVISOR,
        supervisorSessionFile: null,
        owner: makeOwner(root, 5),
        replaceExisting: true,
      });
      assert.equal(replaced.owner!.generation, 5);
      assert.equal(replaced.handover, null);
    });
  });

  it("adopts a committed generation once, restoring the worker inventory", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      coordination.registerWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        worker: runningWorker(1, "w-running"),
      });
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

      begin(root);
      // Refusal before commit is the invariant; the exact code is detail.
      const earlyAdoption = caught(() => adopt(root));
      assert.ok(earlyAdoption, "adoption before commit must be refused");
      assert.ok(
        earlyAdoption.code === "stale-generation" || earlyAdoption.code === "not-ready",
        `unexpected refusal code ${earlyAdoption.code}: ${earlyAdoption.message}`,
      );
      acknowledge(root);
      commit(root);

      expectError(() => adopt(root, { sessionFile: join(root, "sessions", "intruder.jsonl") }), "forbidden");
      expectError(() => adopt(root, { surface: "%intruder" }), "forbidden");
      expectError(() => adopt(root, { generation: 1 }), "stale-generation");

      const adopted = adopt(root);
      assert.equal(adopted.restored, false);
      assert.deepEqual(
        adopted.workers.map((worker) => worker.workerId),
        ["w-running"],
      );
      assert.equal(adopted.state.handover!.phase, "adopted");
      assert.equal(adopted.state.owner!.status, "active");
      assert.equal(adopted.state.owner!.adoption!.generation, 2);
      assert.deepEqual(adopted.state.owner!.adoption!.workerIds, ["w-running"]);
      assert.equal(adopted.state.workers["w-running"]!.status, "running");
      assert.equal(adopted.state.workers["w-running"]!.ownerGeneration, 2);
      assert.equal(adopted.state.workers["w-finished"]!.status, "finished");

      // Runtime reload is idempotent: same generation, same inventory.
      const reloaded = adopt(root);
      assert.equal(reloaded.restored, true);
      assert.equal(reloaded.state.handover!.phase, "adopted");
      assert.equal(reloaded.state.owner!.adoption!.adoptedAt, adopted.state.owner!.adoption!.adoptedAt);
      assert.deepEqual(
        reloaded.workers.map((worker) => worker.workerId),
        ["w-running"],
      );
    });
  });
});

// ── Authority and stale-generation fencing (pi coord 1335–1547) ─────────────

describe("supervisor authority and stale generations", () => {
  it("rejects handover control from a foreign session or a subagent process", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      expectError(
        () =>
          coordination.beginHandover({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            supervisorSessionId: "foreign-session",
            isSubagentProcess: false,
          }),
        "forbidden",
      );
      expectError(
        () =>
          coordination.beginHandover({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            supervisorSessionId: SUPERVISOR,
            isSubagentProcess: true,
          }),
        "forbidden",
      );
      const prepared = begin(root);
      acknowledge(root);
      expectError(
        () =>
          coordination.commitHandover({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            supervisorSessionId: "foreign-session",
            isSubagentProcess: false,
            handoverId: prepared.handover!.id,
            expectedFromGeneration: 1,
            toOwner: makeOwner(root, 2),
          }),
        "forbidden",
      );
      expectError(
        () =>
          coordination.cancelHandover({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            supervisorSessionId: "foreign-session",
            isSubagentProcess: false,
            handoverId: prepared.handover!.id,
          }),
        "forbidden",
      );
      expectError(
        () =>
          coordination.failHandover({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            supervisorSessionId: "foreign-session",
            isSubagentProcess: false,
            handoverId: prepared.handover!.id,
            reason: "foreign",
            abandon: true,
          }),
        "forbidden",
      );
      assert.equal(read(root).handover!.phase, "prepared");
    });
  });

  it("fences dispatch for a stale generation and for a handover in flight", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const active = read(root);
      assert.equal(coordination.canDispatch(active, 1, "subagent").allowed, true);
      const stale = coordination.canDispatch(active, 2, "subagent");
      assert.equal(stale.allowed, false);
      assert.equal(stale.stale, true);
      assert.equal(stale.stop, true);

      begin(root);
      const prepared = read(root);
      assert.equal(coordination.canDispatch(prepared, 1, "subagent").allowed, false);
      assert.equal(coordination.canDispatch(prepared, 1, "subagent_ready").allowed, true);
      assert.equal(coordination.canDispatch(prepared, 1, "read").allowed, true);
      assert.equal(coordination.canDispatch(prepared, 1, "write").allowed, false);

      acknowledge(root);
      const acknowledged = read(root);
      assert.equal(coordination.canDispatch(acknowledged, 1, "read").allowed, false);
      assert.equal(coordination.canDispatch(acknowledged, 1, "subagent").allowed, false);
      // The acknowledgement tool stays reachable for an idempotent retry.
      assert.equal(coordination.canDispatch(acknowledged, 1, "subagent_ready").allowed, true);

      commit(root);
      assert.equal(coordination.canDispatch(read(root), 1, "subagent").stop, true);
      assert.equal(coordination.canDispatch(read(root), 2, "subagent").stop, true);
    });
  });

  it("ignores stale-generation callbacks so they cannot mutate the adopted owner", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      coordination.registerWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        worker: runningWorker(1, "w-live"),
      });
      begin(root);
      acknowledge(root);
      commit(root);
      adopt(root);
      const before = readFileSync(join(coordDir(root), "implementations", IMPLEMENTATION, "state.json"), "utf8");

      // Old watcher/shutdown paths running after transfer are inert.
      const exited = coordination.markOwnerExited({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        sessionFile: makeOwner(root, 1).sessionFile,
      });
      assert.ok(exited);
      expectError(
        () =>
          coordination.registerWorker({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            generation: 1,
            worker: runningWorker(1, "w-stale"),
          }),
        "stale-generation",
      );
      expectError(
        () =>
          coordination.updateWorker({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            generation: 1,
            workerId: "w-live",
            patch: { status: "finished" },
          }),
        "stale-generation",
      );
      expectError(
        () =>
          coordination.finishWorker({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            generation: 1,
            workerId: "w-live",
            resultEventId: "result:w-live:run-w-live",
          }),
        "stale-generation",
      );
      expectError(
        () =>
          coordination.claimEventsForDelivery({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            generation: 1,
          }),
        "stale-generation",
      );

      assert.equal(
        readFileSync(join(coordDir(root), "implementations", IMPLEMENTATION, "state.json"), "utf8"),
        before,
        "a stale-generation callback mutated the new generation's registry",
      );
      const state = read(root);
      assert.equal(state.owner!.generation, 2);
      assert.equal(state.owner!.status, "active");
      assert.equal(state.workers["w-live"]!.status, "running");
      assert.ok(!state.workers["w-stale"]);
    });
  });

  it("marks the current owner exited without touching preserved workers", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      coordination.registerWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        worker: runningWorker(1, "w-live"),
      });
      const before = read(root);
      const exited = coordination.markOwnerExited({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        sessionFile: before.owner!.sessionFile,
      });
      assert.ok(exited);
      assert.equal(exited.owner!.status, "exited");
      assert.equal(exited.lastError!.code, "owner-exited");
      assert.equal(exited.workers["w-live"]!.status, "running");
      assert.equal(coordination.canDispatch(exited, 1, "subagent").allowed, false);
      expectError(() => begin(root), "not-ready");
      // An exited owner cannot register new work either.
      expectError(
        () =>
          coordination.registerWorker({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            generation: 1,
            worker: runningWorker(1, "w-after-exit"),
          }),
        "not-ready",
      );
    });
  });
});

// ── Explicit owner replacement (pi coord 1549–1817) ─────────────────────────

describe("explicit owner replacement after adoption", () => {
  it("treats an adopted journal as terminal history and still refuses pending journals", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      coordination.registerWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        worker: runningWorker(1, "w-live"),
      });
      coordination.ensureEvent({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        expectedGeneration: 1,
        event: resultEvent({ id: "result:w-live:pending", ownerGeneration: 1 }),
      });
      begin(root);
      acknowledge(root);
      commit(root);
      adopt(root);
      const adopted = read(root);
      assert.equal(adopted.handover!.phase, "adopted");
      assert.equal(adopted.owner!.generation, 2);
      const adoptedJournalId = adopted.handover!.id;
      coordination.markOwnerExited({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 2,
        sessionFile: adopted.owner!.sessionFile,
      });
      const exited = read(root);
      assert.equal(exited.owner!.status, "exited");
      assert.equal(exited.handover!.phase, "adopted");
      assert.equal(coordination.isTerminalHandoverPhase(exited.handover!.phase), true);

      const replaced = coordination.beginOwnerReplacement({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        supervisorSessionId: SUPERVISOR,
        supervisorSessionFile: join(root, "sessions", "supervisor.jsonl"),
        reason: "explicit replacement after the adopted owner exited",
      });
      assert.equal(replaced.handover!.origin, "owner-recovery");
      assert.equal(replaced.handover!.phase, "prepared");
      assert.ok(replaced.generationHighWater > exited.generationHighWater);
      assert.equal(replaced.owner!.generation, exited.owner!.generation);
      assert.equal(replaced.owner!.status, "paused");
      assert.ok(replaced.handover!.toGeneration > exited.generationHighWater);
      assert.ok(replaced.handover!.toGeneration > exited.owner!.generation);
      assert.equal(replaced.handover!.fromOwner.status, "exited", "the exited provenance is preserved");
      assert.deepEqual(replaced.workers["w-live"], exited.workers["w-live"]);
      assert.equal(replaced.workers["w-live"]!.ownerGeneration, 2);
      assert.equal(replaced.events.find((event) => event.id === "result:w-live:pending")!.state, "pending");
      const history = replaced.handoverHistory.find((entry) => entry.id === adoptedJournalId);
      assert.ok(history, "the replaced adopted journal must be preserved as history");
      assert.equal(history.phase, "adopted");
      assert.equal(history.toGeneration, 2);

      // A pending recovery journal still blocks another replacement, and a
      // foreign supervisor can never replace this owner.
      expectError(
        () =>
          coordination.beginOwnerReplacement({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            supervisorSessionId: SUPERVISOR,
            supervisorSessionFile: join(root, "sessions", "supervisor.jsonl"),
            reason: "second replacement must wait",
          }),
        "conflict",
      );
      expectError(
        () =>
          coordination.beginOwnerReplacement({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            supervisorSessionId: "foreign-supervisor",
            supervisorSessionFile: join(root, "sessions", "foreign.jsonl"),
            reason: "foreign replacement",
          }),
        "forbidden",
      );
    });
  });

  it("reads journals without an explicit origin and never reactivates legacy synthetic recovery", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      begin(root);
      const statePath = coordination.coordinationPaths(coordDir(root), IMPLEMENTATION).statePath;
      const normal = JSON.parse(readFileSync(statePath, "utf8"));
      delete normal.handover.origin;
      writeFileSync(statePath, JSON.stringify(normal, null, 2), "utf8");
      assert.equal(read(root).handover!.origin, "manual", "a normal journal stays readable without the new field");
      const cancelled = coordination.cancelHandover({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        supervisorSessionId: SUPERVISOR,
        isSubagentProcess: false,
        handoverId: read(root).handover!.id,
      });
      assert.equal(cancelled.owner!.status, "active", "a normal cancel still restores the live owner");

      // Unknown discriminants are corruption, never guessed.
      const unknown = JSON.parse(readFileSync(statePath, "utf8"));
      unknown.handover.origin = "something-else";
      writeFileSync(statePath, JSON.stringify(unknown, null, 2), "utf8");
      expectError(() => read(root), "corrupt");
    });

    await withRoot(async (root) => {
      establishRegistry(root);
      coordination.markOwnerExited({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        sessionFile: makeOwner(root, 1).sessionFile,
      });
      const replacement = coordination.beginOwnerReplacement({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        supervisorSessionId: SUPERVISOR,
        supervisorSessionFile: join(root, "sessions", "supervisor.jsonl"),
        reason: "legacy shape fixture",
      });
      const statePath = coordination.coordinationPaths(coordDir(root), IMPLEMENTATION).statePath;
      const legacy = JSON.parse(readFileSync(statePath, "utf8"));
      // Reproduce the pre-discriminant synthesized journal shape.
      delete legacy.handover.origin;
      legacy.handover.fromOwner = { ...legacy.handover.fromOwner, status: "retiring" };
      legacy.handover.readyAck = {
        handoverId: replacement.handover!.id,
        generation: 1,
        checkpointPath: "",
        summary: "owner exited; synthetic",
        pendingWork: null,
        acknowledgedAt: replacement.handover!.requestedAt,
        runtimePid: 0,
      };
      writeFileSync(statePath, JSON.stringify(legacy, null, 2), "utf8");
      const inferred = read(root);
      assert.equal(inferred.handover!.origin, "owner-recovery", "the synthetic shape is safely inferable");
      assert.equal(coordination.canDispatch(inferred, 1, "bash").allowed, false);
      expectError(
        () =>
          coordination.cancelHandover({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            supervisorSessionId: SUPERVISOR,
            isSubagentProcess: false,
            handoverId: inferred.handover!.id,
          }),
        "conflict",
      );
      assert.equal(read(root).owner!.status, "paused", "a legacy recovery journal is never reactivated on cancel");
    });
  });

  it("refuses to commit a legacy synthetic recovery journal that still carries a readyAck", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      coordination.markOwnerExited({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        sessionFile: makeOwner(root, 1).sessionFile,
      });
      const replacement = coordination.beginOwnerReplacement({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        supervisorSessionId: SUPERVISOR,
        supervisorSessionFile: join(root, "sessions", "supervisor.jsonl"),
        reason: "legacy synthetic ack fixture",
      });
      const statePath = coordination.coordinationPaths(coordDir(root), IMPLEMENTATION).statePath;
      const legacy = JSON.parse(readFileSync(statePath, "utf8"));
      // Pre-discriminant shape: inferred recovery + retiring fromOwner + the
      // harness-fabricated readyAck. Presence of that ack must not authorize a commit.
      delete legacy.handover.origin;
      legacy.handover.fromOwner = { ...legacy.handover.fromOwner, status: "retiring" };
      legacy.handover.readyAck = {
        handoverId: replacement.handover!.id,
        generation: 1,
        checkpointPath: "",
        summary: "owner exited; synthetic",
        pendingWork: null,
        acknowledgedAt: replacement.handover!.requestedAt,
        runtimePid: 0,
      };
      writeFileSync(statePath, JSON.stringify(legacy, null, 2), "utf8");
      const loaded = read(root);
      assert.equal(loaded.handover!.origin, "owner-recovery");
      assert.ok(loaded.handover!.readyAck, "the legacy journal carries the synthetic ack");
      const bytes = readFileSync(statePath, "utf8");

      expectError(
        () =>
          coordination.commitHandover({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            supervisorSessionId: SUPERVISOR,
            isSubagentProcess: false,
            handoverId: loaded.handover!.id,
            expectedFromGeneration: 1,
            toOwner: makeOwner(root, loaded.handover!.toGeneration),
          }),
        "conflict",
      );
      assert.equal(readFileSync(statePath, "utf8"), bytes, "a refused legacy commit must not mutate the registry");
      assert.equal(read(root).owner!.status, "paused");
      assert.equal(read(root).handover!.phase, "prepared");

      // Abandoning stays available, and re-establishment after abandon works.
      const abandoned = coordination.failHandover({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        supervisorSessionId: SUPERVISOR,
        isSubagentProcess: false,
        handoverId: loaded.handover!.id,
        reason: "abandon legacy synthetic recovery",
        abandon: true,
      });
      assert.equal(abandoned.owner, null);
      const reestablished = coordination.establishImplementation({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        supervisorSessionId: SUPERVISOR,
        supervisorSessionFile: join(root, "sessions", "supervisor.jsonl"),
        owner: makeOwner(root, 9),
        replaceExisting: true,
      });
      assert.equal(reestablished.owner!.status, "active");
      assert.equal(reestablished.owner!.generation, 9);
    });
  });

  it("refuses replacement while a committed journal is still pending", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      begin(root);
      acknowledge(root);
      commit(root);
      const statePath = coordination.coordinationPaths(coordDir(root), IMPLEMENTATION).statePath;
      const committed = JSON.parse(readFileSync(statePath, "utf8"));
      // Simulate a crash-reported exited lease while the committed journal has
      // not been adopted: the non-terminal journal still blocks replacement.
      committed.owner = { ...committed.owner, status: "exited" };
      writeFileSync(statePath, JSON.stringify(committed, null, 2), "utf8");
      const bytes = readFileSync(statePath, "utf8");
      expectError(
        () =>
          coordination.beginOwnerReplacement({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            supervisorSessionId: SUPERVISOR,
            supervisorSessionFile: join(root, "sessions", "supervisor.jsonl"),
            reason: "committed journal must not be replaced",
          }),
        "conflict",
      );
      assert.equal(readFileSync(statePath, "utf8"), bytes, "a refused replacement must not mutate the registry");
    });
  });
});

// ── Pending event identity, dedup, and delivery (pi coord 1819–2106) ────────

describe("durable pending events", () => {
  it("derives stable event identities from logical worker and run identity", () => {
    assert.equal(coordination.resultEventId("w-one", "run-7"), "result:w-one:run-7");
    assert.equal(coordination.resultEventId("w-one", "run-8"), "result:w-one:run-8");
    assert.equal(coordination.questionEventId("w-one", 1_700_000_000_000), "question:w-one:1700000000000");
    assert.equal(coordination.questionEventId("w-one", "ask-1"), "question:w-one:ask-1");
    assert.equal(coordination.contextEventId("w-one", "run-7", 42, "90"), "context:w-one:run-7:42:90");
    assert.equal(coordination.contextEventId("w-one", null, 42, "90"), "context:w-one:none:42:90");
    assert.notEqual(
      coordination.contextEventId("w-one", "run-7", 42, "90"),
      coordination.contextEventId("w-one", "run-7", 42, "75"),
    );
  });

  it("dedups an event by identity and never resurrects a delivered event", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const first = coordination.ensureEvent({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        event: resultEvent(),
      });
      assert.equal(first.created, true);
      const second = coordination.ensureEvent({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        event: resultEvent({ payload: { summary: "duplicate delivery attempt" } }),
      });
      assert.equal(second.created, false);
      assert.equal(second.event.id, first.event.id);
      assert.equal(second.event.createdAt, first.event.createdAt);
      assert.equal(second.event.payload.summary, "worker finished");
      assert.equal(read(root).events.length, 1);

      const [claimed] = coordination.claimEventsForDelivery({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
      });
      assert.ok(claimed);
      coordination.finalizeEventDelivery({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        eventId: claimed.event.id,
        token: claimed.token,
        delivered: true,
      });
      assert.equal(coordination.isEventDelivered(read(root), first.event.id), true);

      const replay = coordination.ensureEvent({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        event: resultEvent(),
      });
      assert.equal(replay.created, false);
      assert.equal(replay.event.state, "delivered");
      const state = read(root);
      assert.equal(state.events.length, 1);
      assert.equal(state.events[0]!.state, "delivered");
    });
  });

  it("claims once, rejects a foreign claim token, and keeps failed deliveries retryable", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      for (const id of ["w-one", "w-two"]) {
        coordination.ensureEvent({
          coordinationDir: coordDir(root),
          implementationId: IMPLEMENTATION,
          event: resultEvent({ id: `result:${id}:run-${id}`, workerId: id, name: id, runId: `run-${id}` }),
        });
      }

      const first = coordination.claimEventsForDelivery({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        limit: 1,
      });
      assert.equal(first.length, 1);
      const second = coordination.claimEventsForDelivery({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        limit: 1,
      });
      assert.equal(second.length, 1);
      assert.notEqual(first[0]!.token, second[0]!.token);
      assert.deepEqual(
        coordination.pendingDeliverableEvents(read(root)).map((event) => event.state),
        [],
      );

      expectError(
        () =>
          coordination.finalizeEventDelivery({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            eventId: first[0]!.event.id,
            token: "stolen-token",
            delivered: true,
          }),
        "conflict",
      );

      const failed = coordination.finalizeEventDelivery({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        eventId: first[0]!.event.id,
        token: first[0]!.token,
        delivered: false,
        error: "sendMessage target vanished",
      });
      assert.equal(failed.state, "pending");
      assert.equal(failed.attempts, 1);
      assert.equal(failed.lastError, "sendMessage target vanished");
      assert.equal(failed.claim, null);
      assert.equal(coordination.pendingDeliverableEvents(read(root)).length, 1);
    });
  });

  it("keeps in-flight events durable across prepare/commit and drains them after adoption", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      coordination.ensureEvent({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        event: resultEvent({ id: "result:w-one:run-1", workerId: "w-one", name: "w-one", runId: "run-1" }),
      });
      const [claimed] = coordination.claimEventsForDelivery({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
      });
      assert.ok(claimed);

      begin(root);
      // A retiring owner can still record durable evidence, but not deliver it.
      coordination.ensureEvent({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        event: resultEvent({ id: "result:w-two:run-1", workerId: "w-two", name: "w-two", runId: "run-1" }),
      });
      assert.equal(
        coordination.claimEventsForDelivery({
          coordinationDir: coordDir(root),
          implementationId: IMPLEMENTATION,
          generation: 1,
        }).length,
        0,
      );
      assert.equal(read(root).events.length, 2);

      acknowledge(root);
      const committed = commit(root);
      // A claim that was in flight at commit has an unknown external outcome:
      // it must stay visible as uncertain, never be silently redelivered.
      const reclaimed = committed.events.find((event) => event.id === "result:w-one:run-1");
      assert.ok(reclaimed);
      assert.equal(reclaimed.state, "uncertain");
      assert.equal(reclaimed.claim, null);
      assert.match(reclaimed.lastError ?? "", /owner transferred/i);
      assert.ok(reclaimed.attempts >= 1);
      assert.equal(committed.events.find((event) => event.id === "result:w-two:run-1")!.state, "pending");
      assert.equal(
        coordination.claimEventsForDelivery({
          coordinationDir: coordDir(root),
          implementationId: IMPLEMENTATION,
          generation: 2,
        }).length,
        0,
      );

      adopt(root);
      const drain = coordination.claimEventsForDelivery({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 2,
      });
      assert.deepEqual(
        drain.map((entry) => entry.event.id),
        ["result:w-two:run-1"],
      );
      for (const entry of drain) {
        coordination.finalizeEventDelivery({
          coordinationDir: coordDir(root),
          implementationId: IMPLEMENTATION,
          eventId: entry.event.id,
          token: entry.token,
          delivered: true,
        });
      }
      const finalState = read(root);
      assert.equal(coordination.isEventDelivered(finalState, "result:w-two:run-1"), true);
      assert.equal(coordination.isEventDelivered(finalState, "result:w-one:run-1"), false);
      assert.deepEqual(
        coordination.pendingDeliverableEvents(finalState).map((event) => event.id),
        [],
      );
      const status = coordination.projectStatus(finalState);
      assert.equal(status.events.uncertain, 1);
      assert.equal(status.events.delivered, 1);
      assert.equal(status.events.pending, 0);
      assert.equal(claimed.event.id, "result:w-one:run-1");
    });
  });

  it("surfaces an interrupted delivery claim as uncertain instead of redelivering or dropping it", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      begin(root);
      acknowledge(root);
      commit(root);
      adopt(root);
      coordination.ensureEvent({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        event: resultEvent({ ownerGeneration: 2 }),
      });
      const [claimed] = coordination.claimEventsForDelivery({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 2,
      });
      // Simulate a crash between sendMessage and finalize: the runtime restarts.
      assert.ok(claimed);
      assert.equal(claimed.event.state, "claimed");

      const reconciled = coordination.reconcileClaimedEventsOnRestart({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 2,
      });
      assert.equal(reconciled.length, 1);
      assert.equal(reconciled[0]!.state, "uncertain");
      assert.equal(reconciled[0]!.attempts, 1);
      assert.equal(reconciled[0]!.claim, null);
      assert.match(reconciled[0]!.lastError ?? "", /restart/i);

      const state = read(root);
      assert.equal(coordination.isEventDelivered(state, reconciled[0]!.id), false);
      assert.equal(coordination.pendingDeliverableEvents(state).length, 0);
      const status = coordination.projectStatus(state);
      assert.equal(status.events.uncertain, 1);
      assert.equal(status.events.recent[0]!.state, "uncertain");
      assert.match(status.events.recent[0]!.lastError ?? "", /restart/i);
      // A second restart must not invent new state for an already-uncertain event.
      assert.equal(
        coordination.reconcileClaimedEventsOnRestart({
          coordinationDir: coordDir(root),
          implementationId: IMPLEMENTATION,
          generation: 2,
        }).length,
        0,
      );
    });
  });

  it("projects bounded status counts with a capped recent-event list", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      for (let index = 0; index < 12; index += 1) {
        coordination.ensureEvent({
          coordinationDir: coordDir(root),
          implementationId: IMPLEMENTATION,
          event: resultEvent({
            id: `result:w-${index}:run-${index}`,
            workerId: `w-${index}`,
            name: `w-${index}`,
            runId: `run-${index}`,
            createdAt: 1_700_000_000_000 + index,
          }),
        });
      }
      const status = coordination.projectStatus(read(root));
      assert.equal(status.events.pending, 12);
      assert.equal(status.events.claimed, 0);
      assert.equal(status.events.delivered, 0);
      assert.equal(status.events.uncertain, 0);
      assert.equal(status.events.recent.length, 10);
      assert.equal(status.events.recent[0]!.id, "result:w-11:run-11");
      assert.equal(status.workers.length, 0);
      assert.equal(status.phase, "none");
      assert.equal(status.owner!.generation, 1);
    });
  });
});

// ── Saved loadout validation and fidelity (pi coord 2108–2202) ──────────────

describe("saved sandbox loadout", () => {
  it("accepts a complete versioned loadout and rejects malformed snapshots", () => {
    assert.equal(isCompleteSubagentLoadout(completeLoadout()), true);
    assert.equal(
      isCompleteSubagentLoadout({
        ...completeLoadout(),
        agent: null,
        toolAllowlist: null,
        model: null,
        thinking: null,
        systemPromptMode: null,
        identity: null,
        spawnable: null,
        cwd: null,
        agentDir: null,
      }),
      true,
    );

    assert.equal(isCompleteSubagentLoadout(null), false);
    assert.equal(isCompleteSubagentLoadout({}), false);
    assert.equal(isCompleteSubagentLoadout([]), false);
    const { autoExit: _autoExit, ...missingAutoExit } = completeLoadout();
    assert.equal(isCompleteSubagentLoadout(missingAutoExit), false);
    assert.equal(isCompleteSubagentLoadout({ ...completeLoadout(), autoExit: "yes" }), false);
    assert.equal(isCompleteSubagentLoadout({ ...completeLoadout(), spawnable: [1] }), false);
    assert.equal(isCompleteSubagentLoadout({ ...completeLoadout(), systemPromptMode: "merge" }), false);
    assert.equal(isCompleteSubagentLoadout({ ...completeLoadout(), identity: 5 }), false);
    assert.equal(isCompleteSubagentLoadout({ ...completeLoadout(), cwd: undefined }), false);
  });

  it("replays the exact saved owner sandbox through commit and adoption without widening", async () => {
    await withRoot(async (root) => {
      const savedLoadout = completeLoadout();
      establishRegistry(root, { owner: makeOwner(root, 1, { loadout: savedLoadout }) });
      begin(root);
      acknowledge(root);
      const committed = commit(root, { toOwner: makeOwner(root, 2, { loadout: savedLoadout }) });
      assert.deepEqual(committed.owner!.loadout, savedLoadout);
      assert.equal(committed.owner!.loadout!.model, "openai/gpt-6.1-sol");
      assert.equal(committed.owner!.loadout!.thinking, "medium");
      assert.equal(committed.owner!.loadout!.toolAllowlist, "read,write,edit,bash,grep,find,ls");

      const adopted = adopt(root);
      assert.deepEqual(adopted.state.owner!.loadout, savedLoadout);
      assert.deepEqual(adopted.state.previousOwners.at(-1)!.loadout, savedLoadout);
    });
  });

  it("preserves a worker's original sandbox across transfer", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const workerLoadout: SubagentLoadout = {
        ...completeLoadout(),
        agent: "specialist",
        model: "openai/specialist",
        thinking: "low",
        toolAllowlist: "read,bash",
        spawnable: null,
      };
      coordination.registerWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        worker: runningWorker(1, "w-live", { loadout: workerLoadout }),
      });
      begin(root);
      acknowledge(root);
      commit(root);
      adopt(root);

      const worker = read(root).workers["w-live"]!;
      assert.deepEqual(worker.loadout, workerLoadout);
      assert.equal(worker.loadout!.model, "openai/specialist");
      assert.equal(worker.loadout!.toolAllowlist, "read,bash");
      assert.equal(worker.ownerGeneration, 2);
      assert.equal(worker.status, "running");
    });
  });

  it("fails closed when a stored loadout is not a sandbox object at all", async () => {
    await withRoot(async (root) => {
      const state = establishRegistry(root);
      const statePath = join(coordDir(root), "implementations", IMPLEMENTATION, "state.json");
      writeFileSync(statePath, JSON.stringify({ ...state, owner: { ...state.owner, loadout: "unrestricted" } }), "utf8");
      expectError(() => read(root), "corrupt");
    });
  });
});

// ── Authoritative owner identity (pi coord 2204–2307) ───────────────────────

describe("authoritative owner identity", () => {
  it("rejects absent or empty owner runtime/session identity before any mutation", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const statePath = coordination.coordinationPaths(coordDir(root), IMPLEMENTATION).statePath;
      const originalBytes = readFileSync(statePath, "utf8");
      const original = JSON.parse(originalBytes);
      // Each case damages the persisted owner record (raw JSON, not a typed lease).
      const cases: Array<(owner: Record<string, unknown>) => void> = [
        (owner) => {
          owner.runtimeId = "";
        },
        (owner) => {
          delete owner.runtimeId;
        },
        (owner) => {
          owner.sessionFile = "";
        },
        (owner) => {
          delete owner.sessionFile;
        },
      ];
      for (const tamper of cases) {
        const state = structuredClone(original);
        tamper(state.owner);
        const tamperedBytes = JSON.stringify(state, null, 2);
        writeFileSync(statePath, tamperedBytes, "utf8");
        expectError(() => read(root), "corrupt");
        expectError(
          () =>
            coordination.recordRuntimeError({
              coordinationDir: coordDir(root),
              implementationId: IMPLEMENTATION,
              generation: 1,
              sessionFile: "unused",
              runtimeId: "",
              phase: "adoption",
              message: "must not record",
            }),
          "corrupt",
        );
        expectError(
          () =>
            coordination.clearRuntimeError({
              coordinationDir: coordDir(root),
              implementationId: IMPLEMENTATION,
              generation: 1,
              sessionFile: "unused",
              runtimeId: "",
            }),
          "corrupt",
        );
        expectError(
          () =>
            coordination.markOwnerExited({
              coordinationDir: coordDir(root),
              implementationId: IMPLEMENTATION,
              generation: 1,
              sessionFile: makeOwner(root, 1).sessionFile,
            }),
          "corrupt",
        );
        assert.equal(readFileSync(statePath, "utf8"), tamperedBytes, "a malformed identity must not be rewritten");
      }

      writeFileSync(statePath, originalBytes, "utf8");
      // Direct helpers also require the caller's actual runtime identity; an
      // empty/missing value is never treated as a permissive wildcard.
      expectError(
        () =>
          coordination.recordRuntimeError({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            generation: 1,
            sessionFile: makeOwner(root, 1).sessionFile,
            runtimeId: "",
            phase: "attach",
            message: "empty runtime",
          }),
        "forbidden",
      );
      expectError(
        () =>
          coordination.clearRuntimeError({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            generation: 1,
            sessionFile: makeOwner(root, 1).sessionFile,
            runtimeId: "",
          }),
        "forbidden",
      );
      const state = read(root);
      assert.equal(state.owner!.status, "active");
      assert.equal(state.runtimeError, null);
      assert.equal(readFileSync(statePath, "utf8"), originalBytes);
    });
  });
});

// ── Context-threshold handover intent (pi coord 2309–2472) ──────────────────

/**
 * The >= 127000-token trigger's durable intent lives in the registry, scoped to
 * the exact owner session/runtime/generation and to the handover it caused.
 * These tests pin the transactional part.
 */
describe("context-threshold handover intent", () => {
  function beginFromContext(
    root: string,
    trigger: Partial<{ tokens: number; contextWindow: number; observedAt: number; sessionId: string | null }> = {},
  ): ImplementationState {
    const owner = read(root).owner!;
    return coordination.beginHandover({
      coordinationDir: coordDir(root),
      implementationId: IMPLEMENTATION,
      supervisorSessionId: SUPERVISOR,
      isSubagentProcess: false,
      reason: "managed orchestrator context reached the automatic handover threshold",
      expectedOwner: {
        generation: owner.generation,
        sessionFile: owner.sessionFile,
        runtimeId: owner.runtimeId,
      },
      contextTrigger: {
        tokens: 127_000,
        contextWindow: 200_000,
        observedAt: 1_700_000_000_123,
        sessionId: owner.sessionId,
        ...trigger,
      },
    });
  }

  it("records the time-limited trigger intent atomically with prepare and triggers once per generation", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const prepared = beginFromContext(root);
      assert.equal(prepared.handover!.phase, "prepared");
      const intent = prepared.contextHandover;
      assert.ok(intent, "the trigger intent must be durable, not in-memory only");
      assert.equal(intent.trigger, "context-threshold");
      assert.equal(intent.handoverId, prepared.handover!.id);
      assert.equal(intent.generation, 1);
      assert.equal(intent.tokens, 127_000);
      assert.equal(intent.contextWindow, 200_000);
      assert.equal(intent.observedAt, 1_700_000_000_123);
      assert.equal(intent.runtimeId, prepared.handover!.fromOwner.runtimeId);
      assert.equal(intent.sessionFile, prepared.handover!.fromOwner.sessionFile);
      assert.ok(intent.triggeredAt > 0);

      // Same generation: a second automatic attempt must never create a second
      // handover (no duplicate prepare), even after a supervisor reload.
      const before = read(root);
      expectError(() => beginFromContext(root), "conflict");
      const after = read(root);
      assert.equal(after.handover!.id, before.handover!.id);
      assert.equal(after.contextHandover!.handoverId, before.handover!.id);
      assert.equal(after.contextHandover!.triggeredAt, before.contextHandover!.triggeredAt);
    });
  });

  it("refuses automatic preparation from a stale session/runtime/generation without mutating the registry", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const owner = read(root).owner!;
      const statePath = coordination.coordinationPaths(coordDir(root), IMPLEMENTATION).statePath;
      const bytes = readFileSync(statePath, "utf8");

      expectError(
        () =>
          coordination.beginHandover({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            supervisorSessionId: SUPERVISOR,
            isSubagentProcess: false,
            expectedOwner: { generation: owner.generation + 1, sessionFile: owner.sessionFile, runtimeId: owner.runtimeId },
          }),
        "stale-generation",
      );
      expectError(
        () =>
          coordination.beginHandover({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            supervisorSessionId: SUPERVISOR,
            isSubagentProcess: false,
            expectedOwner: { generation: owner.generation, sessionFile: join(root, "foreign.jsonl"), runtimeId: owner.runtimeId },
          }),
        "stale-generation",
      );
      expectError(
        () =>
          coordination.beginHandover({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            supervisorSessionId: SUPERVISOR,
            isSubagentProcess: false,
            expectedOwner: { generation: owner.generation, sessionFile: owner.sessionFile, runtimeId: "foreign-runtime" },
          }),
        "stale-generation",
      );
      assert.equal(readFileSync(statePath, "utf8"), bytes, "a stale automatic trigger must not mutate the registry");
      assert.equal(read(root).handover, null);
      assert.equal(read(root).contextHandover, null);

      // A busy lock still fails closed rather than creating a duplicate intent.
      const lockPath = coordination.coordinationPaths(coordDir(root), IMPLEMENTATION).lockPath;
      writeFileSync(lockPath, JSON.stringify({ token: "dead", pid: 999999, at: Date.now() - 3600_000 }), "utf8");
      expectError(() => beginFromContext(root), "stale-lock");
      assert.equal(readFileSync(statePath, "utf8"), bytes);
    });
  });

  it("fails closed on a malformed persisted intent and treats a pre-amendment registry as trigger-free", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const statePath = coordination.coordinationPaths(coordDir(root), IMPLEMENTATION).statePath;
      const original = JSON.parse(readFileSync(statePath, "utf8"));

      // Registries written before this amendment simply have no intent.
      delete original.contextHandover;
      writeFileSync(statePath, JSON.stringify(original, null, 2), "utf8");
      assert.equal(read(root).contextHandover, null);

      // A malformed intent is corruption, never silently ignored evidence.
      for (const malformed of [
        { ...original, contextHandover: {} },
        { ...original, contextHandover: { trigger: "context-threshold", handoverId: "h-1", generation: "1" } },
        { ...original, contextHandover: { trigger: "other", handoverId: "h-1", generation: 1, sessionFile: "/s", runtimeId: "r", sessionId: null, tokens: 127000, contextWindow: 200000, observedAt: 1, triggeredAt: 1 } },
        { ...original, contextHandover: { trigger: "context-threshold", handoverId: "h-1", generation: 1, sessionFile: "/s", runtimeId: "r", sessionId: null, tokens: -1, contextWindow: 200000, observedAt: 1, triggeredAt: 1 } },
        // A generation above the monotonic high-water cannot be genuine evidence.
        { ...original, contextHandover: { trigger: "context-threshold", handoverId: "h-1", generation: 99, sessionFile: "/s", runtimeId: "r", sessionId: null, tokens: 127000, contextWindow: 200000, observedAt: 1, triggeredAt: 1 } },
      ]) {
        const invalidBytes = JSON.stringify(malformed, null, 2);
        writeFileSync(statePath, invalidBytes, "utf8");
        expectError(() => read(root), "corrupt");
        assert.equal(readFileSync(statePath, "utf8"), invalidBytes, "reading must not rewrite a corrupt registry");
      }
    });
  });

  it("matches the durable intent only to its exact handover, generation, session, and runtime", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const prepared = beginFromContext(root);
      const owner = prepared.handover!.fromOwner;
      const target = {
        handoverId: prepared.handover!.id,
        generation: owner.generation,
        sessionFile: owner.sessionFile,
        runtimeId: owner.runtimeId,
      };
      assert.equal(coordination.contextHandoverTargets(prepared, target), true);
      assert.equal(
        coordination.contextHandoverTargets(prepared, { ...target, handoverId: "h-other" }),
        false,
        "a manually prepared handover must never be committed automatically",
      );
      assert.equal(coordination.contextHandoverTargets(prepared, { ...target, generation: 2 }), false);
      assert.equal(
        coordination.contextHandoverTargets(prepared, { ...target, sessionFile: join(root, "other.jsonl") }),
        false,
      );
      assert.equal(coordination.contextHandoverTargets(prepared, { ...target, runtimeId: "other-runtime" }), false);
      assert.equal(coordination.contextHandoverTargets(prepared, { ...target, runtimeId: "" }), false);
      assert.equal(coordination.contextHandoverTargets({ ...prepared, contextHandover: null }, target), false);
    });
  });
});
