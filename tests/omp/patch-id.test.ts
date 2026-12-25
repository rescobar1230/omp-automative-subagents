/**
 * Ticket #99 / Spec story 19: a review recorded with `base` stays applicable
 * after a pure rebase when the ticket's `git patch-id --stable` is unchanged.
 *
 * Seam (user-confirmed, story 19 Testing Decisions): the `tests/omp/harness.ts`
 * fake host, `record` and `status` actions against a temporary git repo; rule
 * cases at the core ledger.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { setImmediate } from "node:timers/promises";

import {
  establishImplementation,
  ownerFromInput,
  readImplementation,
  type ImplementationState,
  type OwnerLease,
} from "../../src/core/coordination.ts";
import type { MilestonesProjection } from "../../src/core/projection.ts";
import {
  appendVerificationRecord,
  validateVerificationLedger,
  VerificationInputError,
  type VerificationProjection,
  type VerificationRecord,
  type VerificationRecordInput,
} from "../../src/core/verification.ts";
import type { ToolResult } from "../../src/omp/host.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";

const IMPL = "impl-1";
const CONTRACT = "ticket-99";

let harnesses: Harness[] = [];
afterEach(() => {
  for (const h of harnesses) h.dispose();
  harnesses = [];
});

function lease(session: FakeSession, generation: number): OwnerLease {
  return ownerFromInput(
    {
      generation,
      name: session.agentName,
      agent: "mp-orchestrator",
      runtimeId: session.agentId,
      surface: session.agentId,
      sessionFile: session.sessionFile,
      sessionId: session.sessionId,
      activityFile: null,
      contextStateFile: null,
      task: "own the implementation",
      loadout: null,
      ownerIdentity: { agentId: session.agentId, sessionFile: session.sessionFile, runtimeId: `rt-${session.agentId}` },
    },
    Date.now(),
  );
}

interface Fixture {
  h: Harness;
  supervisor: FakeSession;
  owner: FakeSession;
}

async function fixture(): Promise<Fixture> {
  const h = await createHarness();
  harnesses.push(h);
  const supervisor = await h.addSession({ id: "main", kind: "main" });
  const owner = await h.addSession({ id: "Orch", kind: "sub", parent: supervisor, agentName: "mp-orchestrator" });
  establishImplementation({
    coordinationDir: h.coordinationDir,
    implementationId: IMPL,
    supervisorSessionId: supervisor.sessionId,
    supervisorSessionFile: supervisor.sessionFile,
    owner: lease(owner, 1),
  });
  return { h, supervisor, owner };
}

function handover(session: FakeSession, action: string, params: Record<string, unknown> = {}): Promise<ToolResult> {
  return session.callTool("subagent_handover", { action, implementation: IMPL, ...params });
}

function text(result: ToolResult): string {
  return result.content[0]?.text ?? "";
}

interface Details {
  status: string;
  error?: string;
  code?: string;
  record: VerificationRecord & { base?: string | null; patchId?: string | null };
  verification: VerificationProjection;
  continuation: {
    verification: VerificationProjection;
    milestones: MilestonesProjection;
  };
}

function details(result: ToolResult): Details {
  return (result.details ?? {}) as unknown as Details;
}

function git(worktree: string, ...args: string[]): string {
  const result = spawnSync("git", ["-C", worktree, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

/** Base branch `main`, ticket branch `ticket` with one commit. */
function initTicketRepo(root: string, name = "ticket-worktree"): string {
  const worktree = join(root, name);
  mkdirSync(worktree, { recursive: true });
  git(worktree, "init", "-q", "-b", "main");
  git(worktree, "config", "user.email", "test@example.com");
  git(worktree, "config", "user.name", "Test");
  writeFileSync(join(worktree, "base.txt"), "base\n");
  git(worktree, "add", ".");
  git(worktree, "commit", "-q", "-m", "base");
  git(worktree, "checkout", "-q", "-b", "ticket");
  writeFileSync(join(worktree, "ticket.txt"), "ticket\n");
  git(worktree, "add", ".");
  git(worktree, "commit", "-q", "-m", "ticket change");
  return worktree;
}

function advanceBase(worktree: string, label: string): void {
  git(worktree, "checkout", "-q", "main");
  writeFileSync(join(worktree, `base-${label}.txt`), `${label}\n`);
  git(worktree, "add", ".");
  git(worktree, "commit", "-q", "-m", `advance base ${label}`);
  git(worktree, "checkout", "-q", "ticket");
}

