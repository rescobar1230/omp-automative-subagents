/**
 * Owner-request delivery (#35): the supervisor poll check that surfaces pending
 * `relay` and `slice-ready` requests, and the `tool_call`/`tool_result`
 * observation that records a relay's outcome from the supervisor's exact
 * `write agent://…`.
 *
 * Dedup is module memory keyed by the supervisor session key and request id
 * (the runtime-error pattern). Durable state is the authority: once a request is
 * delivered or declined it is never surfaced again, and a send that crossed its
 * boundary (`sending`) or failed is never replayed, even after a reload.
 *
 * A relay is addressed to the target *implementation*: the exact agent address
 * is resolved from that implementation's current owner when the request is
 * first surfaced. A relay whose target cannot receive it now is surfaced as a
 * deferred notice, remembered without an address, and re-surfaced once (with
 * the write address) when the target can deliver again. Dedup is by request
 * id, so a later target owner generation never resurfaces an already-noticed
 * body; a write to the already-noticed address is still recorded as that one
 * attempt.
 */
import {
  handoverBlocksDelivery,
  isExecutionFenced,
  pendingRequests,
  readImplementation,
  recordRequestDelivery,
  recordRequestSend,
  type ImplementationState,
  type RequestRecord,
} from "../../core/coordination.ts";
import { ownerAgentTarget } from "../caller.ts";
import type { ExtensionContext } from "../host.ts";
import { supervisedImplementations } from "../registry.ts";
import { errorMessage, SUBAGENT_HANDOVER_NOTICE } from "../results.ts";
import { sessionKey } from "../session-key.ts";
import type { SupervisorCheck, SupervisorPoll } from "./supervisor-poll.ts";
import { DeliveryBlocked, watchToolDelivery } from "./tool-delivery.ts";

/**
 * What each surfaced request was noticed as, per
 * `${sessionKey}:${implementationId}:${requestId}`. A deliverable relay
 * remembers its exact address; a deferred one is marked so it can resume once
 * the target can deliver and never repeats while it cannot. The remembered
 * address also lets a write to that exact address still be recorded after the
 * target owner generation changed.
 */
type NoticeMark =
  | { kind: "slice-ready" }
  | { kind: "deferred" }
  | { kind: "deliverable"; path: string };

const notified = new Map<string, NoticeMark>();

/** What this notice records for dedup, resume, and claim matching. */
function noticeMark(request: RequestRecord, notice: RequestNotice): NoticeMark {
  if (request.kind === "slice-ready") return { kind: "slice-ready" };
  const path = notice.details.targetPath;
  return typeof path === "string" ? { kind: "deliverable", path } : { kind: "deferred" };
}

/** One dedup identity for a surfaced request: session key, implementation, request id. */
function noticeKey(key: string, implementationId: string, requestId: string): string {
  return `${key}:${implementationId}:${requestId}`;
}

interface RequestNotice {
  content: string;
  details: Record<string, unknown>;
}

/** A stopped source cannot act, but its request stays durable and visible. */
function sourceStoppedNote(state: ImplementationState): string {
  if (!isExecutionFenced(state)) return "";
  return (
    `\n\nNote: source stopped (execution ${state.execution.state}); implementation "${state.implementationId}" ` +
    "has durable stop intent. The request stays durable and is not withdrawn."
  );
}

interface TargetDelivery {
  /** The exact write address, or null while the target cannot receive it now. */
  path: string | null;
  /** Why the target cannot receive the supervisor's write now; null when it can. */
  reason: string | null;
}

/** One gate for both the notice's write address and the claim's address match. */
function targetDelivery(target: ImplementationState | null): TargetDelivery {
  if (!target) return { path: null, reason: "the target implementation is no longer recorded" };
  if (!target.owner) {
    return { path: null, reason: `implementation "${target.implementationId}" has no current owner` };
  }
  if (isExecutionFenced(target)) {
    return {
      path: null,
      reason: `implementation "${target.implementationId}" is stopped (execution ${target.execution.state})`,
    };
  }
  if (target.owner.status !== "active") {
    return { path: null, reason: `implementation "${target.implementationId}" owner is ${target.owner.status}` };
  }
  if (handoverBlocksDelivery(target)) {
    return {
      path: null,
      reason: `implementation "${target.implementationId}" handover is ${target.handover?.phase ?? "in flight"}`,
    };
  }
  return { path: ownerAgentTarget(target.owner), reason: null };
}

