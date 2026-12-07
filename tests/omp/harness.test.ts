import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";

import type { ImplementationState, OwnerLease } from "../../src/core/coordination.ts";
import { classifyCaller, type CallerState } from "../../src/omp/caller.ts";
import { ACTIONS, actions } from "../../src/omp/actions/index.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";
import type { Runtime } from "../../src/omp/extension.ts";
import { hooks, lifecycle, type LifecycleHandler } from "../../src/omp/hooks/index.ts";

function lease(session: FakeSession, overrides: Partial<OwnerLease> = {}): OwnerLease {
  return {
    sessionFile: session.sessionFile,
    sessionId: session.sessionId,
    ownerIdentity: { agentId: session.agentId, sessionFile: session.sessionFile, runtimeId: "rt-1" },
    ...overrides,
  } as OwnerLease;
}

describe("classifyCaller", () => {
  let h: Harness;
  let main: FakeSession;
  let foreignMain: FakeSession;
  let owner: FakeSession;
  let fresh: FakeSession;
  let worker: FakeSession;

  before(async () => {
    h = await createHarness();
    main = await h.addSession({ id: "main", kind: "main" });
    foreignMain = await h.addSession({ id: "other-main", kind: "main" });
    owner = await h.addSession({ id: "Owner", kind: "sub", parent: main });
    fresh = await h.addSession({ id: "Owner2", kind: "sub", parent: main });
    worker = await h.addSession({ id: "Owner.Worker", kind: "sub", parent: owner });
  });
  after(() => h.dispose());

  function state(overrides: Partial<CallerState> = {}): CallerState {
    return { supervisorSessionId: main.sessionId, owner: lease(owner), handover: null, ...overrides };
  }

  function handover(phase: NonNullable<ImplementationState["handover"]>["phase"]): CallerState["handover"] {
    return { phase, fromOwner: lease(owner), toOwner: lease(fresh) } as CallerState["handover"];
  }

  test("the main session that established the registry is the supervisor", () => {
    assert.equal(classifyCaller(main.ctx, state()), "supervisor");
  });

  test("a different main session on the same coordination dir is other (§4.6)", () => {
    assert.equal(classifyCaller(foreignMain.ctx, state()), "other");
  });

  test("the session holding the owner lease is the current owner", () => {
    assert.equal(classifyCaller(owner.ctx, state()), "current-owner");
  });

  test("a matching session file with a different agent id is other", () => {
    const spoofed = lease(owner, {
      ownerIdentity: { agentId: "Someone.Else", sessionFile: owner.sessionFile, runtimeId: "rt-1" },
    });
    assert.equal(classifyCaller(owner.ctx, state({ owner: spoofed })), "other");
  });

  test("an owner lease without observed identity matches on session file alone", () => {
    const legacy = lease(owner, { ownerIdentity: undefined });
    assert.equal(classifyCaller(owner.ctx, state({ owner: legacy })), "current-owner");
  });

  test("the handover target is the fresh owner while the handover is committed", () => {
    assert.equal(classifyCaller(fresh.ctx, state({ handover: handover("committed") })), "fresh-owner");
  });

  test("the handover target is other before commit and after adoption", () => {
    assert.equal(classifyCaller(fresh.ctx, state({ handover: handover("prepared") })), "other");
    assert.equal(classifyCaller(fresh.ctx, state({ handover: handover("adopted") })), "other");
  });

  test("a worker child that sees the owner tools is other (S1)", () => {
    assert.ok(worker.toolNames().includes("subagent_ready"));
    assert.equal(classifyCaller(worker.ctx, state()), "other");
  });

  test("without registry state nobody is supervisor or owner", () => {
    assert.equal(classifyCaller(main.ctx, null), "other");
    assert.equal(classifyCaller(owner.ctx, null), "other");
  });
});

