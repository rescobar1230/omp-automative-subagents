/**
 * S1-02: supervisor chains and the single supervisor resolver (stories 27, 43,
 * 44, 38, 40, legacy).
 *
 * Seam (user-confirmed): the `tests/omp/harness.ts` fake host with two main
 * sessions sharing one coordination directory. Tool actions are called through
 * `callTool`; the chain is claimed through core (register D6). Preconditions are
 * built through core APIs, never through sibling actions.
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import { getSubagentActivityFile, writeSubagentActivityFile } from "../../src/core/activity.ts";
import {
  establishImplementation,
  ownerFromInput,
  readImplementation,
  recordReadyAck,
  type ImplementationState,
} from "../../src/core/coordination.ts";
import {
  claimSuccession,
  findChainForSession,
  issueSuccessionToken,
  readSuccessionRecord,
  resolveSupervisor,
} from "../../src/core/succession.ts";
import type { ToolResult } from "../../src/omp/host.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";

const OWNER_AGENT = "mp-orchestrator";

function text(result: ToolResult): string {
  return result.content.map((entry) => entry.text).join("\n");
}

function details(result: ToolResult): Record<string, unknown> {
  return (result.details ?? {}) as Record<string, unknown>;
}

function establish(session: FakeSession, implementation: string): Promise<ToolResult> {
  return session.callTool("subagent_handover", {
    action: "establish",
    implementation,
    agent: OWNER_AGENT,
    task: "own the implementation",
  });
}

function handover(session: FakeSession, implementation: string, action: string, extra: Record<string, unknown> = {}) {
  return session.callTool("subagent_handover", { action, implementation, ...extra });
}

/** A valid mandate packet, so the mandate action reaches its core write. */
function mandatePacket(): Record<string, unknown> {
  return {
    brief_ref: "brief.md#approved-scope",
    frontier_ref: "frontier/ticket-5",
    frontier_contract_ids: ["contract-core"],
    contracts: [{ id: "contract-core", revision: "r1" }],
    decisions: ["decision-use-existing-lifecycle-seam"],
    unresolved_choices: [],
    integrated: ["candidate-integrated-1"],
    candidates: ["candidate-next-1"],
    worker_assignments: [],
    next_actions: ["complete the approved frontier"],
    exclusions: ["no push, main merge, or unrelated ticket work"],
  };
}

