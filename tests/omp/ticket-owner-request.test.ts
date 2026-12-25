/**
 * Ticket #112 (Spec #108 stories 2, 3 — request half): every route that asks a
 * ticket owner for a checkpoint lists the six headings in order, the `None.`
 * rule, and asks for uncommitted changes under `In progress`; every other
 * owner keeps today's request text byte-for-byte.
 *
 * Seam: the fake omp host (`tests/omp/harness.ts`) driving the automatic
 * trigger, manual `prepare`, and the supervisor-succession follow-up.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, describe, test } from "node:test";

import { getSubagentActivityFile } from "../../src/core/activity.ts";
import {
  establishImplementation,
  ownerFromInput,
  readImplementation,
  type HandoverRecord,
  type ImplementationState,
} from "../../src/core/coordination.ts";
import { findChainForSession } from "../../src/core/succession.ts";
import { DEFAULT_SUCCESSION_THRESHOLD_TOKENS } from "../../src/omp/extension.ts";
import { successionScribePath } from "../../src/omp/hooks/succession-watch.ts";
import { TICKET_OWNER_BRIEF_SECTIONS } from "../../src/omp/ticket-owner-brief.ts";
import { createHarness, type FakeSession, type Harness, type SentMessage } from "./harness.ts";

const IMPL = "impl-1";
const REQUEST = "subagent_handover_request";
const harnesses: Harness[] = [];

afterEach(() => {
  for (const h of harnesses.splice(0)) h.dispose();
});

interface OwnerSpec {
  implementation: string;
  agent: string;
  session: string;
}

const TICKET: OwnerSpec = { implementation: "impl-ticket", agent: "mp-ticket-opus", session: "TicketOwner" };
const ORCH: OwnerSpec = { implementation: "impl-orch", agent: "mp-orchestrator", session: "Orch" };

function establish(h: Harness, supervisor: FakeSession, owner: FakeSession, spec: OwnerSpec): void {
  establishImplementation({
    coordinationDir: h.coordinationDir,
    implementationId: spec.implementation,
    supervisorSessionId: supervisor.sessionId,
    supervisorSessionFile: supervisor.sessionFile,
    owner: ownerFromInput(
      {
        generation: 1,
        name: owner.agentName,
        agent: spec.agent,
        runtimeId: owner.agentId,
        surface: owner.agentId,
        sessionFile: owner.sessionFile,
        sessionId: owner.sessionId,
        activityFile: getSubagentActivityFile(dirname(owner.sessionFile), owner.agentId),
        contextStateFile: null,
        task: "own the implementation",
        loadout: null,
        ownerIdentity: { agentId: owner.agentId, sessionFile: owner.sessionFile, runtimeId: "rt-owner" },
      },
      Date.now(),
    ),
  });
}

async function start(agent: string): Promise<{ h: Harness; main: FakeSession; owner: FakeSession }> {
  const h = await createHarness();
  harnesses.push(h);
  const main = await h.addSession({ id: "Main", kind: "main" });
  const owner = await h.addSession({ id: "Owner", kind: "sub", parent: main, agentName: agent });
  establish(h, main, owner, { implementation: IMPL, agent, session: "Owner" });
  return { h, main, owner };
}

function installScribe(h: Harness): void {
  mkdirSync(h.agentsDir, { recursive: true });
  writeFileSync(successionScribePath(h.agentsDir), "---\nname: succession-scribe\n---\n");
}

async function setupSuccession(
  specs: readonly OwnerSpec[],
): Promise<{ h: Harness; main: FakeSession; owners: Map<string, FakeSession> }> {
  const h = await createHarness();
  harnesses.push(h);
  installScribe(h);
  const main = await h.addSession({ id: "main", kind: "main" });
  main.setContextUsage({ tokens: DEFAULT_SUCCESSION_THRESHOLD_TOKENS, contextWindow: 200_000, percent: 63.5 });
  const owners = new Map<string, FakeSession>();
  for (const spec of specs) {
    const owner = await h.addSession({ id: spec.session, kind: "sub", parent: main, agentName: spec.agent });
    establish(h, main, owner, spec);
    owners.set(spec.implementation, owner);
  }
  return { h, main, owners };
}

function registry(h: Harness, implementation: string): ImplementationState {
  const state = readImplementation(h.coordinationDir, implementation);
  assert.ok(state, `registry ${implementation} exists`);
  return state;
}

function details(result: { details?: unknown }): Record<string, any> {
  return (result.details ?? {}) as Record<string, any>;
}

function followUps(session: FakeSession): SentMessage[] {
  return session.sent.filter(
    (sent) => sent.options?.deliverAs === "followUp" && sent.options?.triggerTurn === true,
  );
}

/** Drives a succession to the checkpoint follow-up for `specs`. */
async function driveSuccession(
  specs: readonly OwnerSpec[],
): Promise<{ h: Harness; main: FakeSession; checkpoint: string }> {
  const { h, main } = await setupSuccession(specs);
  await main.runCommand("succession");
  await main.fire("agent_end", {});
  main.tick();
  for (const spec of specs) {
    const prepared = await main.callTool("subagent_handover", {
      action: "prepare",
      implementation: spec.implementation,
      reason: "supervisor succession",
    });
    assert.equal(details(prepared).status, "prepared", JSON.stringify(prepared));
  }
  main.tick();
  const sends = followUps(main);
  assert.equal(sends.length, 2, "one prepare follow-up and one checkpoint follow-up");
  return { h, main, checkpoint: String(sends[1]?.message.content) };
}

