import type { ExtensionContext, ToolResult } from "../host.ts";
import type { Runtime } from "../extension.ts";
import { adopt } from "../tools/adopt.ts";
import { commit } from "./commit.ts";
import { establish } from "./establish.ts";
import { mandate } from "./mandate.ts";
import { reconcile } from "./reconcile.ts";
import { record } from "./record.ts";
import { status } from "./status.ts";
import { stop } from "./stop.ts";

/** `subagent_handover` actions (plan §5). */
export const ACTIONS = [
  "establish",
  "prepare",
  "commit",
  "cancel",
  "mandate",
  "reconcile",
  "record",
  "status",
  "recover",
  "restart",
  "stop",
] as const;

export type Action = (typeof ACTIONS)[number];

/** Owner-only tools that take no `action` (plan §5). */
export type OwnerTool = "subagent_ready" | "subagent_adopt";

export type ActionHandler = (
  params: Record<string, unknown>,
  ctx: ExtensionContext,
  runtime: Runtime,
) => Promise<ToolResult>;

/** Slices append one line each: `<action>: <handler>,`. */
export const actions: Partial<Record<Action, ActionHandler>> = {
  commit,
  establish,
  mandate,
  reconcile,
  record,
  status,
  stop,
};

/** Slices append one line each: `<tool>: <handler>,`. */
export const ownerTools: Partial<Record<OwnerTool, ActionHandler>> = {
  subagent_adopt: adopt,
};
