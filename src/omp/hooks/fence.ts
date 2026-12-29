import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import {
  canDispatch,
  claimWorkerShutdownSend,
  evaluateMandate,
  isExecutionFenced,
  recordWorkerShutdown,
  type ImplementationState,
  type OwnerLease,
} from "../../core/coordination.ts";
import { findChainForSession, readSuccessionRecord, type SuccessionState } from "../../core/succession.ts";
import { hasOpenUnspawnedReservation } from "../actions/establish.ts";
import type { Runtime } from "../extension.ts";
import type { BlockResult, ExtensionContext, JsonSchema, ToolCallEvent } from "../host.ts";
import { findCallerImplementation, findCommittedLaunch, supervisedImplementations } from "../registry.ts";
import { block, errorMessage } from "../results.ts";
import { pendingStopDelivery } from "../stop-message.ts";
import { SUBAGENT_ADOPT_PARAMETERS, SUBAGENT_HANDOVER_PARAMETERS, SUBAGENT_READY_PARAMETERS } from "../schema.ts";
import { briefPath, findBoundScribe, type BriefingRecord } from "../succession-brief.ts";
import type { HookHandler } from "./index.ts";
import { noteRelayClaim } from "./relay-result.ts";

/** omp read-only tools, mapped onto the core's pi name `read` (invariant 5). */
const OMP_READ_ONLY_TOOLS: Record<string, true> = { read: true, grep: true, glob: true, wait: true };

/** Reconcile is scope-free: any other key refuses the exception (pi `RECONCILE_INPUT_KEYS`, minus `coordination_dir`, invariant 1). */
const RECONCILE_INPUT_KEYS: Record<string, true> = {
  action: true,
  implementation: true,
  expected_revision: true,
  expected_digest: true,
};

