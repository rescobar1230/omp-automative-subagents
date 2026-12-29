/**
 * Succession step driver (Spec #44 story 11, "Driving the steps").
 *
 * The supervisor poll ticks this module. While the chain's attempt is `armed`
 * and its quiet point holds, the record moves to `preparing` and the extension
 * sends the old supervisor one `followUp` with `triggerTurn`: first the exact
 * `prepare` calls for every running owner, then the checkpoint `write`s those
 * calls return. Each step's message is sent once per attempt, and the durable
 * `steps` markers survive a reload.
 *
 * While the attempt stays armed without a quiet point, the model gets one
 * follow-up per unmet reason and severity at warning and error, except the
 * supervisor's unended turn: the arming steer already covers it, and reopening
 * the turn would delay the succession it waits for (story 18).
 *
 * The poll advances the record from the registries' evidence: every target
 * owner showing a prepared handover records the attempt's `handovers`, and
 * every recorded handover carrying its `readyAck` moves the attempt to
 * `briefing`. A `preparing` attempt whose owners do not acknowledge within
 * `SUCCESSION_READY_TIMEOUT_MS` of `preparedAt` takes the failure path.
 *
 * In `briefing` the driver writes the attempt form's inputs — one
 * implementation snapshot per supervised registry for a managed attempt, none
 * for a plain one — and sends the old supervisor the single `task` call that
 * launches the succession scribe. Once the scribe's task call was observed, a
 * brief carrying that form's required sections (the managed sections, or the
 * plain Checkpoint headings) moves the attempt to `launching`; a missing
 * section, a missing brief after `SUCCESSION_SCRIBE_TIMEOUT_MS`, or a scribe
 * that ends early takes the same failure path as `preparing`.
 *
 * In `launching` the driver issues the token and opens the fresh supervisor's
 * tmux pane (no tmux or no model fails first, before any token exists). The new
 * session claims the token within `SUCCESSION_CLAIM_TIMEOUT_MS`; a later poll
 * of the superseded old session kills its pane once. The attempt closes when
 * every handover it owed has been committed or cancelled.
 *
 * The extension never calls `prepare` itself and never stops an owner.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";

import { performCancel, type ResumeInstruction } from "./actions/cancel.ts";
import { openUnspawnedReservationIds } from "./actions/establish.ts";
import { checkpointRequest } from "./actions/prepare.ts";
import { implementationStatusText } from "./actions/status.ts";
import { ownerAgentTarget } from "./caller.ts";
import { CoordinationError, isExecutionFenced, type ImplementationState } from "../core/coordination.ts";
import {
  failSuccession,
  findChainForSession,
  findChainForSupersededSession,
  issueSuccessionToken,
  mutateSuccessionRecord,
  readSuccessionRecord,
  recordSuccessionLaunchedPane,
  settleOwedHandover,
  SUCCESSION_CLAIM_TIMEOUT_MS,
  successionAttemptIdentity,
  type SuccessionAttempt,
  type SuccessionAttemptIdentity,
  type SuccessionForm,
  type SuccessionRecord,
  type SuccessionState,
} from "../core/succession.ts";
import type { Runtime } from "./extension.ts";
import type { ExtensionContext } from "./host.ts";
import { supervisedImplementations, successionOwedOutcome } from "./registry.ts";
import { errorMessage } from "./results.ts";
import { evaluateQuietPoint, QUIET_REASON_TURN_NOT_ENDED } from "./succession-quiet.ts";
import { cliExtensionPaths, firstPrompt, launchModel, launchThinking, splitWindowArgs } from "./succession-launch.ts";
import {
  briefPath,
  checkBrief,
  implementationCheckpointPath,
  snapshotDir,
  writeImplementationSnapshots,
} from "./succession-brief.ts";
import {
  markStep,
  notifySuccessionWaiting,
  SUCCESSION_DRAIN_MS,
  SUCCESSION_STEP_CUSTOM_TYPE,
  successionTurnEnded,
  successionWaitingSeverity,
} from "./hooks/succession-watch.ts";
import type { SupervisorScanCheck } from "./hooks/supervisor-poll.ts";

/** Every prepared owner acknowledges `subagent_ready` within this time. */
export const SUCCESSION_READY_TIMEOUT_MS = 600_000;

/** The scribe writes a valid brief within this time of its observed task call. */
export const SUCCESSION_SCRIBE_TIMEOUT_MS = 600_000;

/** The brief deadline: exactly 600 s after the observed task call fails. */
export function scribeTimedOut(now: number, taskIssuedAt: number): boolean {
  return now - taskIssuedAt >= SUCCESSION_SCRIBE_TIMEOUT_MS;
}

/** A running owner is active and not under durable stop intent. */
function hasLiveOwner(state: ImplementationState): boolean {
  return state.owner?.status === "active" && !isExecutionFenced(state);
}

