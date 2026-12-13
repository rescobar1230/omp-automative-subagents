/**
 * `/succession` (Spec #44 story 12): arm supervisor succession on demand.
 *
 * Main sessions only. The command ignores the context threshold and the
 * off switch, so a rehearsal or a re-arm after a failure works without changing
 * the environment. It still only arms: the quiet point and every later step
 * belong to later tickets. Refusals send one notice and write nothing.
 */
import type { Runtime } from "../extension.ts";
import type { ExtensionContext } from "../host.ts";
import { tryArmSuccession, type SuccessionArmOutcome } from "../hooks/succession-watch.ts";
import { errorMessage } from "../results.ts";

export const SUCCESSION_COMMAND = "succession";

export function runSuccessionCommand(ctx: ExtensionContext, runtime: Runtime): void {
  // A subagent has no user command surface; a focused view cannot arm.
  if (ctx.agent.kind !== "main") return;

  let outcome: SuccessionArmOutcome;
  try {
    outcome = tryArmSuccession(ctx, runtime, "command");
  } catch (error) {
    ctx.ui.notify(`Succession was not armed: ${errorMessage(error)}`, "warning");
    return;
  }

  switch (outcome.status) {
    case "armed":
      ctx.ui.notify(
        `Succession armed for supervisor chain ${outcome.chain}; waiting for the quiet point before any further step.`,
        "info",
      );
      return;
    case "no-implementations":
      ctx.ui.notify(
        "Succession was not armed: this session supervises no implementation. Establish or adopt one first, " +
          "or set OMP_SUCCESSION_PLAIN=1 to arm succession from a plain session.",
        "warning",
      );
      return;
    case "no-session-file":
      ctx.ui.notify(
        "Succession was not armed: this session has no persisted session file (it was started with --no-session), " +
          "so the succession scribe can neither read the transcript nor bind. Start omp with a persisted session, " +
          "then run /succession again.",
        "warning",
      );
      return;
    case "superseded":
      ctx.ui.notify(
        `Succession was not armed: this session was superseded by a claim on chain ${outcome.chain}. ` +
          "The fresh supervisor owns the chain now; this pane can close.",
        "warning",
      );
      return;
    case "in-progress":
      ctx.ui.notify(
        "Succession was not armed: a succession attempt is already in progress on this session's chain.",
        "warning",
      );
      return;
    case "scribe-missing":
      ctx.ui.notify(
        `Succession was not armed: the succession scribe definition is missing at ${outcome.path}. ` +
          "Install it in the agents directory, then run /succession again.",
        "error",
      );
      return;
    case "failed":
      ctx.ui.notify(`Succession was not armed: ${outcome.message}`, "warning");
      return;
    default:
      // not-main/off/below-threshold are impossible for the command path.
      return;
  }
}
