/**
 * The registered tools declare the parameters their handlers read, so the
 * model sees them in the tool schema (they used to pass only through
 * `additionalProperties: true`). Seam: the fake host's registered tools.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import { createHarness, type FakeSession, type Harness } from "./harness.ts";

/** Parameters each tool's handlers read, from the action and tool modules. */
const READ_BY_HANDLERS: Record<string, string[]> = {
  subagent_handover: [
    "action",
    "implementation",
    "agent",
    "task",
    "handover_id",
    "reason",
    "mode",
    "confirm",
    "candidates",
    "dirty_worktrees",
    "check_gaps",
    "review_gaps",
    "kind",
    "contract_ref",
    "contract_revision",
    "check_command",
    "classification",
    "result",
    "behavioral_claim",
    "evidence_ref",
    "review_kind",
    "review_result",
    "totals",
    "candidate_identity",
    "worktree",
    "mandate",
    "expected_revision",
    "expected_digest",
    "expected_mandate_revision",
    "expected_mandate_digest",
  ],
  subagent_ready: ["handover_id", "generation", "checkpoint", "summary", "pending_work"],
  subagent_adopt: ["token"],
};

describe("tool schemas", () => {
  let h: Harness;
  let s: FakeSession;
  before(async () => {
    h = await createHarness();
    s = await h.addSession({ id: "schemaM", kind: "main" });
  });
  after(() => h.dispose());

  for (const [tool, keys] of Object.entries(READ_BY_HANDLERS)) {
    test(`${tool} declares every parameter its handlers read`, () => {
      const properties = (s.toolSchema(tool).properties ?? {}) as Record<string, unknown>;
      assert.deepEqual(
        keys.filter((key) => !(key in properties)),
        [],
      );
    });
  }

  test("subagent_handover offers every action, including establish and restart", () => {
    const action = (s.toolSchema("subagent_handover").properties as Record<string, { enum?: string[] }>).action;
    assert.ok(action?.enum?.includes("establish"));
    assert.ok(action?.enum?.includes("restart"));
    assert.equal(action?.enum?.includes("request"), false, "the removed request action is not offered");
  });

  test("subagent_handover declares no removed request parameters", () => {
    const properties = (s.toolSchema("subagent_handover").properties ?? {}) as Record<string, unknown>;
    assert.deepEqual(
      ["request_kind", "target", "body", "issue", "request_id", "outcome"].filter((key) => key in properties),
      [],
    );
  });

  test("no tool advertises the pi-only coordination_dir parameter (invariant 1)", () => {
    for (const tool of Object.keys(READ_BY_HANDLERS)) {
      assert.equal("coordination_dir" in ((s.toolSchema(tool).properties ?? {}) as object), false, tool);
    }
  });
});