/**
 * One relay instruction. A target that cannot receive the message now (stopped,
 * ownerless, an inactive owner, or a blocking handover) gets an explicit
 * warning and no write address: the supervisor must wait or decline, never
 * write to a target that cannot receive it. Its deferred notice resumes once
 * the target can deliver again.
 */
function relayNotice(
  state: ImplementationState,
  request: RequestRecord,
  target: ImplementationState | null,
): RequestNotice {
  const delivery = targetDelivery(target);
  const targetPath = delivery.path;
  const instruction = targetPath
    ? `Send this exact message once with \`write ${targetPath}\`:\n\n${request.body}\n\n` +
      "The extension records the outcome when that write completes. Do not resend it; if it fails, report the failure."
    : `Target unavailable: ${delivery.reason}. Do not write to it; wait until it can receive messages, or decline this relay.`;
  return {
    content:
      `Managed request ${request.id} from implementation "${state.implementationId}" ` +
      `(owner generation ${request.generation}): RELAY to implementation "${request.targetImplementationId}".\n\n` +
      `${instruction}` +
      (targetPath ? "" : `\n\nRelay body:\n\n${request.body}`) +
      `\n\nTo decline it instead, call subagent_handover({ action: "request", implementation: "${state.implementationId}", ` +
      `request_id: "${request.id}", outcome: "declined", reason: "…" }).` +
      sourceStoppedNote(state),
    details: {
      implementationId: state.implementationId,
      requestId: request.id,
      kind: request.kind,
      sourceImplementationId: request.sourceImplementationId,
      targetImplementationId: request.targetImplementationId,
      targetPath,
      targetAvailable: targetPath !== null,
      targetUnavailable: delivery.reason,
      body: request.body,
      sourceStopped: isExecutionFenced(state),
    },
  };
}

function sliceReadyNotice(state: ImplementationState, request: RequestRecord): RequestNotice {
  return {
    content:
      `Managed request ${request.id} from implementation "${state.implementationId}" ` +
      `(owner generation ${request.generation}): SLICE READY for ${request.body}.\n\n` +
      "Dispatch this Slice's build only after its Blueprint carries `blueprint:approved`. " +
      "The Supervisor's delivered/declined acknowledgement via this extension is the recorded outcome; " +
      "no exact `task` call is required. Record it once:\n" +
      `subagent_handover({ action: "request", implementation: "${state.implementationId}", ` +
      `request_id: "${request.id}", outcome: "delivered" })\n` +
      'Use outcome "declined" with a reason if the Supervisor cannot act on it.' +
      sourceStoppedNote(state),
    details: {
      implementationId: state.implementationId,
      requestId: request.id,
      kind: request.kind,
      sourceImplementationId: request.sourceImplementationId,
      issue: request.body,
      sourceStopped: isExecutionFenced(state),
    },
  };
}

/** The exact instruction for one pending request, or null while it cannot be delivered yet. */
function instructionFor(poll: SupervisorPoll, state: ImplementationState, request: RequestRecord): RequestNotice | null {
  if (request.kind === "slice-ready") return sliceReadyNotice(state, request);
  const targetId = request.targetImplementationId;
  if (!targetId) return null;
  let target: ImplementationState | null;
  try {
    target = readImplementation(poll.runtime.coordinationDir, targetId);
  } catch (error) {
    // An unreadable target is retried next tick, never guessed.
    console.error(`[omp-automative-subagents] request ${request.id}: target registry ${targetId}: ${errorMessage(error)}`);
    return null;
  }
  // A stopped or ownerless target is surfaced with an annotation instead of
  // being hidden: the supervisor can still decide to wait or decline.
  return relayNotice(state, request, target);
}

/**
 * Supervisor poller check: surface each pending request once per session, plus
 * one resume for a relay deferred while its target could not receive it.
 */
