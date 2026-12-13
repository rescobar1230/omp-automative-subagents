/**
 * The quiet point (Spec #44 stories 8, 9): the only moment succession may start
 * preparing. Every condition is read from durable registry evidence; the
 * supervisor's turn state is supplied by the watcher, and unspawned
 * establishment reservation ids by `openUnspawnedReservationIds` over the
 * succession check's scan.
 *
 * Each unmet condition contributes one reason naming the specific blocker, so
 * the armed waiting notice can say why succession has not started.
 */
import {
  handoverBlocksDelivery,
  isExecutionFenced,
  type ImplementationState,
} from "../core/coordination.ts";
import { pendingStopDelivery } from "./stop-message.ts";

export interface QuietPoint {
  quiet: boolean;
  reasons: string[];
}

const QUIET_PREFIX = "waiting for the quiet point";

function reason(text: string): string {
  return `${QUIET_PREFIX}: ${text}`;
}

/** The quiet-point reason that only the supervisor's own turn can clear. */
export const QUIET_REASON_TURN_NOT_ENDED = reason("the supervisor's turn has not ended");

/**
 * The stop condition that still holds the quiet point, or null. A `stopped`
 * execution has settled its worker accounting, so a missing delivery no longer
 * blocks (issue #72). A `stop_requested` execution still can change what is in
 * flight, and a delivery still `sending` is unresolved evidence; both block.
 * An undelivered stop names the exact write that records its delivery.
 */
function stopBlocker(state: ImplementationState): string | null {
  if (!isExecutionFenced(state)) return null;
  const shutdown = state.execution.shutdown;
  if (state.execution.state === "stop_requested") {
    const pending = pendingStopDelivery(state);
    const detail = pending
      ? `; deliver the exact stop message to clear the delivery: ${pending.instruction}`
      : shutdown
        ? `; shutdown ${shutdown.state}`
        : "";
    return (
      `registry "${state.implementationId}" has a stop_requested execution awaiting final worker accounting` + detail
    );
  }
  if (shutdown?.state === "sending") {
    return `registry "${state.implementationId}" has a stop awaiting owner delivery (shutdown sending)`;
  }
  return null;
}

export function evaluateQuietPoint(input: {
  turnEnded: boolean;
  states: ImplementationState[];
  unspawnedReservationIds: string[];
}): QuietPoint {
  const reasons: string[] = [];
  if (!input.turnEnded) reasons.push(QUIET_REASON_TURN_NOT_ENDED);

  for (const state of input.states) {
    const handover = state.handover;
    if (handover && handoverBlocksDelivery(state)) {
      reasons.push(reason(`registry "${state.implementationId}" has a ${handover.phase} handover "${handover.id}"`));
    }
    const stop = stopBlocker(state);
    if (stop) reasons.push(reason(stop));
    // Only a running owner keeps work alive; an exited or paused lease with a
    // stale worker row is not a blocker.
    if (state.owner?.status === "active") {
      const workers = Object.values(state.workers).filter((worker) => worker.status === "running");
      if (workers.length > 0) {
        reasons.push(
          reason(
            `owner of registry "${state.implementationId}" has running workers: ` +
              workers.map((worker) => `"${worker.workerId}"`).join(", "),
          ),
        );
      }
    }
  }

  for (const implementationId of input.unspawnedReservationIds) {
    reasons.push(reason(`establishment reservation is open for "${implementationId}"`));
  }

  return { quiet: reasons.length === 0, reasons };
}
