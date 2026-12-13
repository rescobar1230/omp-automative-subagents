/**
 * S2-01: arming supervisor succession (Spec #44 stories 2–7, 10, 12, 27;
 * Spec #74 stories 15, 18).
 *
 * Seam (user-confirmed): the `tests/omp/harness.ts` fake host. Sessions share
 * one temp coordination directory; context sampling is driven through
 * `setContextUsage`; the supervisor poll runs on `tick()`; `ctx.ui.notify` calls
 * are captured per session. Legacy registries are built through `src/core`
 * (never through a sibling action), and the scribe definition is written into
 * the harness's temp agents directory.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";

import {
  attachSupervisorChain,
  beginHandover,
  CoordinationError,
  coordinationPaths,
  establishImplementation,
  ownerFromInput,
  readImplementation,
  registerWorker,
  requestStop,
  type WorkerRecord,
} from "../../src/core/coordination.ts";
import {
  armSuccession,
  createChain,
  findChainForSession,
  findChainForSupersededSession,
  issueSuccessionToken,
  mutateSuccessionRecord,
  readSuccessionRecord,
  type SuccessionRecord,
  type SuccessionState,
} from "../../src/core/succession.ts";
import productionExtension from "../../src/omp/extension.ts";
import {
  DEFAULT_SUCCESSION_THRESHOLD_TOKENS,
  successionPlainFromEnv,
  successionThresholdTokensFromEnv,
} from "../../src/omp/extension.ts";
import { successionScribePath } from "../../src/omp/hooks/succession-watch.ts";
import { QUIET_REASON_TURN_NOT_ENDED } from "../../src/omp/succession-quiet.ts";
import type { ToolResult } from "../../src/omp/host.ts";
import { createHarness, scribeTaskCalls, type FakeSession, type Harness, type HarnessOptions } from "./harness.ts";

const IMPL = "impl-1";
const OWNER_AGENT = "mp-orchestrator";
const THRESHOLD = DEFAULT_SUCCESSION_THRESHOLD_TOKENS;

const harnesses: Harness[] = [];

function establishLegacy(
  h: Harness,
  supervisor: FakeSession,
  owner: FakeSession,
  implementation: string = IMPL,
  ownerAgent: string = OWNER_AGENT,
): void {
  establishImplementation({
    coordinationDir: h.coordinationDir,
    implementationId: implementation,
    supervisorSessionId: supervisor.sessionId,
    supervisorSessionFile: supervisor.sessionFile,
    owner: ownerFromInput(
      {
        generation: 1,
        name: owner.agentName,
        agent: ownerAgent,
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
  options: HarnessOptions = {},
  ownerAgent: string = OWNER_AGENT,
): Promise<{ h: Harness; main: FakeSession; owner: FakeSession; otherMain: FakeSession }> {
  const h = await createHarness(options);
  harnesses.push(h);
  const main = await h.addSession({ id: "main", kind: "main" });
  const otherMain = await h.addSession({ id: "other-main", kind: "main" });
  const owner = await h.addSession({ id: "Owner", kind: "sub", parent: main, agentName: ownerAgent });
  establishLegacy(h, main, owner, IMPL, ownerAgent);
  return { h, main, owner, otherMain };
}

afterEach(() => {
  for (const h of harnesses.splice(0)) h.dispose();
});

function installScribe(h: Harness): string {
  mkdirSync(h.agentsDir, { recursive: true });
  const path = successionScribePath(h.agentsDir);
  writeFileSync(path, "---\nname: succession-scribe\n---\n");
  return path;
}

function setContext(session: FakeSession, tokens: number = THRESHOLD): void {
  session.setContextUsage({ tokens, contextWindow: 200_000, percent: (tokens / 200_000) * 100 });
}

/** The by-session index entry for a session id, named by its digest as core does. */
function sessionIndexFile(h: Harness, sessionId: string): string {
  return join(h.coordinationDir, "successions", "by-session", createHash("sha256").update(sessionId).digest("hex"));
}

/** Chain ids with a durable record; the by-session index is not a chain. */
function chainRecords(h: Harness): string[] {
  const root = join(h.coordinationDir, "successions");
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((name) => name !== "by-session" && existsSync(join(root, name, "record.json")))
    .sort();
}

function chainOf(h: Harness, session: FakeSession): string {
  const chain = findChainForSession(h.coordinationDir, session.sessionId);
  assert.ok(chain, `session ${session.agentId} heads a chain`);
  return chain;
}

function recordOf(h: Harness, session: FakeSession): SuccessionRecord {
  const record = readSuccessionRecord(h.coordinationDir, chainOf(h, session));
  assert.ok(record, "the chain has a record");
  return record;
}

function warnings(session: FakeSession) {
  return session.notifies.filter((notice) => /quiet point/.test(notice.message));
}

/** Model-facing follow-ups (never the UI-only notices). */
function followUps(session: FakeSession) {
  return session.sent.filter(
    (sent) => sent.options?.deliverAs === "followUp" && sent.options?.triggerTurn === true,
  );
}

/** Model-facing steers, the messages that never start a turn. */
function steers(session: FakeSession) {
  return session.sent.filter((sent) => sent.options?.deliverAs === "steer");
}

/** A main session that supervises no registry. */
async function plainSetup(
  options: HarnessOptions = {},
  id: string = "plain-main",
): Promise<{ h: Harness; main: FakeSession }> {
  const h = await createHarness(options);
  harnesses.push(h);
  const main = await h.addSession({ id, kind: "main" });
  return { h, main };
}

/** Make `ctx.sessionManager.getSessionFile()` report an unpersisted session. */
function withoutSessionFile(session: FakeSession): void {
  Object.assign(session.ctx.sessionManager, { getSessionFile: () => undefined });
}

function registerRunningWorker(h: Harness, worker: FakeSession): WorkerRecord {
  const record: WorkerRecord = {
    workerId: worker.agentId,
    runId: `call-${worker.agentId}`,
    runtimeId: worker.agentId,
    name: worker.agentId.split(".").at(-1) ?? worker.agentId,
    agent: "mp-worker",
    task: "issue 73 blocker",
    surface: null,
    sessionFile: worker.sessionFile,
    sessionId: null,
    activityFile: null,
    contextStateFile: null,
    loadout: null,
    status: "running",
    ownerGeneration: 1,
    spawnedByWorkerId: null,
    interactive: null,
    cli: null,
    sentinelFile: null,
    entryCountAtRunStart: null,
    startedAt: Date.now(),
    finishedAt: null,
    lastResultEventId: null,
  };
  registerWorker({ coordinationDir: h.coordinationDir, implementationId: IMPL, generation: 1, worker: record });
  return record;
}

