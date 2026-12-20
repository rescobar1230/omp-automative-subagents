import { appendFileSync } from "node:fs";
import { join } from "node:path";
import type { SubagentActivityEvent, SubagentActivityState } from "./activity.ts";
import { CoordinationError, nodeCoordinationIo, type CoordinationIo } from "./coordination.ts";
import { acquireLock } from "./lock.ts";

/** Liveness class returned for one agent at one poll. */
export type LivenessClass = "progressing" | "quiet" | "stuck" | "waiting" | "dead";

/** Role whose default stuck-after applies before calibration. */
export type LivenessRole = "owner" | "worker";

/** Input that supplied the latest side-effect time. */
export type SideEffectSource =
  | "activity"
  | "tool-start"
  | "tool-end"
  | "registry"
  | "worktree-head"
  | "worktree-file"
  | "start";

/** Inputs to `classifyLiveness` for one agent at one poll. */
export interface LivenessInput {
  role: LivenessRole;
  startedAt: number;
  activity: SubagentActivityState | null;
  registryMutationAt: number | null;
  worktreeHeadChangedAt: number | null;
  worktreeFileModifiedAt: number | null;
  pendingQuestion: boolean;
  ended: { reason: string } | null;
  now: number;
  stuckAfter: StuckAfter;
  toolBudgets: ToolBudgets;
}

/** Chosen stuck-after duration and where it came from. */
export interface StuckAfter {
  ms: number;
  source: "default" | "calibrated" | "override";
  n: number;
}

/** Per-tool expected duration in ms; `null` means unbounded. */
export type ToolBudgets = Readonly<Record<string, number | null>>;

/** Default per-tool budgets: bash 10 minutes, task and wait unbounded. */
export const DEFAULT_TOOL_BUDGETS: ToolBudgets = { bash: 600_000, task: null, wait: null };

/** Default stuck-after per role before a kind has enough gaps to calibrate. */
export const DEFAULT_STUCK_AFTER_MS: Readonly<Record<LivenessRole, number>> = {
  owner: 900_000,
  worker: 600_000,
};

/** Minimum recorded gaps before a kind calibrates its stuck-after. */
export const CALIBRATION_MIN_GAPS = 10;

/** Result of classifying one agent's liveness. */
export interface LivenessVerdict {
  class: LivenessClass;
  lastSideEffect: { source: SideEffectSource; at: number };
  stuckAfter: StuckAfter;
  /** Set when an in-flight tool decided the class. */
  tool: { name: string; startedAt: number; budgetMs: number | null } | null;
  reason: string;
}

/**
 * Side-effect events that refresh an agent's last-progress time. Streaming
 * `message_update` and other non-progress events never count.
 */
export function isSideEffectEvent(event: SubagentActivityEvent): boolean {
  switch (event) {
    case "session_start":
    case "turn_start":
    case "turn_end":
    case "before_provider_request":
    case "after_provider_response":
    case "tool_execution_start":
    case "tool_call":
    case "tool_result":
    case "tool_execution_end":
    case "agent_start":
    case "agent_end":
      return true;
    case "input":
    case "before_agent_start":
    case "message_update":
    case "tool_execution_update":
    case "ask_question":
    case "model_select":
    case "session_compact":
    case "session_shutdown":
      return false;
    default: {
      const unreachable: never = event;
      throw new Error(`Unhandled activity event: ${String(unreachable)}`);
    }
  }
}

function lastSideEffectOf(input: LivenessInput): { source: SideEffectSource; at: number } {
  let latest: { source: SideEffectSource; at: number } = { source: "start", at: input.startedAt };
  const consider = (source: SideEffectSource, at: number | null | undefined): void => {
    if (at != null && Number.isFinite(at) && at >= latest.at) latest = { source, at };
  };
  if (input.activity) {
    if (isSideEffectEvent(input.activity.latestEvent)) consider("activity", input.activity.updatedAt);
    consider("tool-start", input.activity.toolStartedAt);
    consider("tool-end", input.activity.toolEndedAt);
  }
  consider("registry", input.registryMutationAt);
  consider("worktree-head", input.worktreeHeadChangedAt);
  consider("worktree-file", input.worktreeFileModifiedAt);
  return latest;
}

