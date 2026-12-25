/**
 * Ticket #111 (Spec #108 stories 2, 3): `subagent_ready` checks a ticket
 * owner's six-section brief. Seam: the fake omp host (`tests/omp/harness.ts`)
 * for acceptance; `checkTicketOwnerBrief` and `sectionsOf` for the rules.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, describe, test } from "node:test";

import { getSubagentActivityFile, writeSubagentActivityFile } from "../../src/core/activity.ts";
import {
  coordinationPaths,
  establishImplementation,
  ownerFromInput,
  readImplementation,
  type ImplementationState,
} from "../../src/core/coordination.ts";
import type { ToolResult } from "../../src/omp/host.ts";
import { sectionsOf } from "../../src/omp/succession-brief.ts";
import {
  TICKET_OWNER_AGENTS,
  checkTicketOwnerBrief,
} from "../../src/omp/ticket-owner-brief.ts";
import { createHarness, type FakeSession, type Harness, type HarnessOptions } from "./harness.ts";

const IMPL = "impl-1";
const harnesses: Harness[] = [];

/** The six headings Spec #108 fixes, in order; pinned literal, not the production export. */
const TICKET_HEADINGS = [
  "Done",
  "In progress",
  "Failed attempts and why",
  "Decisions",
  "Open review findings",
  "Next step",
] as const;

afterEach(() => {
  for (const h of harnesses.splice(0)) h.dispose();
});

interface Fixture {
  h: Harness;
  supervisor: FakeSession;
  owner: FakeSession;
}

/** Establishes an implementation whose durable lease names `agent`. */
async function start(agent: string, options: HarnessOptions = {}): Promise<Fixture> {
  const h = await createHarness(options);
  harnesses.push(h);
  const supervisor = await h.addSession({ id: "main", kind: "main" });
  const owner = await h.addSession({
    id: "Orch",
    kind: "sub",
    parent: supervisor,
    agentName: agent === "mp-orchestrator" ? "mp-ticket-opus" : "mp-orchestrator",
  });
  establishImplementation({
    coordinationDir: h.coordinationDir,
    implementationId: IMPL,
    supervisorSessionId: supervisor.sessionId,
    supervisorSessionFile: supervisor.sessionFile,
    owner: ownerFromInput(
      {
        generation: 1,
        name: owner.agentName,
        agent,
        runtimeId: owner.agentId,
        surface: owner.agentId,
        sessionFile: owner.sessionFile,
        sessionId: owner.sessionId,
        activityFile: getSubagentActivityFile(dirname(owner.sessionFile), owner.agentId),
        contextStateFile: null,
        task: "Ticket 111",
        loadout: null,
        ownerIdentity: { agentId: owner.agentId, sessionFile: owner.sessionFile, runtimeId: "rt-owner" },
      },
      Date.now(),
    ),
  });
  return { h, supervisor, owner };
}

function registry(f: Fixture): ImplementationState {
  const state = readImplementation(f.h.coordinationDir, IMPL);
  assert.ok(state, "registry exists");
  return state;
}

function statePath(f: Fixture): string {
  return coordinationPaths(f.h.coordinationDir, IMPL).statePath;
}

function text(result: ToolResult): string {
  return result.content.map((part) => part.text).join("\n");
}

function details(result: ToolResult): Record<string, any> {
  return (result.details ?? {}) as Record<string, any>;
}

function prepare(f: Fixture): Promise<ToolResult> {
  return f.supervisor.callTool("subagent_handover", {
    action: "prepare",
    implementation: IMPL,
    reason: "context is large",
  });
}

function ready(f: Fixture, checkpoint: string): Promise<ToolResult> {
  return f.owner.callTool("subagent_ready", {
    handover_id: registry(f).handover!.id,
    generation: 1,
    checkpoint,
  });
}

function commit(f: Fixture): Promise<ToolResult> {
  return f.supervisor.callTool("subagent_handover", { action: "commit", implementation: IMPL });
}

/** Owner telemetry as the real extension writes it; `settled` means agent_end. */
function writeActivity(owner: FakeSession, settled: boolean): void {
  const file = getSubagentActivityFile(dirname(owner.sessionFile), owner.agentId);
  writeSubagentActivityFile(file, {
    version: 1,
    runningChildId: owner.agentId,
    createdAt: 1,
    updatedAt: Date.now() + 10,
    sequence: 9,
    latestEvent: settled ? "agent_end" : "tool_execution_start",
    phase: settled ? "waiting" : "active",
    agentActive: !settled,
    turnActive: !settled,
    providerActive: false,
    toolActive: !settled,
  });
}

