/**
 * JSON schemas for the extension's tools, ported from pi `index.ts` 7014–7240
 * at 747e11b. Differences from pi: no `coordination_dir` (the coordination dir
 * is the runtime's, invariant 1); `establish` and its `agent`/`task` are new
 * (§5); `subagent_ready` and `subagent_adopt` are declared here instead of in
 * their own registrations.
 *
 * `additionalProperties` stays `true`: the schema documents parameters for the
 * model; it is not the authority. Actions that must refuse extra keys
 * (`reconcile`, `restart`) do so themselves, as pi did.
 */
import { AWAIT_MILESTONES } from "../core/await.ts";
import { ACTIONS } from "./actions/index.ts";
import type { JsonSchema } from "./host.ts";

const string = (description: string): JsonSchema => ({ type: "string", description });
const number = (description: string): JsonSchema => ({ type: "number", description });
const strings = (description: string): JsonSchema => ({ type: "array", items: { type: "string" }, description });
const oneOf = (values: readonly string[], description: string): JsonSchema => ({
  type: "string",
  enum: [...values],
  description,
});

export const SUBAGENT_HANDOVER_PARAMETERS: JsonSchema = {
  type: "object",
  properties: {
    action: oneOf(
      ACTIONS,
      "The handover action to run; see the tool description's per-action lines for when to use each and what it returns.",
    ),
    implementation: string("Managed implementation identity (required for every action)."),
    agent: string("For action=establish: the agent definition the managed owner runs (for example mp-orchestrator)."),
    checkpoint_dir: string(
      "For action=establish: optional absolute directory holding this implementation's narrative checkpoints. " +
        "While fenced (stop, prepared handover, unreconciled mandate), the exact current owner may still write/edit " +
        "files inside it and message the supervisor.",
    ),
    defer_user_questions: {
      type: "boolean",
      description:
        "For action=establish: unattended run. While this implementation is not stopped, the supervisor's ask " +
        "tool is refused; questions go to the completion report. Subagents are never affected.",
    },
    task: string("For action=establish: the approved brief handed to the managed owner."),
    handover_id: string("Handover id; defaults to the current handover."),
    reason: string(
      "Reason/context for prepare, or provenance for a durable stop or supervisor restart (required for restart).",
    ),
    mode: oneOf(
      ["cancel", "retry-commit", "retry-adoption", "replace-owner", "abandon", "restore-backup", "clear-stale-lock"],
      "For action=recover: the recovery mode. retry-commit and retry-adoption are refused in omp: a launch is never resent.",
    ),
    confirm: { type: "boolean", description: "Required for destructive recovery modes." },
    candidates: {
      type: "array",
      description: "For action=stop: supervisor-supplied, unverified candidate references preserved in the shutdown manifest.",
      items: {
        type: "object",
        properties: {
          ref: string("Commit/ref or other reproducible candidate reference."),
          integrated: { type: "boolean", description: "Whether this candidate is already integrated." },
          note: string("Optional short note."),
        },
        required: ["ref", "integrated"],
      },
    },
    dirty_worktrees: {
      type: "array",
      description: "For action=stop: supervisor-supplied, unverified dirty-worktree references; no cleanup is performed.",
      items: {
        type: "object",
        properties: {
          path: string("Absolute worktree path."),
          detail: string("Optional bounded description of the dirty state."),
        },
        required: ["path"],
      },
    },
    check_gaps: strings("For action=stop: supervisor-supplied, unverified outstanding check/verification gaps."),
    review_gaps: strings("For action=stop: supervisor-supplied, unverified outstanding review gaps."),
    kind: oneOf(
      ["check", "review", "claim", "acceptance", "completion"],
      "For action=record: check (command+result), review (standards|spec), claim (worker-reported, always unverified), " +
        "acceptance (the supervisor's explicit acceptance of the exact pinned candidate), or completion (the owner's " +
        "Complete report for the exact pinned candidate; acceptance requires one when no owner is live).",
    ),
    owner_generation: number(
      "For kind=completion: the owner generation whose Complete report this records. Refused for every other kind.",
    ),
    contract_ref: string("For action=record: exact contract/ticket reference this evidence is evaluated against."),
    contract_revision: string("For action=record: exact contract revision/identity, if applicable."),
    check_command: string("For kind=check: the exact command that produced the result."),
    base: string(
      "For action=record with kind=check or review: git ref name or sha (for example the integration branch) the " +
        "recorded patch-id is measured against, so a review can stay applicable after a pure rebase whose patch-id is " +
        "unchanged. Refused for kind=claim, kind=acceptance and kind=completion; omit it to record without a patch-id.",
    ),
    classification: oneOf(
      ["behavioral-pass", "behavioral-red", "fixture-failure", "infrastructure-failure"],
      "For kind=check: behavioral-pass (intended green), behavioral-red (intended failing evidence), fixture-failure " +
        "(test setup), or infrastructure-failure (environment/tooling). Never inferred from aggregate totals.",
    ),
    result: oneOf(
      ["passed", "failed"],
      "For kind=check: observed result. behavioral-pass requires passed; behavioral-red requires failed.",
    ),
    behavioral_claim: string("For action=record: the specific behavior this evidence claims, not a test count."),
    evidence_ref: string("For action=record: inspectable evidence reference (path, log, or report)."),
    review_kind: oneOf(["standards", "spec"], "For kind=review: keep Standards and Spec reviews separate."),
    review_result: oneOf(["pass", "defect"], "For kind=review: review outcome; a defect remains current evidence."),
    totals: {
      type: "object",
      description: "Optional aggregate totals. They are never treated as correctness or acceptance proof.",
      properties: { tests: { type: "number" }, passed: { type: "number" }, failed: { type: "number" } },
      required: ["tests", "passed", "failed"],
    },
    candidate_identity: string(
      "For action=record with kind=check/review/acceptance/completion: the exact candidate identity pinned before the check/review ran " +
        "(obtain it from a prior status worktree=... read). Recording is refused if the worktree no longer reproduces it. " +
        "Claims do not require this.",
    ),
    worktree: string(
      "For action=establish: absolute worktree the owner and its workers work in; the liveness check reads its commits and file changes. " +
        "For action=record/status: absolute worktree to snapshot. Status with a worktree also returns the exact current " +
        "candidate identity for pre-pinning. Defaults to the recorded worktree for status, or the cwd for record.",
    ),
    mandate: {
      type: "object",
      description: "For action=mandate: the structured supervisor scope packet. Every write is a new revision.",
      properties: {
        brief_ref: string("Reference to the original brief (path, issue, or durable artifact)."),
        frontier_ref: string("Reference to the approved implementation frontier."),
        frontier_contract_ids: strings("Exact contract ids composing the approved frontier; each must appear in contracts."),
        contracts: {
          type: "array",
          description: "Exact approved contract identities.",
          items: {
            type: "object",
            properties: {
              id: string("Stable contract identity."),
              revision: string("Exact approved revision; never a newer draft."),
            },
            required: ["id", "revision"],
          },
        },
        decisions: strings("Decision references (strings)."),
        unresolved_choices: strings("Consequential choices still open; reconciliation never resolves them."),
        integrated: strings("Integrated revision/candidate identities."),
        candidates: strings("Unintegrated candidate identities."),
        worker_assignments: {
          type: "array",
          description: "Assignments for retained workers; every running worker needs exactly one.",
          items: {
            type: "object",
            properties: {
              worker_id: string("Exact durable worker id from the registry inventory."),
              assignment: string("Bounded assignment for that retained worker."),
            },
            required: ["worker_id", "assignment"],
          },
        },
        next_actions: strings("Next permitted actions within the frontier."),
        exclusions: strings("Explicit work/scope exclusions."),
      },
      required: [
        "brief_ref",
        "frontier_ref",
        "frontier_contract_ids",
        "contracts",
        "decisions",
        "unresolved_choices",
        "integrated",
        "candidates",
        "worker_assignments",
        "next_actions",
        "exclusions",
      ],
    },
    expected_revision: number("Reconcile only: exact baseline revision observed in status/continuation."),
    expected_digest: string("Reconcile only: exact baseline digest observed in status/continuation."),
    expected_mandate_revision: number("Restart only: exact renewed baseline revision the supervisor observed after the stop."),
    expected_mandate_digest: string("Restart only: exact renewed baseline digest the supervisor observed after the stop."),
  },
  required: ["action"],
  additionalProperties: true,
};

