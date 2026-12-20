import type {
  ExtensionContext,
  ExtensionEventName,
  ExtensionEventResults,
  ExtensionEvents,
  SubagentLifecycleEvent,
} from "../host.ts";
import type { Runtime } from "../extension.ts";
import { completeEstablishment } from "../actions/establish.ts";
import {
  contextAgentEnd,
  contextLifecycle,
  contextSessionShutdown,
  contextSessionStart,
  contextToolCall,
  contextToolResult,
  contextTurnEnd,
} from "./context.ts";
import { gateWorkerSpawn } from "./dispatch.ts";
import { recordOwnerExit } from "./exit-diagnostics.ts";
import { fence } from "./fence.ts";
import { bindScribeSession, claimSupervisorSpawn, gateScribeSpawn } from "./launch.ts";
import { recordScribeLifecycle, recordWorkerLifecycle } from "./lifecycle.ts";
import { managedTriggerTurnEnd } from "./managed-trigger.ts";
import { recordRelayResult, recordStopDelivery, recordStopSending } from "./relay-result.ts";
import { startSupervisorPoll } from "./supervisor-poll.ts";
import { awaitSessionShutdown, awaitSessionStart } from "../tools/await.ts";
import {
  successionWatchAgentEnd,
  successionWatchAgentStart,
  successionWatchSessionStart,
  successionWatchTurnEnd,
} from "./succession-watch.ts";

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
  session_start: [
    completeEstablishment,
    bindScribeSession,
    contextSessionStart,
    awaitSessionStart,
    startSupervisorPoll,
    successionWatchSessionStart,
  ],
  session_shutdown: [contextSessionShutdown, awaitSessionShutdown],
  agent_start: [successionWatchAgentStart],
  turn_end: [contextTurnEnd, managedTriggerTurnEnd, successionWatchTurnEnd],
  agent_end: [contextAgentEnd, successionWatchAgentEnd],
  // fence first: a blocked call never records a stop delivery attempt.
  tool_call: [fence, recordStopSending, contextToolCall],
  tool_result: [recordRelayResult, recordStopDelivery, contextToolResult],
  // gateScribeSpawn owns the scribe name before any launch or reservation claim;
  // claimSupervisorSpawn acts only in main sessions, gateWorkerSpawn only in the current owner.
  before_subagent_spawn: [gateScribeSpawn, claimSupervisorSpawn, gateWorkerSpawn],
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
export const lifecycle: LifecycleHandler[] = [
  recordScribeLifecycle,
  recordWorkerLifecycle,
  contextLifecycle,
  recordOwnerExit,
];