/** One `## <section>` block per given section, in order, each with a body. */
function sectionMarkdown(sections: readonly string[], body = "content."): string {
  return sections.map((section) => `## ${section}\n\n${body}`).join("\n\n");
}

const VALID_BRIEF = sectionMarkdown(TICKET_HEADINGS);

describe("succession brief sections (story 2)", () => {
  test("sectionsOf returns normalized headings with body text, ignoring deeper headings (story 2)", () => {
    const markdown =
      "Preamble text.\n\n" +
      "##   DONE  \n\nDone body.\n### Detail\nmore done.\n\n" +
      "## in   progress ##\n\nProgress body.\n";
    assert.deepEqual(sectionsOf(markdown), [
      { heading: "done", body: "\nDone body.\n### Detail\nmore done.\n" },
      { heading: "in progress", body: "\nProgress body.\n" },
    ]);
  });
});

describe("ticket-owner brief check (stories 2, 3)", () => {
  test("matching ignores case and extra spaces, while a near-miss heading is extra and its required section missing (story 2)", () => {
    const brief = [
      "##   DONE  ",
      "done.",
      "## in   progress",
      "progress.",
      "## FAILED   ATTEMPTS AND WHY",
      "failed.",
      "## Decisions",
      "decided.",
      "## open   review findings",
      "findings.",
      "## NEXT   STEP",
      "next.",
    ].join("\n\n");
    assert.deepEqual(checkTicketOwnerBrief(brief), { ok: true });
    assert.deepEqual(checkTicketOwnerBrief(brief.replace("##   DONE  ", "##   DONE!  ")), {
      ok: false,
      faults: [
        { kind: "missing", section: "Done" },
        { kind: "extra", section: "done!" },
      ],
    });
  });

  test("None. is accepted and a whitespace-only section is empty (story 3)", () => {
    assert.deepEqual(checkTicketOwnerBrief(sectionMarkdown(TICKET_HEADINGS, "None.")), { ok: true });
    const empty = `## Done\n\nNone.\n\n## In progress\n\n   \n\n${sectionMarkdown(TICKET_HEADINGS.slice(2))}`;
    assert.deepEqual(checkTicketOwnerBrief(empty), {
      ok: false,
      faults: [{ kind: "empty", section: "In progress" }],
    });
  });

  test("### and deeper headings are not sections and count as body text (story 2)", () => {
    const brief = [
      "## Done",
      "### Done detail",
      "## In progress",
      "work.",
      "## Failed attempts and why",
      "None.",
      "## Decisions",
      "### Decision 1",
      "chosen.",
      "## Open review findings",
      "None.",
      "## Next step",
      "#### deeper note",
    ].join("\n\n");
    assert.deepEqual(checkTicketOwnerBrief(brief), { ok: true });
    const missingDone = `### Done\n\nnot a section.\n\n${sectionMarkdown(TICKET_HEADINGS.slice(1))}`;
    assert.deepEqual(checkTicketOwnerBrief(missingDone), {
      ok: false,
      faults: [{ kind: "missing", section: "Done" }],
    });
  });

  test("plain preamble text is allowed while a level-two heading before Done is extra (story 2)", () => {
    assert.deepEqual(checkTicketOwnerBrief(`# Brief\n\nPreamble.\n\n${VALID_BRIEF}`), { ok: true });
    assert.deepEqual(checkTicketOwnerBrief(`## Notes\n\nextra.\n\n${VALID_BRIEF}`), {
      ok: false,
      faults: [{ kind: "extra", section: "notes" }],
    });
  });

  test("a missing section is named (story 3)", () => {
    const withoutDecisions = TICKET_HEADINGS.filter((section) => section !== "Decisions");
    assert.deepEqual(checkTicketOwnerBrief(sectionMarkdown(withoutDecisions)), {
      ok: false,
      faults: [{ kind: "missing", section: "Decisions" }],
    });
  });

  test("a repeated required heading is extra for each repeat (story 3)", () => {
    const brief = `${VALID_BRIEF}\n\n## Done\n\nrepeat.`;
    assert.deepEqual(checkTicketOwnerBrief(brief), {
      ok: false,
      faults: [{ kind: "extra", section: "done" }],
    });
  });

  test("the misplaced D5 example names only Decisions (story 3)", () => {
    const order = [
      "Decisions",
      "Done",
      "In progress",
      "Failed attempts and why",
      "Open review findings",
      "Next step",
    ];
    assert.deepEqual(checkTicketOwnerBrief(sectionMarkdown(order)), {
      ok: false,
      faults: [{ kind: "misplaced", section: "Decisions" }],
    });
  });

  test("several faults are reported once, in kind and list order (story 3)", () => {
    const brief = [
      "## Decisions",
      "decided.",
      "## Done",
      "done.",
      "## In progress",
      "progress.",
      "## Failed attempts and why",
      "None.",
      "## Notes",
      "extra.",
      "## Done",
      "repeat.",
      "## Next step",
      "",
    ].join("\n\n");
    assert.deepEqual(checkTicketOwnerBrief(brief), {
      ok: false,
      faults: [
        { kind: "missing", section: "Open review findings" },
        { kind: "extra", section: "notes" },
        { kind: "extra", section: "done" },
        { kind: "misplaced", section: "Decisions" },
        { kind: "empty", section: "Next step" },
      ],
    });
  });
});

