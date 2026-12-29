/**
 * B1: the `tool_call` fence for owner and stop states (brief, B1 split of
 * `hand` 3828–4679). Seam: fake host `fire("tool_call")`, including
 * bash tool commands, asserting `{block, reason}`. Registry preconditions are
 * built with `src/core` APIs, never through sibling actions.
 */
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import {
  adoptGeneration,
  beginHandover,
  commitHandover,
  ensureEvent,
  establishImplementation,
  finishWorker,
  mutateImplementation,
  ownerFromInput,
  readImplementation,
  recordReadyAck,
  recordWorkerShutdown,
  registerWorker,
  requestStop,
  resultEventId,
  setMandateBaseline,
  updateWorker,
  type ImplementationState,
  type WorkerRecord,
} from "../../src/core/coordination.ts";
import type { ToolCallEvent } from "../../src/omp/host.ts";
import { checkpointWritesOpen } from "../../src/omp/hooks/fence.ts";
import { createHarness, type FakeSession, type Harness } from "./harness.ts";

const IMPL = "impl-1";

function establish(h: Harness, supervisor: FakeSession, owner: FakeSession) {
  return establishImplementation({
    coordinationDir: h.coordinationDir,
    implementationId: IMPL,
    supervisorSessionId: supervisor.sessionId,
    supervisorSessionFile: supervisor.sessionFile,
    owner: ownerFromInput(
      {
        generation: 1,
        name: owner.agentName,
        agent: "mp-orchestrator",
        // Invariant 2: runtimeId and surface are the omp agent id.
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
      1_700_000_000_000,
    ),
  });
}

function stop(h: Harness, supervisor: FakeSession) {
  return requestStop({
    coordinationDir: h.coordinationDir,
    implementationId: IMPL,
    supervisorSessionId: supervisor.sessionId,
    supervisorSessionFile: supervisor.sessionFile,
    isSubagentProcess: false,
    reason: "operator stop",
  });
}

/** Invariant 3 worker identity: runtimeId = workerId, K4 host fields null. */
function workerRecord(session: FakeSession): WorkerRecord {
  return {
    workerId: session.agentId,
    runId: `call-${session.agentId}`,
    runtimeId: session.agentId,
    name: session.agentId.split(".").at(-1) ?? session.agentId,
    agent: "mp-worker",
    task: "slice",
    surface: null,
    sessionFile: session.sessionFile,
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
    startedAt: 1_700_000_000_100,
    finishedAt: null,
    lastResultEventId: null,
  };
}

function register(h: Harness, session: FakeSession): WorkerRecord {
  const worker = workerRecord(session);
  registerWorker({ coordinationDir: h.coordinationDir, implementationId: IMPL, generation: 1, worker });
  return worker;
}

function finish(h: Harness, worker: WorkerRecord) {
  return finishWorker({
    coordinationDir: h.coordinationDir,
    implementationId: IMPL,
    generation: 1,
    workerId: worker.workerId,
    expectedRunId: worker.runId,
    resultEventId: null,
  });
}

function current(h: Harness): ImplementationState {
  const state = readImplementation(h.coordinationDir, IMPL);
  assert.ok(state);
  return state;
}

function disposition(h: Harness, workerId: string, runId: string) {
  return current(h).shutdown?.workers.find((entry) => entry.workerId === workerId && entry.runId === runId);
}

/**
 * Values for one string flag, each as omp binds it literally and as a spelling
 * bash would chain, redirect or expand.
 */
const SHELL_ACTIVE_VALUES: Array<[literal: string, active: string]> = [
  ...["; touch x", " && touch x", " | tee x", " > x", " < x", " &", "\ntouch x", " # x"].map(
    (tail): [string, string] => [`'v${tail}'`, `v${tail}`],
  ),
  ["'$HOME'", "$HOME"],
  ["'$(touch x)'", "$(touch x)"],
  ["'`touch x`'", "`touch x`"],
  ["'a b'", "a\\ b"],
  ["'*'", "*"],
  ["'~'", "~"],
  ["'{a,b}'", "{a,b}"],
  ["'a$HOME'", "'a'$HOME"],
  ['"touch x"', '"$(touch x)"'],
  ['"HOME"', '"$HOME"'],
  ['"a b"', '"a!b"'],
  ['"a"', '"a'],
];

/** `[accepted, shell-active twin]` commands; `flag` is a string flag the tool of `command` has. */
function shellActiveTwins(command: string, flag: "--reason" | "--summary"): Array<[string, string]> {
  return [
    ...SHELL_ACTIVE_VALUES.map(
      ([literal, active]): [string, string] => [`${command} ${flag} ${literal}`, `${command} ${flag} ${active}`],
    ),
    [command, `touch x; ${command}`],
    [command, `(${command})`],
  ];
}

/** omp runs extension tools as bash tool commands: `<tool> -j '<json>'`. */
function bashCommand(tool: string, args: unknown) {
  return { command: `${tool} -j '${JSON.stringify(args)}'` };
}

let callCount = 0;
function call(session: FakeSession, toolName: string, input: Record<string, unknown> = {}) {
  callCount += 1;
  const event: ToolCallEvent = { toolName, toolCallId: `tc-${callCount}`, input };
  return session.fire("tool_call", event);
}

/** Every accepted command passes the fence and every twin is blocked; all misses are reported. */
async function assertTwins(session: FakeSession, twins: Array<[string, string]>) {
  const wrong: string[] = [];
  for (const [accepted, twin] of twins) {
    if ((await call(session, "bash", { command: accepted })) !== undefined) wrong.push(`refused: ${accepted}`);
    if ((await call(session, "bash", { command: twin }))?.block !== true) wrong.push(`passed: ${twin}`);
  }
  assert.deepEqual(wrong, []);
}

describe("owner fence under a durable stop (hand 3992, tool_call part)", () => {
  let h: Harness;
  let main: FakeSession;
  let owner: FakeSession;

  beforeEach(async () => {
    h = await createHarness();
    main = await h.addSession({ id: "main", kind: "main" });
    owner = await h.addSession({ id: "Orch", kind: "sub", parent: main });
    establish(h, main, owner);
    stop(h, main);
  });
  afterEach(() => h.dispose());

  test("a mutating write is blocked with a reason that names the stop", async () => {
    const result = await call(owner, "write", { path: "notes.md", content: "x" });
    assert.equal(result?.block, true);
    assert.match(result?.reason ?? "", /stop/i);
  });

  test("task dispatch is blocked with a reason that names the stop", async () => {
    const result = await call(owner, "task", { agent: "mp-worker", task: "must not start" });
    assert.equal(result?.block, true);
    assert.match(result?.reason ?? "", /stop/i);
  });

  test("omp read-only tools stay available for evidence collection", async () => {
    for (const tool of ["read", "grep", "glob", "wait"]) {
      assert.equal(await call(owner, tool, { path: "notes.md" }), undefined, tool);
    }
  });

  test("subagent_ready stays available for checkpoint preservation", async () => {
    assert.equal(await call(owner, "subagent_ready", { handover_id: "h", generation: 1 }), undefined);
  });

  test("exact-owner subagent_handover status is allowed", async () => {
    assert.equal(await call(owner, "subagent_handover", { action: "status", implementation: IMPL }), undefined);
  });

  test("exact-owner status and subagent_ready run as single bash tool commands", async () => {
    assert.equal(await call(owner, "bash", bashCommand("subagent_handover", { action: "status", implementation: IMPL })), undefined);
    assert.equal(await call(owner, "bash", bashCommand("subagent_ready", { handover_id: "h", generation: 1, checkpoint: "c" })), undefined);
  });

  test("a bash tool command with a mutating action is blocked by the stop", async () => {
    const result = await call(owner, "bash", bashCommand("subagent_handover", { action: "record", implementation: IMPL }));
    assert.equal(result?.block, true);
    assert.match(result?.reason ?? "", /stop/i);
  });

  test("a bash command that chains anything onto a tool command stays a bash call", async () => {
    const mixed = `subagent_handover status -j "{}" --implementation=${IMPL}`;
    await assertTwins(owner, [
      ...shellActiveTwins(mixed, "--reason"),
      [mixed, `subagent_handover status -j "$(touch x)" --implementation=${IMPL}`],
    ]);
  });

  test("status for another implementation does not take the exact-owner exception", async () => {
    const result = await call(owner, "subagent_handover", { action: "status", implementation: "impl-other" });
    assert.equal(result?.block, true);
  });

  test("reconcile with extra scope keys does not take the exact-owner exception", async () => {
    const result = await call(owner, "subagent_handover", {
      action: "reconcile",
      implementation: IMPL,
      expected_revision: 1,
      expected_digest: "a".repeat(64),
      scope: "widen",
    });
    assert.equal(result?.block, true);
  });
});

describe("owner fence without a stop", () => {
  let h: Harness;
  let main: FakeSession;
  let owner: FakeSession;

  beforeEach(async () => {
    h = await createHarness();
    main = await h.addSession({ id: "main", kind: "main" });
    owner = await h.addSession({ id: "Orch", kind: "sub", parent: main });
    establish(h, main, owner);
  });
  afterEach(() => h.dispose());

  test("an active owner may write and dispatch", async () => {
    assert.equal(await call(owner, "write", { path: "notes.md", content: "x" }), undefined);
    assert.equal(await call(owner, "task", { agent: "mp-worker", task: "t" }), undefined);
  });

  test("the supervisor session is never fenced by this hook", async () => {
    stop(h, main);
    assert.equal(await call(main, "write", { path: "notes.md", content: "x" }), undefined);
  });

  test("unmanaged sessions pass even with a stopped registry on disk", async () => {
    const stranger = await h.addSession({ id: "Other", kind: "sub", parent: main });
    stop(h, main);
    assert.equal(await call(stranger, "write", { path: "notes.md", content: "x" }), undefined);
    assert.equal(await call(stranger, "task", { agent: "mp-worker", task: "t" }), undefined);
  });

  test("an unreadable registry blocks with a reason (fail closed)", async () => {
    const dir = join(h.coordinationDir, "implementations", "impl-0-corrupt");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "state.json"), "{not json");
    const result = await call(owner, "read", { path: "notes.md" });
    assert.equal(result?.block, true);
    assert.match(result?.reason ?? "", /registry unreadable/i);
  });
});

