/**
 * S2-03: the succession scribe and the succession brief (Spec #44 stories 15,
 * 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 34).
 *
 * Seam (user-confirmed): the `tests/omp/harness.ts` fake host. Registries are
 * built through `src/core`; the drive to `briefing` runs through the product's
 * own `/succession` command and `subagent_handover` tool. The harness clock is
 * `Date.now`, so elapsed time is faked by backdating `scribe.taskIssuedAt`
 * through `mutateSuccessionRecord`, as the ready-timeout tests do.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, dirname } from "node:path";
import { afterEach, describe, test } from "node:test";

import {
  establishImplementation,
  ownerFromInput,
  readImplementation,
  recordStopShutdown,
  requestStop,
  type ImplementationState,
} from "../../src/core/coordination.ts";
import {
  armSuccession,
  createChain,
  findChainForSession,
  mutateSuccessionRecord,
  readSuccessionRecord,
  successionTermDir,
  type SuccessionRecord,
} from "../../src/core/succession.ts";
import { DEFAULT_SUCCESSION_THRESHOLD_TOKENS } from "../../src/omp/extension.ts";
import type { ToolResult } from "../../src/omp/host.ts";
import {
  BRIEF_SECTIONS,
  CHECKPOINT_BRIEF_SECTIONS,
  briefPath,
  checkBrief,
  snapshotDir,
  writeImplementationSnapshots,
} from "../../src/omp/succession-brief.ts";
import { successionScribePath } from "../../src/omp/hooks/succession-watch.ts";
import { scribeTimedOut } from "../../src/omp/succession-run.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";

const SCRIBE_AGENT = "succession-scribe";
const MAIN = "main";
const THRESHOLD = DEFAULT_SUCCESSION_THRESHOLD_TOKENS;

interface OwnerSpec {
  implementation: string;
  agent: string;
  session: string;
}

const ORCH: OwnerSpec = { implementation: "impl-1", agent: "mp-orchestrator", session: "Orch" };
const STOPPED: OwnerSpec = { implementation: "impl-2", agent: "mp-orchestrator", session: "Stopped" };

const harnesses: Harness[] = [];

afterEach(() => {
  for (const h of harnesses.splice(0)) h.dispose();
});

function installScribe(h: Harness): void {
  mkdirSync(h.agentsDir, { recursive: true });
  writeFileSync(successionScribePath(h.agentsDir), "---\nname: succession-scribe\ntools: read, grep, glob, write\n---\n");
}

function establish(h: Harness, supervisor: FakeSession, owner: FakeSession, spec: OwnerSpec): ImplementationState {
  return establishImplementation({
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
        activityFile: null,
        contextStateFile: null,
        task: "own the implementation",
        loadout: null,
        ownerIdentity: { agentId: owner.agentId, sessionFile: owner.sessionFile, runtimeId: "rt-owner" },
      },
      Date.now(),
    ),
  });
}

async function setup(
  specs: readonly OwnerSpec[] = [ORCH],
): Promise<{ h: Harness; main: FakeSession; otherMain: FakeSession; owners: Map<string, FakeSession> }> {
  const h = await createHarness();
  harnesses.push(h);
  installScribe(h);
  const main = await h.addSession({ id: MAIN, kind: "main" });
  main.setContextUsage({ tokens: THRESHOLD, contextWindow: 200_000, percent: 63.5 });
  const otherMain = await h.addSession({ id: "other-main", kind: "main" });
  const owners = new Map<string, FakeSession>();
  for (const spec of specs) {
    const owner = await h.addSession({ id: spec.session, kind: "sub", parent: main, agentName: spec.agent });
    establish(h, main, owner, spec);
    owners.set(spec.implementation, owner);
  }
  return { h, main, otherMain, owners };
}

function chainOf(h: Harness, session: FakeSession): string {
  const chain = findChainForSession(h.coordinationDir, session.sessionId);
  assert.ok(chain, "the session heads a chain");
  return chain;
}

function recordOf(h: Harness, session: FakeSession): SuccessionRecord {
  const record = readSuccessionRecord(h.coordinationDir, chainOf(h, session));
  assert.ok(record, "the chain has a record");
  return record;
}

function registry(h: Harness, implementation: string): ImplementationState {
  const state = readImplementation(h.coordinationDir, implementation);
  assert.ok(state, `registry ${implementation} exists`);
  return state;
}

function followUps(session: FakeSession) {
  return session.sent.filter(
    (sent) => sent.options?.deliverAs === "followUp" && sent.options?.triggerTurn === true,
  );
}

function text(result: ToolResult): string {
  return result.content.map((entry) => entry.text).join("\n");
}

function details(result: ToolResult): Record<string, any> {
  return (result.details ?? {}) as Record<string, any>;
}

function briefMarkdown(sections: readonly string[] = BRIEF_SECTIONS): string {
  return sections.map((section) => `## ${section}\n\n${section} content.`).join("\n\n");
}

function checkpointMarkdown(sections: readonly string[] = CHECKPOINT_BRIEF_SECTIONS): string {
  return sections.map((section) => `## ${section}\n\n${section} content.`).join("\n\n");
}

function scribeTaskCalls(session: FakeSession): { agent: string; task: string }[] {
  const calls: { agent: string; task: string }[] = [];
  for (const sent of followUps(session)) {
    for (const match of sent.message.content.matchAll(/^task (\{.*\})$/gm)) {
      const parsed = JSON.parse(match[1]!) as { agent?: unknown; task?: unknown };
      if (parsed.agent === SCRIBE_AGENT && typeof parsed.task === "string") {
        calls.push({ agent: SCRIBE_AGENT, task: parsed.task });
      }
    }
  }
  return calls;
}

function backdateScribe(h: Harness, chain: string, elapsedMs: number): void {
  mutateSuccessionRecord<void>(h.coordinationDir, chain, (record) => {
    assert.ok(record.succession?.scribe, "the scribe was claimed");
    return {
      result: undefined,
      record: {
        ...record,
        succession: {
          ...record.succession,
          scribe: { ...record.succession.scribe, taskIssuedAt: Date.now() - elapsedMs },
        },
      },
    };
  });
}

function backdateBriefingAt(h: Harness, chain: string, elapsedMs: number): void {
  mutateSuccessionRecord<void>(h.coordinationDir, chain, (record) => {
    assert.ok(record.succession?.briefingAt != null, "the attempt entered briefing");
    return {
      result: undefined,
      record: {
        ...record,
        succession: { ...record.succession, briefingAt: Date.now() - elapsedMs },
      },
    };
  });
}

/** Drive one running owner from an armed attempt to the `briefing` state. */
async function driveToBriefing(
  h: Harness,
  main: FakeSession,
  owners: Map<string, FakeSession>,
): Promise<{ chain: string; checkpoint: string }> {
  await main.fire("agent_end", {});
  main.tick();
  assert.equal(recordOf(h, main).succession?.state, "preparing");

  const prepared = await main.callTool("subagent_handover", {
    action: "prepare",
    implementation: ORCH.implementation,
    reason: "supervisor succession",
  });
  assert.equal(details(prepared).status, "prepared", text(prepared));
  main.tick();

  const attempt = recordOf(h, main).succession;
  assert.ok(attempt?.handovers[0], "the handover is recorded");
  const owner = owners.get(ORCH.implementation)!;
  await owner.callTool("subagent_ready", {
    handover_id: attempt.handovers[0]!.handoverId,
    generation: 1,
    checkpoint: "# owner checkpoint",
  });
  main.tick();
  assert.equal(recordOf(h, main).succession?.state, "briefing");

  const checkpoint = registry(h, ORCH.implementation).handover?.checkpointPath;
  assert.ok(checkpoint, "the acknowledged checkpoint path is recorded");
  return { chain: chainOf(h, main), checkpoint };
}

