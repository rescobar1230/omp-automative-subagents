/**
 * Succession record core tests (stories 26, 28, 37, 43).
 *
 * Seam: the public functions of `src/core/succession.ts` against temp
 * coordination directories (`tests/core/helpers.ts`). The cross-process claim
 * race runs the TypeScript core through `tsx`, like the registry's independent
 * writers test.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  beginHandover,
  CoordinationError,
  establishImplementation,
  ownerFromInput,
  readImplementation,
  requestStop,
  setMandateBaseline,
} from "../../src/core/coordination.ts";
import {
  armSuccession,
  claimSuccession,
  createChain,
  ensureChainForSession,
  failSuccession,
  findChainForSession,
  findChainForSupersededSession,
  issueSuccessionToken,
  readSuccessionRecord,
  resolveSupervisor,
  mutateSuccessionRecord,
  settleSuccessionOwed,
  successionAttemptIdentity,
  successionChainDir,
  successionTermDir,
  type SuccessionForm,
  type SuccessionRecord,
  type SupervisorIdentity,
} from "../../src/core/succession.ts";
import { clockedCoordinationIo, createFakeClock, withTempDir } from "./helpers.ts";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SUCCESSION_PATH = join(REPO_ROOT, "src", "core", "succession.ts");

function expectError(fn: () => unknown, code: string): CoordinationError {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, `expected a CoordinationError with code "${code}", but nothing was thrown`);
  const error = thrown as CoordinationError;
  assert.equal(error.name, "CoordinationError");
  assert.equal(error.code, code, error.message);
  return error;
}

describe("succession record", () => {
  it("starts a chain at term 1 and keeps two chains on one directory independent (stories 26, 43)", async () => {
    await withTempDir("core-succession", async (root) => {
      const clock = createFakeClock();
      const io = clockedCoordinationIo(clock);
      const coordinationDir = join(root, "coord");
      const alice: SupervisorIdentity = { sessionId: "session-alice", sessionFile: join(root, "alice.jsonl") };
      const bob: SupervisorIdentity = { sessionId: "session-bob", sessionFile: null };

      const first = createChain({ coordinationDir, supervisor: alice, io });
      const second = createChain({ coordinationDir, supervisor: bob, io });

      assert.notEqual(first.chain, second.chain);
      assert.equal(first.version, 1);
      assert.equal(first.revision, 1);
      assert.equal(first.succession, null);
      assert.equal(first.current.term, 1);
      assert.equal(first.current.sessionId, alice.sessionId);
      assert.equal(first.current.sessionFile, alice.sessionFile);

      const firstDir = successionChainDir(coordinationDir, first.chain);
      assert.equal(firstDir, join(coordinationDir, "successions", first.chain));
      assert.ok(existsSync(join(firstDir, "record.json")));
      assert.equal(successionTermDir(coordinationDir, first.chain, 2), join(firstDir, "2"));
      assert.deepEqual(readSuccessionRecord(coordinationDir, first.chain, io), first);

      mutateSuccessionRecord(
        coordinationDir,
        first.chain,
        (record) => {
          const moved: SuccessionRecord = { ...record, current: { ...record.current, sessionId: "session-moved" } };
          return { result: moved, record: moved };
        },
        { io },
      );

      const afterFirst = readSuccessionRecord(coordinationDir, first.chain, io);
      assert.equal(afterFirst?.current.sessionId, "session-moved");
      assert.equal(afterFirst?.current.term, 1, "a plain mutation never advances the term");
      assert.equal(afterFirst?.revision, first.revision + 1);
      const afterSecond = readSuccessionRecord(coordinationDir, second.chain, io);
      assert.equal(afterSecond?.current.sessionId, bob.sessionId);
      assert.equal(afterSecond?.revision, 1);
      assert.equal(afterSecond?.current.term, 1);
    });
  });

  it("issues a single-use token to the current term and stores only its digest (story 28)", async () => {
    await withTempDir("core-succession", async (root) => {
      const clock = createFakeClock();
      const io = clockedCoordinationIo(clock);
      const coordinationDir = join(root, "coord");
      const alice: SupervisorIdentity = { sessionId: "session-alice", sessionFile: join(root, "alice.jsonl") };
      const fresh: SupervisorIdentity = { sessionId: "session-fresh", sessionFile: join(root, "fresh.jsonl") };
      const created = createChain({ coordinationDir, supervisor: alice, io });

      expectError(
        () => issueSuccessionToken({ coordinationDir, chain: created.chain, supervisor: fresh, io }),
        "forbidden",
      );
      assert.equal(readSuccessionRecord(coordinationDir, created.chain, io)?.succession, null);

      const { token, record } = issueSuccessionToken({
        coordinationDir,
        chain: created.chain,
        supervisor: alice,
        io,
      });
      assert.ok(token.startsWith(`${created.chain}.`));
      assert.match(token.slice(created.chain.length + 1), /^[A-Za-z0-9_-]{43}$/);
      assert.equal(record.current.term, 1, "issuing a token never advances the term");
      assert.equal(record.succession?.state, "launching");
      assert.equal(record.succession?.fromTerm, 1);
      assert.equal(record.succession?.tokenDigest, createHash("sha256").update(token).digest("hex"));

      const raw = readFileSync(join(successionChainDir(coordinationDir, created.chain), "record.json"), "utf8");
      assert.ok(!raw.includes(token), "the whole token must never be stored");
      assert.ok(!raw.includes(token.slice(created.chain.length + 1)), "the token secret must never be stored");

      const claimed = claimSuccession({ coordinationDir, token, claimant: fresh, io });
      assert.equal(claimed.current.term, 2);
      assert.equal(claimed.current.sessionId, fresh.sessionId);
      assert.equal(claimed.current.sessionFile, fresh.sessionFile);
      assert.equal(claimed.succession?.state, "closed", "a claim that owes nothing is complete");
      assert.equal(claimed.succession?.fromTerm, 1);

      expectError(() => claimSuccession({ coordinationDir, token, claimant: fresh, io }), "conflict");
      const after = readSuccessionRecord(coordinationDir, created.chain, io);
      assert.equal(after?.current.term, 2);
      assert.equal(after?.current.sessionId, fresh.sessionId);
      assert.equal(after?.revision, claimed.revision);
    });
  });

  it("refuses a wrong token, another chain's token or a claim with no attempt without changing the record (stories 26, 28)", async () => {
    await withTempDir("core-succession", async (root) => {
      const clock = createFakeClock();
      const io = clockedCoordinationIo(clock);
      const coordinationDir = join(root, "coord");
      const alice: SupervisorIdentity = { sessionId: "session-alice", sessionFile: null };
      const bob: SupervisorIdentity = { sessionId: "session-bob", sessionFile: null };
      const fresh: SupervisorIdentity = { sessionId: "session-fresh", sessionFile: null };
      const first = createChain({ coordinationDir, supervisor: alice, io });
      const second = createChain({ coordinationDir, supervisor: bob, io });

      // No launching attempt yet: a well-formed token is refused, revision intact.
      expectError(
        () => claimSuccession({ coordinationDir, token: `${first.chain}.${"A".repeat(43)}`, claimant: fresh, io }),
        "forbidden",
      );
      assert.deepEqual(readSuccessionRecord(coordinationDir, first.chain, io), first);

      const { token } = issueSuccessionToken({ coordinationDir, chain: first.chain, supervisor: alice, io });
      const before = readSuccessionRecord(coordinationDir, first.chain, io);

      // A wrong secret for the right chain is refused and changes nothing.
      expectError(
        () => claimSuccession({ coordinationDir, token: `${first.chain}.${"B".repeat(43)}`, claimant: fresh, io }),
        "forbidden",
      );
      assert.deepEqual(readSuccessionRecord(coordinationDir, first.chain, io), before);

      // A token naming another chain can only touch that chain; with no attempt
      // there it is refused and the first chain is untouched.
      expectError(
        () => claimSuccession({ coordinationDir, token: `${second.chain}.${"C".repeat(43)}`, claimant: fresh, io }),
        "forbidden",
      );
      assert.deepEqual(readSuccessionRecord(coordinationDir, first.chain, io), before);
      assert.equal(readSuccessionRecord(coordinationDir, second.chain, io)?.succession, null);
      assert.ok(token.startsWith(`${first.chain}.`));

      // A well-formed token for an unknown chain is refused and leaves no
      // directory behind: a refused claim has no filesystem side effect.
      const unknownChain = "unknown-chain";
      expectError(
        () => claimSuccession({ coordinationDir, token: `${unknownChain}.${"D".repeat(43)}`, claimant: fresh, io }),
        "not-found",
      );
      assert.ok(!existsSync(join(coordinationDir, "successions", unknownChain)));
    });
  });

  it("finds a chain by its current term and fails closed on a corrupt or unreadable record (stories 26, 43)", async () => {
    await withTempDir("core-succession", async (root) => {
      const clock = createFakeClock();
      const io = clockedCoordinationIo(clock);
      const coordinationDir = join(root, "coord");
      const alice: SupervisorIdentity = { sessionId: "session-alice", sessionFile: null };
      const fresh: SupervisorIdentity = { sessionId: "session-fresh", sessionFile: null };
      const created = createChain({ coordinationDir, supervisor: alice, io });
      assert.equal(findChainForSession(coordinationDir, alice.sessionId, io), created.chain);
      assert.equal(findChainForSession(coordinationDir, "session-nobody", io), null);
      assert.equal(readSuccessionRecord(coordinationDir, "missing-chain", io), null);

      const { token } = issueSuccessionToken({ coordinationDir, chain: created.chain, supervisor: alice, io });
      claimSuccession({ coordinationDir, token, claimant: fresh, io });

      // Only the current term's session names the chain.
      assert.equal(findChainForSession(coordinationDir, alice.sessionId, io), null);
      assert.equal(findChainForSession(coordinationDir, fresh.sessionId, io), created.chain);

      const path = join(successionChainDir(coordinationDir, created.chain), "record.json");
      writeFileSync(path, '{"version": 1, "chain": "', "utf8");
      expectError(() => readSuccessionRecord(coordinationDir, created.chain, io), "corrupt");
      expectError(() => findChainForSession(coordinationDir, fresh.sessionId, io), "corrupt");
      expectError(
        () => mutateSuccessionRecord(coordinationDir, created.chain, (record) => ({ result: record }), { io }),
        "corrupt",
      );

      const unreadableIo = {
        ...io,
        readFile: (file: string) => (file.endsWith("record.json") ? null : io.readFile(file)),
      };
      expectError(() => readSuccessionRecord(coordinationDir, created.chain, unreadableIo), "corrupt");
    });
  });

  it("find-or-create is atomic across processes: one session ends with one chain (stories 27, 43)", async () => {
    await withTempDir("core-succession", async (root) => {
      const coordinationDir = join(root, "coord");
      const sessionId = "session-race";
      const workerScript = join(root, "ensure-worker.mjs");
      writeFileSync(
        workerScript,
        [
          "import { setTimeout as delay } from 'node:timers/promises';",
          "const [successionUrl, coordinationDir, sessionId] = process.argv.slice(2);",
          "// The core's URL is only known at run time (the parent passes it), so the import is dynamic.",
          "const succession = await import(successionUrl);",
          "// `busy` is lock contention, not a chain outcome: retry it, bounded.",
          "for (let attempt = 0; attempt < 200; attempt += 1) {",
          "  try {",
          "    const record = succession.ensureChainForSession({",
          "      coordinationDir,",
          "      supervisor: { sessionId, sessionFile: null },",
          "    });",
          "    process.stdout.write(JSON.stringify({ ok: true, chain: record.chain, term: record.current.term }));",
          "    process.exit(0);",
          "  } catch (error) {",
          "    if (error.code === 'busy') {",
          "      await delay(10);",
          "      continue;",
          "    }",
          "    process.stdout.write(JSON.stringify({ ok: false, code: error.code, message: error.message }));",
          "    process.exit(0);",
          "  }",
          "}",
          "process.stdout.write(JSON.stringify({ ok: false, code: 'busy' }));",
          "",
        ].join("\n"),
        "utf8",
      );

      const runs = Array.from({ length: 6 }, async () => {
        const child = spawn(
          process.execPath,
          ["--import", "tsx", workerScript, pathToFileURL(SUCCESSION_PATH).href, coordinationDir, sessionId],
          { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => {
          stdout += chunk;
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk;
        });
        const [code] = await once(child, "close");
        if (code !== 0) throw new Error(`finder exited ${code}: ${stderr}`);
        try {
          return JSON.parse(stdout) as { ok: boolean; chain?: string; term?: number; code?: string; message?: string };
        } catch {
          throw new Error(`finder produced unreadable output: ${stdout} ${stderr}`);
        }
      });

      const outcomes = await Promise.all(runs);
      for (const outcome of outcomes) assert.equal(outcome.ok, true, JSON.stringify(outcome));
      const chains = new Set(outcomes.map((outcome) => outcome.chain));
      assert.equal(chains.size, 1, `expected one chain, got ${JSON.stringify(outcomes)}`);

      const chainDirs = readdirSync(join(coordinationDir, "successions")).filter((name) =>
        existsSync(join(coordinationDir, "successions", name, "record.json")),
      );
      assert.deepEqual(chainDirs, [...chains], "only the winning chain has a record");
      assert.equal(findChainForSession(coordinationDir, sessionId), [...chains][0]);
    });
  });

  it("a stale by-session index refuses find-or-create and names the index path (stories 27, 43)", async () => {
    await withTempDir("core-succession", async (root) => {
      const clock = createFakeClock();
      const io = clockedCoordinationIo(clock);
      const coordinationDir = join(root, "coord");
      const alice: SupervisorIdentity = { sessionId: "session-alice", sessionFile: null };
      const bob: SupervisorIdentity = { sessionId: "session-bob", sessionFile: null };
      const created = createChain({ coordinationDir, supervisor: alice, io });
      // A claim writes the index before the record, so a crash can leave an
      // index naming a chain whose current term is someone else.
      const indexPath = join(
        coordinationDir,
        "successions",
        "by-session",
        createHash("sha256").update(bob.sessionId).digest("hex"),
      );
      writeFileSync(indexPath, `${created.chain}\n`, "utf8");

      assert.equal(findChainForSession(coordinationDir, bob.sessionId, io), null);
      const error = expectError(
        () => ensureChainForSession({ coordinationDir, supervisor: bob, io }),
        "conflict",
      );
      assert.equal(error.recoverable, false);
      assert.ok(error.message.includes(indexPath), `the refusal names the stale index path: ${error.message}`);

      const chainDirs = readdirSync(join(coordinationDir, "successions")).filter((name) =>
        existsSync(join(coordinationDir, "successions", name, "record.json")),
      );
      assert.deepEqual(chainDirs, [created.chain], "a refused find-or-create creates no chain");
      assert.equal(readFileSync(indexPath, "utf8"), `${created.chain}\n`, "the stale index is untouched");
    });
  });

  it("allows exactly one of several concurrent claims to win (story 37)", async () => {
    await withTempDir("core-succession", async (root) => {
      const coordinationDir = join(root, "coord");
      const alice: SupervisorIdentity = { sessionId: "session-alice", sessionFile: null };
      const created = createChain({ coordinationDir, supervisor: alice });
      const { token } = issueSuccessionToken({ coordinationDir, chain: created.chain, supervisor: alice });

      const workerScript = join(root, "claim-worker.mjs");
      writeFileSync(
        workerScript,
        [
          "import { setTimeout as delay } from 'node:timers/promises';",
          "const [successionUrl, coordinationDir, token, sessionId] = process.argv.slice(2);",
          "// The core's URL is only known at run time (the parent passes it), so the import is dynamic.",
          "const succession = await import(successionUrl);",
          "const claimant = { sessionId, sessionFile: null };",
          "// `busy` is lock contention, not a claim outcome: retry it, bounded.",
          "for (let attempt = 0; attempt < 200; attempt += 1) {",
          "  try {",
          "    const record = succession.claimSuccession({ coordinationDir, token, claimant });",
          "    process.stdout.write(JSON.stringify({ sessionId, ok: true, term: record.current.term }));",
          "    process.exit(0);",
          "  } catch (error) {",
          "    if (error.code === 'busy') {",
          "      await delay(10);",
          "      continue;",
          "    }",
          "    process.stdout.write(JSON.stringify({ sessionId, ok: false, code: error.code }));",
          "    process.exit(0);",
          "  }",
          "}",
          "process.stdout.write(JSON.stringify({ sessionId, ok: false, code: 'busy' }));",
          "",
        ].join("\n"),
        "utf8",
      );

      const claimantIds = ["claimant-1", "claimant-2", "claimant-3", "claimant-4", "claimant-5", "claimant-6"];
      const runs = claimantIds.map(async (sessionId) => {
        const child = spawn(
          process.execPath,
          [
            "--import",
            "tsx",
            workerScript,
            pathToFileURL(SUCCESSION_PATH).href,
            coordinationDir,
            token,
            sessionId,
          ],
          { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => {
          stdout += chunk;
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk;
        });
        // `close` (not `exit`) so both pipes are drained before parsing.
        const [code] = await once(child, "close");
        if (code !== 0) throw new Error(`claimant ${sessionId} exited ${code}: ${stderr}`);
        try {
          return JSON.parse(stdout) as { sessionId: string; ok: boolean; term?: number; code?: string };
        } catch {
          throw new Error(`claimant ${sessionId} produced unreadable output: ${stdout} ${stderr}`);
        }
      });

      const outcomes = await Promise.all(runs);
      const winners = outcomes.filter((outcome) => outcome.ok);
      assert.equal(winners.length, 1, `expected one winner, got ${JSON.stringify(outcomes)}`);
      assert.equal(winners[0].term, 2);
      for (const loser of outcomes.filter((outcome) => !outcome.ok)) {
        assert.equal(loser.code, "conflict", JSON.stringify(loser));
      }

      const record = readSuccessionRecord(coordinationDir, created.chain);
      assert.equal(record?.current.term, 2);
      assert.equal(record?.current.sessionId, winners[0].sessionId);
      assert.equal(record?.succession?.state, "closed", "a claim that owes nothing is complete");
      assert.ok(!existsSync(join(successionChainDir(coordinationDir, created.chain), "record.lock")));
    });
  });

  it("records the brief form at arming and carries it through issue and claim (stories 2, 3)", async () => {
    await withTempDir("core-succession-form", async (root) => {
      const clock = createFakeClock();
      const io = clockedCoordinationIo(clock);
      const coordinationDir = join(root, "coord");
      for (const form of ["managed", "plain"] as const) {
        const supervisor: SupervisorIdentity = {
          sessionId: `session-${form}`,
          sessionFile: join(root, `${form}.jsonl`),
        };
        const fresh: SupervisorIdentity = { sessionId: `session-fresh-${form}`, sessionFile: null };
        const created = createChain({ coordinationDir, supervisor, io });

        const armed = armSuccession({
          coordinationDir,
          chain: created.chain,
          supervisor,
          reason: "command",
          form,
          io,
        });
        assert.equal(armed.succession?.form, form, `arming records form ${form}`);
        assert.equal(
          readSuccessionRecord(coordinationDir, created.chain, io)?.succession?.form,
          form,
          `reading back keeps form ${form}`,
        );

        const { token } = issueSuccessionToken({ coordinationDir, chain: created.chain, supervisor, io });
        assert.equal(
          readSuccessionRecord(coordinationDir, created.chain, io)?.succession?.form,
          form,
          `the launching attempt keeps form ${form}`,
        );

        const claimed = claimSuccession({ coordinationDir, token, claimant: fresh, io });
        assert.equal(claimed.succession?.form, form, `the claimed attempt keeps form ${form}`);
        assert.equal(claimed.version, 1, "the record version stays 1");
      }
    });
  });

  it("reads a stored attempt with no form field as managed (Decision 2)", async () => {
    await withTempDir("core-succession-form-legacy", async (root) => {
      const clock = createFakeClock();
      const io = clockedCoordinationIo(clock);
      const coordinationDir = join(root, "coord");
      const alice: SupervisorIdentity = { sessionId: "session-alice", sessionFile: null };
      const created = createChain({ coordinationDir, supervisor: alice, io });
      armSuccession({
        coordinationDir,
        chain: created.chain,
        supervisor: alice,
        reason: "command",
        form: "plain",
        io,
      });
      const path = join(successionChainDir(coordinationDir, created.chain), "record.json");
      const stored = JSON.parse(readFileSync(path, "utf8")) as { succession: Record<string, unknown> };
      delete stored.succession.form;
      writeFileSync(path, `${JSON.stringify(stored, null, 2)}\n`, "utf8");

      assert.equal(
        readSuccessionRecord(coordinationDir, created.chain, io)?.succession?.form,
        "managed",
        "a record written before the field reads as managed",
      );
    });
  });

  it("rejects a stored attempt whose form is unknown, naming the value (Decision 2)", async () => {
    await withTempDir("core-succession-form-corrupt", async (root) => {
      const clock = createFakeClock();
      const io = clockedCoordinationIo(clock);
      const coordinationDir = join(root, "coord");
      const alice: SupervisorIdentity = { sessionId: "session-alice", sessionFile: null };
      const created = createChain({ coordinationDir, supervisor: alice, io });
      armSuccession({
        coordinationDir,
        chain: created.chain,
        supervisor: alice,
        reason: "command",
        form: "managed",
        io,
      });
      const path = join(successionChainDir(coordinationDir, created.chain), "record.json");
      const base = JSON.parse(readFileSync(path, "utf8")) as { succession: Record<string, unknown> };

      for (const value of ["checkpoint", 1, null]) {
        writeFileSync(
          path,
          `${JSON.stringify({ ...base, succession: { ...base.succession, form: value } }, null, 2)}\n`,
          "utf8",
        );
        const error = expectError(() => readSuccessionRecord(coordinationDir, created.chain, io), "corrupt");
        assert.ok(
          error.message.includes(`unknown succession form ${JSON.stringify(value)}`),
          `the refusal names ${JSON.stringify(value)}: ${error.message}`,
        );
      }
    });
  });

  it("refuses an unknown arm form and writes nothing (Decision 2)", async () => {
    await withTempDir("core-succession-form-refusal", async (root) => {
      const clock = createFakeClock();
      const io = clockedCoordinationIo(clock);
      const coordinationDir = join(root, "coord");
      const alice: SupervisorIdentity = { sessionId: "session-alice", sessionFile: null };
      const created = createChain({ coordinationDir, supervisor: alice, io });
      const path = join(successionChainDir(coordinationDir, created.chain), "record.json");
      const before = readFileSync(path, "utf8");

      const error = expectError(
        () =>
          armSuccession({
            coordinationDir,
            chain: created.chain,
            supervisor: alice,
            reason: "command",
            form: "checkpoint" as SuccessionForm,
            io,
          }),
        "invalid",
      );
      assert.match(error.message, /form/i);
      assert.equal(readFileSync(path, "utf8"), before, "the refused arm writes nothing");
    });
  });

  it("round-trips every attempt field and fails an attempt with its reason (stories 34, 35, 36)", async () => {
    await withTempDir("core-succession-attempt", async (root) => {
      const clock = createFakeClock();
      const io = clockedCoordinationIo(clock);
      const coordinationDir = join(root, "coord");
      const alice: SupervisorIdentity = { sessionId: "session-alice", sessionFile: join(root, "alice.jsonl") };
      const created = createChain({ coordinationDir, supervisor: alice, io });
      armSuccession({ coordinationDir, chain: created.chain, supervisor: alice, reason: "command", form: "managed", io });

      const preparedAt = io.now() - 1_000;
      const handovers = [
        { implementationId: "impl-1", handoverId: "handover-a", owner: "Orch" },
        { implementationId: "impl-2", handoverId: "handover-b", owner: "WorkerOwner" },
      ];
      mutateSuccessionRecord(
        coordinationDir,
        created.chain,
        (record) => {
          assert.ok(record.succession);
          const next: SuccessionRecord = {
            ...record,
            succession: {
              ...record.succession,
              state: "preparing",
              reason: "command",
              preparedAt,
              launchedAt: null,
              pane: null,
              owed: [],
              handovers,
              identityOnly: ["impl-3"],
              failure: null,
              steps: ["prepare", "checkpoint"],
              scribe: null,
            },
          };
          return { result: undefined, record: next };
        },
        { io },
      );

      const stored = readSuccessionRecord(coordinationDir, created.chain, io)?.succession;
      assert.ok(stored);
      assert.equal(stored.state, "preparing");
      assert.equal(stored.reason, "command");
      assert.equal(stored.preparedAt, preparedAt);
      assert.deepEqual(stored.handovers, handovers);
      assert.deepEqual(stored.identityOnly, ["impl-3"]);
      assert.equal(stored.failure, null);
      assert.deepEqual(stored.steps, ["prepare", "checkpoint"]);

      const { record: launched } = issueSuccessionToken({
        coordinationDir,
        chain: created.chain,
        supervisor: alice,
        io,
      });
      assert.equal(launched.succession?.state, "launching");
      assert.equal(launched.succession?.preparedAt, preparedAt, "issuing a token keeps the preparing evidence");
      assert.deepEqual(launched.succession?.handovers, handovers);
      assert.deepEqual(launched.succession?.identityOnly, ["impl-3"]);
      assert.deepEqual(launched.succession?.steps, ["prepare", "checkpoint"]);
      assert.match(launched.succession?.tokenDigest ?? "", /^[0-9a-f]{64}$/);

      const failed = failSuccession({
        coordinationDir,
        chain: created.chain,
        reason: "ready acknowledgement timed out",
        expected: successionAttemptIdentity(launched.succession!),
        io,
      });
      assert.equal(failed.succession?.state, "failed");
      assert.equal(failed.succession?.failure, "ready acknowledgement timed out");
      assert.equal(failed.succession?.tokenDigest, null, "failure revokes the token");
      assert.deepEqual(failed.succession?.owed, [], "a failed attempt owes nothing");
      assert.equal(failed.succession?.preparedAt, preparedAt);
      assert.deepEqual(failed.succession?.handovers, handovers);
      assert.deepEqual(failed.succession?.identityOnly, ["impl-3"]);
      assert.deepEqual(failed.succession?.steps, ["prepare", "checkpoint"]);
      assert.deepEqual(readSuccessionRecord(coordinationDir, created.chain, io)?.succession, failed.succession);
    });
  });

  it("removes each owed handover on settlement, names the superseded session, and closes when none remain (D17)", async () => {
    await withTempDir("core-succession-owed", async (root) => {
      const clock = createFakeClock();
      const io = clockedCoordinationIo(clock);
      const coordinationDir = join(root, "coord");
      const alice: SupervisorIdentity = { sessionId: "session-alice", sessionFile: null };
      const fresh: SupervisorIdentity = { sessionId: "session-fresh", sessionFile: null };
      const created = createChain({ coordinationDir, supervisor: alice, io });
      armSuccession({ coordinationDir, chain: created.chain, supervisor: alice, reason: "command", form: "managed", io });
      mutateSuccessionRecord<void>(
        coordinationDir,
        created.chain,
        (record) => {
          assert.ok(record.succession);
          return {
            result: undefined,
            record: {
              ...record,
              succession: {
                ...record.succession,
                handovers: [
                  { implementationId: "impl-1", handoverId: "handover-1", owner: "OwnerOne" },
                  { implementationId: "impl-2", handoverId: "handover-2", owner: "OwnerTwo" },
                ],
              },
            },
          };
        },
        { io },
      );
      const { token, record: launched } = issueSuccessionToken({
        coordinationDir,
        chain: created.chain,
        supervisor: alice,
        launchedAt: io.now(),
        pane: "%3",
        io,
      });
      assert.deepEqual(launched.succession?.owed, [
        { implementationId: "impl-1", handoverId: "handover-1" },
        { implementationId: "impl-2", handoverId: "handover-2" },
      ]);

      const claimed = claimSuccession({
        coordinationDir,
        token,
        claimant: fresh,
        io,
      });
      assert.equal(claimed.succession?.state, "claimed");
      assert.equal(findChainForSession(coordinationDir, alice.sessionId, io), null);
      assert.equal(findChainForSupersededSession(coordinationDir, alice.sessionId, io), created.chain);
      assert.equal(findChainForSupersededSession(coordinationDir, fresh.sessionId, io), null);

      assert.equal(
        settleSuccessionOwed({
          coordinationDir,
          chain: created.chain,
          implementationId: "impl-1",
          handoverId: "handover-1",
          io,
        }),
        true,
      );
      const afterFirst = readSuccessionRecord(coordinationDir, created.chain, io);
      assert.deepEqual(afterFirst?.succession?.owed, [{ implementationId: "impl-2", handoverId: "handover-2" }]);
      assert.equal(afterFirst?.succession?.state, "claimed", "one owed commit still keeps the attempt open");

      assert.equal(
        settleSuccessionOwed({
          coordinationDir,
          chain: created.chain,
          implementationId: "impl-1",
          handoverId: "handover-1",
          io,
        }),
        false,
        "a handover already settled writes nothing",
      );
      assert.equal(readSuccessionRecord(coordinationDir, created.chain, io)?.revision, afterFirst?.revision);

      assert.equal(
        settleSuccessionOwed({
          coordinationDir,
          chain: created.chain,
          implementationId: "impl-2",
          handoverId: "handover-2",
          io,
        }),
        true,
      );
      const closed = readSuccessionRecord(coordinationDir, created.chain, io);
      assert.deepEqual(closed?.succession?.owed, []);
      assert.equal(closed?.succession?.state, "closed", "the record closes when nothing is owed");
    });
  });

  it("refuses to re-arm a claimed attempt that still owes commits (D17)", async () => {
    await withTempDir("core-succession-owed-rearm", async (root) => {
      const clock = createFakeClock();
      const io = clockedCoordinationIo(clock);
      const coordinationDir = join(root, "coord");
      const alice: SupervisorIdentity = { sessionId: "session-alice", sessionFile: null };
      const fresh: SupervisorIdentity = { sessionId: "session-fresh", sessionFile: null };
      const created = createChain({ coordinationDir, supervisor: alice, io });
      armSuccession({ coordinationDir, chain: created.chain, supervisor: alice, reason: "command", form: "managed", io });
      mutateSuccessionRecord<void>(
        coordinationDir,
        created.chain,
        (record) => {
          assert.ok(record.succession);
          return {
            result: undefined,
            record: {
              ...record,
              succession: {
                ...record.succession,
                handovers: [
                  { implementationId: "impl-1", handoverId: "handover-1", owner: "OwnerOne" },
                  { implementationId: "impl-2", handoverId: "handover-2", owner: "OwnerTwo" },
                ],
              },
            },
          };
        },
        { io },
      );
      const { token } = issueSuccessionToken({
        coordinationDir,
        chain: created.chain,
        supervisor: alice,
        launchedAt: io.now(),
        pane: "%3",
        io,
      });
      claimSuccession({ coordinationDir, token, claimant: fresh, io });
      const before = readSuccessionRecord(coordinationDir, created.chain, io);
      assert.ok(before);
      assert.equal(before.succession?.state, "claimed");
      assert.equal(before.succession?.owed.length, 2);

      const error = expectError(
        () =>
          armSuccession({
            coordinationDir,
            chain: created.chain,
            supervisor: { sessionId: fresh.sessionId, sessionFile: fresh.sessionFile },
            reason: "command",
            form: "managed",
            io,
          }),
        "conflict",
      );
      assert.match(error.message, /handover-1/);
      assert.match(error.message, /handover-2/);
      assert.match(error.message, /commit or cancel/i);
      assert.deepEqual(
        readSuccessionRecord(coordinationDir, created.chain, io),
        before,
        "the refused re-arm writes nothing",
      );
    });
  });

  it("refuses a failure pinned to an attempt a claim already replaced, leaving it claimed (D29)", async () => {
    await withTempDir("core-succession-fail-race", async (root) => {
      const clock = createFakeClock();
      const io = clockedCoordinationIo(clock);
      const coordinationDir = join(root, "coord");
      const alice: SupervisorIdentity = { sessionId: "session-alice", sessionFile: null };
      const fresh: SupervisorIdentity = { sessionId: "session-fresh", sessionFile: null };
      const created = createChain({ coordinationDir, supervisor: alice, io });
      armSuccession({ coordinationDir, chain: created.chain, supervisor: alice, reason: "command", form: "managed", io });
      mutateSuccessionRecord<void>(
        coordinationDir,
        created.chain,
        (record) => {
          assert.ok(record.succession);
          return {
            result: undefined,
            record: {
              ...record,
              succession: {
                ...record.succession,
                handovers: [{ implementationId: "impl-1", handoverId: "handover-1", owner: "OwnerOne" }],
              },
            },
          };
        },
        { io },
      );
      const { token, record: launched } = issueSuccessionToken({
        coordinationDir,
        chain: created.chain,
        supervisor: alice,
        launchedAt: io.now(),
        pane: "%3",
        io,
      });
      const launchedIdentity = successionAttemptIdentity(launched.succession!);
      claimSuccession({ coordinationDir, token, claimant: fresh, io });
      const claimed = readSuccessionRecord(coordinationDir, created.chain, io);
      assert.equal(claimed?.succession?.state, "claimed");

      const error = expectError(
        () =>
          failSuccession({
            coordinationDir,
            chain: created.chain,
            reason: "claim timeout",
            expected: launchedIdentity,
            io,
          }),
        "conflict",
      );
      assert.match(error.message, /no longer holds|nothing was changed/i);
      assert.deepEqual(
        readSuccessionRecord(coordinationDir, created.chain, io),
        claimed,
        "a claim that won the race keeps authority and every owed handover",
      );
      assert.equal(claimed?.succession?.owed.length, 1);
    });
  });

  it("refuses a claim at or past the 120 s launch deadline and accepts one just before (D9)", async () => {
    await withTempDir("core-succession-claim-deadline", async (root) => {
      const clock = createFakeClock();
      const io = clockedCoordinationIo(clock);
      const coordinationDir = join(root, "coord");
      const alice: SupervisorIdentity = { sessionId: "session-alice", sessionFile: null };
      const bob: SupervisorIdentity = { sessionId: "session-bob", sessionFile: null };
      const earlyClaimant: SupervisorIdentity = { sessionId: "session-early", sessionFile: null };
      const lateClaimant: SupervisorIdentity = { sessionId: "session-late", sessionFile: null };
      const early = createChain({ coordinationDir, supervisor: alice, io });
      const late = createChain({ coordinationDir, supervisor: bob, io });
      for (const [chain, supervisor] of [
        [early.chain, alice],
        [late.chain, bob],
      ] as const) {
        armSuccession({ coordinationDir, chain, supervisor, reason: "command", form: "managed", io });
        mutateSuccessionRecord<void>(
          coordinationDir,
          chain,
          (record) => {
            assert.ok(record.succession);
            return {
              result: undefined,
              record: {
                ...record,
                succession: {
                  ...record.succession,
                  handovers: [{ implementationId: `impl-${chain}`, handoverId: `handover-${chain}`, owner: "Owner" }],
                },
              },
            };
          },
          { io },
        );
      }
      const launchedAt = io.now();
      const { token: earlyToken } = issueSuccessionToken({
        coordinationDir,
        chain: early.chain,
        supervisor: alice,
        launchedAt,
        pane: "%1",
        io,
      });
      const { token: lateToken } = issueSuccessionToken({
        coordinationDir,
        chain: late.chain,
        supervisor: bob,
        launchedAt,
        pane: "%2",
        io,
      });
      const lateBefore = readSuccessionRecord(coordinationDir, late.chain, io);
      assert.ok(lateBefore);

      clock.advance(120_000 - 1);
      const claimed = claimSuccession({ coordinationDir, token: earlyToken, claimant: earlyClaimant, io });
      assert.equal(claimed.succession?.state, "claimed");
      assert.equal(claimed.succession?.owed.length, 1, "the launched attempt carries its owed commits");

      clock.advance(1);
      const error = expectError(
        () => claimSuccession({ coordinationDir, token: lateToken, claimant: lateClaimant, io }),
        "conflict",
      );
      assert.match(error.message, /120|expired|deadline/i);
      assert.deepEqual(
        readSuccessionRecord(coordinationDir, late.chain, io),
        lateBefore,
        "a claim at the deadline writes nothing",
      );
    });
  });

  it("refuses to fail a missing or terminal attempt and writes nothing (stories 34, 35, 36)", async () => {
    await withTempDir("core-succession-fail-refusal", async (root) => {
      const clock = createFakeClock();
      const io = clockedCoordinationIo(clock);
      const coordinationDir = join(root, "coord");
      const alice: SupervisorIdentity = { sessionId: "session-alice", sessionFile: null };
      const created = createChain({ coordinationDir, supervisor: alice, io });

      const empty = readSuccessionRecord(coordinationDir, created.chain, io);
      assert.ok(empty);
      const emptyIdentity = {
        state: "armed" as const,
        fromTerm: 1,
        preparedAt: null,
        launchedAt: null,
        tokenDigest: null,
      };
      expectError(
        () =>
          failSuccession({
            coordinationDir,
            chain: created.chain,
            reason: "no attempt",
            expected: emptyIdentity,
            io,
          }),
        "conflict",
      );
      assert.deepEqual(readSuccessionRecord(coordinationDir, created.chain, io), empty, "a missing attempt writes nothing");

      armSuccession({ coordinationDir, chain: created.chain, supervisor: alice, reason: "command", form: "managed", io });
      for (const state of ["claimed", "closed", "failed"] as const) {
        mutateSuccessionRecord(
          coordinationDir,
          created.chain,
          (record) => {
            assert.ok(record.succession);
            return {
              result: undefined,
              record: {
                ...record,
                succession: { ...record.succession, state, failure: state === "failed" ? "earlier failure" : null },
              },
            };
          },
          { io },
        );
        const before = readSuccessionRecord(coordinationDir, created.chain, io);
        assert.ok(before);
        expectError(
          () =>
            failSuccession({
              coordinationDir,
              chain: created.chain,
              reason: "again",
              expected: successionAttemptIdentity(before.succession!),
              io,
            }),
          "conflict",
        );
        assert.deepEqual(
          readSuccessionRecord(coordinationDir, created.chain, io),
          before,
          `${state} refusal writes nothing`,
        );
      }
    });
  });
});

describe("supervisor resolution", () => {
  it("reads the chain's current term, and legacy registries from their establishment fields (stories 27, 44)", async () => {
    await withTempDir("core-resolve-supervisor", async (root) => {
      const clock = createFakeClock();
      const io = clockedCoordinationIo(clock);
      const coordinationDir = join(root, "coord");
      const alice: SupervisorIdentity = { sessionId: "session-alice", sessionFile: join(root, "alice.jsonl") };
      const bob: SupervisorIdentity = { sessionId: "session-bob", sessionFile: join(root, "bob.jsonl") };
      const legacy = {
        coordinationDir,
        supervisorChain: null,
        supervisorSessionId: alice.sessionId,
        supervisorSessionFile: alice.sessionFile,
      };

      assert.deepEqual(resolveSupervisor(legacy, io), alice);
      assert.deepEqual(
        resolveSupervisor({ ...legacy, supervisorSessionFile: null }, io),
        { sessionId: alice.sessionId, sessionFile: null },
        "a legacy registry with no stored file keeps its establishment id and no file",
      );

      const chain = createChain({ coordinationDir, supervisor: alice, io });
      const chained = { ...legacy, supervisorChain: chain.chain };
      assert.deepEqual(resolveSupervisor(chained, io), alice);

      const { token } = issueSuccessionToken({ coordinationDir, chain: chain.chain, supervisor: alice, io });
      claimSuccession({ coordinationDir, token, claimant: bob, io });
      assert.deepEqual(
        resolveSupervisor(chained, io),
        bob,
        "the chain's current term decides authority, not the copied establishment id",
      );
    });
  });

  it("fails closed when the named chain has no record (stories 27, 44)", async () => {
    await withTempDir("core-resolve-supervisor", async (root) => {
      const io = clockedCoordinationIo(createFakeClock());
      const state = {
        coordinationDir: join(root, "coord"),
        supervisorChain: "missing-chain",
        supervisorSessionId: "session-alice",
        supervisorSessionFile: null,
      };
      expectError(() => resolveSupervisor(state, io), "corrupt");
    });
  });
});

describe("core refusal after a claim", () => {
  function mandatePacket(): Record<string, unknown> {
    return {
      briefRef: "brief.md#approved-scope",
      frontierRef: "frontier/ticket-5",
      frontierContractIds: ["contract-core"],
      contracts: [{ id: "contract-core", revision: "r1" }],
      decisions: ["decision-use-existing-lifecycle-seam"],
      unresolvedChoices: [],
      integrated: ["candidate-integrated-1"],
      candidates: ["candidate-next-1"],
      assignments: [],
      nextActions: ["complete the approved frontier"],
      exclusions: ["no push, main merge, or unrelated ticket work"],
    };
  }

  it("refuses the old supervisor and accepts the claimed one inside core mutations (stories 38, 40)", async () => {
    await withTempDir("core-claim-refusal", async (root) => {
      const io = clockedCoordinationIo(createFakeClock());
      const coordinationDir = join(root, "coord");
      const alice: SupervisorIdentity = { sessionId: "session-alice", sessionFile: join(root, "alice.jsonl") };
      const bob: SupervisorIdentity = { sessionId: "session-bob", sessionFile: join(root, "bob.jsonl") };
      const chain = createChain({ coordinationDir, supervisor: alice, io });
      establishImplementation({
        coordinationDir,
        implementationId: "impl",
        supervisorSessionId: alice.sessionId,
        supervisorSessionFile: alice.sessionFile,
        supervisorChain: chain.chain,
        owner: ownerFromInput(
          {
            generation: 1,
            name: "Owner",
            agent: "mp-orchestrator",
            runtimeId: "Owner",
            surface: "Owner",
            sessionFile: join(root, "alice", "Owner.jsonl"),
            sessionId: "Owner",
            activityFile: null,
            contextStateFile: null,
            task: "brief",
            loadout: null,
          },
          1_700_000_000_000,
        ),
        io,
      });
      const { token } = issueSuccessionToken({ coordinationDir, chain: chain.chain, supervisor: alice, io });
      const claimed = claimSuccession({ coordinationDir, token, claimant: bob, io });
      assert.equal(claimed.succession?.state, "closed", "the claim owed nothing and is complete");

      const expectedRevision = readImplementation(coordinationDir, "impl", io)?.revision;
      assert.ok(expectedRevision !== undefined);

      expectError(
        () =>
          beginHandover({
            coordinationDir,
            implementationId: "impl",
            supervisorSessionId: alice.sessionId,
            isSubagentProcess: false,
            io,
          }),
        "forbidden",
      );
      expectError(
        () =>
          requestStop({
            coordinationDir,
            implementationId: "impl",
            supervisorSessionId: alice.sessionId,
            supervisorSessionFile: alice.sessionFile,
            isSubagentProcess: false,
            io,
          }),
        "forbidden",
      );
      expectError(
        () =>
          setMandateBaseline({
            coordinationDir,
            implementationId: "impl",
            supervisorSessionId: alice.sessionId,
            supervisorSessionFile: alice.sessionFile,
            packet: mandatePacket(),
            io,
          }),
        "forbidden",
      );
      assert.equal(
        readImplementation(coordinationDir, "impl", io)?.revision,
        expectedRevision,
        "refused core mutations write nothing",
      );

      const prepared = beginHandover({
        coordinationDir,
        implementationId: "impl",
        supervisorSessionId: bob.sessionId,
        isSubagentProcess: false,
        io,
      });
      assert.equal(prepared.handover?.phase, "prepared");
      requestStop({
        coordinationDir,
        implementationId: "impl",
        supervisorSessionId: bob.sessionId,
        supervisorSessionFile: bob.sessionFile,
        isSubagentProcess: false,
        reason: "succession",
        io,
      });
      setMandateBaseline({
        coordinationDir,
        implementationId: "impl",
        supervisorSessionId: bob.sessionId,
        supervisorSessionFile: bob.sessionFile,
        packet: mandatePacket(),
        io,
      });
      assert.notEqual(readImplementation(coordinationDir, "impl", io)?.revision, expectedRevision);
    });
  });
});
