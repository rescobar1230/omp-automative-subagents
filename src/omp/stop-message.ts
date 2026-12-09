/**
 * The fixed stop instruction the supervisor relays to the owner with
 * `write agent://<owner>`. Shared by the `stop` action, which issues it, and
 * the stop-delivery hook, which records the exact message as sending/outcome
 * evidence. Nothing else may be claimed as a stop delivery. `workerPaths` is
 * the stop record's issued snapshot, so the message stays reproducible after
 * worker state changes.
 */
import { runningWorkerPaths, type ImplementationState } from "../core/coordination.ts";
import { ownerAgentTarget } from "./caller.ts";

/** The one owner message for a durable stop. */
export function stopMessage(state: ImplementationState, workerPaths: string[]): string {
  const stop = state.execution.stop!;
  const reason = stop.reason?.replace(/\s+/g, " ").trim();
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
    (reason ? `. Reason: ${reason}` : "") +
    `. Durable stop intent is recorded: no new dispatch, worker resume, integration, or handover progression is authorized. ` +
    `${workers} Preserve dirty files and unintegrated work; do not clean up, retry, or start new work.${checkpoint}`
  );
}

/** The exact owner write that would record stop delivery evidence. */
export interface PendingStopDelivery {
  /** `agent://<owner>`: the address the supervisor must write. */
  target: string;
  /** The owner lease's session file, recorded as delivery evidence. */
  targetSessionFile: string;
  /** The single-line message built from the stop record's issued snapshot. */
  message: string;
  /** The rendered call: `write <target> <message>`. */
  instruction: string;
}

/**
 * The stop delivery still owed to this implementation's owner, or null when
 * there is no durable stop, any shutdown evidence already exists, or no owner
 * lease gives a target. This is the one match used by the delivery claim, the
 * paraphrase fence, `status`, and the quiet-point reason.
 */
export function pendingStopDelivery(state: ImplementationState): PendingStopDelivery | null {
  const stop = state.execution.stop;
  const owner = state.owner;
  if (!stop || state.execution.shutdown || !owner) return null;
  const issuedPaths = stop.issuedWorkerPaths ?? runningWorkerPaths(state);
  const target = ownerAgentTarget(owner);
  const message = stopMessage(state, issuedPaths);
  return { target, targetSessionFile: owner.sessionFile, message, instruction: `write ${target} ${message}` };
}