/**
 * Arm and drive one running owner to `briefing`, then run the briefing tick
 * that writes snapshots, removes any stale brief and sends the scribe task.
 */
async function reachBriefing(
  h: Harness,
  main: FakeSession,
  owners: Map<string, FakeSession>,
): Promise<{ chain: string; checkpoint: string }> {
  await main.runCommand("succession");
  const result = await driveToBriefing(h, main, owners);
  main.tick();
  return result;
}

async function spawnScribe(h: Harness, main: FakeSession, id = "Scribe"): Promise<FakeSession> {
  assert.equal(await main.fire("before_subagent_spawn", { agent: SCRIBE_AGENT }), undefined);
  return h.addSession({ id: `${MAIN}.${id}`, kind: "sub", parent: main, agentName: SCRIBE_AGENT });
}

/**
 * Seed a plain attempt through core for a main session with no registry
 * (ticket #82): `createChain` then `armSuccession` with the plain form. Ticket
 * #81 owns the user-facing way to pick the form, so this bypass is the test
 * seam.
 */
function seedPlainAttempt(h: Harness, main: FakeSession): string {
  const supervisor = { sessionId: main.sessionId, sessionFile: main.sessionFile };
  const chain = createChain({ coordinationDir: h.coordinationDir, supervisor }).chain;
  armSuccession({
    coordinationDir: h.coordinationDir,
    chain,
    supervisor,
    reason: "command",
    form: "plain",
  });
  return chain;
}

/**
 * Drive a registry-less plain attempt from armed to briefing. With zero
 * targets the first tick moves straight from armed to briefing, so no
 * intermediate `preparing` state is asserted.
 */
async function drivePlainToBriefing(h: Harness, main: FakeSession): Promise<string> {
  const chain = seedPlainAttempt(h, main);
  await main.fire("agent_end", {});
  main.tick();
  assert.equal(recordOf(h, main).succession?.state, "briefing");
  return chain;
}

function toolCall(session: FakeSession, toolName: string, input: Record<string, unknown>) {
  return session.fire("tool_call", { toolName, toolCallId: `tc-${toolName}`, input });
}

