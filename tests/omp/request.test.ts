/**
 * Owner `request` action (#35): `relay` and `slice-ready` requests filed by the
 * exact current owner, surfaced once by the supervisor poll, delivered through
 * the supervisor's `write`, and recorded durably in the implementation registry.
 *
 * Seam: the `tests/omp/harness.ts` fake host. The action is called through
 * `callTool`; the poll runs on `tick()`; delivery is simulated by firing the
 * supervisor's `tool_call`/`tool_result` for the exact `write agent://…`.
 * Registry preconditions are built through `src/core` (never through a sibling
 * action) and effects are asserted through core reads and `status`.
 */
import assert from "node:assert/strict";
import { chmodSync } from "node:fs";
import { afterEach, describe, test } from "node:test";

import {
  adoptGeneration,
  beginHandover,
  commitHandover,
  coordinationPaths,
  establishImplementation,
  failHandover,
  ownerFromInput,
  readImplementation,
  reconcileMandate,
  recordReadyAck,
  requestStop,
  setMandateBaseline,
  type ImplementationState,
} from "../../src/core/coordination.ts";
import type { ToolResult } from "../../src/omp/host.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";

const IMPL = "impl-1";
const TARGET = "impl-2";

let harnesses: Harness[] = [];
afterEach(() => {
  for (const h of harnesses) h.dispose();
  harnesses = [];
});

function leaseInput(session: FakeSession, generation: number) {
  return {
    generation,
    name: session.agentName,
    agent: "mp-orchestrator",
    runtimeId: session.agentId,
    surface: session.agentId,
    sessionFile: session.sessionFile,
    sessionId: session.sessionId,
    activityFile: null,
    contextStateFile: null,
    task: "brief",
    loadout: null,
    ownerIdentity: { agentId: session.agentId, sessionFile: session.sessionFile, runtimeId: `rt-${session.agentId}` },
  };
}

function establish(h: Harness, supervisor: FakeSession, implementationId: string, owner: FakeSession): void {
  establishImplementation({
    coordinationDir: h.coordinationDir,
    implementationId,
    supervisorSessionId: supervisor.sessionId,
    supervisorSessionFile: supervisor.sessionFile,
    owner: ownerFromInput(leaseInput(owner, 1), Date.now()),
  });
}

interface Fixture {
  h: Harness;
  supervisor: FakeSession;
  owner: FakeSession;
  targetOwner: FakeSession;
}

async function managed(): Promise<Fixture> {
  const h = await createHarness();
  harnesses.push(h);
  const supervisor = await h.addSession({ id: "Main", kind: "main" });
  const owner = await h.addSession({ id: "Orch", kind: "sub", parent: supervisor, agentName: "mp-orchestrator" });
  const targetOwner = await h.addSession({ id: "Target", kind: "sub", parent: supervisor, agentName: "mp-orchestrator" });
  establish(h, supervisor, IMPL, owner);
  establish(h, supervisor, TARGET, targetOwner);
  return { h, supervisor, owner, targetOwner };
}

/** Move `TARGET` to a fresh owner generation through the core handover journal. */
function transferTargetOwner(f: Fixture, next: FakeSession): void {
  const before = registry(f, TARGET);
  assert.ok(before.owner, "the target has an owner to transfer");
  const prepared = beginHandover({
    coordinationDir: f.h.coordinationDir,
    implementationId: TARGET,
    supervisorSessionId: f.supervisor.sessionId,
    isSubagentProcess: false,
  });
  const handover = prepared.handover;
  assert.ok(handover, "the target handover is prepared");
  recordReadyAck({
    coordinationDir: f.h.coordinationDir,
    implementationId: TARGET,
    generation: before.owner.generation,
    handoverId: handover.id,
    checkpoint: "# checkpoint",
  });
  commitHandover({
    coordinationDir: f.h.coordinationDir,
    implementationId: TARGET,
    supervisorSessionId: f.supervisor.sessionId,
    isSubagentProcess: false,
    handoverId: handover.id,
    expectedFromGeneration: handover.fromGeneration,
    toOwner: {
      ...handover.fromOwner,
      generation: handover.toGeneration,
      runtimeId: next.agentId,
      surface: next.agentId,
      sessionFile: next.sessionFile,
      sessionId: next.sessionId,
      ownerIdentity: { agentId: next.agentId, sessionFile: next.sessionFile, runtimeId: `rt-${next.agentId}` },
    },
  });
  adoptGeneration({
    coordinationDir: f.h.coordinationDir,
    implementationId: TARGET,
    generation: handover.toGeneration,
    handoverId: handover.id,
    sessionFile: next.sessionFile,
    sessionId: next.sessionId,
    surface: next.agentId,
  });
}

function registry(f: Fixture, implementationId = IMPL): ImplementationState {
  const state = readImplementation(f.h.coordinationDir, implementationId);
  assert.ok(state, `${implementationId} exists`);
  return state;
}

/** The action under test: `subagent_handover action=request`. */
function request(session: FakeSession, params: Record<string, unknown>): Promise<ToolResult> {
  return session.callTool("subagent_handover", { action: "request", implementation: IMPL, ...params });
}

function text(result: ToolResult): string {
  return result.content.map((part) => part.text).join("\n");
}

// Untyped details access; every test asserts the fields it reads first.
type Loose = any;
function details(result: ToolResult): Loose {
  return result.details ?? {};
}

function notices(session: FakeSession): Array<{ message: { content: unknown; customType: string; details?: unknown } }> {
  return session.sent.filter((entry) => entry.message.customType === "subagent_handover");
}

