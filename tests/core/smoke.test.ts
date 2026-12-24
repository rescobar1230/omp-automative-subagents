/**
 * Core import smoke tests (slice C0).
 *
 * Ports pi `test/phase3-coordination.test.mjs` 264–336 ("durable registry
 * establishment") with the fixtures it needs from 67–240, and pins the two
 * omp-specific swaps: `OwnerIdentity` replaces pi's tmux `SurfaceIdentity`, and
 * the default coordination root is `~/.omp/agent/coordination/`.
 *
 * Seam: `src/core` exports against temp coordination dirs and a fake clock.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import * as coordinationModule from "../../src/core/coordination.ts";
import type { CoordinationIo, EstablishOwnerInput, OwnerLease } from "../../src/core/coordination.ts";
import * as projectionModule from "../../src/core/projection.ts";
import type { SubagentLoadout } from "../../src/core/session.ts";
import { clockedCoordinationIo, createFakeClock, mergeModuleNamespaces, withTempDir, withTempHome } from "./helpers.ts";

const coordination = mergeModuleNamespaces({ coordination: coordinationModule, projection: projectionModule });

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
  return withTempDir("core-smoke", run);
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
  options: { implementationId?: string; supervisorSessionId?: string; owner?: OwnerLease; io?: CoordinationIo } = {},
) {
  return coordination.establishImplementation({
    coordinationDir: coordDir(root),
    implementationId: options.implementationId ?? IMPLEMENTATION,
    supervisorSessionId: options.supervisorSessionId ?? SUPERVISOR,
    supervisorSessionFile: join(root, "sessions", "supervisor.jsonl"),
    owner: options.owner ?? makeOwner(root, 1),
    ...(options.io ? { io: options.io } : {}),
  });
}

function read(root: string, implementationId = IMPLEMENTATION) {
  return coordination.readImplementation(coordDir(root), implementationId);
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

// ── Registry establishment and input validation (pi coord 264–336) ──────────

describe("durable registry establishment", () => {
  it("persists one supervisor-authoritative implementation that survives a reload", async () => {
    await withRoot(async (root) => {
      const created = establishRegistry(root);
      assert.equal(created.implementationId, IMPLEMENTATION);
      assert.equal(created.supervisorSessionId, SUPERVISOR);
      assert.equal(created.owner?.generation, 1);
      assert.equal(created.owner?.status, "active");
      assert.equal(created.handover, null);
      assert.deepEqual(created.workers, {});
      assert.deepEqual(created.events, []);

      const reloaded = read(root);
      assert.deepEqual(reloaded?.implementationId, IMPLEMENTATION);
      assert.equal(reloaded?.owner?.name, "orch-g1");
      assert.equal(reloaded?.owner?.sessionId, "session-g1");
      assert.equal(reloaded?.handover, null);
      assert.deepEqual(reloaded?.owner?.loadout, completeLoadout());
      assert.ok(existsSync(join(coordDir(root), "implementations", IMPLEMENTATION, "state.json")));
    });
  });

  it("refuses a second managed implementation and rejects unsafe identities", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      expectError(() => establishRegistry(root), "exists");
      expectError(
        () =>
          coordination.establishImplementation({
            coordinationDir: coordDir(root),
            implementationId: "../escape",
            supervisorSessionId: SUPERVISOR,
            supervisorSessionFile: null,
            owner: makeOwner(root, 1),
          }),
        "invalid",
      );
      expectError(
        () =>
          coordination.establishImplementation({
            coordinationDir: "relative/coord",
            implementationId: "impl-two",
            supervisorSessionId: SUPERVISOR,
            supervisorSessionFile: null,
            owner: makeOwner(root, 1),
          }),
        "invalid",
      );
    });
  });

  it("only replaces an existing registry that is terminal and ownerless", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      expectError(
        () =>
          coordination.establishImplementation({
            coordinationDir: coordDir(root),
            implementationId: IMPLEMENTATION,
            supervisorSessionId: SUPERVISOR,
            supervisorSessionFile: null,
            owner: makeOwner(root, 3),
            replaceExisting: true,
          }),
        "exists",
      );
    });
  });
});

// ── omp owner identity (replaces pi's tmux SurfaceIdentity) ─────────────────

function statePath(root: string, implementationId = IMPLEMENTATION): string {
  return join(coordDir(root), "implementations", implementationId, "state.json");
}

describe("owner identity", () => {
  const identity = { agentId: "PortWave0.Owner", sessionFile: "/sessions/owner.jsonl", runtimeId: "rt-uuid-1" };

  it("persists an established owner's identity across a reload", async () => {
    await withRoot(async (root) => {
      const clock = createFakeClock(1_800_000_000_000);
      const created = establishRegistry(root, {
        owner: makeOwner(root, 1, { ownerIdentity: identity }),
        io: clockedCoordinationIo(clock),
      });
      assert.equal(created.createdAt, 1_800_000_000_000);
      assert.deepEqual(created.owner?.ownerIdentity, identity);
      assert.deepEqual(read(root)?.owner?.ownerIdentity, identity);
    });
  });

  it("leaves the identity absent when none was observed", async () => {
    await withRoot(async (root) => {
      establishRegistry(root, { owner: makeOwner(root, 1, { ownerIdentity: null }) });
      assert.equal(Object.hasOwn(read(root)?.owner ?? {}, "ownerIdentity"), false);
    });
  });

  for (const field of ["agentId", "sessionFile", "runtimeId"] as const) {
    it(`rejects a persisted identity with an empty ${field} as corrupt`, async () => {
      await withRoot(async (root) => {
        establishRegistry(root, { owner: makeOwner(root, 1, { ownerIdentity: identity }) });
        const raw = JSON.parse(readFileSync(statePath(root), "utf8"));
        raw.owner.ownerIdentity[field] = "  ";
        writeFileSync(statePath(root), JSON.stringify(raw));
        expectError(() => read(root), "corrupt");
      });
    });
  }

  it("rejects a persisted identity that is not an object as corrupt", async () => {
    await withRoot(async (root) => {
      establishRegistry(root);
      const raw = JSON.parse(readFileSync(statePath(root), "utf8"));
      raw.owner.ownerIdentity = "PortWave0.Owner";
      writeFileSync(statePath(root), JSON.stringify(raw));
      expectError(() => read(root), "corrupt");
    });
  });
});

// ── Default coordination root ───────────────────────────────────────────────

describe("default coordination root", () => {
  it("resolves to ~/.omp/agent/coordination under the given home", () => {
    assert.equal(coordination.defaultCoordinationDir("/home/someone"), "/home/someone/.omp/agent/coordination");
  });

  it("defaults to the current user's home directory", async () => {
    await withTempHome((home) => {
      assert.equal(coordination.defaultCoordinationDir(), join(home, ".omp", "agent", "coordination"));
    });
  });
});

// ── omp worker records (K4): no pane, sentinel, or CLI host fields ──────────

describe("omp worker records", () => {
  function ompWorker(root: string): coordinationModule.WorkerRecord {
    return {
      workerId: "Orch.Worker",
      runId: "run-1",
      runtimeId: "Orch.Worker",
      name: "Worker",
      agent: "mp-worker",
      task: "Implement slice.",
      surface: null,
      sessionFile: join(root, "sessions", "Orch.Worker.jsonl"),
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

  it("registers a worker without host fields and reads them back as null", () =>
    withRoot((root) => {
      establishRegistry(root);
      coordination.registerWorker({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        worker: ompWorker(root),
      });

      const worker = read(root)?.workers["Orch.Worker"];
      assert.ok(worker);
      assert.equal(worker.surface, null);
      assert.equal(worker.interactive, null);
      assert.equal(worker.cli, null);
      assert.equal(worker.sentinelFile, null);
      assert.equal(worker.entryCountAtRunStart, null);
      assert.equal(worker.runtimeId, "Orch.Worker");
    }));

  it("still rejects a worker whose surface is an empty string", () =>
    withRoot((root) => {
      establishRegistry(root);
      const worker = { ...ompWorker(root), surface: "" };
      const state = JSON.parse(readFileSync(statePath(root), "utf8"));
      state.workers = { [worker.workerId]: worker };
      writeFileSync(statePath(root), JSON.stringify(state));
      expectError(() => read(root), "corrupt");
    }));
});

// ── omp owner exit evidence (K3): lifecycle source and reasons ──────────────

describe("omp owner exit evidence", () => {
  for (const status of ["completed", "failed", "aborted"] as const) {
    it(`records a lifecycle ${status} exit and reads it back`, () =>
      withRoot((root) => {
        establishRegistry(root);
        const owner = makeOwner(root, 1);
        coordination.markOwnerExited({
          coordinationDir: coordDir(root),
          implementationId: IMPLEMENTATION,
          generation: 1,
          sessionFile: owner.sessionFile,
          diagnostics: { source: "lifecycle", reason: `lifecycle-${status}`, exitCode: 0 },
        });
        const diagnostics = read(root)?.owner?.exitDiagnostics;
        assert.equal(read(root)?.owner?.status, "exited");
        assert.equal(diagnostics?.source, "lifecycle");
        assert.deepEqual(diagnostics?.observedBy, ["lifecycle"]);
        assert.equal(diagnostics?.reason, `lifecycle-${status}`);
        // Lifecycle status carries no shell exit code; none is fabricated.
        assert.equal(diagnostics?.exitCode, null);
      }));
  }

  it("still reads a pi-era sentinel exit record", () =>
    withRoot((root) => {
      establishRegistry(root);
      const owner = makeOwner(root, 1);
      coordination.markOwnerExited({
        coordinationDir: coordDir(root),
        implementationId: IMPLEMENTATION,
        generation: 1,
        sessionFile: owner.sessionFile,
        diagnostics: { source: "watcher", reason: "sentinel", exitCode: 3 },
      });
      const diagnostics = read(root)?.owner?.exitDiagnostics;
      assert.equal(diagnostics?.reason, "sentinel");
      assert.equal(diagnostics?.exitCode, 3);
    }));
});

describe("agent directory under a profile", () => {
  it("honours PI_CODING_AGENT_DIR, then PI_CONFIG_DIR, then ~/.omp/agent", () => {
    assert.equal(coordination.defaultAgentDir("/h", { PI_CODING_AGENT_DIR: "/p/agent" }), "/p/agent");
    assert.equal(coordination.defaultCoordinationDir("/h", { PI_CODING_AGENT_DIR: "/p/agent" }), "/p/agent/coordination");
    assert.equal(coordination.defaultAgentDir("/h", { PI_CONFIG_DIR: ".custom" }), "/h/.custom/agent");
    assert.equal(coordination.defaultAgentDir("/h", { PI_CODING_AGENT_DIR: "" }), "/h/.omp/agent");
  });
});
