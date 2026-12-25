/**
 * `subagent_handover` action `prepare` (wave 2 brief item 12), ported from pi
 * `index.ts` 7892–7955 and `buildCheckpointRequest` (3449–3459).
 *
 * omp has no pane steer: instead of sending the checkpoint request itself,
 * prepare records the prepared journal through core `beginHandover` and returns
 * the exact `write agent://<owner>` the supervisor must issue. The durable
 * journal is the authority; a reload restores from it and never re-prepares.
 */
import { CoordinationError, beginHandover, isExecutionFenced, type HandoverRecord } from "../../core/coordination.ts";
import { ownerAgentTarget } from "../caller.ts";
import { isTicketOwnerAgent, ticketOwnerBriefRequest } from "../ticket-owner-brief.ts";
import { coordinationErrorResult } from "./continuation.ts";
import type { ActionHandler } from "./index.ts";
import { assertSupervisorCaller, readAddressedImplementation } from "./mandate.ts";

/** The one `write` the supervisor issues to deliver the checkpoint request. */
export interface CheckpointInstruction {
  tool: "write";
  path: string;
  content: string;
}

export function checkpointRequest(handover: HandoverRecord, ownerAgent: string | null): string {
  const brief = isTicketOwnerAgent(ownerAgent)
    ? `${ticketOwnerBriefRequest()} The checkpoint is persisted at ${handover.checkpointPath}.`
    : `Write a concise durable checkpoint (stage, decisions, evidence paths, remaining work, live workers); it is persisted at ${handover.checkpointPath}.`;
  return (
    `HANDOVER PREPARE ${handover.id} · generation ${handover.fromGeneration} → ${handover.toGeneration}.\n\n` +
    `Stop dispatching, resuming, integrating, or mutating implementation work. ${brief} ` +
    `Acknowledge readiness by calling:\n` +
    `subagent_ready({ handover_id: "${handover.id}", generation: ${handover.fromGeneration}, checkpoint: "…", summary: "…", pending_work: "…" })\n\n` +
    `After acknowledging, end your turn and wait. Do not poll, and do not start new workers.` +
    (handover.reason ? `\n\nReason: ${handover.reason}` : "")
  );
}

export const prepare: ActionHandler = async (params, ctx, runtime) => {
  try {
    const state = readAddressedImplementation(params, runtime.coordinationDir);
    assertSupervisorCaller(ctx, state);
    // Durable stop is surfaced before handover readiness, so a supervisor is
    // never told the only blocker is a missing checkpoint.
    if (isExecutionFenced(state)) {
      throw new CoordinationError(
        "conflict",
        `Implementation "${state.implementationId}" has durable stop intent (execution ${state.execution.state}); ` +
          `prepare would authorize new work and was refused. Only read-only inspection, checkpoint preservation, and ` +
          `explicit recovery inspection remain available.`,
        {
          hint: "A stopped implementation requires a separately authorized restart; cancelling/adopting a handover never restarts it.",
        },
      );
    }
    const prepared = beginHandover({
      coordinationDir: runtime.coordinationDir,
      implementationId: state.implementationId,
      supervisorSessionId: ctx.sessionManager.getSessionId(),
      isSubagentProcess: false,
      ...(typeof params.reason === "string" && params.reason ? { reason: params.reason } : {}),
    });
    const handover = prepared.handover!;
    const owner = prepared.owner!;
    const instruction: CheckpointInstruction = {
      tool: "write",
      path: ownerAgentTarget(owner),
      content: checkpointRequest(handover, owner.agent),
    };
    return {
      content: [
        {
          type: "text",
          text:
            `Handover ${handover.id} prepared for implementation "${state.implementationId}". Generation ` +
            `${handover.fromGeneration} is fenced from new dispatch. Send this exact checkpoint request once with ` +
            `\`${instruction.tool} ${instruction.path}\`:\n${instruction.content}\n\n` +
            `Then wait for the owner's subagent_ready acknowledgement and quiescence before action=commit. Do not assume completion.`,
        },
      ],
      details: {
        status: "prepared",
        handoverId: handover.id,
        generation: handover.fromGeneration,
        checkpointPath: handover.checkpointPath,
        instruction,
      },
    };
  } catch (error) {
    return coordinationErrorResult(error);
  }
};
