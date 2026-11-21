/**
 * Saved-sandbox loadout schema, trimmed from pi `pi-extension/subagents/session.ts`
 * @ 747e11b to what `coordination.ts` imports. Session seeding, loadout
 * sidecars and markers, the name registry and session-file utilities are not
 * ported: omp owns transcript revival and tool restriction.
 */

/**
 * A snapshot of everything needed to reconstruct a subagent's sandbox when its
 * session is later resumed via `subagent_message({ sessionId })`.
 *
 * Written next to the session file as `<sessionFile>.loadout.json` at spawn
 * time. Resume replays this exact snapshot so the reincarnated process gets the
 * same `--no-extensions` + `--tools` restriction, model, identity, spawn
 * whitelist, cwd, and config dir it originally ran with — instead of falling
 * back to pi's default (all global extensions + full toolset). Storing the
 * resolved loadout (rather than re-deriving from the agent `.md` by name) keeps
 * resume faithful even if the agent definition is later edited, moved, or
 * deleted.
 */
export interface SubagentLoadout {
  /** Agent profile name (for PI_SUBAGENT_AGENT); null for agentless spawns. */
  agent: string | null;
  /** The `--tools` allowlist string, or null when the spawn was unrestricted. */
  toolAllowlist: string | null;
  /** Model id (without thinking suffix), or null to use the session default. */
  model: string | null;
  /** Thinking level appended to the model as `model:level`, or null. */
  thinking: string | null;
  /** How the identity text was applied: append/replace, or null. */
  systemPromptMode: "append" | "replace" | null;
  /** The system-prompt/identity text, only when it lived in the system prompt. */
  identity: string | null;
  /** Agents this subagent was allowed to spawn (for PI_SUBAGENT_ALLOWED). */
  spawnable: string[] | null;
  /** Whether the agent auto-exits (informational; resume forces autonomous). */
  autoExit: boolean;
  /** Working directory the subagent ran in, or null. */
  cwd: string | null;
  /** PI_CODING_AGENT_DIR the subagent resolved config/extensions from, or null. */
  agentDir: string | null;
}

/** Path of the loadout sidecar written next to a subagent session file. */


/**
 * Strict validation for managed handover/resume paths. A legacy or malformed
 * snapshot (notably `{}`) would otherwise replay as an unrestricted child with
 * global extensions and the full toolset. Managed paths must fail closed when
 * they cannot prove the exact saved sandbox; unmanaged resume keeps its legacy
 * best-effort behavior.
 */
const LOADOUT_THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/**
 * Strict full-shape validation for an authoritative saved sandbox. Missing
 * keys, absent values, wrong types, unknown thinking levels, or bad spawn/tool
 * lists are rejected. Explicit `null` is valid only for the nullable values
 * documented on `SubagentLoadout`; callers decide whether a null loadout is
 * supported for their path (fresh owner refuses it, worker inventory may carry
 * null but managed resume refuses it).
 */
export function isCompleteSubagentLoadout(loadout: unknown): loadout is SubagentLoadout {
  if (!loadout || typeof loadout !== "object" || Array.isArray(loadout)) return false;
  const record = loadout as Record<string, unknown>;
  const has = (key: string) => Object.prototype.hasOwnProperty.call(record, key);
  const nonEmptyString = (value: unknown) => typeof value === "string" && value.trim() !== "";
  const nullableNonEmptyString = (value: unknown) => value === null || nonEmptyString(value);
  const nullableStringList = (value: unknown) =>
    value === null ||
    (Array.isArray(value) && value.every((entry) => nonEmptyString(entry)));
  return (
    has("agent") &&
    has("toolAllowlist") &&
    has("model") &&
    has("thinking") &&
    has("systemPromptMode") &&
    has("identity") &&
    has("spawnable") &&
    has("autoExit") &&
    has("cwd") &&
    has("agentDir") &&
    nullableNonEmptyString(record.agent) &&
    (record.toolAllowlist === null || nonEmptyString(record.toolAllowlist)) &&
    nullableNonEmptyString(record.model) &&
    (record.thinking === null ||
      (typeof record.thinking === "string" && LOADOUT_THINKING_LEVELS.has(record.thinking))) &&
    (record.systemPromptMode === null ||
      record.systemPromptMode === "append" ||
      record.systemPromptMode === "replace") &&
    nullableNonEmptyString(record.identity) &&
    nullableStringList(record.spawnable) &&
    typeof record.autoExit === "boolean" &&
    nullableNonEmptyString(record.cwd) &&
    nullableNonEmptyString(record.agentDir)
  );
}
