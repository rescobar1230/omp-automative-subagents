/**
 * S1-03: `subagent_claim_succession` (stories 28, 37, 38, 40 end to end).
 *
 * Seam (user-confirmed): the `tests/omp/harness.ts` fake host with several main
 * sessions sharing one coordination directory. Tokens are issued through core
 * `issueSuccessionToken` (register D6); established implementations and owner
 * telemetry are built through core, never through sibling actions.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import { getSubagentActivityFile, writeSubagentActivityFile } from "../../src/core/activity.ts";
import { readImplementation, recordReadyAck, type ImplementationState } from "../../src/core/coordination.ts";
import { findChainForSession, issueSuccessionToken, readSuccessionRecord } from "../../src/core/succession.ts";
import type { ToolResult } from "../../src/omp/host.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";

const OWNER_AGENT = "mp-orchestrator";
const IMPL = "impl-1";

function text(result: ToolResult): string {
  return result.content.map((entry) => entry.text).join("\n");
}

function details(result: ToolResult): Record<string, unknown> {
  return (result.details ?? {}) as Record<string, unknown>;
}

function establish(session: FakeSession, implementation: string = IMPL): Promise<ToolResult> {
  return session.callTool("subagent_handover", {
    action: "establish",
    implementation,
    agent: OWNER_AGENT,
    task: "own the implementation",
  });
}

function handover(session: FakeSession, action: string, extra: Record<string, unknown> = {}): Promise<ToolResult> {
  return session.callTool("subagent_handover", { action, implementation: IMPL, ...extra });
}

function claim(session: FakeSession, token: string): Promise<ToolResult> {
  return session.callTool("subagent_claim_succession", { token });
}

/** The token is a credential: no result may echo the whole token or its secret. */
function assertNoTokenLeak(result: ToolResult, token: string): void {
  const secret = token.slice(token.lastIndexOf(".") + 1);
  const serialized = JSON.stringify(result.details ?? {});
  for (const leaked of [token, secret]) {
    assert.equal(text(result).includes(leaked), false, "result text echoed a succession token");
    assert.equal(serialized.includes(leaked), false, "result details echoed a succession token");
  }
}