/** The exact bare command the supervisor must run for one owner. */
function prepareCommand(implementationId: string): string {
  return `subagent_handover -j '{"action":"prepare","implementation":"${implementationId}","reason":"supervisor succession"}'`;
}

function sendFollowUp(runtime: Runtime, content: string): void {
  runtime.sendMessage(
    { customType: SUCCESSION_STEP_CUSTOM_TYPE, content, display: true },
    { deliverAs: "followUp", triggerTurn: true },
  );
}

/**
 * Send the model the unmet quiet-point reasons the UI notices carry, at warning
 * and error severity; info stays UI-only. The supervisor's own unended turn is
 * dropped: the arming steer already told the model to end it, and a follow-up
 * would start the very turn the quiet point waits for (story 18). Each
 * remaining follow-up is once per attempt, reason and severity. The marker
 * lives in the attempt's durable `steps` (the reason is hashed to keep the
 * marker bounded), so a reload does not resend. The reason text names the
 * clearing action where one exists.
 */
function sendWaitingFollowUps(
  runtime: Runtime,
  chain: string,
  attempt: { updatedAt: number },
  reasons: readonly string[],
): void {
  const { severity } = successionWaitingSeverity(attempt.updatedAt, runtime.now());
  if (severity === "info") return;
  for (const reason of reasons) {
    if (reason === QUIET_REASON_TURN_NOT_ENDED) continue;
    const digest = createHash("sha256").update(reason).digest("hex").slice(0, 16);
    if (!markStep(runtime.coordinationDir, chain, `waiting-follow-up:${severity}:${digest}`, "armed")) continue;
    const terminator = /[.!?]$/.test(reason) ? "" : ".";
    sendFollowUp(
      runtime,
      `Succession is armed and ${reason}${terminator} Nothing beyond arming has run; clear the condition, ` +
        "then wait for the next supervisor poll tick.",
    );
  }
}

/**
 * Abort a streaming armed supervisor's turn once the drain deadline passes
 * (Spec #74 "Drain deadline", stories 17, 19). The durable `drain-abort` step
 * marker is written before the abort, so only one caller proceeds, a later
 * tick does not abort again, and a reload does not repeat the notice. The
 * attempt stays `armed`: running workers keep running, and succession waits
 * for them as today. A throw or a rejected promise from `abort` is logged once
 * and never propagates into omp.
 *
 * Returns true when this call owned the abort, so the caller skips the normal
 * waiting notices for that tick.
 */
function abortAtDrainDeadline(
  ctx: ExtensionContext,
  runtime: Runtime,
  chain: string,
  attempt: SuccessionAttempt,
  reasons: readonly string[],
): boolean {
  if (attempt.steps.includes("drain-abort")) return false;
  // The streaming test is `isIdle`, never the turn map: after a reload the map
  // is empty and an idle resumed session would look mid-turn.
  if (ctx.isIdle()) return false;
  const armedForMs = Math.max(0, runtime.now() - attempt.updatedAt);
  if (armedForMs < SUCCESSION_DRAIN_MS) return false;
  if (!markStep(runtime.coordinationDir, chain, "drain-abort", "armed")) return false;

  try {
    void Promise.resolve(ctx.abort()).catch((error: unknown) => {
      console.error(
        `[omp-automative-subagents] succession: abort at the drain deadline failed: ${errorMessage(error)}`,
      );
    });
  } catch (error) {
    console.error(
      `[omp-automative-subagents] succession: abort at the drain deadline failed: ${errorMessage(error)}`,
    );
  }

  const minutes = Math.floor(armedForMs / 60_000);
  ctx.ui.notify(
    `Succession chain "${chain}" has been armed for ${minutes} minutes. Aborting the supervisor's turn; ` +
      `still blocking: ${reasons.join("; ")}. Running workers keep running, and succession waits for them.`,
    "error",
  );
  return true;
}

/** The exact `task` call that launches the succession scribe. */
function scribeTaskCall(
  coordinationDir: string,
  chain: string,
  term: number,
  record: SuccessionRecord,
  states: ImplementationState[],
  form: SuccessionForm,
  cwd: string,
): { agent: string; task: string } {
  if (form === "plain") {
    return {
      agent: "succession-scribe",
      task: [
        `Write the succession brief for chain "${chain}", term ${term}.`,
        "Brief form: checkpoint",
        `Brief path: ${briefPath(coordinationDir, chain, term)}`,
        `Supervisor session file: ${record.current.sessionFile ?? "none"}`,
        `Working directory: ${cwd}`,
      ].join("\n"),
    };
  }
  const checkpoints = states.flatMap((state) => {
    const path = implementationCheckpointPath(state);
    return path ? [`- ${state.implementationId}: ${path}`] : [];
  });
  const task = [
    `Write the succession brief for chain "${chain}", term ${term}.`,
    `Brief path: ${briefPath(coordinationDir, chain, term)}`,
    `Snapshot directory: ${snapshotDir(coordinationDir, chain, term)}`,
    `Owner checkpoints:\n${checkpoints.length > 0 ? checkpoints.join("\n") : "none recorded"}`,
    `Supervisor session file: ${record.current.sessionFile ?? "none"}`,
  ].join("\n\n");
  return { agent: "succession-scribe", task };
}