describe("subagent_ready ticket-owner brief check (stories 2, 3)", () => {
  test("a valid six-section brief is acknowledged after an invalid one is refused, and its checkpoint persisted by both ticket-owner agents (story 2; crit. 1)", async () => {
    for (const agent of TICKET_OWNER_AGENTS) {
      const f = await start(agent);
      const prepared = await prepare(f);
      assert.equal(details(prepared).status, "prepared", text(prepared));

      const withoutDecisions = TICKET_HEADINGS.filter((section) => section !== "Decisions");
      const refused = await ready(f, sectionMarkdown(withoutDecisions));
      assert.equal(refused.isError, true, `${agent}: ${text(refused)}`);
      assert.equal(details(refused).code, "invalid");
      assert.ok(text(refused).includes("missing section: Decisions"), `${agent}: ${text(refused)}`);

      const result = await ready(f, VALID_BRIEF);
      assert.ok(!result.isError, `${agent}: ${text(result)}`);
      assert.equal(details(result).status, "acknowledged");
      const state = registry(f);
      assert.equal(state.handover?.readyAck?.generation, 1);
      const checkpointPath = state.handover?.checkpointPath;
      assert.ok(checkpointPath, "the handover names its checkpoint path");
      assert.equal(readFileSync(checkpointPath, "utf8"), `${VALID_BRIEF}\n`);
    }
  });

  test("a brief missing a section is refused by name (story 3; crit. 3)", async () => {
    const withoutDecisions = TICKET_HEADINGS.filter((section) => section !== "Decisions");
    for (const agent of TICKET_OWNER_AGENTS) {
      const f = await start(agent);
      await prepare(f);
      const result = await ready(f, sectionMarkdown(withoutDecisions));
      assert.equal(result.isError, true, text(result));
      assert.equal(details(result).code, "invalid");
      assert.equal(details(result).recoverable, true);
      assert.ok(text(result).includes("missing section: Decisions"), `${agent}: ${text(result)}`);
    }
  });

  test("an extra or repeated level-two heading is refused by name (story 3; crit. 4)", async () => {
    const briefs = [
      [`${VALID_BRIEF}\n\n## Notes\n\nsomething extra.`, "extra section: notes"],
      [`${VALID_BRIEF}\n\n## Done\n\nrepeated.`, "extra section: done"],
    ];
    for (const agent of TICKET_OWNER_AGENTS) {
      for (const [brief, line] of briefs) {
        const f = await start(agent);
        await prepare(f);
        const result = await ready(f, brief);
        assert.equal(result.isError, true, text(result));
        assert.equal(details(result).code, "invalid");
        assert.ok(text(result).includes(line), `${agent}: ${text(result)}`);
      }
    }
  });

  test("a section out of order is refused naming the misplaced section (story 3; crit. 5)", async () => {
    const reordered = [
      "Decisions",
      "Done",
      "In progress",
      "Failed attempts and why",
      "Open review findings",
      "Next step",
    ];
    for (const agent of TICKET_OWNER_AGENTS) {
      const f = await start(agent);
      await prepare(f);
      const result = await ready(f, sectionMarkdown(reordered));
      assert.equal(result.isError, true, text(result));
      assert.equal(details(result).code, "invalid");
      assert.ok(text(result).includes("misplaced section: Decisions"), `${agent}: ${text(result)}`);
    }
  });

  test("an empty section is refused by name (story 3; crit. 6)", async () => {
    const brief = `## Done\n\nNone.\n\n## In progress\n\n   \n\n${sectionMarkdown(TICKET_HEADINGS.slice(2))}`;
    for (const agent of TICKET_OWNER_AGENTS) {
      const f = await start(agent);
      await prepare(f);
      const result = await ready(f, brief);
      assert.equal(result.isError, true, text(result));
      assert.equal(details(result).code, "invalid");
      assert.ok(text(result).includes("empty section: In progress"), `${agent}: ${text(result)}`);
    }
  });

  test("a brief with several faults is refused once, naming every fault (story 3; crit. 7)", async () => {
    const brief = [
      "## Decisions",
      "decided.",
      "## Done",
      "done.",
      "## In progress",
      "progress.",
      "## Failed attempts and why",
      "None.",
      "## Notes",
      "extra.",
      "## Done",
      "repeat.",
      "## Next step",
      "",
    ].join("\n\n");
    for (const agent of TICKET_OWNER_AGENTS) {
      const f = await start(agent);
      await prepare(f);
      const result = await ready(f, brief);
      assert.equal(result.isError, true, text(result));
      assert.equal(details(result).code, "invalid");
      const output = text(result);
      for (const line of [
        "missing section: Open review findings",
        "extra section: notes",
        "extra section: done",
        "misplaced section: Decisions",
        "empty section: Next step",
      ]) {
        assert.ok(output.includes(line), `${agent} missing "${line}": ${output}`);
      }
      assert.match(output, /prepared/);
      assert.match(output, /subagent_ready/);
    }
  });

  test("after a refusal nothing is recorded and a corrected brief commits the handover (story 2, story 3; crit. 8, 9)", async () => {
    for (const agent of TICKET_OWNER_AGENTS) {
      const f = await start(agent);
      const prepared = await prepare(f);
      assert.equal(details(prepared).status, "prepared", text(prepared));
      const before = readFileSync(statePath(f), "utf8");

      const refused = await ready(f, `## Done\n\nx\n\n## In progress\n\ny`);
      assert.equal(refused.isError, true, text(refused));
      assert.equal(details(refused).code, "invalid");
      assert.equal(readFileSync(statePath(f), "utf8"), before, "a refusal never rewrites the registry");
      const state = registry(f);
      assert.equal(state.handover?.readyAck ?? null, null, "no ready acknowledgement is recorded");
      assert.equal(state.handover?.phase, "prepared");
      assert.equal(existsSync(state.handover!.checkpointPath!), false, "no checkpoint file is written");

      writeActivity(f.owner, true);
      const refusedCommit = await commit(f);
      assert.equal(refusedCommit.isError, true, text(refusedCommit));
      assert.equal(details(refusedCommit).code, "not-ready");
      assert.match(text(refusedCommit), /acknowledgement/i);
      assert.equal(registry(f).handover?.phase, "prepared");

      const corrected = await ready(f, VALID_BRIEF);
      assert.ok(!corrected.isError, `${agent}: ${text(corrected)}`);
      writeActivity(f.owner, true);
      const committed = await commit(f);
      assert.equal(details(committed).status, "committed", text(committed));
    }
  });

  test("an mp-orchestrator free-form checkpoint is acknowledged while a ticket-owner lease with the same checkpoint is refused (story 2, story 3; crit. 10)", async () => {
    const freeForm = "# Checkpoint\n\n- stage: test";
    const orchestrator = await start("mp-orchestrator");
    assert.notEqual(
      orchestrator.owner.agentName,
      registry(orchestrator).owner?.agent,
      "the lease decides, not the session agent name",
    );
    const prepared = await prepare(orchestrator);
    assert.equal(details(prepared).status, "prepared", text(prepared));
    const result = await ready(orchestrator, freeForm);
    assert.ok(!result.isError, text(result));
    assert.equal(details(result).status, "acknowledged");
    assert.equal(registry(orchestrator).handover?.readyAck?.generation, 1);

    for (const agent of TICKET_OWNER_AGENTS) {
      const ticketOwner = await start(agent);
      await prepare(ticketOwner);
      const refused = await ready(ticketOwner, freeForm);
      assert.equal(refused.isError, true, `${agent}: ${text(refused)}`);
      assert.equal(details(refused).code, "invalid");
      assert.ok(text(refused).includes("missing section: Done"), `${agent}: ${text(refused)}`);
    }
  });

  test("ticket-owner status follows the lease when the automatic-handover list excludes them (story 2; crit. 11)", async () => {
    for (const agent of TICKET_OWNER_AGENTS) {
      const f = await start(agent, { automaticHandoverAgents: ["mp-orchestrator"] });
      await prepare(f);
      const result = await ready(f, `## Done\n\nx`);
      assert.equal(result.isError, true, text(result));
      assert.equal(details(result).code, "invalid");
      assert.ok(text(result).includes("missing section: In progress"), `${agent}: ${text(result)}`);
    }
  });

  test("Story 2, Story 3: mixed-case, extra-spaced headings with a bare None. in every section are acknowledged (crit. 1, 2)", async () => {
    const brief = [
      "##   DONE  ",
      "None.",
      "##   in   PROGRESS  ",
      "None.",
      "## failed   ATTEMPTS and why",
      "None.",
      "## DECISIONS",
      "None.",
      "## open   REVIEW findings",
      "None.",
      "##   NEXT   step  ",
      "None.",
    ].join("\n\n");
    for (const agent of TICKET_OWNER_AGENTS) {
      const f = await start(agent);
      assert.notEqual(f.owner.agentName, registry(f).owner?.agent, "the lease decides, not the session agent name");
      await prepare(f);
      const result = await ready(f, brief);
      assert.ok(!result.isError, `${agent}: ${text(result)}`);
      assert.equal(details(result).status, "acknowledged");
      assert.equal(readFileSync(registry(f).handover!.checkpointPath!, "utf8"), `${brief}\n`);
    }
  });

  test("Story 3: an empty non-required heading and an empty repeat of a required heading are each refused as empty (crit. 4, 6)", async () => {
    const brief = `${sectionMarkdown(TICKET_HEADINGS, "None.")}\n\n## Notes\n\n## Done`;
    for (const agent of TICKET_OWNER_AGENTS) {
      const f = await start(agent);
      await prepare(f);
      const result = await ready(f, brief);
      assert.equal(result.isError, true, text(result));
      assert.equal(details(result).code, "invalid");
      const output = text(result);
      for (const line of [
        "extra section: notes",
        "extra section: done",
        "empty section: notes",
        "empty section: done",
      ]) {
        assert.ok(output.includes(line), `${agent} missing "${line}": ${output}`);
      }
      assert.doesNotMatch(output, /misplaced section/, output);
    }
  });

  test("Story 3: a stray duplicate required heading is refused only as extra, never misplaced (crit. 4, 5)", async () => {
    const brief = `## Decisions\n\nStray copy.\n\n${VALID_BRIEF}`;
    for (const agent of TICKET_OWNER_AGENTS) {
      const f = await start(agent);
      await prepare(f);
      const result = await ready(f, brief);
      assert.equal(result.isError, true, text(result));
      assert.equal(details(result).code, "invalid");
      const output = text(result);
      assert.ok(output.includes("extra section: decisions"), `${agent}: ${output}`);
      assert.doesNotMatch(output, /misplaced section/, `${agent}: ${output}`);
    }
  });

  test("an invalid brief with an unknown handover id reports not-found, not a brief refusal (story 3)", async () => {
    for (const agent of TICKET_OWNER_AGENTS) {
      const f = await start(agent);
      await prepare(f);
      const result = await f.owner.callTool("subagent_ready", {
        handover_id: "h-unknown",
        generation: 1,
        checkpoint: `## Done\n\nx`,
      });
      assert.equal(result.isError, true, text(result));
      assert.equal(details(result).code, "not-found", text(result));
      assert.doesNotMatch(text(result), /still prepared/i, text(result));
    }
  });

  test("an invalid brief on a cancelled handover reports not-ready, not a brief refusal (story 3)", async () => {
    for (const agent of TICKET_OWNER_AGENTS) {
      const f = await start(agent);
      await prepare(f);
      const cancelled = await f.supervisor.callTool("subagent_handover", {
        action: "cancel",
        implementation: IMPL,
      });
      assert.equal(details(cancelled).status, "cancelled", text(cancelled));
      const result = await ready(f, `## Done\n\nx`);
      assert.equal(result.isError, true, text(result));
      assert.equal(details(result).code, "not-ready", text(result));
      assert.doesNotMatch(text(result), /still prepared/i, text(result));
    }
  });
});