describe("flag-form bash tool commands (issue 121)", () => {
  let h: Harness;
  let main: FakeSession;
  let owner: FakeSession;
  const ready = "subagent_ready --handover-id h --generation 1 --checkpoint '# state\nnext: `x` $y; done' --summary s --pending-work none";
  const status = `subagent_handover status --implementation ${IMPL}`;

  beforeEach(async () => {
    h = await createHarness();
    main = await h.addSession({ id: "main", kind: "main" });
    owner = await h.addSession({ id: "Orch", kind: "sub", parent: main });
    establish(h, main, owner);
  });
  afterEach(() => h.dispose());

  const fences: Array<[string, () => void]> = [
    ["under a durable stop", () => stop(h, main)],
    [
      "under a prepared handover",
      () =>
        beginHandover({
          coordinationDir: h.coordinationDir,
          implementationId: IMPL,
          supervisorSessionId: main.sessionId,
          isSubagentProcess: false,
        }),
    ],
  ];

  for (const [label, fenceOwner] of fences) {
    test(`${label}, subagent_ready and exact-owner status pass`, async () => {
      fenceOwner();
      for (const command of [
        ready,
        "subagent_ready h 1 '# state'",
        "subagent_ready h 1 x --summary s",
        status,
        `subagent_handover --action status --implementation '${IMPL}'`,
      ]) {
        assert.equal(await call(owner, "bash", { command }), undefined, command);
      }
    });

    const passes = async (commands: string[]) => {
      for (const command of commands) assert.equal(await call(owner, "bash", { command }), undefined, command);
    };
    const blocked = async (commands: string[]) => {
      for (const command of commands) assert.equal((await call(owner, "bash", { command }))?.block, true, command);
    };

    test(`${label}, every argument form omp binds is read as the tool call`, async () => {
      fenceOwner();
      await passes([
        `subagent_handover status --implementation=${IMPL}`,
        `subagent_handover --action=status --implementation='${IMPL}'`,
        `subagent_handover --implementation ${IMPL} status`,
        `subagent_handover --implementation ${IMPL} -- status`,
        "subagent_ready h --generation 1 --checkpoint x",
        "subagent_ready --checkpoint x h 1",
        "subagent_ready --generation=0x1 h x",
        `subagent_ready -j '{"handover_id":"h"}' 1 x`,
        `subagent_ready h 1 --json='{"checkpoint":"x"}'`,
        `${status} -j '{"reason":"r"}'`,
        `subagent_handover --action status -j '{"action":"record"}' --implementation ${IMPL}`,
        `subagent_handover record --implementation ${IMPL} -j '{"action":"status"}'`,
        `subagent_handover --action record --action status --implementation ${IMPL}`,
        `${status} --reason '--action=record'`,
        `${status} --confirm --check-gaps a b --review-gaps=c d`,
        `${status} --no-confirm --confirm=false --confirm true`,
        `${status} --candidates '{"ref":"r","integrated":true}'`,
        `${status} --totals.tests 1 --totals.passed 1 --totals.failed 0`,
      ]);
    });

    test(`${label}, inert double quotes are literal`, async () => {
      fenceOwner();
      await passes([
        `subagent_handover status --implementation "${IMPL}"`,
        `subagent_handover "status" --implementation="${IMPL}" --reason "a; b | c > d * ~ {e,f}\nnext"`,
      ]);
      await blocked([
        `subagent_handover status --implementation "${IMPL}" --reason "\`touch x\`"`,
        `subagent_handover status --implementation "${IMPL}" --reason "a\\"; touch x; "`,
        `subagent_handover status --implementation "${IMPL}"\r`,
        `\nsubagent_handover status --implementation "${IMPL}"`,
        `subagent_handover status --implementation "${IMPL}"\n`,
        `"subagent_handover" status --implementation "${IMPL}"`,
        `subagent_handover -j\n'{"action":"status"}' --implementation "${IMPL}"`,
      ]);
    });

    test(`${label}, shell-active twins of accepted commands stay bash calls`, async () => {
      fenceOwner();
      await assertTwins(owner, [
        ...shellActiveTwins(`subagent_handover status --implementation "${IMPL}"`, "--reason"),
        ...shellActiveTwins(`subagent_handover status --implementation=${IMPL}`, "--reason"),
        ...shellActiveTwins(`subagent_handover status -j '{"confirm":true}' --implementation ${IMPL}`, "--reason"),
        ...shellActiveTwins("subagent_ready h --generation=1 --checkpoint x", "--summary"),
      ]);
    });

    test(`${label}, a root __parseError marker takes no exception`, async () => {
      fenceOwner();
      const mixed = `subagent_handover status --implementation ${IMPL} -j`;
      await passes([`${mixed} '{"reason":"x"}'`]);
      await blocked([
        `${mixed} '{"__parseError":"x"}'`,
        `${mixed} '{"__parseError":null}'`,
        `subagent_ready h 1 x -j '{"__parseError":""}'`,
      ]);
    });

    test(`${label}, a bash call in pty or service mode stays a bash call`, async () => {
      fenceOwner();
      const command = `subagent_handover status --implementation=${IMPL}`;
      for (const input of [{ command }, { command, pty: false }, { command, name: "" }, { command, name: "  " }]) {
        assert.equal(await call(owner, "bash", input), undefined, JSON.stringify(input));
      }
      for (const input of [{ command, pty: true }, { command, name: "svc" }]) {
        assert.equal((await call(owner, "bash", input))?.block, true, JSON.stringify(input));
      }
    });

    test(`${label}, a command omp would not dispatch takes no exception`, async () => {
      fenceOwner();
      await passes(["subagent_ready h --generation=1 --checkpoint x", `subagent_handover status --implementation="${IMPL}"`]);
      await blocked([
        "subagent_ready",
        "subagent_ready h 1",
        "subagent_ready --handover-id h --generation 1",
        `subagent_ready -j '{"handover_id":"h","generation":1}'`,
        `subagent_ready -j '{"handover_id":"h","generation":"x","checkpoint":"c"}'`,
        "subagent_ready h one x",
        "subagent_ready h '' x",
        "subagent_ready h 1 x extra",
        "subagent_adopt",
        "subagent_adopt abc-123 extra",
        `subagent_handover status ${IMPL}`,
        `subagent_handover --implementation ${IMPL}`,
        `${status} --reason`,
        `${status} --confirm record`,
        `${status} --no-confirm=true`,
        `${status} --unknown x`,
        `${status} -x`,
        `${status} --totals.tests 1`,
        `${status} --candidates '{"ref":"r"}'`,
        `${status} -j '[1]'`,
        `subagent_handover --implementation ${IMPL} -j '{"__proto__":{"action":"status"}}'`,
        `${status} -j`,
        `${status} --help`,
        `${status} --reason -h`,
        "subagent_adopt @token.json",
        "subagent_adopt '@token.json'",
        `${status} --reason @notes.json`,
        `${status} --reason=@notes.json`,
        `${status} -j @args.json`,
        `${status} @args.json`,
        `${status} -`,
        `${status} --reason -`,
      ]);
    });

    test(`${label}, a mutating flag-form command stays blocked`, async () => {
      fenceOwner();
      await passes([`subagent_handover status --implementation="${IMPL}"`]);
      await blocked([
        `subagent_handover record --implementation ${IMPL}`,
        `subagent_handover --action record --implementation ${IMPL}`,
        `subagent_handover status --action record --implementation ${IMPL}`,
        `${status} -j '{"action":"record"}'`,
      ]);
    });
  }
});