/**
 * Write the snapshots once, remove any brief a failed attempt left in this
 * term directory, then send the scribe task call once per attempt. The durable
 * `scribe` step marker precedes the send; the snapshots and the removal are
 * idempotent, so a failed write retries on the next tick instead of losing
 * the scribe's inputs or accepting the old brief.
 */
function enterBriefing(
  ctx: ExtensionContext,
  runtime: Runtime,
  chain: string,
  states: ImplementationState[],
): void {
  const record = readSuccessionRecord(runtime.coordinationDir, chain);
  const attempt = record?.succession;
  if (!record || !attempt || attempt.state !== "briefing" || attempt.steps.includes("scribe")) return;
  try {
    writeImplementationSnapshots({
      coordinationDir: runtime.coordinationDir,
      chain,
      term: attempt.fromTerm,
      states,
      statusText: (state) => implementationStatusText(state, runtime),
    });
    rmSync(briefPath(runtime.coordinationDir, chain, attempt.fromTerm), { force: true });
  } catch (error) {
    failSuccessionAttempt(
      ctx,
      runtime,
      chain,
      `succession briefing inputs could not be written: ${errorMessage(error)}`,
      states,
    );
    return;
  }
  if (!markStep(runtime.coordinationDir, chain, "scribe", "briefing")) return;
  const taskCall = scribeTaskCall(
    runtime.coordinationDir,
    chain,
    attempt.fromTerm,
    record,
    states,
    attempt.form,
    ctx.cwd,
  );
  try {
    sendFollowUp(
      runtime,
      `Succession is briefing (chain "${chain}"). Issue exactly this task call once:\n\n` +
        `task ${JSON.stringify(taskCall)}\n\n` +
        `The scribe writes only the brief at ${briefPath(runtime.coordinationDir, chain, attempt.fromTerm)}. ` +
        "Wait for the brief before the launch step.",
    );
  } catch (error) {
    failSuccessionAttempt(
      ctx,
      runtime,
      chain,
      `succession briefing follow-up could not be sent: ${errorMessage(error)}`,
      states,
    );
  }
}

/**
 * Preparing → briefing. The next poll tick enters the briefing phase: it
 * writes the snapshots and sends the single scribe follow-up (advanceBriefing).
 */
function moveToBriefing(coordinationDir: string, chain: string, now: number): void {
  mutateSuccessionRecord<void>(coordinationDir, chain, (record) => {
    const attempt = record.succession;
    if (!attempt || attempt.state !== "preparing") return { result: undefined };
    return {
      result: undefined,
      record: { ...record, succession: { ...attempt, state: "briefing", briefingAt: now } },
    };
  });
}

/**
 * `launchModel` over the session branch. An unreadable branch must not block a
 * succession. The guard covers `getBranch()` throwing or returning a non-array,
 * and `launchModel` throwing on a malformed entry: the launch then uses the
 * current model and writes one diagnostic. Its reason is the thrown error's
 * message, or a fixed text for a thrown value with no string form. No branch
 * entry is serialized into it, but what a host error message contains is not
 * checked.
 */
function successorLaunchModel(
  ctx: ExtensionContext,
  current: { provider: string; id: string },
): { provider: string; id: string } {
  try {
    const branch = ctx.sessionManager.getBranch();
    if (!Array.isArray(branch)) throw new Error("getBranch() returned a non-array");
    return launchModel(current, branch);
  } catch (error) {
    let reason: string;
    try {
      reason = String(errorMessage(error)).replace(/[\r\n]+/g, " ");
    } catch {
      reason = "the thrown value has no string form";
    }
    console.error(
      `[omp-automative-subagents] succession launch could not read the session branch (${reason}); launching on the current model`,
    );
    return current;
  }
}

/**
 * Briefing → launching: check the launch preconditions, issue the token and
 * open the fresh supervisor's tmux pane. The order is load-bearing: no token is
 * issued unless tmux and a model exist, and the token, `launchedAt` and the
 * owed commits are written in one mutation before `exec`, so no later tick can
 * launch twice. A refused or failed `split-window` takes the shared failure
 * path exactly once.
 */
