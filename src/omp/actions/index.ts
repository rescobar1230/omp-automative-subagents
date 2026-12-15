import type { ExtensionContext, ToolResult } from "../host.ts";
import type { Runtime } from "../extension.ts";
import { adopt } from "../tools/adopt.ts";
import { cancel } from "./cancel.ts";
import { commit } from "./commit.ts";
import { establish } from "./establish.ts";
import { mandate } from "./mandate.ts";
import { prepare } from "./prepare.ts";
import { reconcile } from "./reconcile.ts";
import { record } from "./record.ts";
import { recover } from "./recover.ts";
import { restart } from "./restart.ts";
import { status } from "./status.ts";
import { stop } from "./stop.ts";
import { subagentReady } from "../tools/ready.ts";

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

/** One line per action, saying when to use it and what it returns (handlers win over README). */
export const ACTION_DESCRIPTIONS: Record<Action, string> = {
  establish: "start a managed implementation (supervisor only); returns the exact `task` call to spawn its owner",
  prepare: "start a handover of a live owner; returns the `write agent://` checkpoint request to send (refused while stopped)",
  commit: "commit a prepared live-owner handover once the checkpoint is acknowledged and no workers are running, or an owner recovery recorded by recover mode=replace-owner; returns the exact `task` call carrying the fresh owner's launch token",
  cancel: "cancel a prepared handover before transfer; returns whether the restored owner resumes and the exact `write agent://` message to send",
  mandate: "record or replace the structured scope baseline (supervisor only); returns the baseline revision and digest to have the owner reconcile before dispatch",
  reconcile: "have the exact current owner acknowledge the mandate baseline (supervisor cannot call it); returns the reconciliation and continuation status",
  record: "record candidate-bound check, review, claim, or acceptance evidence (supervisor only); returns the recorded entry and verification status",
  status: "inspect an implementation (supervisor or exact live owner); returns the handover, execution, workers, events, and continuation status without writing",
  recover: "recover a stuck handover, exited owner, or persistence problem (never lifts a stop; use restart); returns: no mode, the report and next step; cancel, the cancel result (and the owner's resume message when restored); replace-owner, the recovery id to commit next; abandon, the failed/paused confirmation; restore-backup, the restored continuation status; clear-stale-lock, a cleared-lock notice (confirm where required; retry-commit and retry-adoption are refused)",
  restart: "restart a stopped implementation against a renewed mandate baseline (supervisor only); returns the authorization and, when an owner is active, the exact `write agent://` message to resume it",
  stop: "record a durable stop for an implementation (supervisor only); returns the exact `write agent://` stop message when an owner lease exists and the stop is new, and shutdown accounting (no worker is killed)",
};

/** Owner-only tools that take no `action` (plan §5). */
export type OwnerTool = "subagent_ready" | "subagent_adopt";

export type ActionHandler = (
  params: Record<string, unknown>,
  ctx: ExtensionContext,
  runtime: Runtime,
) => Promise<ToolResult>;

/** Slices append one line each: `<action>: <handler>,`. */
export const actions: Partial<Record<Action, ActionHandler>> = {
  cancel,
  commit,
  establish,
  mandate,
  prepare,
  reconcile,
  record,
  recover,
  restart,
  status,
  stop,
};

/** Slices append one line each: `<tool>: <handler>,`. */
export const ownerTools: Partial<Record<OwnerTool, ActionHandler>> = {
  subagent_adopt: adopt,
  subagent_ready: subagentReady,
};
