/**
 * Context adapter (plan §4.4, S6).
 *
 * Child side: every subagent session writes its context-usage telemetry to
 * `getSubagentActivityFile(dirname(ownSessionFile), ownAgentId)`, i.e. into its
 * parent's artifacts dir (invariant 7). The file is the transport because
 * `pi.events` is per session and module state is per worker thread.
 *
 * Parent side: lifecycle events (direct parent only, S2) say which child ids to
 * watch. A managed `ctx.setInterval` polls their files and runs the unchanged
 * core context policy, persisting dedup state per child, and delivers a
 * `subagent_context_warning` aside to this session only.
 */
import { dirname } from "node:path";

import {
  createSubagentActivityRecorder,
  getSubagentActivityFile,
  readSubagentActivityFile,
  type SubagentActivityRecorder,
  type SubagentShutdownReason,
} from "../../core/activity.ts";
import {
  evaluateContextUsage,
  formatContextAlert,
  getSubagentContextStateFile,
  readContextAlertState,
  resolveContextSample,
  writeContextAlertState,
} from "../../core/context-policy.ts";
import type { Runtime } from "../extension.ts";
import type { ExtensionContext, SubagentLifecycleEvent, TimerHandle } from "../host.ts";
import { runPhase } from "../run-end.ts";
import type { HookHandler, LifecycleHandler } from "./index.ts";

/** Context changes only at turn boundaries, so a coarse poll is enough. */
export const CONTEXT_POLL_MS = 5_000;
const SHUTDOWN_REASONS: Record<SubagentShutdownReason, true> = { quit: true, reload: true, new: true, resume: true, fork: true };

interface WatchedChild {
  /** The child's omp agent definition name; selects the threshold policy. */
  agent: string;
}

interface ParentWatch {
  artifactDir: string;
  timer: TimerHandle;
  children: Map<string, WatchedChild>;
}

/**
 * Per-session state, keyed by agent id: sessions on one thread share this
 * module (S6), and a repeated `session_start` replaces the session's entry.
 */
const recorders = new Map<string, SubagentActivityRecorder>();
const watches = new Map<string, { runtime: Runtime; watch: ParentWatch | null }>();

/**
 * Map an omp agent name onto the core role vocabulary. The user's omp
 * specialists are the `mp-*` copies of pi's agents (`mp-worker` = `worker`).
 */
function contextRole(agent: string): string {
  return agent.startsWith("mp-") ? agent.slice(3) : agent;
}

function sample(ctx: ExtensionContext, runtime: Runtime) {
  // omp's ctx carries `model` (omp://extensions.md "Handler context"); host.ts
  // does not declare it, so narrow it structurally for the model identity.
  const model = "model" in ctx && ctx.model && typeof ctx.model === "object" ? ctx.model : undefined;
  return resolveContextSample({ getContextUsage: () => ctx.getContextUsage(), model }, runtime.now());
}

export const contextSessionStart: HookHandler<"session_start"> = (_event, ctx, runtime) => {
  const previous = watches.get(ctx.agent.id)?.watch;
  if (previous) ctx.clearTimer(previous.timer);
  watches.set(ctx.agent.id, { runtime, watch: null });

  const sessionFile = runtime.identity.sessionFile;
  if (ctx.agent.kind !== "sub" || !sessionFile) {
    recorders.delete(ctx.agent.id);
    return;
  }
  const recorder = createSubagentActivityRecorder({
    runningChildId: ctx.agent.id,
    activityFile: getSubagentActivityFile(dirname(sessionFile), ctx.agent.id),
    now: runtime.now,
  });
  recorders.set(ctx.agent.id, recorder);
  recorder.sessionStart(sample(ctx, runtime));
};

export const contextTurnEnd: HookHandler<"turn_end"> = (event, ctx, runtime) => {
  const turnIndex = "turnIndex" in event && Number.isInteger(event.turnIndex) ? Number(event.turnIndex) : undefined;
  recorders.get(ctx.agent.id)?.turnEnd(turnIndex, sample(ctx, runtime));
};