describe("brief section check (story 24)", () => {
  test("checkBrief accepts the five sections in order and names each one that is missing", () => {
    assert.deepEqual(checkBrief(briefMarkdown(), "managed"), { ok: true });
    for (const missing of BRIEF_SECTIONS) {
      const without = BRIEF_SECTIONS.filter((section) => section !== missing);
      assert.deepEqual(checkBrief(briefMarkdown(without), "managed"), { ok: false, missing: [missing] }, missing);
    }
    const reordered = [...BRIEF_SECTIONS];
    [reordered[0], reordered[1]] = [reordered[1]!, reordered[0]!];
    assert.deepEqual(checkBrief(briefMarkdown(reordered), "managed"), { ok: false, missing: [BRIEF_SECTIONS[1]] });
    assert.deepEqual(
      checkBrief(`# Title\n\n${briefMarkdown()}\n\n## Extra\n\nignored`, "managed"),
      { ok: false, missing: [], unexpected: ["extra"] },
      "no other ## heading is accepted",
    );
    assert.deepEqual(
      checkBrief(`${briefMarkdown()}\n\n### Note\n\nignored`, "managed"),
      { ok: true },
      "a deeper heading is not a brief section",
    );
    const caseFolded = BRIEF_SECTIONS.map((section) => `##   ${section.toLowerCase()}   `).join("\n");
    assert.deepEqual(checkBrief(caseFolded, "managed"), { ok: true });
  });

  test("writeImplementationSnapshots overwrites and removes only stale snapshots in the term directory (story 20)", async () => {
    const { h, main } = await setup([ORCH, STOPPED]);
    await main.runCommand("succession");
    const orch = registry(h, ORCH.implementation);
    const stopped = registry(h, STOPPED.implementation);
    const termDir = successionTermDir(h.coordinationDir, chainOf(h, main), 1);
    mkdirSync(termDir, { recursive: true });
    const unrelated = join(termDir, "notes.md");
    writeFileSync(unrelated, "keep me");

    const written = writeImplementationSnapshots({
      coordinationDir: h.coordinationDir,
      chain: chainOf(h, main),
      term: 1,
      states: [orch, stopped],
      statusText: () => "status text",
    });
    assert.equal(written.length, 2);
    assert.ok(existsSync(join(snapshotDir(h.coordinationDir, chainOf(h, main), 1), "impl-2.md")));

    writeImplementationSnapshots({
      coordinationDir: h.coordinationDir,
      chain: chainOf(h, main),
      term: 1,
      states: [orch],
      statusText: () => "fresh status",
    });
    const implDir = snapshotDir(h.coordinationDir, chainOf(h, main), 1);
    assert.equal(existsSync(join(implDir, "impl-2.md")), false, "the stale snapshot is removed");
    assert.match(readFileSync(join(implDir, "impl-1.md"), "utf8"), /fresh status/);
    assert.equal(readFileSync(unrelated, "utf8"), "keep me", "nothing outside the implementations directory is deleted");
  });
});

describe("checkpoint-form brief check (stories 7, 9)", () => {
  test("a plain brief accepts exactly the Checkpoint headings, case- and whitespace-insensitively", () => {
    assert.deepEqual(CHECKPOINT_BRIEF_SECTIONS, [
      "What exists now",
      "What changed",
      "What we learned",
      "Corrections",
      "Spend",
      "Time",
      "ETA was / now",
      "Acceptance check",
      "Decisions made",
      "Questions for you",
      "Next Stage",
    ]);
    assert.deepEqual(checkBrief(checkpointMarkdown(), "plain"), { ok: true });
    const folded = CHECKPOINT_BRIEF_SECTIONS.map((section) => `##   ${section.toLowerCase()}   `).join("\n");
    assert.deepEqual(checkBrief(folded, "plain"), { ok: true }, "case and outer whitespace are ignored");
    const spaced = CHECKPOINT_BRIEF_SECTIONS.map((section) => `##  ${section.replace(/ /g, "   ")}  `).join("\n");
    assert.deepEqual(checkBrief(spaced, "plain"), { ok: true }, "inner whitespace is collapsed");
    assert.deepEqual(
      checkBrief(`# Title\n\n${checkpointMarkdown()}\n\n### Note`, "plain"),
      { ok: true },
      "deeper and shallower headings are not sections",
    );
  });

  test("a plain brief rejects the GRILL spelling `ETA was-now`", () => {
    const wrong = checkpointMarkdown().replace("## ETA was / now", "## ETA was-now");
    assert.deepEqual(checkBrief(wrong, "plain"), {
      ok: false,
      missing: ["ETA was / now"],
      unexpected: ["eta was-now"],
    });
  });

  test("a plain brief names each single missing heading and the section a reorder displaces", () => {
    for (const missing of CHECKPOINT_BRIEF_SECTIONS) {
      const without = CHECKPOINT_BRIEF_SECTIONS.filter((section) => section !== missing);
      assert.deepEqual(
        checkBrief(checkpointMarkdown(without), "plain"),
        { ok: false, missing: [missing] },
        missing,
      );
    }
    const reordered = [...CHECKPOINT_BRIEF_SECTIONS];
    [reordered[0], reordered[1]] = [reordered[1]!, reordered[0]!];
    assert.deepEqual(checkBrief(checkpointMarkdown(reordered), "plain"), {
      ok: false,
      missing: [CHECKPOINT_BRIEF_SECTIONS[1]],
    });
  });

  test("a plain brief reports an extra or repeated ## heading as unexpected", () => {
    assert.deepEqual(checkBrief(`${checkpointMarkdown()}\n\n## Extra`, "plain"), {
      ok: false,
      missing: [],
      unexpected: ["extra"],
    });
    assert.deepEqual(checkBrief(`${checkpointMarkdown()}\n\n## Spend`, "plain"), {
      ok: false,
      missing: [],
      unexpected: ["spend", "spend"],
    });
  });

  test("the managed and Checkpoint forms reject each other's headings", () => {
    assert.deepEqual(checkBrief(briefMarkdown(), "plain"), {
      ok: false,
      missing: CHECKPOINT_BRIEF_SECTIONS,
      unexpected: BRIEF_SECTIONS.map((section) => section.toLowerCase()),
    });
    assert.deepEqual(checkBrief(checkpointMarkdown(), "managed"), {
      ok: false,
      missing: BRIEF_SECTIONS,
      unexpected: CHECKPOINT_BRIEF_SECTIONS.map((section) => section.toLowerCase()),
    });
  });
});