describe("owner fence before mandate reconciliation", () => {
  let h: Harness;
  let main: FakeSession;
  let owner: FakeSession;
  let digest: string;

  beforeEach(async () => {
    h = await createHarness();
    main = await h.addSession({ id: "main", kind: "main" });
    owner = await h.addSession({ id: "Orch", kind: "sub", parent: main });
    establish(h, main, owner);
    digest = setMandateBaseline({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      packet: {
        brief_ref: "brief.md",
        frontier_ref: "frontier",
        frontier_contract_ids: ["c1"],
        contracts: [{ id: "c1", revision: "r1" }],
        decisions: [],
        unresolved_choices: [],
        integrated: [],
        candidates: [],
        worker_assignments: [],
        next_actions: ["work"],
        exclusions: [],
      },
    }).baseline.digest;
  });
  afterEach(() => h.dispose());

  test("the exact owner can status and reconcile through bash tool commands", async () => {
    assert.equal(await call(owner, "bash", bashCommand("subagent_handover", { action: "status", implementation: IMPL })), undefined);
    const reconcile = { action: "reconcile", implementation: IMPL, expected_revision: 1, expected_digest: digest };
    assert.equal(await call(owner, "bash", bashCommand("subagent_handover", reconcile)), undefined);
    assert.equal(await call(owner, "bash", { command: `subagent_handover --json '${JSON.stringify(reconcile)}'` }), undefined);
  });

  test("the exact owner can reconcile with flags", async () => {
    for (const command of [
      `subagent_handover reconcile --implementation ${IMPL} --expected-revision 1 --expected-digest ${digest}`,
      `subagent_handover --action reconcile --implementation ${IMPL} --expected-revision 1 --expected-digest '${digest}'`,
    ]) {
      assert.equal(await call(owner, "bash", { command }), undefined, command);
    }
    const inline = `subagent_handover reconcile --implementation=${IMPL} --expected-revision=1 --expected-digest=${digest}`;
    assert.equal(await call(owner, "bash", { command: inline }), undefined, inline);
    assert.equal((await call(owner, "bash", { command: `${inline} --scope=widen` }))?.block, true);
    const widened = await call(owner, "bash", {
      command: `subagent_handover reconcile --implementation ${IMPL} --expected-revision 1 --expected-digest ${digest} --scope widen`,
    });
    assert.equal(widened?.block, true);
  });

  test("flag-form numbers are coerced as omp coerces them", async () => {
    const reconcile = (revision: string) =>
      `subagent_handover reconcile --implementation ${IMPL} --expected-digest ${digest} --expected-revision ${revision}`;
    for (const revision of ["1.0", "0x1", "' 1 '", "1e0"]) {
      assert.equal(await call(owner, "bash", { command: reconcile(revision) }), undefined, revision);
    }
    for (const revision of ["1.5", "''", "Infinity", "1n"]) {
      assert.equal((await call(owner, "bash", { command: reconcile(revision) }))?.block, true, revision);
    }
  });

  test("a numeric string in -j JSON is the number omp makes of it", async () => {
    const command = `subagent_handover -j '${JSON.stringify({ action: "reconcile", implementation: IMPL, expected_revision: "1", expected_digest: digest })}'`;
    assert.equal(await call(owner, "bash", { command }), undefined);
  });

  test("optional null arguments are dropped as omp drops them", async () => {
    const reconcile = `subagent_handover reconcile --implementation ${IMPL} --expected-revision 1 --expected-digest ${digest}`;
    for (const command of [`${reconcile} --reason null`, `${reconcile} -j '{"scope":1,"mode":null,"reason":""}'`]) {
      const widened = command.includes('"scope"');
      assert.equal((await call(owner, "bash", { command }))?.block, widened ? true : undefined, command);
    }
  });

  test("a -j key omp would rename or rebuild takes no exception", async () => {
    const status = `subagent_handover status --implementation ${IMPL}`;
    const mixed = `${status} -j '{"reason":"x"}'`;
    assert.equal(await call(owner, "bash", { command: mixed }), undefined, mixed);
    for (const json of ['{"\\"action\\"":"record"}', '{"candidates[0].ref":"r"}']) {
      const command = `${status} -j '${json}'`;
      assert.equal((await call(owner, "bash", { command }))?.block, true, command);
    }
  });

  test("ordinary bash stays fenced until reconciliation", async () => {
    const result = await call(owner, "bash", { command: "git status" });
    assert.equal(result?.block, true);
    assert.match(result?.reason ?? "", /unreconciled/i);
  });

  test("the refusal names the exact reconcile command the fence lets through", async () => {
    const result = await call(owner, "bash", {
      command: `subagent_handover -j '{"action":"reconcile","implementation":"${IMPL}"}' 2>&1 | head -40`,
    });
    assert.equal(result?.block, true);
    const command = /`(subagent_handover -j '[^']*')`/.exec(result?.reason ?? "")?.[1];
    assert.ok(command, `no runnable command in: ${result?.reason}`);
    assert.deepEqual(
      JSON.parse(/'([^']*)'/.exec(command)![1]),
      { action: "reconcile", implementation: IMPL, expected_revision: 1, expected_digest: digest },
      "the quoted command carries the current baseline",
    );
    assert.equal(await call(owner, "bash", { command }), undefined, "the quoted command passes the fence as-is");
  });

  test("reconcile with extra scope keys through bash does not take the exception", async () => {
    const mixed = `subagent_handover reconcile --implementation ${IMPL} -j '{"expected_revision":1,"expected_digest":"${digest}"}'`;
    assert.equal(await call(owner, "bash", { command: mixed }), undefined, mixed);
    assert.equal((await call(owner, "bash", { command: `${mixed} -j '{"scope":"widen"}'` }))?.block, true);
    const result = await call(
      owner,
      "bash",
      bashCommand("subagent_handover", {
        action: "reconcile",
        implementation: IMPL,
        expected_revision: 1,
        expected_digest: digest,
        scope: "widen",
      }),
    );
    assert.equal(result?.block, true);
  });
});

