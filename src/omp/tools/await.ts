import {
  awaitRequestFromParams,
  formatCondition,
  observeCondition,
  selfReferenceRefusal,
  type AwaitCondition,
  type AwaitRequest,
  type AwaitResult,
  type AwaitState,
} from "../../core/await.ts";
import { CoordinationError } from "../../core/coordination.ts";
import { nodeAwaitProbe } from "../await-probe.ts";
import type { Runtime } from "../extension.ts";
import type { ExtensionContext, TimerHandle, ToolResult } from "../host.ts";
import type { HookHandler } from "../hooks/index.ts";
import { AWAIT_NOTICE, errorMessage, refusal } from "../results.ts";
import { sessionKey } from "../session-key.ts";

interface ArmedWait {
  id: string;
  ctx: ExtensionContext;
  runtime: Runtime;
  request: AwaitRequest;
  condition: string;
  deadlineAt: number;
  pollMs: number;
  handle: TimerHandle;
  settled: boolean;
  loggedError: boolean;
  lastState: AwaitState | null;
  lastError: string | null;
}

const waits = new Map<string, ArmedWait>();

function settleWait(wait: ArmedWait): void {
  wait.settled = true;
  wait.ctx.clearTimer(wait.handle);
  waits.delete(wait.id);
}

function errorState(condition: AwaitCondition, message: string): AwaitState {
  switch (condition.kind) {
    case "milestone":
    case "owner-state":
    case "execution":
      return { registry: "unreadable", detail: message };
    case "git-ref":
      return { ref: condition.ref, fullName: null, sha: null, error: message };
    case "file-line":
      return { path: condition.path, exists: false, error: message };
  }
}

function formatPollMs(ms: number): string {
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  if (ms % 1_000 === 0) return `${ms / 1_000}s`;
  return `${ms}ms`;
}

function summarizeState(state: AwaitState): string {
  if ("registry" in state) return `registry ${state.registry}: ${state.detail}`;
  if ("milestone" in state) {
    return `milestone ${state.milestone}: ${state.established ? "established" : "not established"} (${state.detail})`;
  }
  if ("ownerState" in state) return `owner state ${state.ownerState}`;
  if ("executionState" in state) return `execution state ${state.executionState}`;
  if ("ref" in state) {
    const resolved = state.fullName ?? "unresolved";
    const sha = state.sha ? ` at ${state.sha}` : "";
    const error = state.error ? ` (${state.error})` : "";
    return `ref ${state.ref}: ${resolved}${sha}${error}`;
  }
  return `path ${state.path}: ${state.exists ? "exists" : "missing"}${state.error ? ` (${state.error})` : ""}`;
}

function heldContent(condition: string, state: AwaitState): string {
  return `Await held: ${condition}. ${summarizeState(state)}`;
}