function writeOf(path: string, content: string) {
  return { toolName: "write", input: { path, content } };
}

describe("owner requests: relay delivery", () => {
  test("a relay is pending, delivered once by the supervisor's write, and never re-surfaced", async () => {
    const f = await managed();
    const body = "Please confirm the Slice contract revision before drafting.";

    const filed = await request(f.owner, { request_kind: "relay", target: TARGET, body });
    assert.ok(!filed.isError, text(filed));
    assert.equal(details(filed).request?.state, "pending");
    const requestId = String(details(filed).request?.id);
    assert.ok(requestId, text(filed));

    const pending = registry(f).requests;
    assert.equal(pending.length, 1);
    assert.deepEqual(
      [pending[0]?.id, pending[0]?.kind, pending[0]?.sourceImplementationId, pending[0]?.targetImplementationId, pending[0]?.state],
      [requestId, "relay", IMPL, TARGET, "pending"],
    );

    f.supervisor.tick();
    const first = notices(f.supervisor);
    assert.equal(first.length, 1, "one notice for the pending relay");
    assert.ok(String(first[0]?.message.content).includes(requestId));
    assert.ok(String(first[0]?.message.content).includes("agent://Target"), "the exact target write is named");
    assert.ok(String(first[0]?.message.content).includes(body), "the exact body is carried");

    // The supervisor issues the exact write once.
    const write = writeOf("agent://Target", body);
    await f.supervisor.fire("tool_call", { ...write, toolCallId: "tc-relay-1" });
    await f.supervisor.fire("tool_result", {
      ...write,
      toolCallId: "tc-relay-1",
      content: [{ type: "text", text: "sent" }],
      isError: false,
    });
    const delivered = registry(f).requests[0];
    assert.equal(delivered?.state, "delivered", "the write outcome is recorded");
    assert.equal(delivered?.delivery?.state, "delivered");
    assert.equal(delivered?.delivery?.targetPath, "agent://Target");
    assert.equal(typeof delivered?.deliveredAt, "number");

    f.supervisor.tick();
    assert.equal(notices(f.supervisor).length, 1, "a second poll does not re-surface a delivered request");
  });
});

describe("owner requests: failed relay", () => {
  test("a failed relay write is recorded terminal and never shown as a dead pending request", async () => {
    const f = await managed();
    const body = "Please confirm the contract revision.";
    const filed = await request(f.owner, { request_kind: "relay", target: TARGET, body });
    assert.ok(!filed.isError, text(filed));
    const requestId = String(details(filed).request?.id);

    f.supervisor.tick();
    assert.equal(notices(f.supervisor).length, 1);

    const failure = 'agent "Target" is not running';
    await f.supervisor.fire("tool_call", {
      toolName: "write",
      toolCallId: "tc-failed-relay",
      input: { path: "agent://Target", content: body },
    });
    await f.supervisor.fire("tool_result", {
      toolName: "write",
      toolCallId: "tc-failed-relay",
      input: { path: "agent://Target", content: body },
      content: [{ type: "text", text: failure }],
      isError: true,
    });

    const recorded = registry(f).requests.find((entry) => entry.id === requestId);
    assert.equal(recorded?.state, "declined", "a failed relay reaches a supervisor-visible terminal outcome");
    assert.equal(recorded?.delivery?.state, "failed");
    assert.equal(recorded?.declineReason, null, "a transport failure is not a supervisor decline reason");
    assert.ok(recorded?.delivery?.error?.includes(failure), String(recorded?.delivery?.error));
    assert.equal(recorded?.deliveredAt, null);

    f.supervisor.tick();
    assert.equal(notices(f.supervisor).length, 1, "a failed relay is never re-surfaced");

    const own = await f.owner.callTool("subagent_handover", { action: "status", implementation: IMPL });
    assert.ok(!own.isError, text(own));
    const ownText = text(own);
    assert.ok(ownText.includes(requestId));
    assert.match(ownText, new RegExp(`${requestId}[^\\n]*declined`));
    assert.doesNotMatch(ownText, new RegExp(`${requestId}[^\\n]*pending`), "status never shows a dead pending request");
  });
});

describe("owner requests: send boundary failure", () => {
  test("a relay write is blocked when its durable sending claim cannot be recorded", async (t) => {
    if (process.getuid?.() === 0) {
      t.skip("root can write to a directory without write permission");
      return;
    }
    const f = await managed();
    const body = "This write must not run without a durable send boundary.";
    const filed = await request(f.owner, { request_kind: "relay", target: TARGET, body });
    assert.ok(!filed.isError, text(filed));
    const requestId = String(details(filed).request?.id);

    f.supervisor.tick();
    assert.equal(notices(f.supervisor).length, 1);

    const implementationDir = coordinationPaths(f.h.coordinationDir, IMPL).implementationDir;
    const write = writeOf("agent://Target", body);
    chmodSync(implementationDir, 0o555);
    let blocked;
    try {
      blocked = await f.supervisor.fire("tool_call", { ...write, toolCallId: "tc-blocked-boundary" });
    } finally {
      chmodSync(implementationDir, 0o755);
    }
    assert.equal(blocked?.block, true, "the write does not proceed without a durable send boundary");
    assert.match(
      blocked && "reason" in blocked ? blocked.reason : "",
      /send boundary|not recorded/i,
      "the block explains the missing boundary",
    );
    assert.equal(
      registry(f).requests.find((entry) => entry.id === requestId)?.delivery,
      null,
      "the failed claim leaves the request unsent and pending",
    );

    // The same call now records the boundary before the write and completes once.
    assert.equal(await f.supervisor.fire("tool_call", { ...write, toolCallId: "tc-retry-boundary" }), undefined);
    await f.supervisor.fire("tool_result", {
      ...write,
      toolCallId: "tc-retry-boundary",
      content: [{ type: "text", text: "sent" }],
      isError: false,
    });
    assert.equal(registry(f).requests.find((entry) => entry.id === requestId)?.state, "delivered");
  });
});

