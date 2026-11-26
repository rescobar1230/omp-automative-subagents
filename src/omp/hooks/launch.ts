import { readdirSync } from "node:fs";
import { join } from "node:path";

import { markHandoverLaunchState, readImplementation } from "../../core/coordination.ts";
import { classifyCaller } from "../caller.ts";
import type { BlockResult } from "../host.ts";
import type { HookHandler } from "./index.ts";

function listImplementationIds(coordinationDir: string): string[] {
  try {
    return readdirSync(join(coordinationDir, "implementations")).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/**
 * Supervisor-side fresh-owner launch gate (plan §4.2 A, brief item 11). The
 * first spawn of the committed agent crosses the send boundary: the launch is
 * marked `sending` once, through core. Any later spawn of that agent while the
 * launch is `sending`, `sent` or `uncertain` is blocked, so a launch whose
 * outcome is unknown is never replayed. Core also refuses `sending` under a
 * durable stop, which blocks a launch that has not crossed yet. Spawns of other
 * agents, and sessions that supervise nothing, are untouched (invariant 8).
 *
 * Runs before A1's `markEstablishmentSpawn`, so a blocked launch never marks
 * an establishment reservation as spawn-observed.
 */
export const gateFreshOwnerLaunch: HookHandler<"before_subagent_spawn"> = (event, ctx, runtime) => {
  if (ctx.agent.kind !== "main") return;
  for (const implementationId of listImplementationIds(runtime.coordinationDir)) {
    let state;
    try {
      state = readImplementation(runtime.coordinationDir, implementationId);
    } catch (error) {
      // Not provably this supervisor's launch; an unreadable registry cannot
      // be adopted either, so the spawn is not the one to gate.
      console.error(`[omp-automative-subagents] launch gate skipped registry ${implementationId}: ${String(error)}`);
      continue;
    }
    const handover = state?.handover;
    const toOwner = handover?.toOwner;
    if (!state || handover?.phase !== "committed" || !toOwner || toOwner.agent !== event.agent) continue;
    if (classifyCaller(ctx, state) !== "supervisor") continue;
    const launch = toOwner.launchState;
    if (launch !== "pending") {
      return block(
        `The fresh owner launch of implementation "${implementationId}" (handover ${handover.id}, generation ` +
          `${toOwner.generation}) is already ${launch}; a second "${event.agent}" launch is refused. ` +
          "A launch whose outcome is unknown is never resent: wait for subagent_adopt, or reconcile with recover.",
      );
    }
    try {
      markHandoverLaunchState({
        coordinationDir: runtime.coordinationDir,
        implementationId,
        handoverId: handover.id,
        generation: toOwner.generation,
        state: "sending",
      });
    } catch (error) {
      return block(
        `Fresh owner launch of implementation "${implementationId}" refused: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return;
  }
};

function block(reason: string): BlockResult {
  return { block: true, reason };
}
