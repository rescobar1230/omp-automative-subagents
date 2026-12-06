/**
 * One-time owner-request migration tests (#56).
 *
 * Seam: `src/core/migrate-requests.ts` against a temporary coordination
 * directory, driven through the same locked persistence path as the rest of
 * `src/core/coordination.ts`. Every assertion reads the files the migration
 * wrote, so a change to the backup or revision is observable.
 *
 * The module and these tests are deleted with the request feature (#58).
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import * as coordination from "../../src/core/coordination.ts";
import type { ImplementationState, OwnerLease } from "../../src/core/coordination.ts";
import { migrateRequestHistory } from "../../src/core/migrate-requests.ts";
import type { SubagentLoadout } from "../../src/core/session.ts";
import { withTempDir } from "./helpers.ts";

const SUPERVISOR = "supervisor-session-a";
const SOURCE = "impl-one";
const TARGET = "impl-two";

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
    cwd: "/tmp/migration-project",
    agentDir: "/tmp/migration-agent-dir",
  };
}

function coordinationDir(root: string): string {
  return join(root, "coord");
}

function registryDir(root: string, implementationId = SOURCE): string {
  return join(coordinationDir(root), "implementations", implementationId);
}

function statePath(root: string, implementationId = SOURCE): string {
  return join(registryDir(root, implementationId), "state.json");
}

function backupPath(root: string, implementationId = SOURCE): string {
  return join(registryDir(root, implementationId), "state.json.bak");
}

function makeOwner(root: string, generation: number): OwnerLease {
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
    },
    1_700_000_000_000 + generation,
  );
}

function establish(root: string, implementationId: string): ImplementationState {
  return coordination.establishImplementation({
    coordinationDir: coordinationDir(root),
    implementationId,
    supervisorSessionId: SUPERVISOR,
    supervisorSessionFile: join(root, "sessions", "supervisor.jsonl"),
    owner: makeOwner(root, 1),
  });
}

function read(root: string, implementationId = SOURCE): ImplementationState {
  const state = coordination.readImplementation(coordinationDir(root), implementationId);
  assert.ok(state, `registry ${implementationId} is missing`);
  return state;
}

function requestOwner(root: string): {
  generation: number;
  expectedOwner: { sessionFile: string; runtimeId: string };
} {
  const owner = read(root).owner;
  assert.ok(owner, "the source registry has no owner");
  return {
    generation: owner.generation,
    expectedOwner: { sessionFile: owner.sessionFile, runtimeId: owner.runtimeId },
  };
}

function fileSliceReady(root: string, body = "Spec #55"): string {
  return coordination.fileRequest({
    coordinationDir: coordinationDir(root),
    implementationId: SOURCE,
    ...requestOwner(root),
    kind: "slice-ready",
    body,
  }).id;
}

function fileRelay(root: string, body = "relay body"): string {
  return coordination.fileRequest({
    coordinationDir: coordinationDir(root),
    implementationId: SOURCE,
    ...requestOwner(root),
    kind: "relay",
    targetImplementationId: TARGET,
    body,
  }).id;
}

/** One delivered slice-ready and one delivered relay, both resolved. */
function resolvedRequests(root: string): { sliceReadyId: string; relayId: string } {
  establish(root, SOURCE);
  establish(root, TARGET);
  const sliceReadyId = fileSliceReady(root);
  coordination.acknowledgeRequest({
    coordinationDir: coordinationDir(root),
    implementationId: SOURCE,
    requestId: sliceReadyId,
    outcome: "delivered",
  });
  const relayId = fileRelay(root);
  coordination.recordRequestSend({
    coordinationDir: coordinationDir(root),
    implementationId: SOURCE,
    requestId: relayId,
    targetPath: join(root, "sessions", "target.jsonl"),
  });
  coordination.recordRequestDelivery({
    coordinationDir: coordinationDir(root),
    implementationId: SOURCE,
    requestId: relayId,
    delivered: true,
  });
  return { sliceReadyId, relayId };
}

function sorted(ids: readonly string[]): string[] {
  return [...ids].sort();
}