function text(result: ToolResult): string {
  return result.content.map((entry) => entry.text).join("\n");
}

function details(result: ToolResult): Record<string, unknown> {
  return (result.details ?? {}) as Record<string, unknown>;
}

function handover(session: FakeSession, action: string, extra: Record<string, unknown> = {}): Promise<ToolResult> {
  return session.callTool("subagent_handover", { action, implementation: IMPL, ...extra });
}

/** A valid mandate packet, so the action reaches its core write. */
function mandatePacket(): Record<string, unknown> {
  return {
    brief_ref: "brief.md#approved-scope",
    frontier_ref: "frontier/ticket-5",
    frontier_contract_ids: ["contract-core"],
    contracts: [{ id: "contract-core", revision: "r1" }],
    decisions: ["decision-use-existing-lifecycle-seam"],
    unresolved_choices: [],
    integrated: ["candidate-integrated-1"],
    candidates: ["candidate-next-1"],
    worker_assignments: [],
    next_actions: ["complete the approved frontier"],
    exclusions: ["no push, main merge, or unrelated ticket work"],
  };
}

function backdateArmedAttempt(h: Harness, chain: string, armedForMs: number): void {
  mutateSuccessionRecord<void>(h.coordinationDir, chain, (record) => {
    assert.ok(record.succession, "the attempt exists");
    return {
      result: undefined,
      record: {
        ...record,
        succession: { ...record.succession, updatedAt: Date.now() - armedForMs },
      },
    };
  });
}

function setAttemptState(h: Harness, chain: string, state: SuccessionState): void {
  mutateSuccessionRecord<void>(h.coordinationDir, chain, (record) => {
    assert.ok(record.succession, "the attempt exists");
    return { result: undefined, record: { ...record, succession: { ...record.succession, state } } };
  });
}

describe("supervisor succession threshold parsing (stories 3–5)", () => {
  test("parses the documented OMP_SUCCESSION_THRESHOLD_TOKENS table (stories 3–5)", () => {
    const parse = (value?: string) =>
      successionThresholdTokensFromEnv(
        value === undefined ? {} : { OMP_SUCCESSION_THRESHOLD_TOKENS: value },
      );
    assert.equal(DEFAULT_SUCCESSION_THRESHOLD_TOKENS, 168_000, "the succession default is 168,000");
    assert.equal(parse(undefined), 168_000, "unset keeps the default");
    assert.equal(parse(""), null, "empty turns succession off");
    assert.equal(parse("   "), null, "whitespace only turns succession off");
    assert.equal(parse("5000"), 5_000, "a positive decimal integer is the threshold");
    for (const invalid of ["0", "-3", "1e5", "abc"]) {
      assert.equal(parse(invalid), 168_000, `${JSON.stringify(invalid)} keeps the default`);
    }
  });
});

describe("plain-session opt-in parsing (story 1, Decision 1)", () => {
  test("parses only the exact string 1 for OMP_SUCCESSION_PLAIN (Decision 1)", () => {
    const parse = (value?: string) =>
      successionPlainFromEnv(value === undefined ? {} : { OMP_SUCCESSION_PLAIN: value });
    assert.equal(parse("1"), true, "the exact string 1 opts in");
    for (const value of [undefined, "", "0", "true", " 1", "1 ", "yes"]) {
      assert.equal(parse(value), false, `${JSON.stringify(value)} does not opt in`);
    }
  });
});

