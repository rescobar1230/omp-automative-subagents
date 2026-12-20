/**
 * Liveness notices and quiet-gap recording for the supervisor poller
 * (ticket #97). Reads only: never stops, restarts or replaces an agent.
 */
import type { ImplementationState } from "../../core/coordination.ts";
import { appendQuietGaps, quietGaps, type QuietGapRecord } from "../../core/liveness.ts";
import {
  assessImplementation,
  createThrottledLivenessReader,
  formatDuration,
  type AgentLiveness,
  type LivenessReader,
} from "../liveness.ts";
import { errorMessage, SUBAGENT_HANDOVER_NOTICE } from "../results.ts";
import type { SupervisorCheck } from "./supervisor-poll.ts";

/** Last notified class per `${sessionKey}:${implementationId}:${agentId}` inside the open episode. */
const episodes = new Map<string, { notifiedClass: "stuck" | "dead" | null }>();

/** One throttled worktree reader per poller session key. */
const readers = new Map<string, LivenessReader>();

const GAP_KIND_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

interface GapTracker {
  coordinationDir: string;
  kind: string;
  agentId: string;
  implementationId: string;
  chains: Set<number>[];
}

/** Side-effect times per `${sessionKey}:${implementationId}:${runKey}`. */
const gapTrackers = new Map<string, GapTracker>();

function addSideEffectTime(tracker: GapTracker, at: number): void {
  let chain = tracker.chains[tracker.chains.length - 1];
  if (!chain) {
    chain = new Set<number>();
    tracker.chains.push(chain);
  }
  chain.add(at);
}

/** A paused poll (waiting or a tool in flight) ends the current gap chain. */
function endGapChain(tracker: GapTracker): void {
  const chain = tracker.chains[tracker.chains.length - 1];
  if (chain && chain.size > 0) tracker.chains.push(new Set<number>());
}

function readerFor(key: string): LivenessReader {
  let reader = readers.get(key);
  if (!reader) {
    reader = createThrottledLivenessReader();
    readers.set(key, reader);
  }
  return reader;
}

function flushTracker(trackerKey: string, tracker: GapTracker): void {
  gapTrackers.delete(trackerKey);
  const records: QuietGapRecord[] = [];
  for (const chain of tracker.chains) {
    const sorted = [...chain].sort((a, b) => a - b);
    const gaps = quietGaps(sorted);
    for (const [index, gapMs] of gaps.entries()) {
      records.push({
        kind: tracker.kind,
        agent: tracker.agentId,
        implementation: tracker.implementationId,
        gapMs,
        at: sorted[index + 1]!,
      });
    }
  }
  if (records.length === 0) return;
  try {
    appendQuietGaps(tracker.coordinationDir, tracker.kind, records);
  } catch (error) {
    console.error(
      `[omp-automative-subagents] liveness quiet gaps for ${tracker.agentId} not appended: ${errorMessage(error)}`,
    );
  }
}

function noticeContent(state: ImplementationState, agent: AgentLiveness, now: number): string {
  const { verdict } = agent;
  const implementationId = state.implementationId;
  return (
    `Agent "${agent.agentId}" (${agent.role}, kind "${agent.kind}") is ${verdict.class}: ${verdict.reason}\n` +
    `Last side effect: ${verdict.lastSideEffect.source} ${formatDuration(now - verdict.lastSideEffect.at)} ago.\n` +
    `Stuck-after: ${formatDuration(verdict.stuckAfter.ms)} (${verdict.stuckAfter.source}).\n` +
    `Status: subagent_handover -j '{"action":"status","implementation":"${implementationId}"}'\n` +
    `Recover: subagent_handover -j '{"action":"recover","implementation":"${implementationId}"}'\n` +
    `To restart a stuck owner: stop, renew the mandate, then restart. Nothing was stopped, restarted or replaced automatically.`
  );
}