/** One `write agent://…` checkpoint request chunk in a succession follow-up. */
function requestChunk(checkpoint: string, marker: string): string {
  const start = checkpoint.indexOf(marker);
  assert.ok(start >= 0, `marker present: ${marker}`);
  const bodyStart = start + marker.length;
  const next = checkpoint.indexOf("\n\nwrite agent://", bodyStart);
  const suffix = checkpoint.indexOf("\n\nThen wait for every owner's subagent_ready acknowledgement.", bodyStart);
  assert.ok(suffix > bodyStart, "follow-up carries its closing line");
  const end = next >= 0 && next < suffix ? next : suffix;
  return checkpoint.slice(bodyStart, end);
}

/** Today's ticket-owner checkpoint request text, pinned as a literal. */
function expectedOrchRequest(handover: HandoverRecord, reason?: string): string {
  return (
    `HANDOVER PREPARE ${handover.id} · generation ${handover.fromGeneration} → ${handover.toGeneration}.\n\n` +
    `Stop dispatching, resuming, integrating, or mutating implementation work. Write a concise durable checkpoint ` +
    `(stage, decisions, evidence paths, remaining work, live workers); it is persisted at ${handover.checkpointPath}. ` +
    `Acknowledge readiness by calling:\n` +
    `subagent_ready({ handover_id: "${handover.id}", generation: ${handover.fromGeneration}, checkpoint: "…", summary: "…", pending_work: "…" })\n\n` +
    `After acknowledging, end your turn and wait. Do not poll, and do not start new workers.` +
    (reason ? `\n\nReason: ${reason}` : "")
  );
}

/** Today's automatic-trigger request text, pinned as a literal. */
function expectedOrchTrigger(handover: HandoverRecord): string {
  const writesText = "(file writes are refused now)";
  return (
    `HANDOVER PREPARE ${handover.id} · generation ${handover.fromGeneration} → ${handover.toGeneration}.\n\n` +
    `Automatic managed handover: your estimated current context reached 127,000 tokens ` +
    `(threshold 127,000). Stop dispatching, resuming, integrating, or mutating implementation work. ` +
    `Write a concise durable checkpoint (stage, decisions, evidence paths, remaining work, live workers) ` +
    `as the checkpoint argument of subagent_ready; the tool persists it at ${handover.checkpointPath} ` +
    `${writesText}. Acknowledge readiness by calling:\n` +
    `subagent_ready({ handover_id: "${handover.id}", generation: ${handover.fromGeneration}, checkpoint: "…", summary: "…", pending_work: "…" })\n\n` +
    `After acknowledging, end your turn and wait. Do not poll. The supervisor commits a fresh-context ` +
    `generation ${handover.toGeneration} only after your acknowledgement, observed quiescence, and zero running workers.`
  );
}

