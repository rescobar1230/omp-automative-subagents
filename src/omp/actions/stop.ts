import {
  CoordinationError,
  readImplementation,
  reconcileShutdown,
  requestStop,
  runningWorkerPaths,
  type ShutdownEvidenceInput,
} from "../../core/coordination.ts";
import { projectStatus, type ImplementationStatus } from "../../core/projection.ts";
import { classifyCaller } from "../caller.ts";
import type { Runtime } from "../extension.ts";
import type { ExtensionContext } from "../host.ts";
import { coordinationErrorResult } from "./continuation.ts";
import { pendingStopDelivery } from "../stop-message.ts";
import type { ActionHandler } from "./index.ts";

/** The one `write` the supervisor issues to deliver a stop (brief invariant 4). */
export interface StopInstruction {
  tool: "write";
  path: string;
  content: string;
}

/** Core validates these bounded, supervisor-supplied references. */
function shutdownEvidence(params: Record<string, unknown>): ShutdownEvidenceInput {
  return {
    ...(params.candidates !== undefined ? { candidates: params.candidates as ShutdownEvidenceInput["candidates"] } : {}),
    ...(params.dirty_worktrees !== undefined
      ? { dirtyWorktrees: params.dirty_worktrees as ShutdownEvidenceInput["dirtyWorktrees"] }
      : {}),
    ...(params.check_gaps !== undefined ? { checkGaps: params.check_gaps as string[] } : {}),
    ...(params.review_gaps !== undefined ? { reviewGaps: params.review_gaps as string[] } : {}),
  };
}

interface ImplementationStopOutcome {
  implementationId: string;
  created: boolean;
  instruction: StopInstruction | null;
  workersToStop: string[];
  snapshot: ImplementationStatus;
  lines: string[];
}

/** The per-implementation result projection shared by both stop entry points. */
function stopDetail(outcome: ImplementationStopOutcome) {
  return {
    status: outcome.created ? "stop-requested" : "stop-preserved",
    created: outcome.created,
    instruction: outcome.instruction,
    workersToStop: outcome.workersToStop,
    ...outcome.snapshot,
  };
}

/**
 * The exact per-implementation stop semantics (slice A2): a durable stop, the
 * shutdown manifest, and the supervisor's single instruction.
 */
function stopOne(
  implementationId: string,
  params: Record<string, unknown>,
  ctx: ExtensionContext,
  runtime: Runtime,
  evidence: ShutdownEvidenceInput,
): ImplementationStopOutcome {
  const coordinationDir = runtime.coordinationDir;
  const existing = readImplementation(coordinationDir, implementationId);
  if (!existing) throw new CoordinationError("not-found", `No managed implementation "${implementationId}".`);
  if (classifyCaller(ctx, existing) !== "supervisor") {
    throw new CoordinationError(
      "forbidden",
      `Only the supervisor session of implementation "${implementationId}" may stop it; nothing was changed.`,
    );
  }
  const stopped = requestStop({
    coordinationDir,
    implementationId,
    supervisorSessionId: ctx.sessionManager.getSessionId(),
    supervisorSessionFile: ctx.sessionManager.getSessionFile() ?? null,
    isSubagentProcess: false,
    ...(typeof params.reason === "string" && params.reason ? { reason: params.reason } : {}),
    ...(Object.keys(evidence).length > 0 ? { evidence } : {}),
  });

  // Only a newly created stop issues the instruction; a repeat never does.
  // The one pending-delivery helper rebuilds it from the stop record's issued
  // snapshot, never the live worker set, so issuer and fence agree.
  const pending = stopped.created ? pendingStopDelivery(stopped.state) : null;
  const instruction: StopInstruction | null = pending
    ? { tool: "write", path: pending.target, content: pending.message }
    : null;
  const workerPaths = stopped.state.execution.stop?.issuedWorkerPaths ?? runningWorkerPaths(stopped.state);

  const reconciliation = reconcileShutdown({ coordinationDir, implementationId });
  const snapshot = projectStatus(reconciliation.state);
  const accounting = snapshot.execution.shutdownAccounting;
  const lines: string[] = [
    stopped.created
      ? `Durable stop recorded for implementation "${implementationId}".`
      : `Stop already recorded for implementation "${implementationId}"; the original provenance and timestamp are preserved and no new instruction is issued.`,
  ];
  if (instruction) {
    lines.push(
      `Send this exact message once with \`${instruction.tool} ${instruction.path}\`:`,
      instruction.content,
    );
  } else if (stopped.created) {
    lines.push("The implementation has no owner, so there is no one to message.");
  }
  if (accounting) {
    const unresolved = accounting.unresolved;
    lines.push(
      `Worker accounting is ${accounting.kind}` +
        (unresolved.length
          ? ` (${accounting.unresolvedCount} unresolved: ${unresolved
              .map((entry) => `${entry.name} [${entry.disposition}]`)
              .join(", ")}).`
          : " (all workers have terminal evidence)."),
    );
    lines.push(
      accounting.projection.freshness === "current"
        ? `Shutdown manifest projection is current at ${accounting.projection.path} (registry revision ${accounting.projection.registryRevision}).`
        : `Shutdown manifest projection is ${accounting.projection.freshness}` +
            (accounting.projection.error ? ` (${accounting.projection.error})` : "") +
            ` at ${accounting.projection.path}; durable worker accounting remains in the registry.`,
    );
  }
  if (reconciliation.projectionError) {
    lines.push(`The shutdown manifest projection could not be written: ${reconciliation.projectionError}.`);
  }
  lines.push(
    "Accounting completes only on terminal worker evidence; the stop does not kill the owner or cancel already-running tools. " +
      "A restart requires fresh explicit supervisor authorization referencing a renewed mandate.",
  );
  return {
    implementationId,
    created: stopped.created,
    instruction,
    workersToStop: instruction ? workerPaths : [],
    snapshot,
    lines,
  };
}

export const stop: ActionHandler = async (params, ctx, runtime) => {
  try {
    if (params.run !== undefined) {
      throw new CoordinationError(
        "invalid",
        "subagent_handover stop takes exactly one `implementation`; the `run` parameter was removed.",
      );
    }
    const implementationId = params.implementation;
    if (typeof implementationId !== "string" || !implementationId) {
      throw new CoordinationError("invalid", "subagent_handover stop requires `implementation`.");
    }
    const outcome = stopOne(implementationId, params, ctx, runtime, shutdownEvidence(params));
    return {
      content: [{ type: "text", text: outcome.lines.join("\n") }],
      details: stopDetail(outcome),
    };
  } catch (error) {
    return coordinationErrorResult(error);
  }
};
