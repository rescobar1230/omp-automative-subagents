/**
 * Shared observation of a supervisor `write` delivery (the stop message). The
 * `tool_call` persists the durable `sending` boundary
 * before the write runs; the matching `tool_result` records `delivered` or
 * `failed` with its error text. Pairing is module memory of the sending session,
 * so a send lost to a reload stays `sending` in the registry and is never
 * replayed.
 */
import type { Runtime } from "../extension.ts";
import type { ExtensionContext, ToolCallEvent, ToolResultEvent } from "../host.ts";
import { errorMessage } from "../results.ts";
import type { HookHandler } from "./index.ts";

/** The visible failure text of one tool result; never empty. */
export function errorText(event: ToolResultEvent): string {
  const text = event.content
    .map((part) => part.text ?? "")
    .join("\n")
    .trim();
  return text || "the relay write failed without an error message";
}

export interface ToolDeliverySpec<Claim> {
  /** Find the pending delivery, persist `sending`, and return the claim paired with its result. */
  claim(event: ToolCallEvent, ctx: ExtensionContext, runtime: Runtime): Claim | null;
  /** Persist the observed outcome of the paired write. */
  complete(claim: Claim, delivered: boolean, error: string | undefined, runtime: Runtime): void;
}

/**
 * Pair one delivery's `tool_call` and `tool_result`; logs carry `logTag`.
 *
 * A failed claim is logged and the write proceeds: the stop delivery is the
 * supervisor's own write, so missing evidence is never fabricated.
 */
export function watchToolDelivery<Claim>(params: {
  logTag: string;
  delivery: ToolDeliverySpec<Claim>;
}): { sending: HookHandler<"tool_call">; outcome: HookHandler<"tool_result"> } {
  const sends = new Map<string, Claim>();
  const sending: HookHandler<"tool_call"> = (event, ctx, runtime) => {
    let claim: Claim | null;
    try {
      claim = params.delivery.claim(event, ctx, runtime);
    } catch (error) {
      // The write itself is the supervisor's; missing evidence is logged, never fabricated.
      console.error(`[omp-automative-subagents] ${params.logTag} not recorded: ${errorMessage(error)}`);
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