describe("owner requests: target owner generation change", () => {
  test("a relay is surfaced once and its one write is recorded across the target's new generation", async () => {
    const f = await managed();
    const body = "Relay this to the target implementation once.";
    const filed = await request(f.owner, { request_kind: "relay", target: TARGET, body });
    assert.ok(!filed.isError, text(filed));
    const requestId = String(details(filed).request?.id);

    f.supervisor.tick();
    const surfaced = notices(f.supervisor);
    assert.equal(surfaced.length, 1);
    assert.ok(String(surfaced[0]?.message.content).includes("agent://Target"));

    const nextOwner = await f.h.addSession({
      id: "Target2",
      kind: "sub",
      parent: f.supervisor,
      agentName: "mp-orchestrator",
    });
    transferTargetOwner(f, nextOwner);

    f.supervisor.tick();
    assert.equal(
      notices(f.supervisor).length,
      1,
      "dedup is keyed by request id, so a new resolved address never re-surfaces the relay",
    );

    // The supervisor acts on the one address it was given; that attempt is
    // recorded even though the target now has a new generation.
    const failure = "agent://Target no longer accepts messages";
    await f.supervisor.fire("tool_call", {
      toolName: "write",
      toolCallId: "tc-stale-address",
      input: { path: "agent://Target", content: body },
    });
    await f.supervisor.fire("tool_result", {
      toolName: "write",
      toolCallId: "tc-stale-address",
      input: { path: "agent://Target", content: body },
      content: [{ type: "text", text: failure }],
      isError: true,
    });

    const recorded = registry(f).requests.find((entry) => entry.id === requestId);
    assert.equal(recorded?.state, "declined", "the single write's failure is the recorded outcome");
    assert.equal(recorded?.delivery?.state, "failed");
    assert.equal(recorded?.delivery?.targetPath, "agent://Target");
    assert.equal(recorded?.declineReason, null, "a transport failure is not a supervisor decline reason");
    assert.ok(recorded?.delivery?.error?.includes(failure));

    f.supervisor.tick();
    assert.equal(notices(f.supervisor).length, 1, "the relay is never surfaced again");
  });
});

describe("owner requests: slice-ready", () => {
  test("a slice-ready report is pending, surfaced once, and acknowledged delivered once", async () => {
    const f = await managed();
    const issue = "rescobar1230/omp-automative-subagents#35";

    const filed = await request(f.owner, { request_kind: "slice-ready", issue });
    assert.ok(!filed.isError, text(filed));
    assert.equal(details(filed).request?.state, "pending");
    assert.equal(details(filed).request?.targetImplementationId, null);
    const requestId = String(details(filed).request?.id);

    f.supervisor.tick();
    const first = notices(f.supervisor);
    assert.equal(first.length, 1);
    assert.ok(String(first[0]?.message.content).includes(requestId));
    assert.ok(String(first[0]?.message.content).includes(issue), "the notice carries the Blueprint issue reference");
    assert.ok(
      String(first[0]?.message.content).includes(
        "The Supervisor's delivered/declined acknowledgement via this extension is the recorded outcome",
      ),
      "the notice states that the acknowledgement itself is the outcome",
    );
    assert.ok(
      String(first[0]?.message.content).includes("no exact `task` call is required"),
      "the notice says no exact task call is needed",
    );

    const acknowledged = await f.supervisor.callTool("subagent_handover", {
      action: "request",
      implementation: IMPL,
      request_id: requestId,
      outcome: "delivered",
    });
    assert.ok(!acknowledged.isError, text(acknowledged));
    const recorded = registry(f).requests[0];
    assert.equal(recorded?.state, "delivered");
    assert.equal(typeof recorded?.deliveredAt, "number");

    f.supervisor.tick();
    await f.supervisor.fire("session_start", {});
    f.supervisor.tick();
    assert.equal(notices(f.supervisor).length, 1, "a delivered slice-ready report is never re-surfaced");
  });
});

