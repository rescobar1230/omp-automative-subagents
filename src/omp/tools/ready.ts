/**
 * `subagent_ready` (wave 2 brief item 12), ported from pi `index.ts` 6885–6998.
 *
 * Extension tools reach every child (S1), so only the exact current owner may
 * acknowledge: `classifyCaller` must say `current-owner`, and the durable lease
 * must name this session file and this omp agent id (invariant 2). pi's env
 * linkage is replaced by the registry scan; an unreadable or malformed registry
 * fails closed without being rewritten.
 */
import { resolve } from "node:path";

import { CoordinationError, recordReadyAck } from "../../core/coordination.ts";
import { coordinationErrorResult } from "../actions/continuation.ts";
import type { ActionHandler } from "../actions/index.ts";
import { findCallerImplementation } from "../registry.ts";
import { checkTicketOwnerBrief, isTicketOwnerAgent } from "../ticket-owner-brief.ts";

export const subagentReady: ActionHandler = async (params, ctx, runtime) => {
  try {
    const found = findCallerImplementation(ctx, runtime.coordinationDir);
    if (!found || found.caller !== "current-owner" || !found.state.owner) {
      throw new CoordinationError(
        "forbidden",
        found?.caller === "worker"
          ? "subagent_ready is orchestrator-only; workers must not acknowledge ownership handovers."
          : "subagent_ready is only available to the exact current managed owner.",
        { recoverable: false },
      );
    }
    const { state } = found;
    const owner = state.owner!;
    const sessionFile = ctx.sessionManager.getSessionFile();
    // Absence is never a wildcard: both the session file and the agent id must
    // exactly match the durable owner.
    if (!sessionFile || resolve(owner.sessionFile) !== resolve(sessionFile)) {
      throw new CoordinationError(
        "forbidden",
        "subagent_ready session file does not match the durable owner; refusing a cross-session acknowledgement.",
      );
    }
    if (owner.runtimeId !== ctx.agent.id) {
      throw new CoordinationError(
        "forbidden",
        "subagent_ready agent id does not match the durable owner runtime; refusing a foreign acknowledgement.",
      );
    }
    if (params.generation !== owner.generation) {
      throw new CoordinationError(
        "stale-generation",
        `subagent_ready generation ${String(params.generation)} does not match the current owner generation ${owner.generation}.`,
      );
    }
    const handoverId = typeof params.handover_id === "string" ? params.handover_id : "";
    const handover = state.handover;
    if (
      isTicketOwnerAgent(owner.agent) &&
      handover != null &&
      handover.id === handoverId &&
      handover.phase === "prepared" &&
      handover.fromGeneration === owner.generation
    ) {
      const check = checkTicketOwnerBrief(params.checkpoint as string);
      if (!check.ok) {
        const lines = [
          `Ticket-owner brief for handover ${handoverId} was refused.`,
          ...check.faults.map((fault) => `${fault.kind} section: ${fault.section}`),
          "The handover is still prepared; correct the brief and call subagent_ready again.",
        ];
        throw new CoordinationError("invalid", lines.join("\n"), { recoverable: true });
      }
    }
    const result = recordReadyAck({
      coordinationDir: runtime.coordinationDir,
      implementationId: state.implementationId,
      generation: owner.generation,
      handoverId,
      checkpoint: params.checkpoint as string,
      ...(typeof params.summary === "string" && params.summary ? { summary: params.summary } : {}),
      ...(typeof params.pending_work === "string" && params.pending_work ? { pendingWork: params.pending_work } : {}),
    });
    return {
      content: [
        {
          type: "text",
          text:
            `Checkpoint acknowledged for handover ${handoverId} generation ${owner.generation}. ` +
            `Stop here: end your turn and wait. The supervisor will commit only after this acknowledgement and ` +
            `observed quiescence; do not dispatch or integrate further work.`,
        },
      ],
      details: {
        status: "acknowledged",
        handoverId,
        generation: owner.generation,
        checkpointPath: result.checkpointPath,
      },
    };
  } catch (error) {
    return coordinationErrorResult(error);
  }
};
