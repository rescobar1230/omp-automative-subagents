import {
  claimEventsForDelivery,
  finalizeEventDelivery,
  ensureEvent,
  finishWorker,
  registerWorker,
  resultEventId,
  updateWorker,
} from "../../core/coordination.ts";
import { findCallerImplementation } from "../registry.ts";
import type { LifecycleHandler } from "./index.ts";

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
 * - `started` while the worker's run is `running` is a no-op.
 * - A terminal event belongs to the worker's current run when it carries no
 *   call id or that run's base call id; any other call id names an older run,
 *   which core refuses.
 */
export const recordWorkerLifecycle: LifecycleHandler = (event, ctx, runtime) => {
  try {
    const found = findCallerImplementation(ctx, runtime.coordinationDir);
    if (!found || found.caller !== "current-owner" || !found.state.owner) return;
    const coordinationDir = runtime.coordinationDir;
    const implementationId = found.state.implementationId;
    const generation = found.state.owner.generation;
    const known = found.state.workers[event.id];
    // The worker's own name is the last segment of its dotted omp id (S2).
    const name = event.id.slice(event.id.lastIndexOf(".") + 1);
    if (event.status === "started") {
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
    // completed / failed / aborted: durable result evidence first, then the
    // exact run is finished (pi `handleManagedCompletion`). A repeated
    // terminal event for an already finished run changes nothing.
    const runId =
      known && (!event.parentToolCallId || event.parentToolCallId === parseRunId(known.runId).base)
        ? known.runId
        : event.parentToolCallId;
    if (!runId) return;
    if (known?.runId === runId && known.status === "finished") return;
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
        payload: { status: event.status, agent: event.agent, sessionFile: event.sessionFile },
      },
    });
    finishWorker({
      coordinationDir,
      implementationId,
      generation,
      workerId: event.id,
      expectedRunId: runId,
      resultEventId: result.id,
    });
    markResultsDelivered(coordinationDir, implementationId, generation);
  } catch (error) {
    console.error(`[omp-automative-subagents] worker lifecycle ${event.status} for ${event.id} not recorded: ${String(error)}`);
  }
};

const REVISION_SUFFIX = /#r(\d+)$/;

/** A recorded run id split into its call id base and revival count (0 for the first run). */
function parseRunId(runId: string): { base: string; revision: number } {
  const match = REVISION_SUFFIX.exec(runId);
  return match ? { base: runId.slice(0, match.index), revision: Number(match[1]) } : { base: runId, revision: 0 };
}

/**
 * omp delivers a worker's result to its parent itself (task result or async
 * completion notice), so the adapter never re-injects it with `sendMessage`
 * (decisions.md, 2026-11-26 triage, item 2). Each pending result is claimed
 * and finalized as delivered right after it is recorded, so `status` stops
 * counting it as pending and core pruning applies. Core claims nothing while
 * delivery is fenced (stop, handover, inactive owner); those results stay
 * pending until a later claim. omp creates no other event kinds; one found in
 * a claim is released back to pending, since native delivery never carried it.
 */
function markResultsDelivered(coordinationDir: string, implementationId: string, generation: number): void {
  for (;;) {
    const claimed = claimEventsForDelivery({ coordinationDir, implementationId, generation, limit: 32 });
    let delivered = 0;
    for (const { event, token } of claimed) {
      const isResult = event.kind === "result";
      finalizeEventDelivery({
        coordinationDir,
        implementationId,
        eventId: event.id,
        token,
        delivered: isResult,
        ...(isResult ? {} : { error: `omp delivers no ${event.kind} events natively` }),
      });
      if (isResult) delivered += 1;
    }
    if (delivered === 0) return;
  }
}
