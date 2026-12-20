/**
 * `await` tool (ticket #102, Spec #93 stories 13, 15, 16, 18). Seam: the
 * `tests/omp/harness.ts` fake host (main, owner and worker sessions, injected
 * clock, fixture registries, temp git repo and checkpoint file). No real sleeps.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, test } from "node:test";

import {
  establishImplementation,
  mutateImplementation,
  ownerFromInput,
  reconcileMandate,
  requestStop,
  setMandateBaseline,
  type ImplementationState,
  type WorkerRecord,
} from "../../src/core/coordination.ts";
import { appendVerificationRecord } from "../../src/core/verification.ts";
import type { ToolResult } from "../../src/omp/host.ts";
import { AWAIT_NOTICE } from "../../src/omp/results.ts";
import { createHarness, type FakeSession, type Harness, type SentMessage } from "./harness.ts";
import { createFakeClock, type FakeClock } from "../core/helpers.ts";

const IMPL = "impl-1";
const OWNER_AGENT = "mp-orchestrator";

const MANDATE_PACKET = {
  briefRef: "brief.md#approved-scope",
  frontierRef: "frontier/ticket-102",
  frontierContractIds: ["contract-core"],
  contracts: [{ id: "contract-core", revision: "r1" }],
  decisions: ["decision-use-await-tool"],
  unresolvedChoices: [],
  integrated: [],
  candidates: [],
  assignments: [],
  nextActions: ["complete the approved frontier"],
  exclusions: ["no push"],
};

let h: Harness | undefined;
const sessions: FakeSession[] = [];

afterEach(async () => {
  if (h) {
    for (const session of sessions) await session.fire("session_shutdown", {});
    h.dispose();
  }
  sessions.length = 0;
  h = undefined;
});

async function setup(): Promise<{
  h: Harness;
  main: FakeSession;
  owner: FakeSession;
  worker: FakeSession;
  clock: FakeClock;
}> {
  const clock = createFakeClock();
  h = await createHarness({ now: () => clock.now() });
  const main = await h.addSession({ id: "main", kind: "main" });
  const owner = await h.addSession({ id: "Orch", kind: "sub", parent: main, agentName: OWNER_AGENT });
  const worker = await h.addSession({ id: "Orch.Worker", kind: "sub", parent: owner, agentName: "mp-worker" });
  sessions.push(main, owner, worker);
  return { h, main, owner, worker, clock };
}

function establish(harness: Harness, supervisor: FakeSession, owner: FakeSession): void {
  establishImplementation({
    coordinationDir: harness.coordinationDir,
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
        task: "brief",
        loadout: null,
        ownerIdentity: { agentId: owner.agentId, sessionFile: owner.sessionFile, runtimeId: "rt-owner" },
      },
      Date.now(),
    ),
  });
}

function awaitTool(session: FakeSession, params: Record<string, unknown>): Promise<ToolResult> {
  return session.callTool("await", params);
}

function text(result: ToolResult): string {
  return result.content.map((entry) => entry.text).join("\n");
}

function details(result: ToolResult): Record<string, unknown> {
  return (result.details ?? {}) as Record<string, unknown>;
}

function awaitMessages(session: FakeSession): SentMessage[] {
  return session.sent.filter((entry) => entry.message.customType === AWAIT_NOTICE);
}

function countIntervals(session: FakeSession): number[] {
  const armed: number[] = [];
  const original = session.ctx.setInterval.bind(session.ctx);
  session.ctx.setInterval = (fn: () => void, ms: number) => {
    armed.push(ms);
    return original(fn, ms);
  };
  return armed;
}

function updateState(harness: Harness, update: (state: ImplementationState) => void): void {
  mutateImplementation(
    harness.coordinationDir,
    IMPL,
    (state) => {
      assert.ok(state);
      update(state);
      return state;
    },
    { requireExisting: true },
  );
}

function runGit(harness: Harness, repo: string, args: string[]): void {
  const result = spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    env: { ...process.env, HOME: harness.root, GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_NOSYSTEM: "1" },
  });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
}

function workerRecord(session: FakeSession): WorkerRecord {
  return {
    workerId: session.agentId,
    runId: "run-1",
    runtimeId: session.agentId,
    name: session.agentName,
    agent: "mp-worker",
    task: "bounded fixture",
    surface: null,
    sessionFile: session.sessionFile,
    sessionId: session.sessionId,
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
    startedAt: 1_700_000_000_000,
    finishedAt: null,
    lastResultEventId: null,
  };
}

function createGitRepo(harness: Harness): string {
  const repo = join(harness.root, "repo");
  mkdirSync(repo, { recursive: true });
  runGit(harness, repo, ["init", "-q", "-b", "main"]);
  runGit(harness, repo, ["config", "user.email", "test@example.com"]);
  runGit(harness, repo, ["config", "user.name", "Test"]);
  writeFileSync(join(repo, "file.txt"), "one\n");
  runGit(harness, repo, ["add", "."]);
  runGit(harness, repo, ["commit", "-q", "-m", "initial"]);
  return repo;
}

describe("await tool", () => {
  test("refuses a missing deadline, a deadline above 24h and an unknown condition without arming (story 15)", async () => {
    const { h: harness, main } = await setup();
    const file = join(harness.root, "marker.txt");
    writeFileSync(file, "ready\n");
    const armed = countIntervals(main);
    const cases: Array<Record<string, unknown>> = [
      { condition: "file-line", path: file, line: "ready" },
      { condition: "file-line", path: file, line: "ready", deadline: "25h" },
      { condition: "bogus", deadline: "1m" },
    ];

    for (const params of cases) {
      const result = await awaitTool(main, params);
      assert.equal(result.isError, true, `expected refusal for ${JSON.stringify(params)}`);
      assert.equal(details(result).code, "invalid", text(result));
    }

    main.tick();
    assert.deepEqual(armed, [], "nothing armed");
    assert.equal(awaitMessages(main).length, 0, "no follow-up sent");
  });

  test("arms one wait and wakes once after one durable change for each condition kind (stories 13, 15)", async () => {
    const { h: harness, main, owner, clock } = await setup();
    establish(harness, main, owner);
    const { baseline } = setMandateBaseline({
      coordinationDir: harness.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      packet: MANDATE_PACKET,
    });
    const file = join(harness.root, "wait.txt");
    writeFileSync(file, "pending\n");
    const repo = createGitRepo(harness);

    async function round(
      params: Record<string, unknown>,
      canonical: string,
      expectedState: string,
      change: () => void,
    ): Promise<void> {
      const before = awaitMessages(main).length;
      const started = clock.now();
      const result = await awaitTool(main, params);
      assert.equal(result.isError, undefined, text(result));
      assert.equal(details(result).armed, true);
      assert.equal(details(result).condition, canonical);
      assert.equal(details(result).deadlineAt, started + 60_000);
      assert.equal(details(result).pollMs, 10_000);
      assert.equal(typeof details(result).awaitId, "string");
      assert.ok(text(result).includes(canonical));
      assert.ok(text(result).includes(new Date(started + 60_000).toISOString()));
      assert.ok(text(result).includes("10s"));
      assert.ok(text(result).includes("woken once"));
      assert.ok(text(result).includes("If this session reloads before the wait settles, call await again."));
      main.tick();
      assert.equal(awaitMessages(main).length, before, "no wake before the condition changes");
      change();
      main.tick();
      const messages = awaitMessages(main);
      assert.equal(messages.length, before + 1, `one wake for ${canonical}`);
      const wake = messages[before]!;
      assert.equal(wake.message.display, true);
      assert.deepEqual(wake.options, { deliverAs: "followUp", triggerTurn: true });
      assert.ok(wake.message.content.startsWith(`Await held: ${canonical}.`), wake.message.content);
      assert.ok(wake.message.content.includes(expectedState), wake.message.content);
      const resultDetails = wake.message.details as Record<string, unknown>;
      assert.equal(resultDetails.held, true);
      assert.equal(resultDetails.outcome, "held");
      assert.equal(resultDetails.condition, canonical);
      assert.equal(resultDetails.checkedAt, clock.now());
      assert.equal(resultDetails.deadlineAt, started + 60_000);
      main.tick();
      assert.equal(awaitMessages(main).length, before + 1, "silence after the wait settles");
    }

    await round(
      { condition: "milestone", implementation: IMPL, milestone: "authorized", deadline: "1m" },
      `milestone ${IMPL} authorized`,
      "established",
      () => {
        reconcileMandate({
          coordinationDir: harness.coordinationDir,
          implementationId: IMPL,
          generation: 1,
          sessionFile: owner.sessionFile,
          runtimeId: owner.agentId,
          expectedRevision: baseline.revision,
          expectedDigest: baseline.digest,
        });
      },
    );

    await round(
      { condition: "execution", implementation: IMPL, state: "stopped", deadline: "1m" },
      `execution ${IMPL} stopped`,
      "stopped",
      () => {
        requestStop({
          coordinationDir: harness.coordinationDir,
          implementationId: IMPL,
          supervisorSessionId: main.sessionId,
          supervisorSessionFile: main.sessionFile,
          isSubagentProcess: false,
        });
        updateState(harness, (state) => {
          state.execution.state = "stopped";
        });
      },
    );

    await round(
      { condition: "owner-state", implementation: IMPL, state: "exited", deadline: "1m" },
      `owner-state ${IMPL} exited`,
      "exited",
      () => {
        updateState(harness, (state) => {
          assert.ok(state.owner);
          state.owner.status = "exited";
        });
      },
    );

    await round(
      { condition: "git-ref", repo, ref: "v1", deadline: "1m" },
      `git-ref ${repo} v1`,
      "refs/tags/v1",
      () => runGit(harness, repo, ["tag", "v1"]),
    );

    await round(
      { condition: "file-line", path: file, line: "ready", deadline: "1m" },
      `file-line ${file} ready`,
      file,
      () => writeFileSync(file, "ready\n"),
    );
  });

  test("a checkpoint quoting Run complete. does not wake; the exact line wakes once (stories 16, 18)", async () => {
    const { h: harness, owner } = await setup();
    mkdirSync(harness.coordinationDir, { recursive: true });
    const checkpoint = join(harness.coordinationDir, "checkpoint.md");
    writeFileSync(checkpoint, 'echo "Run complete."\n');
    const canonical = `file-line ${checkpoint} Run complete.`;

    const result = await awaitTool(owner, {
      condition: "file-line",
      path: checkpoint,
      line: "Run complete.",
      deadline: "5m",
    });
    assert.equal(result.isError, undefined, text(result));
    assert.equal(details(result).armed, true);
    assert.equal(details(result).condition, canonical);
    owner.tick();
    assert.equal(awaitMessages(owner).length, 0, "a quoted mention never matches");

    appendFileSync(checkpoint, "Run complete.\n");
    owner.tick();
    const messages = awaitMessages(owner);
    assert.equal(messages.length, 1, "the exact line wakes once");
    assert.equal(messages[0]!.message.display, true);
    assert.deepEqual(messages[0]!.options, { deliverAs: "followUp", triggerTurn: true });
    assert.ok(messages[0]!.message.content.startsWith(`Await held: ${canonical}.`));
    owner.tick();
    owner.tick();
    assert.equal(awaitMessages(owner).length, 1, "silence after the wake");
  });

  test("an already-held condition returns held in the tool result and sends no follow-up (story 13)", async () => {
    const { h: harness, owner, clock } = await setup();
    const file = join(harness.root, "already.txt");
    writeFileSync(file, "ready\n");
    const armed = countIntervals(owner);
    const started = clock.now();

    const result = await awaitTool(owner, {
      condition: "file-line",
      path: file,
      line: "ready",
      deadline: "1m",
    });

    assert.equal(result.isError, undefined, text(result));
    assert.equal(details(result).held, true);
    assert.equal(details(result).outcome, "held");
    assert.equal(details(result).condition, `file-line ${file} ready`);
    assert.ok(text(result).startsWith(`Await held: file-line ${file} ready.`), text(result));
    assert.equal(details(result).checkedAt, started);
    assert.equal(details(result).deadlineAt, started + 60_000);
    assert.deepEqual(armed, [], "nothing armed");
    owner.tick();
    assert.equal(awaitMessages(owner).length, 0, "no follow-up");
  });

  test("the deadline passing sends one still-waiting follow-up with the current state (story 15)", async () => {
    const { h: harness, main, owner, clock } = await setup();
    establish(harness, main, owner);
    const canonical = `owner-state ${IMPL} exited`;
    const started = clock.now();

    const result = await awaitTool(main, {
      condition: "owner-state",
      implementation: IMPL,
      state: "exited",
      deadline: "30s",
      poll: "10s",
    });
    assert.equal(result.isError, undefined, text(result));
    assert.equal(details(result).armed, true);
    assert.equal(details(result).deadlineAt, started + 30_000);

    clock.advance(29_999);
    main.tick();
    assert.equal(awaitMessages(main).length, 0, "nothing before the deadline");

    clock.advance(1);
    main.tick();
    const messages = awaitMessages(main);
    assert.equal(messages.length, 1, "exactly one still-waiting wake");
    const wake = messages[0]!;
    assert.equal(wake.message.display, true);
    assert.deepEqual(wake.options, { deliverAs: "followUp", triggerTurn: true });
    const iso = new Date(started + 30_000).toISOString();
    assert.ok(
      wake.message.content.startsWith(`Await still waiting: ${canonical}; deadline ${iso} passed.`),
      wake.message.content,
    );
    assert.ok(wake.message.content.includes("active"), wake.message.content);
    const wakeDetails = wake.message.details as Record<string, unknown>;
    assert.equal(wakeDetails.held, false);
    assert.equal(wakeDetails.outcome, "still waiting");
    assert.equal(wakeDetails.condition, canonical);
    assert.deepEqual(wakeDetails.state, { ownerState: "active" });
    assert.equal(wakeDetails.checkedAt, started + 30_000);
    assert.equal(wakeDetails.deadlineAt, started + 30_000);

    clock.advance(60_000);
    main.tick();
    assert.equal(awaitMessages(main).length, 1, "silence after the deadline wake");
  });

  test("refuses self-referential awaits and arms the supervisor on the same implementation (story 16)", async () => {
    const { h: harness, main, owner, worker } = await setup();
    establish(harness, main, owner);
    updateState(harness, (state) => {
      state.workers[worker.agentId] = workerRecord(worker);
    });

    const workerResult = await awaitTool(worker, {
      condition: "execution",
      implementation: IMPL,
      state: "running",
      deadline: "1m",
    });
    assert.equal(workerResult.isError, true);
    assert.equal(details(workerResult).code, "self-reference");
    assert.match(text(workerResult), /worker|owner|refus/i);

    const ownerResult = await awaitTool(owner, {
      condition: "owner-state",
      implementation: IMPL,
      state: "active",
      deadline: "1m",
    });
    assert.equal(ownerResult.isError, true);
    assert.equal(details(ownerResult).code, "self-reference");

    const artifact = join(harness.root, "main", "spill.txt");
    mkdirSync(dirname(artifact), { recursive: true });
    writeFileSync(artifact, "ready\n");
    const fileResult = await awaitTool(main, {
      condition: "file-line",
      path: artifact,
      line: "ready",
      deadline: "1m",
    });
    assert.equal(fileResult.isError, true);
    assert.equal(details(fileResult).code, "self-reference");

    const supervisor = await awaitTool(main, {
      condition: "execution",
      implementation: IMPL,
      state: "stopped",
      deadline: "1m",
    });
    assert.equal(supervisor.isError, undefined, text(supervisor));
    assert.equal(details(supervisor).armed, true);
  });

  test("refuses a file-line path through a symlink loop as an invalid refusal", async () => {
    const { h: harness, main } = await setup();
    const loop = join(harness.root, "loop.md");
    symlinkSync("loop.md", loop);

    const result = await awaitTool(main, {
      condition: "file-line",
      path: loop,
      line: "ready",
      deadline: "1m",
    });
    assert.equal(result.isError, true, text(result));
    assert.equal(details(result).code, "invalid", text(result));
    assert.ok(text(result).includes(loop), text(result));
    assert.match(text(result), /ELOOP/);
  });

  test("a failed sendMessage is logged once, keeps the wait armed and retries once (story 13)", async () => {
    const { h: harness, owner } = await setup();
    const file = join(harness.root, "retry.txt");
    writeFileSync(file, "pending\n");
    const result = await awaitTool(owner, {
      condition: "file-line",
      path: file,
      line: "ready",
      deadline: "1m",
    });
    assert.equal(result.isError, undefined, text(result));
    writeFileSync(file, "ready\n");

    const originalSend = owner.pi.sendMessage;
    let failures = 1;
    owner.pi.sendMessage = (message, options) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error("send failed");
      }
      originalSend(message, options);
    };
    const errors: unknown[][] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    try {
      assert.doesNotThrow(() => owner.tick(), "a send failure must not escape the tick");
      assert.equal(awaitMessages(owner).length, 0, "failed send delivered nothing");
      assert.equal(errors.length, 1, "the failure is logged");
      assert.match(String(errors[0]?.[0]), /^\[omp-automative-subagents\] await /);

      owner.tick();
      const messages = awaitMessages(owner);
      assert.equal(messages.length, 1, "the next tick retries and sends once");
      assert.equal(messages[0]!.message.display, true);
      assert.deepEqual(messages[0]!.options, { deliverAs: "followUp", triggerTurn: true });

      owner.tick();
      assert.equal(awaitMessages(owner).length, 1, "never sends again after a success");
      assert.equal(errors.length, 1, "logged once per wait");
    } finally {
      console.error = originalError;
      owner.pi.sendMessage = originalSend;
    }
  });

  test("session_shutdown clears an armed wait and later ticks send nothing (register entry 20)", async () => {
    const { h: harness, owner } = await setup();
    const file = join(harness.root, "shutdown.txt");
    writeFileSync(file, "pending\n");
    const result = await awaitTool(owner, {
      condition: "file-line",
      path: file,
      line: "ready",
      deadline: "1m",
    });
    assert.equal(result.isError, undefined, text(result));
    writeFileSync(file, "ready\n");

    await owner.fire("session_shutdown", {});
    owner.tick();
    assert.equal(awaitMessages(owner).length, 0, "a shutdown wait never wakes");
  });

  test("a repeated session_start clears waits armed under the previous ctx (register entry 20)", async () => {
    const { h: harness, owner } = await setup();
    const file = join(harness.root, "reload.txt");
    writeFileSync(file, "pending\n");
    const result = await awaitTool(owner, {
      condition: "file-line",
      path: file,
      line: "ready",
      deadline: "1m",
    });
    assert.equal(result.isError, undefined, text(result));
    writeFileSync(file, "ready\n");

    await owner.fire("session_start", {});
    owner.tick();
    assert.equal(awaitMessages(owner).length, 0, "a reload does not wake the old wait");
  });

  test("a tick re-entered during sendMessage sends one await follow-up (story 13)", async () => {
    const { h: harness, owner } = await setup();
    const file = join(harness.root, "reentrant.txt");
    writeFileSync(file, "pending\n");
    const result = await awaitTool(owner, {
      condition: "file-line",
      path: file,
      line: "ready",
      deadline: "1m",
    });
    assert.equal(result.isError, undefined, text(result));
    writeFileSync(file, "ready\n");

    const originalSend = owner.pi.sendMessage;
    let reentered = false;
    owner.pi.sendMessage = (message, options) => {
      if (!reentered) {
        reentered = true;
        owner.tick();
      }
      originalSend(message, options);
    };
    try {
      owner.tick();
      const messages = awaitMessages(owner);
      assert.equal(messages.length, 1, "a re-entrant tick never sends a second message");
      assert.equal(messages[0]!.message.display, true);
      assert.deepEqual(messages[0]!.options, { deliverAs: "followUp", triggerTurn: true });
      owner.tick();
      assert.equal(awaitMessages(owner).length, 1, "a late tick sends nothing");
    } finally {
      owner.pi.sendMessage = originalSend;
    }
  });

  test("a deadline after a thrown observation reports the error as the current state (story 15)", async () => {
    const { h: harness, main, owner, worker, clock } = await setup();
    establish(harness, main, owner);
    const canonical = `milestone ${IMPL} authorized`;
    const started = clock.now();
    const result = await awaitTool(worker, {
      condition: "milestone",
      implementation: IMPL,
      milestone: "authorized",
      deadline: "30s",
      poll: "10s",
    });
    assert.equal(result.isError, undefined, text(result));
    assert.equal(details(result).armed, true);

    mutateImplementation(
      harness.coordinationDir,
      IMPL,
      (state) => {
        assert.ok(state);
        state.verification = appendVerificationRecord(
          state.verification,
          {
            kind: "claim",
            contract: { ref: "ticket-102", revision: null },
            candidate: {
              state: "clean",
              identity: `sha256:${"a".repeat(64)}`,
              exact: true,
              dirty: false,
              head: "b".repeat(40),
              worktree: "/tmp/bad\u0000path",
              entries: 0,
              truncated: false,
              sensitivePathsDetected: 0,
              error: null,
              observedAt: 1,
            },
            snapshot: null,
            checkCommand: null,
            classification: "unverified-claim",
            result: "passed",
            behavioralClaim: "observation throw fixture",
            evidenceRef: "fixture",
            reviewKind: null,
            reviewResult: null,
            totals: null,
            base: null,
            patchId: null,
          },
          { now: Date.now, sessionId: main.sessionId },
        );
        return state;
      },
      { requireExisting: true },
    );

    const errors: unknown[][] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    try {
      clock.advance(30_000);
      worker.tick();
      const errorsForWait = errors.filter((args) => /^\[omp-automative-subagents\] await /.test(String(args[0])));
      assert.equal(errorsForWait.length, 1, "the observation error is logged once per wait");
      const messages = awaitMessages(worker);
      assert.equal(messages.length, 1, "exactly one still-waiting wake");
      const wake = messages[0]!;
      const iso = new Date(started + 30_000).toISOString();
      assert.ok(
        wake.message.content.startsWith(`Await still waiting: ${canonical}; deadline ${iso} passed.`),
        wake.message.content,
      );
      const wakeDetails = wake.message.details as { outcome?: string; state?: Record<string, unknown> };
      assert.equal(wakeDetails.outcome, "still waiting");
      assert.equal(wakeDetails.state?.registry, "unreadable");
      assert.match(String(wakeDetails.state?.detail), /null bytes|TypeError/i);
      worker.tick();
      assert.equal(awaitMessages(worker).length, 1, "silence after the deadline wake");
      assert.equal(errors.filter((args) => /^\[omp-automative-subagents\] await /.test(String(args[0]))).length, 1);
    } finally {
      console.error = originalError;
    }
  });
});
