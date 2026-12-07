/**
 * `subagent_claim_succession({token})`: a fresh main session presents the
 * single-use succession token from its first prompt and becomes the supervisor
 * of the token's chain.
 *
 * A thin adapter over core `claimSuccession`, which verifies the token under the
 * chain's record lock and writes the new session id, file, term and `claimed`
 * attempt in one mutation. The tool reaches every child, so the caller kind is
 * checked before any core call: a subagent never reaches the record. The token
 * is a credential: no result text, details, or error message echoes it.
 */
import { CoordinationError } from "../../core/coordination.ts";
import { claimSuccession } from "../../core/succession.ts";
import { coordinationErrorResult } from "../actions/continuation.ts";
import type { Runtime } from "../extension.ts";
import type { ExtensionContext, ToolResult } from "../host.ts";
import { briefPath } from "../succession-brief.ts";

export const claimSuccessionTool = async (
  params: Record<string, unknown>,
  ctx: ExtensionContext,
  runtime: Runtime,
): Promise<ToolResult> => {
  try {
    if (ctx.agent.kind !== "main") {
      throw new CoordinationError(
        "forbidden",
        "subagent_claim_succession is for a fresh main session only; a subagent cannot become supervisor.",
        { recoverable: false },
      );
    }
    const token = typeof params.token === "string" ? params.token.trim() : "";
    if (!token) {
      throw new CoordinationError(
        "invalid",
        "subagent_claim_succession requires the succession `token` from your first prompt.",
        { recoverable: false },
      );
    }
    const claimed = claimSuccession({
      coordinationDir: runtime.coordinationDir,
      token,
      claimant: {
        sessionId: ctx.sessionManager.getSessionId(),
        sessionFile: ctx.sessionManager.getSessionFile() ?? null,
      },
    });
    const succession = claimed.succession;
    const brief = succession ? briefPath(runtime.coordinationDir, claimed.chain, succession.fromTerm) : null;
    const owed = succession?.owed ?? [];
    const owedText =
      owed.length === 0
        ? "No handover commit is owed."
        : `Commit owed: ${owed.map((entry) => `handover ${entry.handoverId} for "${entry.implementationId}"`).join(", ")}.`;
    return {
      content: [
        {
          type: "text",
          text:
            `Claimed supervisor succession for chain "${claimed.chain}": you are supervisor at term ` +
            `${claimed.current.term}. ` +
            (brief ? `Read the succession brief at ${brief} and reconcile it before dispatching further work. ` : "") +
            owedText,
        },
      ],
      details: { status: "claimed", chain: claimed.chain, term: claimed.current.term },
    };
  } catch (error) {
    return coordinationErrorResult(error);
  }
};