describe("plain attempt briefing (stories 8, 9)", () => {
  test("a plain attempt sends the five-line Checkpoint scribe task with no snapshot or checkpoint line", async () => {
    const h = await createHarness();
    harnesses.push(h);
    installScribe(h);
    const main = await h.addSession({ id: MAIN, kind: "main" });
    const chain = await drivePlainToBriefing(h, main);
    const stale = briefPath(h.coordinationDir, chain, 1);
    mkdirSync(dirname(stale), { recursive: true });
    writeFileSync(stale, "stale managed brief");

    main.tick();

    const attempt = recordOf(h, main).succession;
    assert.equal(attempt?.form, "plain");
    assert.equal(attempt?.steps.includes("scribe"), true, "the scribe step marker precedes the call");
    const calls = scribeTaskCalls(main);
    assert.equal(calls.length, 1, "one scribe task call");
    assert.equal(
      calls[0]!.task,
      [
        `Write the succession brief for chain "${chain}", term 1.`,
        "Brief form: checkpoint",
        `Brief path: ${briefPath(h.coordinationDir, chain, 1)}`,
        `Supervisor session file: ${main.sessionFile}`,
        `Working directory: ${h.root}`,
      ].join("\n"),
    );
    assert.ok(!calls[0]!.task.includes("Snapshot directory:"), "no snapshot line");
    assert.ok(!calls[0]!.task.includes("Owner checkpoints:"), "no owner checkpoint line");
    assert.equal(existsSync(stale), false, "the stale brief is removed before the task");
    const snapshots = snapshotDir(h.coordinationDir, chain, 1);
    assert.ok(existsSync(snapshots), "the snapshot directory is written for both forms");
    assert.deepEqual(readdirSync(snapshots), [], "a plain attempt has no implementation snapshots");

    main.tick();
    assert.equal(scribeTaskCalls(main).length, 1, "the task is sent once per attempt");
  });

  test("a plain brief missing a Checkpoint heading fails at the launch tick naming it", async () => {
    const h = await createHarness();
    harnesses.push(h);
    installScribe(h);
    const main = await h.addSession({ id: MAIN, kind: "main" });
    const chain = await drivePlainToBriefing(h, main);
    main.tick();
    await spawnScribe(h, main);
    const withoutTime = CHECKPOINT_BRIEF_SECTIONS.filter((section) => section !== "Time");
    writeFileSync(briefPath(h.coordinationDir, chain, 1), checkpointMarkdown(withoutTime));

    main.tick();

    const failed = recordOf(h, main).succession;
    assert.equal(failed?.state, "failed");
    assert.match(failed?.failure ?? "", /missing required section\(s\): Time/);
    const errors = main.notifies.filter((notice) => notice.type === "error");
    assert.equal(errors.length, 1);
    assert.match(errors[0]!.message, /Time/);
    assert.equal(failed?.tokenDigest, null, "no token is issued");
    assert.equal(failed?.pane, null, "no pane is recorded");
    assert.deepEqual(
      main.execCalls.filter((call) => call.command === "tmux"),
      [],
      "no tmux command runs",
    );
  });

  test("a plain brief with an extra ## heading fails naming it as unexpected", async () => {
    const h = await createHarness();
    harnesses.push(h);
    installScribe(h);
    const main = await h.addSession({ id: MAIN, kind: "main" });
    const chain = await drivePlainToBriefing(h, main);
    main.tick();
    await spawnScribe(h, main);
    writeFileSync(briefPath(h.coordinationDir, chain, 1), `${checkpointMarkdown()}\n\n## Extras`);

    main.tick();

    const failed = recordOf(h, main).succession;
    assert.equal(failed?.state, "failed");
    assert.match(failed?.failure ?? "", /unexpected heading\(s\): extras/);
    assert.equal(failed?.tokenDigest, null);
    assert.deepEqual(
      main.execCalls.filter((call) => call.command === "tmux"),
      [],
    );
  });

  test("a correct plain brief moves the attempt to launching", async () => {
    const savedTmux = process.env.TMUX;
    const savedPane = process.env.TMUX_PANE;
    process.env.TMUX = "/tmp/tmux-test/default,1,0";
    process.env.TMUX_PANE = "%1";
    try {
      const h = await createHarness();
      harnesses.push(h);
      installScribe(h);
      const main = await h.addSession({ id: MAIN, kind: "main" });
      const chain = await drivePlainToBriefing(h, main);
      main.tick();
      await spawnScribe(h, main);
      writeFileSync(briefPath(h.coordinationDir, chain, 1), checkpointMarkdown());

      main.setCurrentModel({ provider: "deepseek", id: "flash" });
      main.queueExecResult({ stdout: "%9\n", stderr: "", code: 0, killed: false });
      main.tick();
      assert.equal(recordOf(h, main).succession?.state, "launching");
    } finally {
      if (savedTmux === undefined) delete process.env.TMUX;
      else process.env.TMUX = savedTmux;
      if (savedPane === undefined) delete process.env.TMUX_PANE;
      else process.env.TMUX_PANE = savedPane;
    }
  });

  test("a completed scribe with a valid plain brief keeps the attempt in briefing", async () => {
    const h = await createHarness();
    harnesses.push(h);
    installScribe(h);
    const main = await h.addSession({ id: MAIN, kind: "main" });
    const chain = await drivePlainToBriefing(h, main);
    main.tick();
    const scribe = await spawnScribe(h, main);
    writeFileSync(briefPath(h.coordinationDir, chain, 1), checkpointMarkdown());

    h.emitLifecycle(scribe, "completed");
    await Promise.resolve();

    const attempt = recordOf(h, main).succession;
    assert.equal(attempt?.state, "briefing");
    assert.equal(attempt?.failure, null, "a valid Checkpoint brief writes no failure");
  });

  test("a completed scribe without a valid Checkpoint brief takes the failure path", async () => {
    const h = await createHarness();
    harnesses.push(h);
    installScribe(h);
    const main = await h.addSession({ id: MAIN, kind: "main" });
    const chain = await drivePlainToBriefing(h, main);
    main.tick();
    const scribe = await spawnScribe(h, main);
    writeFileSync(briefPath(h.coordinationDir, chain, 1), briefMarkdown());

    h.emitLifecycle(scribe, "completed");
    await Promise.resolve();

    const failed = recordOf(h, main).succession;
    assert.equal(failed?.state, "failed");
    assert.match(failed?.failure ?? "", /completed/);
  });
});

