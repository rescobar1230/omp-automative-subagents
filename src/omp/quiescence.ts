import { readSubagentActivityFile } from "../core/activity.ts";
import { evaluateQuiescence, type ImplementationState } from "../core/coordination.ts";

export interface QuiescenceResult {
  quiescent: boolean;
  reason: string;
}

/**
 * Whether a prepared handover may commit (plan §4.1 A, v1): the outgoing owner
 * acknowledged its checkpoint, its own telemetry shows it settled after that
 * ack (core `evaluateQuiescence`), and the registry records zero running
 * workers. A worker's completion goes only to the session that spawned it, so
 * a replacement owner could never receive it; commit therefore waits.
 *
 * The owner's telemetry file is the one P2 writes at `owner.activityFile`
 * (keyed by the owner's agent id). A missing or unreadable file fails closed.
 */
export function ownerQuiescence(state: ImplementationState): QuiescenceResult {
  const owner = state.owner;
  const handover = state.handover;
  if (!owner || !handover) return { quiescent: false, reason: "no owner or handover is recorded" };
  const running = Object.values(state.workers).filter((worker) => worker.status === "running").length;
  if (running > 0) {
    return {
      quiescent: false,
      reason: `${running} running worker${running === 1 ? "" : "s"} must finish first (commit requires zero running workers)`,
    };
  }
  let snapshot = null;
  if (owner.activityFile) {
    const read = readSubagentActivityFile(owner.activityFile, owner.runtimeId);
    if (read.ok) snapshot = read.activity;
  }
  return evaluateQuiescence(owner, handover.readyAck, snapshot);
}
