import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { ensureEvent, finishWorker, registerWorker, resultEventId, updateWorker } from "../../core/coordination.ts";
import { findChainForSession, readSuccessionRecord } from "../../core/succession.ts";
import { markResultsDelivered } from "../delivery.ts";
import { findCallerImplementation } from "../registry.ts";
import { errorMessage } from "../results.ts";
import { runPhase } from "../run-end.ts";
import { briefPath, checkBrief } from "../succession-brief.ts";
import { failSuccessionAttempt } from "../succession-run.ts";
import type { LifecycleHandler } from "./index.ts";

/**
 * A bound succession scribe that ends before writing a valid brief fails the
 * attempt (Spec #44 story 34). The failure goes through the shared failure
 * path: prepared handovers are cancelled and the old supervisor keeps
 * authority. Logged, never thrown: a lifecycle event must not break the
 * supervisor session.
 */
export const recordScribeLifecycle: LifecycleHandler = (event, ctx, runtime) => {
  const phase = runPhase(event.status);
  if (event.agent !== "succession-scribe" || phase === "started" || phase === "unknown") return;
  try {
    const chain = findChainForSession(runtime.coordinationDir, ctx.sessionManager.getSessionId());
    if (!chain) return;
    const attempt = readSuccessionRecord(runtime.coordinationDir, chain)?.succession;
    if (!attempt || attempt.state !== "briefing") return;
    const scribe = attempt.scribe;
    if (!scribe?.sessionFile || !scribe.agentId) return;
    if (resolve(scribe.sessionFile) !== resolve(event.sessionFile) || scribe.agentId !== event.id) return;
    const path = briefPath(runtime.coordinationDir, chain, attempt.fromTerm);
    if (existsSync(path) && checkBrief(readFileSync(path, "utf8"), attempt.form).ok) return;
    failSuccessionAttempt(
      ctx,
      runtime,
      chain,
      `succession scribe ${phase} before a valid brief was written at ${path}`,
    );
  } catch (error) {
    console.error(
      `[omp-automative-subagents] succession scribe lifecycle ${event.status} not recorded: ${errorMessage(error)}`,
    );
  }
};

/**
 * Worker inventory from `task:subagent:lifecycle` (invariant 3). Only the
 * current owner's session records its direct children (S2); every other
 * receiver ignores the event. Registry errors are logged, never thrown: a
 * lifecycle event must not break the receiving session.
 *
 * Run ids (lifecycle probe, runs A–C): `index` is the batch position and every
 * warm revival (`write agent://` to a parked agent) repeats the original
 * `parentToolCallId`; only a cold revival (after a kill) carries `undefined`.
 * omp therefore gives no per-run discriminator, and the adapter mints one:
 * - `started` for an unknown child registers it with its `parentToolCallId`.
 * - `started` for a known worker whose run is `finished` opens a new run,
 *   `<parentToolCallId or recorded base>#r<n>`, n = that worker's revivals.
 * - `started` while the worker's run is `running` is a no-op, so omp's
 *   `republishStarted` (a fresh frame for a follow-up turn) records nothing twice.
 * - Frames this session's extensions create with `ctx.startAgent` carry
 *   `detached: true` and no call id, and an agent definition from the user
 *   directory reports `agentSource: "user"` for ordinary workers too, so
 *   neither is a filter. Ownership is the registry: only a started frame with
 *   a call id registers a worker, and a terminal frame for a child that was
 *   never registered is ignored.
 */
export const recordWorkerLifecycle: LifecycleHandler = (event, ctx, runtime) => {
  try {
    const found = findCallerImplementation(ctx, runtime.coordinationDir);
    if (!found || found.caller !== "current-owner" || !found.state.owner) return;
    const coordinationDir = runtime.coordinationDir;
    const implementationId = found.state.implementationId;
    const generation = found.state.owner.generation;
    const known = found.state.workers[event.id];
    const phase = runPhase(event.status);
    if (phase === "unknown") return;
    // The worker's own name is the last segment of its dotted omp id (S2).
    const name = event.id.slice(event.id.lastIndexOf(".") + 1);
    if (phase === "started") {
      if (known) {
        if (known.status === "running") return;
        // A revival of a finished worker. Unlike registration this is not
        // refused under a stop, so a run whose spawn crossed the fence stays
        // visible to shutdown accounting.
        const recorded = parseRunId(known.runId);
        updateWorker({
          coordinationDir,
          implementationId,
          generation,
          workerId: event.id,
          patch: {
            runId: `${event.parentToolCallId ?? recorded.base}#r${recorded.revision + 1}`,
            runtimeId: event.id,
            sessionFile: event.sessionFile,
            status: "running",
            startedAt: runtime.now(),
            finishedAt: null,
            lastResultEventId: null,
          },
        });
        return;
      }
      // An unknown child without a call id has no run to record.
      const runId = event.parentToolCallId;
      if (!runId) return;
      registerWorker({
        coordinationDir,
        implementationId,
        generation,
        worker: {
          workerId: event.id,
          runId,
          runtimeId: event.id,
          name,
          agent: event.agent,
          task: "",
          surface: null,
          sessionFile: event.sessionFile,
          sessionId: null,
          activityFile: null,
          contextStateFile: null,
          loadout: null,
          status: "running",
          ownerGeneration: generation,
          spawnedByWorkerId: null,
          interactive: null,
          cli: null,
          sentinelFile: null,
          entryCountAtRunStart: null,
          startedAt: runtime.now(),
          finishedAt: null,
          lastResultEventId: null,
        },
      });
      return;
    }
    // completed / failed / aborted (and a `cancelled` alias): durable result evidence first, then the
    // exact run is finished (pi `handleManagedCompletion`). A repeated
    // terminal event for an already finished run changes nothing.
    const runId =
      known && (!event.parentToolCallId || event.parentToolCallId === parseRunId(known.runId).base)
        ? known.runId
        : event.parentToolCallId;
    if (!known || !runId) return;
    if (known.runId === runId && known.status === "finished") return;
    const { event: result } = ensureEvent({
      coordinationDir,
      implementationId,
      expectedGeneration: generation,
      validateWorkerRun: true,
      event: {
        id: resultEventId(event.id, runId),
        kind: "result",
        workerId: event.id,
        name,
        runId,
        ownerGeneration: generation,
        payload: { status: phase, agent: event.agent, sessionFile: event.sessionFile },
      },
    });
    const finished = finishWorker({
      coordinationDir,
      implementationId,
      generation,
      workerId: event.id,
      expectedRunId: runId,
      resultEventId: result.id,
    });
    // omp delivered this result natively (delivery.ts).
    markResultsDelivered(finished);
  } catch (error) {
    console.error(`[omp-automative-subagents] worker lifecycle ${event.status} for ${event.id} not recorded: ${errorMessage(error)}`);
  }
};

const REVISION_SUFFIX = /#r(\d+)$/;

/** A recorded run id split into its call id base and revival count (0 for the first run). */
function parseRunId(runId: string): { base: string; revision: number } {
  const match = REVISION_SUFFIX.exec(runId);
  return match ? { base: runId.slice(0, match.index), revision: Number(match[1]) } : { base: runId, revision: 0 };
}
