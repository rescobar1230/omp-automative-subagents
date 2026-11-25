import { CoordinationError, reconcileMandate, type ImplementationState } from "../../core/coordination.ts";
import { projectStatus } from "../../core/projection.ts";
import { classifyCaller } from "../caller.ts";
import type { ExtensionContext } from "../host.ts";
import type { ActionHandler } from "./index.ts";
import { buildContinuation, continuationStatusText, coordinationErrorResult } from "./continuation.ts";
import { readAddressedImplementation } from "./mandate.ts";

/**
 * Reconciliation is scope-free: only the expected baseline revision/digest are
 * accepted, and any other key is refused rather than ignored (pi
 * `RECONCILE_INPUT_KEYS`, minus `coordination_dir` per brief invariant 1).
 */
const RECONCILE_INPUT_KEYS: Record<string, true> = {
  action: true,
  implementation: true,
  expected_revision: true,
  expected_digest: true,
};

/** pi `isExactOwnerActionInvocation` for `reconcile`, on omp caller identity. */
function isExactOwnerReconcile(params: Record<string, unknown>, ctx: ExtensionContext, state: ImplementationState): boolean {
  if (classifyCaller(ctx, state) !== "current-owner") return false;
  if (state.owner?.status !== "active") return false;
  const revision = params.expected_revision;
  if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 1) return false;
  if (typeof params.expected_digest !== "string" || !/^[0-9a-f]{64}$/.test(params.expected_digest)) return false;
  return Object.keys(params).every((key) => Object.hasOwn(RECONCILE_INPUT_KEYS, key));
}

/** The exact current owner acknowledges the supervisor baseline (pi `index.ts` 7276–7317, 7684–7692). */
export const reconcile: ActionHandler = async (params, ctx, runtime) => {
  try {
    const state = readAddressedImplementation(params, runtime.coordinationDir);
    if (classifyCaller(ctx, state) === "supervisor") {
      throw new CoordinationError(
        "forbidden",
        "action=reconcile is reserved for the exact current managed owner. A supervisor cannot acknowledge a mandate on the owner's behalf; record/repair the baseline, then let that owner reconcile.",
        { recoverable: false },
      );
    }
    if (!isExactOwnerReconcile(params, ctx, state)) {
      throw new CoordinationError(
        "forbidden",
        "This managed-child action is available only to the exact active owner (matching implementation, generation, " +
          "session file, and runtime id). Reconciliation accepts only expected_revision/expected_digest; it must not carry " +
          "scope, handover, stop, or recovery inputs. Foreign, stale, worker, exited, or paused callers are denied.",
        { recoverable: false },
      );
    }
    const owner = state.owner!;
    const reconciled = reconcileMandate({
      coordinationDir: runtime.coordinationDir,
      implementationId: state.implementationId,
      generation: owner.generation,
      sessionFile: owner.sessionFile,
      // Brief invariant 2: the caller identity is the omp agent id.
      runtimeId: ctx.agent.id,
      expectedRevision: params.expected_revision as number,
      expectedDigest: params.expected_digest as string,
    });
    const continuation = buildContinuation(reconciled.state);
    return {
      content: [
        {
          type: "text",
          text:
            `Mandate baseline revision ${reconciled.reconciliation.baselineRevision} reconciled for generation ` +
            `${reconciled.reconciliation.generation}. Dispatch remains subject to stop/handover fences and to the recorded ` +
            `frontier and exclusions; unresolved choices were not resolved.\n\n` +
            continuationStatusText(continuation),
        },
      ],
      details: {
        status: "reconciled",
        reconciliation: reconciled.reconciliation,
        ...projectStatus(reconciled.state),
        continuation,
      },
    };
  } catch (error) {
    return coordinationErrorResult(error);
  }
};