const AGENT_TARGET = /^agent:\/\/([^/?#]+)$/;
const PROC_KILL_TARGET = /^proc:\/\/([^/?#]+)\/kill$/;

/**
 * Extension tools omp also runs as bash tool commands, either as
 * `<tool> -j '<json>'` or with positionals and `--kebab-case value` flags.
 * `positionals` lists the parameters in the order of the tool's `--help` Usage
 * line.
 */
const BASH_TOOL_COMMANDS: Record<string, { parameters: JsonSchema; positionals: readonly string[] }> = {
  subagent_handover: { parameters: SUBAGENT_HANDOVER_PARAMETERS, positionals: ["action"] },
  subagent_ready: { parameters: SUBAGENT_READY_PARAMETERS, positionals: ["handover_id", "generation", "checkpoint"] },
  subagent_adopt: { parameters: SUBAGENT_ADOPT_PARAMETERS, positionals: ["token"] },
};

/**
 * Exactly one bash tool command with one single-quoted JSON argument, so the
 * shell expands nothing. Chaining, redirects, substitutions, newlines and extra
 * words fail to match.
 */
const BASH_TOOL_COMMAND = /^\s*([a-z_]+)\s+(?:-j|--json)\s+'([^']*)'\s*$/;

/**
 * One word of the flag form: single-quoted, or bare from characters the shell
 * never expands. A word must end at a blank or at the end, so anything else
 * (double quotes, `$`, operators, globs, an unquoted newline) stops the scan.
 */
const BASH_WORD = /[ \t]*(?:'([^']*)'|([A-Za-z0-9._:/@%+=,-]+))(?=[ \t]|$)[ \t]*/y;

/**
 * The call the fence decides on. A bash command that is exactly one extension
 * tool command, in JSON or flag form, is a call of that tool with its
 * arguments as input; any other call, including a command that mixes `-j` with
 * flags, is itself. (`write xd://<tool>` devices ended in omp 19.1.0, so
 * neither supported omp has them.)
 */
interface EffectiveCall {
  toolName: string;
  input: Record<string, unknown>;
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {}
  return null;
}

/** The words of `command` as the shell would pass them, or null when it could do anything more than that. */
function bashWords(command: string): { text: string; quoted: boolean }[] | null {
  const words: { text: string; quoted: boolean }[] = [];
  BASH_WORD.lastIndex = 0;
  while (BASH_WORD.lastIndex < command.length) {
    const match = BASH_WORD.exec(command);
    if (!match) return null;
    words.push({ text: match[1] ?? match[2], quoted: match[1] !== undefined });
  }
  return words;
}

/**
 * The flag form. Positionals lead and are either all of the tool's or none;
 * flags name string or number parameters, each with one value, none twice.
 * Values omp could read as something else (`@FILE`, `-`, `--…`) are refused.
 */
function flagCommand(command: string): EffectiveCall | undefined {
  const words = bashWords(command);
  const name = words?.[0];
  if (!words || !name || name.quoted || !Object.hasOwn(BASH_TOOL_COMMANDS, name.text)) return undefined;
  const { parameters, positionals } = BASH_TOOL_COMMANDS[name.text];
  const properties = parameters.properties as Record<string, JsonSchema>;
  const input: Record<string, unknown> = {};
  const assign = (key: string, value: string): boolean => {
    if (!Object.hasOwn(properties, key) || Object.hasOwn(input, key)) return false;
    const { type } = properties[key];
    if (type !== "string" && type !== "number") return false;
    if (value === "-" || value.startsWith("--") || value.startsWith("@")) return false;
    input[key] = type === "number" && /^\d+$/.test(value) ? Number(value) : value;
    return true;
  };
  let next = 1;
  for (; next < words.length && !words[next].text.startsWith("-"); next += 1) {
    const key = positionals[next - 1];
    if (key === undefined || !assign(key, words[next].text)) return undefined;
  }
  if (next !== 1 && next !== positionals.length + 1) return undefined;
  for (; next < words.length; next += 2) {
    const flag = words[next];
    const value = words[next + 1];
    if (flag.quoted || !/^--[a-z]+(-[a-z]+)*$/.test(flag.text) || !value) return undefined;
    if (!value.quoted && value.text.startsWith("-")) return undefined;
    if (!assign(flag.text.slice(2).replaceAll("-", "_"), value.text)) return undefined;
  }
  return { toolName: name.text, input };
}

function bashToolCommand(command: unknown): EffectiveCall | undefined {
  if (typeof command !== "string") return undefined;
  const match = BASH_TOOL_COMMAND.exec(command);
  if (!match) return flagCommand(command);
  if (!Object.hasOwn(BASH_TOOL_COMMANDS, match[1])) return undefined;
  const input = parseObject(match[2]);
  return input ? { toolName: match[1], input } : undefined;
}

function effectiveCall(event: ToolCallEvent): EffectiveCall {
  if (event.toolName === "bash") {
    return bashToolCommand(event.input.command) ?? { toolName: "bash", input: event.input };
  }
  return { toolName: event.toolName, input: event.input };
}

/** The tool name passed to core `canDispatch`. */
function dispatchToolName(call: EffectiveCall): string {
  return Object.hasOwn(OMP_READ_ONLY_TOOLS, call.toolName) ? "read" : call.toolName;
}

/** omp's dispatch tools: spawning, steering/resuming, and handover acknowledgement (pi `index.ts` 5614). */
function isDispatchCall(call: EffectiveCall): boolean {
  if (call.toolName === "task" || call.toolName === "subagent_ready" || call.toolName === "subagent_handover") {
    return true;
  }
  return call.toolName === "write" && typeof call.input?.path === "string" && call.input.path.startsWith("agent://");
}

/** Exact durable owner identity (invariant 2): session file and `ctx.agent.id`. */
function holdsExactLease(ctx: ExtensionContext, lease: OwnerLease): boolean {
  const sessionFile = ctx.sessionManager.getSessionFile();
  return !!sessionFile && resolve(sessionFile) === resolve(lease.sessionFile) && lease.runtimeId === ctx.agent.id;
}

/** pi `isExactOwnerActionInvocation`, addressed by `implementation` only (invariant 1). */
function isExactOwnerStatusOrReconcile(call: EffectiveCall, state: ImplementationState, lease: OwnerLease): boolean {
  const input = call.input;
  if (call.toolName !== "subagent_handover" || !input) return false;
  if (input.action !== "status" && input.action !== "reconcile") return false;
  if (typeof input.implementation !== "string" || input.implementation.trim() !== state.implementationId) return false;
  if (!state.owner || state.owner.generation !== lease.generation) return false;
  if (input.action === "reconcile") {
    if (state.owner.status !== "active") return false;
    if (!Number.isInteger(input.expected_revision) || (input.expected_revision as number) < 1) return false;
    if (typeof input.expected_digest !== "string" || !/^[0-9a-f]{64}$/.test(input.expected_digest)) return false;
    return Object.keys(input).every((key) => Object.hasOwn(RECONCILE_INPUT_KEYS, key));
  }
  return ["active", "retiring", "pending_adoption"].includes(state.owner.status);
}

/**
 * While stopped, the exact owner may relay the stop to its own running workers
 * (invariant 4): `write agent://<workerId>` once per run through the core
 * claim, or `write proc://<workerId>/kill`. Returns undefined when the call is
 * not such a relay, so the ordinary fence decides.
 */
function stopRelay(
  call: EffectiveCall,
  state: ImplementationState,
  coordinationDir: string,
  toolCallId: string,
): BlockResult | "allow" | undefined {
  const path = call.toolName === "write" ? call.input?.path : undefined;
  if (typeof path !== "string") return undefined;
  const kill = PROC_KILL_TARGET.exec(path);
  const message = AGENT_TARGET.exec(path);
  const targetId = kill?.[1] ?? message?.[1];
  if (!targetId) return undefined;
  const worker = state.workers[targetId];
  if (!worker || worker.status !== "running") return undefined;
  if (kill) return "allow";
  const refused = (reason: string) =>
    block(`Stop relay to worker "${targetId}" refused: ${reason} One shutdown message per worker run.`);
  try {
    // `agent://<id>` addresses the omp agent whose runtime id is `<id>`
    // (invariant 3). A same-run record that no longer names that runtime is a
    // changed target: neither the old address nor the new identity is used,
    // and the refusal is recorded against the current record, as pi did.
    if (worker.runtimeId !== targetId) {
      recordWorkerShutdown({
        coordinationDir,
        implementationId: state.implementationId,
        workerId: worker.workerId,
        runId: worker.runId,
        state: "not_sent",
        targetSessionFile: worker.sessionFile,
        expectedSessionFile: worker.sessionFile,
        expectedRuntimeId: worker.runtimeId,
        error: `worker target changed after the stop snapshot (runtime ${worker.runtimeId}, address ${targetId}); no shutdown message was sent`,
      });
      return refused("the worker target identity changed after the stop snapshot.");
    }
    // The claim re-reads under the registry lock and refuses a run or target
    // that changed since this read, and any already-sent or terminal run.
    const claim = claimWorkerShutdownSend({
      coordinationDir,
      implementationId: state.implementationId,
      workerId: worker.workerId,
      runId: worker.runId,
      expectedSessionFile: worker.sessionFile,
      expectedRuntimeId: targetId,
    });
    if (claim.claimed) {
      // The `tool_result` of this same call records delivered/failed (relay-result.ts).
      noteRelayClaim(toolCallId, { implementationId: state.implementationId, workerId: worker.workerId, runId: worker.runId });
      return "allow";
    }
    return refused(`${claim.reason}.`);
  } catch (error) {
    return refused(errorMessage(error));
  }
}

function fenceWorker(call: EffectiveCall, state: ImplementationState, workerId: string): BlockResult | void {
  const worker = state.workers[workerId];
  if (!worker || worker.status !== "running") {
    return block("This worker run is already recorded as finished; stop rather than mutating the implementation.");
  }
  if (!isDispatchCall(call)) return;
  const handoverBlocking = state.handover?.phase === "prepared" || state.handover?.phase === "committed";
  const canDispatchNow =
    !!state.owner &&
    state.owner.generation === worker.ownerGeneration &&
    state.owner.status === "active" &&
    !handoverBlocking &&
    !isExecutionFenced(state);
  if (canDispatchNow) return;
  return block(
    `This worker belongs to generation ${worker.ownerGeneration}, which is no longer the dispatching owner. ` +
      "Keep doing your assigned tool work but do not spawn/steer/resume agents or acknowledge handovers.",
  );
}

/**
 * Which owner fence holds: durable stop, a prepared handover (before or after
 * the checkpoint acknowledgement), or a closed mandate gate. Null when none
 * of those is what fences the owner.
 */
function ownerFence(state: ImplementationState): "stop" | "prepared" | "acknowledged" | "mandate" | null {
  if (isExecutionFenced(state)) return "stop";
  if (state.handover?.phase === "prepared") return state.handover.readyAck ? "acknowledged" : "prepared";
  if (state.owner?.status === "active" && !evaluateMandate(state).dispatchAllowed) return "mandate";
  return null;
}

/**
 * The real path `path` would be written at: the nearest existing ancestor with
 * its symlinks resolved, plus the components that do not exist yet. Null when
 * an existing component cannot be resolved (for example a dangling symlink,
 * whose write would land wherever it points).
 */
function realTarget(path: string): string | null {
  const missing: string[] = [];
  let existing = path;
  for (;;) {
    try {
      lstatSync(existing);
      break;
    } catch {
      const parent = dirname(existing);
      if (parent === existing) return null;
      missing.unshift(basename(existing));
      existing = parent;
    }
  }
  try {
    return join(realpathSync(existing), ...missing);
  } catch {
    return null;
  }
}

/** Strictly inside `dir`, lexically and after resolving symlinks (no `..` escape, no link out). */
function isInsideDir(dir: string, target: string): boolean {
  const inside = (from: string, to: string) => {
    const rel = relative(from, to);
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  };
  if (!inside(dir, target)) return false;
  const realDir = realTarget(dir);
  const real = realTarget(target);
  return !!realDir && !!real && inside(realDir, real);
}

/** Header lines of a hashline `edit` input: `[PATH#TAG]`. */
const EDIT_HEADER = /^\[(.+)#[0-9A-Za-z]+\]\s*$/;

/**
 * Every file path a `write`/`edit` call touches, or null when one cannot be
 * determined (an internal URL, a `~` path, an `MV` rename, no path at all).
 */
function fileTargets(call: EffectiveCall, cwd: string): string[] | null {
  const input = call.input;
  if (!input || (call.toolName !== "write" && call.toolName !== "edit")) return null;
  const raw: string[] = [];
  if (typeof input.path === "string") raw.push(input.path);
  if (call.toolName === "edit" && typeof input.input === "string") {
    for (const line of input.input.split("\n")) {
      if (/^MV\s/.test(line)) return null;
      const header = EDIT_HEADER.exec(line);
      if (header) raw.push(header[1]);
    }
  }
  if (raw.length === 0) return null;
  if (raw.some((path) => path.includes("://") || path.startsWith("~"))) return null;
  return raw.map((path) => resolve(cwd, path));
}

/**
 * The checkpoint directory the fenced exact owner may still write and edit,
 * or null when no owner fence holds, the handover is acknowledged, or the
 * implementation has no `checkpointDir`.
 */
export function checkpointWritesOpen(state: ImplementationState): string | null {
  const fenced = ownerFence(state);
  if (!fenced || fenced === "acknowledged") return null;
  return state.checkpointDir;
}

/**
 * What the fenced exact current owner may still do (retro finding 2): message
 * its supervisor, and save narrative checkpoints inside the implementation's
 * `checkpointDir`. The supervisor is the owner's direct parent (establishment
 * and adoption only bind direct children of the supervisor session), so its
 * address is `agent://<ctx.agent.parentId>`. Messages to any other agent stay
 * fenced. File writes stop once a prepared handover's checkpoint is acknowledged.
 */
function fencedOwnerAllowance(ctx: ExtensionContext, call: EffectiveCall, state: ImplementationState): boolean {
  const fenced = ownerFence(state);
  if (!fenced) return false;
  const path = call.toolName === "write" ? call.input?.path : undefined;
  if (typeof path === "string") {
    const message = AGENT_TARGET.exec(path);
    if (message) return !!ctx.agent.parentId && message[1] === ctx.agent.parentId;
  }
  const dir = checkpointWritesOpen(state);
  if (!dir) return false;
  const targets = fileTargets(call, ctx.cwd);
  return !!targets && targets.every((target) => isInsideDir(dir, target));
}

/**
 * The surface `fencedOwnerAllowance` still admits, appended to an owner's
 * refusal so a fenced owner does not conclude every write is blocked. Null
 * when no owner fence holds.
 */
function fencedOwnerAllowanceText(ctx: ExtensionContext, state: ImplementationState): string | null {
  const fenced = ownerFence(state);
  if (!fenced) return null;
  const allowed: string[] = [];
  if (ctx.agent.parentId) allowed.push(`messages to your supervisor with write agent://${ctx.agent.parentId}`);
  const dir = checkpointWritesOpen(state);
  if (dir) allowed.push(`the write and edit tools on files inside ${dir}`);
  if (allowed.length === 0) return null;
  return `Still allowed while fenced: ${allowed.join("; ")}.${dir ? " bash writes stay refused, even inside that directory." : ""}`;
}

/** Supervisor actions frozen from `preparing` until the attempt is claimed or fails. */
const SUCCESSION_FROZEN_ACTIONS: Record<string, true> = {
  establish: true,
  mandate: true,
  record: true,
  stop: true,
  restart: true,
  recover: true,
  commit: true,
};

/** `prepare`, `cancel`, `status` and `reconcile` deliberately stay open. */
const SUCCESSION_FROZEN_STATES: Partial<Record<SuccessionState, true>> = {
  preparing: true,
  briefing: true,
  launching: true,
};

/** Supervisor actions frozen while the attempt is `armed`: new dispatch only. */
const SUCCESSION_ARMED_FROZEN_ACTIONS: Record<string, true> = {
  establish: true,
  mandate: true,
  restart: true,
};

/**
 * The agents a `task` call spawns (decision D3): `input.agent`, or each
 * `input.tasks[i].agent` falling back to `input.agent`; an absent agent counts
 * as the default agent `task`. Null when the call names no work or has no known
 * shape, which the armed freeze refuses.
 */
function taskAgents(input: Record<string, unknown> | null): string[] | null {
  if (!input) return null;
  const fallback = input.agent === undefined ? "task" : input.agent;
  if (typeof fallback !== "string" || !fallback.trim()) return null;
  const tasks = input.tasks;
  if (tasks === undefined) {
    if (!Object.hasOwn(input, "task") && !Object.hasOwn(input, "agent")) return null;
    return [fallback];
  }
  if (!Array.isArray(tasks) || tasks.length === 0) return null;
  const agents: string[] = [];
  for (const entry of tasks) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const raw = (entry as Record<string, unknown>).agent;
    const agent = raw === undefined ? fallback : raw;
    if (typeof agent !== "string" || !agent.trim()) return null;
    agents.push(agent);
  }
  return agents;
}

/**
 * The armed phase of the succession freeze for a `task` call. Every spawned
 * agent must clear a quiet-point blocker: a committed owner launch of this
 * supervisor or an open unspawned establish reservation opened before arming.
 * Anything else is new work that would hold the quiet point, so it is refused.
 * An unreadable registry or reservation fails closed.
 */
function armedTaskFreeze(
  ctx: ExtensionContext,
  runtime: Runtime,
  chain: string,
  call: EffectiveCall,
): BlockResult | undefined {
  const refusal =
    `Succession chain "${chain}" is armed: a task call that starts new work is frozen for this supervisor ` +
    "until the succession is claimed or fails. Only the spawn of a committed owner handover or of an " +
    "establish reservation opened before arming may pass.";
  const agents = taskAgents(call.input);
  if (!agents) return block(`${refusal} This call names no spawned agent.`);
  let exempt: boolean;
  try {
    exempt = agents.every(
      (agent) =>
        findCommittedLaunch(ctx, runtime.coordinationDir, agent, "armed succession freeze") !== null ||
        hasOpenUnspawnedReservation(ctx, runtime.coordinationDir, agent),
    );
  } catch (error) {
    return block(`Succession chain "${chain}" is armed: the owner launch check failed. ${errorMessage(error)}`);
  }
  if (exempt) return undefined;
  return block(refusal);
}

/**
 * The succession freeze, in two phases. While this main session's chain is
 * `preparing`, `briefing` or `launching`, its mutating supervisor actions are
 * refused with a reason naming the chain and state. While it is `armed`, only
 * new dispatch is refused — `establish`, `mandate` and `restart`, and any
 * `task` call whose spawned agents do not all clear a quiet-point blocker —
 * with a reason naming the chain and `armed`; stop and steering actions stay
 * open. Runs before the supervisor early return and also when no registry is
 * found, so `establish` of a brand-new id is covered.
 */
function successionFreeze(
  ctx: ExtensionContext,
  runtime: Runtime,
  call: EffectiveCall,
): BlockResult | undefined {
  if (ctx.agent.kind !== "main") return undefined;
  const input = call.input;
  const action = input && typeof input.action === "string" ? input.action : undefined;
  const handoverCall =
    call.toolName === "subagent_handover" &&
    action !== undefined &&
    (Object.hasOwn(SUCCESSION_FROZEN_ACTIONS, action) || Object.hasOwn(SUCCESSION_ARMED_FROZEN_ACTIONS, action));
  const taskCall = call.toolName === "task";
  if (!handoverCall && !taskCall) return undefined;
  let state: SuccessionState | null | undefined;
  let chain: string | null;
  try {
    chain = findChainForSession(runtime.coordinationDir, ctx.sessionManager.getSessionId());
    if (!chain) return undefined;
    state = readSuccessionRecord(runtime.coordinationDir, chain)?.succession?.state;
  } catch (error) {
    return block(`Succession record unreadable; refusing to run tools. ${errorMessage(error)}`);
  }
  if (!state) return undefined;
  if (Object.hasOwn(SUCCESSION_FROZEN_STATES, state)) {
    if (!handoverCall || action === undefined || !Object.hasOwn(SUCCESSION_FROZEN_ACTIONS, action)) return undefined;
    return block(
      `Succession chain "${chain}" is ${state}: action "${action}" is frozen for the old supervisor until the ` +
        "succession is claimed or fails. prepare, cancel, status and reconcile stay open.",
    );
  }
  if (state !== "armed") return undefined;
  if (handoverCall) {
    if (action === undefined || !Object.hasOwn(SUCCESSION_ARMED_FROZEN_ACTIONS, action)) return undefined;
    return block(
      `Succession chain "${chain}" is armed: action "${action}" is frozen for this supervisor until the ` +
        "succession is claimed or fails. stop, prepare, cancel, status, reconcile, record, commit and recover stay open.",
    );
  }
  return armedTaskFreeze(ctx, runtime, chain, call);
}

/**
 * A `succession-scribe` session may read. A bound scribe may `write` its brief
 * path and nothing else; an unbound one is refused every mutating tool. Every
 * other mutating tool — `edit`, `bash`, `task`, extension tools — is refused,
 * naming the brief path when one is bound. Gate on the
 * agent name first so no other session scans the succession records.
 */
function fenceScribe(
  ctx: ExtensionContext,
  runtime: Runtime,
  call: EffectiveCall,
): BlockResult | undefined {
  if (ctx.agent.kind !== "sub" || ctx.agent.name !== "succession-scribe") return undefined;
  const sessionFile = ctx.sessionManager.getSessionFile();
  // An unpersisted session has no file to match against a binding: it is
  // treated exactly like an unbound scribe (read-only only), never fail open.
  let bound: BriefingRecord | null = null;
  if (sessionFile) {
    try {
      bound = findBoundScribe(runtime.coordinationDir, ctx.agent.id, sessionFile);
    } catch (error) {
      return block(`Succession record unreadable; refusing scribe tools. ${errorMessage(error)}`);
    }
  }
  const readOnly = Object.hasOwn(OMP_READ_ONLY_TOOLS, call.toolName);
  if (!bound) {
    if (readOnly) return undefined;
    return block(
      "This succession-scribe session is not bound to a briefing attempt: read-only tools are available, " +
        "but every mutating tool is refused. Only the bound scribe may write the succession brief.",
    );
  }
  if (readOnly) return undefined;
  const allowed = briefPath(
    runtime.coordinationDir,
    bound.chain,
    bound.record.succession?.fromTerm ?? bound.record.current.term,
  );
  if (
    call.toolName === "write" &&
    typeof call.input?.path === "string" &&
    resolve(ctx.cwd, call.input.path) === resolve(allowed)
  ) {
    return undefined;
  }
  return block(
    `The succession scribe may only write the succession brief at ${allowed}. ` +
      `Tool "${call.toolName}" is refused for the bound scribe session.`,
  );
}

/**
 * Unattended runs ask the user only in the completion report: while a marked
 * implementation runs, questions are decided and recorded, or held for the
 * completion report. The main session's `ask` is refused while any
 * implementation it supervises was established with `defer_user_questions`
 * and is not yet stopped. A successor supervisor inherits the fence through
 * the chain. Subagents and implementations without the marker are never
 * affected.
 */
function fenceSupervisorAsk(ctx: ExtensionContext, runtime: Runtime, call: EffectiveCall): BlockResult | undefined {
  if (ctx.agent.kind !== "main" || call.toolName !== "ask") return undefined;
  const running: string[] = [];
  try {
    for (const state of supervisedImplementations(ctx, runtime.coordinationDir, "ask fence")) {
      if (state.deferUserQuestions && !isExecutionFenced(state)) running.push(state.implementationId);
    }
  } catch (error) {
    return block(`Coordination registry unreadable; refusing ask. ${errorMessage(error)}`);
  }
  if (running.length === 0) return undefined;
  return block(
    `This unattended run defers user questions: ${running.join(", ")} still running. ` +
      "Decide the open choice yourself and record it, or hold the question for the completion report.",
  );
}

/**
 * While a durable stop awaits delivery evidence, the supervisor's only write
 * to the owner is the exact stop message the `stop` action issued. A paraphrase
 * would be reported delivered by the host but record no shutdown evidence,
 * leaving the stop unresolved; the refusal quotes the exact message instead.
 * Owners of implementations without a stop, and every write once any shutdown
 * evidence exists, are unaffected.
 */
function fenceStopParaphrase(ctx: ExtensionContext, runtime: Runtime, call: EffectiveCall): BlockResult | undefined {
  if (ctx.agent.kind !== "main" || call.toolName !== "write") return undefined;
  const path = call.input?.path;
  const content = call.input?.content;
  if (typeof path !== "string" || typeof content !== "string" || !path.startsWith("agent://")) return undefined;
  try {
    for (const state of supervisedImplementations(ctx, runtime.coordinationDir, "stop paraphrase fence")) {
      const pending = pendingStopDelivery(state);
      if (!pending || pending.target !== path) continue;
      if (content === pending.message) return undefined;
      return block(
        `Implementation "${state.implementationId}" has an undelivered stop: only its exact stop message may be ` +
          `sent to ${path}. Send this exact content to ${path}:\n${pending.message}`,
      );
    }
  } catch (error) {
    return block(`Coordination registry unreadable; refusing to run tools. ${errorMessage(error)}`);
  }
  return undefined;
}

/**
 * Ownership and stop fence for every tool call (pi `index.ts` 5551–5697).
 * Unmanaged sessions and the supervisor pass (invariant 8); an unreadable
 * registry blocks (fail closed).
 */
export const fence: HookHandler<"tool_call"> = (event, ctx, runtime) => {
  const call = effectiveCall(event);
  const frozen = successionFreeze(ctx, runtime, call);
  if (frozen) return frozen;
  const scribe = fenceScribe(ctx, runtime, call);
  if (scribe) return scribe;
  const ask = fenceSupervisorAsk(ctx, runtime, call);
  if (ask) return ask;
  const paraphrase = fenceStopParaphrase(ctx, runtime, call);
  if (paraphrase) return paraphrase;
  let found;
  try {
    found = findCallerImplementation(ctx, runtime.coordinationDir);
  } catch (error) {
    return block(`Coordination registry unreadable; refusing to run tools. ${errorMessage(error)}`);
  }
  if (!found || found.caller === "supervisor") return;
  const { state } = found;
  if (found.caller === "worker") return fenceWorker(call, state, found.workerId ?? "");

  // A retired owner holds an older generation: core `canDispatch` refuses it as
  // stale (pi blocks every tool for a stale owner, read-only included).
  const lease =
    found.caller === "retired-owner"
      ? found.retiredLease
      : found.caller === "current-owner"
        ? state.owner
        : state.handover?.toOwner;
  if (!lease) return block("Managed owner lease is missing; stop work.");
  const exact = holdsExactLease(ctx, lease);
  if (exact && isExactOwnerStatusOrReconcile(call, state, lease)) return;
  if (exact && found.caller === "current-owner" && isExecutionFenced(state)) {
    const relay = stopRelay(call, state, runtime.coordinationDir, event.toolCallId);
    if (relay === "allow") return;
    if (relay) return relay;
  }
  if (exact && found.caller === "current-owner" && fencedOwnerAllowance(ctx, call, state)) return;
  const decision = canDispatch(state, lease.generation, dispatchToolName(call), {
    sessionFile: ctx.sessionManager.getSessionFile() ?? null,
    runtimeId: ctx.agent.id,
  });
  if (decision.allowed) return;
  const reason = decision.reason ?? "Blocked by the managed handover fence.";
  const allowance = exact && found.caller === "current-owner" ? fencedOwnerAllowanceText(ctx, state) : null;
  return block(allowance ? `${reason} ${allowance}` : reason);
};
