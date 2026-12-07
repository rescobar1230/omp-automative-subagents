import { dirname, resolve } from "node:path";

import { markHandoverLaunchState } from "../../core/coordination.ts";
import {
  findChainForSession,
  mutateSuccessionRecord,
  type SuccessionScribe,
} from "../../core/succession.ts";
import { markEstablishmentSpawn } from "../actions/establish.ts";
import { supervisorArtifactsDir } from "../caller.ts";
import type { Runtime } from "../extension.ts";
import type { BeforeSubagentSpawnEvent, BlockResult, ExtensionContext } from "../host.ts";
import { findCommittedLaunch } from "../registry.ts";
import { block, errorMessage } from "../results.ts";
import { listBriefingRecords } from "../succession-brief.ts";
import type { HookHandler } from "./index.ts";

/** Refusal text shared by every refused succession-scribe spawn. */
function scribeSpawnRefusal(reason: string): BlockResult {
  return block(
    `The "succession-scribe" spawn is refused: ${reason} Only the outgoing supervisor's main session may ` +
      "spawn the scribe, once, while its attempt is briefing.",
  );
}

/**
 * The succession scribe's spawn guard (Spec #44 story 16), ordered before every
 * other spawn claim. The outgoing supervisor may spawn `succession-scribe`
 * once, while its chain is `briefing` and no scribe was claimed. The claim is
 * one locked write that records the task call time; a second spawn, a spawn in
 * any other state, and a spawn from another session are refused. Non-scribe
 * spawns are untouched.
 */
export const gateScribeSpawn: HookHandler<"before_subagent_spawn"> = (event, ctx, runtime) => {
  if (event.agent !== "succession-scribe") return undefined;
  if (ctx.agent.kind !== "main") {
    return scribeSpawnRefusal("only a main session can spawn it.");
  }
  const sessionId = ctx.sessionManager.getSessionId();
  let chain: string | null;
  try {
    chain = findChainForSession(runtime.coordinationDir, sessionId);
  } catch (error) {
    return scribeSpawnRefusal(`the succession record is unreadable (${errorMessage(error)}).`);
  }
  if (!chain) {
    try {
      if (listBriefingRecords(runtime.coordinationDir).length > 0) {
        return scribeSpawnRefusal("this session is not the briefing chain's current term.");
      }
    } catch (error) {
      return scribeSpawnRefusal(`the succession records are unreadable (${errorMessage(error)}).`);
    }
    return scribeSpawnRefusal("no succession attempt is briefing.");
  }

  try {
    const scribe: SuccessionScribe = { taskIssuedAt: runtime.now(), sessionFile: null, agentId: null };
    const outcome = mutateSuccessionRecord<"allowed" | "not-briefing" | "other-session" | "claimed">(
      runtime.coordinationDir,
      chain,
      (record) => {
        const attempt = record.succession;
        if (record.current.sessionId !== sessionId) return { result: "other-session" };
        if (!attempt || attempt.state !== "briefing") return { result: "not-briefing" };
        if (attempt.scribe) return { result: "claimed" };
        return {
          result: "allowed",
          record: { ...record, succession: { ...attempt, scribe } },
        };
      },
    );
    if (outcome === "allowed") return undefined;
    if (outcome === "claimed") return scribeSpawnRefusal("a scribe was already spawned for this attempt.");
    if (outcome === "other-session") {
      return scribeSpawnRefusal("this session does not head the chain.");
    }
    return scribeSpawnRefusal("the attempt is not briefing.");
  } catch (error) {
    return scribeSpawnRefusal(`the scribe claim could not be recorded (${errorMessage(error)}).`);
  }
};

/**
 * Bind the first `succession-scribe` child of the briefing supervisor: its
 * session file must live in that supervisor's artifacts directory, and one
 * locked write records the file and agent id. A second child stays unbound.
 */
export const bindScribeSession: HookHandler<"session_start"> = (_event, ctx, runtime) => {
  if (ctx.agent.kind !== "sub" || ctx.agent.name !== "succession-scribe") return;
  const sessionFile = ctx.sessionManager.getSessionFile();
  if (!sessionFile) return;
  try {
    for (const { chain, record } of listBriefingRecords(runtime.coordinationDir)) {
      const supervisorDir = supervisorArtifactsDir(record.current);
      if (!supervisorDir || resolve(supervisorDir) !== resolve(dirname(sessionFile))) continue;
      mutateSuccessionRecord<boolean>(runtime.coordinationDir, chain, (current) => {
        const attempt = current.succession;
        if (
          !attempt ||
          attempt.state !== "briefing" ||
          !attempt.scribe ||
          attempt.scribe.sessionFile !== null
        ) {
          return { result: false };
        }
        return {
          result: true,
          record: {
            ...current,
            succession: {
              ...attempt,
              scribe: { ...attempt.scribe, sessionFile, agentId: ctx.agent.id },
            },
          },
        };
      });
      return;
    }
  } catch (error) {
    console.error(`[omp-automative-subagents] succession scribe not bound: ${errorMessage(error)}`);
  }
};

/**
 * Supervisor-side spawn claim (plan §4.2 A, §5; brief items 10, 11). One
 * supervisor spawn is claimed by at most one managed purpose (decisions.md,
 * 2026-11-26 triage, item 4):
 * 1. A committed fresh-owner launch of the spawned agent claims it first. The
 *    first spawn crosses the send boundary: the launch is marked `sending`
 *    once, through core. Any later spawn of that agent while the launch is
 *    `sending`, `sent` or `uncertain` is blocked, so a launch whose outcome is
 *    unknown is never replayed. Core also refuses `sending` under a durable
 *    stop, which blocks a launch that has not crossed yet.
 * 2. Only a spawn no launch claimed or blocked may mark an establishment
 *    reservation as spawn-observed (A1's `markEstablishmentSpawn`).
 * Spawns of other agents, and sessions that supervise nothing, are untouched
 * (invariant 8).
 */
export const claimSupervisorSpawn: HookHandler<"before_subagent_spawn"> = (event, ctx, runtime) => {
  if (ctx.agent.kind !== "main") return;
  const launch = gateFreshOwnerLaunch(event, ctx, runtime);
  if (launch === "claimed") return;
  if (launch) return launch;
  markEstablishmentSpawn(event, ctx, runtime);
};

function gateFreshOwnerLaunch(
  event: BeforeSubagentSpawnEvent,
  ctx: ExtensionContext,
  runtime: Runtime,
): BlockResult | "claimed" | null {
  // An unreadable registry is skipped: it is not provably this supervisor's
  // launch, and it cannot be adopted either, so the spawn is not the one to gate.
  const found = findCommittedLaunch(ctx, runtime.coordinationDir, event.agent, "launch gate");
  if (!found) return null;
  const { handover, toOwner } = found;
  const implementationId = found.state.implementationId;
  const launch = toOwner.launchState;
  if (launch !== "pending") {
    return block(
      `The fresh owner launch of implementation "${implementationId}" (handover ${handover.id}, generation ` +
        `${toOwner.generation}) is already ${launch}; a second "${event.agent}" launch is refused. ` +
        "A launch whose outcome is unknown is never resent: wait for subagent_adopt, or reconcile with recover.",
    );
  }
  try {
    markHandoverLaunchState({
      coordinationDir: runtime.coordinationDir,
      implementationId,
      handoverId: handover.id,
      generation: toOwner.generation,
      state: "sending",
    });
  } catch (error) {
    return block(`Fresh owner launch of implementation "${implementationId}" refused: ${errorMessage(error)}`);
  }
  return "claimed";
}