describe("one-time owner request migration", () => {
  it("removes resolved requests through the locked persistence path and keeps the prior state in the backup", async () => {
    await withTempDir("migrate-requests", async (root) => {
      const { sliceReadyId, relayId } = resolvedRequests(root);
      const beforeRaw = readFileSync(statePath(root), "utf8");
      const before = JSON.parse(beforeRaw);

      const results = migrateRequestHistory(coordinationDir(root));

      const source = results.find((result) => result.registryId === SOURCE);
      assert.equal(source?.outcome, "removed");
      assert.deepEqual(sorted(source?.requestIds ?? []), sorted([sliceReadyId, relayId]));
      const target = results.find((result) => result.registryId === TARGET);
      assert.deepEqual(target, { registryId: TARGET, outcome: "unchanged", requestIds: [] });

      const afterRaw = readFileSync(statePath(root), "utf8");
      const after = JSON.parse(afterRaw);
      assert.deepEqual(after.requests, [], "the request history is empty");
      assert.equal(after.revision, before.revision + 1, "the normal persistence path bumps the revision");
      assert.equal(readFileSync(backupPath(root), "utf8"), beforeRaw, "the backup holds the prior state verbatim");
      assert.deepEqual(read(root).requests, [], "the registry reads back with no requests");

      // Everything except the migrated field and the write's own bookkeeping
      // must survive unchanged.
      const { requests: _requests, revision: _revision, updatedAt: _updatedAt, ...beforeRest } = before;
      const { requests: _nextRequests, revision: _nextRevision, updatedAt: _nextUpdatedAt, ...afterRest } = after;
      assert.deepEqual(afterRest, beforeRest);
    });
  });

  it("refuses a registry with a pending request and leaves the file untouched", async () => {
    await withTempDir("migrate-requests", async (root) => {
      establish(root, SOURCE);
      establish(root, TARGET);
      const resolvedId = fileSliceReady(root);
      coordination.acknowledgeRequest({
        coordinationDir: coordinationDir(root),
        implementationId: SOURCE,
        requestId: resolvedId,
        outcome: "delivered",
      });
      const pendingId = fileRelay(root, "must be delivered before removal");
      const beforeRaw = readFileSync(statePath(root), "utf8");
      const beforeBackup = existsSync(backupPath(root)) ? readFileSync(backupPath(root), "utf8") : null;

      const results = migrateRequestHistory(coordinationDir(root));

      assert.deepEqual(results.find((result) => result.registryId === SOURCE), {
        registryId: SOURCE,
        outcome: "refused",
        requestIds: [pendingId],
      });
      assert.equal(readFileSync(statePath(root), "utf8"), beforeRaw, "the refused registry is not written");
      assert.equal(
        existsSync(backupPath(root)) ? readFileSync(backupPath(root), "utf8") : null,
        beforeBackup,
        "a refusal rotates no backup",
      );
      assert.deepEqual(
        sorted(read(root).requests.map((request) => request.id)),
        sorted([resolvedId, pendingId]),
        "the resolved request stays because the registry was refused as a whole",
      );
    });
  });

  it("lists registry and request ids on a dry run without writing", async () => {
    await withTempDir("migrate-requests", async (root) => {
      const { sliceReadyId, relayId } = resolvedRequests(root);
      const beforeRaw = readFileSync(statePath(root), "utf8");
      const beforeBackup = existsSync(backupPath(root)) ? readFileSync(backupPath(root), "utf8") : null;

      const results = migrateRequestHistory(coordinationDir(root), { dryRun: true });

      const source = results.find((result) => result.registryId === SOURCE);
      assert.equal(source?.outcome, "removed");
      assert.deepEqual(sorted(source?.requestIds ?? []), sorted([sliceReadyId, relayId]));
      assert.equal(readFileSync(statePath(root), "utf8"), beforeRaw, "a dry run writes nothing");
      assert.equal(
        existsSync(backupPath(root)) ? readFileSync(backupPath(root), "utf8") : null,
        beforeBackup,
        "a dry run rotates no backup",
      );
    });
  });

  it("reports nothing to change and writes nothing on a second run", async () => {
    await withTempDir("migrate-requests", async (root) => {
      resolvedRequests(root);
      migrateRequestHistory(coordinationDir(root));
      const afterFirstRaw = readFileSync(statePath(root), "utf8");
      const backupAfterFirst = readFileSync(backupPath(root), "utf8");

      const second = migrateRequestHistory(coordinationDir(root));

      assert.ok(
        second.every((result) => result.outcome === "unchanged" && result.requestIds.length === 0),
        "the second run changes no registry",
      );
      assert.equal(readFileSync(statePath(root), "utf8"), afterFirstRaw, "the second run writes no state");
      assert.equal(readFileSync(backupPath(root), "utf8"), backupAfterFirst, "the second run rotates no backup");
    });
  });
});