describe("fake host harness", () => {
  let h: Harness;
  before(async () => {
    h = await createHarness();
  });
  after(() => h.dispose());

  test("every session registers the four extension tools", async () => {
    const main = await h.addSession({ id: "main", kind: "main" });
    assert.deepEqual(main.toolNames().sort(), [
      "subagent_adopt",
      "subagent_claim_succession",
      "subagent_handover",
      "subagent_ready",
    ]);
  });

  test("lifecycle events reach only the direct parent (S2)", async () => {
    const main = await h.addSession({ id: "m2", kind: "main" });
    const parent = await h.addSession({ id: "P", kind: "sub", parent: main });
    const child = await h.addSession({ id: "P.C", kind: "sub", parent });
    const seen: Record<string, unknown[]> = { main: [], parent: [], child: [] };
    main.onBus("task:subagent:lifecycle", (d) => seen.main!.push(d));
    parent.onBus("task:subagent:lifecycle", (d) => seen.parent!.push(d));
    child.onBus("task:subagent:lifecycle", (d) => seen.child!.push(d));

    h.emitLifecycle(child, "completed");

    assert.equal(seen.main!.length, 0);
    assert.equal(seen.child!.length, 0);
    assert.deepEqual(seen.parent, [
      {
        id: "P.C",
        agent: child.agentName,
        parentToolCallId: "call-P.C",
        detached: false,
        agentSource: "project",
        status: "completed",
        sessionFile: child.sessionFile,
        index: 0,
      },
    ]);
  });

  test("a bus emit never reaches another session (S6)", async () => {
    const a = await h.addSession({ id: "busA", kind: "main" });
    const b = await h.addSession({ id: "busB", kind: "sub", parent: a });
    const got: unknown[] = [];
    a.onBus("x", (d) => got.push(d));
    b.emit("x", 1);
    assert.deepEqual(got, []);
  });

  test("a hook block result propagates to the caller", async () => {
    const s = await h.addSession({ id: "hookS", kind: "main" });
    s.addHandler("tool_call", () => ({ block: true, reason: "fenced" }));
    const result = await s.fire("tool_call", { toolName: "edit", toolCallId: "t1", input: {} });
    assert.deepEqual(result, { block: true, reason: "fenced" });
  });

  test("tool_result reaches the extension's tool_result hooks with the session runtime", async () => {
    const seen: Array<{ id: string; dir: string }> = [];
    const capture = (event: { toolCallId: string }, _ctx: unknown, runtime: Runtime) => {
      seen.push({ id: event.toolCallId, dir: runtime.coordinationDir });
    };
    hooks.tool_result.push(capture);
    try {
      const s = await h.addSession({ id: "resultS", kind: "main" });
      await s.fire("tool_result", { toolName: "write", toolCallId: "w1", input: {}, content: [], isError: false });
    } finally {
      hooks.tool_result.splice(hooks.tool_result.indexOf(capture), 1);
    }
    assert.deepEqual(seen, [{ id: "w1", dir: h.coordinationDir }]);
  });

  test("an unknown subagent_handover action is an error naming it", async () => {
    const s = await h.addSession({ id: "toolS", kind: "main" });
    const result = await s.callTool("subagent_handover", { action: "frobnicate" });
    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /frobnicate/);
  });

  test("the removed request action is refused as an invalid parameter", async () => {
    const s = await h.addSession({ id: "requestS", kind: "main" });
    const result = await s.callTool("subagent_handover", { action: "request" });
    assert.equal(result.isError, true);
    assert.equal(result.details?.code, "invalid");
    assert.match(result.content[0]!.text, /Unknown subagent_handover action "request"/);
  });

  test("an unimplemented action reports it is not available", async (t) => {
    // Pick an action no slice has registered yet, so this holds as actions land.
    const missing = ACTIONS.find((action) => !actions[action]);
    if (!missing) return t.skip("every subagent_handover action is implemented");
    const s = await h.addSession({ id: "toolS2", kind: "main" });
    const result = await s.callTool("subagent_handover", { action: missing });
    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, new RegExp(`${missing}.*not available`));
  });

  test("captured sendMessage calls are recorded per session", async () => {
    const s = await h.addSession({ id: "msgS", kind: "main" });
    s.pi.sendMessage({ customType: "t", content: "hi" }, { deliverAs: "aside", triggerTurn: true });
    assert.deepEqual(s.sent, [
      { message: { customType: "t", content: "hi" }, options: { deliverAs: "aside", triggerTurn: true } },
    ]);
  });

  test("a session on the second module instance registers through its own module (S3)", async () => {
    const main = await h.addSession({ id: "thr", kind: "main" });
    const other = await h.addSession({ id: "thr.W", kind: "sub", parent: main, instance: 2 });
    assert.notEqual(h.moduleFor(1), h.moduleFor(2));
    assert.equal(other.instance, 2);
    assert.ok(other.toolNames().includes("subagent_handover"));
  });

  test("both module instances build their runtime on the harness coordination dir", async () => {
    const seen: string[] = [];
    const capture = (_event: unknown, _ctx: unknown, runtime: Runtime) => {
      seen.push(runtime.coordinationDir);
    };
    hooks.session_start.push(capture);
    try {
      const main = await h.addSession({ id: "dirM", kind: "main" });
      await h.addSession({ id: "dirM.W", kind: "sub", parent: main, instance: 2 });
    } finally {
      hooks.session_start.splice(hooks.session_start.indexOf(capture), 1);
    }
    // Both instances share the hooks table (only extension.ts is re-evaluated).
    assert.deepEqual(seen, [h.coordinationDir, h.coordinationDir]);
  });

  test("runtime.sendMessage delivers into the hook's own session", async () => {
    let send: Runtime["sendMessage"] | undefined;
    const capture = (_event: unknown, _ctx: unknown, runtime: Runtime) => {
      send ??= runtime.sendMessage;
    };
    hooks.session_start.push(capture);
    let s: FakeSession;
    try {
      s = await h.addSession({ id: "sendS", kind: "main" });
    } finally {
      hooks.session_start.splice(hooks.session_start.indexOf(capture), 1);
    }
    send!({ customType: "t", content: "x" }, { deliverAs: "aside", triggerTurn: true });
    assert.deepEqual(s.sent, [{ message: { customType: "t", content: "x" }, options: { deliverAs: "aside", triggerTurn: true } }]);
  });

  test("lifecycle events reach the parent's lifecycle handlers with its session ctx and runtime", async () => {
    const seen: Array<{ id: string; agentId: string; dir: string }> = [];
    const capture: LifecycleHandler = (event, ctx, runtime) => {
      seen.push({ id: event.id, agentId: ctx.agent.id, dir: runtime.coordinationDir });
    };
    lifecycle.push(capture);
    try {
      const main = await h.addSession({ id: "lcM", kind: "main" });
      const child = await h.addSession({ id: "lcM.C", kind: "sub", parent: main });
      h.emitLifecycle(child, "started");
      await setImmediate();
    } finally {
      lifecycle.splice(lifecycle.indexOf(capture), 1);
    }
    assert.deepEqual(seen, [{ id: "lcM.C", agentId: "lcM", dir: h.coordinationDir }]);
  });

  test("setContextUsage controls what ctx.getContextUsage returns", async () => {
    const s = await h.addSession({ id: "usageS", kind: "sub", parent: await h.addSession({ id: "usageM", kind: "main" }) });
    assert.equal(s.ctx.getContextUsage(), undefined);
    s.setContextUsage({ tokens: 3947, contextWindow: 1_000_000, percent: 0.39 });
    assert.deepEqual(s.ctx.getContextUsage(), { tokens: 3947, contextWindow: 1_000_000, percent: 0.39 });
  });

  test("a child's session file lives in its parent's artifacts dir, as omp lays it out", async () => {
    const main = await h.addSession({ id: "layM", kind: "main" });
    const owner = await h.addSession({ id: "layM.O", kind: "sub", parent: main });
    const worker = await h.addSession({ id: "layM.O.W", kind: "sub", parent: owner });
    assert.equal(owner.sessionFile, join(main.sessionFile.replace(/\.jsonl$/, ""), "layM.O.jsonl"));
    assert.equal(worker.sessionFile, join(owner.sessionFile.replace(/\.jsonl$/, ""), "layM.O.W.jsonl"));
    assert.ok(existsSync(worker.sessionFile));
  });
});
