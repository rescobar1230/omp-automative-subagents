/**
 * Shared result helpers for tools and hooks. A leaf module: `extension.ts`
 * imports every action and hook, so a value import from it inside those
 * modules would create an initialization cycle.
 */
import type { BlockResult, ToolResult } from "./host.ts";

/** Supervisor notices use pi's `subagent_handover` message type. */
export const SUBAGENT_HANDOVER_NOTICE = "subagent_handover";

/** Follow-up wakes from the `await` tool use the `await` message type. */
export const AWAIT_NOTICE = "await";

export function errorResult(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/** A tool refusal carrying its stable error code in `details`. */
export function refusal(code: string, message: string): ToolResult {
  return { content: [{ type: "text", text: message }], details: { error: message, code }, isError: true };
}

/** A hook's block decision with the reason the model sees. */
export function block(reason: string): BlockResult {
  return { block: true, reason };
}

/** The message of a thrown value, for logs and refusal text. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