describe("owner requests: stuck sending", () => {
  test("the supervisor can decline a relay after its write outcome is lost", async () => {
    const f = await managed();
    const body = "This relay's write result is lost.";
    const filed = await request(f.owner, { request_kind: "relay", target: TARGET, body });
    assert.ok(!filed.isError, text(filed));
    const requestId = String(details(filed).request?.id);

    f.supervisor.tick();
    assert.equal(notices(f.supervisor).length, 1);

    const write = writeOf("agent://Target", body);
    await f.supervisor.fire("tool_call", { ...write, toolCallId: "tc-lost-outcome" });
    const sending = registry(f).requests.find((entry) => entry.id === requestId);
    assert.equal(sending?.state, "pending");
    assert.equal(sending?.delivery?.state, "sending", "the boundary is durable");

    // The tool result never arrived; a reloaded supervisor module still knows
    // the send crossed its boundary and never resurfaces or resends it.
    const reloaded = await f.h.addSession({ id: f.supervisor.agentId, kind: "main", instance: 2 });
    reloaded.tick();
    assert.equal(notices(reloaded).length, 0, "a sending relay is never surfaced again");

    const declined = await reloaded.callTool("subagent_handover", {
      action: "request",
      implementation: IMPL,
      request_id: requestId,
      outcome: "declined",
      reason: "the write result was lost",
    });
    assert.ok(!declined.isError, text(declined));
    const recorded = registry(f).requests.find((entry) => entry.id === requestId);
    assert.equal(recorded?.state, "declined", "a dead-end sending request can be closed by hand");
    assert.equal(recorded?.declineReason, "the write result was lost");
    assert.equal(recorded?.delivery?.state, "sending", "the unknown send stays durable evidence");

    // A late observation of that write cannot resurrect the declined request.
    await f.supervisor.fire("tool_result", {
      ...write,
      toolCallId: "tc-lost-outcome",
      content: [{ type: "text", text: "sent late" }],
      isError: false,
    });
    const after = registry(f).requests.find((entry) => entry.id === requestId);
    assert.equal(after?.state, "declined");
    assert.equal(after?.declineReason, "the write result was lost");
    reloaded.tick();
    assert.equal(notices(reloaded).length, 0, "the declined relay never resurfaces");
  });

  test("a repeat identical write after a lost tool result is blocked and the relay is sent at most once", async () => {
    const f = await managed();
    const body = "Deliver this exactly once.";
    const filed = await request(f.owner, { request_kind: "relay", target: TARGET, body });
    assert.ok(!filed.isError, text(filed));
    const requestId = String(details(filed).request?.id);

    f.supervisor.tick();
    assert.equal(notices(f.supervisor).length, 1);

    const write = writeOf("agent://Target", body);
    await f.supervisor.fire("tool_call", { ...write, toolCallId: "tc-lost-one" });
    const first = registry(f).requests.find((entry) => entry.id === requestId);
    assert.equal(first?.delivery?.state, "sending", "the first write crossed its durable boundary");
    const sentAt = first?.delivery?.at;

    // The tool result is lost. An identical retry must not cross a second boundary.
    const retry = await f.supervisor.fire("tool_call", { ...write, toolCallId: "tc-lost-two" });
    assert.equal(retry?.block, true, "the repeat write is refused");
    assert.match(
      retry && "reason" in retry ? retry.reason : "",
      /already crossed|never sent twice|sending/i,
      "the refusal explains the crossed send boundary",
    );
    const after = registry(f).requests.find((entry) => entry.id === requestId);
    assert.equal(after?.delivery?.state, "sending", "the one durable boundary is unchanged");
    assert.equal(after?.delivery?.at, sentAt, "the refused retry records no second boundary");

    // The refused retry has no claim, so its result records nothing either.
    await f.supervisor.fire("tool_result", {
      ...write,
      toolCallId: "tc-lost-two",
      content: [{ type: "text", text: "sent" }],
      isError: false,
    });
    assert.equal(
      registry(f).requests.find((entry) => entry.id === requestId)?.delivery?.state,
      "sending",
      "the relay keeps its single unknown send",
    );
  });
});

describe("owner requests: coordination errors", () => {
  test("a coordination refusal carries the shared recoverable flag", async () => {
    const f = await managed();
    const unknown = await f.supervisor.callTool("subagent_handover", {
      action: "request",
      implementation: IMPL,
      request_id: "request-missing",
      outcome: "declined",
    });
    assert.equal(unknown.isError, true);
    assert.equal(details(unknown).code, "not-found", text(unknown));
    assert.equal(details(unknown).recoverable, true, "the shared coordination error result keeps its recoverable flag");
  });
});

describe("owner requests: refusals", () => {
  test("a non-owner, an unknown target, and a fenced owner are refused with nothing written", async () => {
    const f = await managed();
    const foreignMain = await f.h.addSession({ id: "Foreign", kind: "main" });
    const foreignSub = await f.h.addSession({ id: "Foreign.Sub", kind: "sub", parent: foreignMain, agentName: "mp-orchestrator" });
    const before = registry(f);
    assert.equal(before.requests.length, 0);

    for (const caller of [foreignMain, foreignSub, f.targetOwner]) {
      const refused = await caller.callTool("subagent_handover", {
        action: "request",
        implementation: IMPL,
        request_kind: "relay",
        target: TARGET,
        body: "not authorized",
      });
      assert.equal(refused.isError, true, `${caller.agentId} is not the owner`);
      assert.equal(details(refused).code, "forbidden", text(refused));
    }

    const unknownTarget = await request(f.owner, { request_kind: "relay", target: "no-such-impl", body: "hello" });
    assert.equal(unknownTarget.isError, true);
    assert.equal(details(unknownTarget).code, "not-found", text(unknownTarget));

    // Nothing above wrote a request.
    const unchanged = registry(f).requests;
    assert.equal(unchanged.length, 0);

    // The exact running owner may file a request through the fence.
    const allowed = await f.owner.fire("tool_call", {
      toolName: "subagent_handover",
      toolCallId: "tc-request-owner",
      input: { action: "request", implementation: IMPL, request_kind: "slice-ready", issue: "owner/repo#35" },
    });
    assert.equal(allowed, undefined, "the exact current owner's request call is not fenced while running");

    // A fenced (stopped) owner may not file new work, even through the action.
    requestStop({
      coordinationDir: f.h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: f.supervisor.sessionId,
      supervisorSessionFile: f.supervisor.sessionFile,
      isSubagentProcess: false,
      reason: "no new requests while stopped",
    });
    const fencedFence = await f.owner.fire("tool_call", {
      toolName: "subagent_handover",
      toolCallId: "tc-request-stopped",
      input: { action: "request", implementation: IMPL, request_kind: "slice-ready", issue: "owner/repo#35" },
    });
    assert.equal(fencedFence?.block, true, "a stopped owner's request is blocked by the fence");
    const fenced = await request(f.owner, { request_kind: "slice-ready", issue: "owner/repo#35" });
    assert.equal(fenced.isError, true);
    assert.equal(details(fenced).code, "conflict", text(fenced));
    assert.equal(registry(f).requests.length, 0, "a refused request is never recorded");
  });
});

