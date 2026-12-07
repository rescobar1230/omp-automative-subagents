/**
 * `subagent_handover` action `commit` (plan §4.2 A, brief item 11).
 *
 * omp has no API to spawn the fresh owner, so commit is model-mediated:
 * 1. `commit` (supervisor) checks the old owner is quiescent, mints a
 *    single-use launch token, records the committed generation through core
 *    `commitHandover` with a lease template whose session identity is a
 *    placeholder, and writes `launch.json` (the token hash) next to the
 *    registry. It returns the exact `task` call the supervisor must issue.
 * 2. `before_subagent_spawn` (supervisor, `hooks/launch.ts`) marks the launch
 *    `sending` once and blocks a second launch.
 * 3. `subagent_adopt({token})` (the fresh owner, `tools/adopt.ts`) binds its
 *    real session identity under the registry lock, adopts, and burns the token.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  CoordinationError,
  commitHandover,
  coordinationPaths,
  isExecutionFenced,
  ownerFromInput,
  type ImplementationState,
} from "../../core/coordination.ts";
import { settleSuccessionOwed } from "../../core/succession.ts";
import type { Runtime } from "../extension.ts";
import type { ExtensionContext, ToolResult } from "../host.ts";
import { ownerQuiescence } from "../quiescence.ts";
import { errorMessage } from "../results.ts";
import { coordinationErrorResult } from "./continuation.ts";
import type { ActionHandler } from "./index.ts";
import { findOpenReservation } from "./establish.ts";
import { assertSupervisorCaller, readAddressedImplementation } from "./mandate.ts";

/** Durable launch record written next to the registry; the registry stays the authority. */
export interface LaunchRecord {
  implementationId: string;
  handoverId: string;
  generation: number;
  agent: string;
  /** sha256 hex of the token; the token itself is never stored. */
  tokenHash: string;
  committedAt: number;
  /** Set when an adoption burned the token. */
  usedAt: number | null;
}

/**
 * Session identity of a committed lease before adoption. The real session
 * file and agent id exist only once omp has spawned the fresh owner, so the
 * lease carries a placeholder that no session can hold; `subagent_adopt`
 * replaces it under the registry lock.
 */
export function placeholderSessionFile(coordinationDir: string, implementationId: string, handoverId: string): string {
  return join(coordinationPaths(coordinationDir, implementationId).implementationDir, `launch-${handoverId}.pending`);
}

export function placeholderRuntimeId(handoverId: string): string {
  return `pending-launch:${handoverId}`;
}

export function launchPath(coordinationDir: string, implementationId: string): string {
  return join(coordinationPaths(coordinationDir, implementationId).implementationDir, "launch.json");
}

export function writeLaunchRecord(coordinationDir: string, record: LaunchRecord): void {
  const path = launchPath(coordinationDir, record.implementationId);
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  renameSync(temp, path);
}

