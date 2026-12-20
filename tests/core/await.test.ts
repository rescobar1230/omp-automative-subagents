import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";

import {
  matchesWholeLine,
  parseAwaitArgv,
  parseDuration,
  runAwait,
  selfReferenceRefusal,
  type AwaitProbe,
} from "../../src/core/await.ts";
import { CoordinationError, type ImplementationState } from "../../src/core/coordination.ts";
import { withTempDir } from "./helpers.ts";

function fakeProbe(overrides: Partial<AwaitProbe> = {}): AwaitProbe {
  return {
    readImplementation: () => null,
    milestone: () => ({ established: false, detail: "" }),
    resolveRef: () => ({ fullName: null, sha: null }),
    readText: () => null,
    ...overrides,
  };
}

function implementationFixture(
  ownerSessionFile: string | null,
  workers: Array<{ sessionFile: string; status: "running" | "finished" }>,
): ImplementationState {
  // Probe fixture: selfReferenceRefusal reads only owner and workers.
  const state = {
    owner: ownerSessionFile === null ? null : { sessionFile: ownerSessionFile },
    workers: Object.fromEntries(
      workers.map((worker, index) => [`w-${index}`, { sessionFile: worker.sessionFile, status: worker.status }]),
    ),
  } as unknown as ImplementationState;
  return state;
}

