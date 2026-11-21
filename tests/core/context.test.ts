/**
 * Context core: telemetry sampling, alert policy, dedup-state persistence, and
 * the atomic per-child activity telemetry file.
 *
 * Ported from pi `test/context-monitoring.test.mjs` @ 747e11b (lines 76–135,
 * 201–404, 1012–1197). Seam: `node:test` on src/core policy functions and
 * atomic telemetry-file round-trips in temp dirs. No host, no loader.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as contextPolicy from "../../src/core/context-policy.ts";
import type { ContextAlertState, ContextSampleSource, ContextUsageReading } from "../../src/core/context-policy.ts";
import * as activity from "../../src/core/activity.ts";
import type { SubagentActivityState } from "../../src/core/activity.ts";

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "subagents-context-test-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function reading(overrides: Partial<ContextUsageReading> = {}): ContextUsageReading {
  return {
    tokens: 150_000,
    contextWindow: 200_000,
    percent: 75,
    observedAt: 1_000_000,
    modelId: "openai/sol",
    ...overrides,
  };
}

describe("context telemetry sampling", () => {
  it("reads tokens, window, percent, and model identity from the child context", () => {
    const sample = contextPolicy.resolveContextSample(
      {
        getContextUsage: () => ({ tokens: 150_000, contextWindow: 200_000, percent: 75 }),
        model: { id: "sol", provider: "openai" },
      },
      1_000_000,
    );

    assert.deepEqual(sample, {
      tokens: 150_000,
      contextWindow: 200_000,
      percent: 75,
      observedAt: 1_000_000,
      modelId: "openai/sol",
    });
  });

  it("keeps an unknown estimate unknown instead of reporting zero", () => {
    const sample = contextPolicy.resolveContextSample(
      {
        getContextUsage: () => ({ tokens: null, contextWindow: 200_000, percent: null }),
        model: { id: "sol", provider: "openai" },
      },
      42,
    );

    assert.deepEqual(sample, {
      tokens: null,
      contextWindow: 200_000,
      percent: null,
      observedAt: 42,
      modelId: "openai/sol",
    });
  });

  it("refuses to fabricate a reading when the API is missing, throws, or is invalid", () => {
    const cases: ContextSampleSource[] = [
      { model: { id: "sol", provider: "openai" } },
      { getContextUsage: () => undefined },
      {
        getContextUsage: () => {
          throw new Error("not available");
        },
      },
      { getContextUsage: () => ({ tokens: 100, contextWindow: 0 }) },
      { getContextUsage: () => ({ tokens: 100, contextWindow: Number.NaN }) },
      { getContextUsage: () => ({ tokens: -1, contextWindow: 200_000 }) },
      { getContextUsage: () => ({ tokens: Number.NaN, contextWindow: 200_000 }) },
      { getContextUsage: () => ({ contextWindow: 200_000 }) },
    ];

    for (const source of cases) {
      assert.equal(contextPolicy.resolveContextSample(source, 1), null);
    }
  });
});

describe("context alert policy", () => {
  const NOW = 10_000_000;

  function readingAt(percent: number | null, overrides: Partial<ContextUsageReading> = {}): ContextUsageReading {
    const contextWindow = overrides.contextWindow ?? 200_000;
    const tokens = percent == null ? null : Math.round((percent / 100) * contextWindow);
    return {
      tokens,
      contextWindow,
      percent: tokens == null ? null : (tokens / contextWindow) * 100,
      observedAt: NOW,
      modelId: "openai/sol",
      ...overrides,
    };
  }

  function evaluate(
    percent: number | null,
    previous: ContextAlertState | null = null,
    overrides: Partial<ContextUsageReading> = {},
  ) {
    return contextPolicy.evaluateContextUsage({
      runningChildId: "child-1",
      reading: readingAt(percent, overrides),
      previous,
      now: NOW,
    });
  }

  function stateAfter(
    percent: number | null,
    previous: ContextAlertState | null = null,
    overrides: Partial<ContextUsageReading> = {},
  ): ContextAlertState {
    return evaluate(percent, previous, overrides).state;
  }

  it("uses the 75/90 boundaries exactly and stays quiet just below them", () => {
    assert.equal(evaluate(74.9).action, "none");
    assert.equal(evaluate(75).action, "warning");
    assert.equal(evaluate(89.9).action, "warning");
    assert.equal(evaluate(90).action, "urgent");
  });

  it("warns once on the first crossing of 75% and dedupes repeats", () => {
    const first = evaluate(78);
    assert.equal(first.action, "warning");
    assert.equal(first.state.level, "warning");
    assert.equal(first.stateChanged, true);

    const repeat = evaluate(79, first.state);
    assert.equal(repeat.action, "none");
    assert.equal(repeat.reason, "deduped");
    assert.equal(repeat.state.level, "warning");
    assert.equal(repeat.stateChanged, false);
  });

  it("escalates an already-warned child to exactly one urgent alert", () => {
    const warned = stateAfter(78);
    const urgent = evaluate(92, warned);
    assert.equal(urgent.action, "urgent");
    assert.equal(urgent.state.level, "urgent");

    const repeat = evaluate(93, urgent.state);
    assert.equal(repeat.action, "none");
    assert.equal(repeat.reason, "deduped");
  });

  it("jumps straight to urgent without emitting a warning first", () => {
    const jumped = evaluate(95);
    assert.equal(jumped.action, "urgent");
    assert.equal(jumped.state.level, "urgent");
  });

  it("re-arms below 65% and warns again on the next crossing", () => {
    const urgent = stateAfter(95);
    const dropped = evaluate(60, urgent);
    assert.equal(dropped.action, "none");
    assert.equal(dropped.reason, "rearmed");
    assert.equal(dropped.state.level, "none");

    const crossedAgain = evaluate(77, dropped.state);
    assert.equal(crossedAgain.action, "warning");
  });

  it("keeps the alert suppressed in the 65-75% hysteresis band", () => {
    const warned = stateAfter(78);
    const band = evaluate(70, warned);
    assert.equal(band.action, "none");
    assert.equal(band.state.level, "warning");

    const recrossed = evaluate(77, band.state);
    assert.equal(recrossed.action, "none");
    assert.equal(recrossed.reason, "deduped");
  });

  it("never alerts or re-arms on an unknown estimate", () => {
    const urgent = stateAfter(95);
    const unknown = evaluate(null, urgent);
    assert.equal(unknown.action, "none");
    assert.equal(unknown.reason, "unknown");
    assert.equal(unknown.state.level, "urgent");

    const stillHigh = evaluate(78, unknown.state);
    assert.equal(stillHigh.action, "none");
    assert.equal(stillHigh.reason, "deduped");
  });

  it("never alerts or re-arms on a stale reading", () => {
    const urgent = stateAfter(95);
    const staleReading = readingAt(95, { observedAt: NOW - contextPolicy.CONTEXT_USAGE_FRESH_FOR_MS - 1 });
    const stale = contextPolicy.evaluateContextUsage({
      runningChildId: "child-1",
      reading: staleReading,
      previous: urgent,
      now: NOW,
    });
    assert.equal(stale.action, "none");
    assert.equal(stale.reason, "stale");
    assert.equal(stale.stale, true);
    assert.equal(stale.state.level, "urgent");

    // A fresh high reading after the stale one is still deduped, not re-alerted.
    assert.equal(evaluate(95, stale.state).action, "none");
  });

  it("keeps a reading fresh across a long tool run", () => {
    const longToolReading = readingAt(78, { observedAt: NOW - 25 * 60_000 });
    const result = contextPolicy.evaluateContextUsage({
      runningChildId: "child-1",
      reading: longToolReading,
      previous: null,
      now: NOW,
    });
    assert.equal(result.stale, false);
    assert.equal(result.action, "warning");
  });

  it("resets dedup state when the model identity changes", () => {
    const urgent = stateAfter(95);
    const changedModel = evaluate(95, urgent, { modelId: "anthropic/claude-sonnet-4" });
    assert.equal(changedModel.action, "urgent");
    assert.equal(changedModel.state.modelId, "anthropic/claude-sonnet-4");
    assert.equal(changedModel.state.level, "urgent");
  });

  it("resets dedup state when the context window changes", () => {
    const urgent = stateAfter(95);
    const changedWindow = evaluate(78, urgent, { contextWindow: 1_000_000 });
    assert.equal(changedWindow.action, "warning");
    assert.equal(changedWindow.state.contextWindow, 1_000_000);
    assert.equal(changedWindow.state.level, "warning");
  });
});

describe("context alert state persistence", () => {
  const NOW = 5_000_000;

  function state(overrides: Record<string, unknown> = {}): ContextAlertState {
    return {
      version: 1,
      runningChildId: "child-1",
      modelId: "openai/sol",
      contextWindow: 200_000,
      level: "warning",
      updatedAt: NOW,
      ...overrides,
    } as ContextAlertState;
  }

  it("round-trips dedup state and leaves no temp file behind", () => {
    withTempDir((dir) => {
      const stateFile = contextPolicy.getSubagentContextStateFile(dir, "child-1");
      contextPolicy.writeContextAlertState(stateFile, state());

      assert.deepEqual(contextPolicy.readContextAlertState(stateFile, "child-1"), state());
      assert.ok(readFileSync(stateFile, "utf8").length < 4_096);
      assert.equal(existsSync(`${stateFile}.${process.pid}.tmp`), false);
    });
  });

  it("treats missing storage as no prior alert", () => {
    withTempDir((dir) => {
      const stateFile = join(dir, "subagent-context", "child-1.json");
      assert.equal(contextPolicy.readContextAlertState(stateFile, "child-1"), null);
    });
  });

  it("ignores corrupt, oversized, foreign, and malformed storage", () => {
    withTempDir((dir) => {
      const stateFile = join(dir, "subagent-context", "child-1.json");
      mkdirSync(dirname(stateFile), { recursive: true });

      writeFileSync(stateFile, "{not json");
      assert.equal(contextPolicy.readContextAlertState(stateFile, "child-1"), null);

      writeFileSync(stateFile, `${JSON.stringify(state())}\n${"x".repeat(5_000)}`);
      assert.equal(contextPolicy.readContextAlertState(stateFile, "child-1"), null);

      writeFileSync(stateFile, JSON.stringify(state({ runningChildId: "child-2" })));
      assert.equal(contextPolicy.readContextAlertState(stateFile, "child-1"), null);

      writeFileSync(stateFile, JSON.stringify(state({ level: "panic" })));
      assert.equal(contextPolicy.readContextAlertState(stateFile, "child-1"), null);

      writeFileSync(stateFile, JSON.stringify(state({ updatedAt: "yesterday" })));
      assert.equal(contextPolicy.readContextAlertState(stateFile, "child-1"), null);
    });
  });
});

describe("activity context telemetry", () => {
  /** Narrow a read result to its activity, failing the test on any read error. */
  function readActivity(activityFile: string): SubagentActivityState {
    const snapshot = activity.readSubagentActivityFile(activityFile, "child-1");
    assert.ok(snapshot.ok, `activity read failed: ${JSON.stringify(snapshot)}`);
    return snapshot.activity;
  }

  it("persists a reading and preserves it across activity events", () => {
    withTempDir((dir) => {
      const activityFile = join(dir, "activity", "child-1.json");
      const recorder = activity.createSubagentActivityRecorder({
        runningChildId: "child-1",
        activityFile,
        now: () => 1_000,
      });

      recorder.sessionStart(reading({ tokens: 80_000, percent: 40, observedAt: 1_000 }));
      let snapshot = readActivity(activityFile);
      assert.deepEqual(snapshot.contextUsage, reading({ tokens: 80_000, percent: 40, observedAt: 1_000 }));

      recorder.toolExecutionStart("call-1", "bash");
      snapshot = readActivity(activityFile);
      assert.equal(snapshot.latestEvent, "tool_execution_start");
      assert.deepEqual(snapshot.contextUsage, reading({ tokens: 80_000, percent: 40, observedAt: 1_000 }));

      recorder.turnEnd(3, reading({ tokens: 170_000, percent: 85, observedAt: 2_000 }));
      snapshot = readActivity(activityFile);
      assert.equal(snapshot.turnIndex, 3);
      assert.deepEqual(snapshot.contextUsage, reading({ tokens: 170_000, percent: 85, observedAt: 2_000 }));
    });
  });

  it("records model changes and compaction boundaries with a fresh reading", () => {
    withTempDir((dir) => {
      const activityFile = join(dir, "activity", "child-1.json");
      const recorder = activity.createSubagentActivityRecorder({
        runningChildId: "child-1",
        activityFile,
        now: () => 5_000,
      });

      recorder.modelSelect(reading({ tokens: 10_000, percent: 5, observedAt: 5_000 }));
      let snapshot = readActivity(activityFile);
      assert.equal(snapshot.latestEvent, "model_select");
      assert.equal(snapshot.contextUsage?.percent, 5);

      recorder.sessionCompact(reading({ tokens: null, percent: null, observedAt: 6_000 }));
      snapshot = readActivity(activityFile);
      assert.equal(snapshot.latestEvent, "session_compact");
      assert.equal(snapshot.contextUsage?.tokens, null);
      assert.equal(snapshot.contextUsage?.percent, null);
    });
  });

  it("drops an invalid reading but still records the event", () => {
    withTempDir((dir) => {
      const activityFile = join(dir, "activity", "child-1.json");
      const recorder = activity.createSubagentActivityRecorder({
        runningChildId: "child-1",
        activityFile,
        now: () => 1_000,
      });

      // Deliberately malformed input from a buggy child sampler.
      const malformed = { tokens: "lots", contextWindow: 200_000, percent: 99, observedAt: 1, modelId: "x" };
      recorder.turnEnd(1, malformed as unknown as ContextUsageReading);
      const snapshot = readActivity(activityFile);
      assert.equal(snapshot.latestEvent, "turn_end");
      assert.equal(snapshot.contextUsage, undefined);
    });
  });

  it("still reads older snapshots that have no context telemetry", () => {
    withTempDir((dir) => {
      const activityFile = join(dir, "activity", "child-1.json");
      mkdirSync(dirname(activityFile), { recursive: true });
      writeFileSync(
        activityFile,
        `${JSON.stringify({
          version: 1,
          runningChildId: "child-1",
          createdAt: 1,
          updatedAt: 2,
          sequence: 1,
          latestEvent: "turn_end",
          phase: "active",
          agentActive: true,
          turnActive: false,
          providerActive: false,
          toolActive: false,
        })}\n`,
      );

      const snapshot = readActivity(activityFile);
      assert.equal(snapshot.contextUsage, undefined);
    });
  });

  it("clears the stored reading on an explicit empty sample, but preserves it when none is passed", () => {
    withTempDir((dir) => {
      const activityFile = join(dir, "activity", "child-1.json");
      const recorder = activity.createSubagentActivityRecorder({
        runningChildId: "child-1",
        activityFile,
        now: () => 1_000,
      });

      recorder.turnEnd(0, reading({ tokens: 160_000, percent: 80, observedAt: 1_000 }));
      let snapshot = readActivity(activityFile);
      assert.equal(snapshot.contextUsage?.tokens, 160_000);

      // undefined (legacy call site / no sample attempted) keeps the reading.
      recorder.turnEnd(1);
      snapshot = readActivity(activityFile);
      assert.equal(snapshot.contextUsage?.tokens, 160_000);

      // null (sampling attempted, API missing/errored) must not leave a stale
      // reading presenting itself as current.
      recorder.modelSelect(null);
      snapshot = readActivity(activityFile);
      assert.equal(snapshot.latestEvent, "model_select");
      assert.equal(snapshot.contextUsage, undefined);

      recorder.sessionCompact(null);
      snapshot = readActivity(activityFile);
      assert.equal(snapshot.contextUsage, undefined);
    });
  });

  it("normalizes an inconsistent stored percentage on read", () => {
    withTempDir((dir) => {
      const activityFile = join(dir, "activity", "child-1.json");
      mkdirSync(dirname(activityFile), { recursive: true });
      writeFileSync(
        activityFile,
        `${JSON.stringify({
          version: 1,
          runningChildId: "child-1",
          createdAt: 1,
          updatedAt: 2,
          sequence: 1,
          latestEvent: "turn_end",
          phase: "active",
          agentActive: true,
          turnActive: false,
          providerActive: false,
          toolActive: false,
          contextUsage: {
            tokens: 20_000,
            contextWindow: 200_000,
            percent: 95,
            observedAt: 2,
            modelId: "openai/sol",
          },
        })}\n`,
      );

      const snapshot = readActivity(activityFile);
      // 20k / 200k = 10%, never the corrupt stored 95%.
      assert.equal(snapshot.contextUsage?.percent, 10);
    });
  });

  it("rejects a malformed contextUsage payload as invalid activity", () => {
    withTempDir((dir) => {
      const activityFile = join(dir, "activity", "child-1.json");
      mkdirSync(dirname(activityFile), { recursive: true });
      writeFileSync(
        activityFile,
        `${JSON.stringify({
          version: 1,
          runningChildId: "child-1",
          createdAt: 1,
          updatedAt: 2,
          sequence: 1,
          latestEvent: "turn_end",
          phase: "active",
          agentActive: true,
          turnActive: false,
          providerActive: false,
          toolActive: false,
          contextUsage: { tokens: "lots", contextWindow: 200_000, percent: 99, observedAt: 1, modelId: "x" },
        })}\n`,
      );

      const snapshot = activity.readSubagentActivityFile(activityFile, "child-1");
      assert.equal(snapshot.ok, false);
      assert.equal(snapshot.ok ? undefined : snapshot.reason, "invalid");
    });
  });

  // pi test/test.ts "records waiting and final done states" (K1).
  it("records waiting and final done states at agent_end", () => {
    withTempDir((dir) => {
      let currentNow = 2_000;
      const activityFile = activity.getSubagentActivityFile(dir, "child-1");
      const recorder = activity.createSubagentActivityRecorder({
        runningChildId: "child-1",
        activityFile,
        now: () => currentNow,
      });

      recorder.sessionStart();
      currentNow = 3_000;
      recorder.agentEndWaiting();
      let snapshot = readActivity(activityFile);
      assert.equal(snapshot.latestEvent, "agent_end");
      assert.equal(snapshot.phase, "waiting");
      assert.equal(snapshot.waitingSince, 3_000);

      currentNow = 4_000;
      recorder.agentEndDone();
      snapshot = readActivity(activityFile);
      assert.equal(snapshot.phase, "done");
      assert.equal(snapshot.agentActive, false);
      assert.equal(snapshot.waitingSince, undefined);

      // Done is final: later events no longer rewrite the snapshot.
      currentNow = 5_000;
      recorder.turnEnd(9);
      snapshot = readActivity(activityFile);
      assert.equal(snapshot.phase, "done");
      assert.equal(snapshot.updatedAt, 4_000);
    });
  });

  // pi test/test.ts "does not mark reload shutdown as the final done snapshot" (K2).
  it("does not mark a reload shutdown as the final done snapshot", () => {
    withTempDir((dir) => {
      let currentNow = 1_000;
      const activityFile = activity.getSubagentActivityFile(dir, "child-1");
      const recorder = activity.createSubagentActivityRecorder({
        runningChildId: "child-1",
        activityFile,
        now: () => currentNow,
      });

      recorder.sessionStart();
      recorder.sessionShutdown("reload");
      let snapshot = readActivity(activityFile);
      assert.equal(snapshot.phase, "starting");
      assert.equal(snapshot.latestEvent, "session_start");

      // The recorder is disabled after a non-quit shutdown.
      currentNow = 2_000;
      recorder.turnEnd(1);
      snapshot = readActivity(activityFile);
      assert.equal(snapshot.latestEvent, "session_start");
    });
  });

  it("records a quit shutdown as the final done snapshot", () => {
    withTempDir((dir) => {
      const activityFile = activity.getSubagentActivityFile(dir, "child-1");
      const recorder = activity.createSubagentActivityRecorder({
        runningChildId: "child-1",
        activityFile,
        now: () => 1_000,
      });

      recorder.sessionStart();
      recorder.agentEndWaiting();
      recorder.sessionShutdown("quit");
      const snapshot = readActivity(activityFile);
      assert.equal(snapshot.latestEvent, "session_shutdown");
      assert.equal(snapshot.phase, "done");
      assert.equal(snapshot.waitingSince, undefined);
    });
  });
});