export const awaitTool = async (
  toolCallId: string,
  params: Record<string, unknown>,
  ctx: ExtensionContext,
  runtime: Runtime,
): Promise<ToolResult> => {
  let request: AwaitRequest;
  try {
    request = awaitRequestFromParams(params, ctx.cwd);
  } catch (error) {
    if (error instanceof CoordinationError) return refusal("invalid", error.message);
    throw error;
  }

  const now = runtime.now();
  const deadlineAt = now + request.deadlineMs;
  const condition = formatCondition(request.condition);
  const id = `${sessionKey(ctx)}:${toolCallId}`;
  const probe = nodeAwaitProbe(runtime.coordinationDir);

  const selfReference = selfReferenceRefusal(
    request,
    { sessionFile: ctx.sessionManager.getSessionFile() ?? null },
    probe,
  );
  if (selfReference) return refusal("self-reference", selfReference);

  const initial = observeCondition(request.condition, probe);
  if (initial.held) {
    const result: AwaitResult = {
      held: true,
      outcome: "held",
      condition,
      state: initial.state,
      checkedAt: runtime.now(),
      deadlineAt,
    };
    return { content: [{ type: "text", text: heldContent(condition, initial.state) }], details: { ...result } };
  }

  const previous = waits.get(id);
  if (previous) {
    previous.settled = true;
    previous.ctx.clearTimer(previous.handle);
    waits.delete(id);
  }

  const wait: ArmedWait = {
    id,
    ctx,
    runtime,
    request,
    condition,
    deadlineAt,
    pollMs: request.pollMs,
    handle: null,
    settled: false,
    loggedError: false,
    lastState: initial.state,
    lastError: null,
  };

  const logWaitError = (error: unknown) => {
    const message = errorMessage(error);
    wait.lastError = message;
    if (wait.loggedError) return;
    wait.loggedError = true;
    console.error(`[omp-automative-subagents] await ${wait.id}: ${message}`);
  };

  const deliver = (result: AwaitResult, content: string): boolean => {
    try {
      runtime.sendMessage(
        { customType: AWAIT_NOTICE, content, display: true, details: result },
        { deliverAs: "followUp", triggerTurn: true },
      );
      return true;
    } catch (error) {
      logWaitError(error);
      return false;
    }
  };

  const finishWait = (result: AwaitResult, content: string) => {
    wait.settled = true;
    if (!deliver(result, content)) {
      wait.settled = false;
      return;
    }
    settleWait(wait);
  };

  const tick = () => {
    if (wait.settled || waits.get(id) !== wait) return;
    try {
      const observation = observeCondition(wait.request.condition, probe);
      wait.lastState = observation.state;
      if (observation.held) {
        const result: AwaitResult = {
          held: true,
          outcome: "held",
          condition: wait.condition,
          state: observation.state,
          checkedAt: runtime.now(),
          deadlineAt: wait.deadlineAt,
        };
        finishWait(result, heldContent(wait.condition, observation.state));
        return;
      }
    } catch (error) {
      wait.lastState = errorState(wait.request.condition, errorMessage(error));
      logWaitError(error);
    }
    if (runtime.now() >= wait.deadlineAt) {
      const checkedAt = runtime.now();
      const state =
        wait.lastState ?? errorState(wait.request.condition, wait.lastError ?? "observation failed");
      const result: AwaitResult = {
        held: false,
        outcome: "still waiting",
        condition: wait.condition,
        state,
        checkedAt,
        deadlineAt: wait.deadlineAt,
      };
      const content =
        `Await still waiting: ${wait.condition}; deadline ${new Date(wait.deadlineAt).toISOString()} passed. ` +
        summarizeState(state);
      finishWait(result, content);
    }
  };

  wait.handle = ctx.setInterval(tick, request.pollMs);
  waits.set(id, wait);

  const content =
    `Await armed (${id}): ${condition}. Deadline ${new Date(deadlineAt).toISOString()}; ` +
    `poll ${formatPollMs(request.pollMs)}. The session will be woken once when the condition holds or the ` +
    `deadline passes. If this session reloads before the wait settles, call await again.`;
  return {
    content: [{ type: "text", text: content }],
    details: { awaitId: id, condition, deadlineAt, pollMs: request.pollMs, armed: true },
  };
};

function clearSessionWaits(ctx: ExtensionContext): void {
  const prefix = `${sessionKey(ctx)}:`;
  for (const [key, wait] of [...waits]) {
    if (!key.startsWith(prefix)) continue;
    wait.settled = true;
    wait.ctx.clearTimer(wait.handle);
    waits.delete(key);
  }
}

/** session_shutdown: clear and forget every wait armed in this session. */
export const awaitSessionShutdown: HookHandler<"session_shutdown"> = (_event, ctx) => {
  clearSessionWaits(ctx);
};

/** session_start: clear waits armed under a previous ctx of this session (reload). */
export const awaitSessionStart: HookHandler<"session_start"> = (_event, ctx) => {
  clearSessionWaits(ctx);
};
