/**
 * The registered tools declare the parameters their handlers read, so the
 * model sees them in the tool schema (they used to pass only through
 * `additionalProperties: true`). Seam: the fake host's registered tools.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import { ACTIONS } from "../../src/omp/actions/index.ts";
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
  await: [
    "condition",
    "implementation",
    "milestone",
    "state",
    "repo",
    "ref",
    "path",
    "line",
    "deadline",
    "poll",
  ],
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

  test("subagent_handover description gives every action exactly one non-empty line in order", () => {
    const lines = s.toolDescription("subagent_handover").split("\n");
    assert.ok(lines[0]!.endsWith(`: ${ACTIONS.join(", ")}.`), "first line must list every action");
    assert.ok(
      lines[0]!.length <= 190,
      `first line is ${lines[0]!.length} chars; omp 19.4.0 cuts the one-line system-prompt summary at ~197 chars ` +
        "including the trailing ellipsis, so every action name must fit before the cut",
    );
    assert.equal(lines.length, ACTIONS.length + 1, "expected a caller line then one line per action");
    ACTIONS.forEach((action, index) => {
      const prefix = `\`${action}\`: `;
      const line = lines[index + 1]!;
      assert.ok(line.startsWith(prefix), `line ${index + 2} must start with ${JSON.stringify(prefix)}`);
      assert.ok(line.slice(prefix.length).trim().length > 0, `${action} has no description text`);
    });
  });

  test("action parameter description points to the tool description's per-action lines", () => {
    const properties = (s.toolSchema("subagent_handover").properties ?? {}) as Record<string, { description?: string }>;
    const description = properties.action?.description ?? "";
    assert.notEqual(description, "The handover action to run.");
    assert.match(description, /tool description/i);
  });

  test("defer_user_questions says ask is refused until stopped and questions go to the completion report", () => {
    const properties = (s.toolSchema("subagent_handover").properties ?? {}) as Record<string, { description?: string }>;
    assert.equal(
      properties.defer_user_questions?.description,
      "For action=establish: unattended run. While this implementation is not stopped, the supervisor's ask " +
        "tool is refused; questions go to the completion report. Subagents are never affected.",
    );
  });
});