describe("owner requests: stopped source", () => {
  test("pending relays and slice-ready reports still surface after the source is stopped", async () => {
    const f = await managed();
    const relayBody = "Deliver this even though the source is stopped.";
    const relay = await request(f.owner, { request_kind: "relay", target: TARGET, body: relayBody });
    const sliceReady = await request(f.owner, { request_kind: "slice-ready", issue: "owner/repo#35" });
    assert.ok(!relay.isError && !sliceReady.isError, text(relay) + text(sliceReady));
    const relayId = String(details(relay).request?.id);
    const sliceReadyId = String(details(sliceReady).request?.id);

    requestStop({
      coordinationDir: f.h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: f.supervisor.sessionId,
      supervisorSessionFile: f.supervisor.sessionFile,
      isSubagentProcess: false,
      reason: "source manager is stopped between slices",
    });

    f.supervisor.tick();
    const surfaced = notices(f.supervisor);
    assert.equal(surfaced.length, 2, "both pending requests surface even though the source is stopped");
    const relayNotice = surfaced.find((entry) => String(entry.message.content).includes(relayId));
    const sliceNotice = surfaced.find((entry) => String(entry.message.content).includes(sliceReadyId));
    assert.ok(relayNotice && sliceNotice);
    assert.ok(String(relayNotice.message.content).includes("source stopped"));
    assert.ok(String(sliceNotice.message.content).includes("source stopped"));
    assert.ok(String(relayNotice.message.content).includes("agent://Target"));

    // The relay's recorded delivery still works: the target is the receiver.
    await f.supervisor.fire("tool_call", {
      toolName: "write",
      toolCallId: "tc-stopped-source",
      input: { path: "agent://Target", content: relayBody },
    });
    await f.supervisor.fire("tool_result", {
      toolName: "write",
      toolCallId: "tc-stopped-source",
      input: { path: "agent://Target", content: relayBody },
      content: [{ type: "text", text: "sent" }],
      isError: false,
    });
    assert.equal(registry(f).requests.find((entry) => entry.id === relayId)?.state, "delivered");
  });
});

