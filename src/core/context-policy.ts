/**
 * Context-usage telemetry and alert policy for subagents.
 *
 * Two sides share this module:
 *  - The child samples `ctx.getContextUsage()` at turn/lifecycle boundaries and
 *    stores a validated reading in its activity snapshot.
 *  - The parent reads that snapshot, decides whether a warning/urgent alert is
 *    due, and persists the per-child dedup state so a runtime reload cannot
 *    re-flood the parent with the same alert.
 *
 * Nothing here calls a model or spawns work; it is pure policy plus the small
 * atomic JSON store for dedup state.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const CONTEXT_WARNING_PERCENT = 75;
export const CONTEXT_URGENT_PERCENT = 90;
/** Below this, an alerted child re-arms (hysteresis prevents flapping at 75%). */
export const CONTEXT_REARM_PERCENT = 65;

export const SPECIALIST_CONTEXT_WARNING_TOKENS = 256_000;
export const SPECIALIST_CONTEXT_URGENT_TOKENS = 512_000;
// Preserve the existing hysteresis ratio below the warning threshold.
export const SPECIALIST_CONTEXT_REARM_TOKENS = SPECIALIST_CONTEXT_WARNING_TOKENS * CONTEXT_REARM_PERCENT / CONTEXT_WARNING_PERCENT;
const SPECIALIST_AGENT_NAMES = new Set([
  "scout", "researcher", "designer", "worker", "debugger", "standards-reviewer", "spec-reviewer",
]);

function contextThresholds(reading: ContextUsageReading, agent?: string) {
  if (agent && SPECIALIST_AGENT_NAMES.has(agent)) {
    return { value: reading.tokens, warning: SPECIALIST_CONTEXT_WARNING_TOKENS,
      urgent: SPECIALIST_CONTEXT_URGENT_TOKENS, rearm: SPECIALIST_CONTEXT_REARM_TOKENS };
  }
  return { value: reading.percent, warning: CONTEXT_WARNING_PERCENT,
    urgent: CONTEXT_URGENT_PERCENT, rearm: CONTEXT_REARM_PERCENT };
}

/**
 * Automatic managed-orchestrator handover threshold, in estimated CURRENT
 * context tokens (`ContextUsage.tokens`), never cumulative billed tokens.
 *
 * This is a user-authorized product threshold, not a percentage: a managed
 * orchestrator whose live context reaches it asks its owner to checkpoint so a
 * fresh-context replacement can be prepared. Nothing here replaces an owner by
 * itself; it only classifies a validated reading.
 */
export const CONTEXT_HANDOVER_TOKENS = 127_000;

/**
 * How long a context reading counts as fresh.
 *
 * A reading is produced only when the child completes a model call (`turn_end`)
 * or crosses a lifecycle boundary. Context therefore cannot change while a long
 * tool runs, so this window is deliberately generous: half an hour comfortably
 * exceeds a single agent turn, including long bash/read calls. Beyond it, the
 * measurement may no longer describe the live context (e.g. the child is wedged
 * in an exceptionally long tool chain), so we refuse to alert on it rather than
 * wake the parent with a stale number. This is intentionally independent of the
 * activity-snapshot freshness used for the stalled/waiting status: activity can
 * keep advancing while the context reading stays unchanged.
 */
export const CONTEXT_USAGE_FRESH_FOR_MS = 30 * 60_000;

const MAX_MODEL_ID_LENGTH = 200;
const MAX_CONTEXT_STATE_BYTES = 4_096;
export const MAX_CONTEXT_ALERT_LENGTH = 320;

export type ContextAlertLevel = "none" | "warning" | "urgent";
export type ContextAlertAction = "none" | "warning" | "urgent";

export interface ContextUsageReading {
  /** Estimated context tokens, or null when unknown (e.g. right after compaction). Never coerced to 0. */
  tokens: number | null;
  contextWindow: number;
  /** Derived from tokens/contextWindow; null when tokens is unknown. */
  percent: number | null;
  /** When the child observed this reading (child clock, ms). */
  observedAt: number;
  /** Child model identity, e.g. "anthropic/claude-sonnet-4". */
  modelId: string;
}

export interface ContextAlertState {
  version: 1;
  runningChildId: string;
  modelId: string;
  contextWindow: number;
  level: ContextAlertLevel;
  updatedAt: number;
  /** Missing means legacy percentage policy; never reuse it for token alerts. */
  thresholdPolicy?: "specialist-tokens";
}

export type ContextEvaluationReason =
  | "unknown"
  | "stale"
  | "rearmed"
  | "first-observation"
  | "escalated"
  | "deduped"
  | "model-changed"
  | "below-threshold";

export interface ContextEvaluation {
  action: ContextAlertAction;
  reason: ContextEvaluationReason;
  state: ContextAlertState;
  reading: ContextUsageReading;
  stale: boolean;
  /** True when the persisted fields (level/model/window) changed. */
  stateChanged: boolean;
}

