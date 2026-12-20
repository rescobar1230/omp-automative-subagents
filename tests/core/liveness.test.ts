import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SubagentActivityEvent, SubagentActivityState } from "../../src/core/activity.ts";
import { CoordinationError } from "../../src/core/coordination.ts";
import {
  DEFAULT_TOOL_BUDGETS,
  appendQuietGaps,
  classifyLiveness,
  computeStuckAfter,
  isSideEffectEvent,
  quietGaps,
  readQuietGaps,
  toolBudgetMs,
  type GapStoreIo,
  type LivenessInput,
  type QuietGapRecord,
  type StuckAfter,
} from "../../src/core/liveness.ts";
import { clockedCoordinationIo, createFakeClock, withTempDir } from "./helpers.ts";

function makeActivity(overrides: Partial<SubagentActivityState> = {}): SubagentActivityState {
  return {
    version: 1,
    runningChildId: "child-1",
    createdAt: 1_000_000,
    updatedAt: 1_050_000,
    sequence: 1,
    latestEvent: "turn_start",
    phase: "active",
    agentActive: true,
    turnActive: false,
    providerActive: false,
    toolActive: false,
    ...overrides,
  };
}

const workerDefault: StuckAfter = { ms: 600_000, source: "default", n: 0 };

function makeInput(overrides: Partial<LivenessInput> = {}): LivenessInput {
  return {
    role: "worker",
    startedAt: 1_000_000,
    activity: null,
    registryMutationAt: null,
    worktreeHeadChangedAt: null,
    worktreeFileModifiedAt: null,
    pendingQuestion: false,
    ended: null,
    now: 1_100_000,
    stuckAfter: workerDefault,
    toolBudgets: DEFAULT_TOOL_BUDGETS,
    ...overrides,
  };
}

describe("liveness side-effect predicate", () => {
  it("counts lifecycle, provider, turn and tool events as side effects, never streaming updates", () => {
    const sideEffects: SubagentActivityEvent[] = [
      "session_start",
      "turn_start",
      "turn_end",
      "before_provider_request",
      "after_provider_response",
      "tool_execution_start",
      "tool_call",
      "tool_result",
      "tool_execution_end",
      "agent_start",
      "agent_end",
    ];
    const notSideEffects: SubagentActivityEvent[] = [
      "input",
      "before_agent_start",
      "message_update",
      "tool_execution_update",
      "ask_question",
      "model_select",
      "session_compact",
      "session_shutdown",
    ];
    for (const event of sideEffects) assert.equal(isSideEffectEvent(event), true, event);
    for (const event of notSideEffects) assert.equal(isSideEffectEvent(event), false, event);
  });
});

describe("liveness side-effect time and class", () => {
  it("does not count streaming-only message_update updates as side effects", () => {
    const verdict = classifyLiveness(
      makeInput({
        startedAt: 1_000_000,
        now: 1_700_000,
        activity: makeActivity({ latestEvent: "message_update", updatedAt: 1_690_000 }),
      }),
    );
    assert.equal(verdict.class, "stuck");
    assert.deepEqual(verdict.lastSideEffect, { source: "start", at: 1_000_000 });
  });

  it("counts a side-effect activity timestamp as progressing", () => {
    const verdict = classifyLiveness(
      makeInput({
        startedAt: 1_000_000,
        now: 1_700_000,
        activity: makeActivity({ latestEvent: "turn_start", updatedAt: 1_650_000 }),
      }),
    );
    assert.equal(verdict.class, "progressing");
    assert.deepEqual(verdict.lastSideEffect, { source: "activity", at: 1_650_000 });
  });

  it("classes an agent with no side effect after startedAt as quiet within stuck-after", () => {
    const verdict = classifyLiveness(makeInput({ startedAt: 1_600_000, now: 1_700_000, stuckAfter: workerDefault }));
    assert.equal(verdict.class, "quiet");
    assert.deepEqual(verdict.lastSideEffect, { source: "start", at: 1_600_000 });
  });

  it("uses the latest source timestamp among activity, tool, registry, worktree and start", () => {
    const verdict = classifyLiveness(
      makeInput({
        startedAt: 100,
        now: 1000,
        stuckAfter: { ms: 5000, source: "default", n: 0 },
        activity: makeActivity({ latestEvent: "turn_start", updatedAt: 500, toolEndedAt: 900 }),
        registryMutationAt: 700,
        worktreeHeadChangedAt: 800,
        worktreeFileModifiedAt: 850,
      }),
    );
    assert.equal(verdict.class, "progressing");
    assert.deepEqual(verdict.lastSideEffect, { source: "tool-end", at: 900 });
  });

  it("prefers a non-start source when its timestamp ties startedAt", () => {
    const verdict = classifyLiveness(
      makeInput({ startedAt: 500, registryMutationAt: 500, now: 600, stuckAfter: { ms: 5000, source: "default", n: 0 } }),
    );
    assert.equal(verdict.lastSideEffect.source, "registry");
  });
});