describe("Await rule tests", () => {
  test("parseDuration parses positive <n>s|m|h values and rejects invalid durations", () => {
    assert.equal(parseDuration("1s"), 1_000);
    assert.equal(parseDuration("10m"), 600_000);
    assert.equal(parseDuration("24h"), 86_400_000);
    assert.equal(parseDuration("1440m"), 86_400_000);

    for (const bad of ["0s", "25h", "1441m", "5", "1.5h", "-1m", "", " 1s", "1ss", "01s"]) {
      assert.throws(
        () => parseDuration(bad),
        (error: unknown) => {
          assert.ok(error instanceof CoordinationError);
          assert.equal(error.code, "invalid");
          return true;
        },
        `parseDuration(${JSON.stringify(bad)}) must be refused`,
      );
    }
  });

  test("parseAwaitArgv refuses a missing deadline", () => {
    assert.throws(
      () => parseAwaitArgv(["file-line", "/work/checkpoint.md", "Run complete."], "/work"),
      (error: unknown) => {
        assert.ok(error instanceof CoordinationError);
        assert.equal(error.code, "invalid");
        return true;
      },
    );
  });

  test("parseAwaitArgv refuses a whitespace-only expected line", () => {
    assert.throws(
      () => parseAwaitArgv(["file-line", "/work/checkpoint.md", " ", "--deadline", "1m"], "/work"),
      (error: unknown) => {
        assert.ok(error instanceof CoordinationError);
        assert.equal(error.code, "invalid");
        return true;
      },
    );
  });

  test("matchesWholeLine matches only an exact whole line after trailing-whitespace trim", () => {
    assert.equal(matchesWholeLine('echo "Run complete."\n', "Run complete."), false);
    assert.equal(matchesWholeLine("Run complete.  \n", "Run complete."), true);
    assert.equal(matchesWholeLine("Run complete.\r\n", "Run complete."), true);
    assert.equal(matchesWholeLine("  Run complete.\n", "Run complete."), false);
    assert.equal(matchesWholeLine("prefix Run complete.\n", "Run complete."), false);
    assert.equal(matchesWholeLine("earlier\nRun complete.\t \n", "Run complete."), true);
    assert.equal(matchesWholeLine("Run complete.\n", "Run complete.  "), true);
  });

  test("selfReferenceRefusal refuses the caller's own session file and artifacts directory, including through a symlink", async () => {
    await withTempDir("await-self-ref-path", (dir) => {
      const sessionFile = join(dir, "sessions", "caller.jsonl");
      mkdirSync(dirname(sessionFile), { recursive: true });
      writeFileSync(sessionFile, "{}\n");
      const artifactsDir = join(dir, "sessions", "caller");
      mkdirSync(artifactsDir, { recursive: true });
      const artifactFile = join(artifactsDir, "1.log");
      writeFileSync(artifactFile, "spill\n");
      const linkDir = join(dir, "linked-artifacts");
      symlinkSync(artifactsDir, linkDir);
      const otherSession = join(dir, "other", "session.jsonl");
      mkdirSync(dirname(otherSession), { recursive: true });
      writeFileSync(otherSession, "");
      const probe = fakeProbe();
      const request = (path: string) =>
        parseAwaitArgv(["file-line", path, "x", "--deadline", "1m"], dir);
      const refusalFor = (path: string) =>
        selfReferenceRefusal(request(path), { sessionFile }, probe);

      for (const path of [sessionFile, artifactFile, join(linkDir, "1.log"), join(artifactsDir, "missing.txt")]) {
        const refusal = refusalFor(path);
        assert.ok(refusal, `expected a refusal for ${path}`);
        assert.match(refusal, /session file|artifacts/i);
      }
      assert.equal(refusalFor(otherSession), null);
      assert.equal(refusalFor(join(dir, "other", "caller", "1.log")), null);
      assert.equal(
        selfReferenceRefusal(request(sessionFile), { sessionFile: null }, probe),
        null,
        "a caller without a session file gets no session-based refusal",
      );
    });
  });

  test("runAwait treats a thrown observation as not held with an error state and keeps polling until the deadline", async () => {
    let now = 1_000;
    let calls = 0;
    const probe = fakeProbe({
      readImplementation: () => ({}) as ImplementationState,
      milestone: () => {
        calls += 1;
        throw new TypeError("malformed verification record");
      },
    });
    const request = parseAwaitArgv(
      ["milestone", "impl-1", "authorized", "--deadline", "30s", "--poll", "10s"],
      "/work",
    );
    const result = await runAwait(request, {
      probe,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    assert.equal(calls, 4, "the wait keeps polling after each thrown observation");
    assert.equal(result.held, false);
    assert.equal(result.outcome, "still waiting");
    assert.deepEqual(result.state, { registry: "unreadable", detail: "malformed verification record" });
    assert.equal(result.checkedAt, 31_000);
    assert.equal(result.deadlineAt, 31_000);
  });

  test("selfReferenceRefusal refuses implementations the caller owns or runs a running worker in", () => {
    const callerSession = "/sessions/caller.jsonl";
    const requests = [
      parseAwaitArgv(["milestone", "impl-1", "authorized", "--deadline", "1m"], "/work"),
      parseAwaitArgv(["owner-state", "impl-1", "active", "--deadline", "1m"], "/work"),
      parseAwaitArgv(["execution", "impl-1", "running", "--deadline", "1m"], "/work"),
    ];
    const probeFor = (ownerSessionFile: string | null, workers: Array<{ sessionFile: string; status: "running" | "finished" }>) =>
      fakeProbe({ readImplementation: () => implementationFixture(ownerSessionFile, workers) });

    for (const request of requests) {
      const owned = selfReferenceRefusal(request, { sessionFile: callerSession }, probeFor(callerSession, []));
      assert.ok(owned, `owning the implementation must refuse ${request.condition.kind}`);
      assert.match(owned, /owner/i);

      const running = selfReferenceRefusal(
        request,
        { sessionFile: callerSession },
        probeFor("/other/session.jsonl", [{ sessionFile: callerSession, status: "running" }]),
      );
      assert.ok(running, `a running worker must refuse ${request.condition.kind}`);
      assert.match(running, /worker/i);

      assert.equal(
        selfReferenceRefusal(
          request,
          { sessionFile: callerSession },
          probeFor("/other/session.jsonl", [{ sessionFile: callerSession, status: "finished" }]),
        ),
        null,
        "a finished worker is not a self-reference",
      );
      assert.equal(
        selfReferenceRefusal(request, { sessionFile: "/sessions/other.jsonl" }, probeFor(callerSession, [])),
        null,
        "another session's implementation is not a self-reference",
      );
      assert.equal(selfReferenceRefusal(request, { sessionFile: callerSession }, fakeProbe()), null);
    }
  });
});