export interface ContextSampleSource {
  getContextUsage?: () => unknown;
  model?: { id?: unknown; provider?: unknown } | undefined;
}

const KNOWN_LEVELS = new Set<ContextAlertLevel>(["none", "warning", "urgent"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function normalizeModelId(raw: unknown): string {
  if (typeof raw !== "string") return "unknown";
  const collapsed = raw.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  if (!collapsed) return "unknown";
  return collapsed.length <= MAX_MODEL_ID_LENGTH ? collapsed : collapsed.slice(0, MAX_MODEL_ID_LENGTH);
}

/** Model identity from a Pi model object: "provider/id", or "unknown". */
export function describeModelIdentity(model: ContextSampleSource["model"]): string {
  if (!isRecord(model)) return "unknown";
  const provider = typeof model.provider === "string" ? model.provider.trim() : "";
  const id = typeof model.id === "string" ? model.id.trim() : "";
  if (provider && id) return normalizeModelId(`${provider}/${id}`);
  if (id) return normalizeModelId(id);
  if (provider) return normalizeModelId(provider);
  return "unknown";
}

export function contextUsagePercent(tokens: number | null, contextWindow: number): number | null {
  if (tokens == null) return null;
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return null;
  return (tokens / contextWindow) * 100;
}

/**
 * Validate (and normalize) a stored/observed reading.
 *
 * Returns null for anything malformed so callers never act on a fabricated
 * measurement. `percent` is always recomputed from tokens/window: a corrupted
 * or inconsistent percentage can never become an alert.
 */
export function validateContextUsageReading(value: unknown): ContextUsageReading | null {
  if (!isRecord(value)) return null;

  const rawTokens = value.tokens;
  const tokens = rawTokens === null ? null : isNonNegativeFinite(rawTokens) ? rawTokens : undefined;
  if (tokens === undefined) return null;

  if (!isNonNegativeFinite(value.contextWindow) || value.contextWindow <= 0) return null;
  const contextWindow = value.contextWindow;

  if (!isNonNegativeFinite(value.observedAt)) return null;

  const rawModelId = value.modelId;
  if (typeof rawModelId !== "string" || !rawModelId.trim()) return null;
  if (rawModelId.length > MAX_MODEL_ID_LENGTH || /[\r\n]/.test(rawModelId)) return null;

  const percent = contextUsagePercent(tokens, contextWindow);
  if (tokens !== null && value.percent !== null && !isNonNegativeFinite(value.percent)) return null;
  if (tokens === null && value.percent !== null && value.percent !== undefined) return null;

  return {
    tokens,
    contextWindow,
    percent,
    observedAt: value.observedAt,
    modelId: rawModelId,
  };
}

/**
 * Sample the child's live context usage. Returns null when the API is missing
 * (older Pi), returns nothing, throws, or produces an invalid measurement — an
 * unknown estimate is never reported as zero.
 */
export function resolveContextSample(source: ContextSampleSource | null | undefined, now: number): ContextUsageReading | null {
  if (!source || typeof source.getContextUsage !== "function") return null;

  let raw: unknown;
  try {
    raw = source.getContextUsage();
  } catch {
    return null;
  }
  if (raw == null) return null;

  const usage = raw as { tokens?: unknown; contextWindow?: unknown };
  // Pi's ContextUsage always carries `tokens` (number or null for unknown).
  // A missing field means a different/older shape, not an unknown estimate.
  if (usage.tokens === undefined) return null;
  const reading = {
    tokens: usage.tokens,
    contextWindow: usage.contextWindow,
    percent: null,
    observedAt: now,
    modelId: describeModelIdentity(source.model),
  };

  return validateContextUsageReading(reading);
}

export function isContextUsageStale(reading: ContextUsageReading, now: number): boolean {
  const ageMs = Math.max(0, now - reading.observedAt);
  return ageMs > CONTEXT_USAGE_FRESH_FOR_MS;
}

export type ManagedHandoverTriggerReason =
  | "eligible"
  | "below-threshold"
  | "unsupported"
  | "unknown"
  | "stale"
  | "invalid";

export interface ManagedHandoverThresholdDecision {
  trigger: boolean;
  reason: ManagedHandoverTriggerReason;
  /** Validated estimated context tokens, or null when unknown/unusable. */
  tokens: number | null;
}

/**
 * Decide whether a managed orchestrator's observed context usage justifies
 * preparing an automatic handover.
 *
 * Fails closed: a missing reading (older Pi without `ctx.getContextUsage`), an
 * unknown estimate (`tokens: null`), a stale sample, or a malformed persisted
 * payload never triggers. There is deliberately no fallback to cumulative
 * billed/usage totals — inventing a number here would replace a live owner for
 * no measured reason.
 *
 * The reading is re-validated because it is read back from a child-written
 * activity file, not from a live in-process sample.
 */
export function evaluateManagedHandoverThreshold(params: {
  reading: ContextUsageReading | null | undefined;
  now: number;
  /** Defaults to `CONTEXT_HANDOVER_TOKENS`; a rehearsal may lower it. */
  thresholdTokens?: number;
}): ManagedHandoverThresholdDecision {
  if (params.reading == null) return { trigger: false, reason: "unsupported", tokens: null };
  const reading = validateContextUsageReading(params.reading);
  if (!reading) return { trigger: false, reason: "invalid", tokens: null };
  if (reading.tokens === null) return { trigger: false, reason: "unknown", tokens: null };
  if (isContextUsageStale(reading, params.now)) {
    return { trigger: false, reason: "stale", tokens: reading.tokens };
  }
  if (reading.tokens < (params.thresholdTokens ?? CONTEXT_HANDOVER_TOKENS)) {
    return { trigger: false, reason: "below-threshold", tokens: reading.tokens };
  }
  return { trigger: true, reason: "eligible", tokens: reading.tokens };
}


function sameModelKey(state: ContextAlertState, reading: ContextUsageReading): boolean {
  return state.modelId === reading.modelId && state.contextWindow === reading.contextWindow;
}

/**
 * Decide whether a reading warrants an alert.
 *
 * Rules (per child, keyed by model identity + window):
 *  - unknown reading (tokens null): no alert, no re-arm, no key reset
 *  - stale reading (older than CONTEXT_USAGE_FRESH_FOR_MS): no alert, no re-arm,
 *    no key reset
 *  - model/window change: dedup state restarts, then the fresh reading is judged
 *    as a first observation
 *  - seven specialist roles: warning >=256k, urgent >=512k CURRENT tokens
 *  - other/unknown roles: warning >=75%, urgent >=90% (unchanged)
 *  - urgent jumps skip warning; repeats dedup until a confirmed drop rearms
 *  - re-arm below 65% for percentage policy; specialists retain the same
 *    65/75 warning-to-rearm ratio in tokens (~222k), independent of window
 */
export function evaluateContextUsage(params: {
  runningChildId: string;
  reading: ContextUsageReading;
  previous: ContextAlertState | null;
  now: number;
  /** Resolved role, not the user-supplied display name. */
  agent?: string;
}): ContextEvaluation {
  const { runningChildId, reading, previous, now } = params;
  const stale = isContextUsageStale(reading, now);

  const baseState: ContextAlertState = {
    version: 1,
    runningChildId,
    modelId: reading.modelId,
    contextWindow: reading.contextWindow,
    level: "none",
    updatedAt: now,
    ...(params.agent && SPECIALIST_AGENT_NAMES.has(params.agent)
      ? { thresholdPolicy: "specialist-tokens" as const } : {}),
  };

  const unknownResult = (reason: "unknown" | "stale"): ContextEvaluation => ({
    action: "none",
    reason,
    state: previous ?? { ...baseState },
    reading,
    stale,
    stateChanged: false,
  });

  if (reading.tokens == null || reading.percent == null) return unknownResult("unknown");
  if (stale) return unknownResult("stale");

  const modelChanged = previous != null && (
    !sameModelKey(previous, reading) || previous.thresholdPolicy !== baseState.thresholdPolicy
  );
  const workingState: ContextAlertState = modelChanged || previous == null
    ? { ...baseState }
    : { ...previous };

  const persist = (level: ContextAlertLevel): ContextAlertState => ({
    ...workingState,
    level,
    updatedAt: now,
  });

  const thresholds = contextThresholds(reading, params.agent);
  if (thresholds.value! < thresholds.rearm) {
    const level: ContextAlertLevel = "none";
    const state = persist(level);
    return {
      action: "none",
      reason: workingState.level === "none" ? "below-threshold" : "rearmed",
      state,
      reading,
      stale: false,
      stateChanged: state.level !== previous?.level || modelChanged,
    };
  }

  if (thresholds.value! >= thresholds.urgent) {
    if (workingState.level === "urgent" && !modelChanged) {
      return { action: "none", reason: "deduped", state: { ...workingState, updatedAt: now }, reading, stale: false, stateChanged: false };
    }
    return {
      action: "urgent",
      reason: modelChanged ? "model-changed" : "escalated",
      state: persist("urgent"),
      reading,
      stale: false,
      stateChanged: true,
    };
  }

  if (thresholds.value! >= thresholds.warning) {
    if (workingState.level !== "none" && !modelChanged) {
      return { action: "none", reason: "deduped", state: { ...workingState, updatedAt: now }, reading, stale: false, stateChanged: false };
    }
    return {
      action: "warning",
      reason: modelChanged ? "model-changed" : "first-observation",
      state: persist("warning"),
      reading,
      stale: false,
      stateChanged: true,
    };
  }

  // Between the role's rearm and warning thresholds, preserve dedup state.
  return {
    action: "none",
    reason: "below-threshold",
    state: { ...workingState, updatedAt: now },
    reading,
    stale: false,
    stateChanged: modelChanged,
  };
}

export function getSubagentContextStateFile(artifactDir: string, runningChildId: string): string {
  return join(artifactDir, "subagent-context", `${runningChildId}.json`);
}

function validateContextAlertState(value: unknown, expectedRunningChildId: string): ContextAlertState | null {
  if (!isRecord(value)) return null;
  if (value.version !== 1) return null;
  if (value.runningChildId !== expectedRunningChildId) return null;
  if (typeof value.level !== "string" || !KNOWN_LEVELS.has(value.level as ContextAlertLevel)) return null;
  if (typeof value.modelId !== "string" || !value.modelId.trim() || value.modelId.length > MAX_MODEL_ID_LENGTH) return null;
  if (!isNonNegativeFinite(value.contextWindow) || value.contextWindow <= 0) return null;
  if (!isNonNegativeFinite(value.updatedAt)) return null;
  if (value.thresholdPolicy !== undefined && value.thresholdPolicy !== "specialist-tokens") return null;

  return {
    version: 1,
    runningChildId: expectedRunningChildId,
    modelId: value.modelId,
    contextWindow: value.contextWindow,
    level: value.level as ContextAlertLevel,
    updatedAt: value.updatedAt,
    ...(value.thresholdPolicy === "specialist-tokens" ? { thresholdPolicy: "specialist-tokens" as const } : {}),
  };
}

/** Read persisted dedup state. Missing, corrupt, oversized, or foreign state reads as null. */
export function readContextAlertState(stateFile: string, expectedRunningChildId: string): ContextAlertState | null {
  if (!existsSync(stateFile)) return null;

  try {
    if (statSync(stateFile).size > MAX_CONTEXT_STATE_BYTES) return null;
    return validateContextAlertState(JSON.parse(readFileSync(stateFile, "utf8")), expectedRunningChildId);
  } catch {
    return null;
  }
}

/** Atomically persist dedup state. Bounded payload, temp file + rename. */
export function writeContextAlertState(stateFile: string, state: ContextAlertState): void {
  const dir = dirname(stateFile);
  mkdirSync(dir, { recursive: true });
  const tempFile = join(dir, `${state.runningChildId}.json.${process.pid}.tmp`);

  try {
    writeFileSync(tempFile, `${JSON.stringify(state)}\n`, "utf8");
    renameSync(tempFile, stateFile);
  } catch (error) {
    try {
      unlinkSync(tempFile);
    } catch {
      // Best-effort cleanup; preserve the original write/rename failure.
    }
    throw error;
  }
}

function compactTokens(tokens: number): string {
  if (tokens < 1_000) return String(tokens);
  if (tokens < 10_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return `${Math.round(tokens / 1_000)}k`;
}

function compactWindow(contextWindow: number): string {
  if (contextWindow >= 1_000_000) return `${(contextWindow / 1_000_000).toFixed(1)}M`;
  return `${Math.round(contextWindow / 1_000)}k`;
}

function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength - 1)}…`;
}

/** Bounded, human-readable alert delivered to the parent session. */
export function formatContextAlert(params: {
  name: string;
  level: Exclude<ContextAlertLevel, "none">;
  reading: ContextUsageReading;
}): string {
  const { name, level, reading } = params;
  const boundedName = truncate(name.replace(/\s+/g, " ").trim() || "subagent", 60);
  const percent = reading.percent == null ? "unknown" : `${Math.floor(reading.percent)}%`;
  const usage = reading.tokens == null
    ? `context usage is unknown`
    : `${percent} of ${compactWindow(reading.contextWindow)} context (${compactTokens(reading.tokens)} tokens)`;

  // The action belongs to the parent, and it must survive truncation: build the
  // essential sentence first, then append the model id only with leftover room.
  const guidance = level === "urgent"
    ? "Continuity decision required: request a checkpoint from this child now, then decide whether it can continue. No automatic compaction or replacement is performed."
    : "Request a checkpoint from this child before assigning further large work. No automatic compaction or replacement is performed.";
  const core = `Context ${level} for subagent "${boundedName}": ${usage}. ${guidance}`;

  if (core.length >= MAX_CONTEXT_ALERT_LENGTH) return truncate(core, MAX_CONTEXT_ALERT_LENGTH);
  const model = reading.modelId === "unknown" ? "" : ` Model: ${reading.modelId}.`;
  const room = MAX_CONTEXT_ALERT_LENGTH - core.length;
  if (!model || room <= 1) return core;
  return core + truncate(model, room);
}
