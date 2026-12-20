/**
 * Liveness status block (ticket #98, Spec #93 story 10). Seam: the
 * `tests/omp/harness.ts` fake host `status` action, `implementationStatusText`,
 * and the shared duration formatter.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { getSubagentActivityFile, type SubagentActivityState } from "../../src/core/activity.ts";
import {
  establishImplementation,
  ownerFromInput,
  readImplementation,
  requestStop,
} from "../../src/core/coordination.ts";
import { CONTEXT_HANDOVER_TOKENS } from "../../src/core/context-policy.ts";
import { appendQuietGaps, DEFAULT_TOOL_BUDGETS, type QuietGapRecord } from "../../src/core/liveness.ts";
import { implementationStatusText } from "../../src/omp/actions/status.ts";
import type { ExtensionFactory, ToolResult } from "../../src/omp/host.ts";
import {
  createExtension,
  DEFAULT_AUTOMATIC_HANDOVER_AGENTS,
  type Runtime,
} from "../../src/omp/extension.ts";
import { formatDuration } from "../../src/omp/liveness.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";
import { clockedCoordinationIo, createFakeClock, type FakeClock } from "../core/helpers.ts";

const IMPL = "impl-1";
const OWNER_AGENT = "mp-orchestrator";

let h: Harness | undefined;
afterEach(() => {
  h?.dispose();
  h = undefined;
});

function text(result: ToolResult): string {
  return result.content[0]?.text ?? "";
}

async function setup(options: { livenessStuckAfterMs?: number } = {}) {
  const clock = createFakeClock();
  const factory: ExtensionFactory | undefined =
    options.livenessStuckAfterMs === undefined
      ? undefined
      : (pi) =>
          createExtension({
            coordinationDir: h!.coordinationDir,
            agentsDir: h!.agentsDir,
            now: () => clock.now(),
            livenessStuckAfterMs: options.livenessStuckAfterMs,
          })(pi);
  h = await createHarness({ now: () => clock.now(), ...(factory ? { factory } : {}) });
  const main = await h.addSession({ id: "main", kind: "main" });
  const owner = await h.addSession({ id: "Orch", kind: "sub", parent: main, agentName: OWNER_AGENT });
  return { h, main, owner, clock };
}

function establish(harness: Harness, supervisor: FakeSession, owner: FakeSession, clock: FakeClock): void {
  const io = clockedCoordinationIo(clock);
  establishImplementation({
    coordinationDir: harness.coordinationDir,
    implementationId: IMPL,
    supervisorSessionId: supervisor.sessionId,
    supervisorSessionFile: supervisor.sessionFile,
    owner: ownerFromInput(
      {
        generation: 1,
        name: owner.agentName,
        agent: OWNER_AGENT,
        runtimeId: owner.agentId,
        surface: owner.agentId,
        sessionFile: owner.sessionFile,
        sessionId: owner.sessionId,
        activityFile: null,
        contextStateFile: null,
        task: "brief",
        loadout: null,
        ownerIdentity: { agentId: owner.agentId, sessionFile: owner.sessionFile, runtimeId: "rt-owner" },
      },
      clock.now(),
    ),
    io,
  });
}

function writeActivity(
  childId: string,
  file: string,
  updatedAt: number,
  overrides: Partial<SubagentActivityState> = {},
): void {
  const activity: SubagentActivityState = {
    version: 1,
    runningChildId: childId,
    createdAt: updatedAt,
    updatedAt,
    sequence: 1,
    latestEvent: "turn_start",
    phase: "active",
    agentActive: true,
    turnActive: false,
    providerActive: false,
    toolActive: false,
    ...overrides,
  };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(activity));
}

function activityFileOf(session: FakeSession): string {
  return getSubagentActivityFile(dirname(session.sessionFile), session.agentId);
}

async function addWorker(harness: Harness, owner: FakeSession, id = "Orch.Builder"): Promise<FakeSession> {
  const worker = await harness.addSession({ id, kind: "sub", parent: owner, agentName: "mp-worker" });
  harness.emitLifecycle(worker, "started");
  await setImmediate();
  return worker;
}

describe("liveness status", () => {
  test("status shows every covered agent's class, last side effect age, and stuck-after, and writes nothing (story 10)", async () => {
    const { h: harness, main, owner, clock } = await setup();
    const base = clock.now();
    establish(harness, main, owner, clock);
    const ownerLast = base + 10_000;
    writeActivity(owner.agentId, activityFileOf(owner), ownerLast, { latestEvent: "turn_start" });
    const worker = await addWorker(harness, owner);
    const now = ownerLast + 900_001;
    writeActivity(worker.agentId, activityFileOf(worker), now - 10_000, {
      latestEvent: "tool_result",
      sequence: 2,
    });
    clock.set(now);

    const before = readImplementation(harness.coordinationDir, IMPL)!;
    const result = await main.callTool("subagent_handover", { action: "status", implementation: IMPL });
    const output = text(result);
    assert.ok(!result.isError, output);
    const lines = output.split("\n");
    assert.ok(lines.includes("Liveness:"), output);
    assert.ok(
      lines.includes(
        `- owner ${owner.agentId} (${OWNER_AGENT}): stuck; last side effect activity 15m ago; stuck-after 15m (default)`,
      ),
      output,
    );
    assert.ok(
      lines.includes(
        `- worker ${worker.agentId} (mp-worker): progressing; last side effect activity 10s ago; stuck-after 10m (default)`,
      ),
      output,
    );
    assert.ok(output.indexOf("Liveness:") > output.indexOf("Workers:"), "liveness block follows the handover lines");
    assert.ok(output.indexOf("Liveness:") < output.indexOf("Continuation view:"), "liveness block precedes the continuation");

    const after = readImplementation(harness.coordinationDir, IMPL)!;
    assert.equal(after.revision, before.revision, "status writes no registry mutation");
    assert.equal(existsSync(join(harness.coordinationDir, "liveness")), false, "status appends no quiet gaps");
  });

  test("a kind with at least ten quiet gaps calibrates its stuck-after and shows the gap count (story 10, 3)", async () => {
    const { h: harness, main, owner, clock } = await setup();
    const base = clock.now();
    establish(harness, main, owner, clock);
    const records: QuietGapRecord[] = Array.from({ length: 12 }, (_, index) => ({
      kind: OWNER_AGENT,
      agent: owner.agentId,
      implementation: IMPL,
      gapMs: 100_000,
      at: base + index * 100_000,
    }));
    mkdirSync(join(harness.coordinationDir, "liveness"), { recursive: true });
    appendQuietGaps(harness.coordinationDir, OWNER_AGENT, records);
    const ownerLast = base + 10_000;
    writeActivity(owner.agentId, activityFileOf(owner), ownerLast, { latestEvent: "turn_start" });
    clock.set(ownerLast + 900_001);

    const result = await main.callTool("subagent_handover", { action: "status", implementation: IMPL });
    const output = text(result);
    assert.ok(!result.isError, output);
    assert.ok(
      output
        .split("\n")
        .includes(
          `- owner ${owner.agentId} (${OWNER_AGENT}): stuck; last side effect activity 15m ago; stuck-after 15m (calibrated n=12)`,
        ),
      output,
    );
  });

  test("status reports no running owner or worker when execution is not running (story 10)", async () => {
    const { h: harness, main, owner, clock } = await setup();
    establish(harness, main, owner, clock);
    requestStop({
      coordinationDir: harness.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      isSubagentProcess: false,
    });

    const result = await main.callTool("subagent_handover", { action: "status", implementation: IMPL });
    const output = text(result);
    assert.ok(!result.isError, output);
    assert.ok(output.split("\n").includes("Liveness: no running owner or worker."), output);
  });

  test("status shows an overridden stuck-after and any tool in flight with its budget (story 10)", async () => {
    const { h: harness, main, owner, clock } = await setup({ livenessStuckAfterMs: 120_000 });
    const base = clock.now();
    establish(harness, main, owner, clock);
    const toolStartedAt = base + 10_000;
    const activityAt = toolStartedAt + 5_000;
    writeActivity(owner.agentId, activityFileOf(owner), activityAt, {
      latestEvent: "tool_execution_start",
      toolActive: true,
      toolName: "bash",
      toolStartedAt,
    });
    const worker = await addWorker(harness, owner);
    writeActivity(worker.agentId, activityFileOf(worker), activityAt, {
      latestEvent: "tool_execution_start",
      toolActive: true,
      toolName: "task",
      toolStartedAt,
      sequence: 2,
    });
    clock.set(toolStartedAt + 35_000);

    const result = await main.callTool("subagent_handover", { action: "status", implementation: IMPL });
    const output = text(result);
    assert.ok(!result.isError, output);
    const lines = output.split("\n");
    assert.ok(
      lines.includes(
        `- owner ${owner.agentId} (${OWNER_AGENT}): quiet; last side effect activity 30s ago; stuck-after 2m (override); tool bash running 35s (budget 10m)`,
      ),
      output,
    );
    assert.ok(
      lines.includes(
        `- worker ${worker.agentId} (mp-worker): quiet; last side effect activity 30s ago; stuck-after 2m (override); tool task running 35s (budget unbounded)`,
      ),
      output,
    );
  });

  test("the succession snapshot text contains the same Liveness block as status (story 10)", async () => {
    const { h: harness, main, owner, clock } = await setup();
    const base = clock.now();
    establish(harness, main, owner, clock);
    const ownerLast = base + 10_000;
    writeActivity(owner.agentId, activityFileOf(owner), ownerLast, { latestEvent: "turn_start" });
    clock.set(ownerLast + 900_001);
    const state = readImplementation(harness.coordinationDir, IMPL)!;
    const runtime: Runtime = {
      identity: { agentId: main.agentId, sessionFile: main.sessionFile, runtimeId: "rt-main" },
      coordinationDir: harness.coordinationDir,
      automaticHandoverAgents: DEFAULT_AUTOMATIC_HANDOVER_AGENTS,
      handoverThresholdTokens: CONTEXT_HANDOVER_TOKENS,
      successionThresholdTokens: null,
      successionPlain: false,
      agentsDir: harness.agentsDir,
      livenessStuckAfterMs: null,
      livenessToolBudgets: DEFAULT_TOOL_BUDGETS,
      now: () => clock.now(),
      sendMessage: () => {},
      exec: (command, args, options) => main.pi.exec(command, args, options),
      getThinkingLevel: () => main.pi.getThinkingLevel(),
    };

    const snapshot = implementationStatusText(state, runtime);
    const statusText = text(
      await main.callTool("subagent_handover", { action: "status", implementation: IMPL }),
    );
    const expectedBlock =
      `Liveness:\n- owner ${owner.agentId} (${OWNER_AGENT}): stuck; ` +
      "last side effect activity 15m ago; stuck-after 15m (default)";
    assert.ok(snapshot.includes(expectedBlock), snapshot);
    assert.ok(statusText.includes(expectedBlock), statusText);
  });

  test("a waiting owner with ask in flight still shows the tool suffix (story 10)", async () => {
    const { h: harness, main, owner, clock } = await setup();
    const base = clock.now();
    establish(harness, main, owner, clock);
    const toolStartedAt = base + 10_000;
    writeActivity(owner.agentId, activityFileOf(owner), toolStartedAt + 5_000, {
      latestEvent: "tool_execution_start",
      toolActive: true,
      toolName: "ask",
      toolStartedAt,
    });
    clock.set(toolStartedAt + 35_000);

    const result = await main.callTool("subagent_handover", { action: "status", implementation: IMPL });
    const output = text(result);
    assert.ok(!result.isError, output);
    assert.ok(
      output
        .split("\n")
        .includes(
          `- owner ${owner.agentId} (${OWNER_AGENT}): waiting; last side effect activity 30s ago; stuck-after 15m (default); tool ask running 35s (budget 15m)`,
        ),
      output,
    );
  });

  test("durations render as seconds, minutes, or hours and minutes (story 10)", () => {
    assert.equal(formatDuration(59_000), "59s");
    assert.equal(formatDuration(60_000), "1m");
    assert.equal(formatDuration(3_600_000), "1h0m");
    assert.equal(formatDuration(3_900_000), "1h5m");
    assert.equal(formatDuration(-5), "0s");
  });
});