function launchSuccessor(
  ctx: ExtensionContext,
  runtime: Runtime,
  chain: string,
  attempt: SuccessionAttempt,
  states: ImplementationState[],
): void {
  const pane = process.env.TMUX_PANE;
  if (!process.env.TMUX || !pane) {
    const missing = process.env.TMUX ? "$TMUX_PANE" : "$TMUX";
    failSuccessionAttempt(
      ctx,
      runtime,
      chain,
      `succession launch requires ${missing}; succession always fails without tmux`,
      states,
    );
    return;
  }
  const model = ctx.models.current();
  if (!model) {
    failSuccessionAttempt(
      ctx,
      runtime,
      chain,
      "succession launch requires a current model, but ctx.models.current() returned none",
      states,
    );
    return;
  }
  const successorModel = successorLaunchModel(ctx, model);
  const issued = issueSuccessionToken({
    coordinationDir: runtime.coordinationDir,
    chain,
    supervisor: {
      sessionId: ctx.sessionManager.getSessionId(),
      sessionFile: ctx.sessionManager.getSessionFile() ?? null,
    },
    launchedAt: runtime.now(),
  });
  const expected = successionAttemptIdentity(issued.record.succession!);
  const buildArgs = (thinking: string | undefined) =>
    splitWindowArgs({
      pane,
      cwd: ctx.cwd,
      env: process.env,
      model: successorModel,
      thinking,
      extensions: cliExtensionPaths(process.argv, ctx.cwd),
      firstPrompt: firstPrompt({
        briefPath: briefPath(runtime.coordinationDir, chain, attempt.fromTerm),
        token: issued.token,
        form: attempt.form,
      }),
    });
  const thinking = runtime.getThinkingLevel();
  // `persistent` only exists in omp 19.6+; ask the `omp` the pane will run.
  // Every other level launches in this tick.
  const launched =
    thinking === "persistent"
      ? runtime
          .exec("omp", ["--version"])
          .then((version) => (version.code === 0 ? version.stdout : undefined), () => undefined)
          .then((versionOutput) => runtime.exec("tmux", buildArgs(launchThinking(thinking, versionOutput))))
      : runtime.exec("tmux", buildArgs(thinking));
  void launched
    .then((result) => {
      if (result.code !== 0) {
        failSuccessionAttempt(
          ctx,
          runtime,
          chain,
          `tmux split-window exited ${result.code}; no fresh supervisor pane was opened`,
          states,
          expected,
        );
        return;
      }
      const paneId = result.stdout.trim().split(/\s+/)[0];
      if (!paneId) return;
      try {
        const outcome = recordSuccessionLaunchedPane({
          coordinationDir: runtime.coordinationDir,
          chain,
          expected,
          pane: paneId,
        });
        if (outcome === "failed" || outcome === "replaced") {
          killLaunchedPaneOnce(runtime, chain, paneId);
        }
      } catch (error) {
        console.error(
          `[omp-automative-subagents] succession launched pane ${paneId} not recorded: ${errorMessage(error)}`,
        );
      }
    })
    .catch((error: unknown) => {
      // The rejection may quote the argv, which carries the token; the token is
      // a credential that must never reach the failure record, a notice or a log.
      const message = errorMessage(error).split(issued.token).join("<redacted token>");
      failSuccessionAttempt(ctx, runtime, chain, `tmux split-window failed: ${message}`, states, expected);
    });
}

/**
 * Briefing: after the scribe's task call was observed, a present brief must
 * carry exactly the required sections of the attempt's form — the five managed
 * sections or the eleven Checkpoint sections (→ launching) — or the attempt
 * fails naming the problem. A missing brief past the 600 s deadline takes the
 * failure path, and so does an attempt that never observed a scribe task call
 * within 600 s of entering briefing (D28).
 */
