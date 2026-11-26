/**
 * Owner exit diagnostics (plan §4.5, brief item 13; superseded for `completed`
 * by decisions.md "2026-11-26 — Wave 3 repair triage").
 *
 * The supervisor is the owner's direct parent, so its session alone receives
 * the owner's `task:subagent:lifecycle` events (S2). A `failed` or `aborted`
 * status for the child whose session file is the current owner's lease is the
 * only exit evidence omp provides; it is recorded through core
 * `markOwnerExited` with `source: "lifecycle"` (K3).
 *
 * Deliberately not exit evidence:
 * - lifecycle `completed`: it ends one run. The real-omp probe shows the agent
 *   parks and revives on `write agent://` with a new `started` for the same id.
 * - `session_shutdown` (parking fires it, S3) and `agent_end` (a parked owner
 *   is still alive). Neither has a handler here.
 * Dropped from pi: the tmux watcher, sentinel, `.exit` sidecar and pane
 * evidence, which have no omp source.
 */
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { readSubagentActivityFile } from "../../core/activity.ts";
import { markOwnerExited, readImplementation, type OwnerExitEvidence, type OwnerLease } from "../../core/coordination.ts";
import { classifyCaller } from "../caller.ts";
import type { SubagentLifecycleEvent } from "../host.ts";
import type { LifecycleHandler } from "./index.ts";

type ExitStatus = Exclude<SubagentLifecycleEvent["status"], "started" | "completed">;

const EXIT_REASONS: Record<ExitStatus, OwnerExitEvidence["reason"]> = {
  failed: "lifecycle-failed",
  aborted: "lifecycle-aborted",
};

export const recordOwnerExit: LifecycleHandler = (event, ctx, runtime) => {
  if (event.status === "started" || event.status === "completed" || ctx.agent.kind !== "main") return;
  const reason = EXIT_REASONS[event.status];
  for (const implementationId of listImplementationIds(runtime.coordinationDir)) {
    try {
      const state = readImplementation(runtime.coordinationDir, implementationId);
      if (!state?.owner || classifyCaller(ctx, state) !== "supervisor") continue;
      if (!isOwnerChild(state.owner, event)) continue;
      // markOwnerExited re-checks generation and session file under the lock,
      // so an owner replaced since this read is left untouched.
      markOwnerExited({
        coordinationDir: runtime.coordinationDir,
        implementationId,
        generation: state.owner.generation,
        sessionFile: state.owner.sessionFile,
        diagnostics: { source: "lifecycle", reason, ...ownerActivityEvidence(state.owner) },
      });
    } catch (error) {
      console.error(
        `[omp-automative-subagents] owner exit ${event.status} for ${event.id} in ${implementationId} not recorded: ${String(error)}`,
      );
    }
  }
};

/**
 * The event's child holds the current lease: same session file and, when the
 * lease observed an omp identity, the same agent id. A retired owner's late
 * terminal event never matches, because the lease has moved to its successor.
 */
function isOwnerChild(owner: OwnerLease, event: SubagentLifecycleEvent): boolean {
  if (resolve(owner.sessionFile) !== resolve(event.sessionFile)) return false;
  return !owner.ownerIdentity || owner.ownerIdentity.agentId === event.id;
}

/**
 * The owner's own telemetry snapshot (P2 writes it at `owner.activityFile`):
 * the run it belonged to and the last tool it reported. An unreadable or
 * foreign snapshot contributes nothing rather than a guess (pi
 * `ownerActivityExitEvidence`).
 */
function ownerActivityEvidence(owner: OwnerLease): Pick<OwnerExitEvidence, "lastRunId" | "lastTool"> {
  if (!owner.activityFile) return {};
  const read = readSubagentActivityFile(owner.activityFile, owner.runtimeId);
  if (!read.ok) return {};
  return { lastRunId: read.activity.runningChildId || null, lastTool: read.activity.toolName ?? null };
}

function listImplementationIds(coordinationDir: string): string[] {
  try {
    return readdirSync(join(coordinationDir, "implementations")).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
