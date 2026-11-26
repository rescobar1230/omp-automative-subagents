/**
 * Relay delivery outcome (wave 2 brief item 16, wave 1 invariant 4).
 *
 * While stopped, the fence (B1) lets the exact current owner relay the stop to
 * a running worker with one `write agent://<workerId>` per run, after core
 * `claimWorkerShutdownSend` recorded the send as `sending`. The fence calls
 * `noteRelayClaim` right after a successful claim; when that same tool call
 * completes, this `tool_result` handler records `delivered`, or `failed` with
 * the error text, through core `recordWorkerShutdown`.
 *
 * The claim map is module memory of the owner's session (the fence and this
 * handler run in the same instance). A claim lost to a reload stays `sending`
 * in the registry, which core reports as unresolved and never replays.
 */
import { recordWorkerShutdown } from "../../core/coordination.ts";
import type { ToolResultEvent } from "../host.ts";
import { findCallerImplementation } from "../registry.ts";
import type { HookHandler } from "./index.ts";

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

function errorText(event: ToolResultEvent): string {
  const text = event.content
    .map((part) => part.text ?? "")
    .join("\n")
    .trim();
  return text || "the relay write failed without an error message";
}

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
    console.error(`[omp-automative-subagents] relay outcome not recorded: ${String(error)}`);
  }
};