describe("worker rules (pi index.ts 5595–5636)", () => {
  let h: Harness;
  let main: FakeSession;
  let w: FakeSession;
  let worker: WorkerRecord;

  beforeEach(async () => {
    h = await createHarness();
    main = await h.addSession({ id: "main", kind: "main" });
    const owner = await h.addSession({ id: "Orch", kind: "sub", parent: main });
    w = await h.addSession({ id: "Orch.W", kind: "sub", parent: owner });
    establish(h, main, owner);
    worker = register(h, w);
  });
  afterEach(() => h.dispose());

  test("a running worker of the dispatching generation may dispatch", async () => {
    assert.equal(await call(w, "task", { agent: "mp-scout", task: "t" }), undefined);
  });

  test("after a stop a worker keeps ordinary tool work", async () => {
    stop(h, main);
    assert.equal(await call(w, "write", { path: "notes.md", content: "x" }), undefined);
    assert.equal(await call(w, "read", { path: "notes.md" }), undefined);
  });

  test("after a stop every omp dispatch tool is blocked for a worker", async () => {
    stop(h, main);
    const dispatches: Array<[string, Record<string, unknown>]> = [
      ["task", { agent: "mp-scout", task: "t" }],
      ["write", { path: "agent://Orch.X", content: "resume" }],
      ["subagent_ready", {}],
      ["subagent_handover", { action: "status", implementation: IMPL }],
      ["bash", bashCommand("subagent_handover", { action: "status", implementation: IMPL })],
    ];
    for (const [tool, input] of dispatches) {
      const result = await call(w, tool, input);
      assert.equal(result?.block, true, `${tool} ${JSON.stringify(input)}`);
      assert.match(result?.reason ?? "", /no longer the dispatching owner/);
    }
  });

  test("a finished worker run is blocked from any tool", async () => {
    finish(h, worker);
    const result = await call(w, "read", { path: "notes.md" });
    assert.equal(result?.block, true);
    assert.match(result?.reason ?? "", /already recorded as finished/);
  });
});

