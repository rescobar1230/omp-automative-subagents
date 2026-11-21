import { canDispatch } from "../../core/coordination.ts";
import { findCallerImplementation } from "../registry.ts";
import type { HookHandler } from "./index.ts";

/**
 * Owner-side `before_subagent_spawn` gate. The current owner's spawn goes
 * through core `canDispatch`, which refuses on the stop fence, a prepared or
 * committed handover, an inactive owner, or an unreconciled mandate, in that
 * order. Unmanaged sessions and non-owner callers are left alone (invariant 8;
 * the supervisor's spawns belong to the establish/launch hooks). An unreadable
 * registry throws out of `findCallerImplementation`, as for every hook.
 */
export const gateWorkerSpawn: HookHandler<"before_subagent_spawn"> = (_event, ctx, runtime) => {
  const found = findCallerImplementation(ctx, runtime.coordinationDir);
  if (!found || found.caller !== "current-owner" || !found.state.owner) return;
  const decision = canDispatch(found.state, found.state.owner.generation, "task", {
    sessionFile: ctx.sessionManager.getSessionFile() ?? null,
    runtimeId: ctx.agent.id,
  });
  if (decision.allowed) return;
  return { block: true, reason: decision.reason ?? `Dispatch refused for implementation "${found.state.implementationId}".` };
};