function advanceBriefing(
  ctx: ExtensionContext,
  runtime: Runtime,
  chain: string,
  states: ImplementationState[],
): void {
  let attempt = readSuccessionRecord(runtime.coordinationDir, chain)?.succession;
  if (!attempt || attempt.state !== "briefing") return;
  if (!attempt.steps.includes("scribe")) {
    enterBriefing(ctx, runtime, chain, states);
    attempt = readSuccessionRecord(runtime.coordinationDir, chain)?.succession;
    if (!attempt || attempt.state !== "briefing") return;
  }
  const issuedAt = attempt.scribe?.taskIssuedAt ?? null;
  if (issuedAt === null) {
    if (
      attempt.briefingAt !== null &&
      runtime.now() - attempt.briefingAt >= SUCCESSION_SCRIBE_TIMEOUT_MS
    ) {
      failSuccessionAttempt(
        ctx,
        runtime,
        chain,
        `succession scribe timeout: no scribe task call was observed within ` +
          `${Math.round(SUCCESSION_SCRIBE_TIMEOUT_MS / 1000)} s of entering briefing`,
        states,
      );
    }
    return;
  }

  const path = briefPath(runtime.coordinationDir, chain, attempt.fromTerm);
  if (existsSync(path)) {
    const check = checkBrief(readFileSync(path, "utf8"), attempt.form);
    if (check.ok) {
      launchSuccessor(ctx, runtime, chain, attempt, states);
      return;
    }
    const problem =
      check.missing.length > 0
        ? `missing required section(s): ${check.missing.join(", ")}`
        : `unexpected heading(s): ${(check.unexpected ?? []).join(", ")}`;
    failSuccessionAttempt(
      ctx,
      runtime,
      chain,
      `succession brief at ${path} is invalid: ${problem}`,
      states,
    );
    return;
  }
  if (scribeTimedOut(runtime.now(), issuedAt)) {
    failSuccessionAttempt(
      ctx,
      runtime,
      chain,
      `succession scribe timeout: no brief at ${path} within ${SUCCESSION_SCRIBE_TIMEOUT_MS / 1000} s of the task call`,
      states,
    );
  }
}

/**
 * Armed → preparing at the quiet point, then the prepare follow-up. A chain
 * with no running owner transfers identity only and goes straight to briefing.
 */
function beginPreparing(
  runtime: Runtime,
  chain: string,
  states: ImplementationState[],
): void {
  const targets = states.filter(hasLiveOwner);
  const identityOnly = states
    .filter((state) => !hasLiveOwner(state))
    .map((state) => state.implementationId);
  const preparedAt = runtime.now();
  const transitioned = mutateSuccessionRecord<boolean>(runtime.coordinationDir, chain, (record) => {
    const attempt = record.succession;
    if (!attempt || attempt.state !== "armed") return { result: false };
    return {
      result: true,
      record: {
        ...record,
        succession: {
          ...attempt,
          state: "preparing",
          preparedAt,
          handovers: [],
          identityOnly,
          failure: null,
          steps: [],
        },
      },
    };
  });
  if (!transitioned) return;

  if (targets.length === 0) {
    moveToBriefing(runtime.coordinationDir, chain, runtime.now());
    return;
  }
  if (!markStep(runtime.coordinationDir, chain, "prepare", "preparing")) return;
  sendFollowUp(
    runtime,
    `Succession is preparing (chain "${chain}"). Run each prepare call once, then wait for the next step:\n\n` +
      targets.map((state) => prepareCommand(state.implementationId)).join("\n") +
      "\n\nWhile succession prepares, establish, mandate, record, stop, restart, recover and commit are frozen. " +
      "Succession never stops an owner.",
  );
}

/** Record the prepared handovers once every target shows one. */
function recordHandovers(
  coordinationDir: string,
  chain: string,
  attempt: SuccessionAttempt,
  targets: ImplementationState[],
): SuccessionAttempt | null {
  if (attempt.handovers.length > 0) return attempt;
  const recorded = mutateSuccessionRecord<boolean>(coordinationDir, chain, (record) => {
    const current = record.succession;
    if (!current || current.state !== "preparing" || current.handovers.length > 0) {
      return { result: false };
    }
    return {
      result: true,
      record: {
        ...record,
        succession: {
          ...current,
          handovers: targets.map((state) => ({
            implementationId: state.implementationId,
            handoverId: state.handover!.id,
            owner: ownerAgentTarget(state.owner!),
          })),
        },
      },
    };
  });
  if (!recorded) return null;
  return readSuccessionRecord(coordinationDir, chain)?.succession ?? null;
}

function checkpointFollowUp(chain: string, attempt: SuccessionAttempt, states: ImplementationState[]): string {
  const byId = new Map(states.map((state) => [state.implementationId, state]));
  const writes = attempt.handovers.map((entry) => {
    const state = byId.get(entry.implementationId);
    const handover = state?.handover;
    if (!handover || handover.id !== entry.handoverId) {
      throw new Error(`handover ${entry.handoverId} is no longer the prepared handover of "${entry.implementationId}"`);
    }
    return `write ${entry.owner}\n${checkpointRequest(handover, state?.owner?.agent ?? null)}`;
  });
  return (
    `Succession is preparing (chain "${chain}"). Send each checkpoint request once with the exact write:\n\n` +
    writes.join("\n\n") +
    "\n\nThen wait for every owner's subagent_ready acknowledgement."
  );
}

function readyTimeoutReason(): string {
  return (
    `ready acknowledgement timeout: not every prepared owner acknowledged within ` +
    `${Math.round(SUCCESSION_READY_TIMEOUT_MS / 1000)} s of preparing`
  );
}