/**
 * Resolve a tool's expected duration: a finite ms budget, `null` when
 * unbounded, or `undefined` when the tool has no entry and the agent's
 * stuck-after applies.
 */
export function toolBudgetMs(toolName: string, budgets: ToolBudgets): number | null | undefined {
  if (!Object.prototype.hasOwnProperty.call(budgets, toolName)) return undefined;
  return budgets[toolName];
}

/** The tool currently in flight in the activity file, if any. */
export function inFlightToolOf(activity: SubagentActivityState | null): { name: string; startedAt: number } | null {
  if (
    !activity ||
    activity.toolActive !== true ||
    typeof activity.toolStartedAt !== "number" ||
    !Number.isFinite(activity.toolStartedAt) ||
    typeof activity.toolName !== "string" ||
    activity.toolName.length === 0
  ) {
    return null;
  }
  return { name: activity.toolName, startedAt: activity.toolStartedAt };
}

/** Classify an agent's liveness from its side effects and lifecycle state. */
export function classifyLiveness(input: LivenessInput): LivenessVerdict {
  const lastSideEffect = lastSideEffectOf(input);
  const base = { lastSideEffect, stuckAfter: input.stuckAfter, tool: null };
  const activity = input.activity;
  if (input.ended) {
    return {
      ...base,
      class: "dead",
      reason: `Lifecycle ended (${input.ended.reason}) with no terminal result.`,
    };
  }
  const inFlightTool = inFlightToolOf(activity);
  if (input.pendingQuestion) {
    return { ...base, class: "waiting", reason: "Parked on a pending question." };
  }
  if (activity?.phase === "waiting") {
    return { ...base, class: "waiting", reason: "Activity phase is waiting." };
  }
  if (inFlightTool?.name === "ask") {
    return { ...base, class: "waiting", reason: "Tool ask is in flight, awaiting an answer." };
  }
  if (activity && inFlightTool) {
    const configured = toolBudgetMs(inFlightTool.name, input.toolBudgets);
    const budgetMs = configured === undefined ? input.stuckAfter.ms : configured;
    const tool = { name: inFlightTool.name, startedAt: inFlightTool.startedAt, budgetMs };
    if (budgetMs === null) {
      return {
        ...base,
        class: "quiet",
        tool,
        reason: `Tool ${inFlightTool.name} in flight with no expected-duration budget.`,
      };
    }
    const elapsed = input.now - inFlightTool.startedAt;
    if (elapsed > budgetMs) {
      return {
        ...base,
        class: "stuck",
        tool,
        reason: `Tool ${inFlightTool.name} in flight for ${elapsed}ms, past its ${budgetMs}ms budget.`,
      };
    }
    return {
      ...base,
      class: "quiet",
      tool,
      reason: `Tool ${inFlightTool.name} in flight for ${elapsed}ms, within its ${budgetMs}ms budget.`,
    };
  }
  const quietGap = input.now - lastSideEffect.at;
  if (quietGap > input.stuckAfter.ms) {
    return {
      ...base,
      class: "stuck",
      reason: `No side effect for ${quietGap}ms, past stuck-after ${input.stuckAfter.ms}ms.`,
    };
  }
  if (lastSideEffect.at > input.startedAt && lastSideEffect.source !== "start") {
    return {
      ...base,
      class: "progressing",
      reason: `Last side effect ${lastSideEffect.source} ${quietGap}ms ago, within stuck-after ${input.stuckAfter.ms}ms.`,
    };
  }
  return {
    ...base,
    class: "quiet",
    reason: `No side effect since start, ${quietGap}ms into stuck-after ${input.stuckAfter.ms}ms.`,
  };
}

/**
 * Choose a kind's stuck-after: an explicit override wins; below ten gaps use
 * the role default; otherwise use `max(default, nearest-rank p95 x 2)`.
 */
