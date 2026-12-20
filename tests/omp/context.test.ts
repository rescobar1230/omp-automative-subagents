import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { getSubagentActivityFile, readSubagentActivityFile, type ActivityReadResult } from "../../src/core/activity.ts";
import { requestStop } from "../../src/core/coordination.ts";
import {
  CONTEXT_USAGE_FRESH_FOR_MS,
  MAX_CONTEXT_ALERT_LENGTH,
  getSubagentContextStateFile,
  readContextAlertState,
} from "../../src/core/context-policy.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";

function usage(tokens: number | null, contextWindow = 200_000) {
  return { tokens, contextWindow, percent: tokens == null ? null : (tokens / contextWindow) * 100 };
}

/** The child's telemetry file at the invariant 7 path, read through core. */
function childTelemetry(child: FakeSession): ActivityReadResult {
  return readSubagentActivityFile(getSubagentActivityFile(dirname(child.sessionFile), child.agentId), child.agentId);
}

function activityOf(child: FakeSession) {
  const read = childTelemetry(child);
  assert.ok(read.ok, `telemetry for ${child.agentId} is readable: ${JSON.stringify(read)}`);
  return read.activity;
}

describe("child context sampling (ctxmon 135–201)", () => {
  let h: Harness;
  let main: FakeSession;
  before(async () => {
    h = await createHarness();
    main = await h.addSession({ id: "cs", kind: "main" });
  });
  after(() => h.dispose());

  test("samples at session start and turn end into the parent's artifacts dir", async () => {
    const child = await h.addSession({ id: "cs.A", kind: "sub", parent: main, agentName: "mp-worker" });
    let activity = activityOf(child);
    assert.equal(activity.latestEvent, "session_start");
    assert.equal(activity.contextUsage, undefined, "no usage before the first model response");

    child.setContextUsage(usage(160_000));
    await child.fire("turn_end", {});
    activity = activityOf(child);
    assert.equal(activity.latestEvent, "turn_end");
    assert.equal(activity.contextUsage?.tokens, 160_000);
    assert.equal(activity.contextUsage?.contextWindow, 200_000);
    assert.equal(activity.contextUsage?.percent, 80);

    child.setContextUsage(usage(null));
    await child.fire("turn_end", {});
    activity = activityOf(child);
    assert.equal(activity.contextUsage?.tokens, null, "an unknown estimate stays unknown, never zero");
    assert.equal(activity.contextUsage?.percent, null);
  });

  test("a child started with usage records it at session start", async () => {
    const parent = await h.addSession({ id: "cs2", kind: "main" });
    // getContextUsage is consulted at session_start; the harness default is undefined.
    const child = await h.addSession({ id: "cs2.B", kind: "sub", parent });
    child.setContextUsage(usage(20_000));
    await child.fire("session_start", {});
    assert.equal(activityOf(child).contextUsage?.tokens, 20_000);
  });

  test("an empty sample clears the previous reading", async () => {
    const child = await h.addSession({ id: "cs.C", kind: "sub", parent: main });
    child.setContextUsage(usage(190_000));
    await child.fire("turn_end", {});
    assert.equal(activityOf(child).contextUsage?.tokens, 190_000);
    child.setContextUsage(undefined);
    await child.fire("turn_end", {});
    assert.equal(activityOf(child).contextUsage, undefined);
  });

  test("agent_end records waiting; session_shutdown quit records done", async () => {
    const child = await h.addSession({ id: "cs.D", kind: "sub", parent: main });
    await child.fire("agent_end", {});
    assert.equal(activityOf(child).phase, "waiting");
    assert.equal(activityOf(child).latestEvent, "agent_end");
    await child.fire("session_shutdown", { reason: "quit" } as object);
    assert.equal(activityOf(child).phase, "done");
    assert.equal(activityOf(child).latestEvent, "session_shutdown");
  });

  test("a non-final session_shutdown keeps the last snapshot and stops writing", async () => {
    const child = await h.addSession({ id: "cs.E", kind: "sub", parent: main });
    child.setContextUsage(usage(10_000));
    await child.fire("turn_end", {});
    await child.fire("session_shutdown", { reason: "reload" } as object);
    child.setContextUsage(usage(50_000));
    await child.fire("turn_end", {});
    const activity = activityOf(child);
    assert.equal(activity.latestEvent, "turn_end");
    assert.equal(activity.contextUsage?.tokens, 10_000);
  });

  test("a main session writes no telemetry", async () => {
    const solo = await h.addSession({ id: "solo", kind: "main" });
    solo.setContextUsage(usage(190_000));
    await solo.fire("turn_end", {});
    assert.deepEqual(childTelemetry(solo), { ok: false, reason: "missing" });
  });

  test("a worker-thread child writes through its own module instance (S3, S6)", async () => {
    const child = await h.addSession({ id: "cs.W", kind: "sub", parent: main, instance: 2 });
    child.setContextUsage(usage(42_000));
    await child.fire("turn_end", {});
    assert.equal(activityOf(child).contextUsage?.tokens, 42_000);
  });
});

