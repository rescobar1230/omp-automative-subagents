import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { runAwaitCli } from "../../src/cli/await.ts";
import type { AwaitProbe } from "../../src/core/await.ts";
import {
  establishImplementation,
  mutateImplementation,
  ownerFromInput,
  reconcileMandate,
  requestStop,
  setMandateBaseline,
  type ImplementationState,
} from "../../src/core/coordination.ts";
import { createFakeClock, withTempDir, type FakeClock } from "../core/helpers.ts";

const IMPL = "impl-1";
const SUPERVISOR_ID = "supervisor-session";

function establishFixture(coordinationDir: string, id: string, ownerSessionFile: string): string {
  const supervisorSessionFile = join(dirname(ownerSessionFile), "supervisor.jsonl");
  establishImplementation({
    coordinationDir,
    implementationId: id,
    supervisorSessionId: SUPERVISOR_ID,
    supervisorSessionFile,
    owner: ownerFromInput(
      {
        generation: 1,
        name: "Orch",
        agent: "mp-orchestrator",
        runtimeId: "rt-owner-1",
        surface: "tmux",
        sessionFile: ownerSessionFile,
        sessionId: "owner-session-1",
        activityFile: null,
        contextStateFile: null,
        task: "own the implementation",
        loadout: null,
      },
      Date.now(),
    ),
  });
  return supervisorSessionFile;
}

function updateImplementation(
  coordinationDir: string,
  implementationId: string,
  update: (state: ImplementationState) => void,
): void {
  mutateImplementation(
    coordinationDir,
    implementationId,
    (state) => {
      assert.ok(state);
      update(state);
      return state;
    },
    { requireExisting: true },
  );
}

function runFixtureGit(dir: string, repo: string, args: string[]): void {
  const result = spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    env: { ...process.env, HOME: dir, GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_NOSYSTEM: "1" },
  });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
}

function createGitRepo(dir: string): string {
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  runFixtureGit(dir, repo, ["init", "-q", "-b", "main"]);
  runFixtureGit(dir, repo, ["config", "user.email", "test@example.com"]);
  runFixtureGit(dir, repo, ["config", "user.name", "Test"]);
  writeFileSync(join(repo, "file.txt"), "one\n");
  runFixtureGit(dir, repo, ["add", "."]);
  runFixtureGit(dir, repo, ["commit", "-q", "-m", "initial"]);
  return repo;
}

interface CliRun {
  code: 0 | 1 | 2;
  lines: string[];
  sleeps: number;
}

async function runInProcess(options: {
  argv: readonly string[];
  dir: string;
  coordinationDir: string;
  clock: FakeClock;
  onSleep?: (sleepCount: number) => void;
  env?: Record<string, string | undefined>;
  probe?: AwaitProbe;
}): Promise<CliRun> {
  const lines: string[] = [];
  let sleeps = 0;
  const code = await runAwaitCli(options.argv, {
    cwd: options.dir,
    env: options.env ?? { HOME: options.dir },
    coordinationDir: options.coordinationDir,
    probe: options.probe,
    now: () => options.clock.now(),
    sleep: async (ms) => {
      options.clock.advance(ms);
      sleeps += 1;
      options.onSleep?.(sleeps);
    },
    write: (line) => lines.push(line),
  });
  return { code, lines, sleeps };
}

interface AwaitResultJson {
  held: boolean;
  outcome: string;
  condition: string;
  state: unknown;
  checkedAt: number;
  deadlineAt: number;
}

function parseAwaitResult(run: CliRun): AwaitResultJson {
  assert.equal(run.lines.length, 1, "exactly one JSON line written");
  const parsed: unknown = JSON.parse(run.lines[0]);
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    !("held" in parsed) ||
    typeof parsed.held !== "boolean" ||
    !("outcome" in parsed) ||
    typeof parsed.outcome !== "string" ||
    !("condition" in parsed) ||
    typeof parsed.condition !== "string" ||
    !("state" in parsed) ||
    !("checkedAt" in parsed) ||
    typeof parsed.checkedAt !== "number" ||
    !("deadlineAt" in parsed) ||
    typeof parsed.deadlineAt !== "number"
  ) {
    assert.fail("await result JSON shape is invalid");
  }
  return {
    held: parsed.held,
    outcome: parsed.outcome,
    condition: parsed.condition,
    state: parsed.state,
    checkedAt: parsed.checkedAt,
    deadlineAt: parsed.deadlineAt,
  };
}