/** Preparing → briefing once every handover this attempt prepared has its ack. */
function advancePreparing(
  ctx: ExtensionContext,
  runtime: Runtime,
  chain: string,
  attempt: SuccessionAttempt,
  states: ImplementationState[],
): void {
  const targets = states.filter((state) => !attempt.identityOnly.includes(state.implementationId));
  if (targets.length === 0) {
    moveToBriefing(runtime.coordinationDir, chain, runtime.now());
    return;
  }
  const byId = new Map(states.map((state) => [state.implementationId, state]));
  for (const entry of attempt.handovers) {
    const handover = byId.get(entry.implementationId)?.handover;
    if (!handover || handover.id !== entry.handoverId || handover.phase !== "prepared") {
      const detail = !handover
        ? "is missing"
        : handover.id !== entry.handoverId
          ? `was replaced by "${handover.id}" (${handover.phase})`
          : `is ${handover.phase}`;
      failSuccessionAttempt(
        ctx,
        runtime,
        chain,
        `handover "${entry.handoverId}" for "${entry.implementationId}" ${detail} while preparing`,
        states,
      );
      return;
    }
  }
  const timedOut =
    attempt.preparedAt !== null && runtime.now() - attempt.preparedAt >= SUCCESSION_READY_TIMEOUT_MS;
  if (!targets.every((state) => state.handover?.phase === "prepared")) {
    if (timedOut) failSuccessionAttempt(ctx, runtime, chain, readyTimeoutReason(), states);
    return;
  }

  const withHandovers = recordHandovers(runtime.coordinationDir, chain, attempt, targets);
  if (!withHandovers) {
    if (timedOut) failSuccessionAttempt(ctx, runtime, chain, readyTimeoutReason(), states);
    return;
  }

  const ackFor = (entry: SuccessionAttempt["handovers"][number]) => {
    const handover = byId.get(entry.implementationId)?.handover;
    return handover?.id === entry.handoverId ? handover.readyAck : null;
  };
  // The deadline falls on the acknowledgement, not on the tick that observes it:
  // an ack that landed within 600 s reaches briefing even when this poll runs
  // after the deadline. Only a missing ack after the deadline, or an ack whose
  // own timestamp is past it, fails the attempt.
  if (withHandovers.preparedAt !== null) {
    const deadline = withHandovers.preparedAt + SUCCESSION_READY_TIMEOUT_MS;
    const lateAck = withHandovers.handovers.some((entry) => {
      const ack = ackFor(entry);
      return ack != null && ack.acknowledgedAt > deadline;
    });
    const missingAck = withHandovers.handovers.some((entry) => ackFor(entry) == null);
    if (lateAck || (missingAck && runtime.now() >= deadline)) {
      failSuccessionAttempt(ctx, runtime, chain, readyTimeoutReason(), states);
      return;
    }
  }

  const allAcked = withHandovers.handovers.every((entry) => ackFor(entry) != null);
  if (allAcked) {
    moveToBriefing(runtime.coordinationDir, chain, runtime.now());
    return;
  }

  if (!withHandovers.steps.includes("checkpoint")) {
    let content: string;
    try {
      content = checkpointFollowUp(chain, withHandovers, states);
    } catch (error) {
      console.error(`[omp-automative-subagents] succession checkpoint step failed: ${errorMessage(error)}`);
      return;
    }
    if (markStep(runtime.coordinationDir, chain, "checkpoint", "preparing")) sendFollowUp(runtime, content);
  }
}

/**
 * Failure path shared with later succession tickets. The record write comes
 * first, pinned to the attempt this call decided to fail (D29): a claim or a
 * re-armed attempt that wins the race keeps its state and no handover is
 * touched. Only after that write wins does it cancel every prepared handover the
 * recorded attempt owns through the existing core cancel path. It tells the
 * supervisor to resume the restored owners and emits exactly one error notice.
 * The old supervisor keeps authority; nothing re-arms itself.
 *
 * Returns true only when this call wrote `failed`.
 */