function rebaseOntoMain(worktree: string): void {
  git(worktree, "rebase", "-q", "main");
}

async function pin(f: Fixture, worktree: string): Promise<string> {
  const result = await handover(f.supervisor, "status", { worktree });
  const info = details(result);
  assert.ok(!info.error, text(result));
  const identity = info.continuation.verification.currentCandidate?.identity;
  assert.match(identity ?? "", /^sha256:[0-9a-f]{64}$/);
  return identity!;
}

function recordReview(
  f: Fixture,
  worktree: string,
  identity: string,
  reviewKind: "standards" | "spec",
  base?: string,
): Promise<ToolResult> {
  return handover(f.supervisor, "record", {
    kind: "review",
    contract_ref: CONTRACT,
    review_kind: reviewKind,
    review_result: "pass",
    behavioral_claim: `${reviewKind} review passed`,
    evidence_ref: `review/${reviewKind}`,
    candidate_identity: identity,
    worktree,
    ...(base === undefined ? {} : { base }),
  });
}

function recordCheck(f: Fixture, worktree: string, identity: string, base?: string): Promise<ToolResult> {
  return handover(f.supervisor, "record", {
    kind: "check",
    contract_ref: CONTRACT,
    check_command: "node --test",
    classification: "behavioral-pass",
    result: "passed",
    behavioral_claim: "check passed",
    evidence_ref: "evidence/check",
    candidate_identity: identity,
    worktree,
    ...(base === undefined ? {} : { base }),
  });
}

function recordCompletion(f: Fixture, worktree: string, identity: string): Promise<ToolResult> {
  return handover(f.supervisor, "record", {
    kind: "completion",
    contract_ref: CONTRACT,
    owner_generation: 1,
    behavioral_claim: "owner reported Complete",
    evidence_ref: "history://Orch",
    candidate_identity: identity,
    worktree,
  });
}

function recordAcceptance(f: Fixture, worktree: string, identity: string): Promise<ToolResult> {
  return handover(f.supervisor, "record", {
    kind: "acceptance",
    contract_ref: CONTRACT,
    behavioral_claim: "supervisor accepts",
    evidence_ref: "acceptance",
    candidate_identity: identity,
    worktree,
  });
}

async function statusOf(f: Fixture, worktree: string) {
  const result = await handover(f.supervisor, "status", { worktree });
  const info = details(result);
  assert.ok(!info.error, text(result));
  return {
    text: text(result),
    verification: info.continuation.verification,
    milestones: info.continuation.milestones,
    currentIdentity: info.continuation.verification.currentCandidate?.identity ?? null,
  };
}

const PATCH_ID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