describe("supervisor chain and one supervisor resolver", () => {
  let h: Harness;
  let supervisorA: FakeSession;
  let supervisorB: FakeSession;

  beforeEach(async () => {
    h = await createHarness();
    supervisorA = await h.addSession({ id: "main", kind: "main" });
    supervisorB = await h.addSession({ id: "other-main", kind: "main" });
  });

  afterEach(() => h.dispose());

  function registry(implementation: string): ImplementationState {
    const state = readImplementation(h.coordinationDir, implementation);
    assert.ok(state, `registry ${implementation} exists`);
    return state;
  }

  /** The chain ids that have a durable record, sorted; the by-session index is not a chain. */
  function chainRecords(): string[] {
    const root = join(h.coordinationDir, "successions");
    if (!existsSync(root)) return [];
    return readdirSync(root)
      .filter((name) => name !== "by-session" && existsSync(join(root, name, "record.json")))
      .sort();
  }

  async function spawnOwner(parent: FakeSession, id: string): Promise<FakeSession> {
    assert.equal(await parent.fire("before_subagent_spawn", { agent: OWNER_AGENT }), undefined);
    return h.addSession({ id, kind: "sub", parent, agentName: OWNER_AGENT });
  }

  /** The owner acknowledges the prepared handover and settles after that ack. */
  function settleAcknowledgedOwner(owner: FakeSession, implementation: string): void {
    const prepared = registry(implementation);
    const handover = prepared.handover;
    assert.ok(handover);
    recordReadyAck({
      coordinationDir: h.coordinationDir,
      implementationId: implementation,
      generation: handover.fromGeneration,
      handoverId: handover.id,
      checkpoint: "# Checkpoint\n\n- stage: test",
    });
    writeSubagentActivityFile(getSubagentActivityFile(dirname(owner.sessionFile), owner.agentId), {
      version: 1,
      runningChildId: owner.agentId,
      createdAt: 1,
      updatedAt: Date.now() + 10,
      sequence: 9,
      latestEvent: "agent_end",
      phase: "waiting",
      agentActive: false,
      turnActive: false,
      providerActive: false,
      toolActive: false,
    });
  }

  test("establish names the calling supervisor's chain and records it at term 1 (stories 27, 43)", async () => {
    const reserved = await establish(supervisorA, "impl-1");
    assert.equal(details(reserved).status, "reserved", text(reserved));

    const state = registry("impl-1");
    assert.ok(state.supervisorChain, "the registry names its supervisor chain");
    const chain = state.supervisorChain;
    assert.equal(findChainForSession(h.coordinationDir, supervisorA.sessionId), chain);
    const record = readSuccessionRecord(h.coordinationDir, chain);
    assert.ok(record, "the chain has a durable record");
    assert.equal(record.current.term, 1);
    assert.equal(record.current.sessionId, supervisorA.sessionId);
    assert.equal(record.current.sessionFile, supervisorA.sessionFile);
    assert.deepEqual(resolveSupervisor(state), {
      sessionId: supervisorA.sessionId,
      sessionFile: supervisorA.sessionFile,
    });
  });

  test("a supervisor reuses its chain and a different main session gets its own (story 27)", async () => {
    assert.equal(details(await establish(supervisorA, "impl-1")).status, "reserved");
    assert.equal(details(await establish(supervisorA, "impl-2")).status, "reserved");
    const chainA = registry("impl-1").supervisorChain;
    assert.ok(chainA);
    assert.equal(registry("impl-2").supervisorChain, chainA, "the same supervisor reuses its chain");

    assert.equal(details(await establish(supervisorB, "impl-3")).status, "reserved");
    const chainB = registry("impl-3").supervisorChain;
    assert.ok(chainB);
    assert.notEqual(chainB, chainA, "a different main session heads its own chain");
    const recordB = readSuccessionRecord(h.coordinationDir, chainB);
    assert.equal(recordB?.current.term, 1);
    assert.equal(recordB?.current.sessionId, supervisorB.sessionId);

    const recordA = readSuccessionRecord(h.coordinationDir, chainA);
    assert.equal(recordA?.current.term, 1, "reuse never advances the term");
    assert.equal(recordA?.current.sessionId, supervisorA.sessionId);
  });

  test("the superseded supervisor cannot establish a new implementation and writes no chain (story 38)", async () => {
    assert.equal(details(await establish(supervisorA, "impl-1")).status, "reserved");
    const chain = registry("impl-1").supervisorChain;
    assert.ok(chain);
    const { token } = issueSuccessionToken({
      coordinationDir: h.coordinationDir,
      chain,
      supervisor: { sessionId: supervisorA.sessionId, sessionFile: supervisorA.sessionFile },
    });
    claimSuccession({
      coordinationDir: h.coordinationDir,
      token,
      claimant: { sessionId: supervisorB.sessionId, sessionFile: supervisorB.sessionFile },
    });
    const chainsBefore = chainRecords();

    const refused = await establish(supervisorA, "impl-2");
    assert.equal(refused.isError, true, text(refused));
    assert.equal(details(refused).code, "forbidden", text(refused));
    assert.equal(readImplementation(h.coordinationDir, "impl-2"), null, "no registry was created");
    assert.deepEqual(chainRecords(), chainsBefore, "no succession chain was created");
    assert.equal(findChainForSession(h.coordinationDir, supervisorA.sessionId), null);
  });

  test("a claim moves every establishment: the new supervisor's next implementation joins the claimed chain (stories 38, 43)", async () => {
    assert.equal(details(await establish(supervisorA, "impl-1")).status, "reserved");
    const chain = registry("impl-1").supervisorChain;
    assert.ok(chain);
    const { token } = issueSuccessionToken({
      coordinationDir: h.coordinationDir,
      chain,
      supervisor: { sessionId: supervisorA.sessionId, sessionFile: supervisorA.sessionFile },
    });
    const claimed = claimSuccession({
      coordinationDir: h.coordinationDir,
      token,
      claimant: { sessionId: supervisorB.sessionId, sessionFile: supervisorB.sessionFile },
    });

    const reserved = await establish(supervisorB, "impl-2");
    assert.equal(details(reserved).status, "reserved", text(reserved));
    assert.equal(registry("impl-2").supervisorChain, chain, "the claimed supervisor reuses its chain");
    const after = readSuccessionRecord(h.coordinationDir, chain);
    assert.equal(after?.current.term, claimed.current.term, "reuse never advances the term");
    assert.equal(after?.current.sessionId, supervisorB.sessionId);
    assert.equal(findChainForSession(h.coordinationDir, supervisorB.sessionId), chain);
  });

  test("a reclaim makes the returning session current again and its establish accepted (stories 38, 43)", async () => {
    assert.equal(details(await establish(supervisorA, "impl-1")).status, "reserved");
    const chain = registry("impl-1").supervisorChain;
    assert.ok(chain);
    const issue = (session: FakeSession) =>
      issueSuccessionToken({
        coordinationDir: h.coordinationDir,
        chain,
        supervisor: { sessionId: session.sessionId, sessionFile: session.sessionFile },
      }).token;

    claimSuccession({
      coordinationDir: h.coordinationDir,
      token: issue(supervisorA),
      claimant: { sessionId: supervisorB.sessionId, sessionFile: supervisorB.sessionFile },
    });
    const reclaimed = claimSuccession({
      coordinationDir: h.coordinationDir,
      token: issue(supervisorB),
      claimant: { sessionId: supervisorA.sessionId, sessionFile: supervisorA.sessionFile },
    });
    assert.equal(reclaimed.current.sessionId, supervisorA.sessionId);
    assert.equal(reclaimed.supersededSessionIds.includes(supervisorA.sessionId), false, "a claimant is no longer superseded");
    assert.equal(reclaimed.supersededSessionIds.includes(supervisorB.sessionId), true);

    const reserved = await establish(supervisorA, "impl-2");
    assert.equal(details(reserved).status, "reserved", text(reserved));
    assert.equal(registry("impl-2").supervisorChain, chain);
    assert.equal(findChainForSession(h.coordinationDir, supervisorA.sessionId), chain);
  });

  test("after a claim the new supervisor is accepted and the old one refused across tools (stories 38, 40, 44)", async () => {
    assert.equal(details(await establish(supervisorA, "impl-1")).status, "reserved");
    const owner = await spawnOwner(supervisorA, "Owner");
    const chain = registry("impl-1").supervisorChain;
    assert.ok(chain);
    const { token } = issueSuccessionToken({
      coordinationDir: h.coordinationDir,
      chain,
      supervisor: { sessionId: supervisorA.sessionId, sessionFile: supervisorA.sessionFile },
    });
    claimSuccession({
      coordinationDir: h.coordinationDir,
      token,
      claimant: { sessionId: supervisorB.sessionId, sessionFile: supervisorB.sessionFile },
    });
    assert.equal(registry("impl-1").supervisorSessionId, supervisorA.sessionId, "claim never rewrites establishment evidence");

    // The claimed supervisor's tools are accepted.
    const statusB = await handover(supervisorB, "impl-1", "status");
    assert.equal(details(statusB).status, "ok", text(statusB));
    const mandateB = await handover(supervisorB, "impl-1", "mandate", { mandate: mandatePacket() });
    assert.equal(details(mandateB).status, "mandate-recorded", text(mandateB));
    const prepareB = await handover(supervisorB, "impl-1", "prepare");
    assert.equal(details(prepareB).status, "prepared", text(prepareB));
    settleAcknowledgedOwner(owner, "impl-1");
    const commitB = await handover(supervisorB, "impl-1", "commit");
    assert.equal(details(commitB).status, "committed", text(commitB));
    const stopB = await handover(supervisorB, "impl-1", "stop", { reason: "wrap up" });
    assert.equal(details(stopB).status, "stop-requested", text(stopB));

    // The old supervisor is refused everywhere, core-backed actions included.
    const refused: Array<[string, Record<string, unknown>]> = [
      ["status", {}],
      ["mandate", { mandate: mandatePacket() }],
      ["prepare", {}],
      ["stop", {}],
      ["commit", {}],
    ];
    for (const [action, extra] of refused) {
      const result = await handover(supervisorA, "impl-1", action, extra);
      assert.equal(result.isError, true, `${action}: ${text(result)}`);
      assert.equal(details(result).code, "forbidden", `${action}: ${text(result)}`);
    }
  });

  test("the fresh owner launched by the claimed supervisor adopts, and its automatic handover prepares (stories 38, 44)", async () => {
    assert.equal(details(await establish(supervisorA, "impl-1")).status, "reserved");
    const owner = await spawnOwner(supervisorA, "Owner");
    const chain = registry("impl-1").supervisorChain;
    assert.ok(chain);
    const { token: successionToken } = issueSuccessionToken({
      coordinationDir: h.coordinationDir,
      chain,
      supervisor: { sessionId: supervisorA.sessionId, sessionFile: supervisorA.sessionFile },
    });
    claimSuccession({
      coordinationDir: h.coordinationDir,
      token: successionToken,
      claimant: { sessionId: supervisorB.sessionId, sessionFile: supervisorB.sessionFile },
    });

    assert.equal(details(await handover(supervisorB, "impl-1", "prepare")).status, "prepared");
    settleAcknowledgedOwner(owner, "impl-1");
    const committed = await handover(supervisorB, "impl-1", "commit");
    assert.equal(details(committed).status, "committed", text(committed));
    const taskCall = details(committed).taskCall as { task: string };
    const launchToken = /subagent_adopt \{"token":"([^"]+)"\}/.exec(taskCall.task)?.[1];
    assert.ok(launchToken, "the commit returned the fresh owner's launch token");

    assert.equal(await supervisorB.fire("before_subagent_spawn", { agent: OWNER_AGENT }), undefined);
    const fresh = await h.addSession({ id: "Fresh", kind: "sub", parent: supervisorB, agentName: OWNER_AGENT });
    const adopted = await fresh.callTool("subagent_adopt", { token: launchToken });
    assert.ok(!adopted.isError, text(adopted));
    assert.equal(registry("impl-1").owner?.sessionFile, fresh.sessionFile, "the new supervisor's child adopted");

    // D8: the owner's automatic trigger acts for the resolved supervisor.
    fresh.setContextUsage({ tokens: 131_000, contextWindow: 200_000, percent: 65.5 });
    await fresh.fire("turn_end", {});
    const triggered = registry("impl-1");
    assert.equal(triggered.handover?.phase, "prepared", "the automatic handover prepares after succession");
    assert.equal(triggered.handover?.fromGeneration, 2);
    assert.equal(triggered.contextHandover?.generation, 2);
  });

  test("a claimed supervisor's child completes the establishment the old supervisor reserved (stories 27, 43, 44)", async () => {
    assert.equal(details(await establish(supervisorA, "impl-1")).status, "reserved");
    const chain = registry("impl-1").supervisorChain;
    assert.ok(chain);
    const { token } = issueSuccessionToken({
      coordinationDir: h.coordinationDir,
      chain,
      supervisor: { sessionId: supervisorA.sessionId, sessionFile: supervisorA.sessionFile },
    });
    claimSuccession({
      coordinationDir: h.coordinationDir,
      token,
      claimant: { sessionId: supervisorB.sessionId, sessionFile: supervisorB.sessionFile },
    });

    // D8: B observes the spawn and its child completes the open reservation,
    // even though the reservation's establishment evidence still names A.
    assert.equal(await supervisorB.fire("before_subagent_spawn", { agent: OWNER_AGENT }), undefined);
    const child = await h.addSession({ id: "Owner", kind: "sub", parent: supervisorB, agentName: OWNER_AGENT });

    const completed = registry("impl-1");
    assert.equal(completed.owner?.sessionFile, child.sessionFile, "the claimed supervisor's child became owner");
    assert.equal(completed.owner?.generation, 1);
    assert.equal(completed.supervisorSessionId, supervisorA.sessionId, "establishment evidence stays A's");
    assert.equal(completed.supervisorChain, chain);
  });

  test("a legacy registry keeps deciding authority from its establishment fields (legacy)", async () => {
    const owner = await h.addSession({ id: "Owner", kind: "sub", parent: supervisorA, agentName: OWNER_AGENT });
    const lease = ownerFromInput(
      {
        generation: 1,
        name: owner.agentId,
        agent: OWNER_AGENT,
        runtimeId: owner.agentId,
        surface: owner.agentId,
        sessionFile: owner.sessionFile,
        sessionId: owner.sessionId,
        activityFile: null,
        contextStateFile: null,
        task: "legacy brief",
        loadout: null,
        ownerIdentity: { agentId: owner.agentId, sessionFile: owner.sessionFile, runtimeId: "rt-legacy" },
      },
      1_700_000_000_000,
    );
    establishImplementation({
      coordinationDir: h.coordinationDir,
      implementationId: "impl-legacy",
      supervisorSessionId: supervisorA.sessionId,
      supervisorSessionFile: supervisorA.sessionFile,
      owner: lease,
    });
    assert.equal(registry("impl-legacy").supervisorChain, null, "the fixture is a legacy registry");

    const statusA = await handover(supervisorA, "impl-legacy", "status");
    assert.equal(details(statusA).status, "ok", text(statusA));
    const mandateA = await handover(supervisorA, "impl-legacy", "mandate", { mandate: mandatePacket() });
    assert.equal(details(mandateA).status, "mandate-recorded", text(mandateA));
    const prepareA = await handover(supervisorA, "impl-legacy", "prepare");
    assert.equal(details(prepareA).status, "prepared", text(prepareA));

    for (const action of ["status", "mandate", "prepare"] as const) {
      const result = await handover(
        supervisorB,
        "impl-legacy",
        action,
        action === "mandate" ? { mandate: mandatePacket() } : {},
      );
      assert.equal(result.isError, true, `${action}: ${text(result)}`);
      assert.equal(details(result).code, "forbidden", `${action}: ${text(result)}`);
    }

    // A legacy registry with no stored supervisor session file has no file
    // lineage to check: its establishment supervisor is accepted.
    establishImplementation({
      coordinationDir: h.coordinationDir,
      implementationId: "impl-legacy-null",
      supervisorSessionId: supervisorA.sessionId,
      supervisorSessionFile: null,
      owner: lease,
    });
    const nullFileStatus = await handover(supervisorA, "impl-legacy-null", "status");
    assert.equal(details(nullFileStatus).status, "ok", text(nullFileStatus));
    const nullFileMandate = await handover(supervisorA, "impl-legacy-null", "mandate", { mandate: mandatePacket() });
    assert.equal(details(nullFileMandate).status, "mandate-recorded", text(nullFileMandate));
  });
});
