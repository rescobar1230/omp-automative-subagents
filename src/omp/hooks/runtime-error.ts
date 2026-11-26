/**
 * Runtime-error notices to the supervisor (pi `hand` 1300/1412; supervisor
 * decision 2026-11-25).
 *
 * pi's supervisor tick steered a "Managed runtime error" notice once per
 * distinct durable `runtimeError`. Here the supervisor session starts one
 * `ctx.setInterval` poller at `session_start`. Each tick scans the registries
 * whose supervisor is this session (`classifyCaller` = supervisor) and delivers
 * into the supervisor's own session with `runtime.sendMessage`.
 *
 * Dedup is module memory of that poller, keyed by implementation id: one
 * notice per distinct {generation, phase, message}; observing the error cleared
 * forgets the key, so a recurrence is reported again. A new module instance
 * (reload) may re-notify once, as in pi. Owner and worker sessions never poll.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";

import { readImplementation, type ImplementationState } from "../../core/coordination.ts";
import { classifyCaller } from "../caller.ts";
import type { Runtime } from "../extension.ts";
import type { ExtensionContext } from "../host.ts";
import type { HookHandler } from "./index.ts";

export const RUNTIME_ERROR_POLL_MS = 3_000;

/** One poller per supervisor session, keyed by its session file (or id when unpersisted). */
interface Poller {
  ctx: ExtensionContext;
  runtime: Runtime;
  /** Last notified signature per implementation id. */
  notified: Map<string, string>;
}

const pollers = new Map<string, Poller>();

function listImplementationIds(coordinationDir: string): string[] {
  try {
    return readdirSync(join(coordinationDir, "implementations")).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function notice(state: ImplementationState): string {
  const error = state.runtimeError!;
  return (
    `Managed runtime error for implementation "${state.implementationId}" owner generation ${error.generation} ` +
    `(${error.phase}): ${error.message}. Recorded ${new Date(error.at).toISOString()}. ` +
    `Workers and pending events are preserved; nothing is retried or relaunched automatically. ` +
    `Inspect with subagent_handover action=status or action=recover.`
  );
}

function poll(poller: Poller): void {
  const { ctx, runtime, notified } = poller;
  for (const implementationId of listImplementationIds(runtime.coordinationDir)) {
    let state: ImplementationState | null;
    try {
      state = readImplementation(runtime.coordinationDir, implementationId);
    } catch {
      // An unreadable registry is surfaced by status/recover; the poll stays alive.
      continue;
    }
    if (!state || classifyCaller(ctx, state) !== "supervisor") continue;
    const error = state.runtimeError;
    if (!error) {
      notified.delete(implementationId);
      continue;
    }
    const signature = JSON.stringify([error.generation, error.phase, error.message]);
    if (notified.get(implementationId) === signature) continue;
    try {
      runtime.sendMessage(
        {
          customType: "subagent_handover",
          content: notice(state),
          display: true,
          details: { implementationId, runtimeError: error },
        },
        { deliverAs: "steer", triggerTurn: true },
      );
      notified.set(implementationId, signature);
    } catch {
      // Delivery failed: keep the key unset so the next tick retries.
    }
  }
}

export const startRuntimeErrorNotices: HookHandler<"session_start"> = (_event, ctx, runtime) => {
  if (ctx.agent.kind !== "main") return;
  const key = ctx.sessionManager.getSessionFile() ?? ctx.sessionManager.getSessionId();
  const existing = pollers.get(key);
  if (existing) {
    // A reload re-runs session_start in the same session: keep the one timer, use the new runtime.
    existing.ctx = ctx;
    existing.runtime = runtime;
    return;
  }
  const poller: Poller = { ctx, runtime, notified: new Map() };
  pollers.set(key, poller);
  ctx.setInterval(() => poll(poller), RUNTIME_ERROR_POLL_MS);
};
