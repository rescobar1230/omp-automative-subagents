import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { validateContextUsageReading, type ContextUsageReading } from "./context-policy.ts";

export type SubagentActivityPhase = "starting" | "active" | "waiting" | "done";
export type SubagentActivityScope = "agent" | "turn" | "provider" | "streaming" | "tool";

export type SubagentActivityEvent =
  | "session_start"
  | "input"
  | "before_agent_start"
  | "agent_start"
  | "agent_end"
  | "turn_start"
  | "turn_end"
  | "before_provider_request"
  | "after_provider_response"
  | "message_update"
  | "tool_execution_start"
  | "tool_call"
  | "tool_execution_update"
  | "tool_result"
  | "tool_execution_end"
  | "ask_question"
  | "model_select"
  | "session_compact"
  | "session_shutdown";

export interface SubagentActivityState {
  version: 1;
  runningChildId: string;
  createdAt: number;
  updatedAt: number;
  sequence: number;
  latestEvent: SubagentActivityEvent;
  phase: SubagentActivityPhase;
  agentActive: boolean;
  turnActive: boolean;
  providerActive: boolean;
  toolActive: boolean;
  activeScope?: SubagentActivityScope;
  activeSince?: number;
  waitingSince?: number;
  turnIndex?: number;
  messageEventType?: string;
  toolCallId?: string;
  toolName?: string;
  toolStartedAt?: number;
  toolEndedAt?: number;
  /**
   * Latest context-usage reading sampled by the child. Optional so snapshots
   * written by older versions (and parents that do not monitor context) stay
   * readable.
   */
  contextUsage?: ContextUsageReading;
}

export type ActivityReadResult =
  | { ok: true; activity: SubagentActivityState }
  | { ok: false; reason: "missing" | "invalid" | "wrong-id"; error?: string };

/** omp `SessionShutdownEvent.reason`, same values as pi. */
export type SubagentShutdownReason = "quit" | "reload" | "new" | "resume" | "fork";

/**
 * Child-side writer for the per-child telemetry file. Trimmed from pi to the
 * context-carrying boundaries; turn/tool activity otherwise travels as omp
 * lifecycle/progress events.
 */
export interface SubagentActivityRecorder {
  sessionStart(contextUsage?: ContextUsageReading | null): void;
  /** `agent_end` with the session staying alive (parked/idle): phase `waiting`. */
  agentEndWaiting(): void;
  /** `agent_end` that ends the child: phase `done`; the recorder stops writing. */
  agentEndDone(): void;
  /**
   * `session_shutdown`. Only `quit` is final (`done`); other reasons leave the
   * last snapshot in place and stop writing. omp parking also fires this event
   * (S3); the reason it carries there was not observed.
   */
  sessionShutdown(reason: SubagentShutdownReason): void;
  turnEnd(turnIndex?: number, contextUsage?: ContextUsageReading | null): void;
  modelSelect(contextUsage?: ContextUsageReading | null): void;
  sessionCompact(contextUsage?: ContextUsageReading | null): void;
  toolExecutionStart(toolCallId?: string, toolName?: string): void;
  toolExecutionEnd(toolCallId?: string): void;
}

const MAX_WRITE_FAILURES = 3;
const KNOWN_PHASES = new Set<SubagentActivityPhase>(["starting", "active", "waiting", "done"]);
const KNOWN_SCOPES = new Set<SubagentActivityScope>(["agent", "turn", "provider", "streaming", "tool"]);
const KNOWN_EVENTS = new Set<SubagentActivityEvent>([
  "session_start",
  "input",
  "before_agent_start",
  "agent_start",
  "agent_end",
  "turn_start",
  "turn_end",
  "before_provider_request",
  "after_provider_response",
  "message_update",
  "tool_execution_start",
  "tool_call",
  "tool_execution_update",
  "tool_result",
  "tool_execution_end",
  "ask_question",
  "model_select",
  "session_compact",
  "session_shutdown",
]);
const MAX_ACTIVITY_STRING_LENGTH = 200;