describe("subagent tool activity (story 2, 5)", () => {
  let h: Harness;
  let main: FakeSession;
  before(async () => {
    h = await createHarness();
    main = await h.addSession({ id: "tools-main", kind: "main" });
  });
  after(() => h.dispose());

  test("an allowed tool call shows as in flight in a subagent's activity file", async () => {
    const child = await h.addSession({ id: "tools-main.Worker", kind: "sub", parent: main, agentName: "mp-worker" });
    const result = await child.fire("tool_call", {
      toolName: "bash",
      toolCallId: "call-start",
      input: { command: "true" },
    });
    assert.equal(result, undefined, "a normal tool call is not blocked");
    const activity = activityOf(child);
    assert.equal(activity.latestEvent, "tool_execution_start");
    assert.equal(activity.toolActive, true);
    assert.equal(activity.toolName, "bash");
    assert.equal(activity.toolCallId, "call-start");
    assert.equal(typeof activity.toolStartedAt, "number");
    assert.equal(activity.activeScope, "tool");
  });

  test("a tool result ends the in-flight tool and refreshes the active scope", async () => {
    const child = await h.addSession({ id: "tools-main.End", kind: "sub", parent: main, agentName: "mp-worker" });
    await child.fire("tool_call", { toolName: "bash", toolCallId: "call-end", input: { command: "true" } });
    await child.fire("tool_result", {
      toolName: "bash",
      toolCallId: "call-end",
      input: {},
      content: [],
      isError: false,
    });
    const activity = activityOf(child);
    assert.equal(activity.latestEvent, "tool_execution_end");
    assert.equal(activity.toolActive, false);
    assert.equal(typeof activity.toolEndedAt, "number");
    assert.ok((activity.toolEndedAt ?? 0) >= (activity.toolStartedAt ?? 0));
    assert.notEqual(activity.activeScope, "tool");
  });

  test("a tool result for another call leaves the activity file unchanged", async () => {
    const child = await h.addSession({ id: "tools-main.Other", kind: "sub", parent: main, agentName: "mp-worker" });
    await child.fire("tool_call", { toolName: "bash", toolCallId: "call-live", input: { command: "true" } });
    const before = activityOf(child);
    assert.equal(before.toolActive, true, "the call is in flight before its result");
    assert.equal(before.toolCallId, "call-live");
    await child.fire("tool_result", {
      toolName: "bash",
      toolCallId: "call-stale",
      input: {},
      content: [],
      isError: false,
    });
    assert.deepEqual(activityOf(child), before);
  });

  test("a fence-blocked tool call leaves the activity file unchanged (story 2)", async () => {
    const h2 = await createHarness();
    try {
      const supervisor = await h2.addSession({ id: "fenced-main", kind: "main" });
      const reserved = await supervisor.callTool("subagent_handover", {
        action: "establish",
        implementation: "impl-fenced",
        agent: "mp-orchestrator",
        task: "own the implementation",
      });
      assert.equal(reserved.details?.status, "reserved");
      assert.equal(await supervisor.fire("before_subagent_spawn", { agent: "mp-orchestrator" }), undefined);
      const owner = await h2.addSession({ id: "FencedOwner", kind: "sub", parent: supervisor, agentName: "mp-orchestrator" });
      assert.equal(
        await owner.fire("tool_call", { toolName: "read", toolCallId: "allowed-read", input: { path: "notes.md" } }),
        undefined,
        "an active owner's read is allowed",
      );
      assert.equal(activityOf(owner).latestEvent, "tool_execution_start");
      requestStop({
        coordinationDir: h2.coordinationDir,
        implementationId: "impl-fenced",
        supervisorSessionId: supervisor.sessionId,
        supervisorSessionFile: supervisor.sessionFile,
        isSubagentProcess: false,
        reason: "operator stop",
      });
      const before = activityOf(owner);
      const result = await owner.fire("tool_call", {
        toolName: "write",
        toolCallId: "blocked-write",
        input: { path: "notes.md", content: "x" },
      });
      assert.equal(result?.block, true);
      assert.deepEqual(activityOf(owner), before);
    } finally {
      h2.dispose();
    }
  });

  test("a tool call records activity only in a subagent, never in its main session", async () => {
    const solo = await h.addSession({ id: "tools-solo", kind: "main" });
    const child = await h.addSession({ id: "tools-solo.Worker", kind: "sub", parent: solo, agentName: "mp-worker" });
    await solo.fire("tool_call", {
      toolName: "write",
      toolCallId: "main-call",
      input: { path: "notes.md", content: "x" },
    });
    assert.deepEqual(childTelemetry(solo), { ok: false, reason: "missing" });
    await child.fire("tool_call", { toolName: "bash", toolCallId: "child-call", input: { command: "true" } });
    const childActivity = activityOf(child);
    assert.equal(childActivity.latestEvent, "tool_execution_start");
    assert.equal(childActivity.toolCallId, "child-call");
  });
});