export function computeStuckAfter(gaps: readonly number[], role: LivenessRole, overrideMs?: number | null): StuckAfter {
  if (overrideMs != null) return { ms: overrideMs, source: "override", n: gaps.length };
  const floor = DEFAULT_STUCK_AFTER_MS[role];
  if (gaps.length < CALIBRATION_MIN_GAPS) return { ms: floor, source: "default", n: gaps.length };
  const sorted = [...gaps].sort((a, b) => a - b);
  const rankIndex = Math.ceil(0.95 * sorted.length) - 1;
  const p95 = sorted[Math.max(0, rankIndex)];
  return { ms: Math.max(floor, p95 * 2), source: "calibrated", n: gaps.length };
}

/** Positive intervals between consecutive distinct sorted side-effect times. */
export function quietGaps(sideEffectTimes: readonly number[]): number[] {
  const sorted = [...sideEffectTimes].sort((a, b) => a - b);
  const gaps: number[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const gap = sorted[i] - sorted[i - 1];
    if (gap > 0) gaps.push(gap);
  }
  return gaps;
}

/** One recorded quiet gap between consecutive side effects of an agent. */
export interface QuietGapRecord {
  kind: string;
  agent: string;
  implementation: string;
  gapMs: number;
  at: number;
}

/** `CoordinationIo` has no append; the gap store adds one. Default: `nodeGapStoreIo` (`nodeCoordinationIo` plus `appendFileSync`). */
export interface GapStoreIo extends CoordinationIo {
  appendFile(path: string, contents: string): void;
}

/** Default gap store IO: node coordination IO plus a single append call. */
export const nodeGapStoreIo: GapStoreIo = {
  ...nodeCoordinationIo,
  appendFile(path, contents) {
    appendFileSync(path, contents);
  },
};

const GAP_KIND_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function validateGapKind(kind: string): void {
  if (typeof kind !== "string" || kind === "unknown" || !GAP_KIND_RE.test(kind)) {
    throw new CoordinationError(
      "invalid",
      `Invalid liveness gap kind ${JSON.stringify(kind)}: expected 1-64 characters matching ${GAP_KIND_RE.source}, and not "unknown".`,
      { recoverable: false },
    );
  }
}

function gapFilePath(coordinationDir: string, kind: string): string {
  return join(coordinationDir, "liveness", `${kind}.jsonl`);
}

/**
 * Append quiet-gap records to `<coordinationDir>/liveness/<kind>.jsonl` as
 * JSONL under an exclusive lock. One append call writes every record, each
 * line ending with a newline. Refuses invalid kinds and stale locks.
 */
export function appendQuietGaps(
  coordinationDir: string,
  kind: string,
  records: readonly QuietGapRecord[],
  io: GapStoreIo = nodeGapStoreIo,
): void {
  validateGapKind(kind);
  if (records.length === 0) return;
  const dir = join(coordinationDir, "liveness");
  const lock = acquireLock(
    {
      dir,
      lockPath: join(dir, `${kind}.jsonl.lock`),
      label: `Liveness gap log lock for liveness/${kind}.jsonl`,
      staleHint: `Confirm no other managed runtime is appending liveness/${kind}.jsonl, then remove liveness/${kind}.jsonl.lock manually.`,
    },
    io,
  );
  try {
    const contents = records
      .map((record) => {
        const line: QuietGapRecord = {
          kind: record.kind,
          agent: record.agent,
          implementation: record.implementation,
          gapMs: record.gapMs,
          at: record.at,
        };
        return `${JSON.stringify(line)}\n`;
      })
      .join("");
    io.appendFile(gapFilePath(coordinationDir, kind), contents);
  } finally {
    lock.release();
  }
}

/**
 * Read a kind's recorded quiet gaps, skipping torn, invalid and non-numeric
 * lines. A missing gap file reads as an empty list.
 */
export function readQuietGaps(
  coordinationDir: string,
  kind: string,
  io: GapStoreIo = nodeGapStoreIo,
): number[] {
  validateGapKind(kind);
  const raw = io.readFile(gapFilePath(coordinationDir, kind));
  if (raw == null) return [];
  const gaps: number[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const gapMs = (parsed as Record<string, unknown>).gapMs;
    if (typeof gapMs === "number" && Number.isFinite(gapMs)) gaps.push(gapMs);
  }
  return gaps;
}
