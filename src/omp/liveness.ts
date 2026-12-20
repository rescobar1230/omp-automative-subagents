/**
 * Per-implementation liveness assessment for the supervisor poller and
 * `status` (ticket #97). Builds one `LivenessInput` per covered owner and
 * worker from the durable registry, activity files, the worktree and the gap
 * store, then classifies each through core `classifyLiveness`.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

import {
  getSubagentActivityFile,
  readSubagentActivityFile,
  type SubagentActivityState,
} from "../core/activity.ts";
import type {
  ImplementationState,
  OwnerLease,
  PendingEvent,
  WorkerRecord,
} from "../core/coordination.ts";
import {
  classifyLiveness,
  computeStuckAfter,
  inFlightToolOf,
  readQuietGaps,
  toolBudgetMs,
  type LivenessRole,
  type LivenessVerdict,
  type ToolBudgets,
} from "../core/liveness.ts";
import type { Runtime } from "./extension.ts";

/** Render an age or duration as `<n>s`, `<n>m`, or `<n>h<m>m`; negative clamps to zero. */
export function formatDuration(ms: number): string {
  const elapsed = Math.max(0, ms);
  if (elapsed < 60_000) return `${Math.floor(elapsed / 1_000)}s`;
  if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)}m`;
  const hours = Math.floor(elapsed / 3_600_000);
  const minutes = Math.floor((elapsed % 3_600_000) / 60_000);
  return `${hours}h${minutes}m`;
}

/**
 * One agent's liveness verdict at a poll. `agentId` is the owner's runtime id
 * or the worker's worker id; `kind` is the agent definition name or `unknown`.
 * `tool` is the in-flight tool with its resolved budget for any non-dead agent,
 * `null` when none is in flight or the agent is dead. `endedBy` names why the
 * lifecycle ended, or `null` while it is live.
 */
export interface AgentLiveness {
  agentId: string;
  role: LivenessRole;
  kind: string;
  verdict: LivenessVerdict;
  tool: { name: string; startedAt: number; budgetMs: number | null } | null;
  endedBy: "owner-exit" | "runtime-error" | "worker-result" | null;
}

/** Worktree change times for one poll; fields are null when a read failed. */
export interface LivenessReader {
  worktreeTimes(worktree: string, now: number): { headChangedAt: number | null; fileModifiedAt: number | null };
}

const GAP_KIND_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const WORKTREE_READ_TTL_MS = 30_000;
const GIT_TIMEOUT_MS = 2_000;
const MAX_WORKTREE_FILES = 2_000;

function isValidGapKind(kind: string): boolean {
  return kind !== "unknown" && GAP_KIND_RE.test(kind);
}

function agentKindOf(agent: string | null): string {
  const kind = agent?.trim();
  return kind ? kind : "unknown";
}

function latestFinite(initial: number | null, values: Iterable<number | null | undefined>): number | null {
  let latest = initial;
  for (const value of values) {
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    if (latest === null || value > latest) latest = value;
  }
  return latest;
}

function ownerRaisedEvent(event: PendingEvent, owner: OwnerLease): boolean {
  return (
    event.ownerGeneration === owner.generation &&
    (event.workerId === owner.runtimeId || event.workerId === owner.name)
  );
}

function ownerRegistryMutationAt(state: ImplementationState, owner: OwnerLease): number | null {
  const values: Array<number | null | undefined> = [owner.startedAt];
  const reconciliation = state.mandate?.reconciliation;
  if (reconciliation && reconciliation.generation === owner.generation) {
    values.push(reconciliation.reconciledAt);
  }
  for (const worker of Object.values(state.workers)) {
    if (worker.ownerGeneration === owner.generation) values.push(worker.startedAt, worker.finishedAt);
  }
  for (const event of state.events) {
    if (ownerRaisedEvent(event, owner)) values.push(event.createdAt);
  }
  return latestFinite(null, values);
}

function workerRegistryMutationAt(state: ImplementationState, worker: WorkerRecord): number | null {
  const values: Array<number | null | undefined> = [worker.startedAt, worker.finishedAt];
  for (const event of state.events) {
    if (event.workerId === worker.workerId) values.push(event.createdAt);
  }
  return latestFinite(null, values);
}

function workerResultEvent(state: ImplementationState, worker: WorkerRecord): PendingEvent | null {
  if (worker.lastResultEventId) {
    const byId = state.events.find((event) => event.id === worker.lastResultEventId);
    if (byId?.kind === "result") return byId;
  }
  return (
    state.events.find(
      (event) => event.kind === "result" && event.workerId === worker.workerId && event.runId === worker.runId,
    ) ?? null
  );
}

function hasOpenQuestion(state: ImplementationState, matches: (event: PendingEvent) => boolean): boolean {
  return state.events.some((event) => event.kind === "question" && event.response?.state === "open" && matches(event));
}

function readActivity(activityFile: string, runningChildId: string): SubagentActivityState | null {
  const read = readSubagentActivityFile(activityFile, runningChildId);
  return read.ok ? read.activity : null;
}

function statMtime(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

function gitPath(worktree: string, path: string): string {
  return isAbsolute(path) ? path : resolve(worktree, path);
}

function readWorktreeTimes(worktree: string): { headChangedAt: number | null; fileModifiedAt: number | null } {
  let headChangedAt: number | null = null;
  try {
    const headResult = spawnSync("git", ["rev-parse", "--git-path", "HEAD"], {
      cwd: worktree,
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
    });
    if (headResult.status === 0 && !headResult.error && typeof headResult.stdout === "string") {
      const headRaw = headResult.stdout.trim();
      if (headRaw) {
        const headPath = gitPath(worktree, headRaw);
        let latest = statMtime(headPath);
        try {
          const ref = /^ref:\s*(.+?)\s*$/m.exec(readFileSync(headPath, "utf8"))?.[1];
          if (ref) {
            const refResult = spawnSync("git", ["rev-parse", "--git-path", ref], {
              cwd: worktree,
              encoding: "utf8",
              timeout: GIT_TIMEOUT_MS,
            });
            if (refResult.status === 0 && !refResult.error && typeof refResult.stdout === "string") {
              const refRaw = refResult.stdout.trim();
              if (refRaw) {
                const refMtime = statMtime(gitPath(worktree, refRaw));
                if (refMtime !== null && (latest === null || refMtime > latest)) latest = refMtime;
              }
            }
          }
        } catch {
          // Detached or unreadable HEAD: its own mtime is still a valid change time.
        }
        headChangedAt = latest;
      }
    }
  } catch {
    headChangedAt = null;
  }

  let fileModifiedAt: number | null = null;
  try {
    const listResult = spawnSync("git", ["ls-files", "-m", "-o", "--exclude-standard"], {
      cwd: worktree,
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
    });
    if (listResult.status === 0 && !listResult.error && typeof listResult.stdout === "string") {
      const entries = listResult.stdout
        .split("\n")
        .filter((entry) => entry.length > 0)
        .slice(0, MAX_WORKTREE_FILES);
      let latest: number | null = null;
      for (const entry of entries) {
        const mtime = statMtime(resolve(worktree, entry));
        if (mtime !== null && (latest === null || mtime > latest)) latest = mtime;
      }
      fileModifiedAt = latest;
    }
  } catch {
    fileModifiedAt = null;
  }
  return { headChangedAt, fileModifiedAt };
}

/** Default reader: one fresh read per call, no cache (used when no reader is supplied). */
export const uncachedLivenessReader: LivenessReader = {
  worktreeTimes(worktree) {
    return readWorktreeTimes(worktree);
  },
};

/**
 * Poller-session reader: caches each worktree's change times for 30 s of the
 * supplied clock so git runs at most once per worktree per throttle window.
 */
export function createThrottledLivenessReader(ttlMs = WORKTREE_READ_TTL_MS): LivenessReader {
  const cache = new Map<string, { at: number; times: { headChangedAt: number | null; fileModifiedAt: number | null } }>();
  return {
    worktreeTimes(worktree, now) {
      const cached = cache.get(worktree);
      if (cached && now - cached.at < ttlMs) return cached.times;
      const times = readWorktreeTimes(worktree);
      cache.set(worktree, { at: now, times });
      return times;
    },
  };
}

function worktreeOf(state: ImplementationState): string | null {
  if (state.worktree) return state.worktree;
  const records = state.verification?.records ?? [];
  const latest = records.length > 0 ? records[records.length - 1]?.candidate.worktree : null;
  if (latest) return latest;
  return state.owner?.loadout?.cwd ?? null;
}

function resolvedToolOf(
  activity: SubagentActivityState | null,
  verdict: LivenessVerdict,
  budgets: ToolBudgets,
): AgentLiveness["tool"] {
  if (verdict.class === "dead") return null;
  if (verdict.tool) return verdict.tool;
  const inFlight = inFlightToolOf(activity);
  if (!inFlight) return null;
  const configured = toolBudgetMs(inFlight.name, budgets);
  return {
    name: inFlight.name,
    startedAt: inFlight.startedAt,
    budgetMs: configured === undefined ? verdict.stuckAfter.ms : configured,
  };
}

/** Assess every covered owner and worker of one running implementation. */
export function assessImplementation(
  state: ImplementationState,
  runtime: Runtime,
  reader?: LivenessReader,
): AgentLiveness[] {
  if (state.execution.state !== "running") return [];
  const now = runtime.now();
  const gapCache = new Map<string, number[]>();
  const gapsFor = (kind: string): number[] => {
    if (!isValidGapKind(kind)) return [];
    let gaps = gapCache.get(kind);
    if (!gaps) {
      gaps = readQuietGaps(state.coordinationDir, kind);
      gapCache.set(kind, gaps);
    }
    return gaps;
  };

  const worktree = worktreeOf(state);
  let worktreeHeadChangedAt: number | null = null;
  let worktreeFileModifiedAt: number | null = null;
  if (worktree) {
    try {
      const times = (reader ?? uncachedLivenessReader).worktreeTimes(worktree, now);
      worktreeHeadChangedAt = times.headChangedAt;
      worktreeFileModifiedAt = times.fileModifiedAt;
    } catch {
      worktreeHeadChangedAt = null;
      worktreeFileModifiedAt = null;
    }
  }

  const results: AgentLiveness[] = [];
  const owner = state.owner;
  if (owner && (owner.status === "active" || owner.status === "exited")) {
    const kind = agentKindOf(owner.agent);
    const activity = readActivity(
      owner.activityFile ?? getSubagentActivityFile(dirname(owner.sessionFile), owner.runtimeId),
      owner.runtimeId,
    );
    const runtimeError =
      state.runtimeError && state.runtimeError.generation === owner.generation ? state.runtimeError : null;
    const endedBy: AgentLiveness["endedBy"] = runtimeError
      ? "runtime-error"
      : owner.status === "exited"
        ? "owner-exit"
        : null;
    const ended =
      owner.status === "exited"
        ? { reason: "owner exited" }
        : runtimeError
          ? { reason: `runtime error (${runtimeError.phase})` }
          : null;
    const stuckAfter = computeStuckAfter(gapsFor(kind), "owner", runtime.livenessStuckAfterMs);
    const verdict = classifyLiveness({
      role: "owner",
      startedAt: owner.startedAt,
      activity,
      registryMutationAt: ownerRegistryMutationAt(state, owner),
      worktreeHeadChangedAt,
      worktreeFileModifiedAt,
      pendingQuestion: hasOpenQuestion(state, (event) => ownerRaisedEvent(event, owner)),
      ended,
      now,
      stuckAfter,
      toolBudgets: runtime.livenessToolBudgets,
    });
    results.push({
      agentId: owner.runtimeId,
      role: "owner",
      kind,
      verdict,
      tool: resolvedToolOf(activity, verdict, runtime.livenessToolBudgets),
      endedBy,
    });
  }

  for (const worker of Object.values(state.workers)) {
    const resultEvent = workerResultEvent(state, worker);
    const resultStatus = typeof resultEvent?.payload.status === "string" ? resultEvent.payload.status : null;
    const endedAbortedOrFailed = resultStatus === "aborted" || resultStatus === "failed";
    if (worker.status !== "running" && !endedAbortedOrFailed) continue;
    const kind = agentKindOf(worker.agent);
    const activity = readActivity(
      getSubagentActivityFile(dirname(worker.sessionFile), worker.runtimeId),
      worker.runtimeId,
    );
    const ended =
      worker.status === "running" && !endedAbortedOrFailed
        ? null
        : { reason: `result ${resultStatus ?? "unknown"}` };
    const stuckAfter = computeStuckAfter(gapsFor(kind), "worker", runtime.livenessStuckAfterMs);
    const verdict = classifyLiveness({
      role: "worker",
      startedAt: worker.startedAt,
      activity,
      registryMutationAt: workerRegistryMutationAt(state, worker),
      worktreeHeadChangedAt,
      worktreeFileModifiedAt,
      pendingQuestion: hasOpenQuestion(state, (event) => event.workerId === worker.workerId),
      ended,
      now,
      stuckAfter,
      toolBudgets: runtime.livenessToolBudgets,
    });
    results.push({
      agentId: worker.workerId,
      role: "worker",
      kind,
      verdict,
      tool: resolvedToolOf(activity, verdict, runtime.livenessToolBudgets),
      endedBy: ended ? "worker-result" : null,
    });
  }
  return results;
}