describe("patch-id review carry across rebase (story 19)", () => {
  test("a pure rebase carries a passing review by patch-id while the check goes stale", async () => {
    const f = await fixture();
    const worktree = initTicketRepo(f.h.root);
    const identity = await pin(f, worktree);

    const standardsResult = await recordReview(f, worktree, identity, "standards", "main");
    assert.ok(!details(standardsResult).error, text(standardsResult));
    const standardsRecord = details(standardsResult).record;
    assert.equal(standardsRecord.base, "main");
    assert.match(standardsRecord.patchId ?? "", PATCH_ID_RE);
    assert.equal(details(standardsResult).verification.reviews.standards.status, "applicable");
    assert.equal(details(standardsResult).verification.reviews.standards.latestApplicableId != null, true);
    assert.equal(details(standardsResult).verification.records.slice(-1)[0]!.carried, false);

    const specResult = await recordReview(f, worktree, identity, "spec", "main");
    assert.ok(!details(specResult).error, text(specResult));
    const checkResult = await recordCheck(f, worktree, identity, "main");
    assert.ok(!details(checkResult).error, text(checkResult));
    const checkRecord = details(checkResult).record;
    assert.equal(checkRecord.base, "main");
    assert.equal(checkRecord.patchId, standardsRecord.patchId);

    advanceBase(worktree, "moved");
    rebaseOntoMain(worktree);

    const after = await statusOf(f, worktree);
    assert.notEqual(after.currentIdentity, identity, "the rebase produced a new candidate identity");
    const standards = after.verification.reviews.standards;
    const spec = after.verification.reviews.spec;
    assert.equal(standards.status, "applicable");
    assert.equal(standards.passing, true);
    assert.equal(standards.carried, 1);
    assert.equal(spec.status, "applicable");
    assert.equal(spec.carried, 1);
    assert.equal(after.verification.checks.status, "stale");
    assert.equal(after.verification.checks.carried, 0);
    assert.equal(after.verification.checks.passing, null);

    const projectedReview = after.verification.records.find((record) => record.id === standards.latestApplicableId)!;
    assert.equal(projectedReview.carried, true);
    assert.match(projectedReview.statusReason, /patch-id/i);
    assert.match(projectedReview.statusReason, /unchanged since review/i);
    const projectedCheck = after.verification.records.find((record) => record.id === checkRecord.id)!;
    assert.equal(projectedCheck.status, "stale");
    assert.equal(projectedCheck.carried, false);
    assert.equal(after.verification.checks.latestApplicableId, null);

    assert.match(after.text, /Standards applicable \(patch-id carried\)/);
    assert.match(after.text, /Spec applicable \(patch-id carried\)/);
    assert.match(after.text, /Checks stale/);

    assert.equal(after.milestones.reviewed.established, true);
    assert.equal(after.milestones.reviewed.standards.established, true);
    assert.equal(after.milestones.reviewed.standards.recordId, standardsRecord.id);
    assert.equal(after.milestones.reviewed.spec.established, true);
    assert.equal(after.milestones.checks.established, false);
    assert.equal(after.milestones.accepted.established, false);

    const supersededIds = after.milestones.outcomes.superseded.records.map((entry) => entry.id);
    assert.equal(supersededIds.includes(checkRecord.id), true, "the check is superseded after the rebase");
    assert.equal(supersededIds.includes(standardsRecord.id), false, "a carried review is not listed as superseded");
  });

  test("a pure rebase carries reviews but never the owner's completion: an exited owner's ticket needs it again", async () => {
    const f = await fixture();
    const worktree = initTicketRepo(f.h.root);
    const identity = await pin(f, worktree);
    await recordReview(f, worktree, identity, "standards", "main");
    await recordReview(f, worktree, identity, "spec", "main");
    await recordCompletion(f, worktree, identity);

    f.h.emitLifecycle(f.owner, "aborted");
    await setImmediate();
    assert.equal(readImplementation(f.h.coordinationDir, IMPL)?.owner?.status, "exited");

    advanceBase(worktree, "moved");
    rebaseOntoMain(worktree);
    const rebased = await pin(f, worktree);
    assert.notEqual(rebased, identity);
    assert.ok(!details(await recordCheck(f, worktree, rebased, "main")).error);
    assert.ok(!details(await recordAcceptance(f, worktree, rebased)).error);

    const withheld = await statusOf(f, worktree);
    assert.equal(withheld.milestones.reviewed.established, true, "both reviews carried by patch-id");
    assert.equal(withheld.verification.completion.status, "stale");
    assert.equal(withheld.milestones.accepted.established, false);
    assert.ok(withheld.milestones.accepted.missing.some((entry) => /completion record/.test(entry)));

    assert.ok(!details(await recordCompletion(f, worktree, rebased)).error);
    assert.equal((await statusOf(f, worktree)).milestones.accepted.established, true);
  });

  test("a changed patch makes both the review and the check stale", async () => {
    const f = await fixture();
    const worktree = initTicketRepo(f.h.root);
    const identity = await pin(f, worktree);

    const reviewResult = await recordReview(f, worktree, identity, "standards", "main");
    assert.ok(!details(reviewResult).error, text(reviewResult));
    const reviewRecord = details(reviewResult).record;
    assert.equal(reviewRecord.base, "main");
    assert.match(reviewRecord.patchId ?? "", PATCH_ID_RE);
    const checkResult = await recordCheck(f, worktree, identity, "main");
    assert.ok(!details(checkResult).error, text(checkResult));
    const checkRecord = details(checkResult).record;

    writeFileSync(join(worktree, "ticket.txt"), "different ticket content\n");
    git(worktree, "add", ".");
    git(worktree, "commit", "-q", "--amend", "-m", "changed ticket change");
    advanceBase(worktree, "next");
    rebaseOntoMain(worktree);

    const after = await statusOf(f, worktree);
    assert.equal(after.verification.reviews.standards.status, "stale");
    assert.equal(after.verification.reviews.standards.carried, 0);
    assert.equal(after.verification.checks.status, "stale");
    assert.equal(after.verification.checks.carried, 0);
    assert.equal(
      after.verification.records.some((record) => record.carried === true),
      false,
    );
    assert.doesNotMatch(after.text, /patch-id carried/);
    assert.equal(after.milestones.reviewed.standards.established, false);
    assert.equal(after.milestones.accepted.established, false);
    const supersededIds = after.milestones.outcomes.superseded.records.map((entry) => entry.id);
    assert.equal(supersededIds.includes(reviewRecord.id), true);
    assert.equal(supersededIds.includes(checkRecord.id), true);
  });

  test("a record without base behaves as before: stale after a pure rebase, null identity fields", async () => {
    const f = await fixture();
    const worktree = initTicketRepo(f.h.root);
    const identity = await pin(f, worktree);

    const reviewResult = await recordReview(f, worktree, identity, "standards");
    assert.ok(!details(reviewResult).error, text(reviewResult));
    assert.equal(details(reviewResult).record.base, null);
    assert.equal(details(reviewResult).record.patchId, null);
    const checkResult = await recordCheck(f, worktree, identity);
    assert.ok(!details(checkResult).error, text(checkResult));
    assert.equal(details(checkResult).record.base, null);
    assert.equal(details(checkResult).record.patchId, null);

    advanceBase(worktree, "moved");
    rebaseOntoMain(worktree);

    const after = await statusOf(f, worktree);
    assert.equal(after.verification.reviews.standards.status, "stale");
    assert.equal(after.verification.reviews.standards.carried, 0);
    assert.equal(after.verification.checks.status, "stale");
    assert.equal(
      after.verification.records.some((record) => record.carried === true),
      false,
    );
    assert.doesNotMatch(after.text, /patch-id carried/);
    assert.equal(after.milestones.reviewed.standards.established, false);
  });

  test("an unresolvable base and base on claim or acceptance are refused without writing", async () => {
    const f = await fixture();
    const worktree = initTicketRepo(f.h.root);
    const identity = await pin(f, worktree);
    const recordsNow = () => readImplementation(f.h.coordinationDir, IMPL)?.verification?.records.length ?? 0;
    assert.equal(recordsNow(), 0);

    const badReview = await recordReview(f, worktree, identity, "standards", "no-such-ref");
    assert.equal(details(badReview).code, "invalid", text(badReview));
    const badCheck = await recordCheck(f, worktree, identity, "no-such-ref");
    assert.equal(details(badCheck).code, "invalid", text(badCheck));

    const claimWithBase = await handover(f.supervisor, "record", {
      kind: "claim",
      contract_ref: CONTRACT,
      behavioral_claim: "worker says done",
      result: "passed",
      evidence_ref: "worker-result",
      worktree,
      base: "main",
    });
    assert.equal(details(claimWithBase).code, "invalid", text(claimWithBase));
    assert.match(text(claimWithBase), /base applies only to check and review records/i);

    const acceptanceWithBase = await handover(f.supervisor, "record", {
      kind: "acceptance",
      contract_ref: CONTRACT,
      behavioral_claim: "accepted",
      evidence_ref: "reports/acceptance",
      candidate_identity: identity,
      worktree,
      base: "main",
    });
    assert.equal(details(acceptanceWithBase).code, "invalid", text(acceptanceWithBase));
    assert.match(text(acceptanceWithBase), /base applies only to check and review records/i);

    assert.equal(recordsNow(), 0, "refused records write nothing");
  });

  test("stores null patch-id for a dirty candidate and for an empty diff", async () => {
    const f = await fixture();
    const dirtyWorktree = initTicketRepo(f.h.root, "dirty-worktree");
    writeFileSync(join(dirtyWorktree, "ticket.txt"), "uncommitted change\n");
    const dirtyIdentity = await pin(f, dirtyWorktree);
    const dirtyCheck = await recordCheck(f, dirtyWorktree, dirtyIdentity, "main");
    assert.ok(!details(dirtyCheck).error, text(dirtyCheck));
    assert.equal(details(dirtyCheck).record.candidate.dirty, true);
    assert.equal(details(dirtyCheck).record.base, "main");
    assert.equal(details(dirtyCheck).record.patchId, null);
    const dirtyBadBase = await recordCheck(f, dirtyWorktree, dirtyIdentity, "no-such-ref");
    assert.equal(details(dirtyBadBase).code, "invalid", "a dirty candidate still validates base resolves");

    const emptyWorktree = join(f.h.root, "empty-worktree");
    mkdirSync(emptyWorktree, { recursive: true });
    git(emptyWorktree, "init", "-q", "-b", "main");
    git(emptyWorktree, "config", "user.email", "test@example.com");
    git(emptyWorktree, "config", "user.name", "Test");
    writeFileSync(join(emptyWorktree, "base.txt"), "base\n");
    git(emptyWorktree, "add", ".");
    git(emptyWorktree, "commit", "-q", "-m", "base");
    git(emptyWorktree, "checkout", "-q", "-b", "ticket");
    const emptyIdentity = await pin(f, emptyWorktree);
    const emptyReview = await recordReview(f, emptyWorktree, emptyIdentity, "standards", "main");
    assert.ok(!details(emptyReview).error, text(emptyReview));
    assert.equal(details(emptyReview).record.base, "main");
    assert.equal(details(emptyReview).record.patchId, null);
  });
});