describe("stop relay to running workers (hand 4269 relay, 4373, 4559, 4611)", () => {
  let h: Harness;
  let main: FakeSession;
  let owner: FakeSession;
  let live: WorkerRecord;
  let done: WorkerRecord;

  beforeEach(async () => {
    h = await createHarness();
    main = await h.addSession({ id: "main", kind: "main" });
    owner = await h.addSession({ id: "Orch", kind: "sub", parent: main });
    establish(h, main, owner);
    live = register(h, await h.addSession({ id: "Orch.Live", kind: "sub", parent: owner }));
    done = register(h, await h.addSession({ id: "Orch.Done", kind: "sub", parent: owner }));
    finish(h, done);
  });
  afterEach(() => h.dispose());

  test("4269: the owner relays the stop to a running worker exactly once per run", async () => {
    stop(h, main);
    const relay = { path: "agent://Orch.Live", content: "STOP: end your turn" };
    assert.equal(await call(owner, "write", relay), undefined, "first relay is allowed");
    assert.equal(disposition(h, live.workerId, live.runId)?.delivery?.state, "sending");

    const repeat = await call(owner, "write", relay);
    assert.equal(repeat?.block, true, "a second relay for the same run is refused");
    assert.match(repeat?.reason ?? "", /already claimed/);

    const toFinished = await call(owner, "write", { path: "agent://Orch.Done", content: "STOP" });
    assert.equal(toFinished?.block, true, "finished workers are never messaged");
    assert.match(toFinished?.reason ?? "", /stop/i);
    assert.equal(disposition(h, done.workerId, done.runId)?.delivery, null);

    assert.equal(await call(owner, "write", { path: "proc://Orch.Live/kill", content: "" }), undefined);

    // Accounting completes on terminal worker evidence.
    assert.equal(current(h).execution.state, "stop_requested");
    finish(h, live);
    assert.equal(current(h).execution.state, "stopped");
  });

  test("a relay write that ran is recorded as delivered, and a failed one as failed (fence → tool_result)", async () => {
    const second = register(h, await h.addSession({ id: "Orch.Second", kind: "sub", parent: owner }));
    stop(h, main);
    // The fence claims the send at tool_call; the outcome arrives at tool_result for the same toolCallId.
    for (const [target, isError, expected] of [
      [live, false, "delivered"],
      [second, true, "failed"],
    ] as const) {
      const event: ToolCallEvent = { toolName: "write", toolCallId: `relay-${target.workerId}`, input: { path: `agent://${target.workerId}`, content: "STOP" } };
      assert.equal(await owner.fire("tool_call", event), undefined);
      await owner.fire("tool_result", {
        ...event,
        content: isError ? [{ type: "text", text: "agent not reachable" }] : [],
        isError,
      });
      assert.equal(disposition(h, target.workerId, target.runId)?.delivery?.state, expected);
    }
  });

  test("4269: a relay to an agent that is not a worker of this implementation is blocked", async () => {
    stop(h, main);
    const result = await call(owner, "write", { path: "agent://Elsewhere", content: "STOP" });
    assert.equal(result?.block, true);
    assert.match(result?.reason ?? "", /stop/i);
  });

  test("4269: a stop relay is only for the stopped state; without a stop agent:// follows dispatch rules", async () => {
    assert.equal(await call(owner, "write", { path: "agent://Orch.Live", content: "steer" }), undefined);
    assert.equal(disposition(h, live.workerId, live.runId), undefined, "no shutdown claim without a stop");
  });

  test("4373: an interrupted send left as `sending` is never resent", async () => {
    stop(h, main);
    recordWorkerShutdown({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      workerId: live.workerId,
      runId: live.runId,
      state: "sending",
      targetSessionFile: live.sessionFile,
    });
    const result = await call(owner, "write", { path: "agent://Orch.Live", content: "STOP" });
    assert.equal(result?.block, true);
    assert.match(result?.reason ?? "", /already claimed/);
    assert.equal(current(h).execution.state, "stop_requested");
    assert.equal(disposition(h, live.workerId, live.runId)?.delivery?.state, "sending");
  });

  test("4559: a same-run target change refuses the relay and records not_sent", async () => {
    stop(h, main);
    updateWorker({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      generation: 1,
      workerId: live.workerId,
      patch: { runtimeId: "Orch.Moved" },
    });
    const result = await call(owner, "write", { path: "agent://Orch.Live", content: "STOP" });
    assert.equal(result?.block, true, "the old address is not used");
    assert.match(result?.reason ?? "", /target identity changed/);
    const moved = await call(owner, "write", { path: "agent://Orch.Moved", content: "STOP" });
    assert.equal(moved?.block, true, "the new identity is not trusted without a fresh exact binding");

    const record = disposition(h, live.workerId, live.runId);
    assert.equal(record?.delivery?.state, "not_sent");
    assert.match(record?.delivery?.error ?? "", /target changed/);
    assert.equal(current(h).workers[live.workerId]?.runtimeId, "Orch.Moved");

    finish(h, live);
    assert.equal(current(h).execution.state, "stopped");
  });

  test("4559: after a run change the new run is claimable once and the old run's record is untouched", async () => {
    stop(h, main);
    const relay = { path: "agent://Orch.Live", content: "STOP" };
    assert.equal(await call(owner, "write", relay), undefined);
    const oldRecord = disposition(h, live.workerId, live.runId);
    assert.equal(oldRecord?.delivery?.state, "sending");

    updateWorker({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      generation: 1,
      workerId: live.workerId,
      patch: { runId: "run-2" },
    });
    assert.equal(await call(owner, "write", relay), undefined, "the new run gets its own single relay");
    const second = await call(owner, "write", relay);
    assert.equal(second?.block, true);
    assert.match(second?.reason ?? "", /already claimed/);

    assert.deepEqual(disposition(h, live.workerId, live.runId), oldRecord, "old run evidence is unchanged");
    assert.equal(disposition(h, live.workerId, "run-2")?.delivery?.state, "sending");
  });

  test("4611: a completion recorded before the claim refuses the relay without a send attempt", async () => {
    stop(h, main);
    ensureEvent({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      event: {
        id: resultEventId(live.workerId, live.runId),
        kind: "result",
        workerId: live.workerId,
        name: live.name,
        runId: live.runId,
        ownerGeneration: 1,
        payload: { summary: "completed between snapshot and claim" },
      },
    });
    assert.equal(current(h).workers[live.workerId]?.status, "running", "inventory still says running");
    const result = await call(owner, "write", { path: "agent://Orch.Live", content: "STOP" });
    assert.equal(result?.block, true);
    assert.match(result?.reason ?? "", /terminal evidence/);
    const record = disposition(h, live.workerId, live.runId);
    assert.equal(record?.terminal?.provenance, "result_event");
    assert.equal(record?.delivery, null, "the claim did not pretend an attempt was recorded");
    assert.equal(current(h).execution.state, "stopped", "the durable event resolves the run");
  });
});