describe("liveness in-flight tool budgets", () => {
  it("keeps an in-flight bash call quiet past the agent stuck-after while within its tool budget", () => {
    const verdict = classifyLiveness(
      makeInput({
        startedAt: 1_000_000,
        now: 1_700_000,
        stuckAfter: { ms: 600_000, source: "default", n: 0 },
        activity: makeActivity({ toolActive: true, toolName: "bash", toolStartedAt: 1_200_000 }),
      }),
    );
    assert.equal(verdict.class, "quiet");
    assert.deepEqual(verdict.tool, { name: "bash", startedAt: 1_200_000, budgetMs: 600_000 });
  });

  it("classes an in-flight bash call stuck past its tool budget", () => {
    const verdict = classifyLiveness(
      makeInput({
        startedAt: 1_000_000,
        now: 1_700_000,
        stuckAfter: { ms: 10_000_000, source: "default", n: 0 },
        activity: makeActivity({ toolActive: true, toolName: "bash", toolStartedAt: 1_000_000 }),
      }),
    );
    assert.equal(verdict.class, "stuck");
    assert.deepEqual(verdict.tool, { name: "bash", startedAt: 1_000_000, budgetMs: 600_000 });
  });

  it("never classes an in-flight task as stuck by tool budget", () => {
    const verdict = classifyLiveness(
      makeInput({
        startedAt: 1_000_000,
        now: 99_000_000,
        stuckAfter: { ms: 1_000, source: "default", n: 0 },
        activity: makeActivity({ toolActive: true, toolName: "task", toolStartedAt: 1_000_000 }),
      }),
    );
    assert.equal(verdict.class, "quiet");
    assert.deepEqual(verdict.tool, { name: "task", startedAt: 1_000_000, budgetMs: null });
  });

  it("judges a tool without its own budget against the agent stuck-after", () => {
    const verdict = classifyLiveness(
      makeInput({
        startedAt: 1_000_000,
        now: 1_006_000,
        stuckAfter: { ms: 3_000, source: "default", n: 0 },
        toolBudgets: {},
        activity: makeActivity({ toolActive: true, toolName: "edit", toolStartedAt: 1_000_000 }),
      }),
    );
    assert.equal(verdict.class, "stuck");
    assert.deepEqual(verdict.tool, { name: "edit", startedAt: 1_000_000, budgetMs: 3_000 });
  });

  it("returns each tool budget, null for unbounded and undefined when the tool has no entry", () => {
    assert.equal(toolBudgetMs("bash", DEFAULT_TOOL_BUDGETS), 600_000);
    assert.equal(toolBudgetMs("task", DEFAULT_TOOL_BUDGETS), null);
    assert.equal(toolBudgetMs("wait", DEFAULT_TOOL_BUDGETS), null);
    assert.equal(toolBudgetMs("edit", DEFAULT_TOOL_BUDGETS), undefined);
    assert.equal(toolBudgetMs("toString", DEFAULT_TOOL_BUDGETS), undefined);
    assert.equal(toolBudgetMs("edit", { edit: 42_000 }), 42_000);
  });
});

describe("liveness waiting and dead classes", () => {
  const longPast: StuckAfter = { ms: 1_000, source: "default", n: 0 };

  it("classes an agent with a pending question as waiting, never stuck", () => {
    const verdict = classifyLiveness(
      makeInput({ startedAt: 100, now: 10_000, stuckAfter: longPast, pendingQuestion: true }),
    );
    assert.equal(verdict.class, "waiting");
    assert.equal(verdict.tool, null);
  });

  it("classes a parked activity phase as waiting, never stuck", () => {
    const verdict = classifyLiveness(
      makeInput({
        startedAt: 100,
        now: 10_000,
        stuckAfter: longPast,
        activity: makeActivity({ phase: "waiting", updatedAt: 100, latestEvent: "agent_end" }),
      }),
    );
    assert.equal(verdict.class, "waiting");
  });

  it("classes an in-flight ask tool as waiting, never stuck", () => {
    const verdict = classifyLiveness(
      makeInput({
        startedAt: 100,
        now: 10_000,
        stuckAfter: longPast,
        activity: makeActivity({ toolActive: true, toolName: "ask", toolStartedAt: 100 }),
      }),
    );
    assert.equal(verdict.class, "waiting");
    assert.equal(verdict.tool, null);
  });

  it("classes an ended agent dead whatever its timestamps and names the end reason", () => {
    const verdict = classifyLiveness(
      makeInput({
        startedAt: 1_000_000,
        now: 1_050_000,
        ended: { reason: "aborted" },
        activity: makeActivity({ latestEvent: "turn_start", updatedAt: 1_049_000 }),
      }),
    );
    assert.equal(verdict.class, "dead");
    assert.match(verdict.reason, /aborted/);
  });

  it("prefers dead over waiting when an ended agent also has a pending question", () => {
    const verdict = classifyLiveness(
      makeInput({ now: 10_000, stuckAfter: longPast, ended: { reason: "host error" }, pendingQuestion: true }),
    );
    assert.equal(verdict.class, "dead");
    assert.match(verdict.reason, /host error/);
  });
});