describe("subagent_claim_succession", () => {
  let h: Harness;
  let supervisorA: FakeSession;
  let supervisorB: FakeSession;
  let supervisorC: FakeSession;
  let owner: FakeSession;

  beforeEach(async () => {
    h = await createHarness();
    supervisorA = await h.addSession({ id: "main-a", kind: "main" });
    supervisorB = await h.addSession({ id: "main-b", kind: "main" });
    supervisorC = await h.addSession({ id: "main-c", kind: "main" });
    assert.equal(details(await establish(supervisorA)).status, "reserved");
    owner = await spawnOwner(supervisorA, "Owner");
  });

  afterEach(() => h.dispose());

  function registry(implementation: string = IMPL): ImplementationState {
    const state = readImplementation(h.coordinationDir, implementation);
    assert.ok(state, `registry ${implementation} exists`);
    return state;
  }

  function chain(): string {
    const supervisorChain = registry().supervisorChain;
    assert.ok(supervisorChain, "the registry names A's supervisor chain");
    return supervisorChain;
  }

  async function spawnOwner(parent: FakeSession, id: string): Promise<FakeSession> {
    assert.equal(await parent.fire("before_subagent_spawn", { agent: OWNER_AGENT }), undefined);
    return h.addSession({ id, kind: "sub", parent, agentName: OWNER_AGENT });
  }

  /** The token A issues for its own chain, through core (register D6). */
  function issueToken(): string {
    const { token } = issueSuccessionToken({
      coordinationDir: h.coordinationDir,
      chain: chain(),
      supervisor: { sessionId: supervisorA.sessionId, sessionFile: supervisorA.sessionFile },
    });
    return token;
  }

  /** The owner acknowledges the prepared handover and becomes quiescent. */
  function settleAcknowledgedOwner(): void {
    const prepared = registry();
    const handover = prepared.handover;
    assert.ok(handover, "A prepared a handover");
    recordReadyAck({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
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

  test("a fresh main B claims the token and moves status and commit authority (stories 28, 38)", async () => {
    assert.equal(details(await handover(supervisorA, "prepare")).status, "prepared");
    settleAcknowledgedOwner();
    const token = issueToken();
    const before = readSuccessionRecord(h.coordinationDir, chain());
    assert.ok(before);

    const claimed = await claim(supervisorB, token);
    assert.ok(!claimed.isError, text(claimed));
    assertNoTokenLeak(claimed, token);
    assert.deepEqual(details(claimed), {
      status: "claimed",
      chain: chain(),
      term: before.current.term + 1,
    });

    const statusB = await handover(supervisorB, "status");
    assert.equal(details(statusB).status, "ok", text(statusB));
    const committed = await handover(supervisorB, "commit");
    assert.equal(details(committed).status, "committed", text(committed));

    for (const action of ["prepare", "stop"] as const) {
      const refused = await handover(supervisorA, action);
      assert.equal(refused.isError, true, `${action}: ${text(refused)}`);
      assert.equal(details(refused).code, "forbidden", `${action}: ${text(refused)}`);
    }
  });

  test("a supervisor that already heads a chain cannot claim its own token and keeps establishing (stories 38, 43)", async () => {
    const token = issueToken();
    const before = readSuccessionRecord(h.coordinationDir, chain());
    assert.ok(before);

    const selfClaim = await claim(supervisorA, token);
    assert.equal(selfClaim.isError, true, text(selfClaim));
    assert.equal(details(selfClaim).code, "conflict", text(selfClaim));
    assert.deepEqual(readSuccessionRecord(h.coordinationDir, chain()), before, "the refusal wrote nothing");
    assert.equal(findChainForSession(h.coordinationDir, supervisorA.sessionId), chain());

    const reserved = await establish(supervisorA, `${IMPL}-2`);
    assert.equal(details(reserved).status, "reserved", text(reserved));
    assert.equal(registry(`${IMPL}-2`).supervisorChain, chain(), "the current supervisor still establishes");
  });

  test("a supervisor heading chain X cannot claim chain Y's token and both chains keep their terms (stories 38, 43)", async () => {
    const chainX = chain();
    const reserved = await establish(supervisorB, `${IMPL}-2`);
    assert.equal(details(reserved).status, "reserved", text(reserved));
    const chainY = registry(`${IMPL}-2`).supervisorChain;
    assert.ok(chainY);
    assert.notEqual(chainY, chainX, "B heads its own chain");
    const { token } = issueSuccessionToken({
      coordinationDir: h.coordinationDir,
      chain: chainY,
      supervisor: { sessionId: supervisorB.sessionId, sessionFile: supervisorB.sessionFile },
    });
    const beforeX = readSuccessionRecord(h.coordinationDir, chainX);
    const beforeY = readSuccessionRecord(h.coordinationDir, chainY);

    const refused = await claim(supervisorA, token);
    assert.equal(refused.isError, true, text(refused));
    assert.equal(details(refused).code, "conflict", text(refused));
    assert.deepEqual(readSuccessionRecord(h.coordinationDir, chainX), beforeX, "chain X is unchanged");
    assert.deepEqual(readSuccessionRecord(h.coordinationDir, chainY), beforeY, "chain Y is unchanged");
    assert.equal(findChainForSession(h.coordinationDir, supervisorA.sessionId), chainX);
    assert.equal(findChainForSession(h.coordinationDir, supervisorB.sessionId), chainY);
  });

  test("two sessions racing one token: exactly one wins and the loser writes nothing (stories 28, 37)", async () => {
    const token = issueToken();
    const before = readSuccessionRecord(h.coordinationDir, chain());
    assert.ok(before);

    const results = await Promise.all([claim(supervisorB, token), claim(supervisorC, token)]);
    const winners = results.filter((result) => !result.isError);
    assert.equal(winners.length, 1, results.map(text).join("\n"));
    const loser = results.find((result) => result.isError);
    assert.ok(loser);
    assert.equal(details(loser).code, "conflict", text(loser));

    const claimed = details(winners[0]!);
    assert.equal(claimed.status, "claimed");
    assert.equal(claimed.chain, before.chain);
    assert.equal(claimed.term, before.current.term + 1);
    assertNoTokenLeak(winners[0]!, token);
    assertNoTokenLeak(loser, token);

    const after = readSuccessionRecord(h.coordinationDir, chain());
    assert.ok(after);
    assert.equal(after.current.term, before.current.term + 1);
    assert.equal(after.revision, before.revision + 1, "only the winning claim wrote the record");
    assert.equal(after.succession?.state, "closed", "a claim that owes nothing is complete");
    assert.ok(
      after.current.sessionId === supervisorB.sessionId || after.current.sessionId === supervisorC.sessionId,
      "the record names the winning session",
    );
  });

  test("subagent, malformed, wrong-secret and unknown-chain callers are refused with no change (stories 28, 38)", async () => {
    const token = issueToken();
    const before = readSuccessionRecord(h.coordinationDir, chain());
    assert.ok(before);

    const subagent = await claim(owner, token);
    assert.equal(subagent.isError, true, text(subagent));
    assert.equal(details(subagent).code, "forbidden", text(subagent));
    assertNoTokenLeak(subagent, token);

    const malformed = await claim(supervisorB, "not-a-token");
    assert.equal(malformed.isError, true, text(malformed));
    assert.equal(details(malformed).code, "invalid", text(malformed));

    // A malformed token whose chain part is invalid must not be echoed, even
    // in part, by the refusal: the token is a credential.
    const oversizedPrefix = "z".repeat(70);
    const malformedChain = `${oversizedPrefix}.${"A".repeat(43)}`;
    const echoed = await claim(supervisorB, malformedChain);
    assert.equal(echoed.isError, true, text(echoed));
    assert.equal(details(echoed).code, "invalid", text(echoed));
    assert.equal(text(echoed).includes(oversizedPrefix), false, "a malformed token's chain part was echoed");
    assertNoTokenLeak(echoed, malformedChain);

    const wrongSecret = `${chain()}.${"A".repeat(43)}`;
    const wrong = await claim(supervisorB, wrongSecret);
    assert.equal(wrong.isError, true, text(wrong));
    assert.equal(details(wrong).code, "forbidden", text(wrong));
    assertNoTokenLeak(wrong, wrongSecret);

    const unknownChain = `${randomUUID()}.${"B".repeat(43)}`;
    const unknown = await claim(supervisorB, unknownChain);
    assert.equal(unknown.isError, true, text(unknown));
    assert.equal(details(unknown).code, "not-found", text(unknown));
    assertNoTokenLeak(unknown, unknownChain);

    assert.deepEqual(readSuccessionRecord(h.coordinationDir, chain()), before, "every refusal left the record unchanged");
  });

  test("the claimed supervisor commits A's prepared handover and its fresh owner adopts (story 40)", async () => {
    assert.equal(details(await handover(supervisorA, "prepare")).status, "prepared");
    settleAcknowledgedOwner();
    const token = issueToken();
    assert.equal(details(await claim(supervisorB, token)).status, "claimed");

    const committed = await handover(supervisorB, "commit");
    assert.equal(details(committed).status, "committed", text(committed));
    const taskCall = details(committed).taskCall as { task: string } | undefined;
    assert.ok(taskCall && typeof taskCall.task === "string", text(committed));
    const launchToken = /subagent_adopt \{"token":"([^"]+)"\}/.exec(taskCall.task)?.[1];
    assert.ok(launchToken, "the claimed supervisor's commit returns the fresh owner's launch token");

    assert.equal(await supervisorB.fire("before_subagent_spawn", { agent: OWNER_AGENT }), undefined);
    const fresh = await h.addSession({ id: "Fresh", kind: "sub", parent: supervisorB, agentName: OWNER_AGENT });
    const adopted = await fresh.callTool("subagent_adopt", { token: launchToken });
    assert.ok(!adopted.isError, text(adopted));
    assert.equal(registry().owner?.sessionFile, fresh.sessionFile, "the claimed supervisor's child adopted");
    assert.equal(registry().owner?.generation, 2);
  });
});