describe("owner requests: unavailable relay target", () => {
  test("a relay to a stopped or ownerless target is annotated, accepts no write, and can be declined", async () => {
    const f = await managed();
    const stoppedOwner = await f.h.addSession({
      id: "Stopped",
      kind: "sub",
      parent: f.supervisor,
      agentName: "mp-orchestrator",
    });
    establish(f.h, f.supervisor, "impl-3", stoppedOwner);

    const ownerlessBody = "This target currently has no owner.";
    const stoppedBody = "This target is stopped.";
    const ownerless = await request(f.owner, { request_kind: "relay", target: TARGET, body: ownerlessBody });
    const stopped = await request(f.owner, { request_kind: "relay", target: "impl-3", body: stoppedBody });
    assert.ok(!ownerless.isError && !stopped.isError, text(ownerless) + text(stopped));
    const ownerlessId = String(details(ownerless).request?.id);
    const stoppedId = String(details(stopped).request?.id);

    // Leave the target without an owner, and stop the other implementation.
    const prepared = beginHandover({
      coordinationDir: f.h.coordinationDir,
      implementationId: TARGET,
      supervisorSessionId: f.supervisor.sessionId,
      isSubagentProcess: false,
    });
    assert.ok(prepared.handover);
    failHandover({
      coordinationDir: f.h.coordinationDir,
      implementationId: TARGET,
      supervisorSessionId: f.supervisor.sessionId,
      isSubagentProcess: false,
      handoverId: prepared.handover.id,
      reason: "the target owner failed before adoption",
      abandon: true,
    });
    assert.equal(registry(f, TARGET).owner, null, "the target has no current owner");
    requestStop({
      coordinationDir: f.h.coordinationDir,
      implementationId: "impl-3",
      supervisorSessionId: f.supervisor.sessionId,
      supervisorSessionFile: f.supervisor.sessionFile,
      isSubagentProcess: false,
      reason: "stop the relay target",
    });

    f.supervisor.tick();
    const surfaced = notices(f.supervisor);
    assert.equal(surfaced.length, 2, "both relays still surface");
    const ownerlessNotice = surfaced.find((entry) => String(entry.message.content).includes(ownerlessId));
    const stoppedNotice = surfaced.find((entry) => String(entry.message.content).includes(stoppedId));
    assert.ok(ownerlessNotice && stoppedNotice);
    assert.match(String(ownerlessNotice.message.content), /has no current owner/i);
    assert.match(String(stoppedNotice.message.content), /stopped/i);
    for (const notice of [ownerlessNotice, stoppedNotice]) {
      assert.match(String(notice.message.content), /decline/i, "the notice offers a decline");
      assert.doesNotMatch(
        String(notice.message.content),
        /Send this exact message once with/,
        "no write is instructed for an unavailable target",
      );
    }

    // A write to the missing owner is not recorded as a send attempt.
    const write = writeOf("agent://NoOwner", ownerlessBody);
    await f.supervisor.fire("tool_call", { ...write, toolCallId: "tc-no-owner" });
    await f.supervisor.fire("tool_result", {
      ...write,
      toolCallId: "tc-no-owner",
      content: [{ type: "text", text: "sent nowhere" }],
      isError: false,
    });
    assert.equal(
      registry(f).requests.find((entry) => entry.id === ownerlessId)?.delivery,
      null,
      "nothing is written to an ownerless target",
    );

    for (const [requestId, reason] of [
      [ownerlessId, "the target has no owner"],
      [stoppedId, "the target is stopped"],
    ]) {
      const declined = await f.supervisor.callTool("subagent_handover", {
        action: "request",
        implementation: IMPL,
        request_id: requestId,
        outcome: "declined",
        reason,
      });
      assert.ok(!declined.isError, text(declined));
    }
    const recorded = registry(f).requests;
    assert.equal(recorded.find((entry) => entry.id === ownerlessId)?.state, "declined");
    assert.equal(recorded.find((entry) => entry.id === stoppedId)?.state, "declined");
    f.supervisor.tick();
    assert.equal(notices(f.supervisor).length, 2, "declined relays are never surfaced again");
  });

  test("a relay to a target whose handover blocks delivery is annotated with no write address", async () => {
    const f = await managed();
    const body = "This target is mid-handover.";
    const filed = await request(f.owner, { request_kind: "relay", target: TARGET, body });
    assert.ok(!filed.isError, text(filed));
    const requestId = String(details(filed).request?.id);

    // A prepared handover retires the owner and blocks delivery.
    const prepared = beginHandover({
      coordinationDir: f.h.coordinationDir,
      implementationId: TARGET,
      supervisorSessionId: f.supervisor.sessionId,
      isSubagentProcess: false,
    });
    assert.ok(prepared.handover);
    assert.equal(registry(f, TARGET).owner?.status, "retiring");

    f.supervisor.tick();
    const surfaced = notices(f.supervisor).filter((entry) => String(entry.message.content).includes(requestId));
    assert.equal(surfaced.length, 1, "the relay is still visible");
    const content = String(surfaced[0]?.message.content);
    assert.match(content, /retiring|handover/i, "the notice names why the target cannot receive the message");
    assert.match(content, /decline/i);
    assert.doesNotMatch(content, /Send this exact message once with/, "no write is instructed for an undeliverable target");
    const noticeDetails = surfaced[0]?.message.details as { targetPath?: unknown; targetAvailable?: unknown } | undefined;
    assert.equal(noticeDetails?.targetPath, null, "the notice carries no write address");
    assert.equal(noticeDetails?.targetAvailable, false);

    // A write to the retired owner is not recorded as a send attempt.
    const write = writeOf("agent://Target", body);
    assert.equal(
      await f.supervisor.fire("tool_call", { ...write, toolCallId: "tc-retiring-target" }),
      undefined,
      "the claim does not record a write to a target that cannot receive it",
    );
    assert.equal(
      registry(f).requests.find((entry) => entry.id === requestId)?.delivery,
      null,
      "nothing is recorded against an undeliverable target",
    );
  });
});

