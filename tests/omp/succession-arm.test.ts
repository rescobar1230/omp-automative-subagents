/**
 * S2-01: arming supervisor succession (stories 2–7, 10, 12, 27).
 *
 * Seam (user-confirmed): the `tests/omp/harness.ts` fake host. Sessions share
 * one temp coordination directory; context sampling is driven through
 * `setContextUsage`; the supervisor poll runs on `tick()`; `ctx.ui.notify` calls
 * are captured per session. Legacy registries are built through `src/core`
 * (never through a sibling action), and the scribe definition is written into
 * the harness's temp agents directory.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";

import {
  establishImplementation,
  ownerFromInput,
  readImplementation,
} from "../../src/core/coordination.ts";
import {
  findChainForSession,
  mutateSuccessionRecord,
  readSuccessionRecord,
  type SuccessionRecord,
  type SuccessionState,
} from "../../src/core/succession.ts";
import {
  DEFAULT_SUCCESSION_THRESHOLD_TOKENS,
  successionThresholdTokensFromEnv,
} from "../../src/omp/extension.ts";
import { successionScribePath } from "../../src/omp/hooks/succession-watch.ts";
import type { ToolResult } from "../../src/omp/host.ts";
import { createHarness, type FakeSession, type Harness, type HarnessOptions } from "./harness.ts";

const IMPL = "impl-1";
const OWNER_AGENT = "mp-orchestrator";
const THRESHOLD = 127_000;

const harnesses: Harness[] = [];

async function setup(
  options: HarnessOptions = {},
  ownerAgent: string = OWNER_AGENT,
): Promise<{ h: Harness; main: FakeSession; owner: FakeSession; otherMain: FakeSession }> {
  const h = await createHarness(options);
  harnesses.push(h);
  const main = await h.addSession({ id: "main", kind: "main" });
  const otherMain = await h.addSession({ id: "other-main", kind: "main" });
  const owner = await h.addSession({ id: "Owner", kind: "sub", parent: main, agentName: ownerAgent });
  establishImplementation({
    coordinationDir: h.coordinationDir,
    implementationId: IMPL,
    supervisorSessionId: main.sessionId,
    supervisorSessionFile: main.sessionFile,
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
    assert.equal(DEFAULT_SUCCESSION_THRESHOLD_TOKENS, 127_000);
    assert.equal(parse(undefined), 127_000, "unset keeps the default");
    assert.equal(parse(""), null, "empty turns succession off");
    assert.equal(parse("   "), null, "whitespace only turns succession off");
    assert.equal(parse("5000"), 5_000, "a positive decimal integer is the threshold");
    for (const invalid of ["0", "-3", "1e5", "abc"]) {
      assert.equal(parse(invalid), 127_000, `${JSON.stringify(invalid)} keeps the default`);
    }
  });
});

describe("arming supervisor succession", () => {
  test("turn_end arms at the threshold and records an armed attempt (stories 2, 7)", async () => {
    const { h, main } = await setup();
    installScribe(h);
    setContext(main, THRESHOLD);
    await main.fire("turn_end", {});

    const record = recordOf(h, main);
    assert.equal(record.current.term, 1);
    assert.equal(record.current.sessionId, main.sessionId);
    assert.deepEqual(record.succession, {
      state: "armed",
      fromTerm: 1,
      tokenDigest: null,
      updatedAt: record.succession?.updatedAt,
    });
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

    // A main session on the same coordination dir that supervises nothing.
    const bystander = await h.addSession({ id: "bystander", kind: "main" });
    for (const session of [bystander, owner, worker]) {
      setContext(session, 500_000);
      await session.fire("turn_end", {});
      session.tick();
    }
    assert.deepEqual(chainRecords(h), [], "no actor created a chain");
    for (const session of [bystander, owner, worker]) {
      assert.equal(session.notifies.length, 0, `${session.agentId} sent no succession notice`);
    }
    assert.equal(findChainForSession(h.coordinationDir, main.sessionId), null, "the supervisor did not arm");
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

  test("the waiting warning grows from info to warning to error without repeating a severity (story 10)", async () => {
    const { h, main } = await setup();
    installScribe(h);
    setContext(main, THRESHOLD);
    await main.fire("turn_end", {});
    const chain = chainOf(h, main);

    main.tick();
    assert.deepEqual(warnings(main).map((notice) => notice.type), ["info"]);
    main.tick();
    assert.deepEqual(warnings(main).map((notice) => notice.type), ["info"], "no repeat at info");

    backdateArmedAttempt(h, chain, 6 * 60_000);
    main.tick();
    assert.deepEqual(warnings(main).map((notice) => notice.type), ["info", "warning"]);
    main.tick();
    assert.deepEqual(warnings(main).map((notice) => notice.type), ["info", "warning"], "no repeat at warning");

    backdateArmedAttempt(h, chain, 16 * 60_000);
    main.tick();
    assert.deepEqual(warnings(main).map((notice) => notice.type), ["info", "warning", "error"]);
    main.tick();
    assert.deepEqual(warnings(main).map((notice) => notice.type), ["info", "warning", "error"], "no repeat at error");
    assert.ok(warnings(main).every((notice) => /quiet point/.test(notice.message)));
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

  test("/succession refuses with a notice when the session supervises nothing (story 12)", async () => {
    const h = await createHarness();
    harnesses.push(h);
    const main = await h.addSession({ id: "solo", kind: "main" });
    await main.runCommand("succession");

    assert.deepEqual(chainRecords(h), [], "nothing was written");
    assert.equal(main.notifies.length, 1);
    assert.equal(main.notifies[0]!.type, "warning");
    assert.match(main.notifies[0]!.message, /supervises no implementation/);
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
});
