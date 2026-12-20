/**
 * `subagent_handover` action `establish` and its two hooks (plan §5, brief
 * invariants 1, 2, 10).
 *
 * omp has no API to spawn a child, so establishment is split across the three
 * places that see it:
 * 1. `establish` (supervisor) reserves the generation through core
 *    `reserveManagedEstablishment` and writes a reservation record naming the
 *    agent and task. It returns the exact `task` call the supervisor must issue.
 * 2. `before_subagent_spawn` (supervisor) marks the reservation spawn-observed
 *    when a spawn of the named agent crosses.
 * 3. `session_start` (the spawned child) finds the spawn-observed reservation
 *    whose supervisor artifacts dir is its own session dir (fact 7) and whose
 *    agent is its own, then completes it through core `establishImplementation`.
 *    The core registry lock decides which child wins; every other child stays
 *    unmanaged.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { getSubagentActivityFile } from "../../core/activity.ts";
import { isCompleteSubagentLoadout, type SubagentLoadout } from "../../core/session.ts";
import {
  checkpointDirInput,
  CoordinationError,
  coordinationPaths,
  establishImplementation,
  listImplementationIds,
  ownerFromInput,
  readImplementation,
  reserveManagedEstablishment,
  type ImplementationState,
} from "../../core/coordination.ts";
import { classifyCaller, supervisorArtifactsDir } from "../caller.ts";
import { findCommittedLaunch } from "../registry.ts";
import {
  ensureChainForSession,
  isSupersededSession,
  resolveSupervisor,
  type SupervisorIdentity,
} from "../../core/succession.ts";
import { errorMessage } from "../results.ts";
import type { Runtime } from "../extension.ts";
import type { BeforeSubagentSpawnEvent, ExtensionContext, SessionStartEvent, ToolResult } from "../host.ts";
import { coordinationErrorResult } from "./continuation.ts";

/** Durable reservation written next to the registry; the registry stays the authority. */
interface Reservation {
  implementationId: string;
  generation: number;
  agent: string;
  task: string;
  reservedAt: number;
  /** Set by the supervisor's `before_subagent_spawn` for the named agent. */
  spawnObservedAt: number | null;
  /**
   * The observed spawn's first model pattern (`provider/model[:level]`), the
   * loadout evidence the spawn carries (decisions.md, 2026-11-26 triage,
   * item 3). Null when the spawn named none; absent in reservations written
   * before it was recorded, which read as null.
   */
  spawnPattern?: string | null;
}

function reservationPath(coordinationDir: string, implementationId: string): string {
  return join(coordinationPaths(coordinationDir, implementationId).implementationDir, "establishment.json");
}