describe("owner requests: stop, restart, and status", () => {
  const packet = (reason: string) => ({
    briefRef: `brief.md#${reason}`,
    frontierRef: "frontier/ticket-35",
    frontierContractIds: ["contract-requests"],
    contracts: [{ id: "contract-requests", revision: "r1" }],
    decisions: [`decision-${reason}`],
    unresolvedChoices: [],
    integrated: [],
    candidates: [],
    assignments: [],
    nextActions: ["continue the approved frontier"],
    exclusions: ["no push or main merge"],
  });

  function reconcile(f: Fixture): void {
    const state = registry(f);
    const baseline = state.mandate?.baseline;
    assert.ok(baseline && state.owner);
    reconcileMandate({
      coordinationDir: f.h.coordinationDir,
      implementationId: IMPL,
      generation: state.owner.generation,
      sessionFile: state.owner.sessionFile,
      runtimeId: state.owner.runtimeId,
      expectedRevision: baseline.revision,
      expectedDigest: baseline.digest,
    });
  }

  test("a relay survives a manager stop and restart, and the restarted owner's status marks its delivery", async () => {
    const f = await managed();
    const deliveredBody = "Contract revision r2 is approved; use it for the Slice.";
    const pendingBody = "Please confirm the Unit boundaries before dispatch.";

    const first = await request(f.owner, { request_kind: "relay", target: TARGET, body: deliveredBody });
    const second = await request(f.owner, { request_kind: "relay", target: TARGET, body: pendingBody });
    assert.ok(!first.isError && !second.isError, text(first) + text(second));
    const deliveredId = String(details(first).request?.id);
    const pendingId = String(details(second).request?.id);

    // Deliver the first relay exactly once before the stop.
    f.supervisor.tick();
    await f.supervisor.fire("tool_call", {
      toolName: "write",
      toolCallId: "tc-before-stop",
      input: { path: "agent://Target", content: deliveredBody },
    });
    await f.supervisor.fire("tool_result", {
      toolName: "write",
      toolCallId: "tc-before-stop",
      input: { path: "agent://Target", content: deliveredBody },
      content: [{ type: "text", text: "sent" }],
      isError: false,
    });
    assert.equal(registry(f).requests.find((entry) => entry.id === deliveredId)?.state, "delivered");

    // Stop and restart through the existing mandate/restart flow.
    const baseline = setMandateBaseline({
      coordinationDir: f.h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: f.supervisor.sessionId,
      supervisorSessionFile: f.supervisor.sessionFile,
      packet: packet("first"),
    }).baseline;
    reconcile(f);
    requestStop({
      coordinationDir: f.h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: f.supervisor.sessionId,
      supervisorSessionFile: f.supervisor.sessionFile,
      isSubagentProcess: false,
      reason: "stop the manager between slices",
    });
    const refusedWhileStopped = await request(f.owner, { request_kind: "slice-ready", issue: "owner/repo#35" });
    assert.equal(refusedWhileStopped.isError, true);

    const renewed = setMandateBaseline({
      coordinationDir: f.h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: f.supervisor.sessionId,
      supervisorSessionFile: f.supervisor.sessionFile,
      packet: packet("renewed"),
    }).baseline;
    assert.equal(renewed.revision, baseline.revision + 1);
    const restarted = await f.supervisor.callTool("subagent_handover", {
      action: "restart",
      implementation: IMPL,
      expected_mandate_revision: renewed.revision,
      expected_mandate_digest: renewed.digest,
      reason: "restart after the supervisor renewed the mandate",
    });
    assert.ok(!restarted.isError, text(restarted));
    reconcile(f);
    assert.equal(registry(f).execution.state, "running");

    // The restarted owner's status lists both relays and their delivery marks.
    const own = await f.owner.callTool("subagent_handover", { action: "status", implementation: IMPL });
    assert.ok(!own.isError, text(own));
    const ownText = text(own);
    assert.ok(ownText.includes(deliveredId), "delivered relay is listed");
    assert.ok(ownText.includes(pendingId), "pending relay is listed");
    assert.match(ownText, new RegExp(`${deliveredId}[^\\n]*delivered`));
    assert.match(ownText, new RegExp(`${pendingId}[^\\n]*pending`));
    assert.ok(ownText.includes(deliveredBody));
    assert.ok(ownText.includes(pendingBody));

    // After the restart the poll surfaces the still-pending relay exactly once.
    f.supervisor.tick();
    const noticesAfter = notices(f.supervisor);
    assert.ok(noticesAfter.some((entry) => String(entry.message.content).includes(pendingId)));
    await f.supervisor.fire("tool_call", {
      toolName: "write",
      toolCallId: "tc-after-restart",
      input: { path: "agent://Target", content: pendingBody },
    });
    await f.supervisor.fire("tool_result", {
      toolName: "write",
      toolCallId: "tc-after-restart",
      input: { path: "agent://Target", content: pendingBody },
      content: [{ type: "text", text: "sent" }],
      isError: false,
    });
    assert.equal(registry(f).requests.find((entry) => entry.id === pendingId)?.state, "delivered");
    f.supervisor.tick();
    assert.equal(
      notices(f.supervisor).filter((entry) => String(entry.message.content).includes(pendingId)).length,
      1,
      "the restarted relay is delivered at most once",
    );
  });

  test("a relay write to a stopped target is not stop delivery evidence; the exact stop write records it", async () => {
    const f = await managed();
    const body = "Deliver this relay body, not a stop instruction.";
    const filed = await request(f.owner, { request_kind: "relay", target: TARGET, body });
    assert.ok(!filed.isError, text(filed));
    const requestId = String(details(filed).request?.id);

    f.supervisor.tick();
    assert.equal(notices(f.supervisor).length, 1, "the relay was surfaced before the stop");

    const stopped = await f.supervisor.callTool("subagent_handover", {
      action: "stop",
      implementation: TARGET,
      reason: "stop the relay target",
    });
    assert.ok(!stopped.isError, text(stopped));
    const instruction = details(stopped).instruction as { tool: string; path: string; content: string };
    assert.equal(instruction.path, "agent://Target");

    // The supervisor sends the already-surfaced relay to the same owner while
    // the durable stop exists. That body is not the stop instruction.
    const relayWrite = writeOf("agent://Target", body);
    await f.supervisor.fire("tool_call", { ...relayWrite, toolCallId: "tc-relay-to-stopped" });
    assert.equal(
      registry(f, TARGET).execution.shutdown,
      null,
      "a relay body is never claimed as the stop delivery",
    );
    await f.supervisor.fire("tool_result", {
      ...relayWrite,
      toolCallId: "tc-relay-to-stopped",
      content: [{ type: "text", text: "sent" }],
      isError: false,
    });
    assert.equal(registry(f).requests.find((entry) => entry.id === requestId)?.state, "delivered");

    // The exact stop instruction records the one real stop delivery.
    const stopWrite = { toolName: "write", input: { path: instruction.path, content: instruction.content } };
    await f.supervisor.fire("tool_call", { ...stopWrite, toolCallId: "tc-real-stop" });
    const sending = registry(f, TARGET).execution.shutdown;
    assert.equal(sending?.state, "sending", "the exact stop write crosses its durable boundary");
    assert.equal(sending?.targetSessionFile, f.targetOwner.sessionFile);
    await f.supervisor.fire("tool_result", {
      ...stopWrite,
      toolCallId: "tc-real-stop",
      content: [{ type: "text", text: "sent" }],
      isError: false,
    });
    assert.equal(registry(f, TARGET).execution.shutdown?.state, "delivered");
  });

  test("the target implementation's owner status lists a relay addressed to it", async () => {
    const f = await managed();
    const body = "This relay belongs to the target implementation's status view.";
    const filed = await request(f.owner, { request_kind: "relay", target: TARGET, body });
    assert.ok(!filed.isError, text(filed));
    const requestId = String(details(filed).request?.id);

    const targetStatus = await f.targetOwner.callTool("subagent_handover", {
      action: "status",
      implementation: TARGET,
    });
    assert.ok(!targetStatus.isError, text(targetStatus));
    const targetText = text(targetStatus);
    assert.ok(targetText.includes(requestId), "the target owner sees the relay addressed to it");
    assert.match(targetText, new RegExp(`${requestId} relay ${IMPL} -> ${TARGET}: pending`));
    assert.ok(targetText.includes(body));
    const listed = (details(targetStatus).requests as Array<{ id: string; state: string }>).find(
      (entry) => entry.id === requestId,
    );
    assert.equal(listed?.state, "pending");
  });

  test("a relay to a stopped target is deferred, then delivered once after the target restarts", async () => {
    const f = await managed();
    requestStop({
      coordinationDir: f.h.coordinationDir,
      implementationId: TARGET,
      supervisorSessionId: f.supervisor.sessionId,
      supervisorSessionFile: f.supervisor.sessionFile,
      isSubagentProcess: false,
      reason: "stop the target between slices",
    });
    const body = "Resume the target slice after its restart.";
    const filed = await request(f.owner, { request_kind: "relay", target: TARGET, body });
    assert.ok(!filed.isError, text(filed));
    const requestId = String(details(filed).request?.id);

    f.supervisor.tick();
    const deferred = notices(f.supervisor).filter((entry) => String(entry.message.content).includes(requestId));
    assert.equal(deferred.length, 1, "the stopped target's relay is still visible");
    assert.match(String(deferred[0]?.message.content), /stopped/i);
    assert.doesNotMatch(String(deferred[0]?.message.content), /Send this exact message once with/);

    f.supervisor.tick();
    assert.equal(
      notices(f.supervisor).filter((entry) => String(entry.message.content).includes(requestId)).length,
      1,
      "a deferred relay is not repeated while the target is unavailable",
    );

    // Restart the target against a renewed mandate recorded after its stop.
    const baseline = setMandateBaseline({
      coordinationDir: f.h.coordinationDir,
      implementationId: TARGET,
      supervisorSessionId: f.supervisor.sessionId,
      supervisorSessionFile: f.supervisor.sessionFile,
      packet: packet("target-restart"),
    }).baseline;
    const restarted = await f.supervisor.callTool("subagent_handover", {
      action: "restart",
      implementation: TARGET,
      expected_mandate_revision: baseline.revision,
      expected_mandate_digest: baseline.digest,
      reason: "restart the target after the supervisor renewed its mandate",
    });
    assert.ok(!restarted.isError, text(restarted));
    assert.equal(registry(f, TARGET).execution.state, "running");

    f.supervisor.tick();
    const resumed = notices(f.supervisor).filter((entry) => String(entry.message.content).includes(requestId));
    assert.equal(resumed.length, 2, "the deferred relay resurfaces once the target can receive it");
    assert.ok(String(resumed[1]?.message.content).includes("Send this exact message once with `write agent://Target`"));
    assert.ok(String(resumed[1]?.message.content).includes(body));

    const write = writeOf("agent://Target", body);
    await f.supervisor.fire("tool_call", { ...write, toolCallId: "tc-after-target-restart" });
    await f.supervisor.fire("tool_result", {
      ...write,
      toolCallId: "tc-after-target-restart",
      content: [{ type: "text", text: "sent" }],
      isError: false,
    });
    const recorded = registry(f).requests.find((entry) => entry.id === requestId);
    assert.equal(recorded?.state, "delivered");
    assert.equal(recorded?.delivery?.state, "delivered");
    assert.equal(recorded?.delivery?.targetPath, "agent://Target");

    f.supervisor.tick();
    assert.equal(
      notices(f.supervisor).filter((entry) => String(entry.message.content).includes(requestId)).length,
      2,
      "the resumed relay is delivered at most once",
    );
  });
});