describe("a fenced exact owner can report to its supervisor and save checkpoints (retro finding 2)", () => {
  let h: Harness;
  let main: FakeSession;
  let owner: FakeSession;
  let checkpointDir: string;

  beforeEach(async () => {
    h = await createHarness();
    main = await h.addSession({ id: "Main", kind: "main" });
    owner = await h.addSession({ id: "Orch", kind: "sub", parent: main });
    establish(h, main, owner);
    checkpointDir = join(h.root, "coord", "impl-1");
    mkdirSync(checkpointDir, { recursive: true });
    mutateImplementation(h.coordinationDir, IMPL, (state) => ({ ...state!, checkpointDir }));
  });
  afterEach(() => h.dispose());

  function prepare(): void {
    beginHandover({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      isSubagentProcess: false,
    });
  }

  function mandate(): void {
    setMandateBaseline({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      supervisorSessionFile: main.sessionFile,
      packet: {
        brief_ref: "brief.md",
        frontier_ref: "frontier",
        frontier_contract_ids: ["c1"],
        contracts: [{ id: "c1", revision: "r1" }],
        decisions: [],
        unresolved_choices: [],
        integrated: [],
        candidates: [],
        worker_assignments: [],
        next_actions: ["work"],
        exclusions: [],
      },
    });
  }

  const fences: Array<[string, () => void]> = [
    ["stopped", () => stop(h, main)],
    ["prepared", () => prepare()],
    ["mandate-unreconciled", () => mandate()],
  ];

  for (const [label, fenceOwner] of fences) {
    test(`while ${label}, a message to the supervisor passes and a message to another agent stays fenced`, async () => {
      fenceOwner();
      assert.equal(await call(owner, "write", { path: "agent://Main", content: "fenced; need a decision" }), undefined);
      const other = await call(owner, "write", { path: "agent://Peer", content: "hello" });
      assert.equal(other?.block, true);
    });

    test(`while ${label}, writes and edits inside checkpoint_dir pass and nothing outside it does`, async () => {
      fenceOwner();
      const inside = join(checkpointDir, "checkpoints", "owner.md");
      assert.equal(await call(owner, "write", { path: inside, content: "# checkpoint" }), undefined);
      assert.equal(await call(owner, "edit", { input: `[${inside}#AB12]\nPUT 1.=1:\n+x` }), undefined);
      for (const path of [
        join(h.root, "notes.md"),
        `${checkpointDir}/../escape.md`,
        `${checkpointDir}-sibling/x.md`,
        checkpointDir,
      ]) {
        const result = await call(owner, "write", { path, content: "x" });
        assert.equal(result?.block, true, `${path} must stay fenced`);
      }
      const mixed = await call(owner, "edit", { input: `[${inside}#AB12]\nPUT 1.=1:\n+x\n[${join(h.root, "x.ts")}#CD34]\nPUT 1.=1:\n+y` });
      assert.equal(mixed?.block, true, "one target outside the directory fences the whole edit");
      assert.equal((await call(owner, "bash", { command: `echo x > ${inside}` }))?.block, true);
    });

    test(`while ${label}, a refusal names the supervisor message and checkpoint_dir write/edit allowance`, async () => {
      fenceOwner();
      const refused = await call(owner, "bash", { command: `echo x > ${join(checkpointDir, "x.md")}` });
      assert.equal(refused?.block, true);
      assert.ok(refused?.reason?.includes("write agent://Main"), refused?.reason);
      assert.ok(refused?.reason?.includes(`the write and edit tools on files inside ${checkpointDir}`), refused?.reason);
      assert.match(refused?.reason ?? "", /bash writes stay refused/);
    });
  }

  test("a symlink inside checkpoint_dir that points outside it stays fenced", async () => {
    stop(h, main);
    const outside = join(h.root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(checkpointDir, "link"));
    const result = await call(owner, "write", { path: join(checkpointDir, "link", "x.md"), content: "x" });
    assert.equal(result?.block, true);
  });

  test("after the prepared checkpoint is acknowledged, files are fenced but the supervisor is still reachable", async () => {
    prepare();
    recordReadyAck({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      generation: 1,
      handoverId: current(h).handover!.id,
      checkpoint: "# checkpoint",
    });
    assert.equal(await call(owner, "write", { path: "agent://Main", content: "acked" }), undefined);
    const refused = await call(owner, "write", { path: join(checkpointDir, "x.md"), content: "x" });
    assert.equal(refused?.block, true);
    assert.ok(refused?.reason?.includes("write agent://Main"), refused?.reason);
    assert.doesNotMatch(refused?.reason ?? "", /inside/, "acknowledged checkpoint: no file allowance is advertised");
  });

  test("checkpointWritesOpen names the checkpoint directory only while an unacknowledged owner fence holds", () => {
    const unfenced = current(h);
    assert.equal(checkpointWritesOpen(unfenced), null, "no owner fence holds");
    prepare();
    const prepared = current(h);
    assert.equal(checkpointWritesOpen(prepared), checkpointDir, "prepared handover with a checkpoint directory");
    assert.equal(
      checkpointWritesOpen({ ...prepared, checkpointDir: null }),
      null,
      "prepared handover without a checkpoint directory",
    );
    recordReadyAck({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      generation: 1,
      handoverId: prepared.handover!.id,
      checkpoint: "# checkpoint",
    });
    assert.equal(checkpointWritesOpen(current(h)), null, "acknowledged handover");
  });

  test("without a checkpoint_dir, a fenced owner may only message the supervisor", async () => {
    mutateImplementation(h.coordinationDir, IMPL, (state) => ({ ...state!, checkpointDir: null }));
    stop(h, main);
    assert.equal(await call(owner, "write", { path: "agent://Main", content: "stopped" }), undefined);
    assert.equal((await call(owner, "write", { path: join(checkpointDir, "x.md"), content: "x" }))?.block, true);
  });

  test("a retired owner stays fully fenced, also toward the supervisor and checkpoint_dir", async () => {
    const fresh = await h.addSession({ id: "Orch2", kind: "sub", parent: main });
    prepare();
    const handoverId = current(h).handover!.id;
    recordReadyAck({ coordinationDir: h.coordinationDir, implementationId: IMPL, generation: 1, handoverId, checkpoint: "# c" });
    const from = current(h).handover!.fromOwner;
    commitHandover({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: main.sessionId,
      isSubagentProcess: false,
      handoverId,
      expectedFromGeneration: 1,
      toOwner: {
        ...from,
        generation: current(h).handover!.toGeneration,
        status: "pending_adoption",
        runtimeId: fresh.agentId,
        surface: fresh.agentId,
        sessionFile: fresh.sessionFile,
        sessionId: fresh.sessionId,
        ownerIdentity: { agentId: fresh.agentId, sessionFile: fresh.sessionFile, runtimeId: "rt-fresh" },
      },
    });
    adoptGeneration({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      generation: current(h).handover!.toGeneration,
      handoverId,
      sessionFile: fresh.sessionFile,
      sessionId: fresh.sessionId,
      surface: fresh.agentId,
    });
    for (const input of [
      { path: "agent://Main", content: "still here" },
      { path: join(checkpointDir, "x.md"), content: "x" },
    ]) {
      const result = await call(owner, "write", input);
      assert.equal(result?.block, true, `${input.path} must be fenced for the retired owner`);
      assert.match(result?.reason ?? "", /no longer the owner/);
    }
  });
});