export function failSuccessionAttempt(
  ctx: ExtensionContext,
  runtime: Runtime,
  chain: string,
  reason: string,
  states?: readonly ImplementationState[],
  expected?: SuccessionAttemptIdentity,
): boolean {
  const before = readSuccessionRecord(runtime.coordinationDir, chain)?.succession;
  if (!before || before.state === "failed" || before.state === "claimed" || before.state === "closed") {
    return false;
  }

  let failed: SuccessionRecord;
  try {
    failed = failSuccession({
      coordinationDir: runtime.coordinationDir,
      chain,
      reason,
      expected: expected ?? successionAttemptIdentity(before),
    });
  } catch (error) {
    if (error instanceof CoordinationError && error.code === "conflict") {
      console.error(
        `[omp-automative-subagents] succession failure not recorded for an older attempt: ${errorMessage(error)}`,
      );
      return false;
    }
    console.error(`[omp-automative-subagents] succession failure record not written: ${errorMessage(error)}`);
    ctx.ui.notify(
      `Succession failure for chain "${chain}" could not be recorded: ${errorMessage(error)}. ` +
        "Check the succession record before arming again.",
      "error",
    );
    return false;
  }
  const attempt = failed.succession!;

  let scannedStates: readonly ImplementationState[] = states ?? [];
  let scanFailure: string | null = null;
  if (!states) {
    try {
      scannedStates = [...supervisedImplementations(ctx, runtime.coordinationDir, "succession failure")];
    } catch (error) {
      scanFailure = errorMessage(error);
      console.error(`[omp-automative-subagents] succession failure scan failed: ${scanFailure}`);
    }
  }

  const resume: ResumeInstruction[] = [];
  const cancelFailures: string[] = [];
  for (const state of scannedStates) {
    const handover = state.handover;
    if (!handover || handover.phase !== "prepared") continue;
    // With a recorded list, cancel exactly those handovers. Without one (a crash
    // after the prepare step but before its evidence), cancel only handovers
    // requested at or after this attempt entered preparing.
    const belongs =
      attempt.handovers.length > 0
        ? attempt.handovers.some(
            (entry) => entry.implementationId === state.implementationId && entry.handoverId === handover.id,
          )
        : attempt.preparedAt !== null && handover.requestedAt >= attempt.preparedAt;
    if (!belongs) continue;
    try {
      const outcome = performCancel({ handover_id: handover.id }, ctx, state);
      if (outcome.instruction) resume.push(outcome.instruction);
    } catch (error) {
      const failure = `${state.implementationId} (${handover.id}): ${errorMessage(error)}`;
      cancelFailures.push(failure);
      console.error(`[omp-automative-subagents] succession could not cancel handover ${handover.id}: ${errorMessage(error)}`);
    }
  }

  if (resume.length > 0) {
    sendFollowUp(
      runtime,
      `Succession failed (chain "${chain}"): ${reason}. This supervisor keeps authority. ` +
        "Send each resume message once:\n\n" +
        resume.map((instruction) => `write ${instruction.path}\n${instruction.content}`).join("\n\n"),
    );
  }
  const cancellation =
    scanFailure !== null
      ? `Cancellation could not be confirmed because the registry scan failed (${scanFailure}); inspect those handovers`
      : cancelFailures.length === 0
        ? "Every prepared handover was cancelled"
        : `Cancellation failed for ${cancelFailures.join("; ")}; inspect those handovers`;
  ctx.ui.notify(
    `Succession failed (chain "${chain}"): ${reason}. ${cancellation}. This supervisor keeps authority ` +
      "and no retry starts automatically. Re-arm with /succession when ready.",
    "error",
  );
  return true;
}

/** A launching attempt whose claim deadline passed fails and revokes its token (D9). */
function expireLaunch(
  ctx: ExtensionContext,
  runtime: Runtime,
  chain: string,
  attempt: SuccessionAttempt,
  states: ImplementationState[],
): void {
  if (attempt.launchedAt === null) return;
  if (runtime.now() - attempt.launchedAt < SUCCESSION_CLAIM_TIMEOUT_MS) return;
  const failed = failSuccessionAttempt(
    ctx,
    runtime,
    chain,
    `claim timeout: no claim within ${Math.round(SUCCESSION_CLAIM_TIMEOUT_MS / 1000)} s of split-window`,
    states,
    successionAttemptIdentity(attempt),
  );
  if (failed) killLaunchedPaneOnce(runtime, chain, attempt.pane);
}

/**
 * Best-effort kill of a pane opened by a launch that no live attempt owns; at
 * most once per pane (D30, D32). The caller decides ownership from the launch
 * outcome; the marker is written on the current attempt so a reload or a later
 * callback never kills the same pane twice.
 */
function killLaunchedPaneOnce(runtime: Runtime, chain: string, pane: string | null): void {
  if (pane === null) return;
  const marker = `kill-launched-pane:${pane}`;
  const marked = mutateSuccessionRecord<boolean>(runtime.coordinationDir, chain, (record) => {
    const attempt = record.succession;
    if (!attempt) return { result: false };
    if (attempt.steps.includes(marker)) return { result: false };
    return {
      result: true,
      record: { ...record, succession: { ...attempt, steps: [...attempt.steps, marker] } },
    };
  });
  if (!marked) return;
  void runtime
    .exec("tmux", ["kill-pane", "-t", pane])
    .then((result) => {
      if (result.code !== 0) {
        console.error(
          `[omp-automative-subagents] succession could not kill failed launch pane ${pane}: ` +
            `tmux kill-pane exited ${result.code}`,
        );
      }
    })
    .catch((error: unknown) => {
      console.error(
        `[omp-automative-subagents] succession could not kill failed launch pane ${pane}: ${errorMessage(error)}`,
      );
    });
}

