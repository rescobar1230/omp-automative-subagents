/**
 * Shared observation of a supervisor `write` delivery (the stop message and an
 * owner relay request). The `tool_call` persists the durable `sending` boundary
 * before the write runs; the matching `tool_result` records `delivered` or
 * `failed` with its error text. Pairing is module memory of the sending session,
 * so a send lost to a reload stays `sending` in the registry and is never
 * replayed.
 */
import type { Runtime } from "../extension.ts";
import type { ExtensionContext, ToolCallEvent, ToolResultEvent } from "../host.ts";
import { block, errorMessage } from "../results.ts";
import type { HookHandler } from "./index.ts";

/** The visible failure text of one tool result; never empty. */
export function errorText(event: ToolResultEvent): string {
  const text = event.content
    .map((part) => part.text ?? "")
    .join("\n")
    .trim();
  return text || "the relay write failed without an error message";
}

/**
 * A claim refuses the write itself, with the exact reason the model sees (for
 * example a relay that already crossed its at-most-once send boundary).
 */
export class DeliveryBlocked extends Error {}

export interface ToolDeliverySpec<Claim> {
  /** Find the pending delivery, persist `sending`, and return the claim paired with its result. */
  claim(event: ToolCallEvent, ctx: ExtensionContext, runtime: Runtime): Claim | null;
  /** Persist the observed outcome of the paired write. */
  complete(claim: Claim, delivered: boolean, error: string | undefined, runtime: Runtime): void;
}

/**
 * Pair one delivery's `tool_call` and `tool_result`; logs carry `logTag`.
 *
 * `onClaimFailure` decides what a failed claim does to the write. The default
 * logs and lets the write proceed (stop delivery). An at-most-once relay sets
 * `"block"`: without a durable `sending` boundary the attempt could be replayed
 * after a reload, so the write must not run.
 */
export function watchToolDelivery<Claim>(params: {
  logTag: string;
  onClaimFailure?: "log" | "block";
  delivery: ToolDeliverySpec<Claim>;
}): { sending: HookHandler<"tool_call">; outcome: HookHandler<"tool_result"> } {
  const sends = new Map<string, Claim>();
  const sending: HookHandler<"tool_call"> = (event, ctx, runtime) => {
    let claim: Claim | null;
    try {
      claim = params.delivery.claim(event, ctx, runtime);
    } catch (error) {
      // A claim can refuse the write itself (at-most-once); that is not a
      // missing-boundary failure and needs no log entry.
      if (error instanceof DeliveryBlocked) return block(error.message);
      // The write itself is the supervisor's; missing evidence is logged, never fabricated.
      const detail = errorMessage(error);
      console.error(`[omp-automative-subagents] ${params.logTag} not recorded: ${detail}`);
      if (params.onClaimFailure === "block") {
        return block(
          `The send was blocked: its durable send boundary (${params.logTag}) could not be recorded (${detail}). ` +
            "Nothing was sent; the request is still pending.",
        );
      }
      return;
    }
    if (claim) sends.set(event.toolCallId, claim);
  };
  const outcome: HookHandler<"tool_result"> = (event, _ctx, runtime) => {
    const claim = sends.get(event.toolCallId);
    if (claim === undefined) return;
    sends.delete(event.toolCallId);
    try {
      params.delivery.complete(claim, !event.isError, event.isError ? errorText(event) : undefined, runtime);
    } catch (error) {
      console.error(`[omp-automative-subagents] ${params.logTag} outcome not recorded: ${errorMessage(error)}`);
    }
  };
  return { sending, outcome };
}