describe("verification ledger patch-id fields (story 19)", () => {
  const candidate = {
    state: "dirty" as const,
    identity: `sha256:${"a".repeat(64)}`,
    exact: true,
    dirty: true,
    head: "1".repeat(40),
    worktree: "/tmp/patch-id-worktree",
    entries: 1,
    truncated: false,
    sensitivePathsDetected: 0,
    error: null,
    observedAt: 1_000,
  };
  const snapshot = {
    identity: candidate.identity,
    manifestSha: "a".repeat(64),
    createdAt: 1_500,
  };
  const meta = { now: () => 2_000, sessionId: "sup" };
  const input = (overrides: Record<string, unknown> = {}): VerificationRecordInput =>
    ({
      kind: "check",
      contract: { ref: CONTRACT, revision: null },
      candidate,
      snapshot,
      checkCommand: "node --test",
      classification: "behavioral-pass",
      result: "passed",
      behavioralClaim: "patch-id evidence",
      evidenceRef: "evidence/check",
      reviewKind: null,
      reviewResult: null,
      totals: null,
      base: null,
      patchId: null,
      ...overrides,
    }) as unknown as VerificationRecordInput;

  test("old ledger records load with null patch-id fields and invalid shapes are rejected", () => {
    const ledger = appendVerificationRecord(null, input(), meta);
    assert.equal(ledger.records[0]!.base, null);
    assert.equal(ledger.records[0]!.patchId, null);

    const legacy = JSON.parse(JSON.stringify(ledger)) as { records: Array<Record<string, unknown>> };
    delete legacy.records[0]!.base;
    delete legacy.records[0]!.patchId;
    delete legacy.records[0]!.ownerGeneration;
    const loaded = validateVerificationLedger(legacy);
    assert.equal(loaded.ok, true);
    if (loaded.ok) {
      assert.equal(loaded.ledger.records[0]!.base, null);
      assert.equal(loaded.ledger.records[0]!.patchId, null);
      assert.equal(loaded.ledger.records[0]!.ownerGeneration, null);
    }

    for (const patchId of ["a".repeat(40), "b".repeat(64)]) {
      const stored = appendVerificationRecord(null, input({ base: "main", patchId }), meta);
      const reloaded = validateVerificationLedger(JSON.parse(JSON.stringify(stored)));
      assert.equal(reloaded.ok, true);
      if (reloaded.ok) {
        assert.equal(reloaded.ledger.records[0]!.base, "main");
        assert.equal(reloaded.ledger.records[0]!.patchId, patchId);
      }
    }

    for (const invalid of [
      { base: "" },
      { base: "   " },
      { base: "x".repeat(300) },
      { patchId: "A".repeat(40) },
      { patchId: "a".repeat(39) },
      { patchId: "g".repeat(40) },
    ]) {
      assert.throws(
        () => appendVerificationRecord(null, input(invalid), meta),
        VerificationInputError,
        JSON.stringify(invalid),
      );
    }

    const badStored = JSON.parse(JSON.stringify(appendVerificationRecord(null, input(), meta))) as {
      records: Array<Record<string, unknown>>;
    };
    badStored.records[0]!.patchId = "not-a-patch-id";
    assert.equal(validateVerificationLedger(badStored).ok, false);
  });
});
