/**
 * Coexistence (#38 AC2): several Manager and Foreman implementations of one
 * Blueprint run registered together, each owner's tool calls resolving to its
 * own implementation and fence.
 *
 * Seam (spec #33 Seam 1, confirmed by the user): the fake omp host. Owners are
 * established and started through the public surface — `subagent_handover`
 * action=establish, the supervisor's spawn hook, and the child's session — and
 * every assertion runs through owner or supervisor tool calls, the fence, or a
 * lifecycle event. Registry state is read through `subagent_handover status`,
 * never from internal helpers or file layout.
 */
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, test } from "node:test";

import type { MandateBaseline } from "../../src/core/coordination.ts";
import type { BlockResult, ToolCallEvent, ToolResult } from "../../src/omp/host.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";

const RUN = "blueprint-x";
const PLAN = `${RUN}-plan`;
const MANAGER = `${RUN}-s1-manager`;
const FOREMAN_1 = `${RUN}-s1-u01`;
const FOREMAN_2 = `${RUN}-s1-u02`;
const AGENTS: Record<string, string> = {
  [PLAN]: "mp-manager",
  [MANAGER]: "mp-manager",
  [FOREMAN_1]: "mp-orchestrator",
  [FOREMAN_2]: "mp-orchestrator",
};

/** A complete, conflict-free scope packet (shape from the mandate tests). */
const MANDATE = {
  brief_ref: "brief.md#approved-scope",
  frontier_ref: "frontier/ticket-38",
  frontier_contract_ids: ["contract-38"],
  contracts: [{ id: "contract-38", revision: "r1" }],
  decisions: ["resolve-own-implementation"],
  unresolved_choices: [],
  integrated: [],
  candidates: [],
  worker_assignments: [],
  next_actions: ["complete the approved frontier"],
  exclusions: ["no push or main merge"],
};

/** The `status` fields these tests observe. */
interface StatusView {
  implementationId: string;
  owner: { generation: number; status: string; sessionFile: string } | null;
  execution: { state: string };
  workerCount: number;
  workers: Array<{ workerId: string }>;
  continuation: { mandate: { reconciliation: { baselineRevision: number } | null } };
}

function text(result: ToolResult): string {
  return result.content[0]?.text ?? "";
}

function handover(session: FakeSession, params: Record<string, unknown>): Promise<ToolResult> {
  return session.callTool("subagent_handover", params);
}

/** The supervisor's view of one implementation, as `status` reports it. */
async function statusOf(supervisor: FakeSession, implementation: string): Promise<StatusView> {
  const result = await handover(supervisor, { action: "status", implementation });
  assert.equal(result.details?.status, "ok", text(result));
  return result.details as unknown as StatusView;
}

interface Run {
  h: Harness;
  supervisor: FakeSession;
  owners: Record<string, FakeSession>;
  baselines: Record<string, MandateBaseline>;
}

/** Establish, spawn and mandate four implementations of one run. */
async function coexist(): Promise<Run> {
  const h = await createHarness();
  const supervisor = await h.addSession({ id: "main", kind: "main" });
  for (const [implementation, agent] of Object.entries(AGENTS)) {
    const established = await handover(supervisor, {
      action: "establish",
      implementation,
      agent,
      task: `own ${implementation}`,
    });
    assert.equal(established.details?.status, "reserved", text(established));
  }
  const owners: Record<string, FakeSession> = {};
  const ids: Record<string, string> = {
    [PLAN]: "PlanManager",
    [MANAGER]: "SliceManager",
    [FOREMAN_1]: "Foreman1",
    [FOREMAN_2]: "Foreman2",
  };
  for (const [implementation, agent] of Object.entries(AGENTS)) {
    assert.equal(await supervisor.fire("before_subagent_spawn", { agent }), undefined, "establish never blocks a spawn");
    const owner = await h.addSession({ id: ids[implementation], kind: "sub", parent: supervisor, agentName: agent });
    const state = await statusOf(supervisor, implementation);
    assert.equal(state.owner?.sessionFile, owner.sessionFile, `${owner.agentId} owns ${implementation}`);
    owners[implementation] = owner;
  }
  const baselines: Record<string, MandateBaseline> = {};
  for (const implementation of Object.keys(AGENTS)) {
    const recorded = await handover(supervisor, { action: "mandate", implementation, mandate: MANDATE });
    assert.equal(recorded.details?.status, "mandate-recorded", text(recorded));
    const baseline = recorded.details?.baseline as MandateBaseline | undefined;
    assert.ok(baseline, `${implementation} has a baseline`);
    baselines[implementation] = baseline;
  }
  return { h, supervisor, owners, baselines };
}

function dispatch(owner: FakeSession, input: Record<string, unknown> = {}): Promise<BlockResult | void> {
  const event: ToolCallEvent = {
    toolName: "task",
    toolCallId: `tc-${owner.agentId}`,
    input: { agent: "mp-worker", task: "bounded work", ...input },
  };
  return owner.fire("tool_call", event);
}

let run: Run;

beforeEach(async () => {
  run = await coexist();
});

afterEach(() => run.h.dispose());