/** Six headings in order, the `None.` rule, and uncommitted changes under `In progress`. */
function assertTicketOwnerBriefRequest(content: string, where: string): void {
  const positions = TICKET_OWNER_BRIEF_SECTIONS.map((section) => content.indexOf(`## ${section}`));
  assert.ok(positions.every((position) => position >= 0), `${where}: all six headings present:\n${content}`);
  for (let index = 1; index < positions.length; index += 1) {
    assert.ok(
      positions[index - 1]! < positions[index]!,
      `${where}: "${TICKET_OWNER_BRIEF_SECTIONS[index]}" follows "${TICKET_OWNER_BRIEF_SECTIONS[index - 1]}"`,
    );
  }
  assert.ok(content.includes("`None.`"), `${where}: states the None. rule:\n${content}`);
  assert.match(content, /nothing to report[^.]*None\./i, `${where}: says an empty section holds None.`);
  assert.match(content, /never leave a section empty|never left empty/i, `${where}: forbids empty sections`);
  assert.match(content, /uncommitted[^.]*\bIn progress\b/i, `${where}: asks for uncommitted changes under In progress`);
}

describe("ticket-owner checkpoint request across handover routes (stories 2, 3 request half)", () => {
  test("Story 3 (request half): the automatic trigger asks a ticket owner for the six-section brief", async () => {
    const { h, owner } = await start("mp-ticket-opus");
    owner.setContextUsage({ tokens: 127_000, contextWindow: 200_000, percent: 63.5 });
    await owner.fire("turn_end", {});

    const state = registry(h, IMPL);
    assert.equal(state.owner?.agent, "mp-ticket-opus");
    assert.equal(state.handover?.phase, "prepared");
    const sent = owner.sent.filter((entry) => entry.message.customType === REQUEST);
    assert.equal(sent.length, 1, "one self-steered request");
    assertTicketOwnerBriefRequest(String(sent[0]?.message.content), "automatic trigger");
  });

  test("Story 3 (request half): an mp-orchestrator automatic trigger keeps today's text byte-for-byte", async () => {
    const { h, owner } = await start("mp-orchestrator");
    owner.setContextUsage({ tokens: 127_000, contextWindow: 200_000, percent: 63.5 });
    await owner.fire("turn_end", {});

    const state = registry(h, IMPL);
    assert.equal(state.owner?.agent, "mp-orchestrator");
    const sent = owner.sent.filter((entry) => entry.message.customType === REQUEST);
    assert.equal(sent.length, 1);
    assert.equal(String(sent[0]?.message.content), expectedOrchTrigger(state.handover!));
  });

  test("Story 3 (request half): manual prepare asks a ticket owner for the six-section brief", async () => {
    const { h, main } = await start("mp-ticket-opus");
    const prepared = await main.callTool("subagent_handover", {
      action: "prepare",
      implementation: IMPL,
      reason: "context is large",
    });
    assert.equal(details(prepared).status, "prepared");
    const content = String(details(prepared).instruction.content);
    assert.ok(content.includes("Reason: context is large"));
    assertTicketOwnerBriefRequest(content, "manual prepare");
  });

  test("Story 3 (request half): manual prepare for an mp-orchestrator keeps today's text byte-for-byte", async () => {
    const { h, main } = await start("mp-orchestrator");
    const prepared = await main.callTool("subagent_handover", {
      action: "prepare",
      implementation: IMPL,
      reason: "context is large",
    });
    assert.equal(details(prepared).status, "prepared");
    const content = String(details(prepared).instruction.content);
    assert.equal(content, expectedOrchRequest(registry(h, IMPL).handover!, "context is large"));
  });

  test("Story 3 (request half): the succession follow-up asks a ticket owner for the brief and keeps the mp-orchestrator owner's text", async () => {
    const { h, checkpoint } = await driveSuccession([TICKET, ORCH]);

    const ticketRequest = requestChunk(checkpoint, "write agent://TicketOwner\n");
    assertTicketOwnerBriefRequest(ticketRequest, "succession follow-up");
    const orchRequest = requestChunk(checkpoint, "write agent://Orch\n");
    assert.equal(
      orchRequest,
      expectedOrchRequest(registry(h, ORCH.implementation).handover!, "supervisor succession"),
    );
  });

  test("Story 3 (request half): a succession follow-up with only an mp-orchestrator owner keeps today's text byte-for-byte", async () => {
    const { h, main, checkpoint } = await driveSuccession([ORCH]);
    const chain = findChainForSession(h.coordinationDir, main.sessionId);
    assert.ok(chain, "the supervisor heads a chain");
    const orchRequest = expectedOrchRequest(registry(h, ORCH.implementation).handover!, "supervisor succession");
    assert.equal(
      checkpoint,
      `Succession is preparing (chain "${chain}"). Send each checkpoint request once with the exact write:\n\n` +
        `write agent://Orch\n${orchRequest}` +
        "\n\nThen wait for every owner's subagent_ready acknowledgement.",
    );
  });
});