export const surfacePendingRequests: SupervisorCheck = (state, poll) => {
  // A stopped source cannot act on its request, but the supervisor still can:
  // a relay is addressed to the target implementation, and a slice-ready
  // acknowledgement is the supervisor's own decision. Both stay visible.
  for (const request of pendingRequests(state)) {
    const notice = instructionFor(poll, state, request);
    if (!notice) continue;
    const dedupKey = noticeKey(poll.key, state.implementationId, request.id);
    const prior = notified.get(dedupKey);
    if (prior !== undefined) {
      // A relay deferred for an unavailable target may surface again once a
      // real delivery address exists. Every other notice stays once-only.
      const resumed =
        request.kind === "relay" && prior.kind === "deferred" && typeof notice.details.targetPath === "string";
      if (!resumed) continue;
    }
    try {
      poll.runtime.sendMessage(
        {
          customType: SUBAGENT_HANDOVER_NOTICE,
          content: notice.content,
          display: true,
          details: notice.details,
        },
        { deliverAs: "steer", triggerTurn: true },
      );
      notified.set(dedupKey, noticeMark(request, notice));
    } catch {
      // Keep the key unset so the next tick retries; nothing is marked delivered.
    }
  }
};

interface RequestSend {
  implementationId: string;
  requestId: string;
}

const requestDelivery = watchToolDelivery<RequestSend>({
  logTag: "request delivery",
  // A relay is at-most-once: without the durable claim the write must not run.
  onClaimFailure: "block",
  delivery: {
    /**
     * Supervisor `tool_call`: the exact `write` for a pending relay. `sending`
     * is persisted before the write runs, so a reload can never resend it.
     */
    claim(event, ctx, runtime) {
      if (ctx.agent.kind !== "main" || event.toolName !== "write") return null;
      const path = event.input.path;
      const content = event.input.content;
      if (typeof path !== "string" || !path.startsWith("agent://") || typeof content !== "string") return null;
      const key = sessionKey(ctx);
      const matchesBody = (request: RequestRecord): boolean =>
        content === request.body || content.trim() === request.body.trim();
      const matchesAddress = (state: ImplementationState, request: RequestRecord): boolean => {
        // The supervisor acts on the address it was given. If the target owner
        // generation changed after the notice, that stale address is still the
        // exact attempt to record, never a second notice. A deferred notice
        // carried no address, so only a target that can receive it now matches.
        const target = request.targetImplementationId
          ? readImplementation(runtime.coordinationDir, request.targetImplementationId)
          : null;
        const currentPath = targetDelivery(target).path;
        const noticed = notified.get(noticeKey(key, state.implementationId, request.id));
        return currentPath === path || (noticed?.kind === "deliverable" && noticed.path === path);
      };
      // One pass over the supervised registries: a pending claim always wins;
      // otherwise the first relay already past its durable send boundary blocks
      // the write. That relay never sends twice, even when its tool_result was
      // lost and the supervisor retries the identical write.
      let blocked: string | null = null;
      for (const state of supervisedImplementations(ctx, runtime.coordinationDir, "request delivery")) {
        for (const request of pendingRequests(state)) {
          if (request.kind !== "relay" || !matchesBody(request)) continue;
          if (!matchesAddress(state, request)) continue;
          recordRequestSend({
            coordinationDir: runtime.coordinationDir,
            implementationId: state.implementationId,
            requestId: request.id,
            targetPath: path,
          });
          return { implementationId: state.implementationId, requestId: request.id };
        }
        if (blocked !== null) continue;
        for (const request of state.requests) {
          if (request.kind !== "relay" || request.delivery?.state !== "sending" || !matchesBody(request)) continue;
          if (!matchesAddress(state, request)) continue;
          blocked =
            `The write was blocked: relay request ${request.id} to implementation ` +
            `"${request.targetImplementationId}" already crossed its send boundary (sending) and its outcome ` +
            "is unknown. It is never sent twice; do not resend it.";
          break;
        }
      }
      if (blocked !== null) throw new DeliveryBlocked(blocked);
      return null;
    },
    /** Supervisor `tool_result` of that same write: `delivered`, or terminal `failed` evidence. */
    complete(claim, delivered, error, runtime) {
      recordRequestDelivery({
        coordinationDir: runtime.coordinationDir,
        implementationId: claim.implementationId,
        requestId: claim.requestId,
        delivered,
        ...(error ? { error } : {}),
      });
    },
  },
});

export const recordRequestSending = requestDelivery.sending;
export const recordRequestDeliveryResult = requestDelivery.outcome;
