/**
 * `subagent_handover` action `recover` (wave 2 brief item 12), ported from pi
 * `index.ts` 7338–7386 (persistence modes) and 8026–8201.
 *
 * Modes:
 * - `clear-stale-lock`, `restore-backup`: persistence recovery. They run even
 *   when the registry is unreadable; core validates supervisor authority from a
 *   trustworthy registry or backup before any filesystem mutation.
 * - `cancel`: the same cancellation as `action=cancel`.
 * - `replace-owner`: explicit new-generation replacement of a confirmed exited
 *   owner through core `beginOwnerReplacement`. omp has no programmatic launch
 *   (§4.2 A): the recovery journal is recorded here and the fresh owner is
 *   launched by `action=commit`, which mints the launch token. The exited owner
 *   is never resurrected.
 * - `abandon`: terminate a pending handover without resurrecting any owner.
 * - no mode: a read-only report with the safe next step. It never sends,
 *   resolves, or replays anything.
 *
 * pi's `retry-commit` / `retry-adoption` concern the fresh-owner launch and
 * belong to commit/adopt (D2); they are refused here.
 */
import {
  CoordinationError,
  beginOwnerReplacement,
  clearStaleLock,
  failHandover,
  isTerminalHandoverPhase,
  restoreBackup,
  type ImplementationState,
} from "../../core/coordination.ts";
import { projectStatus } from "../../core/projection.ts";
import { settleSuccessionOwed } from "../../core/succession.ts";
import type { ExtensionContext } from "../host.ts";
import { errorMessage } from "../results.ts";
import { cancelResult, performCancel } from "./cancel.ts";
import { buildContinuation, continuationStatusText, coordinationErrorResult, ownerLaunchText } from "./continuation.ts";
import type { ActionHandler } from "./index.ts";
import { assertSupervisorCaller, readAddressedImplementation } from "./mandate.ts";

const MODES = ["cancel", "replace-owner", "abandon", "restore-backup", "clear-stale-lock"] as const;

function requireConfirm(params: Record<string, unknown>, mode: string): void {
  if (params.confirm !== true) {
    throw new CoordinationError("forbidden", `${mode} requires confirm=true.`, { recoverable: false });
  }
}

function reasonParam(params: Record<string, unknown>, fallback: string): string {
  return typeof params.reason === "string" && params.reason.trim() ? params.reason : fallback;
}

function implementationParam(params: Record<string, unknown>): string {
  const implementationId = typeof params.implementation === "string" ? params.implementation.trim() : "";
  if (!implementationId) {
    throw new CoordinationError("invalid", "subagent_handover requires `implementation`.", { recoverable: false });
  }
  return implementationId;
}

/** Persistence recovery: authority comes from core, never from the (possibly corrupt) registry read here. */
function persistenceRecovery(
  mode: "restore-backup" | "clear-stale-lock",
  params: Record<string, unknown>,
  ctx: ExtensionContext,
  coordinationDir: string,
) {
  if (ctx.agent.kind !== "main") {
    throw new CoordinationError("forbidden", "Persistence recovery is supervisor-only.", { recoverable: false });
  }
  const implementationId = implementationParam(params);
  const authority = {
    coordinationDir,
    implementationId,
    expectedSupervisorSessionId: ctx.sessionManager.getSessionId(),
    expectedSupervisorSessionFile: ctx.sessionManager.getSessionFile() ?? null,
  };
  if (mode === "restore-backup") {
    requireConfirm(params, mode);
    const restored = restoreBackup({ ...authority, confirm: true });
    return {
      content: [
        {
          type: "text" as const,
          text: `Restored registry from backup.\n${continuationStatusText(buildContinuation(restored))}`,
        },
      ],
      details: { status: "restored", ...projectStatus(restored) },
    };
  }
  clearStaleLock({ ...authority, confirm: params.confirm === true });
  return {
    content: [{ type: "text" as const, text: "Stale coordination lock cleared. Re-run status/recover." }],
    details: { status: "lock-cleared" },
  };
}

function replaceOwner(
  params: Record<string, unknown>,
  ctx: ExtensionContext,
  state: ImplementationState,
) {
  requireConfirm(params, "replace-owner");
  if (state.owner?.status !== "exited") {
    throw new CoordinationError(
      "not-ready",
      `replace-owner is only for a confirmed exited owner (current: ${state.owner?.status ?? "none"}).`,
      state.handover?.origin === "owner-recovery" && state.handover.phase === "prepared"
        ? {
            hint:
              "This recovery was recorded but never committed. Cancel it first (recover mode=cancel: the exited owner " +
              "stays exited and is not resumed), then run replace-owner again, or commit it.",
          }
        : undefined,
    );
  }
  if (state.handover && !isTerminalHandoverPhase(state.handover.phase)) {
    throw new CoordinationError("conflict", "Finish or abandon the current handover before replacing an exited owner.");
  }
  const replacement = beginOwnerReplacement({
    coordinationDir: state.coordinationDir,
    implementationId: state.implementationId,
    supervisorSessionId: ctx.sessionManager.getSessionId(),
    supervisorSessionFile: ctx.sessionManager.getSessionFile() ?? null,
    reason: reasonParam(params, "explicit replacement of an exited owner"),
  });
  const handover = replacement.handover!;
  return {
    content: [
      {
        type: "text" as const,
        text:
          `Exited owner generation ${handover.fromGeneration} will be replaced by generation ${handover.toGeneration} ` +
          `(recovery ${handover.id}). Workers, events and the saved loadout are preserved; the old owner is not ` +
          `resurrected. Next, call subagent_handover action=commit for implementation "${state.implementationId}" to ` +
          `launch the fresh owner; adoption must still be acknowledged.`,
      },
    ],
    // `projectStatus` carries `handoverId` (the recovery journal id).
    details: {
      ...projectStatus(replacement),
      status: "recovery-prepared",
      fromGeneration: handover.fromGeneration,
      generation: handover.toGeneration,
    },
  };
}