describe("entering briefing (stories 15, 17, 20, 25)", () => {
  test("writes one snapshot per implementation and sends exactly one scribe task call", async () => {
    const { h, main, owners } = await setup([ORCH, STOPPED]);
    requestStop({
      coordinationDir: h.coordinationDir,
      implementationId: STOPPED.implementation,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      isSubagentProcess: false,
    });
    recordStopShutdown({ coordinationDir: h.coordinationDir, implementationId: STOPPED.implementation, state: "sending" });
    recordStopShutdown({ coordinationDir: h.coordinationDir, implementationId: STOPPED.implementation, state: "delivered" });

    const { chain, checkpoint } = await reachBriefing(h, main, owners);
    const attempt = recordOf(h, main).succession;
    assert.equal(attempt?.state, "briefing");
    assert.deepEqual(attempt?.identityOnly, [STOPPED.implementation]);

    const implDir = snapshotDir(h.coordinationDir, chain, 1);
    const orchSnapshot = join(implDir, `${ORCH.implementation}.md`);
    const stoppedSnapshot = join(implDir, `${STOPPED.implementation}.md`);
    assert.ok(orchSnapshot.startsWith(h.coordinationDir), "snapshots live under the coordination directory");
    assert.ok(orchSnapshot.includes(join("successions", chain, "1", "implementations")));
    assert.ok(existsSync(orchSnapshot), "the prepared implementation has a snapshot");
    assert.ok(existsSync(stoppedSnapshot), "the identity-only implementation has a snapshot");
    const orchText = readFileSync(orchSnapshot, "utf8");
    assert.match(orchText, /Implementation impl-1: handover prepared/);
    assert.ok(orchText.includes(attempt!.handovers[0]!.handoverId), "the snapshot names the handover id");
    assert.ok(orchText.includes(checkpoint), "the snapshot names the owner checkpoint path");
    assert.match(orchText, /Owed: commit handover/);
    assert.match(readFileSync(stoppedSnapshot, "utf8"), /Owed: identity only/);

    const calls = scribeTaskCalls(main);
    assert.equal(calls.length, 1, "exactly one scribe task call");
    const task = calls[0]!.task;
    assert.ok(task.includes(briefPath(h.coordinationDir, chain, 1)), task);
    assert.ok(task.includes(implDir), task);
    assert.ok(task.includes(checkpoint), task);
    assert.ok(task.includes(main.sessionFile), task);

    main.tick();
    assert.equal(scribeTaskCalls(main).length, 1, "the task call is sent once per attempt");
  });
});

