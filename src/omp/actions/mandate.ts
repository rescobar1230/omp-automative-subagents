import { resolve } from "node:path";

import {
  CoordinationError,
  readImplementation,
  reconcileInstruction,
  setMandateBaseline,
  type ImplementationState,
} from "../../core/coordination.ts";
import { projectStatus } from "../../core/projection.ts";
import { classifyCaller } from "../caller.ts";
import { resolveSupervisor } from "../../core/succession.ts";
import type { ExtensionContext } from "../host.ts";
import { buildContinuation, continuationStatusText, coordinationErrorResult } from "./continuation.ts";
import type { ActionHandler } from "./index.ts";

/** Read the addressed registry (brief invariant 1); throws a `CoordinationError`. */
export function readAddressedImplementation(
  params: Record<string, unknown>,
  coordinationDir: string,
): ImplementationState {
  const implementationId = typeof params.implementation === "string" ? params.implementation.trim() : "";
  if (!implementationId) {
    throw new CoordinationError("invalid", "subagent_handover requires `implementation`.", { recoverable: false });
  }
  const state = readImplementation(coordinationDir, implementationId);
  if (!state) {
    throw new CoordinationError(
      "not-found",
      `No managed implementation "${implementationId}" exists in ${coordinationDir}.`,
    );
  }
  return state;
}

/**
 * Supervisor-only gate (pi `assertSupervisor` plus the session-file lineage
 * check). Every managed child gets pi's supervisor-only refusal.
 */
export function assertSupervisorCaller(ctx: ExtensionContext, state: ImplementationState): void {
  if (classifyCaller(ctx, state) !== "supervisor") {
    throw new CoordinationError(
      "forbidden",
      ctx.agent.kind === "main"
        ? `This session is not the supervisor of implementation "${state.implementationId}" ` +
            `(foreign or restarted session authority is rejected).`
        : "subagent_handover is supervisor-only except for the exact current owner's read-only action=status and " +
            "scope-free action=reconcile. Orchestrators and workers must not record/replace a mandate, stop, prepare, commit, " +
            "cancel, recover, or otherwise mutate the implementation.",
      { recoverable: false },
    );
  }
  const supervisor = resolveSupervisor(state);
  const actualFile = ctx.sessionManager.getSessionFile();
  if (supervisor.sessionFile && actualFile && resolve(supervisor.sessionFile) !== resolve(actualFile)) {
    throw new CoordinationError(
      "forbidden",
      "This session file does not match the durable supervisor lineage; cross-session handover is rejected.",
      { recoverable: false },
    );
  }
}

interface MandateParams {
  brief_ref?: unknown;
  frontier_ref?: unknown;
  frontier_contract_ids?: unknown;
  contracts?: unknown;
  decisions?: unknown;
  unresolved_choices?: unknown;
  integrated?: unknown;
  candidates?: unknown;
  worker_assignments?: unknown;
  next_actions?: unknown;
  exclusions?: unknown;
}

/**
 * Map pi's snake_case tool packet onto core's packet. Core validates every
 * field; a malformed entry is passed through unchanged so core rejects it.
 */
function corePacket(mandate: MandateParams): Record<string, unknown> {
  const mapEntries = (value: unknown, map: (entry: Record<string, unknown>) => Record<string, unknown>) =>
    Array.isArray(value)
      ? value.map((entry: unknown) => (entry && typeof entry === "object" ? map(entry as Record<string, unknown>) : entry))
      : value;
  return {
    briefRef: mandate.brief_ref,
    frontierRef: mandate.frontier_ref,
    frontierContractIds: mandate.frontier_contract_ids,
    contracts: mapEntries(mandate.contracts, (entry) => ({ id: entry.id, revision: entry.revision })),
    decisions: mandate.decisions,
    unresolvedChoices: mandate.unresolved_choices,
    integrated: mandate.integrated,
    candidates: mandate.candidates,
    assignments: mapEntries(mandate.worker_assignments, (entry) => ({
      workerId: entry.worker_id,
      assignment: entry.assignment,
    })),
    nextActions: mandate.next_actions,
    exclusions: mandate.exclusions,
  };
}

/** Supervisor records or replaces the structured scope packet (pi `index.ts` 7620–7682). */
export const mandate: ActionHandler = async (params, ctx, runtime) => {
  try {
    const state = readAddressedImplementation(params, runtime.coordinationDir);
    assertSupervisorCaller(ctx, state);
    if (!params.mandate || typeof params.mandate !== "object") {
      throw new CoordinationError(
        "invalid",
        "action=mandate requires the structured mandate packet (brief, frontier, contracts, decisions, unresolved choices, integrated/candidates, worker assignments, next actions, exclusions).",
        { recoverable: false },
      );
    }
    const recorded = setMandateBaseline({
      coordinationDir: runtime.coordinationDir,
      implementationId: state.implementationId,
      supervisorSessionId: ctx.sessionManager.getSessionId(),
      supervisorSessionFile: ctx.sessionManager.getSessionFile() ?? null,
      packet: corePacket(params.mandate as MandateParams),
    });
    const continuation = buildContinuation(recorded.state);
    const conflictText =
      recorded.conflicts.length > 0
        ? `\n\nConflicts (dispatch stays fenced until repaired):\n- ${recorded.conflicts.join("\n- ")}`
        : "";
    return {
      content: [
        {
          type: "text",
          text:
            `Mandate baseline revision ${recorded.baseline.revision} recorded for implementation "${state.implementationId}" ` +
            `(digest ${recorded.baseline.digest}). Any earlier reconciliation is now stale. ` +
            `The exact current owner must reconcile this revision before dispatch: tell it to ` +
            `${reconcileInstruction(state.implementationId, recorded.baseline.revision, recorded.baseline.digest)}. ` +
            `Adoption, event delivery, read-only inspection, and shutdown coordination remain available regardless.${conflictText}\n\n` +
            continuationStatusText(continuation),
        },
      ],
      details: {
        status: "mandate-recorded",
        baseline: recorded.baseline,
        conflicts: recorded.conflicts,
        ...projectStatus(recorded.state),
        continuation,
      },
    };
  } catch (error) {
    return coordinationErrorResult(error);
  }
};