describe("liveness stuck-after calibration", () => {
  it("uses the role default while a kind has fewer than ten gaps", () => {
    assert.deepEqual(computeStuckAfter([100, 200, 300], "owner"), { ms: 900_000, source: "default", n: 3 });
    assert.deepEqual(computeStuckAfter([100, 200, 300], "worker"), { ms: 600_000, source: "default", n: 3 });
  });

  it("calibrates from the nearest-rank p95 of at least ten gaps times two", () => {
    const gaps = Array.from({ length: 20 }, (_, i) => (20 - i) * 100_000);
    assert.deepEqual(computeStuckAfter(gaps, "worker"), { ms: 3_800_000, source: "calibrated", n: 20 });
  });

  it("never calibrates below the role default floor", () => {
    const gaps = Array.from({ length: 10 }, () => 10_000);
    assert.deepEqual(computeStuckAfter(gaps, "owner"), { ms: 900_000, source: "calibrated", n: 10 });
  });

  it("uses an override even below the floor, and ignores a null or undefined override", () => {
    assert.deepEqual(computeStuckAfter([1, 2], "worker", 42_000), { ms: 42_000, source: "override", n: 2 });
    assert.deepEqual(computeStuckAfter([1, 2], "worker", null), { ms: 600_000, source: "default", n: 2 });
    assert.deepEqual(computeStuckAfter([1, 2], "worker", undefined), { ms: 600_000, source: "default", n: 2 });
  });

  it("computes positive gaps between distinct sorted side-effect times", () => {
    assert.deepEqual(quietGaps([700, 100, 300, 100, 300]), [200, 400]);
    assert.deepEqual(quietGaps([]), []);
  });
});

describe("liveness quiet-gap storage", () => {
  const records: QuietGapRecord[] = [
    { kind: "mp-worker", agent: "child-1", implementation: "impl-1", gapMs: 1_000, at: 1_700_000_001_000 },
    { kind: "mp-worker", agent: "child-1", implementation: "impl-1", gapMs: 2_500, at: 1_700_000_003_500 },
  ];

  it("appends one JSON line per gap and reads the gap numbers back", async () => {
    await withTempDir("liveness-gap", (dir) => {
      assert.deepEqual(readQuietGaps(dir, "mp-worker"), []);
      appendQuietGaps(dir, "mp-worker", records);
      assert.deepEqual(readQuietGaps(dir, "mp-worker"), [1_000, 2_500]);
      const raw = readFileSync(join(dir, "liveness", "mp-worker.jsonl"), "utf8");
      const lines = raw.trimEnd().split("\n").map((line) => JSON.parse(line));
      assert.deepEqual(lines, records);
      appendQuietGaps(dir, "mp-worker", []);
      assert.equal(readFileSync(join(dir, "liveness", "mp-worker.jsonl"), "utf8"), raw);
    });
  });

  it("skips a torn, invalid or non-numeric final line when reading", async () => {
    await withTempDir("liveness-gap-torn", (dir) => {
      const livenessDir = join(dir, "liveness");
      mkdirSync(livenessDir, { recursive: true });
      const valid = records.map((record) => `${JSON.stringify(record)}\n`).join("");
      writeFileSync(
        join(livenessDir, "mp-worker.jsonl"),
        `${valid}{"gapMs":"oops"}\nnot json\n{"kind":"mp-worker`,
      );
      assert.deepEqual(readQuietGaps(dir, "mp-worker"), [1_000, 2_500]);
    });
  });

  it("refuses invalid kinds including unknown when appending or reading", async () => {
    await withTempDir("liveness-gap-kind", (dir) => {
      const badKinds = ["", "../escape", "unknown", "a".repeat(65), ".hidden", "has space"];
      for (const kind of badKinds) {
        assert.throws(
          () => appendQuietGaps(dir, kind, records),
          (error: unknown) => error instanceof CoordinationError && error.code === "invalid",
          kind,
        );
        assert.throws(
          () => readQuietGaps(dir, kind),
          (error: unknown) => error instanceof CoordinationError && error.code === "invalid",
          kind,
        );
      }
    });
  });

  it("refuses to take over a stale gap lock", async () => {
    await withTempDir("liveness-gap-lock", (dir) => {
      const clock = createFakeClock();
      const base = clockedCoordinationIo(clock);
      const io: GapStoreIo = { ...base, appendFile: (path, contents) => appendFileSync(path, contents) };
      const livenessDir = join(dir, "liveness");
      mkdirSync(livenessDir, { recursive: true });
      writeFileSync(
        join(livenessDir, "mp-worker.jsonl.lock"),
        JSON.stringify({ token: "held", pid: process.pid, at: clock.now(), implementationId: livenessDir }),
      );
      clock.advance(60_000);
      assert.throws(
        () => appendQuietGaps(dir, "mp-worker", records, io),
        (error: unknown) => error instanceof CoordinationError && error.code === "stale-lock",
      );
      assert.equal(base.exists(join(livenessDir, "mp-worker.jsonl")), false);
    });
  });
});