describe("scribe spawn guard and binding (stories 16, 17)", () => {
  test("only the briefing chain's main session spawns the scribe, and only once", async () => {
    const { h, main, otherMain, owners } = await setup();
    const { chain } = await reachBriefing(h, main, owners);

    const foreign = await otherMain.fire("before_subagent_spawn", { agent: SCRIBE_AGENT });
    assert.equal(foreign?.block, true, "another session's scribe spawn is refused");
    assert.match(foreign!.reason, /succession-scribe/);

    assert.equal(await main.fire("before_subagent_spawn", { agent: SCRIBE_AGENT }), undefined);
    const claimed = recordOf(h, main).succession?.scribe;
    assert.ok(claimed, "the spawn claim is durable");
    assert.ok(typeof claimed.taskIssuedAt === "number");
    assert.equal(claimed.sessionFile, null);
    assert.equal(claimed.agentId, null);

    const second = await main.fire("before_subagent_spawn", { agent: SCRIBE_AGENT });
    assert.equal(second?.block, true, "a second scribe spawn is refused");
    assert.match(second!.reason, /already/);

    assert.equal(await main.fire("before_subagent_spawn", { agent: "mp-worker" }), undefined, "other agents are untouched");
    assert.equal(await otherMain.fire("before_subagent_spawn", { agent: "mp-worker" }), undefined);

    mutateSuccessionRecord<void>(h.coordinationDir, chain, (record) => {
      assert.ok(record.succession);
      return {
        result: undefined,
        record: {
          ...record,
          succession: { ...record.succession, state: "preparing", scribe: null },
        },
      };
    });
    const outside = await main.fire("before_subagent_spawn", { agent: SCRIBE_AGENT });
    assert.equal(outside?.block, true, "a scribe spawn outside briefing is refused");
    assert.match(outside!.reason, /briefing/);
  });

  test("the first scribe session of the supervisor's artifacts directory binds once", async () => {
    const { h, main, owners } = await setup();
    await reachBriefing(h, main, owners);
    const scribe = await spawnScribe(h, main);
    const bound = recordOf(h, main).succession?.scribe;
    assert.equal(bound?.sessionFile, scribe.sessionFile);
    assert.equal(bound?.agentId, scribe.agentId);

    const second = await h.addSession({ id: `${MAIN}.Second`, kind: "sub", parent: main, agentName: SCRIBE_AGENT });
    assert.notEqual(second.sessionFile, scribe.sessionFile);
    assert.equal(recordOf(h, main).succession?.scribe?.sessionFile, scribe.sessionFile, "the first binding wins");
    assert.equal(recordOf(h, main).succession?.scribe?.agentId, scribe.agentId);
  });
});

describe("the bound scribe's write fence (story 18)", () => {
  test("allows reads and the brief write, refuses every other mutation", async () => {
    const { h, main, owners } = await setup();
    const { chain } = await reachBriefing(h, main, owners);
    const scribe = await spawnScribe(h, main);
    const brief = briefPath(h.coordinationDir, chain, 1);
    const implDir = snapshotDir(h.coordinationDir, chain, 1);

    for (const toolName of ["read", "grep", "glob", "wait"]) {
      assert.equal(await toolCall(scribe, toolName, { path: brief }), undefined, `${toolName} is allowed`);
    }
    assert.equal(await toolCall(scribe, "write", { path: brief, content: briefMarkdown() }), undefined);
    assert.equal(
      await toolCall(scribe, "write", { path: relative(h.root, brief), content: briefMarkdown() }),
      undefined,
      "a relative path that resolves to the brief is allowed",
    );
    assert.equal(
      await toolCall(scribe, "write", { path: "xd://read", content: JSON.stringify({ path: brief }) }),
      undefined,
      "write xd://read is a read",
    );

    const repoFile = join(h.root, "repo-file.md");
    for (const [label, response] of [
      ["a repository file", await toolCall(scribe, "write", { path: repoFile, content: "x" })],
      ["the snapshot directory", await toolCall(scribe, "write", { path: join(implDir, "impl-1.md"), content: "x" })],
      [
        "the registry",
        await toolCall(scribe, "write", {
          path: join(h.coordinationDir, "implementations", ORCH.implementation, "record.json"),
          content: "x",
        }),
      ],
      ["edit even to the brief", await toolCall(scribe, "edit", { path: brief, old_string: "a", new_string: "b" })],
      ["bash", await toolCall(scribe, "bash", { command: "rm -rf ." })],
      ["task", await toolCall(scribe, "task", { agent: "mp-worker", task: "x" })],
      [
        "an xd:// extension write",
        await toolCall(scribe, "write", {
          path: "xd://subagent_handover",
          content: JSON.stringify({ action: "stop", implementation: ORCH.implementation }),
        }),
      ],
    ] as const) {
      assert.equal(response?.block, true, `${label} is refused`);
      assert.ok(response!.reason.includes(brief), `${label} names the brief path: ${response!.reason}`);
    }

    const bystander = await h.addSession({ id: "Bystander", kind: "sub", parent: main });
    assert.equal(await toolCall(bystander, "write", { path: repoFile, content: "x" }), undefined, "other sessions are untouched");
  });

  test("a succession-scribe session with no session file is refused every mutation", async () => {
    const { h, main } = await setup();
    const unpersisted = await h.addSession({
      id: `${MAIN}.NoFile`,
      kind: "sub",
      parent: main,
      agentName: SCRIBE_AGENT,
    });
    unpersisted.ctx.sessionManager.getSessionFile = () => undefined;

    assert.equal(await toolCall(unpersisted, "read", { path: h.root }), undefined, "reads stay available");
    const blocked = await toolCall(unpersisted, "write", { path: join(h.root, "repo-file.md"), content: "x" });
    assert.equal(blocked?.block, true, "a mutation without a session file is refused");
    assert.match(blocked!.reason, /not bound/);
  });

  test("an unbound succession-scribe session is refused every mutation", async () => {
    const { h, main, owners } = await setup();
    await reachBriefing(h, main, owners);
    const unbound = await h.addSession({
      id: `${MAIN}.Unbound`,
      kind: "sub",
      parent: main,
      agentName: SCRIBE_AGENT,
    });
    assert.equal(recordOf(h, main).succession?.scribe, null, "no spawn claimed the scribe");

    assert.equal(await toolCall(unbound, "read", { path: h.root }), undefined, "reads stay available");
    const blocked = await toolCall(unbound, "write", { path: join(h.root, "repo-file.md"), content: "x" });
    assert.equal(blocked?.block, true, "an unbound scribe write is refused");
    assert.match(blocked!.reason, /not bound/);

    const bystander = await h.addSession({ id: "OtherBystander", kind: "sub", parent: main });
    assert.equal(
      await toolCall(bystander, "write", { path: join(h.root, "other.md"), content: "x" }),
      undefined,
      "other sessions are untouched",
    );
  });
});