describe("several implementations of one run coexist", () => {
  test("each owner's status resolves to its own implementation", async () => {
    for (const [implementation, owner] of Object.entries(run.owners)) {
      const result = await handover(owner, { action: "status", implementation });
      assert.equal(result.details?.status, "ok", text(result));
      assert.equal(result.details?.implementationId, implementation);
      assert.match(text(result), new RegExp(`^Implementation ${implementation}:`));
    }
  });

  test("an owner is refused when it addresses another implementation", async () => {
    const crossStatus = await handover(run.owners[PLAN], { action: "status", implementation: MANAGER });
    assert.equal(crossStatus.details?.code, "forbidden", text(crossStatus));

    const crossForeman = await handover(run.owners[FOREMAN_1], { action: "status", implementation: FOREMAN_2 });
    assert.equal(crossForeman.details?.code, "forbidden", text(crossForeman));

    const baseline = run.baselines[FOREMAN_2];
    const crossReconcile = await handover(run.owners[FOREMAN_1], {
      action: "reconcile",
      implementation: FOREMAN_2,
      expected_revision: baseline.revision,
      expected_digest: baseline.digest,
    });
    assert.equal(crossReconcile.details?.code, "forbidden", text(crossReconcile));
    assert.equal(
      (await statusOf(run.supervisor, FOREMAN_2)).continuation.mandate.reconciliation,
      null,
      "the other owner's registry is untouched",
    );
  });

  test("each owner's reconcile acknowledges only its own implementation", async () => {
    const baseline = run.baselines[FOREMAN_1];
    const reconciled = await handover(run.owners[FOREMAN_1], {
      action: "reconcile",
      implementation: FOREMAN_1,
      expected_revision: baseline.revision,
      expected_digest: baseline.digest,
    });
    assert.equal(reconciled.details?.status, "reconciled", text(reconciled));
    assert.equal(reconciled.details?.implementationId, FOREMAN_1);
    assert.equal(
      (await statusOf(run.supervisor, FOREMAN_1)).continuation.mandate.reconciliation?.baselineRevision,
      baseline.revision,
    );
    for (const other of [PLAN, MANAGER, FOREMAN_2]) {
      assert.equal(
        (await statusOf(run.supervisor, other)).continuation.mandate.reconciliation,
        null,
        `${other} stays unreconciled`,
      );
    }
  });

  test("reconciling one owner leaves the others fenced", async () => {
    assert.equal((await dispatch(run.owners[FOREMAN_1]))?.block, true, "unreconciled dispatch is blocked");
    assert.equal((await dispatch(run.owners[FOREMAN_2]))?.block, true);

    const baseline = run.baselines[FOREMAN_1];
    const reconciled = await handover(run.owners[FOREMAN_1], {
      action: "reconcile",
      implementation: FOREMAN_1,
      expected_revision: baseline.revision,
      expected_digest: baseline.digest,
    });
    assert.equal(reconciled.details?.status, "reconciled", text(reconciled));

    assert.equal(await dispatch(run.owners[FOREMAN_1]), undefined, "the reconciled owner may dispatch");
    const stillFenced = await dispatch(run.owners[FOREMAN_2]);
    assert.equal(stillFenced?.block, true, "the other owner stays fenced");
  });

  test("stopping one implementation fences only its owner", async () => {
    for (const implementation of [FOREMAN_1, FOREMAN_2]) {
      const baseline = run.baselines[implementation];
      const reconciled = await handover(run.owners[implementation], {
        action: "reconcile",
        implementation,
        expected_revision: baseline.revision,
        expected_digest: baseline.digest,
      });
      assert.equal(reconciled.details?.status, "reconciled", text(reconciled));
    }
    assert.equal(await dispatch(run.owners[FOREMAN_2]), undefined, "both owners may dispatch before the stop");

    const stopped = await handover(run.supervisor, {
      action: "stop",
      implementation: FOREMAN_1,
      reason: "operator stop of one Foreman",
    });
    assert.equal(stopped.details?.status, "stop-requested", text(stopped));

    assert.equal((await statusOf(run.supervisor, FOREMAN_1)).execution.state, "stopped");
    assert.equal((await statusOf(run.supervisor, FOREMAN_2)).execution.state, "running");
    assert.equal((await dispatch(run.owners[FOREMAN_1]))?.block, true, "the stopped owner is fenced");
    assert.equal(await dispatch(run.owners[FOREMAN_2]), undefined, "the sibling owner keeps dispatching");
  });

  test("a worker lifecycle registers in its own owner's implementation only", async () => {
    const worker = await run.h.addSession({
      id: `${run.owners[FOREMAN_1].agentId}.W1`,
      kind: "sub",
      parent: run.owners[FOREMAN_1],
      agentName: "mp-worker",
    });
    run.h.emitLifecycle(worker, "started");
    await setImmediate();

    const own = await handover(run.owners[FOREMAN_1], { action: "status", implementation: FOREMAN_1 });
    assert.equal(own.details?.workerCount, 1);
    assert.equal((own.details?.workers as Array<{ workerId: string }>)[0]?.workerId, worker.agentId);

    const sibling = await handover(run.owners[FOREMAN_2], { action: "status", implementation: FOREMAN_2 });
    assert.equal(sibling.details?.workerCount, 0, "the sibling Foreman's implementation stays empty");
    const plan = await handover(run.owners[PLAN], { action: "status", implementation: PLAN });
    assert.equal(plan.details?.workerCount, 0);
  });

  test("an owner's request is recorded against its own implementation", async () => {
    const filed = await handover(run.owners[FOREMAN_2], {
      action: "request",
      implementation: FOREMAN_2,
      request_kind: "slice-ready",
      issue: "#42",
    });
    assert.equal(filed.details?.status, "ok", text(filed));
    const request = filed.details?.request as { sourceImplementationId: string } | undefined;
    assert.equal(request?.sourceImplementationId, FOREMAN_2);

    const own = await handover(run.owners[FOREMAN_2], { action: "status", implementation: FOREMAN_2 });
    assert.match(text(own), /slice-ready .*#42/);
    const sibling = await handover(run.owners[FOREMAN_1], { action: "status", implementation: FOREMAN_1 });
    assert.match(text(sibling), /Requests: none/, "no other implementation carries the request");
  });
});
