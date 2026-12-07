/**
 * `subagent_handover` action `cancel` (wave 2 brief item 12), ported from pi
 * `index.ts` 7744–7771 and 8007–8024.
 *
 * Core `cancelHandover` restores the fenced owner lease. Only a genuinely
 * restored live owner (active, not an owner-recovery journal, not stopped) is
 * told to resume, and in omp that message is an instruction the supervisor
 * sends with `write agent://<owner>`; a dead or stopped owner gets none.
 */
import {
  CoordinationError,
  cancelHandover,
  isExecutionFenced,
  type ImplementationState,
} from "../../core/coordination.ts";
import { settleSuccessionOwed } from "../../core/succession.ts";
import { projectStatus } from "../../core/projection.ts";
import { ownerAgentTarget } from "../caller.ts";
import { markResultsDelivered } from "../delivery.ts";
import type { ExtensionContext, ToolResult } from "../host.ts";
import { errorMessage } from "../results.ts";
import { coordinationErrorResult } from "./continuation.ts";
import type { ActionHandler } from "./index.ts";
import { assertSupervisorCaller, readAddressedImplementation } from "./mandate.ts";

/** The one `write` the supervisor issues to tell a restored owner to resume. */
export interface ResumeInstruction {
  tool: "write";
  path: string;
  content: string;
}

/**
 * Settle the succession commit a handover's registry change made unnecessary.
 * The handover change is already durable, so a record that cannot be settled is
 * logged and never turns the action into an error (D26).
 */
export function settleOwedHandover(
  state: Pick<ImplementationState, "coordinationDir" | "implementationId" | "supervisorChain">,
  handoverId: string,
  action: "cancel" | "commit" | "abandon",
): void {
  if (state.supervisorChain == null) return;
  try {
    settleSuccessionOwed({
      coordinationDir: state.coordinationDir,
      chain: state.supervisorChain,
      implementationId: state.implementationId,
      handoverId,
    });
  } catch (error) {
    console.error(
      `[omp-automative-subagents] succession owed ${action} not settled for ${state.implementationId} ` +
        `(${handoverId}): ${errorMessage(error)}`,
    );
  }
}

export interface CancelOutcome {
  handoverId: string;
  state: ImplementationState;
  /** Null when the restored lease is not a live owner that may resume. */
  instruction: ResumeInstruction | null;
}

/**
 * Cancel the addressed (or current) prepared handover. Shared by
 * `action=cancel` and `recover mode=cancel`; the caller must already be the
 * verified supervisor.
 */
export function performCancel(
  params: Record<string, unknown>,
  ctx: ExtensionContext,
  state: ImplementationState,
): CancelOutcome {
  const handoverId =
    typeof params.handover_id === "string" && params.handover_id ? params.handover_id : state.handover?.id;
  if (!handoverId) throw new CoordinationError("not-ready", "There is no handover to cancel.");
  const cancelled = cancelHandover({
    coordinationDir: state.coordinationDir,
    implementationId: state.implementationId,
    supervisorSessionId: ctx.sessionManager.getSessionId(),
    isSubagentProcess: false,
    handoverId,
  });
  if (cancelled.supervisorChain != null) {
    // The cancel is durable; a record that cannot be settled must not turn it
    // into an error.
    settleOwedHandover(cancelled, handoverId, "cancel");
  }
  // The restored lease may deliver again unless stopped or exited (delivery.ts).
  markResultsDelivered(cancelled);
  const owner = cancelled.owner;
  // A synthesized exited-owner recovery has no live owner, and resuming a dead
  // lease would resurrect it. A stopped implementation is never told to resume.
  const resumable =
    !!owner &&
    owner.status === "active" &&
    cancelled.handover?.origin !== "owner-recovery" &&
    !isExecutionFenced(cancelled);
  const instruction: ResumeInstruction | null = resumable
    ? {
        tool: "write",
        path: ownerAgentTarget(owner),
        content:
          `HANDOVER ${handoverId} CANCELLED before transfer. The previous ownership lease is restored; ` +
          `resume normal coordination. No fresh owner was started.`,
      }
    : null;
  return { handoverId, state: cancelled, instruction };
}

/** Result text and details shared by `cancel` and `recover mode=cancel`. */
export function cancelResult(outcome: CancelOutcome, restoredText: string, exitedText: string): ToolResult {
  const exited = outcome.state.owner?.status === "exited";
  const lines = [exited ? exitedText : restoredText];
  if (outcome.instruction) {
    lines.push(
      `Send this exact message once with \`${outcome.instruction.tool} ${outcome.instruction.path}\`:`,
      outcome.instruction.content,
    );
  } else if (!exited && isExecutionFenced(outcome.state)) {
    lines.push("Durable stop intent is recorded, so the restored owner is not told to resume.");
  }
  return {
    content: [{ type: "text", text: lines.join("\n") }],
    details: { status: "cancelled", instruction: outcome.instruction, ...projectStatus(outcome.state) },
  };
}

export const cancel: ActionHandler = async (params, ctx, runtime) => {
  try {
    const state = readAddressedImplementation(params, runtime.coordinationDir);
    assertSupervisorCaller(ctx, state);
    const outcome = performCancel(params, ctx, state);
    return cancelResult(
      outcome,
      `Handover ${outcome.handoverId} cancelled; the existing owner remains active across its workers.`,
      `Handover ${outcome.handoverId} cancelled. The exited owner stays exited and is not resumed; workers/events are ` +
        `preserved. Use recover mode=replace-owner with confirm for an explicit fresh generation.`,
    );
  } catch (error) {
    return coordinationErrorResult(error);
  }
};