describe("the brief check drives the attempt (stories 19–24)", () => {
  test("a full brief moves the attempt to launching", async () => {
    const savedTmux = process.env.TMUX;
    const savedPane = process.env.TMUX_PANE;
    process.env.TMUX = "/tmp/tmux-test/default,1,0";
    process.env.TMUX_PANE = "%1";
    try {
      const { h, main, owners } = await setup();
      const { chain } = await reachBriefing(h, main, owners);
      await spawnScribe(h, main);
      writeFileSync(briefPath(h.coordinationDir, chain, 1), briefMarkdown());

      main.setCurrentModel({ provider: "deepseek", id: "flash" });
      main.queueExecResult({ stdout: "%9\n", stderr: "", code: 0, killed: false });
      main.tick();
      assert.equal(recordOf(h, main).succession?.state, "launching");
      assert.ok(recordOf(h, main).succession?.scribe?.sessionFile, "the scribe binding stays on the attempt");
    } finally {
      if (savedTmux === undefined) delete process.env.TMUX;
      else process.env.TMUX = savedTmux;
      if (savedPane === undefined) delete process.env.TMUX_PANE;
      else process.env.TMUX_PANE = savedPane;
    }
  });

  test("re-arming after a failed brief deletes the stale brief before the next scribe task", async () => {
    const { h, main, owners } = await setup();
    const { chain } = await reachBriefing(h, main, owners);
    await spawnScribe(h, main);
    const brief = briefPath(h.coordinationDir, chain, 1);
    const withoutNextStep = BRIEF_SECTIONS.filter((section) => section !== "Next step");
    writeFileSync(brief, briefMarkdown(withoutNextStep));

    main.tick();
    assert.equal(recordOf(h, main).succession?.state, "failed");
    assert.ok(existsSync(brief), "the failed attempt leaves its brief on disk");

    await main.runCommand("succession");
    assert.equal(recordOf(h, main).succession?.state, "armed");
    await driveToBriefing(h, main, owners);
    assert.equal(recordOf(h, main).succession?.state, "briefing");
    assert.ok(existsSync(brief), "the transition tick does not touch the brief yet");

    main.tick();
    assert.equal(existsSync(brief), false, "the stale brief is removed before the scribe task");
    assert.equal(
      recordOf(h, main).succession?.state,
      "briefing",
      "the stale brief neither launches nor fails the new attempt",
    );
    assert.equal(scribeTaskCalls(main).length, 2, "each attempt sends its own scribe task");
  });

  test("a brief missing a section fails the attempt naming it and restores the old supervisor", async () => {
    const { h, main, owners } = await setup();
    const { chain } = await reachBriefing(h, main, owners);
    await spawnScribe(h, main);
    const withoutNextStep = BRIEF_SECTIONS.filter((section) => section !== "Next step");
    writeFileSync(briefPath(h.coordinationDir, chain, 1), briefMarkdown(withoutNextStep));

    main.tick();
    const failed = recordOf(h, main).succession;
    assert.equal(failed?.state, "failed");
    assert.match(failed?.failure ?? "", /Next step/);
    assert.equal(registry(h, ORCH.implementation).handover?.phase, "cancelled");
    assert.equal(registry(h, ORCH.implementation).owner?.status, "active", "the old supervisor keeps authority");
    assert.equal(registry(h, ORCH.implementation).execution.state, "running");
    const errors = main.notifies.filter((notice) => notice.type === "error");
    assert.equal(errors.length, 1);
    assert.match(errors[0]!.message, /Next step/);
  });
});

