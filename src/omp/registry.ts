import { existsSync } from "node:fs";

import {
  coordinationPaths,
  isTerminalHandoverPhase,
  listImplementationIds,
  readImplementation,
  type HandoverRecord,
  type ImplementationState,
  type OwnerLease,
} from "../core/coordination.ts";
import type { SuccessionOwedOutcome } from "../core/succession.ts";
import { classifyCaller, holdsLease, type CallerClass } from "./caller.ts";
import type { ExtensionContext } from "./host.ts";
import { errorMessage } from "./results.ts";

export interface CallerImplementation {
  state: ImplementationState;
  /**
   * `classifyCaller`'s class; `"worker"` for a registered worker session;
   * `"retired-owner"` for a previous owner generation (after adoption, or an
   * owner replaced while still live). A retired owner is managed and fenced as
   * a stale generation, never unmanaged.
   */
  caller: Exclude<CallerClass, "other"> | "worker" | "retired-owner";
  /** Set when `caller` is `"worker"`. */
  workerId?: string;
  /** Set when `caller` is `"retired-owner"`: the newest lease this session held. */
  retiredLease?: OwnerLease;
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
    const retired = [...state.previousOwners].reverse().find((lease) => holdsLease(ctx, lease));
    if (retired) return { state, caller: "retired-owner", retiredLease: retired };
  }
  return null;
}

/**
 * The registries this session supervises (`classifyCaller` = supervisor), in
 * sorted id order.
 *
 * Per-registry error policy: an unreadable registry is logged with `purpose`
 * and skipped. It is never treated as this session's, and it never stops the
 * scan of the others; `status`/`recover` surface it. A failure to list the
 * implementations directory itself rethrows (`listImplementationIds`).
 */
export function* supervisedImplementations(
  ctx: ExtensionContext,
  coordinationDir: string,
  purpose: string,
): Generator<ImplementationState> {
  for (const implementationId of listImplementationIds(coordinationDir)) {
    let state: ImplementationState | null;
    try {
      state = readImplementation(coordinationDir, implementationId);
    } catch (error) {
      console.error(`[omp-automative-subagents] ${purpose} skipped registry ${implementationId}: ${errorMessage(error)}`);
      continue;
    }
    if (state && classifyCaller(ctx, state) === "supervisor") yield state;
  }
}

export interface CommittedLaunch {
  state: ImplementationState;
  handover: HandoverRecord;
  toOwner: OwnerLease;
}

/**
 * Read one owed implementation's registry directly (D32). A missing
 * implementation directory settles the entry; an unreadable registry keeps it
 * owed; a committed handover, a terminal handover (adopted, cancelled, failed),
 * or a handover id that no longer matches settles it. A prepared handover keeps
 * it outstanding.
 */
export function successionOwedOutcome(
  coordinationDir: string,
  entry: { implementationId: string; handoverId: string },
): SuccessionOwedOutcome {
  const paths = coordinationPaths(coordinationDir, entry.implementationId);
  if (!existsSync(paths.implementationDir)) return "settled";
  let state: ImplementationState | null;
  try {
    state = readImplementation(coordinationDir, entry.implementationId);
  } catch {
    return "unreadable";
  }
  if (!state) return "unreadable";
  const handover = state.handover;
  if (!handover || handover.id !== entry.handoverId) return "settled";
  return handover.phase === "committed" || isTerminalHandoverPhase(handover.phase)
    ? "settled"
    : "outstanding";
}

/**
 * The committed, not yet adopted fresh-owner launch of `agent` in a registry
 * this session supervises, first in sorted id order. The launch gate claims or
 * blocks a spawn of that agent with it, and `establish` refuses that agent
 * while it exists (decisions.md, 2026-11-26 triage, item 4). Per-registry
 * errors follow `supervisedImplementations`.
 */
export function findCommittedLaunch(
  ctx: ExtensionContext,
  coordinationDir: string,
  agent: string,
  purpose: string,
): CommittedLaunch | null {
  for (const state of supervisedImplementations(ctx, coordinationDir, purpose)) {
    const handover = state.handover;
    const toOwner = handover?.toOwner;
    if (handover?.phase === "committed" && toOwner?.agent === agent) return { state, handover, toOwner };
  }
  return null;
}