const NOW_OFFSET_STALE = CONTEXT_USAGE_FRESH_FOR_MS + 60_000;

interface Family {
  parent: FakeSession;
  child: FakeSession;
}

describe("parent context supervision (ctxmon 626–1012)", () => {
  let h: Harness;
  let seq = 0;
  before(async () => {
    h = await createHarness();
  });
  after(() => h.dispose());

  /** A parent watching one started child; `name` becomes the child's display name. */
  async function family(agentName: string | undefined, name = "worker", instance: 1 | 2 = 1): Promise<Family> {
    seq += 1;
    const parent = await h.addSession({ id: `P${seq}`, kind: "main" });
    const child = await h.addSession({ id: `P${seq}.${name}`, kind: "sub", parent, agentName, instance });
    h.emitLifecycle(child, "started");
    await setImmediate();
    return { parent, child };
  }

  /** The child completes a turn at `tokens`, then the parent's poll runs. */
  async function turn({ parent, child }: Family, tokens: number | null, contextWindow = 200_000) {
    child.setContextUsage(usage(tokens, contextWindow));
    await child.fire("turn_end", {});
    parent.tick();
  }

  /** Write the child's telemetry directly through core, for readings a live child can't produce. */
  function writeTelemetry({ child }: Family, contextUsage: Record<string, unknown>) {
    const file = getSubagentActivityFile(dirname(child.sessionFile), child.agentId);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({
      version: 1,
      runningChildId: child.agentId,
      createdAt: 1,
      updatedAt: 2,
      sequence: 3,
      latestEvent: "turn_end",
      phase: "active",
      agentActive: true,
      turnActive: false,
      providerActive: false,
      toolActive: false,
      contextUsage,
    })}\n`);
  }

  function levels(session: FakeSession) {
    return session.sent.map((entry) => (entry.message.details as { level: string }).level);
  }

  test("uses absolute 256k/512k thresholds for the seven specialist roles, not display names", async () => {
    for (const agent of ["scout", "researcher", "designer", "worker", "debugger", "standards-reviewer", "spec-reviewer"]) {
      const f = await family(`mp-${agent}`, "assigned-task");
      await turn(f, 255_999, 1_000_000);
      assert.deepEqual(levels(f.parent), [], agent);
      await turn(f, 256_000, 1_000_000);
      assert.deepEqual(levels(f.parent), ["warning"], agent);
      await turn(f, 300_000, 1_000_000);
      await turn(f, 511_999, 1_000_000);
      assert.deepEqual(levels(f.parent), ["warning"], `${agent}: deduped below urgent`);
      await turn(f, 512_000, 1_000_000);
      assert.deepEqual(levels(f.parent), ["warning", "urgent"], agent);
      await turn(f, 600_000, 1_000_000);
      assert.equal(f.parent.sent.length, 2, agent);
      await turn(f, 200_000, 1_000_000);
      await turn(f, 256_000, 1_000_000);
      assert.deepEqual(levels(f.parent), ["warning", "urgent", "warning"], `${agent}: rearm after a confirmed drop`);
    }
  });

  test("keeps 75%/90% for orchestrators, unknown roles and misleading display names", async () => {
    for (const agent of ["mp-orchestrator", "custom-agent", undefined]) {
      const f = await family(agent, "worker");
      await turn(f, 150_000);
      await turn(f, 180_000);
      assert.deepEqual(levels(f.parent), ["warning", "urgent"], String(agent));
    }
    const specialist = await family("mp-worker");
    await turn(specialist, 180_000);
    assert.equal(specialist.parent.sent.length, 0, "a specialist at 180k is below warning even at 90%");
  });

  test("persisted percentage alerts do not suppress the specialist token policy", async () => {
    const f = await family("custom-agent");
    await turn(f, 180_000);
    assert.deepEqual(levels(f.parent), ["urgent"]);
    // Same child id, now running as a specialist.
    const respawned = await h.addSession({ id: f.child.agentId, kind: "sub", parent: f.parent, agentName: "mp-worker" });
    h.emitLifecycle(respawned, "started");
    await setImmediate();
    await turn({ parent: f.parent, child: respawned }, 256_000);
    assert.deepEqual(levels(f.parent), ["urgent", "warning"], "old percentage state must not suppress the token warning");
  });

  test("preserves specialist dedup across a parent reload, unknown/stale readings and the hysteresis band", async () => {
    const f = await family("mp-worker");
    await turn(f, 512_000, 1_000_000);
    assert.deepEqual(levels(f.parent), ["urgent"], "a jump skips warning");

    await f.parent.fire("session_start", {});
    h.emitLifecycle(f.child, "started");
    await setImmediate();
    await turn(f, null, 1_000_000);
    writeTelemetry(f, { tokens: 900_000, contextWindow: 1_000_000, percent: 90, observedAt: Date.now() - NOW_OFFSET_STALE, modelId: "unknown" });
    f.parent.tick();
    await turn(f, 240_000, 1_000_000);
    await turn(f, 512_000, 1_000_000);
    assert.equal(f.parent.sent.length, 1, "unknown, stale and in-band readings do not rearm the persisted urgent");
  });

  test("alerts the parent as an aside that triggers a turn, without flooding", async () => {
    const f = await family(undefined, "worker");
    await turn(f, 156_000);
    assert.equal(f.parent.sent.length, 1);
    const [{ message, options }] = f.parent.sent;
    assert.equal(message.customType, "subagent_context_warning");
    assert.deepEqual(options, { deliverAs: "aside", triggerTurn: true });
    assert.match(message.content, /worker/);
    assert.match(message.content, /78%/);
    assert.ok(message.content.length <= MAX_CONTEXT_ALERT_LENGTH);

    f.parent.tick();
    f.parent.tick();
    assert.equal(f.parent.sent.length, 1, "repeated polls must not re-alert");
  });

  test("survives a parent reload by restoring dedup state from disk", async () => {
    const f = await family(undefined);
    await turn(f, 156_000);
    assert.equal(f.parent.sent.length, 1);
    await f.parent.fire("session_start", {});
    h.emitLifecycle(f.child, "started");
    await setImmediate();
    await turn(f, 158_000);
    assert.equal(f.parent.sent.length, 1, "dedup state must survive a reload");
  });

  test("escalates, rearms and re-alerts across polls", async () => {
    const f = await family(undefined);
    await turn(f, 156_000);
    await turn(f, 184_000);
    assert.equal(f.parent.sent.length, 2);
    assert.match(f.parent.sent[1].message.content, /Continuity decision required/);
    await turn(f, 120_000);
    assert.equal(f.parent.sent.length, 2);
    await turn(f, 154_000);
    assert.equal(f.parent.sent.length, 3);
    assert.match(f.parent.sent[2].message.content, /77%/);
  });

  test("suppresses stale and unknown readings without re-arming", async () => {
    const f = await family(undefined);
    await turn(f, 190_000);
    assert.equal(f.parent.sent.length, 1);
    await turn(f, null);
    assert.equal(f.parent.sent.length, 1, "unknown readings must not alert");
    writeTelemetry(f, { tokens: 190_000, contextWindow: 200_000, percent: 95, observedAt: Date.now() - NOW_OFFSET_STALE, modelId: "unknown" });
    f.parent.tick();
    assert.equal(f.parent.sent.length, 1, "stale readings must not alert");
    await turn(f, 156_000);
    assert.equal(f.parent.sent.length, 1, "stale/unknown readings must not re-arm the urgent level");
  });

  test("an unreadable snapshot neither alerts nor resets dedup", async () => {
    const f = await family(undefined);
    await turn(f, 156_000);
    writeFileSync(getSubagentActivityFile(dirname(f.child.sessionFile), f.child.agentId), "{not json");
    f.parent.tick();
    await turn(f, 160_000);
    assert.equal(f.parent.sent.length, 1);
  });

  test("does not alert on a corrupt stored percentage (low tokens, high raw percent)", async () => {
    const f = await family(undefined);
    writeTelemetry(f, { tokens: 20_000, contextWindow: 200_000, percent: 95, observedAt: Date.now(), modelId: "openai/sol" });
    f.parent.tick();
    assert.equal(f.parent.sent.length, 0, "the normalized 10% must not alert");
  });

  test("treats an explicit empty child sample as no reading", async () => {
    const f = await family(undefined);
    f.child.setContextUsage(usage(190_000));
    await f.child.fire("turn_end", {});
    f.child.setContextUsage(undefined);
    await f.child.fire("turn_end", {});
    f.parent.tick();
    assert.equal(f.parent.sent.length, 0);
  });

  test("retries an alert whose delivery threw, then delivers exactly once", async () => {
    const f = await family(undefined);
    const deliver = f.parent.pi.sendMessage;
    let attempts = 0;
    f.parent.pi.sendMessage = (message, options) => {
      attempts += 1;
      if (attempts === 1) throw new Error("parent busy");
      deliver(message, options);
    };
    await turn(f, 156_000);
    assert.equal(attempts, 1);
    assert.equal(f.parent.sent.length, 0);
    const stateFile = getSubagentContextStateFile(f.parent.sessionFile.replace(/\.jsonl$/, ""), f.child.agentId);
    assert.equal(readContextAlertState(stateFile, f.child.agentId), null, "a failed delivery must not commit dedup state");
    f.parent.tick();
    assert.equal(f.parent.sent.length, 1);
    assert.equal(f.parent.sent[0].message.customType, "subagent_context_warning");
    f.parent.tick();
    assert.equal(f.parent.sent.length, 1, "the retried alert is not repeated");
  });

  test("reads a worker-thread child's telemetry from the main-thread parent (S6)", async () => {
    const f = await family(undefined, "worker", 2);
    await turn(f, 156_000);
    assert.deepEqual(levels(f.parent), ["warning"]);
  });

  test("warns the immediate parent only", async () => {
    const f = await family("mp-orchestrator", "owner");
    const grandchild = await h.addSession({ id: `${f.child.agentId}.W`, kind: "sub", parent: f.child });
    h.emitLifecycle(grandchild, "started");
    await setImmediate();
    grandchild.setContextUsage(usage(190_000));
    await grandchild.fire("turn_end", {});
    f.parent.tick();
    f.child.tick();
    assert.equal(f.parent.sent.length, 0);
    assert.deepEqual(levels(f.child), ["urgent"]);
  });

  test("stops watching a child once its lifecycle ends", async () => {
    const f = await family(undefined);
    h.emitLifecycle(f.child, "completed");
    await setImmediate();
    await turn(f, 190_000);
    assert.equal(f.parent.sent.length, 0);
  });
});
