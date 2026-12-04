/**
 * Relay delivery outcomes (wave 2 brief item 16, wave 1 invariant 4;
 * decisions.md "2026-11-26 — X2 findings F1, F2").
 *
 * Worker relay: while stopped, the fence (B1) lets the exact current owner
 * relay the stop to a running worker with one `write agent://<workerId>` per
 * run, after core `claimWorkerShutdownSend` recorded the send as `sending`.
 * The fence calls `noteRelayClaim` right after a successful claim; when that
 * same tool call completes, this `tool_result` handler records `delivered`,
 * or `failed` with the error text, through core `recordWorkerShutdown`.
 *
 * Owner stop delivery: the supervisor relays the `stop` instruction with its
 * own `write agent://<owner agent id>`. At `tool_call`, while a durable stop
 * exists and no delivery is recorded yet, only content exactly equal to the
 * stop message issued by the `stop` action is claimed; core `recordStopShutdown`
 * records `sending` with the owner's session file as target. The message is
 * rebuilt from the stop record's `issuedWorkerPaths` snapshot, so a worker that
 * finishes or starts between the stop and this write cannot change which write
 * counts; records written before the snapshot fall back to the live running
 * workers. The matching `tool_result` records `delivered` or `failed`. Core
 * keeps the first evidence, so this happens at most once per stop, and core
 * `expectedOwnerExit` can then explain a post-stop owner exit.
 *
 * The pending maps are module memory of the sending session (the tool_call
 * and tool_result hooks run in the same instance). A send lost to a reload
 * stays `sending` in the registry, which core reports as unresolved and never
 * replays.
 */
import { recordStopShutdown, recordWorkerShutdown, runningWorkerPaths } from "../../core/coordination.ts";
import { ownerAgentTarget } from "../caller.ts";
import { findCallerImplementation, supervisedImplementations } from "../registry.ts";
import { errorMessage } from "../results.ts";
import { stopMessage } from "../stop-message.ts";
import type { HookHandler } from "./index.ts";
import { errorText, watchToolDelivery } from "./tool-delivery.ts";

export interface RelayClaim {
  implementationId: string;
  workerId: string;
  runId: string;
}

const claims = new Map<string, RelayClaim>();

/** Remember the relay `write` whose shutdown send the fence just claimed. */
export function noteRelayClaim(toolCallId: string, claim: RelayClaim): void {
  claims.set(toolCallId, claim);
}

interface StopSend {
  implementationId: string;
  targetSessionFile: string;
}

const stopDelivery = watchToolDelivery<StopSend>({
  logTag: "stop delivery",
  delivery: {
    /**
     * Supervisor `tool_call`: a `write agent://<owner agent id>` for an
     * implementation it supervises, with a durable stop and no shutdown
     * evidence yet, is the stop delivery only when its content is exactly the
     * stop message the action issued. `sending` is persisted before the write
     * runs.
     */
    claim(event, ctx, runtime) {
      const path = event.input.path;
      const content = event.input.content;
      if (
        ctx.agent.kind !== "main" ||
        event.toolName !== "write" ||
        typeof path !== "string" ||
        !path.startsWith("agent://") ||
        typeof content !== "string"
      ) {
        return null;
      }
      for (const state of supervisedImplementations(ctx, runtime.coordinationDir, "stop delivery")) {
        const owner = state.owner;
        const stop = state.execution.stop;
        if (!owner || !stop || state.execution.shutdown) continue;
        if (ownerAgentTarget(owner) !== path) continue;
        // Compare against the message issued at stop time. The snapshot keeps
        // the claim stable when a worker finishes or starts before this write.
        const issuedPaths = stop.issuedWorkerPaths ?? runningWorkerPaths(state);
        if (content !== stopMessage(state, issuedPaths)) continue;
        recordStopShutdown({
          coordinationDir: runtime.coordinationDir,
          implementationId: state.implementationId,
          state: "sending",
          targetSessionFile: owner.sessionFile,
        });
        return { implementationId: state.implementationId, targetSessionFile: owner.sessionFile };
      }
      return null;
    },
    /** Supervisor `tool_result` of that same write: `delivered`, or `failed` with the error text. */
    complete(claim, delivered, error, runtime) {
      recordStopShutdown({
        coordinationDir: runtime.coordinationDir,
        implementationId: claim.implementationId,
        state: delivered ? "delivered" : "failed",
        targetSessionFile: claim.targetSessionFile,
        ...(error ? { error } : {}),
      });
    },
  },
});

export const recordStopSending = stopDelivery.sending;
export const recordStopDelivery = stopDelivery.outcome;

export const recordRelayResult: HookHandler<"tool_result"> = (event, ctx, runtime) => {
  const claim = claims.get(event.toolCallId);
  if (!claim) return;
  claims.delete(event.toolCallId);
  try {
    // Only the exact current owner's relay is recorded; anything else leaves
    // the claim `sending` (unresolved), never a fabricated outcome.
    const found = findCallerImplementation(ctx, runtime.coordinationDir);
    if (!found || found.caller !== "current-owner" || found.state.implementationId !== claim.implementationId) return;
    if (event.toolName !== "write" || event.input.path !== `agent://${claim.workerId}`) return;
    const worker = found.state.workers[claim.workerId];
    recordWorkerShutdown({
      coordinationDir: runtime.coordinationDir,
      implementationId: claim.implementationId,
      workerId: claim.workerId,
      runId: claim.runId,
      state: event.isError ? "failed" : "delivered",
      targetSessionFile: worker?.sessionFile ?? null,
      expectedRuntimeId: claim.workerId,
      ...(event.isError ? { error: errorText(event) } : {}),
    });
  } catch (error) {
    // A refused record (run changed, already terminal) keeps durable evidence as is.
    console.error(`[omp-automative-subagents] relay outcome not recorded: ${errorMessage(error)}`);
  }
};