/** Notify the supervisor on each change into `stuck` or `dead`, and record quiet gaps. */
export const checkLiveness: SupervisorCheck = (state, { runtime, key }) => {
  const now = runtime.now();
  const prefix = `${key}:${state.implementationId}:`;
  if (state.execution.state !== "running") {
    for (const dedupKey of episodes.keys()) {
      if (dedupKey.startsWith(prefix)) episodes.delete(dedupKey);
    }
    for (const [trackerKey, tracker] of [...gapTrackers.entries()]) {
      if (trackerKey.startsWith(prefix)) flushTracker(trackerKey, tracker);
    }
    return;
  }
  const assessments = assessImplementation(state, runtime, readerFor(key));
  const seen = new Set<string>();
  for (const agent of assessments) {
    const cls = agent.verdict.class;
    if (cls !== "stuck" && cls !== "dead") continue;
    const dedupKey = `${prefix}${agent.agentId}`;
    seen.add(dedupKey);
    let episode = episodes.get(dedupKey);
    if (!episode) {
      episode = { notifiedClass: null };
      episodes.set(dedupKey, episode);
    }
    if (episode.notifiedClass === cls) continue;
    if (cls === "dead" && agent.endedBy === "runtime-error") {
      // Register entry 16: the runtime-error check sends the one notice for this death.
      episode.notifiedClass = "dead";
      continue;
    }
    try {
      runtime.sendMessage(
        {
          customType: SUBAGENT_HANDOVER_NOTICE,
          content: noticeContent(state, agent, now),
          display: true,
          details: {
            implementationId: state.implementationId,
            agentId: agent.agentId,
            kind: agent.kind,
            class: cls,
            lastSideEffect: agent.verdict.lastSideEffect,
            stuckAfter: agent.verdict.stuckAfter,
          },
        },
        { deliverAs: "steer", triggerTurn: true },
      );
      episode.notifiedClass = cls;
    } catch {
      // Delivery failed: leave the episode unnotified so the next tick retries.
    }
  }
  for (const dedupKey of episodes.keys()) {
    if (dedupKey.startsWith(prefix) && !seen.has(dedupKey)) episodes.delete(dedupKey);
  }

  const trackerPrefix = `${key}:${state.implementationId}:`;
  const keptTrackers = new Set<string>();
  for (const agent of assessments) {
    if (agent.kind === "unknown" || !GAP_KIND_RE.test(agent.kind)) continue;
    const owner = state.owner;
    const worker = agent.role === "worker" ? state.workers[agent.agentId] : undefined;
    if (agent.role === "owner" && !owner) continue;
    if (agent.role === "worker" && !worker) continue;
    const runKey =
      agent.role === "owner"
        ? `owner:${owner!.generation}:${owner!.runtimeId}`
        : `worker:${worker!.workerId}:${worker!.runId}`;
    const trackerKey = `${trackerPrefix}${runKey}`;
    const ended =
      agent.role === "owner"
        ? owner!.status === "exited" || agent.verdict.class === "dead"
        : worker!.status !== "running" || agent.verdict.class === "dead";
    const tracker = gapTrackers.get(trackerKey);
    if (ended) {
      if (tracker) {
        if (agent.verdict.class !== "waiting") addSideEffectTime(tracker, agent.verdict.lastSideEffect.at);
        flushTracker(trackerKey, tracker);
      }
      continue;
    }
    let live = tracker;
    if (!live) {
      live = {
        coordinationDir: state.coordinationDir,
        kind: agent.kind,
        agentId: agent.agentId,
        implementationId: state.implementationId,
        chains: [],
      };
      gapTrackers.set(trackerKey, live);
    }
    const waiting = agent.verdict.class === "waiting";
    const toolInFlight = agent.verdict.tool !== null || agent.tool !== null;
    if (!waiting) addSideEffectTime(live, agent.verdict.lastSideEffect.at);
    if (waiting || toolInFlight) endGapChain(live);
    keptTrackers.add(trackerKey);
  }
  for (const [trackerKey, tracker] of [...gapTrackers.entries()]) {
    if (trackerKey.startsWith(trackerPrefix) && !keptTrackers.has(trackerKey)) flushTracker(trackerKey, tracker);
  }
};
