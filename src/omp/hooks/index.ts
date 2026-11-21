import type {
  ExtensionContext,
  ExtensionEventName,
  ExtensionEventResults,
  ExtensionEvents,
  SubagentLifecycleEvent,
} from "../host.ts";
import type { Runtime } from "../extension.ts";
import { gateWorkerSpawn } from "./dispatch.ts";
import { recordWorkerLifecycle } from "./lifecycle.ts";

export type HookHandler<K extends ExtensionEventName> = (
  event: ExtensionEvents[K],
  ctx: ExtensionContext,
  runtime: Runtime,
) => ExtensionEventResults[K] | Promise<ExtensionEventResults[K]>;

export type HookTable = { [K in ExtensionEventName]: HookHandler<K>[] };

/**
 * Per-event handlers, run in order. For blocking events the first block result
 * wins and later handlers are skipped. Slices append one entry each.
 */
export const hooks: HookTable = {
  session_start: [],
  session_shutdown: [],
  turn_end: [],
  agent_end: [],
  tool_call: [],
  before_subagent_spawn: [gateWorkerSpawn],
};

export type LifecycleHandler = (
  event: SubagentLifecycleEvent,
  ctx: ExtensionContext,
  runtime: Runtime,
) => void | Promise<void>;

/**
 * `task:subagent:lifecycle` handlers, run in order with the receiving (parent)
 * session's ctx (S2: only the direct parent receives a child's events).
 * Slices append one entry each.
 */
export const lifecycle: LifecycleHandler[] = [recordWorkerLifecycle];
