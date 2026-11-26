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
import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { getSubagentActivityFile } from "../../core/activity.ts";
import { isCompleteSubagentLoadout, type SubagentLoadout } from "../../core/session.ts";
import {
  CoordinationError,
  coordinationPaths,
  establishImplementation,
  ownerFromInput,
  readImplementation,
  reserveManagedEstablishment,
  type ImplementationState,
} from "../../core/coordination.ts";
import { classifyCaller } from "../caller.ts";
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

function listImplementationIds(coordinationDir: string): string[] {
  try {
    return readdirSync(join(coordinationDir, "implementations")).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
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
      console.error(`[omp-automative-subagents] skipped registry ${implementationId}: ${String(error)}`);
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
 * A committed, not yet adopted fresh-owner launch of `agent` in an
 * implementation this session supervises. While its launch is `pending` its
 * next spawn belongs to the launch; once `sending`/`sent`/`uncertain`, the
 * launch gate blocks every further spawn of that agent. Either way a new
 * reservation could never observe its own spawn, so `establish` for the same
 * agent is refused until the handover is adopted or cancelled.
 */
function findCommittedLaunch(
  ctx: ExtensionContext,
  coordinationDir: string,
  agent: string,
): { implementationId: string; handoverId: string; launchState: string } | null {
  for (const implementationId of listImplementationIds(coordinationDir)) {
    let state: ImplementationState | null;
    try {
      state = readImplementation(coordinationDir, implementationId);
    } catch (error) {
      console.error(`[omp-automative-subagents] skipped registry ${implementationId}: ${String(error)}`);
      continue;
    }
    const handover = state?.handover;
    const toOwner = handover?.toOwner;
    if (!state || handover?.phase !== "committed" || toOwner?.agent !== agent) continue;
    if (classifyCaller(ctx, state) !== "supervisor") continue;
    return { implementationId, handoverId: handover.id, launchState: toOwner.launchState };
  }
  return null;
}

function requiredText(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new CoordinationError("invalid", `action=establish requires a non-empty "${key}".`, { recoverable: false });
  }
  return value.trim();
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
    coordinationPaths(runtime.coordinationDir, implementationId);
    const supervisorSessionId = ctx.sessionManager.getSessionId();
    const supervisorSessionFile = ctx.sessionManager.getSessionFile() ?? null;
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
    const launch = findCommittedLaunch(ctx, runtime.coordinationDir, agent);
    if (launch) {
      throw new CoordinationError(
        "conflict",
        `A committed fresh-owner launch of agent "${agent}" is ${launch.launchState} in implementation ` +
          `"${launch.implementationId}" (handover ${launch.handoverId}); a "${agent}" spawn belongs to that launch, ` +
          "so no establishment is reserved.",
        { hint: "Let the fresh owner adopt (or cancel the handover), then establish again." },
      );
    }
    const { generation } = reserveManagedEstablishment({
      coordinationDir: runtime.coordinationDir,
      implementationId,
      supervisorSessionId,
      supervisorSessionFile,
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
    if (!state.supervisorSessionFile) continue;
    if (resolve(state.supervisorSessionFile.replace(/\.jsonl$/, "")) !== sessionDir) continue;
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
        supervisorSessionId: state.supervisorSessionId,
        supervisorSessionFile: state.supervisorSessionFile,
        owner,
        expectedGeneration: reservation.generation,
      });
      return;
    } catch (error) {
      // Another child won the lock, or the reservation was fenced: this
      // session stays unmanaged.
      console.error(
        `[omp-automative-subagents] ${agentId} did not become owner of ${state.implementationId}: ${String(error)}`,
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