describe("the production default export's plain opt-in (Spec #74 Decision 1)", () => {
  test("arms a session only when OMP_SUCCESSION_PLAIN=1 is in the environment", async () => {
    const savedEnv = new Map<string, string | undefined>();
    for (const key of Object.keys(process.env)) {
      if (key === "TMUX" || key === "TMUX_PANE" || key.startsWith("OMP_")) savedEnv.set(key, process.env[key]);
    }
    for (const key of savedEnv.keys()) delete process.env[key];
    const savedHome = process.env.HOME;
    const home = mkdtempSync(join(tmpdir(), "omp-plain-entry-"));
    process.env.HOME = home;
    try {
      // The production entry reads process.env for its coordination root and
      // agent definitions, so the fake HOME keeps both inside the test.
      const h = await createHarness({ factory: productionExtension });
      harnesses.push(h);
      const agentsDir = join(home, ".omp", "agent", "agents");
      mkdirSync(agentsDir, { recursive: true });
      writeFileSync(join(agentsDir, "succession-scribe.md"), "---\nname: succession-scribe\n---\n");
      const coordinationDir = join(home, ".omp", "agent", "coordination");

      const unset = await h.addSession({ id: "env-unset", kind: "main" });
      setContext(unset);
      await unset.fire("turn_end", {});
      unset.tick();
      assert.equal(
        findChainForSession(coordinationDir, unset.sessionId),
        null,
        "without the variable the session stays unarmed",
      );

      process.env.OMP_SUCCESSION_PLAIN = "1";
      const optedIn = await h.addSession({ id: "env-plain", kind: "main" });
      setContext(optedIn);
      await optedIn.fire("turn_end", {});
      optedIn.tick();
      const chain = findChainForSession(coordinationDir, optedIn.sessionId);
      assert.ok(chain, "the default export arms the opted-in session");
      const attempt = readSuccessionRecord(coordinationDir, chain)?.succession;
      assert.equal(attempt?.state, "armed");
      assert.equal(attempt?.form, "plain");
    } finally {
      for (const key of Object.keys(process.env)) {
        if (key === "TMUX" || key === "TMUX_PANE" || key.startsWith("OMP_")) delete process.env[key];
      }
      for (const [key, value] of savedEnv) {
        if (value !== undefined) process.env[key] = value;
      }
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("arming supervisor succession", () => {
  test("turn_end arms at the threshold and records an armed attempt (stories 2, 7)", async () => {
    const { h, main } = await setup();
    installScribe(h);
    setContext(main, THRESHOLD);
    const armedNotBefore = Date.now();
    await main.fire("turn_end", {});
    const armedNotAfter = Date.now();

    const record = recordOf(h, main);
    assert.equal(record.current.term, 1);
    assert.equal(record.current.sessionId, main.sessionId);
    assert.ok(record.succession);
    assert.equal(record.succession.state, "armed");
    assert.equal(record.succession.fromTerm, 1);
    assert.equal(record.succession.tokenDigest, null);
    assert.ok(
      record.succession.updatedAt >= armedNotBefore && record.succession.updatedAt <= armedNotAfter,
      `armed updatedAt ${record.succession.updatedAt} is the harness clock between ${armedNotBefore} and ${armedNotAfter}`,
    );
    assert.deepEqual(chainRecords(h), [record.chain]);
  });

  test("a supervisor poll tick arms at the threshold (stories 2, 7)", async () => {
    const { h, main } = await setup();
    installScribe(h);
    setContext(main, THRESHOLD);
    main.tick();

    assert.equal(recordOf(h, main).succession?.state, "armed");
  });

  test("a reading below the threshold writes nothing (stories 2, 7)", async () => {
    const { h, main } = await setup();
    installScribe(h);
    setContext(main, THRESHOLD - 1);
    await main.fire("turn_end", {});
    main.tick();

    assert.deepEqual(chainRecords(h), []);
    assert.equal(main.notifies.length, 0);
  });

  test("an empty threshold turns succession off and writes nothing (story 5)", async () => {
    const { h, main } = await setup({ successionThresholdTokens: null });
    installScribe(h);
    setContext(main, 500_000);
    await main.fire("turn_end", {});
    main.tick();

    assert.deepEqual(chainRecords(h), []);
    assert.equal(main.notifies.length, 0);
  });

  test("only a main session that supervises an implementation arms (story 6)", async () => {
    const { h, main, owner } = await setup({}, "worker-agent");
    installScribe(h);
    const worker = await h.addSession({ id: "Owner.W", kind: "sub", parent: owner, agentName: "worker" });

    // Sub-sessions never arm, whatever their context or turns do.
    for (const session of [owner, worker]) {
      setContext(session, 500_000);
      await session.fire("turn_end", {});
      session.tick();
    }
    assert.deepEqual(chainRecords(h), [], "no sub-session created a chain");
    for (const session of [owner, worker]) {
      assert.equal(session.notifies.length, 0, `${session.agentId} sent no succession notice`);
    }
    assert.equal(
      findChainForSession(h.coordinationDir, main.sessionId),
      null,
      "the supervisor did not arm from a sub-session's events",
    );
  });

  test("without opt-in, a main session that supervises nothing never arms, writes, or notifies (story 2)", async () => {
    const { h, main: bystander } = await plainSetup();
    installScribe(h);
    setContext(bystander, 500_000);
    for (let round = 0; round < 2; round += 1) {
      await bystander.fire("turn_end", {});
      bystander.tick();
    }

    assert.deepEqual(chainRecords(h), [], "no chain record was written");
    const successionsRoot = join(h.coordinationDir, "successions");
    assert.deepEqual(
      existsSync(successionsRoot) ? readdirSync(successionsRoot) : [],
      [],
      "no chain directory and no by-session index exist under the successions dir",
    );
    assert.equal(
      existsSync(sessionIndexFile(h, bystander.sessionId)),
      false,
      "no by-session index entry exists for the bystander",
    );
    assert.equal(bystander.notifies.length, 0, "no notice was sent");
    assert.equal(bystander.sent.length, 0, "no message, steer, or follow-up was sent");
  });

  test("a missing scribe definition writes nothing and sends one error naming the file (D16)", async () => {
    const { h, main } = await setup();
    setContext(main, THRESHOLD);
    await main.fire("turn_end", {});
    await main.fire("turn_end", {});
    main.tick();

    assert.deepEqual(chainRecords(h), [], "no chain or attempt was written");
    const errors = main.notifies.filter((notice) => notice.type === "error");
    assert.equal(errors.length, 1, "one error per session, not one per turn");
    assert.match(errors[0]!.message, new RegExp(successionScribePath(h.agentsDir).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  });

  test("arming attaches a legacy registry and changes no supervisor authority (story 27)", async () => {
    const { h, main, otherMain } = await setup();
    installScribe(h);
    setContext(main, THRESHOLD);
    await main.fire("turn_end", {});

    const chain = chainOf(h, main);
    const state = readImplementation(h.coordinationDir, IMPL);
    assert.ok(state);
    assert.equal(state.supervisorChain, chain, "the legacy registry names the chain");
    assert.equal(state.supervisorSessionId, main.sessionId, "establishment evidence is unchanged");

    const status = await handover(main, "status");
    assert.equal(details(status).status, "ok", text(status));
    const refusedStatus = await handover(otherMain, "status");
    assert.equal(details(refusedStatus).code, "forbidden", text(refusedStatus));

    const mandate = await handover(main, "mandate", { mandate: mandatePacket() });
    assert.equal(details(mandate).status, "mandate-recorded", text(mandate));
    const refusedMandate = await handover(otherMain, "mandate", { mandate: mandatePacket() });
    assert.equal(details(refusedMandate).code, "forbidden", text(refusedMandate));
  });

  test("an attach refusal leaves no armed attempt and names the registry (story 27)", async () => {
    const { h, main, owner } = await setup();
    installScribe(h);
    establishLegacy(h, main, owner, "impl-2");
    const blocked = coordinationPaths(h.coordinationDir, "impl-2").implementationDir;
    setContext(main, THRESHOLD);
    const logged: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map((arg) => String(arg)).join(" "));
    };
    // A read-only registry directory makes the attach's locked write fail.
    chmodSync(blocked, 0o555);
    try {
      await main.fire("turn_end", {});
    } finally {
      chmodSync(blocked, 0o755);
      console.error = originalError;
    }

    assert.ok(
      logged.some((line) => line.includes("impl-2")),
      `the threshold path's log names the refused registry: ${logged.join("\n")}`,
    );
    assert.equal(main.notifies.length, 0, "the threshold path logs the refusal instead of notifying");

    // `/succession` reports the same refusal as a notice naming the registry.
    chmodSync(blocked, 0o555);
    try {
      await main.runCommand("succession");
    } finally {
      chmodSync(blocked, 0o755);
    }
    assert.equal(main.notifies.length, 1);
    assert.equal(main.notifies[0]!.type, "warning");
    assert.match(main.notifies[0]!.message, /impl-2/);

    const chain = chainOf(h, main);
    assert.equal(readSuccessionRecord(h.coordinationDir, chain)?.succession, null, "no armed attempt");
    assert.equal(readImplementation(h.coordinationDir, IMPL)?.supervisorChain, chain, "the earlier registry attached");
    assert.equal(readImplementation(h.coordinationDir, "impl-2")?.supervisorChain, null, "the refused registry stayed legacy");
  });

  test("the waiting warning grows from info to warning to error without repeating a severity (story 10)", async () => {
    const { h, main } = await setup();
    installScribe(h);
    setContext(main, THRESHOLD);
    await main.fire("turn_end", {});
    const chain = chainOf(h, main);
    const types = () => warnings(main).map((notice) => notice.type);

    main.tick();
    assert.deepEqual(types(), ["info"]);
    main.tick();
    assert.deepEqual(types(), ["info"], "no repeat at info");

    // Just under 5 minutes armed stays info.
    backdateArmedAttempt(h, chain, 5 * 60_000 - 1_000);
    main.tick();
    assert.equal(types().at(-1), "info", "just under 5 minutes stays info");
    const atInfo = types().length;
    main.tick();
    assert.equal(types().length, atInfo, "no repeat at the same severity");

    // Exactly 5 minutes armed escalates to warning.
    backdateArmedAttempt(h, chain, 5 * 60_000);
    main.tick();
    assert.equal(types().at(-1), "warning", "5 minutes armed warns");
    const atWarning = types().length;
    main.tick();
    assert.equal(types().length, atWarning, "no repeat at warning");

    // Exactly 15 minutes armed escalates to error.
    backdateArmedAttempt(h, chain, 15 * 60_000);
    main.tick();
    assert.equal(types().at(-1), "error", "15 minutes armed errors");
    const atError = types().length;
    main.tick();
    assert.equal(types().length, atError, "no repeat at error");

    assert.ok(warnings(main).every((notice) => /quiet point/.test(notice.message)));
  });

  test("waiting reasons at warning and error reach the model once per severity and survive a reload (issue 73)", async () => {
    const { h, main } = await setup();
    installScribe(h);
    beginHandover({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      isSubagentProcess: false,
    });
    await main.runCommand("succession");
    const chain = chainOf(h, main);
    await main.fire("agent_end", {});

    main.tick();
    assert.equal(followUps(main).length, 0, "info severity stays UI-only");

    backdateArmedAttempt(h, chain, 5 * 60_000);
    main.tick();
    const warning = followUps(main);
    assert.equal(warning.length, 1, "one follow-up for the one unmet reason");
    assert.match(warning[0]!.message.content, /quiet point/);
    assert.match(warning[0]!.message.content, /prepared/);
    main.tick();
    assert.equal(followUps(main).length, 1, "a later tick does not repeat the warning follow-up");

    // A reload is a fresh module instance on the same session: the durable
    // attempt steps, not module memory, must suppress the repeat.
    const reloaded = await h.addSession({ id: "main", kind: "main", instance: 2 });
    await reloaded.fire("agent_end", {});
    reloaded.tick();
    assert.equal(followUps(reloaded).length, 0, "a reload sends no warning follow-up again");

    backdateArmedAttempt(h, chain, 15 * 60_000);
    reloaded.tick();
    const error = followUps(reloaded);
    assert.equal(error.length, 1, "error severity sends once more");
    assert.match(error[0]!.message.content, /prepared/);
    reloaded.tick();
    assert.equal(followUps(reloaded).length, 1, "a later tick does not repeat the error follow-up");

    const reloadedAgain = await h.addSession({ id: "main", kind: "main", instance: 3 });
    await reloadedAgain.fire("agent_end", {});
    reloadedAgain.tick();
    assert.equal(followUps(reloadedAgain).length, 0, "a second reload still sends no repeat");
  });

  test("a follow-up for an undelivered stop names the exact write that clears it (issue 73)", async () => {
    const { h, main, owner } = await setup();
    installScribe(h);
    const worker = await h.addSession({ id: "Owner.W1", kind: "sub", parent: owner, agentName: "mp-worker" });
    registerRunningWorker(h, worker);

    const stopped = await main.callTool("subagent_handover", {
      action: "stop",
      implementation: IMPL,
      reason: "issue 73 clearing action",
    });
    assert.ok(!stopped.isError, text(stopped));
    const execution = details(stopped).execution as { state: string };
    assert.equal(execution.state, "stop_requested");
    const instruction = details(stopped).instruction as { path: string; content: string };

    await main.runCommand("succession");
    const chain = chainOf(h, main);
    backdateArmedAttempt(h, chain, 5 * 60_000);
    await main.fire("agent_end", {});
    main.tick();

    const contents = followUps(main).map((sent) => sent.message.content);
    const stopFollowUp = contents.find((content) => content.includes("stop_requested"));
    assert.ok(stopFollowUp, `no stop_requested follow-up: ${JSON.stringify(contents)}`);
    assert.ok(
      stopFollowUp.includes(`write ${instruction.path} ${instruction.content}`),
      "the follow-up quotes the exact stop write and message",
    );
    assert.doesNotMatch(stopFollowUp, /\.\./, "no double period after a reason that already ends in one");
    assert.ok(
      contents.some((content) => content.includes("running workers") && content.includes("Owner.W1")),
      "each unmet reason gets its own follow-up",
    );
  });

  test("/succession arms immediately even with succession off (story 12)", async () => {
    const { h, main } = await setup({ successionThresholdTokens: null });
    installScribe(h);
    setContext(main, 1_000);
    await main.runCommand("succession");

    assert.equal(recordOf(h, main).succession?.state, "armed");
    assert.equal(main.notifies.length, 1);
    assert.equal(main.notifies[0]!.type, "info");
    assert.match(main.notifies[0]!.message, /quiet point/);
  });

  test("/succession with the scribe missing writes nothing and names the file (D16)", async () => {
    const { h, main } = await setup();
    await main.runCommand("succession");

    assert.deepEqual(chainRecords(h), [], "nothing was written");
    const errors = main.notifies.filter((notice) => notice.type === "error");
    assert.equal(errors.length, 1);
    assert.match(errors[0]!.message, new RegExp(successionScribePath(h.agentsDir).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  });

  test("/succession refuses with a notice when the session supervises nothing and keeps today's refusal without opt-in (stories 2, 4)", async () => {
    const h = await createHarness();
    harnesses.push(h);
    const main = await h.addSession({ id: "solo", kind: "main" });
    await main.runCommand("succession");

    assert.deepEqual(chainRecords(h), [], "nothing was written");
    assert.equal(main.notifies.length, 1);
    assert.equal(main.notifies[0]!.type, "warning");
    assert.match(main.notifies[0]!.message, /supervises no implementation/);
    assert.match(
      main.notifies[0]!.message,
      /OMP_SUCCESSION_PLAIN=1/,
      "the refusal names the way to opt in",
    );
  });

  test("/succession refuses with a notice when an attempt is in progress (story 12)", async () => {
    const { h, main } = await setup();
    installScribe(h);
    await main.runCommand("succession");
    const chain = chainOf(h, main);
    const before = readSuccessionRecord(h.coordinationDir, chain);
    assert.ok(before);

    await main.runCommand("succession");
    const after = readSuccessionRecord(h.coordinationDir, chain);
    assert.equal(after?.revision, before.revision, "a refusal writes nothing");
    assert.equal(after?.succession?.state, "armed");
    assert.equal(main.notifies.at(-1)?.type, "warning");
    assert.match(main.notifies.at(-1)!.message, /already in progress/);
  });

  test("/succession reports the owed re-arm refusal and arms nothing (D17, D26, story 12)", async () => {
    const { h, main, otherMain } = await setup();
    installScribe(h);
    await main.runCommand("succession");
    const chain = chainOf(h, main);
    const prepared = await handover(main, "prepare", { reason: "supervisor succession" });
    assert.equal(details(prepared).status, "prepared", text(prepared));
    const owedHandoverId = details(prepared).handoverId as string;
    mutateSuccessionRecord<void>(h.coordinationDir, chain, (record) => {
      assert.ok(record.succession);
      return {
        result: undefined,
        record: {
          ...record,
          succession: {
            ...record.succession,
            state: "launching",
            handovers: [{ implementationId: IMPL, handoverId: owedHandoverId, owner: "Owner" }],
          },
        },
      };
    });
    const { token } = issueSuccessionToken({
      coordinationDir: h.coordinationDir,
      chain,
      supervisor: { sessionId: main.sessionId, sessionFile: main.sessionFile },
      launchedAt: Date.now(),
      pane: "%1",
    });
    const claimed = await otherMain.callTool("subagent_claim_succession", { token });
    assert.ok(!claimed.isError, text(claimed));
    const before = readSuccessionRecord(h.coordinationDir, chain);
    assert.equal(before?.succession?.state, "claimed");
    assert.equal(before?.succession?.owed.length, 1);

    await otherMain.runCommand("succession");
    const after = readSuccessionRecord(h.coordinationDir, chain);
    assert.equal(after?.revision, before?.revision, "the refusal writes nothing");
    assert.equal(after?.succession?.state, "claimed", "nothing is armed");
    assert.deepEqual(after?.succession?.owed, before?.succession?.owed);
    const notice = otherMain.notifies.at(-1);
    assert.equal(notice?.type, "warning");
    assert.match(notice?.message ?? "", new RegExp(owedHandoverId));
    assert.match(notice?.message ?? "", /commit or cancel/i);
  });

  test("/succession does nothing in a subagent (story 12)", async () => {
    const { h, owner } = await setup();
    installScribe(h);
    setContext(owner, 500_000);
    await owner.runCommand("succession");

    assert.deepEqual(chainRecords(h), []);
    assert.equal(owner.notifies.length, 0);
  });

  test("a failed attempt is not re-armed by the threshold but /succession re-arms it (stories 7, 12)", async () => {
    const { h, main } = await setup();
    installScribe(h);
    setContext(main, THRESHOLD);
    await main.fire("turn_end", {});
    const chain = chainOf(h, main);
    setAttemptState(h, chain, "failed");
    const failed = readSuccessionRecord(h.coordinationDir, chain);
    assert.ok(failed?.succession);

    await main.fire("turn_end", {});
    const afterThreshold = readSuccessionRecord(h.coordinationDir, chain);
    assert.equal(afterThreshold?.succession?.state, "failed", "the threshold does not retry");
    assert.equal(afterThreshold?.revision, failed.revision, "and writes nothing");

    await main.runCommand("succession");
    assert.equal(readSuccessionRecord(h.coordinationDir, chain)?.succession?.state, "armed");
  });

  test("threshold arming sends one steer naming the chain, tokens, and turn instructions (story 15)", async () => {
    const { h, main } = await setup();
    installScribe(h);
    setContext(main, THRESHOLD);
    await main.fire("turn_end", {});

    const sent = steers(main);
    assert.equal(sent.length, 1, "exactly one steer at arming");
    const [steer] = sent;
    assert.equal(steer.message.customType, "omp-succession");
    assert.deepEqual(steer.options, { deliverAs: "steer", triggerTurn: false }, "a steer starts no turn");
    assert.equal(steer.message.display, true);
    const content = steer.message.content;
    assert.ok(content.includes(chainOf(h, main)), `steer names the chain: ${content}`);
    assert.ok(content.includes(String(THRESHOLD)), `steer names the context tokens: ${content}`);
    assert.match(content, /dispatch nothing new/i);
    assert.match(content, /let running work finish/i);
    assert.match(content, /end your turn/i);
    assert.ok(
      recordOf(h, main).succession?.steps.includes("armed-steer"),
      "the durable marker precedes the send",
    );
  });

  test("/succession arms with the same single steer and names unknown tokens (story 15)", async () => {
    const { h, main } = await setup({ successionThresholdTokens: null });
    installScribe(h);
    main.setContextUsage({ tokens: null, contextWindow: 200_000, percent: null });
    await main.runCommand("succession");

    const sent = steers(main);
    assert.equal(sent.length, 1, "exactly one steer at arming");
    assert.equal(sent[0]!.message.customType, "omp-succession");
    assert.deepEqual(sent[0]!.options, { deliverAs: "steer", triggerTurn: false });
    const content = sent[0]!.message.content;
    assert.ok(content.includes(chainOf(h, main)), `steer names the chain: ${content}`);
    assert.match(content, /tokens[^.]*unknown/i, `steer says the count is unknown: ${content}`);
    assert.match(content, /dispatch nothing new/i);
    assert.match(content, /let running work finish/i);
    assert.match(content, /end your turn/i);
  });

  test("a failing context sample at arming does not consume the steer marker without a steer (story 15)", async () => {
    const { h, main } = await setup({ successionThresholdTokens: null });
    installScribe(h);
    main.setContextUsageError("context usage sample failed");

    await main.runCommand("succession");

    const sent = steers(main);
    assert.equal(sent.length, 1, "the steer is still sent when the sample throws");
    assert.match(sent[0]!.message.content, /tokens[^.]*unknown/i, "a failed sample reads as unknown");
    assert.ok(
      recordOf(h, main).succession?.steps.includes("armed-steer"),
      "the durable marker is consumed by a real steer",
    );

    main.tick();
    assert.equal(steers(main).length, 1, "the next tick does not steer a second time");
  });

  test("a reload never resends the arming steer, but a re-armed attempt steers again (story 15)", async () => {
    const { h, main } = await setup();
    installScribe(h);
    setContext(main, THRESHOLD);
    await main.fire("turn_end", {});
    assert.equal(steers(main).length, 1);

    const reloaded = await h.addSession({ id: "main", kind: "main", instance: 2 });
    await reloaded.fire("agent_end", {});
    await reloaded.fire("turn_end", {});
    reloaded.tick();
    assert.equal(steers(reloaded).length, 0, "the durable marker suppresses the resend");

    const chain = chainOf(h, main);
    setAttemptState(h, chain, "failed");
    await reloaded.runCommand("succession");
    assert.equal(recordOf(h, main).succession?.state, "armed");
    assert.equal(steers(reloaded).length, 1, "the re-armed attempt sends its own steer");
  });

  test("arming refusals send no steer (story 15)", async () => {
    const below = await setup();
    installScribe(below.h);
    setContext(below.main, THRESHOLD - 1);
    await below.main.fire("turn_end", {});
    below.main.tick();
    assert.equal(steers(below.main).length, 0, "below threshold sends no steer");

    const empty = await createHarness();
    harnesses.push(empty);
    const solo = await empty.addSession({ id: "solo", kind: "main" });
    installScribe(empty);
    setContext(solo, THRESHOLD);
    await solo.fire("turn_end", {});
    solo.tick();
    assert.equal(steers(solo).length, 0, "no implementations sends no steer");

    const scribeless = await setup();
    setContext(scribeless.main, THRESHOLD);
    await scribeless.main.fire("turn_end", {});
    assert.equal(steers(scribeless.main).length, 0, "scribe missing sends no steer");

    const armed = await setup();
    installScribe(armed.h);
    await armed.main.runCommand("succession");
    assert.equal(steers(armed.main).length, 1, "the in-progress case armed once, with one steer");
    await armed.main.runCommand("succession");
    assert.equal(steers(armed.main).length, 1, "an in-progress refusal sends no second steer");

    const refused = await setup();
    installScribe(refused.h);
    establishLegacy(refused.h, refused.main, refused.owner, "impl-2");
    const blocked = coordinationPaths(refused.h.coordinationDir, "impl-2").implementationDir;
    setContext(refused.main, THRESHOLD);
    chmodSync(blocked, 0o555);
    try {
      await refused.main.fire("turn_end", {});
    } finally {
      chmodSync(blocked, 0o755);
    }
    assert.equal(steers(refused.main).length, 0, "a failed arming sends no steer");
  });

  test("at warning and error the turn reason sends no follow-up while the notice names it (story 18)", async () => {
    const { h, main } = await setup();
    installScribe(h);
    await main.runCommand("succession");
    const chain = chainOf(h, main);

    main.tick();
    assert.equal(followUps(main).length, 0, "info severity stays UI-only");

    backdateArmedAttempt(h, chain, 5 * 60_000);
    main.tick();
    assert.equal(followUps(main).length, 0, "the turn reason sends no warning follow-up");
    assert.ok(
      warnings(main).some(
        (notice) => notice.type === "warning" && notice.message.includes(QUIET_REASON_TURN_NOT_ENDED),
      ),
      "the warning notice still names the turn reason",
    );

    backdateArmedAttempt(h, chain, 15 * 60_000);
    main.tick();
    assert.equal(followUps(main).length, 0, "the turn reason sends no error follow-up");
    assert.ok(
      warnings(main).some(
        (notice) => notice.type === "error" && notice.message.includes(QUIET_REASON_TURN_NOT_ENDED),
      ),
      "the error notice still names the turn reason",
    );
  });
});

describe("plain-session succession (Spec #74 stories 1, 3, 4, 5, 14)", () => {
  test("an opt-in plain session arms on turn_end at the default threshold (story 1)", async () => {
    const { h, main } = await plainSetup({ successionPlain: true });
    installScribe(h);
    setContext(main, THRESHOLD - 1);
    await main.fire("turn_end", {});
    main.tick();
    assert.deepEqual(chainRecords(h), [], "nothing at 167,999 tokens");

    setContext(main, THRESHOLD);
    await main.fire("turn_end", {});

    const record = recordOf(h, main);
    assert.equal(record.current.term, 1, "the opt-in session heads a new chain");
    assert.equal(record.current.sessionId, main.sessionId);
    assert.ok(record.succession, "the attempt was armed");
    assert.equal(record.succession.state, "armed");
    assert.equal(record.succession.reason, "threshold");
    assert.equal(record.succession.form, "plain");
    assert.equal(record.succession.fromTerm, 1);
    assert.deepEqual(chainRecords(h), [record.chain]);
    assert.equal(steers(main).length, 1, "the arming steer is sent once for the plain attempt");
  });

  test("an opt-in plain session arms on a supervisor poll tick at the default threshold (story 1)", async () => {
    const { h, main } = await plainSetup({ successionPlain: true });
    installScribe(h);
    setContext(main, THRESHOLD - 1);
    main.tick();
    assert.deepEqual(chainRecords(h), [], "a tick below the threshold writes nothing");

    setContext(main, THRESHOLD);
    main.tick();
    assert.equal(recordOf(h, main).succession?.form, "plain");
  });

  test("an opt-in plain session arms at the injected explicit threshold (story 1)", async () => {
    const { h, main } = await plainSetup({ successionPlain: true, successionThresholdTokens: 5_000 });
    installScribe(h);
    setContext(main, 4_999);
    await main.fire("turn_end", {});
    assert.deepEqual(chainRecords(h), [], "just under the explicit threshold writes nothing");

    setContext(main, 5_000);
    await main.fire("turn_end", {});
    assert.equal(recordOf(h, main).succession?.form, "plain");
  });

  test("/succession arms an opt-in plain session with reason command and form plain (story 4)", async () => {
    const { h, main } = await plainSetup({ successionPlain: true });
    installScribe(h);
    await main.runCommand("succession");

    const record = recordOf(h, main);
    assert.equal(record.succession?.state, "armed");
    assert.equal(record.succession?.reason, "command");
    assert.equal(record.succession?.form, "plain");
    assert.equal(main.notifies.length, 1);
    assert.equal(main.notifies[0]!.type, "info");
    assert.match(main.notifies[0]!.message, /Succession armed for supervisor chain/);
  });

  test("a plain session with no persisted session file is refused on the threshold path with one warning (story 5)", async () => {
    const { h, main } = await plainSetup({ successionPlain: true }, "plain-nofile");
    installScribe(h);
    withoutSessionFile(main);
    setContext(main, THRESHOLD);

    await main.fire("turn_end", {});
    await main.fire("turn_end", {});
    main.tick();

    assert.deepEqual(chainRecords(h), [], "no chain and no attempt are written");
    assert.equal(main.sent.length, 0, "no steer is sent");
    assert.equal(main.notifies.length, 1, "one warning per session, not one per turn");
    assert.equal(main.notifies[0]!.type, "warning");
    assert.match(main.notifies[0]!.message, /no persisted session file/i);
    assert.match(main.notifies[0]!.message, /transcript/i);
  });

  test("/succession refuses a plain session with no persisted session file on every run (story 5)", async () => {
    const { h, main } = await plainSetup({ successionPlain: true }, "plain-command-nofile");
    installScribe(h);
    withoutSessionFile(main);

    await main.runCommand("succession");
    await main.runCommand("succession");

    assert.deepEqual(chainRecords(h), [], "nothing is written");
    assert.equal(main.sent.length, 0, "no steer is sent");
    assert.equal(main.notifies.length, 2, "the command warns on every run");
    for (const notice of main.notifies) {
      assert.equal(notice.type, "warning");
      assert.match(notice.message, /no persisted session file/i);
      assert.match(notice.message, /transcript/i);
    }
  });

  test("the plain no-session-file refusal precedes the scribe-definition check (story 5)", async () => {
    const { h, main } = await plainSetup({ successionPlain: true }, "plain-order");
    withoutSessionFile(main);
    setContext(main, THRESHOLD);

    await main.fire("turn_end", {});

    assert.deepEqual(chainRecords(h), [], "nothing is written");
    assert.equal(main.notifies.length, 1);
    assert.match(main.notifies[0]!.message, /no persisted session file/i);
    assert.doesNotMatch(main.notifies[0]!.message, /scribe definition/i);
  });

  test("an opt-in session that supervises a registry arms managed and keeps the managed scribe task (story 3)", async () => {
    const { h, main } = await setup({ successionPlain: true });
    installScribe(h);
    setContext(main, THRESHOLD);
    await main.fire("turn_end", {});

    const chain = chainOf(h, main);
    assert.equal(recordOf(h, main).succession?.form, "managed", "the opt-in does not change managed arming");
    assert.equal(readImplementation(h.coordinationDir, IMPL)?.supervisorChain, chain, "the registry attached as today");

    // Drive the attempt to briefing to observe the managed scribe task text.
    setAttemptState(h, chain, "briefing");
    main.tick();
    const calls = scribeTaskCalls(main);
    assert.equal(calls.length, 1, "exactly one scribe task call");
    assert.match(calls[0]!.task, /Snapshot directory:/, "the managed task names the snapshot directory");
    assert.match(calls[0]!.task, /Owner checkpoints:/, "the managed task names the owner checkpoints");
  });

  test("a superseded opt-in plain session stays silent on ticks and writes nothing (story 14)", async () => {
    const { h, main } = await plainSetup({ successionPlain: true }, "plain-superseded-ticks");
    installScribe(h);
    setContext(main, THRESHOLD);
    await main.fire("turn_end", {});

    const chain = chainOf(h, main);
    const successor = await h.addSession({ id: "successor-ticks", kind: "main" });
    const { token } = issueSuccessionToken({
      coordinationDir: h.coordinationDir,
      chain,
      supervisor: { sessionId: main.sessionId, sessionFile: main.sessionFile },
      launchedAt: Date.now(),
      pane: "%1",
    });
    const claimed = await successor.callTool("subagent_claim_succession", { token });
    assert.ok(!claimed.isError, text(claimed));
    assert.equal(findChainForSupersededSession(h.coordinationDir, main.sessionId), chain);
    const before = readSuccessionRecord(h.coordinationDir, chain);

    setContext(main, THRESHOLD);
    const logged: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map((arg) => String(arg)).join(" "));
    };
    // The pane kill reads the session's own `$TMUX_PANE`; pin it so the test
    // does not depend on whether the runner itself sits in tmux.
    const savedTmux = process.env.TMUX;
    const savedPane = process.env.TMUX_PANE;
    process.env.TMUX = "/tmp/tmux-test/default,1,0";
    process.env.TMUX_PANE = "%1";
    try {
      await main.fire("turn_end", {});
      main.tick();
      await main.fire("turn_end", {});
    } finally {
      console.error = originalError;
      if (savedTmux === undefined) delete process.env.TMUX;
      else process.env.TMUX = savedTmux;
      if (savedPane === undefined) delete process.env.TMUX_PANE;
      else process.env.TMUX_PANE = savedPane;
    }

    assert.deepEqual(logged, [], "no error line, in particular no stale-index advice");
    const after = readSuccessionRecord(h.coordinationDir, chain);
    assert.equal(after?.succession?.state, "closed", "the claim closed the attempt; nothing arms it again");
    assert.equal(after?.succession?.fromTerm, before?.succession?.fromTerm);
    const killed = main.execCalls.filter((call) => call.command === "tmux" && call.args[0] === "kill-pane");
    assert.equal(killed.length, 1, "the superseded session's own pane is still killed once");
    assert.equal(main.notifies.length, 0, "the threshold path stays silent");
    assert.deepEqual(chainRecords(h), [chain], "no second chain");

    const settled = after?.revision;
    await main.fire("turn_end", {});
    main.tick();
    assert.equal(readSuccessionRecord(h.coordinationDir, chain)?.revision, settled, "later ticks write nothing");
  });

  test("/succession in a superseded plain session warns and names the chain (story 14)", async () => {
    const { h, main } = await plainSetup({ successionPlain: true }, "plain-superseded");
    installScribe(h);
    await main.runCommand("succession");
    const chain = chainOf(h, main);
    const successor = await h.addSession({ id: "successor", kind: "main" });
    const { token } = issueSuccessionToken({
      coordinationDir: h.coordinationDir,
      chain,
      supervisor: { sessionId: main.sessionId, sessionFile: main.sessionFile },
      launchedAt: Date.now(),
      pane: "%1",
    });
    const claimed = await successor.callTool("subagent_claim_succession", { token });
    assert.ok(!claimed.isError, text(claimed));
    const before = readSuccessionRecord(h.coordinationDir, chain);
    main.notifies.splice(0);

    await main.runCommand("succession");

    assert.equal(main.notifies.length, 1);
    assert.equal(main.notifies[0]!.type, "warning");
    assert.match(main.notifies[0]!.message, /superseded/i);
    assert.ok(main.notifies[0]!.message.includes(chain), `the notice names the chain: ${main.notifies[0]!.message}`);
    const after = readSuccessionRecord(h.coordinationDir, chain);
    assert.equal(after?.revision, before?.revision, "the refusal writes nothing");
  });

  test("a managed session with no persisted session file still arms as today (story 5)", async () => {
    const { h, main } = await setup();
    installScribe(h);
    withoutSessionFile(main);

    await main.runCommand("succession");

    const record = recordOf(h, main);
    assert.equal(record.succession?.state, "armed");
    assert.equal(record.succession?.form, "managed");
  });
});

describe("succession core rules (D3)", () => {
  const supervisorA = { sessionId: "session-a", sessionFile: "/tmp/a.jsonl" };
  const supervisorB = { sessionId: "session-b", sessionFile: "/tmp/b.jsonl" };

  async function chainFor(supervisor = supervisorA): Promise<{ h: Harness; chain: string }> {
    const h = await createHarness();
    harnesses.push(h);
    const chain = createChain({ coordinationDir: h.coordinationDir, supervisor }).chain;
    return { h, chain };
  }

  function isCoordinationError(code: string) {
    return (error: unknown) => error instanceof CoordinationError && error.code === code;
  }

  test("armSuccession refuses a non-current term and writes nothing", async () => {
    const { h, chain } = await chainFor();
    const before = readSuccessionRecord(h.coordinationDir, chain);
    assert.ok(before);
    assert.throws(
      () => armSuccession({ coordinationDir: h.coordinationDir, chain, supervisor: supervisorB, reason: "threshold", form: "managed" }),
      isCoordinationError("forbidden"),
    );
    const after = readSuccessionRecord(h.coordinationDir, chain);
    assert.equal(after?.revision, before.revision, "a refusal writes nothing");
    assert.equal(after?.succession, null);
  });

  test("armSuccession refuses every in-progress state and writes nothing", async () => {
    const { h, chain } = await chainFor();
    for (const state of ["armed", "preparing", "briefing", "launching"] as const) {
      mutateSuccessionRecord<void>(h.coordinationDir, chain, (record) => ({
        result: undefined,
        record: { ...record, succession: {
          state,
          fromTerm: 1,
          tokenDigest: null,
          updatedAt: Date.now(),
          reason: "threshold",
          form: "managed",
          preparedAt: null,
          briefingAt: null,
          launchedAt: null,
          pane: null,
          owed: [],
          handovers: [],
          identityOnly: [],
          failure: null,
          steps: [],
          scribe: null,
        } },
      }));
      const before = readSuccessionRecord(h.coordinationDir, chain);
      assert.ok(before);
      assert.throws(
        () => armSuccession({ coordinationDir: h.coordinationDir, chain, supervisor: supervisorA, reason: "command", form: "managed" }),
        isCoordinationError("conflict"),
        state,
      );
      const after = readSuccessionRecord(h.coordinationDir, chain);
      assert.equal(after?.revision, before.revision, `${state} refusal writes nothing`);
      assert.equal(after?.succession?.state, state);
    }
  });

  test("armSuccession replaces a claimed or closed attempt", async () => {
    const { h, chain } = await chainFor();
    for (const state of ["claimed", "closed"] as const) {
      mutateSuccessionRecord<void>(h.coordinationDir, chain, (record) => ({
        result: undefined,
        record: { ...record, succession: {
          state,
          fromTerm: 1,
          tokenDigest: null,
          updatedAt: Date.now(),
          reason: "threshold",
          form: "managed",
          preparedAt: null,
          briefingAt: null,
          launchedAt: null,
          pane: null,
          owed: [],
          handovers: [],
          identityOnly: [],
          failure: null,
          steps: [],
          scribe: null,
        } },
      }));
      const armed = armSuccession({
        coordinationDir: h.coordinationDir,
        chain,
        supervisor: supervisorA,
        reason: "command",
        form: "managed",
      });
      assert.equal(armed.succession?.state, "armed", `${state} is replaced`);
      const after = readSuccessionRecord(h.coordinationDir, chain);
      assert.equal(after?.succession?.state, "armed");
      assert.equal(after?.succession?.fromTerm, 1);
      assert.equal(after?.succession?.tokenDigest, null);
    }
  });

  test("attachSupervisorChain refuses an already-chained registry and another session's registry", async () => {
    const { h, main, owner, otherMain } = await setup();
    const chainA = createChain({
      coordinationDir: h.coordinationDir,
      supervisor: { sessionId: main.sessionId, sessionFile: main.sessionFile },
    }).chain;
    attachSupervisorChain({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      chain: chainA,
      supervisorSessionId: main.sessionId,
    });
    const chainB = createChain({
      coordinationDir: h.coordinationDir,
      supervisor: { sessionId: otherMain.sessionId, sessionFile: otherMain.sessionFile },
    }).chain;
    assert.throws(
      () =>
        attachSupervisorChain({
          coordinationDir: h.coordinationDir,
          implementationId: IMPL,
          chain: chainB,
          supervisorSessionId: main.sessionId,
        }),
      isCoordinationError("conflict"),
    );

    establishLegacy(h, main, owner, "impl-2");
    assert.throws(
      () =>
        attachSupervisorChain({
          coordinationDir: h.coordinationDir,
          implementationId: "impl-2",
          chain: chainA,
          supervisorSessionId: otherMain.sessionId,
        }),
      isCoordinationError("forbidden"),
    );
    assert.equal(readImplementation(h.coordinationDir, "impl-2")?.supervisorChain, null);
  });
});
