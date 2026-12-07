/**
 * `subagent_adopt({token})` (plan §4.2 A, §5, brief item 11): the fresh owner
 * claims its committed generation.
 *
 * The tool reaches every child (S1), so the token alone is not authority: the
 * caller must also be a sub session of the committed agent whose session file
 * sits in the supervisor's artifacts dir (invariants 7, 10). The committed
 * lease carries a placeholder identity (`commit.ts`); the caller's real
 * session file and agent id are bound under the registry lock, guarded by the
 * token and phase `committed`, before core `adoptGeneration` runs. The token
 * burns only after adoption succeeds, so an authorized adoption failure is
 * retried by the same session with the same token, and never by a relaunch.
 */
import { dirname, resolve } from "node:path";

import { getSubagentActivityFile } from "../../core/activity.ts";
import { resolveSupervisor } from "../../core/succession.ts";
import {
  CoordinationError,
  adoptGeneration,
  clearRuntimeError,
  listImplementationIds,
  mutateImplementation,
  readImplementation,
  recordRuntimeError,
  type ImplementationState,
  type OwnerLease,
} from "../../core/coordination.ts";
import {
  launchTokenMatches,
  placeholderRuntimeId,
  placeholderSessionFile,
  readLaunchRecord,
  writeLaunchRecord,
  type LaunchRecord,
} from "../actions/commit.ts";
import { coordinationErrorResult } from "../actions/continuation.ts";
import { supervisorArtifactsDir } from "../caller.ts";
import type { ActionHandler } from "../actions/index.ts";
import { markResultsDelivered } from "../delivery.ts";
import type { ExtensionContext } from "../host.ts";
import { errorMessage } from "../results.ts";

function forbidden(message: string): CoordinationError {
  return new CoordinationError("forbidden", message, { recoverable: false });
}

/** The implementation whose unused launch record matches the token. */
function findLaunch(coordinationDir: string, token: string): { state: ImplementationState; record: LaunchRecord } {
  for (const implementationId of listImplementationIds(coordinationDir)) {
    const record = readLaunchRecord(coordinationDir, implementationId);
    if (!record || !launchTokenMatches(record, token)) continue;
    if (record.usedAt !== null) {
      throw forbidden(`This launch token was already used by an adoption of "${implementationId}"; it is single-use.`);
    }
    const state = readImplementation(coordinationDir, implementationId);
    if (!state) throw new CoordinationError("not-found", `No managed implementation "${implementationId}".`);
    return { state, record };
  }
  throw forbidden("The launch token does not match any committed fresh-owner launch; nothing was changed.");
}

/** The caller is the spawned fresh owner: the committed agent, a child of the supervisor. */
function assertLaunchedSession(ctx: ExtensionContext, state: ImplementationState, record: LaunchRecord): string {
  const sessionFile = ctx.sessionManager.getSessionFile();
  if (ctx.agent.kind !== "sub" || !sessionFile) {
    throw forbidden("subagent_adopt is for the spawned fresh owner session only.");
  }
  if (ctx.agent.name !== record.agent) {
    throw forbidden(`The fresh owner must run agent "${record.agent}" (§4.3), not "${ctx.agent.name}".`);
  }
  const supervisorDir = supervisorArtifactsDir(resolveSupervisor(state));
  if (!supervisorDir || resolve(dirname(sessionFile)) !== resolve(supervisorDir)) {
    throw forbidden("This session was not spawned by the implementation's supervisor; adoption is refused.");
  }
  return sessionFile;
}

/**
 * Replace the committed lease's placeholder identity with the caller's, once.
 * A lease already bound to this exact session (a retry after an authorized
 * adoption failure) is left as is; one bound to any other session is refused.
 */
