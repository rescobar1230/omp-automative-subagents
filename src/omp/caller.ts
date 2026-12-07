import { CoordinationError, type ImplementationState, type OwnerLease } from "../core/coordination.ts";
import { resolveSupervisor } from "../core/succession.ts";
import type { ExtensionContext } from "./host.ts";

export type CallerClass = "supervisor" | "current-owner" | "fresh-owner" | "other";

/**
 * The registry fields caller classification reads. A chained registry must also
 * carry `supervisorChain` and `coordinationDir`; both are optional here only so
 * legacy/tampered shims classify exactly as before (no chain means the
 * establishment id decides).
 */
export type CallerState = Pick<ImplementationState, "supervisorSessionId" | "owner" | "handover"> & {
  supervisorChain?: string | null;
  coordinationDir?: string;
};

/**
 * Who is calling, from omp's own identity (plan §4.6). Extension tools reach
 * every child regardless of its `tools:` list (S1), so every owner-only or
 * supervisor-only path gates on this, never on the agent definition.
 */
export function classifyCaller(ctx: ExtensionContext, state: CallerState | null): CallerClass {
  if (!state) return "other";
  if (ctx.agent.kind === "main") {
    // A foreign main session on the same coordination dir is not the supervisor.
    const supervisorSessionId =
      state.supervisorChain == null
        ? state.supervisorSessionId
        : resolveSupervisor({
            coordinationDir: requireCoordinationDir(state),
            supervisorChain: state.supervisorChain,
            supervisorSessionId: state.supervisorSessionId,
            supervisorSessionFile: null,
          }).sessionId;
    return ctx.sessionManager.getSessionId() === supervisorSessionId ? "supervisor" : "other";
  }
  if (state.owner && holdsLease(ctx, state.owner)) return "current-owner";
  const handover = state.handover;
  if (handover?.phase === "committed" && handover.toOwner && holdsLease(ctx, handover.toOwner)) {
    return "fresh-owner";
  }
  return "other";
}

/** A chain-naming registry without its directory cannot resolve authority. */
function requireCoordinationDir(state: CallerState): string {
  if (!state.coordinationDir) {
    throw new CoordinationError(
      "corrupt",
      "A registry naming a supervisor chain must carry its coordination directory.",
      { recoverable: false },
    );
  }
  return state.coordinationDir;
}

/**
 * Session file must match; when the lease recorded an observed omp identity,
 * the agent id must match too. Leases without identity fall back to the
 * session file alone, as the core treats identity as optional evidence.
 */
export function holdsLease(ctx: ExtensionContext, lease: OwnerLease): boolean {
  if (ctx.sessionManager.getSessionFile() !== lease.sessionFile) return false;
  return !lease.ownerIdentity || lease.ownerIdentity.agentId === ctx.agent.id;
}

/**
 * The `agent://<id>` address of an owner lease (invariant 2): its observed omp
 * agent id, or the recorded runtime id for a lease without identity evidence.
 * Every supervisor instruction to the owner, and the stop delivery match, use it.
 */
export function ownerAgentTarget(owner: OwnerLease): string {
  return `agent://${owner.ownerIdentity?.agentId ?? owner.runtimeId}`;
}
