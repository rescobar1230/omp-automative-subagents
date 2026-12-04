/**
 * `subagent_handover` action `request` (#35): the managed owner's one action
 * beyond `status` and `reconcile`.
 *
 * Owner call (exact current owner only): file one durable `relay` (target
 * implementation id + exact body) or `slice-ready` (Blueprint issue reference)
 * request. Supervisor call: acknowledge a pending request id with outcome
 * `delivered` or `declined`. A relay's delivery is recorded from the observed
 * `write agent://…` outcome, so it cannot be acknowledged delivered by hand.
 *
 * A fenced owner (durable stop, or a prepared/committed handover) is refused:
 * filing a request is new work, and the fence authorizes only status,
 * scope-free reconcile, read-only evidence, and checkpoint preservation.
 */
import {
  acknowledgeRequest,
  fileRequest,
  readImplementation,
} from "../../core/coordination.ts";
import { classifyCaller } from "../caller.ts";
import type { Runtime } from "../extension.ts";
import type { ExtensionContext, ToolResult } from "../host.ts";
import { refusal } from "../results.ts";
import { coordinationErrorResult } from "./continuation.ts";
import type { ActionHandler } from "./index.ts";

function ownerRequest(
  params: Record<string, unknown>,
  ctx: ExtensionContext,
  runtime: Runtime,
  implementationId: string,
): ToolResult | Promise<ToolResult> {
  const sessionFile = ctx.sessionManager.getSessionFile();
  if (!sessionFile) return refusal("forbidden", "A managed owner request requires a persisted session; nothing was written.");
  const state = readImplementation(runtime.coordinationDir, implementationId);
  // classifyCaller found this session as the current owner, so an owner lease exists.
  const owner = state?.owner;
  if (!owner) return refusal("forbidden", `Session is not the current owner of "${implementationId}"; nothing was written.`);
  const kind = params.request_kind;
  if (kind !== "relay" && kind !== "slice-ready") {
    return refusal("invalid", "subagent_handover action=request requires request_kind \"relay\" or \"slice-ready\".");
  }
  let target: string | null = null;
  let body: string;
  if (kind === "relay") {
    target = typeof params.target === "string" ? params.target.trim() : "";
    if (!target) return refusal("invalid", "A relay request requires `target`, the target implementation id.");
    if (typeof params.body !== "string" || !params.body.trim()) {
      return refusal("invalid", "A relay request requires a non-empty `body`, the exact message to relay.");
    }
    body = params.body;
  } else {
    if (typeof params.issue !== "string" || !params.issue.trim()) {
      return refusal("invalid", "A slice-ready request requires `issue`, the Blueprint issue reference.");
    }
    body = params.issue;
  }
  const record = fileRequest({
    coordinationDir: runtime.coordinationDir,
    implementationId,
    generation: owner.generation,
    expectedOwner: { sessionFile, runtimeId: ctx.agent.id },
    kind,
    targetImplementationId: target,
    body,
  });
  return {
    content: [
      {
        type: "text",
        text:
          `Request ${record.id} recorded pending for implementation "${implementationId}" ` +
          `(${record.kind === "relay" ? `relay to "${record.targetImplementationId}"` : "slice-ready"}). ` +
          "The supervisor poll surfaces it once; do not repeat it.",
      },
    ],
    details: { status: "ok", request: record },
  };
}

function supervisorAcknowledge(
  params: Record<string, unknown>,
  runtime: Runtime,
  implementationId: string,
): ToolResult {
  const requestId = typeof params.request_id === "string" ? params.request_id.trim() : "";
  if (!requestId) return refusal("invalid", "A supervisor request acknowledgement requires `request_id`.");
  const outcome = params.outcome;
  if (outcome !== "delivered" && outcome !== "declined") {
    return refusal("invalid", "A supervisor request acknowledgement requires outcome \"delivered\" or \"declined\".");
  }
  const result = acknowledgeRequest({
    coordinationDir: runtime.coordinationDir,
    implementationId,
    requestId,
    outcome,
    ...(typeof params.reason === "string" && params.reason ? { reason: params.reason } : {}),
  });
  return {
    content: [
      {
        type: "text",
        text: result.changed
          ? `Request ${requestId} recorded ${result.request.state}` +
            (result.request.declineReason ? ` (${result.request.declineReason}).` : ".")
          : `Request ${requestId} is already ${result.request.state}; nothing changed.`,
      },
    ],
    details: { status: "ok", request: result.request, changed: result.changed },
  };
}

export const request: ActionHandler = async (params, ctx, runtime) => {
  const implementationId = typeof params.implementation === "string" ? params.implementation.trim() : "";
  if (!implementationId) return refusal("invalid", "subagent_handover action=request requires `implementation`.");
  try {
    const state = readImplementation(runtime.coordinationDir, implementationId);
    if (!state) return refusal("not-found", `No managed implementation "${implementationId}" exists; nothing was written.`);
    const caller = classifyCaller(ctx, state);
    if (caller === "current-owner") return ownerRequest(params, ctx, runtime, implementationId);
    if (caller === "supervisor") return supervisorAcknowledge(params, runtime, implementationId);
    return refusal(
      "forbidden",
      `action=request is available only to the exact current owner of "${implementationId}" and to its ` +
        "supervisor; nothing was written.",
    );
  } catch (error) {
    return coordinationErrorResult(error);
  }
};
