import { readdirSync } from "node:fs";
import { join } from "node:path";

import { readImplementation, type ImplementationState } from "../core/coordination.ts";
import { classifyCaller, type CallerClass } from "./caller.ts";
import type { ExtensionContext } from "./host.ts";

export interface CallerImplementation {
  state: ImplementationState;
  /** `classifyCaller`'s class, or `"worker"` for a registered worker session. */
  caller: Exclude<CallerClass, "other"> | "worker";
  /** Set when `caller` is `"worker"`. */
  workerId?: string;
}

/**
 * Find the implementation the calling session belongs to. omp children carry
 * no environment linkage (pi's `PI_SUBAGENT_*`), so the registry is scanned:
 * implementations in sorted id order, first match wins. No match means the
 * session is unmanaged. An unreadable registry throws (fail closed): a
 * corrupt record may be this session's own.
 */
export function findCallerImplementation(
  ctx: ExtensionContext,
  coordinationDir: string,
): CallerImplementation | null {
  const sessionFile = ctx.sessionManager.getSessionFile();
  for (const implementationId of listImplementationIds(coordinationDir)) {
    const state = readImplementation(coordinationDir, implementationId);
    if (!state) continue;
    const caller = classifyCaller(ctx, state);
    if (caller !== "other") return { state, caller };
    if (ctx.agent.kind !== "sub" || !sessionFile) continue;
    const worker = Object.values(state.workers).find((w) => w.sessionFile === sessionFile);
    if (worker) return { state, caller: "worker", workerId: worker.workerId };
  }
  return null;
}

function listImplementationIds(coordinationDir: string): string[] {
  try {
    return readdirSync(join(coordinationDir, "implementations")).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