describe("scribe timeout and lifecycle (story 34)", () => {
  test("the brief deadline trips at exactly 600 000 ms", () => {
    assert.equal(scribeTimedOut(600_000, 0), true);
    assert.equal(scribeTimedOut(599_999, 0), false);
  });

  test("600 s in briefing with no scribe task call fails and unfreezes the old supervisor (story 34, D28)", async () => {
    const { h, main, owners } = await setup();
    const { chain } = await reachBriefing(h, main, owners);
    assert.equal(scribeTaskCalls(main).length, 1, "the briefing follow-up carried the task call");
    assert.equal(recordOf(h, main).succession?.scribe, null, "no scribe spawn was observed");

    backdateBriefingAt(h, chain, 599_000);
    main.tick();
    assert.equal(recordOf(h, main).succession?.state, "briefing", "just under 600 s still waits");
    assert.equal(registry(h, ORCH.implementation).handover?.phase, "prepared");

    backdateBriefingAt(h, chain, 600_000);
    main.tick();
    const failed = recordOf(h, main).succession;
    assert.equal(failed?.state, "failed");
    assert.match(failed?.failure ?? "", /600|scribe|timeout/i);
    assert.equal(failed?.tokenDigest, null, "the token is revoked");
    assert.equal(registry(h, ORCH.implementation).handover?.phase, "cancelled");
    assert.equal(registry(h, ORCH.implementation).owner?.status, "active");
    assert.equal(
      await main.fire("tool_call", {
        toolName: "subagent_handover",
        toolCallId: "tc-after-briefing-timeout",
        input: { action: "stop", implementation: ORCH.implementation },
      }),
      undefined,
      "the freeze is lifted: the old supervisor keeps authority",
    );
  });

  test("a snapshot-write failure fails the attempt instead of stalling (D28)", async () => {
    const { h, main, owners } = await setup();
    await main.runCommand("succession");
    const { chain } = await driveToBriefing(h, main, owners);
    const snapshots = snapshotDir(h.coordinationDir, chain, 1);
    mkdirSync(dirname(snapshots), { recursive: true });
    writeFileSync(snapshots, "not a directory");

    main.tick();
    const failed = recordOf(h, main).succession;
    assert.equal(failed?.state, "failed");
    assert.match(failed?.failure ?? "", /briefing inputs could not be written/i);
    assert.equal(registry(h, ORCH.implementation).handover?.phase, "cancelled");
    assert.equal(registry(h, ORCH.implementation).owner?.status, "active");
  });

  test("600 s without a brief fails the attempt, cancels prepared handovers and keeps the old supervisor", async () => {
    const { h, main, owners } = await setup();
    const { chain } = await reachBriefing(h, main, owners);
    await spawnScribe(h, main);
    const brief = briefPath(h.coordinationDir, chain, 1);

    backdateScribe(h, chain, 599_000);
    main.tick();
    assert.equal(recordOf(h, main).succession?.state, "briefing", "just under 600 s still waits");
    assert.equal(registry(h, ORCH.implementation).handover?.phase, "prepared");

    backdateScribe(h, chain, 600_000);
    main.tick();
    const failed = recordOf(h, main).succession;
    assert.equal(failed?.state, "failed");
    assert.match(failed?.failure ?? "", /600|timeout/i);
    assert.ok(failed?.failure?.includes(brief), "the failure names the brief path");
    assert.equal(failed?.tokenDigest, null, "the token is revoked");
    assert.equal(registry(h, ORCH.implementation).handover?.phase, "cancelled");
    assert.equal(registry(h, ORCH.implementation).owner?.status, "active");
    const errors = main.notifies.filter((notice) => notice.type === "error");
    assert.equal(errors.length, 1);
    assert.match(errors[0]!.message, /fail|timeout/i);

    assert.equal(
      await main.fire("tool_call", {
        toolName: "subagent_handover",
        toolCallId: "tc-after-failure",
        input: { action: "stop", implementation: ORCH.implementation },
      }),
      undefined,
      "the freeze is lifted: the old supervisor keeps authority",
    );
  });

  test("a failed scribe before the brief takes the failure path", async () => {
    const { h, main, owners } = await setup();
    await reachBriefing(h, main, owners);
    const scribe = await spawnScribe(h, main);

    h.emitLifecycle(scribe, "failed");
    await Promise.resolve();
    const failed = recordOf(h, main).succession;
    assert.equal(failed?.state, "failed");
    assert.match(failed?.failure ?? "", /scribe/);
    assert.equal(registry(h, ORCH.implementation).handover?.phase, "cancelled");
    assert.equal(registry(h, ORCH.implementation).owner?.status, "active");
  });

  test("a completed scribe without a valid brief takes the failure path", async () => {
    const { h, main, owners } = await setup();
    const { chain } = await reachBriefing(h, main, owners);
    const scribe = await spawnScribe(h, main);
    writeFileSync(briefPath(h.coordinationDir, chain, 1), briefMarkdown(BRIEF_SECTIONS.slice(0, 3)));

    h.emitLifecycle(scribe, "completed");
    await Promise.resolve();
    const failed = recordOf(h, main).succession;
    assert.equal(failed?.state, "failed");
    assert.match(failed?.failure ?? "", /completed/);
    assert.equal(registry(h, ORCH.implementation).handover?.phase, "cancelled");
  });
});