describe("unattended runs defer the supervisor's ask until work is stopped", () => {
  let h: Harness;
  let main: FakeSession;
  let owner: FakeSession;
  let worker: FakeSession;

  beforeEach(async () => {
    h = await createHarness();
    main = await h.addSession({ id: "main", kind: "main" });
    owner = await h.addSession({ id: "Orch", kind: "sub", parent: main });
    worker = await h.addSession({ id: "Worker", kind: "sub", parent: owner });
    establish(h, main, owner);
  });
  afterEach(() => h.dispose());

  const defer = () =>
    mutateImplementation(h.coordinationDir, IMPL, (state) => ({ ...state!, deferUserQuestions: true }));

  test("the supervisor's ask is refused while a marked implementation runs", async () => {
    defer();
    const result = await call(main, "ask", { html: "<form></form>" });
    assert.equal(result?.block, true);
    assert.ok(result?.reason?.includes(IMPL), result?.reason);
  });

  test("story 8: a refused supervisor ask says to decide and record or hold for the completion report", async () => {
    defer();
    const result = await call(main, "ask", { html: "<form></form>" });
    assert.equal(result?.block, true);
    assert.equal(
      result?.reason,
      `This unattended run defers user questions: ${IMPL} still running. ` +
        "Decide the open choice yourself and record it, or hold the question for the completion report.",
    );
    assert.ok(result?.reason?.includes(IMPL), result?.reason);
    assert.equal(result?.reason?.includes("just before merge"), false, result?.reason);
    assert.equal(result?.reason?.includes("ask becomes available"), false, result?.reason);
  });

  test("the supervisor's ask is allowed again once the marked implementation is stopped", async () => {
    defer();
    stop(h, main);
    assert.equal(await call(main, "ask", { html: "<form></form>" }), undefined);
  });

  test("an unmarked implementation leaves the supervisor's ask open mid-run", async () => {
    assert.equal(await call(main, "ask", { html: "<form></form>" }), undefined);
  });

  test("subagents are never refused ask by the marker", async () => {
    defer();
    register(h, worker);
    assert.equal(await call(owner, "ask", { html: "<form></form>" }), undefined);
    assert.equal(await call(worker, "ask", { html: "<form></form>" }), undefined);
  });

  test("the marker leaves the supervisor's other tools alone", async () => {
    defer();
    assert.equal(await call(main, "write", { path: "notes.md", content: "x" }), undefined);
  });
});