/** pi `subagent_ready` parameters, names unchanged (D3's self-steer cites them). */
export const SUBAGENT_READY_PARAMETERS: JsonSchema = {
  type: "object",
  properties: {
    handover_id: string("The prepared handover id from the checkpoint request."),
    generation: number("Your owner generation from the checkpoint request."),
    checkpoint: string("The checkpoint markdown, written for the fresh owner."),
    summary: string("Optional short summary of the state you are handing over."),
    pending_work: string("Optional description of work still in flight."),
  },
  required: ["handover_id", "generation", "checkpoint"],
  additionalProperties: true,
};

export const SUBAGENT_ADOPT_PARAMETERS: JsonSchema = {
  type: "object",
  properties: { token: string("The single-use launch token from your task text.") },
  required: ["token"],
  additionalProperties: true,
};

export const SUBAGENT_CLAIM_SUCCESSION_PARAMETERS: JsonSchema = {
  type: "object",
  properties: { token: string("The single-use succession token from your first prompt.") },
  required: ["token"],
  additionalProperties: true,
};

export const AWAIT_PARAMETERS: JsonSchema = {
  type: "object",
  properties: {
    condition: oneOf(
      ["milestone", "owner-state", "execution", "git-ref", "file-line"],
      "The durable condition kind to await: milestone, owner-state, execution, git-ref or file-line.",
    ),
    implementation: string("For milestone, owner-state and execution: the implementation id."),
    milestone: oneOf(
      AWAIT_MILESTONES,
      "For milestone: the derived milestone name; holds when that milestone is established.",
    ),
    state: string(
      "For owner-state (active, retiring, pending_adoption, paused, exited, none) or execution " +
        "(running, stop_requested, stopped): the state to await.",
    ),
    repo: string("For git-ref: the local git repository path, resolved against the caller's working directory."),
    ref: string("For git-ref: the ref whose local resolution holds; a bare sha never holds."),
    path: string("For file-line: the file path, resolved against the caller's working directory."),
    line: string("For file-line: the exact whole line to await, after trailing-whitespace trim."),
    deadline: string(
      "For all condition kinds (milestone, owner-state, execution, git-ref, file-line): required duration " +
        "<n>s|m|h, max 24h. When it passes with the condition still false, the session wakes once with " +
        "still waiting and the current state.",
    ),
    poll: string(
      "For all condition kinds (milestone, owner-state, execution, git-ref, file-line): poll interval " +
        "<n>s|m|h, default 10s; at least 1s and no longer than the deadline.",
    ),
  },
  required: ["condition", "deadline"],
  additionalProperties: true,
};
