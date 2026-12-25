import { CoordinationError, mutateImplementation } from "../../core/coordination.ts";
import {
  appendVerificationRecord,
  captureCandidate,
  computePatchId,
  inspectCandidateSnapshot,
  persistCandidateSnapshot,
  projectVerification,
  VerificationArtifactError,
  VerificationInputError,
  type CandidateSnapshotRef,
  type ReviewKind,
  type ReviewResult,
  type VerificationClassification,
  type VerificationKind,
  type VerificationRecordInput,
  type VerificationResult,
  type VerificationTotals,
} from "../../core/verification.ts";
import type { ActionHandler } from "./index.ts";
import { coordinationErrorResult, verificationStatusText } from "./continuation.ts";
import { assertSupervisorCaller, readAddressedImplementation } from "./mandate.ts";

/** Optional tool string; core validates bounds and content. */
function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new VerificationInputError(`${field} must be a string.`);
  return value;
}

/**
 * Supervisor-only, candidate-bound verification evidence (pi `index.ts`
 * 7426–7596). A registry-only mutation: it never authorizes dispatch.
 */
export const record: ActionHandler = async (params, ctx, runtime) => {
  try {
    const state = readAddressedImplementation(params, runtime.coordinationDir);
    assertSupervisorCaller(ctx, state);
    const coordinationDir = runtime.coordinationDir;
    const implementationId = state.implementationId;
    // Core's assertClassification rejects unknown enum values.
    const kind = (params.kind ?? "check") as VerificationKind;
    const classificationParam = params.classification as VerificationClassification | undefined;
    const resultParam = params.result as VerificationResult | undefined;
    const reviewKind = params.review_kind as ReviewKind | undefined;
    const reviewResult = params.review_result as ReviewResult | undefined;
    const checkCommand = optionalString(params.check_command, "check_command");
    const base = optionalString(params.base, "base");
    if (base !== undefined && kind !== "check" && kind !== "review") {
      throw new VerificationInputError("base applies only to check and review records.");
    }

    // Acceptance and completion records are their own kinds: they never borrow
    // check or review fields and always record result=passed. Supplying them is rejected.
    if (kind === "acceptance" || kind === "completion") {
      const fixed = kind === "acceptance" ? "supervisor-acceptance" : "owner-completion";
      if (classificationParam !== undefined) {
        throw new VerificationInputError(
          `classification is not accepted for kind=${kind}; a ${kind} record is always classification ${fixed}.`,
        );
      }
      if (resultParam !== undefined) {
        throw new VerificationInputError(
          `result is not accepted for kind=${kind}; a ${kind} record is always result=passed.`,
        );
      }
      if (checkCommand !== undefined) throw new VerificationInputError(`check_command is not valid for kind=${kind}.`);
      if (reviewKind !== undefined || reviewResult !== undefined) {
        throw new VerificationInputError(`review_kind/review_result are not valid for kind=${kind}.`);
      }
    }
    // A completion record cites one owner generation's Complete report, so the
    // generation must be one this implementation has actually had.
    const ownerGeneration = params.owner_generation as number | undefined;
    if (kind === "completion" && Number.isInteger(ownerGeneration)) {
      const known = [state.owner, ...state.previousOwners].some((owner) => owner?.generation === ownerGeneration);
      if (!known) {
        throw new VerificationInputError(
          `owner_generation ${ownerGeneration} is not an owner generation of implementation "${implementationId}".`,
        );
      }
    }
    // A review's classification follows its review_result; a check must state
    // its classification because a test total cannot imply one.
    const classification: VerificationClassification | undefined =
      kind === "claim"
        ? "unverified-claim"
        : kind === "acceptance"
          ? "supervisor-acceptance"
          : kind === "completion"
            ? "owner-completion"
          : kind === "review"
            ? reviewResult === "defect"
              ? "behavioral-red"
              : "behavioral-pass"
            : classificationParam;
    if (!classification) {
      throw new VerificationInputError("classification is required for check records; it is never inferred from test totals.");
    }
    const result: VerificationResult | undefined =
      resultParam ??
      (kind === "acceptance" || kind === "completion"
        ? "passed"
        : reviewResult === "defect"
          ? "failed"
          : reviewResult === "pass"
            ? "passed"
            : undefined);
    if (!result) {
      throw new VerificationInputError("result is required for check records (or review_result for reviews).");
    }

    const worktree = optionalString(params.worktree, "worktree")?.trim() || ctx.cwd;
    const capture = captureCandidate({ worktree });
    const candidate = capture.snapshot;
    if (!candidate.exact || candidate.identity == null || !capture.manifest) {
      throw new CoordinationError(
        "conflict",
        `The candidate worktree could not be captured exactly (${candidate.state}): ${candidate.error ?? "unknown reason"}. ` +
          `No record was written; an unavailable, unsupported, sensitive-path, or inexact snapshot cannot be certified.`,
        { hint: "Resolve the worktree state (commit-or-dirty git worktree, no sensitive tracked/dirty paths) and retry." },
      );
    }
    // Pre-pinned identity: a check/review/acceptance/completion names the exact candidate
    // observed before it ran, so an old suite can never re-bind to a newer one.
    if (kind !== "claim") {
      const pinned = optionalString(params.candidate_identity, "candidate_identity")?.trim();
      if (!pinned) {
        throw new VerificationInputError(
          "candidate_identity is required for check/review/acceptance/completion records: run status with the worktree first, then " +
            "record the exact candidate identity the evidence was produced against.",
        );
      }
      if (pinned !== candidate.identity) {
        throw new CoordinationError(
          "conflict",
          `The candidate changed since it was pinned (pinned ${pinned}, current ${candidate.identity}). ` +
            `No record was written; re-run the check/review or re-record the acceptance against the current candidate and pin that identity.`,
        );
      }
    }
    let patchId: string | null = null;
    if (base !== undefined) {
      const computed = computePatchId(worktree, base);
      if (!computed.ok) throw new VerificationInputError(computed.error);
      patchId = candidate.dirty ? null : computed.patchId;
    }
    let snapshot: CandidateSnapshotRef;
    try {
      snapshot = persistCandidateSnapshot({ capture, coordinationDir, implementationId, now: runtime.now });
    } catch (error) {
      if (error instanceof VerificationArtifactError) throw new CoordinationError("conflict", error.message);
      throw error;
    }
    const input: VerificationRecordInput = {
      kind,
      contract: {
        ref: optionalString(params.contract_ref, "contract_ref") ?? "",
        revision: optionalString(params.contract_revision, "contract_revision") ?? null,
      },
      candidate,
      snapshot,
      checkCommand: checkCommand ?? null,
      classification,
      result,
      behavioralClaim: optionalString(params.behavioral_claim, "behavioral_claim") ?? "",
      evidenceRef: optionalString(params.evidence_ref, "evidence_ref") ?? "",
      reviewKind: reviewKind ?? null,
      reviewResult: reviewResult ?? null,
      // Core's assertTotals validates every field.
      totals: (params.totals as VerificationTotals | undefined) ?? null,
      base: base ?? null,
      patchId,
      ownerGeneration: ownerGeneration ?? null,
    };
    const ledgerState = mutateImplementation(
      coordinationDir,
      implementationId,
      (current) => {
        if (!current) {
          throw new CoordinationError("not-found", `No managed implementation "${implementationId}" exists in ${coordinationDir}.`);
        }
        current.verification = appendVerificationRecord(current.verification, input, {
          now: runtime.now,
          sessionId: ctx.sessionManager.getSessionId(),
        });
        return current;
      },
      { requireExisting: true },
    );
    const verification = projectVerification(ledgerState.verification, {
      currentCandidate: candidate,
      validateSnapshot: (entry) => {
        if (!entry.snapshot) return { ok: false, reason: "no durable snapshot reference was recorded" };
        const inspected = inspectCandidateSnapshot({
          coordinationDir,
          implementationId,
          candidateIdentity: entry.snapshot.identity,
        });
        return inspected.ok ? { ok: true } : { ok: false, reason: inspected.reason };
      },
    });
    const records = ledgerState.verification!.records;
    const recorded = records[records.length - 1];
    return {
      content: [
        {
          type: "text",
          text:
            `Recorded ${recorded.kind} ${recorded.id} against candidate ${recorded.candidate.identity} ` +
            `(${recorded.candidate.state}${recorded.candidate.dirty ? ", dirty" : ""}) for ${recorded.contract.ref}. ` +
            `Result ${recorded.result}; classification ${recorded.classification}. ` +
            (recorded.kind === "acceptance"
              ? "This records the supervisor's acceptance claim for that exact candidate; the milestones view reports " +
                "acceptance as established only while checks, Standards and Spec reviews stay applicable and passing and " +
                "nothing is blocking.\n"
              : recorded.kind === "completion"
                ? `This records generation ${recorded.ownerGeneration}'s Complete report for that exact candidate; with no ` +
                  "live owner, acceptance requires it.\n"
                : "This records evidence only; it does not establish acceptance.\n") +
            verificationStatusText(verification),
        },
      ],
      details: { status: "recorded", record: recorded, verification },
    };
  } catch (error) {
    if (error instanceof VerificationInputError) {
      return coordinationErrorResult(new CoordinationError("invalid", error.message));
    }
    return coordinationErrorResult(error);
  }
};
