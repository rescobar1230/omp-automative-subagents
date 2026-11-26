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
 * exists and no delivery is recorded yet, core `recordStopShutdown` records
 * `sending` with the owner's session file as target; the matching
 * `tool_result` records `delivered` or `failed`. Core keeps the first
 * evidence, so this happens at most once per stop, and core
 * `expectedOwnerExit` can then explain a post-stop owner exit.
 *
 * The pending maps are module memory of the sending session (the tool_call
 * and tool_result hooks run in the same instance). A send lost to a reload
 * stays `sending` in the registry, which core reports as unresolved and never
 * replays.
 */
import { recordStopShutdown, recordWorkerShutdown } from "../../core/coordination.ts";
import { errorMessage } from "../extension.ts";
import type { ToolResultEvent } from "../host.ts";
import { findCallerImplementation, supervisedImplementations } from "../registry.ts";
import type { HookHandler } from "./index.ts";

const AGENT_TARGET = /^agent:\/\/([^/?#]+)$/;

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

interface StopSend {
  implementationId: string;
  targetSessionFile: string;
}

const stopSends = new Map<string, StopSend>();

/**
 * Supervisor `tool_call`: a `write agent://<owner agent id>` for an
 * implementation it supervises, with a durable stop and no shutdown evidence
 * yet, is the stop delivery. `sending` is persisted before the write runs.
 */
export const recordStopSending: HookHandler<"tool_call"> = (event, ctx, runtime) => {
  if (ctx.agent.kind !== "main" || event.toolName !== "write" || typeof event.input.path !== "string") return;
  const target = AGENT_TARGET.exec(event.input.path)?.[1];
  if (!target) return;
  try {
    for (const state of supervisedImplementations(ctx, runtime.coordinationDir, "stop delivery")) {
      const owner = state.owner;
      if (!owner || !state.execution.stop || state.execution.shutdown) continue;
      if ((owner.ownerIdentity?.agentId ?? owner.runtimeId) !== target) continue;
      recordStopShutdown({
        coordinationDir: runtime.coordinationDir,
        implementationId: state.implementationId,
        state: "sending",
        targetSessionFile: owner.sessionFile,
      });
      stopSends.set(event.toolCallId, { implementationId: state.implementationId, targetSessionFile: owner.sessionFile });
      return;
    }
  } catch (error) {
    // The write itself is the supervisor's; missing evidence leaves the exit unexplained, never blocked.
    console.error(`[omp-automative-subagents] stop delivery not recorded: ${errorMessage(error)}`);
  }
};

/** Supervisor `tool_result` of that same write: `delivered`, or `failed` with the error text. */
export const recordStopDelivery: HookHandler<"tool_result"> = (event, _ctx, runtime) => {
  const send = stopSends.get(event.toolCallId);
  if (!send) return;
  stopSends.delete(event.toolCallId);
  try {
    recordStopShutdown({
      coordinationDir: runtime.coordinationDir,
      implementationId: send.implementationId,
      state: event.isError ? "failed" : "delivered",
      targetSessionFile: send.targetSessionFile,
      ...(event.isError ? { error: errorText(event) } : {}),
    });
  } catch (error) {
    console.error(`[omp-automative-subagents] stop delivery outcome not recorded: ${errorMessage(error)}`);
  }
};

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