/**
 * After the claim, the old session kills its own pane. The durable `kill-pane`
 * step marker is written before the exec, so a reload or a later tick never
 * kills twice; a pane that is already gone only logs.
 */
function killPaneOnce(runtime: Runtime, chain: string, attempt: SuccessionAttempt): void {
  if (attempt.state !== "claimed" && attempt.state !== "closed") return;
  const ownPane = process.env.TMUX_PANE;
  if (!ownPane) return;
  if (attempt.steps.includes("kill-pane")) return;
  const marked = mutateSuccessionRecord<boolean>(runtime.coordinationDir, chain, (record) => {
    const current = record.succession;
    if (
      !current ||
      (current.state !== "claimed" && current.state !== "closed") ||
      current.steps.includes("kill-pane")
    ) {
      return { result: false };
    }
    return {
      result: true,
      record: { ...record, succession: { ...current, steps: [...current.steps, "kill-pane"] } },
    };
  });
  if (!marked) return;
  void runtime
    .exec("tmux", ["kill-pane", "-t", ownPane])
    .then((result) => {
      if (result.code !== 0) {
        console.error(
          `[omp-automative-subagents] succession could not kill pane ${ownPane}: tmux kill-pane exited ${result.code}`,
        );
      }
    })
    .catch((error: unknown) => {
      console.error(`[omp-automative-subagents] succession could not kill pane ${ownPane}: ${errorMessage(error)}`);
    });
}

/**
 * Settle every owed commit whose registry shows it can no longer be issued
 * (D32). Each owed implementation's registry is read directly: a committed,
 * adopted or cancelled handover, a mismatched id, or a deleted registry
 * directory settles the entry; an unreadable registry keeps it owed. Each
 * settlement is one locked record write; the last one closes a claimed attempt.
 */
function settleStaleOwed(runtime: Runtime, chain: string, attempt: SuccessionAttempt): void {
  for (const entry of attempt.owed) {
    if (successionOwedOutcome(runtime.coordinationDir, entry) !== "settled") continue;
    settleOwedHandover({
      coordinationDir: runtime.coordinationDir,
      chain,
      implementationId: entry.implementationId,
      handoverId: entry.handoverId,
      action: "settle",
    });
  }
}

/**
 * Supervisor poll tick, on the tick's single registry scan: reads the attempt
 * after the arming check, then runs one quiet-point evaluation that feeds both
 * the step driver and the armed waiting notice. The quiet point's unspawned
 * reservation ids are read from that same scan; this never re-lists the
 * registries.
 *
 * A superseded old session has no current chain, so the lookup falls back to
 * its history: while the attempt is `claimed` or `closed` it kills its pane,
 * and does nothing else. The current term expires a `launching` attempt past
 * the claim deadline before any step runs.
 */
export const checkSuccession: SupervisorScanCheck = ({ ctx, runtime, key }, states) => {
  if (ctx.agent.kind !== "main") return;
  const sessionId = ctx.sessionManager.getSessionId();
  let chain = findChainForSession(runtime.coordinationDir, sessionId);
  let superseded = false;
  if (!chain) {
    chain = findChainForSupersededSession(runtime.coordinationDir, sessionId);
    if (!chain) return;
    superseded = true;
  }
  const record = readSuccessionRecord(runtime.coordinationDir, chain);
  const attempt = record?.succession;
  if (!attempt) return;
  if (superseded) {
    killPaneOnce(runtime, chain, attempt);
    return;
  }
  if (attempt.owed.length > 0) settleStaleOwed(runtime, chain, attempt);
  if (attempt.state === "launching") {
    expireLaunch(ctx, runtime, chain, attempt, states);
    return;
  }
  if (
    attempt.state !== "armed" &&
    attempt.state !== "preparing" &&
    attempt.state !== "briefing"
  ) {
    return;
  }

  if (attempt.state === "briefing") {
    advanceBriefing(ctx, runtime, chain, states);
    return;
  }

  if (attempt.state === "armed") {
    const point = evaluateQuietPoint({
      turnEnded: successionTurnEnded(ctx),
      states,
      unspawnedReservationIds: openUnspawnedReservationIds(states, runtime.coordinationDir),
    });
    if (!point.quiet) {
      if (abortAtDrainDeadline(ctx, runtime, chain, attempt, point.reasons)) return;
      notifySuccessionWaiting(ctx, runtime, key, chain, attempt, point.reasons);
      sendWaitingFollowUps(runtime, chain, attempt, point.reasons);
      return;
    }
    beginPreparing(runtime, chain, states);
    return;
  }
  advancePreparing(ctx, runtime, chain, attempt, states);
};
