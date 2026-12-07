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

export interface QuietPoint {
  quiet: boolean;
  reasons: string[];
}

const QUIET_PREFIX = "waiting for the quiet point";

function reason(text: string): string {
  return `${QUIET_PREFIX}: ${text}`;
}

/** A durable stop whose single shutdown message is absent or still crossing. */
function stopAwaitsDelivery(state: ImplementationState): boolean {
  if (!isExecutionFenced(state)) return false;
  const shutdown = state.execution.shutdown;
  return shutdown === null || shutdown.state === "sending";
}

export function evaluateQuietPoint(input: {
  turnEnded: boolean;
  states: ImplementationState[];
  unspawnedReservationIds: string[];
}): QuietPoint {
  const reasons: string[] = [];
  if (!input.turnEnded) reasons.push(reason("the supervisor's turn has not ended"));

  for (const state of input.states) {
    const handover = state.handover;
    if (handover && handoverBlocksDelivery(state)) {
      reasons.push(reason(`registry "${state.implementationId}" has a ${handover.phase} handover "${handover.id}"`));
    }
    const shutdown = state.execution.shutdown;
    if (stopAwaitsDelivery(state)) {
      reasons.push(
        reason(
          `registry "${state.implementationId}" has a stop awaiting owner delivery ` +
            `(${shutdown === null ? "no shutdown attempt recorded" : `shutdown ${shutdown.state}`})`,
        ),
      );
    }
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