describe("owner requests: declines", () => {
  test("declined requests are recorded and never re-surfaced, for either kind", async () => {
    const f = await managed();
    const sliceReady = await request(f.owner, { request_kind: "slice-ready", issue: "owner/repo#35" });
    const relay = await request(f.owner, { request_kind: "relay", target: TARGET, body: "Relay body" });
    assert.ok(!sliceReady.isError, text(sliceReady));
    assert.ok(!relay.isError, text(relay));
    const sliceReadyId = String(details(sliceReady).request?.id);
    const relayId = String(details(relay).request?.id);

    const declinedSliceReady = await f.supervisor.callTool("subagent_handover", {
      action: "request",
      implementation: IMPL,
      request_id: sliceReadyId,
      outcome: "declined",
      reason: "the Blueprint is not approved",
    });
    assert.ok(!declinedSliceReady.isError, text(declinedSliceReady));
    const declinedRelay = await f.supervisor.callTool("subagent_handover", {
      action: "request",
      implementation: IMPL,
      request_id: relayId,
      outcome: "declined",
      reason: "no capacity for this relay",
    });
    assert.ok(!declinedRelay.isError, text(declinedRelay));

    const state = registry(f);
    const byId = new Map(state.requests.map((entry) => [entry.id, entry]));
    assert.equal(byId.get(sliceReadyId)?.state, "declined");
    assert.equal(byId.get(sliceReadyId)?.declineReason, "the Blueprint is not approved");
    assert.equal(byId.get(relayId)?.state, "declined");
    assert.equal(byId.get(relayId)?.declineReason, "no capacity for this relay");

    f.supervisor.tick();
    await f.supervisor.fire("session_start", {});
    f.supervisor.tick();
    assert.equal(notices(f.supervisor).length, 0, "declined requests never surface, including after a reload");
  });
});
