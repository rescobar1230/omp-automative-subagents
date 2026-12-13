/**
 * S1-03: the 30-minute drain abort (Spec #74 stories 17, 19).
 *
 * Seam (user-confirmed): the `tests/omp/harness.ts` fake host. Sessions share
 * one temp coordination directory; the supervisor poll runs on `tick()`;
 * arming runs through the product's `/succession` command. Whether the session
 * is streaming comes from the harness's `isIdle()` (default streaming), never
 * from the turn-ended map. Time is injected by backdating the attempt's
 * `updatedAt` through `mutateSuccessionRecord`, because the harness clock is
 * `Date.now`.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { afterEach, describe, test } from "node:test";

import {
  establishImplementation,
  finishWorker,
  ownerFromInput,
  registerWorker,
  type WorkerRecord,
} from "../../src/core/coordination.ts";
import {
  findChainForSession,
  mutateSuccessionRecord,
  readSuccessionRecord,
  type SuccessionRecord,
} from "../../src/core/succession.ts";
import { successionScribePath } from "../../src/omp/hooks/succession-watch.ts";
import { QUIET_REASON_TURN_NOT_ENDED } from "../../src/omp/succession-quiet.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";

const IMPL = "impl-1";
const OWNER_AGENT = "mp-orchestrator";
const DRAIN_MS = 30 * 60_000;

const harnesses: Harness[] = [];

afterEach(() => {
  for (const h of harnesses.splice(0)) h.dispose();
});

function establishLegacy(h: Harness, supervisor: FakeSession, owner: FakeSession): void {
  establishImplementation({
    coordinationDir: h.coordinationDir,
    implementationId: IMPL,
    supervisorSessionId: supervisor.sessionId,
    supervisorSessionFile: supervisor.sessionFile,
    owner: ownerFromInput(
      {
        generation: 1,
        name: owner.agentName,
        agent: OWNER_AGENT,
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

function installScribe(h: Harness): void {
  mkdirSync(h.agentsDir, { recursive: true });
  writeFileSync(successionScribePath(h.agentsDir), "---\nname: succession-scribe\n---\n");
}

async function setup(): Promise<{ h: Harness; main: FakeSession; owner: FakeSession }> {
  const h = await createHarness();
  harnesses.push(h);
  const main = await h.addSession({ id: "main", kind: "main" });
  const owner = await h.addSession({ id: "Owner", kind: "sub", parent: main, agentName: OWNER_AGENT });
  establishLegacy(h, main, owner);
  installScribe(h);
  return { h, main, owner };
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

/** Arm through the product's command, asserting the attempt is `armed`. */
async function arm(h: Harness, main: FakeSession): Promise<string> {
  await main.runCommand("succession");
  const chain = chainOf(h, main);
  assert.equal(recordOf(h, main).succession?.state, "armed");
  return chain;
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

function registerRunningWorker(h: Harness, worker: FakeSession): WorkerRecord {
  const record: WorkerRecord = {
    workerId: worker.agentId,
    runId: `call-${worker.agentId}`,
    runtimeId: worker.agentId,
    name: worker.agentId.split(".").at(-1) ?? worker.agentId,
    agent: "mp-worker",
    task: "long slice work",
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

/** The one drain notice, told apart from the armed-waiting `error` notices. */
function drainNotices(session: FakeSession) {
  return session.notifies.filter((notice) => /aborting the supervisor's turn/i.test(notice.message));
}

describe("drain deadline (Spec #74 stories 17, 19)", () => {
  test("a streaming armed session one second before the deadline is not aborted (story 17)", async () => {
    const { h, main } = await setup();
    const chain = await arm(h, main);
    assert.equal(main.aborts, 0);

    backdateArmedAttempt(h, chain, DRAIN_MS - 1_000);
    main.tick();

    assert.equal(main.aborts, 0, "29:59 is not the deadline");
    assert.equal(recordOf(h, main).succession?.state, "armed");
    assert.equal(drainNotices(main).length, 0);

    // Contrast: the same attempt at 30:00 is aborted, so the guard above is
    // about timing, not about a drain abort that never happens.
    backdateArmedAttempt(h, chain, DRAIN_MS);
    main.tick();
    assert.equal(main.aborts, 1, "the same attempt is aborted at 30:00");
    assert.equal(recordOf(h, main).succession?.state, "armed");
  });

  test("at 30:00 a streaming armed session is aborted once with one error notice naming the chain, minutes, and reasons (stories 17, 19)", async () => {
    const { h, main, owner } = await setup();
    const chain = await arm(h, main);
    const worker = await h.addSession({ id: "Owner.W1", kind: "sub", parent: owner, agentName: "mp-worker" });
    registerRunningWorker(h, worker);

    backdateArmedAttempt(h, chain, DRAIN_MS);
    main.tick();

    assert.equal(main.aborts, 1, "the turn is aborted exactly once");
    const notices = drainNotices(main);
    assert.equal(notices.length, 1, "one drain notice");
    assert.equal(notices[0]!.type, "error");
    const message = notices[0]!.message;
    assert.ok(message.includes(chain), `the notice names the chain: ${message}`);
    assert.match(message, /\b30 minutes\b/, `the notice names the minutes armed: ${message}`);
    assert.ok(
      message.includes(QUIET_REASON_TURN_NOT_ENDED),
      `the notice names the unended-turn reason: ${message}`,
    );
    assert.match(message, /Owner\.W1/, `the notice names the running worker: ${message}`);
  });

  test("a later tick and a tick after a reload do not abort again or repeat the notice (story 17)", async () => {
    const { h, main } = await setup();
    const chain = await arm(h, main);
    backdateArmedAttempt(h, chain, DRAIN_MS);
    main.tick();
    assert.equal(main.aborts, 1);
    assert.equal(drainNotices(main).length, 1);

    main.tick();
    assert.equal(main.aborts, 1, "the durable drain-abort marker suppresses a second abort");
    assert.equal(drainNotices(main).length, 1, "the notice is not repeated");

    const reloaded = await h.addSession({ id: "main", kind: "main", instance: 2 });
    reloaded.tick();
    assert.equal(reloaded.aborts, 0, "a reload does not abort again");
    assert.equal(drainNotices(reloaded).length, 0, "a reload does not repeat the notice");
    assert.ok(
      recordOf(h, main).succession?.steps.includes("drain-abort"),
      "the marker is durable",
    );
  });

  test("an idle session at 30:00 is never aborted, including after a reload with an empty turn map (story 17)", async () => {
    const settled = await setup();
    const settledChain = await arm(settled.h, settled.main);
    await settled.main.fire("agent_end", {});
    settled.main.setIdle(true);
    backdateArmedAttempt(settled.h, settledChain, DRAIN_MS);
    settled.main.tick();
    assert.equal(settled.main.aborts, 0, "an idle, settled session is never aborted");
    assert.equal(
      recordOf(settled.h, settled.main).succession?.state,
      "preparing",
      "a quiet idle session prepares as today",
    );

    const resumed = await setup();
    const resumedChain = await arm(resumed.h, resumed.main);
    backdateArmedAttempt(resumed.h, resumedChain, DRAIN_MS);
    const reloaded = await resumed.h.addSession({ id: "main", kind: "main", instance: 2 });
    reloaded.setIdle(true);
    reloaded.tick();
    assert.equal(reloaded.aborts, 0, "a resumed idle session with an empty turn map is never aborted");
    assert.equal(
      recordOf(resumed.h, resumed.main).succession?.state,
      "preparing",
      "with no recorded turn outcome, the idle host says the turn has ended",
    );

    // Contrast: a resumed attempt with no turn evidence that is streaming is
    // aborted, so the guard is `isIdle` and not a missing drain abort.
    const streaming = await setup();
    const streamingChain = await arm(streaming.h, streaming.main);
    backdateArmedAttempt(streaming.h, streamingChain, DRAIN_MS);
    const streamingReload = await streaming.h.addSession({ id: "main", kind: "main", instance: 2 });
    streamingReload.tick();
    assert.equal(streamingReload.aborts, 1, "a resumed streaming session is aborted");
    assert.equal(recordOf(streaming.h, streaming.main).succession?.state, "armed");
  });

  test("a turn that ended before the deadline is never aborted and prepares as today (story 17)", async () => {
    const { h, main } = await setup();
    const chain = await arm(h, main);
    backdateArmedAttempt(h, chain, DRAIN_MS - 60_000);
    await main.fire("agent_end", {});
    main.tick();

    assert.equal(main.aborts, 0, "a turn that already ended is never aborted");
    assert.equal(recordOf(h, main).succession?.state, "preparing");

    // Control: the same 30:00 deadline with a turn still streaming aborts, so
    // the ended-turn guard is real and not a missing drain abort.
    const streaming = await setup();
    const streamingChain = await arm(streaming.h, streaming.main);
    backdateArmedAttempt(streaming.h, streamingChain, DRAIN_MS);
    streaming.main.tick();
    assert.equal(streaming.main.aborts, 1, "a streaming turn at 30:00 is aborted");
    assert.equal(recordOf(streaming.h, streaming.main).succession?.state, "armed");
  });

  test("after the abort a running worker keeps the attempt armed; finishing and a settled turn prepare (stories 17, 19)", async () => {
    const { h, main, owner } = await setup();
    const chain = await arm(h, main);
    const worker = await h.addSession({ id: "Owner.W1", kind: "sub", parent: owner, agentName: "mp-worker" });
    const workerState = registerRunningWorker(h, worker);

    backdateArmedAttempt(h, chain, DRAIN_MS);
    main.tick();
    assert.equal(main.aborts, 1);
    assert.equal(recordOf(h, main).succession?.state, "armed", "the running worker still holds the quiet point");

    finishWorker({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      generation: 1,
      workerId: workerState.workerId,
      expectedRunId: workerState.runId,
      resultEventId: null,
    });
    await main.fire("agent_end", {});
    main.tick();

    assert.equal(main.aborts, 1, "no second abort");
    assert.equal(recordOf(h, main).succession?.state, "preparing");
  });

  test("after a reload an idle armed supervisor reaches the quiet point and prepares; a streaming resumed one stays armed (stories 17, 18)", async () => {
    // A reload starts a fresh extension instance, so the turn map is empty and
    // only the host's idle state says whether a turn is still running.
    const resumedIdle = await setup();
    await arm(resumedIdle.h, resumedIdle.main);
    const idleReload = await resumedIdle.h.addSession({ id: "main", kind: "main", instance: 2 });
    idleReload.setIdle(true);
    idleReload.tick();
    assert.equal(
      recordOf(resumedIdle.h, resumedIdle.main).succession?.state,
      "preparing",
      "an idle resumed session with no turn evidence is quiet and prepares on the next tick",
    );

    const resumedStreaming = await setup();
    await arm(resumedStreaming.h, resumedStreaming.main);
    const streamingReload = await resumedStreaming.h.addSession({ id: "main", kind: "main", instance: 2 });
    streamingReload.tick();
    assert.equal(
      recordOf(resumedStreaming.h, resumedStreaming.main).succession?.state,
      "armed",
      "a streaming resumed session with no turn evidence is still mid-turn and does not prepare",
    );
  });

  test("an idle session past the drain deadline is not aborted while a running worker holds the quiet point (story 17)", async () => {
    const { h, main, owner } = await setup();
    const chain = await arm(h, main);
    const worker = await h.addSession({ id: "Owner.W1", kind: "sub", parent: owner, agentName: "mp-worker" });
    registerRunningWorker(h, worker);

    main.setIdle(true);
    backdateArmedAttempt(h, chain, DRAIN_MS);
    main.tick();

    assert.equal(main.aborts, 0, "an idle session has no streaming turn to abort");
    assert.ok(
      !recordOf(h, main).succession?.steps.includes("drain-abort"),
      "no drain-abort step is recorded",
    );
    assert.equal(recordOf(h, main).succession?.state, "armed", "the running worker still holds the quiet point");
  });
});

describe("idle supervisor after a continuing agent_end (Spec #74 stories 17, 18)", () => {
  test("an idle session counts as ended even after an agent_end that said it will continue (story 17)", async () => {
    // omp sends `willContinue: true` when it parks the turn on a background
    // job. The session is idle while it waits, so there is no turn left for
    // the quiet point to wait on.
    const resumedIdle = await setup();
    await arm(resumedIdle.h, resumedIdle.main);
    await resumedIdle.main.fire("agent_end", { willContinue: true });
    resumedIdle.main.setIdle(true);
    resumedIdle.main.tick();
    assert.equal(
      recordOf(resumedIdle.h, resumedIdle.main).succession?.state,
      "preparing",
      "an idle session has no turn to wait for, whatever the last agent_end said",
    );

    // Contrast: the same continuing outcome while the session streams stays
    // not-ended, so a recorded outcome still decides mid-turn.
    const streaming = await setup();
    await arm(streaming.h, streaming.main);
    await streaming.main.fire("agent_end", { willContinue: true });
    streaming.main.tick();
    assert.equal(
      recordOf(streaming.h, streaming.main).succession?.state,
      "armed",
      "a streaming session still needs a recorded ended outcome",
    );
  });
});
