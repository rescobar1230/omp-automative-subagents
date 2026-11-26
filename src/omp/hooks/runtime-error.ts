/**
 * Runtime-error notices to the supervisor (pi `hand` 1300/1412; supervisor
 * decision 2026-11-25).
 *
 * pi's supervisor tick steered a "Managed runtime error" notice once per
 * distinct durable `runtimeError`. Here the supervisor poller
 * (`supervisor-poll.ts`) runs this check for each registry this session
 * supervises and the notice is delivered into the supervisor's own session
 * with `runtime.sendMessage`.
 *
 * Dedup is module memory keyed by session and implementation id: one notice
 * per distinct {generation, phase, message}; observing the error cleared
 * forgets the key, so a recurrence is reported again. A reload in the same
 * module instance keeps the memory; a new module instance may re-notify once,
 * as in pi.
 */
import type { ImplementationState } from "../../core/coordination.ts";
import { SUBAGENT_HANDOVER_NOTICE } from "./managed-trigger.ts";
import type { SupervisorCheck } from "./supervisor-poll.ts";

/** Last notified signature per `${sessionKey}:${implementationId}`. */
const notified = new Map<string, string>();

function notice(state: ImplementationState): string {
  const error = state.runtimeError!;
  return (
    `Managed runtime error for implementation "${state.implementationId}" owner generation ${error.generation} ` +
    `(${error.phase}): ${error.message}. Recorded ${new Date(error.at).toISOString()}. ` +
    `Workers and pending events are preserved; nothing is retried or relaunched automatically. ` +
    `Inspect with subagent_handover action=status or action=recover.`
  );
}

export const checkRuntimeError: SupervisorCheck = (state, { runtime, key }) => {
  const implementationId = state.implementationId;
  const dedupKey = `${key}:${implementationId}`;
  const error = state.runtimeError;
  if (!error) {
    notified.delete(dedupKey);
    return;
  }
  const signature = JSON.stringify([error.generation, error.phase, error.message]);
  if (notified.get(dedupKey) === signature) return;
  try {
    runtime.sendMessage(
      {
        customType: SUBAGENT_HANDOVER_NOTICE,
        content: notice(state),
        display: true,
        details: { implementationId, runtimeError: error },
      },
      { deliverAs: "steer", triggerTurn: true },
    );
    notified.set(dedupKey, signature);
  } catch {
    // Delivery failed: keep the key unset so the next tick retries.
  }
};