function bindFreshOwner(
  coordinationDir: string,
  record: LaunchRecord,
  ctx: ExtensionContext,
  sessionFile: string,
  runtimeId: string,
): void {
  const agentId = ctx.agent.id;
  mutateImplementation(
    coordinationDir,
    record.implementationId,
    (state) => {
      if (!state) throw new CoordinationError("not-found", `No managed implementation "${record.implementationId}".`);
      const handover = state.handover;
      if (!handover || handover.id !== record.handoverId || handover.phase !== "committed") {
        throw new CoordinationError(
          "not-ready",
          `Handover ${record.handoverId} is ${handover?.id === record.handoverId ? handover.phase : "no longer current"}; ` +
            "this launch token no longer authorizes an adoption.",
        );
      }
      const owner = state.owner;
      if (!owner || !handover.toOwner || owner.generation !== record.generation || owner.status !== "pending_adoption") {
        throw new CoordinationError("stale-generation", `Generation ${record.generation} is not pending adoption.`);
      }
      const placeholder = placeholderSessionFile(coordinationDir, record.implementationId, record.handoverId);
      if (owner.sessionFile !== placeholder || owner.runtimeId !== placeholderRuntimeId(record.handoverId)) {
        const sameSession =
          resolve(owner.sessionFile) === resolve(sessionFile) &&
          owner.runtimeId === agentId &&
          owner.ownerIdentity?.agentId === agentId;
        if (sameSession) return { result: undefined, persist: false };
        throw forbidden(`Generation ${record.generation} is already bound to another session; adoption is refused.`);
      }
      const bound: OwnerLease = {
        ...owner,
        name: agentId.split(".").at(-1) ?? agentId,
        runtimeId: agentId,
        surface: agentId,
        sessionFile,
        sessionId: ctx.sessionManager.getSessionId(),
        activityFile: getSubagentActivityFile(dirname(sessionFile), agentId),
        ownerIdentity: { agentId, sessionFile, runtimeId },
      };
      state.owner = bound;
      handover.toOwner = { ...bound };
      return { result: undefined };
    },
    { requireExisting: true },
  );
}

export const adopt: ActionHandler = async (params, ctx, runtime) => {
  try {
    const token = typeof params.token === "string" ? params.token.trim() : "";
    if (!token) {
      throw new CoordinationError("invalid", "subagent_adopt requires the launch `token`.", { recoverable: false });
    }
    const coordinationDir = runtime.coordinationDir;
    const { state, record } = findLaunch(coordinationDir, token);
    const sessionFile = assertLaunchedSession(ctx, state, record);
    bindFreshOwner(coordinationDir, record, ctx, sessionFile, runtime.identity.runtimeId);

    const identity = {
      coordinationDir,
      implementationId: record.implementationId,
      generation: record.generation,
      sessionFile,
      runtimeId: ctx.agent.id,
    };
    let adopted;
    try {
      adopted = adoptGeneration({
        coordinationDir,
        implementationId: record.implementationId,
        generation: record.generation,
        handoverId: record.handoverId,
        sessionFile,
        sessionId: ctx.sessionManager.getSessionId(),
        surface: ctx.agent.id,
      });
    } catch (error) {
      // The caller is now the exact durable owner, so the failure is
      // authorized evidence. The token stays valid for a same-session retry.
      try {
        recordRuntimeError({ ...identity, phase: "adoption", message: errorMessage(error) });
      } catch (recordError) {
        console.error(`[omp-automative-subagents] adoption failure not recorded: ${errorMessage(recordError)}`);
      }
      throw error;
    }
    if (adopted.state.runtimeError) clearRuntimeError(identity);
    writeLaunchRecord(coordinationDir, { ...record, usedAt: runtime.now() });
    // The adopted owner may deliver unless stopped (delivery.ts).
    markResultsDelivered(adopted.state);

    const handover = adopted.state.handover!;
    const fenced = adopted.state.execution.state !== "running";
    return {
      content: [
        {
          type: "text",
          text:
            `Adopted implementation "${record.implementationId}" as owner generation ${record.generation} ` +
            `(handover ${record.handoverId}).` +
            (handover.checkpointPath ? ` The checkpoint is at ${handover.checkpointPath}.` : "") +
            (fenced
              ? " Durable stop intent is recorded: do not dispatch or mutate; report and end your turn."
              : " Reconcile the supervisor's mandate before dispatching workers."),
        },
      ],
      details: {
        status: "adopted",
        implementation: record.implementationId,
        handoverId: record.handoverId,
        generation: record.generation,
        workers: adopted.workers.map((worker) => worker.workerId),
      },
    };
  } catch (error) {
    return coordinationErrorResult(error);
  }
};
