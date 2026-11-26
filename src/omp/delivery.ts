/**
 * Ledger drain for natively delivered results (decisions.md, 2026-11-26 triage
 * item 2, and R1 round 2 triage N1).
 *
 * omp delivers a worker's result to its parent itself (task result or async
 * completion notice), so the adapter never re-injects it with `sendMessage`.
 * The ledger still has to record that delivery, or `status` keeps counting the
 * result as pending and core never prunes it. Core claims nothing while
 * delivery is fenced (stop, prepared or committed handover, inactive owner),
 * so a result recorded during a fence stays pending until a later drain.
 *
 * Drain trigger points, every observed transition that may allow delivery:
 * - the owner's lifecycle hook, right after it records a result (`lifecycle.ts`);
 * - `subagent_adopt`, once the fresh owner is active (`tools/adopt.ts`);
 * - `restart`, once execution runs again (`actions/restart.ts`);
 * - `cancel` and `recover mode=cancel`, once the lease is restored (`actions/cancel.ts`);
 * - every supervisor-poll tick, for each supervised registry (`hooks/supervisor-poll.ts`),
 *   which also covers transitions this session did not make itself.
 *
 * omp creates no other event kinds; one found in a claim is released back to
 * pending, since native delivery never carried it.
 *
 * Error policy: a failed drain is logged and never thrown. The transition that
 * triggered it already succeeded, and the next supervisor-poll tick retries.
 */
import {
  canCurrentOwnerDeliver,
  claimEventsForDelivery,
  finalizeEventDelivery,
  type ImplementationState,
} from "../core/coordination.ts";
import { errorMessage } from "./results.ts";

/**
 * Mark every pending result of `state`'s implementation delivered to its
 * current owner generation. `state` must be a read taken after the transition:
 * it decides only whether a locked claim is worth attempting, and core
 * re-checks the delivery fence under the lock.
 */
export function markResultsDelivered(state: ImplementationState): void {
  const owner = state.owner;
  if (!owner || !canCurrentOwnerDeliver(state)) return;
  if (!state.events.some((event) => event.state === "pending" && event.kind === "result")) return;
  const { coordinationDir, implementationId } = state;
  try {
    for (;;) {
      const claimed = claimEventsForDelivery({ coordinationDir, implementationId, generation: owner.generation, limit: 32 });
      let delivered = 0;
      for (const { event, token } of claimed) {
        const isResult = event.kind === "result";
        finalizeEventDelivery({
          coordinationDir,
          implementationId,
          eventId: event.id,
          token,
          delivered: isResult,
          ...(isResult ? {} : { error: `omp delivers no ${event.kind} events natively` }),
        });
        if (isResult) delivered += 1;
      }
      if (delivered === 0) return;
    }
  } catch (error) {
    console.error(`[omp-automative-subagents] result delivery not recorded for ${implementationId}: ${errorMessage(error)}`);
  }
}
