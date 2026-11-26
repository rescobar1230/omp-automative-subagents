import { markHandoverLaunchState } from "../../core/coordination.ts";
import { markEstablishmentSpawn } from "../actions/establish.ts";
import type { Runtime } from "../extension.ts";
import type { BeforeSubagentSpawnEvent, BlockResult, ExtensionContext } from "../host.ts";
import { supervisedImplementations } from "../registry.ts";
import { block, errorMessage } from "../results.ts";
import type { HookHandler } from "./index.ts";

/**
 * Supervisor-side spawn claim (plan §4.2 A, §5; brief items 10, 11). One
 * supervisor spawn is claimed by at most one managed purpose (decisions.md,
 * 2026-11-26 triage, item 4):
 * 1. A committed fresh-owner launch of the spawned agent claims it first. The
 *    first spawn crosses the send boundary: the launch is marked `sending`
 *    once, through core. Any later spawn of that agent while the launch is
 *    `sending`, `sent` or `uncertain` is blocked, so a launch whose outcome is
 *    unknown is never replayed. Core also refuses `sending` under a durable
 *    stop, which blocks a launch that has not crossed yet.
 * 2. Only a spawn no launch claimed or blocked may mark an establishment
 *    reservation as spawn-observed (A1's `markEstablishmentSpawn`).
 * Spawns of other agents, and sessions that supervise nothing, are untouched
 * (invariant 8).
 */
export const claimSupervisorSpawn: HookHandler<"before_subagent_spawn"> = (event, ctx, runtime) => {
  if (ctx.agent.kind !== "main") return;
  const launch = gateFreshOwnerLaunch(event, ctx, runtime);
  if (launch === "claimed") return;
  if (launch) return launch;
  markEstablishmentSpawn(event, ctx, runtime);
};

function gateFreshOwnerLaunch(
  event: BeforeSubagentSpawnEvent,
  ctx: ExtensionContext,
  runtime: Runtime,
): BlockResult | "claimed" | null {
  // An unreadable registry is skipped: it is not provably this supervisor's
  // launch, and it cannot be adopted either, so the spawn is not the one to gate.
  for (const state of supervisedImplementations(ctx, runtime.coordinationDir, "launch gate")) {
    const implementationId = state.implementationId;
    const handover = state.handover;
    const toOwner = handover?.toOwner;
    if (handover?.phase !== "committed" || !toOwner || toOwner.agent !== event.agent) continue;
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
        `Fresh owner launch of implementation "${implementationId}" refused: ${errorMessage(error)}`,
      );
    }
    return "claimed";
  }
  return null;
}
