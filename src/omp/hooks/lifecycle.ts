import {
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
 */
export const recordWorkerLifecycle: LifecycleHandler = (event, ctx, runtime) => {
  try {
    const found = findCallerImplementation(ctx, runtime.coordinationDir);
    if (!found || found.caller !== "current-owner" || !found.state.owner) return;
    const coordinationDir = runtime.coordinationDir;
    const implementationId = found.state.implementationId;
    const generation = found.state.owner.generation;
    const known = found.state.workers[event.id];
    // A revived run (after `write agent://`) may carry no parent tool call;
    // it then continues the worker's recorded run (lifecycle probe, run B).
    // An unknown child without a call id has no run to record.
    const runId = event.parentToolCallId ?? known?.runId;
    if (!runId) return;
    // The worker's own name is the last segment of its dotted omp id (S2).
    const name = event.id.slice(event.id.lastIndexOf(".") + 1);
    if (event.status === "started") {
      if (known) {
        // A new run of a known worker: update the run in place. Unlike
        // registration this is not refused under a stop, so a run whose spawn
        // crossed the fence stays visible to shutdown accounting.
        if (known.runId === runId && known.status === "running") return;
        updateWorker({
          coordinationDir,
          implementationId,
          generation,
          workerId: event.id,
          patch: {
            runId,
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
  } catch (error) {
    console.error(`[omp-automative-subagents] worker lifecycle ${event.status} for ${event.id} not recorded: ${String(error)}`);
  }
};