export const contextAgentEnd: HookHandler<"agent_end"> = (_event, ctx) => {
  recorders.get(ctx.agent.id)?.agentEndWaiting();
};

export const contextToolCall: HookHandler<"tool_call"> = (event, ctx) => {
  recorders.get(ctx.agent.id)?.toolExecutionStart(event.toolCallId, event.toolName);
};

export const contextToolResult: HookHandler<"tool_result"> = (event, ctx) => {
  recorders.get(ctx.agent.id)?.toolExecutionEnd(event.toolCallId);
};

export const contextSessionShutdown: HookHandler<"session_shutdown"> = (event, ctx) => {
  const reason = "reason" in event && typeof event.reason === "string" ? event.reason : "";
  // The parking reason was not observed (S3); anything unknown is non-final.
  const known: SubagentShutdownReason = Object.hasOwn(SHUTDOWN_REASONS, reason) ? (reason as SubagentShutdownReason) : "reload";
  recorders.get(ctx.agent.id)?.sessionShutdown(known);
  recorders.delete(ctx.agent.id);
  const watch = watches.get(ctx.agent.id)?.watch;
  if (watch) ctx.clearTimer(watch.timer);
  watches.delete(ctx.agent.id);
};

export const contextLifecycle: LifecycleHandler = (event: SubagentLifecycleEvent, ctx, runtime) => {
  const entry = watches.get(ctx.agent.id);
  const sessionFile = runtime.identity.sessionFile;
  if (!entry || entry.runtime !== runtime || !sessionFile) return;

  if (runPhase(event.status) !== "started") {
    entry.watch?.children.delete(event.id);
    if (entry.watch && entry.watch.children.size === 0) {
      ctx.clearTimer(entry.watch.timer);
      entry.watch = null;
    }
    return;
  }
  if (!entry.watch) {
    const watch: ParentWatch = {
      artifactDir: sessionFile.replace(/\.jsonl$/, ""),
      timer: null,
      children: new Map(),
    };
    watch.timer = ctx.setInterval(() => pollChildren(watch, runtime), CONTEXT_POLL_MS);
    entry.watch = watch;
  }
  entry.watch.children.set(event.id, { agent: event.agent });
};

/**
 * One poll over the watched children. Alert state is staged: it is persisted
 * only after `sendMessage` accepted the warning, so a failed delivery retries
 * on the next tick. Non-alert transitions (rearm, model change) persist at once.
 */
function pollChildren(watch: ParentWatch, runtime: Runtime): void {
  const now = runtime.now();
  for (const [childId, child] of watch.children) {
    const read = readSubagentActivityFile(getSubagentActivityFile(watch.artifactDir, childId), childId);
    if (!read.ok || !read.activity.contextUsage) continue;

    const stateFile = getSubagentContextStateFile(watch.artifactDir, childId);
    const evaluation = evaluateContextUsage({
      runningChildId: childId,
      reading: read.activity.contextUsage,
      previous: readContextAlertState(stateFile, childId),
      now,
      agent: contextRole(child.agent),
    });

    try {
      if (evaluation.action !== "none") {
        const name = childId.slice(childId.lastIndexOf(".") + 1);
        const { reading } = evaluation;
        runtime.sendMessage(
          {
            customType: "subagent_context_warning",
            content: formatContextAlert({ name, level: evaluation.action, reading }),
            display: true,
            details: {
              childId,
              name,
              agent: child.agent,
              level: evaluation.action,
              percent: reading.percent,
              tokens: reading.tokens,
              contextWindow: reading.contextWindow,
              modelId: reading.modelId,
            },
          },
          { deliverAs: "aside", triggerTurn: true },
        );
      }
      if (evaluation.stateChanged) writeContextAlertState(stateFile, evaluation.state);
    } catch {
      // Delivery or persistence failed: keep the tick alive and retry next poll.
    }
  }
}
