/**
 * The one supervisor poller (decisions.md "2026-11-26 — Wave 3 repair
 * triage", item 5).
 *
 * A main session starts one `ctx.setInterval` at `session_start`. Each tick, in
 * order:
 * 1. runs the tick checks (`TICK_CHECKS`), the succession arming check, which
 *    samples the turn and attempt and scans nothing while an attempt is in
 *    progress (`succession-watch.ts`);
 * 2. scans the registries this session supervises once
 *    (`supervisedImplementations`);
 * 3. runs the scan checks (`SCAN_CHECKS`) on that one scan, the succession
 *    step driver (`succession-run.ts`), which reads the record after arming
 *    and evaluates the quiet point from the same scan;
 * 4. runs every per-state check on each registry in order:
 *    runtime-error notices (`runtime-error.ts`); the liveness notices and
 *    quiet-gap recording (`hooks/liveness.ts`); the automatic
 *    managed-handover commit (`managed-trigger.ts`); the result drain
 *    (`delivery.ts`): a registry whose owner may deliver gets its pending
 *    results marked delivered, whichever session lifted the fence; and the
 *    shutdown manifest refresh: while execution is fenced, core
 *    `reconcileShutdown` re-derives worker dispositions and rewrites the
 *    derived `shutdown-manifest.json` when later registry mutations left it
 *    stale. It never sends anything and persists the registry only when the
 *    accounting itself changed (pi supervisor tick, `index.ts` ~4252; L1 run 1
 *    step 5).
 *
 * Cadence: every check shares `SUPERVISOR_POLL_MS` (3 s, the former runtime-error
 * cadence; the commit check was 5 s). All are cheap reads of the same scan, so
 * one cadence halves the registry I/O of two separate pollers, and a commit
 * reacts at most 3 s after quiescence instead of 5 s. A check sees the tick's
 * scan, so a state another check changed in the same tick is seen next tick;
 * core re-checks the delivery fence under the lock in any case. While an
 * attempt is in progress, the tick's one scan feeds both the succession step
 * driver and the per-state checks, and the quiet point reuses it for its
 * reservations. The arming check scans on its own when no attempt is in
 * progress, and a succession failure path without the tick's states scans
 * separately.
 *
 * Reload rule: a repeated `session_start` in the same session (same
 * `sessionKey`) clears the previous timer through the ctx that created it and
 * starts one new timer with the new ctx and runtime. The checks' dedup memory
 * is keyed by `sessionKey` and survives the reload, so a reload never repeats a
 * notice or a commit attempt this module instance already made.
 *
 * Error policy: an unreadable registry is logged and skipped (registry.ts).
 * A failure to list the implementations directory, or a check that throws, is
 * logged and ends only that tick or that check; the timer keeps running.
 * Owner, worker and unmanaged sessions never poll.
 */
import { isExecutionFenced, reconcileShutdown, type ImplementationState } from "../../core/coordination.ts";
import { markResultsDelivered } from "../delivery.ts";
import type { Runtime } from "../extension.ts";
import type { ExtensionContext, TimerHandle } from "../host.ts";
import { supervisedImplementations } from "../registry.ts";
import { errorMessage } from "../results.ts";
import { sessionKey } from "../session-key.ts";
import type { HookHandler } from "./index.ts";
import { checkLiveness } from "./liveness.ts";
import { advanceAutomaticHandover } from "./managed-trigger.ts";
import { checkRuntimeError } from "./runtime-error.ts";
import { checkSuccession } from "../succession-run.ts";
import { checkSuccessionArming } from "./succession-watch.ts";

export const SUPERVISOR_POLL_MS = 3_000;

/** What a check sees on one tick: the polling session and its stable key. */
export interface SupervisorPoll {
  ctx: ExtensionContext;
  runtime: Runtime;
  /** `sessionKey(ctx)`: dedup memory is keyed by it. */
  key: string;
}

export type SupervisorCheck = (state: ImplementationState, poll: SupervisorPoll) => void;

/** A check that runs once per tick, before the registry scan (succession watch). */
export type SupervisorTickCheck = (poll: SupervisorPoll) => void;

/** A check that runs once per tick on the tick's single registry scan. */
export type SupervisorScanCheck = (
  poll: SupervisorPoll,
  states: ImplementationState[],
) => void;

const TICK_CHECKS: ReadonlyArray<[name: string, check: SupervisorTickCheck]> = [
  // The arming check samples the turn and attempt once per tick. It scans on
  // its own when no attempt is in progress, and returns before scanning while
  // one is. The tick then scans the supervised registries once for the
  // succession check and every per-state check.
  ["succession arming", checkSuccessionArming],
];

const SCAN_CHECKS: ReadonlyArray<[name: string, check: SupervisorScanCheck]> = [
  // The succession check reads the record after arming and both drives the
  // steps and sends the armed waiting notices from the tick's scan.
  ["succession", checkSuccession],
];

const CHECKS: ReadonlyArray<[name: string, check: SupervisorCheck]> = [
  ["runtime-error notice", checkRuntimeError],
  ["liveness notice", checkLiveness],
  ["automatic handover", advanceAutomaticHandover],
  ["result delivery", markResultsDelivered],
  ["shutdown manifest refresh", refreshShutdownManifest],
];

function refreshShutdownManifest(state: ImplementationState): void {
  if (!isExecutionFenced(state)) return;
  const { projectionError } = reconcileShutdown({
    coordinationDir: state.coordinationDir,
    implementationId: state.implementationId,
  });
  if (projectionError) {
    console.error(
      `[omp-automative-subagents] shutdown manifest for ${state.implementationId} not written: ${projectionError}`,
    );
  }
}

const timers = new Map<string, { ctx: ExtensionContext; handle: TimerHandle }>();

function tick(poll: SupervisorPoll): void {
  for (const [name, check] of TICK_CHECKS) {
    try {
      check(poll);
    } catch (error) {
      console.error(`[omp-automative-subagents] supervisor poll: ${name} failed: ${errorMessage(error)}`);
    }
  }
  let states: ImplementationState[];
  try {
    states = [...supervisedImplementations(poll.ctx, poll.runtime.coordinationDir, "supervisor poll")];
  } catch (error) {
    console.error(`[omp-automative-subagents] supervisor poll: ${errorMessage(error)}`);
    return;
  }
  for (const [name, check] of SCAN_CHECKS) {
    try {
      check(poll, states);
    } catch (error) {
      console.error(`[omp-automative-subagents] supervisor poll: ${name} failed: ${errorMessage(error)}`);
    }
  }
  for (const state of states) {
    for (const [name, check] of CHECKS) {
      try {
        check(state, poll);
      } catch (error) {
        console.error(
          `[omp-automative-subagents] ${name} check failed for ${state.implementationId}: ${errorMessage(error)}`,
        );
      }
    }
  }
}

export const startSupervisorPoll: HookHandler<"session_start"> = (_event, ctx, runtime) => {
  if (ctx.agent.kind !== "main") return;
  const key = sessionKey(ctx);
  const previous = timers.get(key);
  if (previous) previous.ctx.clearTimer(previous.handle);
  const poll: SupervisorPoll = { ctx, runtime, key };
  timers.set(key, { ctx, handle: ctx.setInterval(() => tick(poll), SUPERVISOR_POLL_MS) });
};