export function readLaunchRecord(coordinationDir: string, implementationId: string): LaunchRecord | null {
  let raw: string;
  try {
    raw = readFileSync(launchPath(coordinationDir, implementationId), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const parsed = JSON.parse(raw) as Partial<LaunchRecord>;
  if (
    parsed.implementationId !== implementationId ||
    typeof parsed.handoverId !== "string" ||
    !Number.isInteger(parsed.generation) ||
    typeof parsed.agent !== "string" ||
    typeof parsed.tokenHash !== "string" ||
    !/^[0-9a-f]{64}$/.test(parsed.tokenHash) ||
    typeof parsed.committedAt !== "number" ||
    !(parsed.usedAt === null || typeof parsed.usedAt === "number")
  ) {
    throw new CoordinationError("corrupt", `Launch record for "${implementationId}" is malformed.`);
  }
  return parsed as LaunchRecord;
}

export function hashLaunchToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Constant-time comparison of a presented token against the stored hash. */
export function launchTokenMatches(record: LaunchRecord, token: string): boolean {
  return timingSafeEqual(Buffer.from(hashLaunchToken(token), "hex"), Buffer.from(record.tokenHash, "hex"));
}

function freshOwnerTask(state: ImplementationState, token: string): string {
  const handover = state.handover!;
  const lines = [
    `You are the fresh managed owner of implementation "${state.implementationId}", generation ${handover.toGeneration} ` +
      `(handover ${handover.id}, replacing generation ${handover.fromGeneration}).`,
    handover.checkpointPath
      ? `First read the durable checkpoint at ${handover.checkpointPath}.`
      : "No checkpoint was acknowledged (owner recovery); read the implementation status instead.",
    `Then, as your first action, call subagent_adopt ${JSON.stringify({ token })}. ` +
      "Do not dispatch, edit, or message anyone before adoption succeeds; the token is single-use.",
  ];
  const original = handover.fromOwner.task.trim();
  if (original) lines.push("", "Approved brief of the previous owner:", original);
  return lines.join("\n");
}

/**
 * Commit an already-read prepared handover and return the exact fresh-owner
 * `task` call. Shared by the `commit` action and D3's automatic commit.
 */
export function commitPreparedHandover(state: ImplementationState, ctx: ExtensionContext, runtime: Runtime): ToolResult {
  try {
    assertSupervisorCaller(ctx, state);
    const handover = state.handover;
    if (!handover || handover.phase !== "prepared") {
      throw new CoordinationError(
        "not-ready",
        handover
          ? `Handover ${handover.id} is ${handover.phase}, not prepared; nothing was committed and no launch is issued.`
          : `Implementation "${state.implementationId}" has no prepared handover to commit.`,
      );
    }
    const old = handover.fromOwner;
    if (!old.agent) {
      throw new CoordinationError(
        "invalid",
        `Owner generation ${old.generation} recorded no agent definition; the fresh owner cannot be launched as the same agent (§4.3).`,
        { recoverable: false },
      );
    }
    // A stop is checked by core first, so its refusal names the stop. A
    // synthesized owner recovery has no live owner to be quiescent; core
    // decides whether its provenance authorizes the commit.
    if (!isExecutionFenced(state) && handover.origin !== "owner-recovery") {
      const quiescence = ownerQuiescence(state);
      if (!quiescence.quiescent) {
        throw new CoordinationError("not-ready", `Handover ${handover.id} cannot commit yet: ${quiescence.reason}.`);
      }
    }
    // One supervisor spawn serves one managed purpose: while a reservation for
    // this agent is open, its next spawn belongs to that establishment.
    const reservation = findOpenReservation(ctx, runtime.coordinationDir, old.agent);
    if (reservation) {
      throw new CoordinationError(
        "conflict",
        `Handover ${handover.id} cannot commit: implementation "${reservation.implementationId}" has an open ` +
          `establishment reservation (generation ${reservation.generation}) for agent "${old.agent}", and the next ` +
          `"${old.agent}" spawn belongs to it. Nothing was committed and no launch is issued.`,
        { hint: "Issue that establishment's task call first so its owner starts, then commit again." },
      );
    }
    const coordinationDir = runtime.coordinationDir;
    const placeholder = placeholderRuntimeId(handover.id);
    const toOwner = ownerFromInput(
      {
        generation: handover.toGeneration,
        name: placeholder,
        agent: old.agent,
        runtimeId: placeholder,
        surface: placeholder,
        sessionFile: placeholderSessionFile(coordinationDir, state.implementationId, handover.id),
        sessionId: null,
        activityFile: null,
        contextStateFile: null,
        task: old.task,
        loadout: old.loadout,
      },
      runtime.now(),
      "pending_adoption",
    );
    const committed = commitHandover({
      coordinationDir,
      implementationId: state.implementationId,
      supervisorSessionId: ctx.sessionManager.getSessionId(),
      isSubagentProcess: false,
      handoverId: handover.id,
      expectedFromGeneration: handover.fromGeneration,
      toOwner,
    });
    const token = randomBytes(32).toString("base64url");
    writeLaunchRecord(coordinationDir, {
      implementationId: state.implementationId,
      handoverId: handover.id,
      generation: handover.toGeneration,
      agent: old.agent,
      tokenHash: hashLaunchToken(token),
      committedAt: runtime.now(),
      usedAt: null,
    });
    if (committed.supervisorChain != null) {
      // The commit is durable; a record that cannot be settled must not turn it
      // into an error or lose the launch token.
      try {
        settleSuccessionOwed({
          coordinationDir,
          chain: committed.supervisorChain,
          implementationId: committed.implementationId,
          handoverId: handover.id,
        });
      } catch (error) {
        console.error(
          `[omp-automative-subagents] succession owed commit not settled for ${committed.implementationId} ` +
            `(${handover.id}): ${errorMessage(error)}`,
        );
      }
    }
    const taskCall = { agent: old.agent, task: freshOwnerTask(committed, token) };
    return {
      content: [
        {
          type: "text",
          text:
            `Handover ${handover.id} committed: generation ${handover.toGeneration} is pending adoption. ` +
            `Issue exactly this task call once; a second launch of "${old.agent}" is blocked while this one is in flight:\n` +
            `task ${JSON.stringify(taskCall)}`,
        },
      ],
      details: {
        status: "committed",
        implementation: state.implementationId,
        handoverId: handover.id,
        generation: handover.toGeneration,
        taskCall,
      },
    };
  } catch (error) {
    return coordinationErrorResult(error);
  }
}

export const commit: ActionHandler = async (params, ctx, runtime) => {
  try {
    const state = readAddressedImplementation(params, runtime.coordinationDir);
    return commitPreparedHandover(state, ctx, runtime);
  } catch (error) {
    return coordinationErrorResult(error);
  }
};
