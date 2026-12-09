/**
 * The fixed stop instruction the supervisor relays to the owner with
 * `write agent://<owner>`. Shared by the `stop` action, which issues it, and
 * the stop-delivery hook, which records the exact message as sending/outcome
 * evidence. Nothing else may be claimed as a stop delivery. `workerPaths` is
 * the stop record's issued snapshot, so the message stays reproducible after
 * worker state changes.
 */
import type { ImplementationState } from "../core/coordination.ts";

/** The one owner message for a durable stop. */
export function stopMessage(state: ImplementationState, workerPaths: string[]): string {
  const stop = state.execution.stop!;
  const workers = workerPaths.length
    ? `Tell each running worker to stop and preserve its work, exactly once each: ${workerPaths
        .map((path) => `write ${path}`)
        .join(", ")}. A worker shutdown is not a new task.`
    : "No running workers are registered.";
  const checkpoint = state.checkpointDir
    ? ` Update your checkpoint inside ${state.checkpointDir} with the write or edit tool (bash writes stay refused), then end your turn.`
    : " Then end your turn.";
  return (
    `STOP REQUESTED for implementation "${state.implementationId}" by supervisor ${stop.supervisorSessionId} ` +
    `at ${new Date(stop.requestedAt).toISOString()}` +
    (stop.reason ? `. Reason: ${stop.reason}` : "") +
    `. Durable stop intent is recorded: no new dispatch, worker resume, integration, or handover progression is authorized. ` +
    `${workers} Preserve dirty files and unintegrated work; do not clean up, retry, or start new work.${checkpoint}`
  );
}