function writeReservation(coordinationDir: string, reservation: Reservation): void {
  const path = reservationPath(coordinationDir, reservation.implementationId);
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(reservation, null, 2)}\n`, "utf8");
  renameSync(temp, path);
}

function readReservation(coordinationDir: string, implementationId: string): Reservation | null {
  let raw: string;
  try {
    raw = readFileSync(reservationPath(coordinationDir, implementationId), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const parsed = JSON.parse(raw) as Partial<Reservation>;
  if (
    parsed.implementationId !== implementationId ||
    !Number.isInteger(parsed.generation) ||
    typeof parsed.agent !== "string" ||
    typeof parsed.task !== "string" ||
    typeof parsed.reservedAt !== "number" ||
    !(parsed.spawnObservedAt === null || typeof parsed.spawnObservedAt === "number") ||
    !(parsed.spawnPattern === undefined || parsed.spawnPattern === null || typeof parsed.spawnPattern === "string")
  ) {
    throw new CoordinationError("corrupt", `Establishment reservation for "${implementationId}" is malformed.`);
  }
  return parsed as Reservation;
}

/** An ownerless implementation's open reservation, as status may name it. */
export interface PendingEstablishment {
  agent: string;
  generation: number;
}

/**
 * The reservation that will own an ownerless implementation at its current
 * generation, if one exists. A corrupt reservation reads as absent here: status
 * must not fail because of a record it only displays.
 */
export function readPendingEstablishment(
  coordinationDir: string,
  implementationId: string,
  generation: number,
): PendingEstablishment | null {
  try {
    const reservation = readReservation(coordinationDir, implementationId);
    if (!reservation || reservation.generation !== generation) return null;
    return { agent: reservation.agent, generation: reservation.generation };
  } catch {
    return null;
  }
}

/** Ownerless reservations of this supervisor, with their records. */
function* openReservations(
  coordinationDir: string,
): Generator<{ state: ImplementationState; reservation: Reservation }> {
  for (const implementationId of listImplementationIds(coordinationDir)) {
    try {
      const state = readImplementation(coordinationDir, implementationId);
      if (!state || state.owner) continue;
      const reservation = readReservation(coordinationDir, implementationId);
      if (!reservation || reservation.generation !== state.generationHighWater) continue;
      yield { state, reservation };
    } catch (error) {
      // An unrelated unreadable registry must not stop this session; it is
      // never treated as this session's reservation either.
      console.error(`[omp-automative-subagents] establishment skipped registry ${implementationId}: ${errorMessage(error)}`);
    }
  }
}

/**
 * This supervisor's open (ownerless) reservation for `agent`, if any. `commit`
 * refuses while one exists, so a spawn of that agent is never claimed by both
 * a reservation and a fresh-owner launch (decisions.md, 2026-11-26 triage,
 * item 4).
 */
export function findOpenReservation(
  ctx: ExtensionContext,
  coordinationDir: string,
  agent: string,
): { implementationId: string; generation: number } | null {
  for (const { state, reservation } of openReservations(coordinationDir)) {
    if (reservation.agent !== agent || classifyCaller(ctx, state) !== "supervisor") continue;
    return { implementationId: state.implementationId, generation: reservation.generation };
  }
  return null;
}

/**
 * Ids of the ownerless states in an already-completed registry scan whose open
 * reservation is still unspawned (its `task` call has not been issued), in scan
 * order. Succession's quiet point passes the tick's own scan, so this reads one
 * reservation per ownerless registry and never re-lists the registries.
 */
export function openUnspawnedReservationIds(
  states: readonly ImplementationState[],
  coordinationDir: string,
): string[] {
  const ids: string[] = [];
  for (const state of states) {
    if (state.owner) continue;
    try {
      const reservation = readReservation(coordinationDir, state.implementationId);
      if (
        !reservation ||
        reservation.generation !== state.generationHighWater ||
        reservation.spawnObservedAt !== null
      ) {
        continue;
      }
      ids.push(state.implementationId);
    } catch (error) {
      // An unrelated unreadable registry must not stop this session; it is
      // never treated as this session's reservation either.
      console.error(`[omp-automative-subagents] establishment skipped registry ${state.implementationId}: ${errorMessage(error)}`);
    }
  }
  return ids;
}

/**
 * Whether this supervisor has an open (ownerless) establishment reservation for
 * `agent` whose spawn has not been observed yet. The armed succession freeze
 * lets exactly that spawn through: it clears the reservation's quiet-point
 * blocker, while any other new work would hold the quiet point.
 */
export function hasOpenUnspawnedReservation(
  ctx: ExtensionContext,
  coordinationDir: string,
  agent: string,
): boolean {
  for (const { state, reservation } of openReservations(coordinationDir)) {
    if (reservation.agent !== agent || reservation.spawnObservedAt !== null) continue;
    if (classifyCaller(ctx, state) !== "supervisor") continue;
    return true;
  }
  return false;
}

function requiredText(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new CoordinationError("invalid", `action=establish requires a non-empty "${key}".`, { recoverable: false });
  }
  return value.trim();
}

/** Optional absolute worktree the owner and its workers work in, normalized; else null. */
function worktreeInput(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !value.trim()) {
    throw new CoordinationError("invalid", `action=establish requires "worktree" to be a non-empty absolute path.`, {
      recoverable: false,
    });
  }
  if (!isAbsolute(value)) {
    throw new CoordinationError("invalid", `action=establish "worktree" must be an absolute path (got ${JSON.stringify(value)}).`, {
      recoverable: false,
    });
  }
  return resolve(value);
}

export async function establish(
  params: Record<string, unknown>,
  ctx: ExtensionContext,
  runtime: Runtime,
): Promise<ToolResult> {
  try {
    const implementationId = requiredText(params, "implementation");
    const agent = requiredText(params, "agent");
    const task = requiredText(params, "task");
    const checkpointDir = checkpointDirInput(params.checkpoint_dir);
    const worktree = worktreeInput(params.worktree);
    if (params.defer_user_questions !== undefined && typeof params.defer_user_questions !== "boolean") {
      throw new CoordinationError("invalid", `action=establish "defer_user_questions" must be a boolean.`, {
        recoverable: false,
      });
    }
    const deferUserQuestions = params.defer_user_questions === true;
    coordinationPaths(runtime.coordinationDir, implementationId);
    const supervisorSessionId = ctx.sessionManager.getSessionId();
    const supervisorSessionFile = ctx.sessionManager.getSessionFile() ?? null;
    // D11 (story 38): a claimed-away session heads no chain but is still a main
    // session, so classification cannot see its loss. The record history is the
    // only evidence; refuse before any chain or registry is created.
    if (ctx.agent.kind === "main" && isSupersededSession(runtime.coordinationDir, supervisorSessionId)) {
      throw new CoordinationError(
        "forbidden",
        "This supervisor session's term was claimed by a successor, so it cannot establish a new implementation.",
        { recoverable: false },
      );
    }
    const existing = readImplementation(runtime.coordinationDir, implementationId);
    // Classify against the registry this call would create when none exists:
    // only a main session can be its supervisor.
    const caller = classifyCaller(ctx, existing ?? { supervisorSessionId, owner: null, handover: null });
    if (caller !== "supervisor") {
      throw new CoordinationError(
        "forbidden",
        "Only the top-level supervisor session may establish a managed implementation.",
        { recoverable: false },
      );
    }
    if (!supervisorSessionFile) {
      throw new CoordinationError(
        "invalid",
        "Managed establishment needs a persisted supervisor session: the owner is found through its artifacts dir.",
        { recoverable: false },
      );
    }
    if (existing) {
      throw new CoordinationError(
        "exists",
        `Implementation "${implementationId}" is already managed` +
          (existing.owner ? ` (generation ${existing.owner.generation}, ${existing.owner.status}).` : " (reserved, owner not started)."),
        { hint: "Use subagent_handover to replace a live owner." },
      );
    }
    // A spawn of this agent would belong to the committed launch (claimed while
    // `pending`, blocked once crossed), so the reservation could never observe
    // its own spawn; refused until the handover is adopted or cancelled.
    const launch = findCommittedLaunch(ctx, runtime.coordinationDir, agent, "establishment");
    if (launch) {
      throw new CoordinationError(
        "conflict",
        `A committed fresh-owner launch of agent "${agent}" is ${launch.toOwner.launchState} in implementation ` +
          `"${launch.state.implementationId}" (handover ${launch.handover.id}); a "${agent}" spawn belongs to that launch, ` +
          "so no establishment is reserved.",
        { hint: "Let the fresh owner adopt (or cancel the handover), then establish again." },
      );
    }
    const { generation } = reserveManagedEstablishment({
      coordinationDir: runtime.coordinationDir,
      implementationId,
      supervisorSessionId,
      supervisorSessionFile,
      checkpointDir,
      worktree,
      deferUserQuestions,
      // Find-or-create before the reservation and without nesting locks: the
      // exclusive index names one chain per supervisor, and the registry lock
      // is acquired only afterwards. A refused reservation can leave a freshly
      // created empty chain; that is harmless because this session reuses it
      // next time, and no registry named it.
      supervisorChain: ensureChainForSession({
        coordinationDir: runtime.coordinationDir,
        supervisor: { sessionId: supervisorSessionId, sessionFile: supervisorSessionFile },
      }).chain,
    });
    writeReservation(runtime.coordinationDir, {
      implementationId,
      generation,
      agent,
      task,
      reservedAt: runtime.now(),
      spawnObservedAt: null,
    });
    const taskCall = { agent, task };
    return {
      content: [
        {
          type: "text",
          text:
            `Implementation ${implementationId}: generation ${generation} reserved. Issue exactly this task call next; ` +
            `the first spawn of agent "${agent}" becomes the managed owner:\n` +
            `task ${JSON.stringify(taskCall)}`,
        },
      ],
      details: { status: "reserved", implementation: implementationId, generation, taskCall },
    };
  } catch (error) {
    return coordinationErrorResult(error);
  }
}

/** Supervisor side: the next spawn of the named agent is the owner's spawn. */
export function markEstablishmentSpawn(
  event: BeforeSubagentSpawnEvent,
  ctx: ExtensionContext,
  runtime: Runtime,
): void {
  if (ctx.agent.kind !== "main") return;
  for (const { state, reservation } of openReservations(runtime.coordinationDir)) {
    if (classifyCaller(ctx, state) !== "supervisor") continue;
    if (reservation.agent !== event.agent || reservation.spawnObservedAt !== null) continue;
    writeReservation(runtime.coordinationDir, {
      ...reservation,
      spawnObservedAt: runtime.now(),
      spawnPattern: event.patterns?.[0]?.trim() || null,
    });
    return;
  }
}

/** Child side: complete the reservation whose supervisor spawned this session. */
export function completeEstablishment(
  _event: SessionStartEvent,
  ctx: ExtensionContext,
  runtime: Runtime,
): void {
  const sessionFile = runtime.identity.sessionFile;
  if (ctx.agent.kind !== "sub" || !sessionFile) return;
  const sessionDir = resolve(dirname(sessionFile));
  for (const { state, reservation } of openReservations(runtime.coordinationDir)) {
    if (reservation.spawnObservedAt === null || reservation.agent !== ctx.agent.name) continue;
    // D8: the child completes an establishment on behalf of the resolved
    // supervisor. A chained record may name a different session than the one
    // that reserved it, and the child lives in the current supervisor's dir.
    let supervisor: SupervisorIdentity;
    try {
      supervisor = resolveSupervisor(state);
    } catch (error) {
      console.error(
        `[omp-automative-subagents] establishment skipped registry ${state.implementationId}: ${errorMessage(error)}`,
      );
      continue;
    }
    const supervisorDir = supervisorArtifactsDir(supervisor);
    if (!supervisorDir || resolve(supervisorDir) !== sessionDir) continue;
    const agentId = ctx.agent.id;
    const owner = ownerFromInput(
      {
        generation: reservation.generation,
        name: agentId.split(".").at(-1) ?? agentId,
        agent: reservation.agent,
        runtimeId: agentId,
        surface: agentId,
        sessionFile,
        sessionId: ctx.sessionManager.getSessionId(),
        activityFile: getSubagentActivityFile(dirname(sessionFile), agentId),
        contextStateFile: null,
        task: reservation.task,
        loadout: spawnLoadout(reservation, ctx),
        ownerIdentity: { agentId, sessionFile, runtimeId: runtime.identity.runtimeId },
      },
      runtime.now(),
    );
    try {
      establishImplementation({
        coordinationDir: runtime.coordinationDir,
        implementationId: state.implementationId,
        supervisorSessionId: supervisor.sessionId,
        supervisorSessionFile: supervisor.sessionFile,
        owner,
        expectedGeneration: reservation.generation,
      });
      return;
    } catch (error) {
      // Another child won the lock, or the reservation was fenced: this
      // session stays unmanaged.
      console.error(
        `[omp-automative-subagents] ${agentId} did not become owner of ${state.implementationId}: ${errorMessage(error)}`,
      );
    }
  }
}

/**
 * The owner's loadout evidence (plan §4.3; decisions.md, 2026-11-26 triage,
 * item 3): the agent, and model and thinking split from the observed spawn's
 * first pattern (`provider/model:level`). Neither the spawn nor the lifecycle
 * payload carries the tool list, system prompt or spawn allowlist, so those
 * stay null; omp never auto-exits a task child. A suffix that is not a valid
 * thinking level is part of the model id.
 */
function spawnLoadout(reservation: Reservation, ctx: ExtensionContext): SubagentLoadout {
  const pattern = reservation.spawnPattern ?? null;
  const base: SubagentLoadout = {
    agent: reservation.agent,
    toolAllowlist: null,
    model: pattern,
    thinking: null,
    systemPromptMode: null,
    identity: null,
    spawnable: null,
    autoExit: false,
    cwd: ctx.cwd?.trim() ? ctx.cwd : null,
    agentDir: null,
  };
  const split = pattern?.lastIndexOf(":") ?? -1;
  if (!pattern || split <= 0) return base;
  const levelled = { ...base, model: pattern.slice(0, split), thinking: pattern.slice(split + 1) };
  return isCompleteSubagentLoadout(levelled) ? levelled : base;
}