const MANDATE_PACKET = {
  briefRef: "brief.md#approved-scope",
  frontierRef: "frontier/ticket-101",
  frontierContractIds: ["contract-core"],
  contracts: [{ id: "contract-core", revision: "r1" }],
  decisions: ["decision-use-existing-seam"],
  unresolvedChoices: [],
  integrated: [],
  candidates: [],
  assignments: [],
  nextActions: ["complete the approved frontier"],
  exclusions: ["no push"],
};

describe("omp-await CLI acceptance", () => {
  test("usage errors and self-referential conditions exit 2 with one error line", async () => {
    await withTempDir("await-cli-usage", async (dir) => {
      const coordinationDir = join(dir, "coordination");
      const callerSession = join(dir, "sessions", "caller.jsonl");
      mkdirSync(dirname(callerSession), { recursive: true });
      writeFileSync(callerSession, "{}\n");
      establishFixture(coordinationDir, IMPL, callerSession);
      const checkpoint = join(dir, "checkpoint.md");
      writeFileSync(checkpoint, "Run complete.\n");

      const cases: Array<{ name: string; argv: string[]; env: Record<string, string | undefined> }> = [
        { name: "no deadline", argv: ["file-line", checkpoint, "Run complete."], env: { HOME: dir } },
        { name: "25h deadline", argv: ["file-line", checkpoint, "Run complete.", "--deadline", "25h"], env: { HOME: dir } },
        { name: "1441m deadline", argv: ["file-line", checkpoint, "Run complete.", "--deadline", "1441m"], env: { HOME: dir } },
        { name: "zero deadline", argv: ["file-line", checkpoint, "Run complete.", "--deadline", "0s"], env: { HOME: dir } },
        { name: "unknown kind", argv: ["bogus", "a", "b", "--deadline", "1m"], env: { HOME: dir } },
        { name: "wrong arity", argv: ["file-line", checkpoint, "--deadline", "1m"], env: { HOME: dir } },
        { name: "extra positional", argv: ["git-ref", dir, "HEAD", "extra", "--deadline", "1m"], env: { HOME: dir } },
        { name: "unknown milestone", argv: ["milestone", IMPL, "bogus", "--deadline", "1m"], env: { HOME: dir } },
        { name: "unknown owner state", argv: ["owner-state", IMPL, "bogus", "--deadline", "1m"], env: { HOME: dir } },
        { name: "unknown execution state", argv: ["execution", IMPL, "bogus", "--deadline", "1m"], env: { HOME: dir } },
        { name: "invalid implementation id", argv: ["milestone", "!bad", "authorized", "--deadline", "1m"], env: { HOME: dir } },
        { name: "empty ref", argv: ["git-ref", dir, "", "--deadline", "1m"], env: { HOME: dir } },
        { name: "ref starting with dash", argv: ["git-ref", dir, "--all", "--deadline", "1m"], env: { HOME: dir } },
        { name: "empty expected line", argv: ["file-line", checkpoint, "", "--deadline", "1m"], env: { HOME: dir } },
        { name: "whitespace-only expected line", argv: ["file-line", checkpoint, " ", "--deadline", "1m"], env: { HOME: dir } },
        { name: "expected line with newline", argv: ["file-line", checkpoint, "Run\ncomplete.", "--deadline", "1m"], env: { HOME: dir } },
        { name: "poll longer than deadline", argv: ["file-line", checkpoint, "Run complete.", "--deadline", "1m", "--poll", "2m"], env: { HOME: dir } },
        {
          name: "self-referential owner-state",
          argv: ["owner-state", IMPL, "active", "--deadline", "1m"],
          env: { HOME: dir, PI_SESSION_FILE: callerSession },
        },
      ];

      for (const entry of cases) {
        const lines: string[] = [];
        let sleeps = 0;
        const code = await runAwaitCli(entry.argv, {
          cwd: dir,
          env: entry.env,
          coordinationDir,
          now: () => 1_000,
          sleep: async () => {
            sleeps += 1;
          },
          write: (line) => lines.push(line),
        });
        assert.equal(code, 2, `${entry.name}: exit code`);
        assert.equal(lines.length, 1, `${entry.name}: exactly one JSON line`);
        const parsed: unknown = JSON.parse(lines[0]);
        if (
          parsed === null ||
          typeof parsed !== "object" ||
          Array.isArray(parsed) ||
          !("error" in parsed) ||
          typeof parsed.error !== "string"
        ) {
          assert.fail(`${entry.name}: expected an error object`);
        }
        assert.ok(parsed.error.length > 0, `${entry.name}: error message present`);
        if (entry.name === "self-referential owner-state") {
          assert.match(parsed.error, /refus/i);
          assert.match(parsed.error, /owner/i);
        }
        assert.equal(sleeps, 0, `${entry.name}: no polling on a usage error`);
      }
    });
  });

  test("deadline passes with the condition false and exits 1 with the current state", async () => {
    await withTempDir("await-cli-deadline", async (dir) => {
      const coordinationDir = join(dir, "coordination");
      const ownerSessionFile = join(dir, "sessions", "owner.jsonl");
      establishFixture(coordinationDir, IMPL, ownerSessionFile);
      const clock = createFakeClock(1_000_000);
      const run = await runInProcess({
        argv: ["owner-state", IMPL, "exited", "--deadline", "30s", "--poll", "10s"],
        dir,
        coordinationDir,
        clock,
      });
      assert.equal(run.code, 1);
      assert.equal(run.sleeps, 3);
      const result = parseAwaitResult(run);
      assert.equal(result.held, false);
      assert.equal(result.outcome, "still waiting");
      assert.equal(result.condition, `owner-state ${IMPL} exited`);
      assert.equal(result.checkedAt, 1_030_000);
      assert.equal(result.deadlineAt, 1_030_000);
      if (result.state === null || typeof result.state !== "object" || !("ownerState" in result.state)) {
        assert.fail("state.ownerState missing");
      }
      assert.equal(result.state.ownerState, "active");
    });
  });

  test("milestone authorized holds once the mandate is reconciled", async () => {
    await withTempDir("await-cli-milestone", async (dir) => {
      const coordinationDir = join(dir, "coordination");
      const ownerSessionFile = join(dir, "sessions", "owner.jsonl");
      const supervisorSessionFile = establishFixture(coordinationDir, IMPL, ownerSessionFile);
      const { baseline } = setMandateBaseline({
        coordinationDir,
        implementationId: IMPL,
        supervisorSessionId: SUPERVISOR_ID,
        supervisorSessionFile,
        packet: MANDATE_PACKET,
      });
      const clock = createFakeClock(1_000_000);
      const run = await runInProcess({
        argv: ["milestone", IMPL, "authorized", "--deadline", "1m"],
        dir,
        coordinationDir,
        clock,
        onSleep: (sleepCount) => {
          if (sleepCount !== 2) return;
          reconcileMandate({
            coordinationDir,
            implementationId: IMPL,
            generation: 1,
            sessionFile: ownerSessionFile,
            runtimeId: "rt-owner-1",
            expectedRevision: baseline.revision,
            expectedDigest: baseline.digest,
          });
        },
      });
      assert.equal(run.code, 0);
      assert.equal(run.sleeps, 2);
      const result = parseAwaitResult(run);
      assert.equal(result.held, true);
      assert.equal(result.outcome, "held");
      assert.equal(result.condition, `milestone ${IMPL} authorized`);
      assert.equal(result.checkedAt, 1_020_000);
      assert.equal(result.deadlineAt, 1_060_000);
      if (
        result.state === null ||
        typeof result.state !== "object" ||
        !("milestone" in result.state) ||
        !("established" in result.state) ||
        !("detail" in result.state)
      ) {
        assert.fail("milestone state missing");
      }
      assert.equal(result.state.milestone, "authorized");
      assert.equal(result.state.established, true);
      assert.equal(typeof result.state.detail, "string");
    });
  });

  test("owner-state exited holds once the owner exits", async () => {
    await withTempDir("await-cli-owner", async (dir) => {
      const coordinationDir = join(dir, "coordination");
      const ownerSessionFile = join(dir, "sessions", "owner.jsonl");
      establishFixture(coordinationDir, IMPL, ownerSessionFile);
      const clock = createFakeClock(1_000_000);
      const run = await runInProcess({
        argv: ["owner-state", IMPL, "exited", "--deadline", "1m"],
        dir,
        coordinationDir,
        clock,
        onSleep: (sleepCount) => {
          if (sleepCount !== 2) return;
          updateImplementation(coordinationDir, IMPL, (state) => {
            assert.ok(state.owner);
            state.owner.status = "exited";
          });
        },
      });
      assert.equal(run.code, 0);
      assert.equal(run.sleeps, 2);
      const result = parseAwaitResult(run);
      assert.equal(result.held, true);
      assert.equal(result.outcome, "held");
      assert.equal(result.condition, `owner-state ${IMPL} exited`);
      assert.equal(result.checkedAt, 1_020_000);
      if (result.state === null || typeof result.state !== "object" || !("ownerState" in result.state)) {
        assert.fail("state.ownerState missing");
      }
      assert.equal(result.state.ownerState, "exited");
    });
  });

  test("execution stopped holds once execution is stopped", async () => {
    await withTempDir("await-cli-execution", async (dir) => {
      const coordinationDir = join(dir, "coordination");
      const ownerSessionFile = join(dir, "sessions", "owner.jsonl");
      const supervisorSessionFile = establishFixture(coordinationDir, IMPL, ownerSessionFile);
      const clock = createFakeClock(1_000_000);
      const run = await runInProcess({
        argv: ["execution", IMPL, "stopped", "--deadline", "1m"],
        dir,
        coordinationDir,
        clock,
        onSleep: (sleepCount) => {
          if (sleepCount !== 2) return;
          requestStop({
            coordinationDir,
            implementationId: IMPL,
            supervisorSessionId: SUPERVISOR_ID,
            supervisorSessionFile,
            isSubagentProcess: false,
          });
          updateImplementation(coordinationDir, IMPL, (state) => {
            state.execution.state = "stopped";
          });
        },
      });
      assert.equal(run.code, 0);
      assert.equal(run.sleeps, 2);
      const result = parseAwaitResult(run);
      assert.equal(result.held, true);
      assert.equal(result.outcome, "held");
      assert.equal(result.condition, `execution ${IMPL} stopped`);
      assert.equal(result.checkedAt, 1_020_000);
      if (result.state === null || typeof result.state !== "object" || !("executionState" in result.state)) {
        assert.fail("state.executionState missing");
      }
      assert.equal(result.state.executionState, "stopped");
    });
  });

  test("git-ref holds once the tag exists", async () => {
    await withTempDir("await-cli-git", async (dir) => {
      const coordinationDir = join(dir, "coordination");
      const ownerSessionFile = join(dir, "sessions", "owner.jsonl");
      establishFixture(coordinationDir, IMPL, ownerSessionFile);
      const repo = createGitRepo(dir);
      const clock = createFakeClock(1_000_000);
      const run = await runInProcess({
        argv: ["git-ref", repo, "v1", "--deadline", "1m"],
        dir,
        coordinationDir,
        clock,
        onSleep: (sleepCount) => {
          if (sleepCount !== 2) return;
          runFixtureGit(dir, repo, ["tag", "v1"]);
        },
      });
      assert.equal(run.code, 0);
      assert.equal(run.sleeps, 2);
      const result = parseAwaitResult(run);
      assert.equal(result.held, true);
      assert.equal(result.outcome, "held");
      assert.equal(result.condition, `git-ref ${repo} v1`);
      assert.equal(result.checkedAt, 1_020_000);
      if (
        result.state === null ||
        typeof result.state !== "object" ||
        !("ref" in result.state) ||
        !("fullName" in result.state) ||
        !("sha" in result.state)
      ) {
        assert.fail("git-ref state missing");
      }
      assert.equal(result.state.ref, "v1");
      assert.equal(result.state.fullName, "refs/tags/v1");
      assert.match(String(result.state.sha), /^[0-9a-f]{40}$/);
    });
  });

  test("file-line holds once the expected whole line appears", async () => {
    await withTempDir("await-cli-file", async (dir) => {
      const coordinationDir = join(dir, "coordination");
      const ownerSessionFile = join(dir, "sessions", "owner.jsonl");
      establishFixture(coordinationDir, IMPL, ownerSessionFile);
      const file = join(dir, "wait.log");
      writeFileSync(file, "pending\n");
      const clock = createFakeClock(1_000_000);
      const run = await runInProcess({
        argv: ["file-line", "wait.log", "ready", "--deadline", "1m"],
        dir,
        coordinationDir,
        clock,
        onSleep: (sleepCount) => {
          if (sleepCount !== 2) return;
          writeFileSync(file, "ready\n");
        },
      });
      assert.equal(run.code, 0);
      assert.equal(run.sleeps, 2);
      const result = parseAwaitResult(run);
      assert.equal(result.held, true);
      assert.equal(result.outcome, "held");
      assert.equal(result.condition, `file-line ${file} ready`);
      assert.equal(result.checkedAt, 1_020_000);
      if (
        result.state === null ||
        typeof result.state !== "object" ||
        !("path" in result.state) ||
        !("exists" in result.state)
      ) {
        assert.fail("file-line state missing");
      }
      assert.equal(result.state.path, file);
      assert.equal(result.state.exists, true);
    });
  });

  test("checkpoint file holding a quoted marker waits until the exact Run complete. line is appended", async () => {
    await withTempDir("await-cli-checkpoint", async (dir) => {
      const coordinationDir = join(dir, "coordination");
      const ownerSessionFile = join(dir, "sessions", "owner.jsonl");
      establishFixture(coordinationDir, IMPL, ownerSessionFile);
      const checkpoint = join(dir, "checkpoint.md");
      writeFileSync(checkpoint, 'echo "Run complete."\n');
      const clock = createFakeClock(1_000_000);
      const run = await runInProcess({
        argv: ["file-line", "checkpoint.md", "Run complete.", "--deadline", "1m"],
        dir,
        coordinationDir,
        clock,
        onSleep: (sleepCount) => {
          if (sleepCount !== 2) return;
          appendFileSync(checkpoint, "Run complete.\n");
        },
      });
      assert.equal(run.code, 0);
      assert.equal(run.sleeps, 2);
      const result = parseAwaitResult(run);
      assert.equal(result.held, true);
      assert.equal(result.outcome, "held");
      assert.equal(result.checkedAt, 1_020_000);
      if (
        result.state === null ||
        typeof result.state !== "object" ||
        !("path" in result.state) ||
        !("exists" in result.state)
      ) {
        assert.fail("file-line state missing");
      }
      assert.equal(result.state.path, checkpoint);
      assert.equal(result.state.exists, true);
    });
  });

  test("a thrown observation writes one still-waiting JSON line and exits 1 at the deadline", async () => {
    await withTempDir("await-cli-throw", async (dir) => {
      const clock = createFakeClock(1_000);
      const probe: AwaitProbe = {
        readImplementation: () => ({}) as ImplementationState,
        milestone: () => {
          throw new TypeError("malformed verification record");
        },
        resolveRef: () => ({ fullName: null, sha: null }),
        readText: () => null,
      };
      const run = await runInProcess({
        argv: ["milestone", IMPL, "authorized", "--deadline", "20s", "--poll", "10s"],
        dir,
        coordinationDir: join(dir, "coordination"),
        clock,
        probe,
      });
      assert.equal(run.code, 1);
      const result = parseAwaitResult(run);
      assert.equal(result.held, false);
      assert.equal(result.outcome, "still waiting");
      assert.deepEqual(result.state, { registry: "unreadable", detail: "malformed verification record" });
      assert.equal(result.checkedAt, 21_000);
      assert.equal(result.deadlineAt, 21_000);
    });
  });

  test("launcher bin/omp-await.mjs reports a symlink-loop file-line path as a usage error with one JSON line", async () => {
    await withTempDir("await-cli-eloop", (dir) => {
      const loop = join(dir, "loop.md");
      symlinkSync("loop.md", loop);
      const sessionFile = join(dir, "sessions", "caller.jsonl");
      mkdirSync(dirname(sessionFile), { recursive: true });
      writeFileSync(sessionFile, "{}\n");
      const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
      const launcher = join(root, "bin", "omp-await.mjs");
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir, PI_SESSION_FILE: sessionFile };
      const run = spawnSync(
        process.execPath,
        [launcher, "file-line", loop, "Run complete.", "--deadline", "10s"],
        { cwd: root, encoding: "utf8", env, timeout: 30_000 },
      );

      assert.equal(run.status, 2, run.stderr || run.stdout);
      const lines = run.stdout.trimEnd().split("\n");
      assert.equal(lines.length, 1, "exactly one JSON line");
      const parsed: unknown = JSON.parse(lines[0]);
      if (
        parsed === null ||
        typeof parsed !== "object" ||
        Array.isArray(parsed) ||
        !("error" in parsed) ||
        typeof parsed.error !== "string"
      ) {
        assert.fail("usage-error result JSON shape is invalid");
      }
      assert.ok(parsed.error.includes(loop), parsed.error);
      assert.match(parsed.error, /ELOOP/);
    });
  });

  test("launcher bin/omp-await.mjs holds an already-held file-line and refuses a missing deadline", async () => {
    await withTempDir("await-cli-child", (dir) => {
      const checkpoint = join(dir, "checkpoint.md");
      writeFileSync(checkpoint, "Run complete.\n");
      const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
      const launcher = join(root, "bin", "omp-await.mjs");
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir };
      delete env.PI_SESSION_FILE;
      const run = (args: string[]) =>
        spawnSync(process.execPath, [launcher, ...args], {
          cwd: root,
          encoding: "utf8",
          env,
          timeout: 30_000,
        });

      const held = run(["file-line", checkpoint, "Run complete.", "--deadline", "10s"]);
      assert.ok(held.stdout.trim().length > 0, `launcher printed no result: ${held.stderr}`);
      assert.equal(held.status, 0, held.stderr || held.stdout);
      const heldLines = held.stdout.trimEnd().split("\n");
      assert.equal(heldLines.length, 1, "exactly one JSON line");
      const heldParsed: unknown = JSON.parse(heldLines[0]);
      if (
        heldParsed === null ||
        typeof heldParsed !== "object" ||
        Array.isArray(heldParsed) ||
        !("held" in heldParsed) ||
        typeof heldParsed.held !== "boolean" ||
        !("outcome" in heldParsed) ||
        typeof heldParsed.outcome !== "string"
      ) {
        assert.fail("held result JSON shape is invalid");
      }
      assert.equal(heldParsed.held, true);
      assert.equal(heldParsed.outcome, "held");

      const missing = run(["file-line", checkpoint, "Run complete."]);
      assert.equal(missing.status, 2, missing.stderr || missing.stdout);
      const missingLines = missing.stdout.trimEnd().split("\n");
      assert.equal(missingLines.length, 1, "exactly one JSON line");
      const missingParsed: unknown = JSON.parse(missingLines[0]);
      if (
        missingParsed === null ||
        typeof missingParsed !== "object" ||
        Array.isArray(missingParsed) ||
        !("error" in missingParsed) ||
        typeof missingParsed.error !== "string"
      ) {
        assert.fail("missing-deadline result JSON shape is invalid");
      }
      assert.ok(missingParsed.error.length > 0);
    });
  });
});