function abandon(params: Record<string, unknown>, ctx: ExtensionContext, state: ImplementationState) {
  requireConfirm(params, "abandon");
  const handoverId =
    typeof params.handover_id === "string" && params.handover_id ? params.handover_id : state.handover?.id;
  if (!handoverId) throw new CoordinationError("not-ready", "There is no handover to abandon.");
  if (state.handover?.phase === "adopted") {
    throw new CoordinationError("conflict", "This handover is already adopted; abandoning it is not supported.");
  }
  const abandoned = failHandover({
    coordinationDir: state.coordinationDir,
    implementationId: state.implementationId,
    supervisorSessionId: ctx.sessionManager.getSessionId(),
    isSubagentProcess: false,
    handoverId,
    reason: reasonParam(params, "abandoned by supervisor"),
    abandon: true,
  });
  if (abandoned.supervisorChain != null) {
    // An abandoned handover can never be committed or cancelled, so it settles
    // its owed succession commit here. The abandon itself stays durable.
    try {
      settleSuccessionOwed({
        coordinationDir: abandoned.coordinationDir,
        chain: abandoned.supervisorChain,
        implementationId: abandoned.implementationId,
        handoverId,
      });
    } catch (error) {
      console.error(
        `[omp-automative-subagents] succession owed abandon not settled for ${abandoned.implementationId} ` +
          `(${handoverId}): ${errorMessage(error)}`,
      );
    }
  }
  return {
    content: [
      {
        type: "text" as const,
        text:
          `Handover ${handoverId} marked failed/paused. Workers, pending events, and the checkpoint are preserved. ` +
          `The old generation is NOT resurrected. Inspect status before establishing any replacement.`,
      },
    ],
    details: { status: "abandoned", ...projectStatus(abandoned) },
  };
}

/**
 * The read-only report. An exited owner is reported first: a terminal adopted
 * journal must not hide that the current lease is dead.
 */
function report(state: ImplementationState) {
  const handover = state.handover;
  const recommendation =
    state.owner?.status === "exited"
      ? "Owner exited. Workers and pending events are preserved; use recover mode=replace-owner with confirm to record a fresh owner generation, then action=commit. Nothing is replaced automatically."
      : handover?.phase === "prepared" && handover.origin === "owner-recovery"
        ? "An explicit owner recovery is recorded but not committed. Use action=commit to launch it, or recover mode=cancel (the exited owner stays exited and is not resumed) and then recover mode=replace-owner with confirm to retry deliberately; an exited owner is never reactivated automatically."
        : handover?.phase === "prepared"
          ? "Wait for the checkpoint ack and quiescence, then commit; or cancel before transfer."
          : handover?.phase === "committed"
            ? "Wait for adoption; a fresh-owner launch is never resent automatically. Abandon with confirm if it cannot complete."
            : state.owner
              ? "No pending handover. Use prepare for an explicit transfer."
              : "No live owner. Workers/events are preserved; establish a replacement only deliberately.";
  const launch = ownerLaunchText(state);
  return {
    content: [
      {
        type: "text" as const,
        text: `${continuationStatusText(buildContinuation(state))}${launch ? `\n${launch}` : ""}\nRecovery: ${recommendation}`,
      },
    ],
    details: { status: "report", recommendation, ...projectStatus(state) },
  };
}

export const recover: ActionHandler = async (params, ctx, runtime) => {
  try {
    const mode = params.mode;
    if (mode !== undefined && !(MODES as readonly unknown[]).includes(mode)) {
      throw new CoordinationError(
        "invalid",
        `Unknown recover mode ${JSON.stringify(mode)}; supported: ${MODES.join(", ")}. ` +
          "Fresh-owner launch retries are never resent from recover.",
        { recoverable: false },
      );
    }
    if (mode === "restore-backup" || mode === "clear-stale-lock") {
      return persistenceRecovery(mode, params, ctx, runtime.coordinationDir);
    }
    const state = readAddressedImplementation(params, runtime.coordinationDir);
    assertSupervisorCaller(ctx, state);
    if (mode === "cancel") {
      const outcome = performCancel(params, ctx, state);
      return cancelResult(
        outcome,
        `Handover ${outcome.handoverId} cancelled in pre-transfer preparation; the restored owner must be notified.`,
        `Handover ${outcome.handoverId} cancelled in pre-transfer preparation. The exited owner was not resumed; use ` +
          `recover mode=replace-owner for explicit recovery.`,
      );
    }
    if (mode === "replace-owner") return replaceOwner(params, ctx, state);
    if (mode === "abandon") return abandon(params, ctx, state);
    return report(state);
  } catch (error) {
    return coordinationErrorResult(error);
  }
};