export function getSubagentActivityFile(artifactDir: string, runningChildId: string): string {
  return join(artifactDir, "subagent-activity", `${runningChildId}.json`);
}

function requireObject(value: unknown): Record<string, unknown> | null {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function validateFiniteNumber(object: Record<string, unknown>, fieldName: string): string | null {
  return Number.isFinite(object[fieldName]) ? null : `${fieldName} must be finite`;
}

function validateOptionalFiniteNumber(object: Record<string, unknown>, fieldName: string): string | null {
  const value = object[fieldName];
  return value == null || Number.isFinite(value) ? null : `${fieldName} must be finite when present`;
}

function validateInteger(object: Record<string, unknown>, fieldName: string): string | null {
  return Number.isInteger(object[fieldName]) ? null : `${fieldName} must be an integer`;
}

function validateOptionalInteger(object: Record<string, unknown>, fieldName: string): string | null {
  const value = object[fieldName];
  return value == null || Number.isInteger(value) ? null : `${fieldName} must be an integer when present`;
}

function validateBoolean(object: Record<string, unknown>, fieldName: string): string | null {
  return typeof object[fieldName] === "boolean" ? null : `${fieldName} must be a boolean`;
}

function normalizeOptionalContextUsage(object: Record<string, unknown>): {
  reading?: ContextUsageReading;
  error?: string;
} {
  if (object.contextUsage == null) return {};
  const reading = validateContextUsageReading(object.contextUsage);
  return reading ? { reading } : { error: "contextUsage must be a valid context-usage reading" };
}

function validateOptionalActivityString(object: Record<string, unknown>, fieldName: string): string | null {
  const value = object[fieldName];
  if (value == null) return null;
  if (typeof value !== "string") return `${fieldName} must be a string when present`;
  if (/\r|\n/.test(value)) return `${fieldName} must not contain newlines`;
  return value.length <= MAX_ACTIVITY_STRING_LENGTH ? null : `${fieldName} is too long`;
}

function invalidActivity(error: string): ActivityReadResult {
  return { ok: false, reason: "invalid", error };
}

function validateActivity(value: unknown, expectedRunningChildId: string): ActivityReadResult {
  const object = requireObject(value);
  if (!object) return invalidActivity("activity must be an object");
  if (object.version !== 1) return invalidActivity("unsupported activity version");
  if (typeof object.runningChildId !== "string") return invalidActivity("runningChildId must be a string");
  if (object.runningChildId !== expectedRunningChildId) return { ok: false, reason: "wrong-id" };
  if (typeof object.latestEvent !== "string" || !KNOWN_EVENTS.has(object.latestEvent as SubagentActivityEvent)) {
    return invalidActivity("unknown latestEvent");
  }
  if (typeof object.phase !== "string" || !KNOWN_PHASES.has(object.phase as SubagentActivityPhase)) {
    return invalidActivity("unknown activity phase");
  }
  if (
    object.activeScope != null &&
    (typeof object.activeScope !== "string" || !KNOWN_SCOPES.has(object.activeScope as SubagentActivityScope))
  ) {
    return invalidActivity("unknown activeScope");
  }

  const contextUsage = normalizeOptionalContextUsage(object);

  const validationError = [
    validateFiniteNumber(object, "createdAt"),
    validateFiniteNumber(object, "updatedAt"),
    validateInteger(object, "sequence"),
    validateBoolean(object, "agentActive"),
    validateBoolean(object, "turnActive"),
    validateBoolean(object, "providerActive"),
    validateBoolean(object, "toolActive"),
    validateOptionalFiniteNumber(object, "activeSince"),
    validateOptionalFiniteNumber(object, "waitingSince"),
    validateOptionalInteger(object, "turnIndex"),
    validateOptionalFiniteNumber(object, "toolStartedAt"),
    validateOptionalFiniteNumber(object, "toolEndedAt"),
    validateOptionalActivityString(object, "messageEventType"),
    validateOptionalActivityString(object, "toolCallId"),
    validateOptionalActivityString(object, "toolName"),
    contextUsage.error,
  ].find((error) => error != null);
  if (validationError) return invalidActivity(validationError);

  // Return the normalized reading (percent recomputed from tokens/window), not
  // the raw object: a corrupt/inconsistent percentage must never reach callers.
  // SAFETY: every required field, enum, number, boolean, bounded string, and
  // the optional context reading were validated above. TypeScript cannot carry
  // that proof across helper calls, so this two-hop cast re-states the result
  // shape; `contextUsage` is then replaced with the normalized reading (or
  // removed) so no raw percentage survives.
  const activity = { ...(object as unknown as SubagentActivityState) };
  if (contextUsage.reading) activity.contextUsage = contextUsage.reading;
  else delete activity.contextUsage;
  return { ok: true, activity };
}

export function readSubagentActivityFile(
  activityFile: string,
  expectedRunningChildId: string,
): ActivityReadResult {
  if (!existsSync(activityFile)) return { ok: false, reason: "missing" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(activityFile, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: "invalid", error: message };
  }

  return validateActivity(parsed, expectedRunningChildId);
}

export function writeSubagentActivityFile(activityFile: string, activity: SubagentActivityState): void {
  const dir = dirname(activityFile);
  mkdirSync(dir, { recursive: true });
  const tempFile = join(dir, `${activity.runningChildId}.json.${process.pid}.${activity.sequence}.tmp`);

  try {
    writeFileSync(tempFile, `${JSON.stringify(activity)}\n`, "utf8");
    renameSync(tempFile, activityFile);
  } catch (error) {
    try {
      unlinkSync(tempFile);
    } catch (cleanupError) {
      // Temp cleanup is best effort; preserve the original write/rename failure
      void cleanupError;
    }
    throw error;
  }
}

function createNoopRecorder(): SubagentActivityRecorder {
  return {
    sessionStart() {},
    agentEndWaiting() {},
    agentEndDone() {},
    sessionShutdown() {},
    turnEnd() {},
    modelSelect() {},
    sessionCompact() {},
    toolExecutionStart() {},
    toolExecutionEnd() {},
  };
}

/**
 * Store a sampled reading, validating defensively so telemetry bugs in a child
 * can never corrupt the activity snapshot or crash the agent loop.
 *
 * `undefined` (caller has no sample / older call site) preserves the previous
 * reading. `null` is an explicit "sampling was attempted and produced nothing"
 * (missing API, error) and clears it, so the parent cannot keep presenting — or
 * alert on — a measurement that no longer describes the live context.
 */
function applyContextUsage(
  activity: SubagentActivityState,
  contextUsage: ContextUsageReading | null | undefined,
): void {
  if (contextUsage === undefined) return;
  if (contextUsage === null) {
    delete activity.contextUsage;
    return;
  }
  const validated = validateContextUsageReading(contextUsage);
  if (!validated) return;
  activity.contextUsage = validated;
}

function clearActiveState(activity: SubagentActivityState): void {
  activity.agentActive = false;
  activity.turnActive = false;
  activity.providerActive = false;
  activity.toolActive = false;
  delete activity.activeScope;
  delete activity.activeSince;
}

function refreshActiveScope(activity: SubagentActivityState): void {
  if (activity.toolActive) {
    activity.phase = "active";
    activity.activeScope = "tool";
    return;
  }
  if (activity.providerActive) {
    activity.phase = "active";
    activity.activeScope = "provider";
    return;
  }
  if (activity.turnActive) {
    activity.phase = "active";
    activity.activeScope = "turn";
    return;
  }
  if (activity.agentActive) {
    activity.phase = "active";
    activity.activeScope = "agent";
    return;
  }
  delete activity.activeScope;
  delete activity.activeSince;
}

function markActive(
  activity: SubagentActivityState,
  scope: SubagentActivityScope,
  now: number,
  resetActiveSince = false,
): void {
  activity.phase = "active";
  activity.activeScope = scope;
  if (activity.activeSince == null || resetActiveSince) activity.activeSince = now;
  delete activity.waitingSince;
}

export function createSubagentActivityRecorder(params: {
  runningChildId?: string;
  activityFile?: string;
  now?: () => number;
}): SubagentActivityRecorder {
  const runningChildId = params.runningChildId?.trim();
  const activityFile = params.activityFile?.trim();
  if (!runningChildId || !activityFile) return createNoopRecorder();
  // The guard above narrows `activityFile` to a string, but the hoisted function
  // declarations below are analyzed without that narrowing; bind the path once.
  const activityPath: string = activityFile;

  const now = params.now ?? (() => Date.now());
  const createdAt = now();
  const activity: SubagentActivityState = {
    version: 1,
    runningChildId,
    createdAt,
    updatedAt: createdAt,
    sequence: 0,
    latestEvent: "session_start",
    phase: "starting",
    agentActive: false,
    turnActive: false,
    providerActive: false,
    toolActive: false,
  };

  let disabled = false;
  let failureCount = 0;

  function disable(): void {
    disabled = true;
  }

  function flushNow(): void {
    if (disabled) return;
    try {
      writeSubagentActivityFile(activityPath, activity);
      failureCount = 0;
    } catch {
      failureCount += 1;
      if (failureCount >= MAX_WRITE_FAILURES) disable();
    }
  }

  function record(
    latestEvent: SubagentActivityEvent,
    update: (current: SubagentActivityState, now: number) => void,
  ): void {
    if (disabled) return;

    const observedAt = now();
    activity.latestEvent = latestEvent;
    activity.updatedAt = observedAt;
    activity.sequence += 1;
    update(activity, observedAt);

    flushNow();
  }

  function markDone(latestEvent: SubagentActivityEvent): void {
    record(latestEvent, (current) => {
      current.phase = "done";
      clearActiveState(current);
      delete current.waitingSince;
    });
    disable();
  }

  return {
    sessionStart(contextUsage) {
      record("session_start", (current) => {
        current.phase = "starting";
        clearActiveState(current);
        delete current.waitingSince;
        applyContextUsage(current, contextUsage);
      });
    },
    agentEndWaiting() {
      record("agent_end", (current, observedAt) => {
        clearActiveState(current);
        current.phase = "waiting";
        current.waitingSince = observedAt;
      });
    },
    agentEndDone() {
      markDone("agent_end");
    },
    sessionShutdown(reason) {
      if (reason === "quit") markDone("session_shutdown");
      else disable();
    },
    turnEnd(turnIndex, contextUsage) {
      record("turn_end", (current) => {
        current.turnActive = false;
        current.providerActive = false;
        current.toolActive = false;
        if (turnIndex != null) current.turnIndex = turnIndex;
        refreshActiveScope(current);
        applyContextUsage(current, contextUsage);
      });
    },
    modelSelect(contextUsage) {
      record("model_select", (current) => {
        applyContextUsage(current, contextUsage);
      });
    },
    sessionCompact(contextUsage) {
      record("session_compact", (current) => {
        applyContextUsage(current, contextUsage);
      });
    },
    toolExecutionStart(toolCallId, toolName) {
      record("tool_execution_start", (current, observedAt) => {
        current.toolActive = true;
        current.toolCallId = toolCallId;
        current.toolName = toolName;
        current.toolStartedAt = observedAt;
        markActive(current, "tool", observedAt, true);
      });
    },
    toolExecutionEnd(toolCallId) {
      if (toolCallId !== undefined && activity.toolCallId !== toolCallId) return;
      record("tool_execution_end", (current, observedAt) => {
        current.toolActive = false;
        current.toolEndedAt = observedAt;
        if (toolCallId !== undefined) current.toolCallId = toolCallId;
        refreshActiveScope(current);
      });
    },
  };
}
