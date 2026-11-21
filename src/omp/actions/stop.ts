import {
  CoordinationError,
  readImplementation,
  reconcileShutdown,
  requestStop,
  type ImplementationState,
  type ShutdownEvidenceInput,
} from "../../core/coordination.ts";
import { projectStatus } from "../../core/projection.ts";
import { classifyCaller } from "../caller.ts";
import type { ToolResult } from "../host.ts";
import type { ActionHandler } from "./index.ts";

/** The one `write` the supervisor issues to deliver a stop (brief invariant 4). */
export interface StopInstruction {
  tool: "write";
  path: string;
  content: string;
}

function refusal(code: string, message: string): ToolResult {
  return { content: [{ type: "text", text: message }], details: { error: message, code }, isError: true };
}

/**
 * The fixed owner message. omp has no pane send: the supervisor relays it with
 * `write agent://<owner>`, and the owner relays the stop to each running worker
 * (B1 allows one `write agent://<worker>` per run while fenced).
 */
function stopMessage(state: ImplementationState, workerPaths: string[]): string {
  const stop = state.execution.stop!;
  const workers = workerPaths.length
    ? `Tell each running worker to stop and preserve its work, exactly once each: ${workerPaths
        .map((path) => `write ${path}`)
        .join(", ")}. A worker shutdown is not a new task.`
    : "No running workers are registered.";
  return (
    `STOP REQUESTED for implementation "${state.implementationId}" by supervisor ${stop.supervisorSessionId} ` +
    `at ${new Date(stop.requestedAt).toISOString()}` +
    (stop.reason ? `. Reason: ${stop.reason}` : "") +
    `. Durable stop intent is recorded: no new dispatch, worker resume, integration, or handover progression is authorized. ` +
    `${workers} Preserve dirty files and unintegrated work; do not clean up, retry, or start new work. Then end your turn.`
  );
}

export const stop: ActionHandler = async (params, ctx, runtime) => {
  const implementationId = params.implementation;
  if (typeof implementationId !== "string" || !implementationId) {
    return refusal("invalid", "subagent_handover stop requires `implementation`.");
  }
  const coordinationDir = runtime.coordinationDir;
  try {
    const existing = readImplementation(coordinationDir, implementationId);
    if (!existing) return refusal("not-found", `No managed implementation "${implementationId}".`);
    if (classifyCaller(ctx, existing) !== "supervisor") {
      return refusal(
        "forbidden",
        `Only the supervisor session of implementation "${implementationId}" may stop it; nothing was changed.`,
      );
    }
    // Core validates these bounded, supervisor-supplied references.
    const evidence: ShutdownEvidenceInput = {
      ...(params.candidates !== undefined ? { candidates: params.candidates as ShutdownEvidenceInput["candidates"] } : {}),
      ...(params.dirty_worktrees !== undefined
        ? { dirtyWorktrees: params.dirty_worktrees as ShutdownEvidenceInput["dirtyWorktrees"] }
        : {}),
      ...(params.check_gaps !== undefined ? { checkGaps: params.check_gaps as string[] } : {}),
      ...(params.review_gaps !== undefined ? { reviewGaps: params.review_gaps as string[] } : {}),
    };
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
    const workerPaths = Object.values(stopped.state.workers)
      .filter((worker) => worker.status === "running")
      .map((worker) => `agent://${worker.workerId}`);
    const owner = stopped.state.owner;
    const instruction: StopInstruction | null =
      stopped.created && owner
        ? {
            tool: "write",
            path: `agent://${owner.ownerIdentity?.agentId ?? owner.runtimeId}`,
            content: stopMessage(stopped.state, workerPaths),
          }
        : null;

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
      content: [{ type: "text", text: lines.join("\n") }],
      details: {
        status: stopped.created ? "stop-requested" : "stop-preserved",
        created: stopped.created,
        instruction,
        workersToStop: instruction ? workerPaths : [],
        ...snapshot,
      },
    };
  } catch (error) {
    if (error instanceof CoordinationError) return refusal(error.code, error.message);
    throw error;
  }
};
