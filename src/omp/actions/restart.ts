/**
 * `subagent_handover` action `restart` (brief item 15), ported from pi
 * `index.ts` 5401–5414 and 7694–7742 at 747e11b.
 *
 * Supervisor-only. Core `restartExecution` moves a stopped implementation back
 * to `running` only against a mandate baseline renewed after the stop, and
 * archives the superseded stop. Nothing here sends, resumes, retries, or
 * re-sends the stop: the result carries the one `write agent://<owner>` the
 * supervisor relays, telling the owner it may resume once it reconciles the
 * renewed baseline. Dispatch stays fenced by the mandate gate until then.
 */
import { CoordinationError, restartExecution, type ImplementationState } from "../../core/coordination.ts";
import { projectStatus } from "../../core/projection.ts";
import { ownerAgentTarget } from "../caller.ts";
import { markResultsDelivered } from "../delivery.ts";
import { buildContinuation, continuationStatusText, coordinationErrorResult } from "./continuation.ts";
import type { ActionHandler } from "./index.ts";
import { assertSupervisorCaller, readAddressedImplementation } from "./mandate.ts";
import type { StopInstruction } from "./stop.ts";

/**
 * pi `RESTART_INPUT_KEYS` without `coordination_dir` (invariant 1). Anything
 * else is refused, so a restart never carries scope, handover, worker, or
 * stop-evidence inputs of its own.
 */
const RESTART_INPUT_KEYS: Record<string, true> = {
  action: true,
  implementation: true,
  expected_mandate_revision: true,
  expected_mandate_digest: true,
  reason: true,
};

function resumeMessage(state: ImplementationState): string {
  const authorization = state.execution.history[state.execution.history.length - 1]!;
  return (
    `RESTART AUTHORIZED for implementation "${state.implementationId}" by supervisor ${authorization.supervisorSessionId} ` +
    `at ${new Date(authorization.at).toISOString()} (${authorization.authorizationId}). Reason: ${authorization.reason}. ` +
    `The stop requested ${new Date(authorization.priorStop.requestedAt).toISOString()} is superseded; execution is running ` +
    `against renewed mandate revision ${authorization.mandateRevision} (digest ${authorization.mandateDigest}). ` +
    `You may resume only after you reconcile that exact baseline with subagent_handover action=reconcile ` +
    `(expected_revision ${authorization.mandateRevision}, expected_digest ${authorization.mandateDigest}); dispatch stays ` +
    `fenced until then. Do not resume, retry, or re-message workers from before the stop: work only inside the renewed ` +
    `mandate, and treat late results of earlier runs as ordinary events.`
  );
}

export const restart: ActionHandler = async (params, ctx, runtime) => {
  try {
    const unexpectedKey = Object.keys(params).find((key) => !Object.hasOwn(RESTART_INPUT_KEYS, key));
    if (unexpectedKey) {
      throw new CoordinationError(
        "forbidden",
        `action=restart accepts only implementation, expected_mandate_revision, expected_mandate_digest, and reason; ` +
          `${JSON.stringify(unexpectedKey)} is not permitted. Record scope with action=mandate and acknowledge it with action=reconcile.`,
        { recoverable: false },
      );
    }
    const state = readAddressedImplementation(params, runtime.coordinationDir);
    assertSupervisorCaller(ctx, state);
    // Core validates the citation and the reason; malformed values pass through so core rejects them.
    const restarted = restartExecution({
      coordinationDir: runtime.coordinationDir,
      implementationId: state.implementationId,
      supervisorSessionId: ctx.sessionManager.getSessionId(),
      supervisorSessionFile: ctx.sessionManager.getSessionFile() ?? null,
      isSubagentProcess: false,
      expectedMandateRevision: params.expected_mandate_revision as number,
      expectedMandateDigest: params.expected_mandate_digest as string,
      reason: (params.reason as string | undefined) ?? "",
    });
    const authorization = restarted.authorization;
    // Execution runs again: results omp delivered while stopped are drained (delivery.ts).
    markResultsDelivered(restarted.state);
    const owner = restarted.state.owner;
    const instruction: StopInstruction | null =
      owner?.status === "active"
        ? {
            tool: "write",
            path: ownerAgentTarget(owner),
            content: resumeMessage(restarted.state),
          }
        : null;
    const continuation = buildContinuation(restarted.state);
    const lines = [
      `Restart authorized for implementation "${state.implementationId}" against renewed mandate revision ` +
        `${authorization.mandateRevision} (digest ${authorization.mandateDigest.slice(0, 12)}). ` +
        `Execution is running again, but no message was sent and no worker was resumed, retried, or re-sent the stop. ` +
        `The superseded stop (requested ${new Date(authorization.priorStop.requestedAt).toISOString()}) and its ` +
        `shutdown evidence are preserved in restart history. Dispatch remains fenced by the mandate gate unless the ` +
        `exact current owner has reconciled this renewed baseline revision: a reconciliation of an earlier revision ` +
        `is stale, while that owner's reconciliation of this revision stays valid even if it was made while still stopped.`,
      instruction
        ? `Send this exact message once with \`${instruction.tool} ${instruction.path}\`:\n${instruction.content}`
        : `The implementation has no active owner (${owner ? `owner status ${owner.status}` : "no owner recorded"}), ` +
          "so there is no one to tell to resume; ownership recovery is a separate supervisor decision.",
      continuationStatusText(continuation),
    ];
    return {
      content: [{ type: "text", text: lines.join("\n\n") }],
      details: { status: "restarted", authorization, instruction, ...projectStatus(restarted.state), continuation },
    };
  } catch (error) {
    return coordinationErrorResult(error);
  }
};
