/**
 * S2-04: launching the next supervisor in tmux, the claim deadline, the old
 * pane kill and the owed commits (Spec #44 stories 29–34, 38–42, 45).
 *
 * Seam (user-confirmed): the `tests/omp/harness.ts` fake host. `pi.exec` is
 * recorded verbatim and scripted through `queueExecResult`; `$TMUX`, `$TMUX_PANE`
 * and `OMP_*` are process environment variables the launch forwards, so each
 * test saves and restores them. Registries are built through the product's
 * `establish`/`prepare` actions; the drive to `briefing` runs the `/succession`
 * command and the poll ticks, as the brief tests do.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import { getSubagentActivityFile, writeSubagentActivityFile } from "../../src/core/activity.ts";
import {
  cancelHandover as cancelPreparedHandover,
  coordinationPaths,
  readImplementation,
  type ImplementationState,
} from "../../src/core/coordination.ts";
import {
  findChainForSession,
  issueSuccessionToken,
  mutateSuccessionRecord,
  readSuccessionRecord,
  type SuccessionRecord,
} from "../../src/core/succession.ts";
import type { ToolResult } from "../../src/omp/host.ts";
import { successionScribePath } from "../../src/omp/hooks/succession-watch.ts";
import { BRIEF_SECTIONS, CHECKPOINT_BRIEF_SECTIONS, briefPath } from "../../src/omp/succession-brief.ts";
import { firstPrompt } from "../../src/omp/succession-launch.ts";
import { createHarness, sectionMarkdown, type FakeSession, type Harness } from "./harness.ts";

const OWNER_AGENT = "mp-orchestrator";
const SCRIBE_AGENT = "succession-scribe";
const IMPL = "impl-1";
const PANE = "%7";

const PROFILE_KEYS = ["PI_PROFILE", "PI_CODING_AGENT_DIR", "PI_CONFIG_DIR"];
const harnesses: Harness[] = [];
const savedEnv = new Map<string, string | undefined>();
let savedArgv: string[] = [];

function clearForwardedEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (key === "TMUX" || key === "TMUX_PANE" || key.startsWith("OMP_") || PROFILE_KEYS.includes(key)) delete process.env[key];
  }
}

beforeEach(() => {
  savedEnv.clear();
  for (const key of Object.keys(process.env)) {
    if (key === "TMUX" || key === "TMUX_PANE" || key.startsWith("OMP_") || PROFILE_KEYS.includes(key)) {
      savedEnv.set(key, process.env[key]);
    }
  }
  clearForwardedEnv();
  savedArgv = process.argv;
});

afterEach(() => {
  clearForwardedEnv();
  for (const [key, value] of savedEnv) {
    if (value !== undefined) process.env[key] = value;
  }
  process.argv = savedArgv;
  for (const h of harnesses.splice(0)) h.dispose();
});

function text(result: ToolResult): string {
  return result.content.map((entry) => entry.text).join("\n");
}

function details(result: ToolResult): Record<string, any> {
  return (result.details ?? {}) as Record<string, any>;
}

function registry(h: Harness, implementation: string = IMPL): ImplementationState {
  const state = readImplementation(h.coordinationDir, implementation);
  assert.ok(state, `registry ${implementation} exists`);
  return state;
}

function recordOf(h: Harness, chain: string): SuccessionRecord {
  const record = readSuccessionRecord(h.coordinationDir, chain);
  assert.ok(record, "the chain has a record");
  return record;
}

function chainOf(h: Harness, session: FakeSession): string {
  const chain = findChainForSession(h.coordinationDir, session.sessionId);
  assert.ok(chain, "the session heads a chain");
  return chain;
}

function setTmuxEnv(pane: string = PANE): void {
  process.env.TMUX = "/tmp/tmux-1000/default,4242,0";
  process.env.TMUX_PANE = pane;
}

function setForwardedOmpEnv(): void {
  process.env.OMP_SUCCESSION_THRESHOLD_TOKENS = "127000";
  process.env.OMP_HANDOVER_THRESHOLD_TOKENS = "99000";
}

function flush(): Promise<void> {
  // The project's lib target predates `Promise.withResolvers`.
  return new Promise((resolve) => setImmediate(resolve));
}

function launchedPrompt(session: FakeSession): string {
  const call = session.execCalls.find((entry) => entry.args[0] === "split-window");
  assert.ok(call, "the launch ran tmux split-window");
  const prompt = call.args.at(-1);
  assert.ok(prompt, "the launch prompt is the last argv element");
  return prompt;
}

function launchedToken(session: FakeSession): string {
  const prompt = launchedPrompt(session);
  const command = /subagent_claim_succession --token ([^`]+)/.exec(prompt);
  assert.ok(command, "the first prompt tells the new session how to claim its token");
  return command[1]!;
}

function markOwnerSettled(owner: FakeSession): void {
  writeSubagentActivityFile(getSubagentActivityFile(dirname(owner.sessionFile), owner.agentId), {
    version: 1,
    runningChildId: owner.agentId,
    createdAt: 1,
    updatedAt: Date.now() + 10,
    sequence: 9,
    latestEvent: "agent_end",
    phase: "waiting",
    agentActive: false,
    turnActive: false,
    providerActive: false,
    toolActive: false,
  });
}

interface LaunchSetup {
  h: Harness;
  main: FakeSession;
  owner: FakeSession;
  chain: string;
}

/**
 * Establish one running owner, arm succession, prepare its handover, let the
 * scribe bind and write the five brief sections. The next poll tick is the
 * launch step.
 */
async function readyToLaunch(): Promise<LaunchSetup> {
  const h = await createHarness();
  harnesses.push(h);
  mkdirSync(h.agentsDir, { recursive: true });
  writeFileSync(successionScribePath(h.agentsDir), "---\nname: succession-scribe\n---\n");
  const main = await h.addSession({ id: "main", kind: "main" });

  const reserved = await main.callTool("subagent_handover", {
    action: "establish",
    implementation: IMPL,
    agent: OWNER_AGENT,
    task: "own the implementation",
  });
  assert.equal(details(reserved).status, "reserved", text(reserved));
  assert.equal(await main.fire("before_subagent_spawn", { agent: OWNER_AGENT }), undefined);
  const owner = await h.addSession({ id: "Owner", kind: "sub", parent: main, agentName: OWNER_AGENT });
  const chain = chainOf(h, main);

  await main.runCommand("succession");
  assert.equal(recordOf(h, chain).succession?.state, "armed");
  await main.fire("agent_end", {});
  main.tick();
  assert.equal(recordOf(h, chain).succession?.state, "preparing");

  const prepared = await main.callTool("subagent_handover", {
    action: "prepare",
    implementation: IMPL,
    reason: "supervisor succession",
  });
  assert.equal(details(prepared).status, "prepared", text(prepared));
  main.tick();
  const attempt = recordOf(h, chain).succession;
  const entry = attempt?.handovers[0];
  assert.ok(entry, "the prepare step recorded its handover");
  const ready = await owner.callTool("subagent_ready", {
    handover_id: entry.handoverId,
    generation: 1,
    checkpoint: "# owner checkpoint",
  });
  assert.ok(!ready.isError, text(ready));
  main.tick();
  assert.equal(recordOf(h, chain).succession?.state, "briefing");

  main.tick();
  assert.equal(await main.fire("before_subagent_spawn", { agent: SCRIBE_AGENT }), undefined);
  await h.addSession({ id: "main.Scribe", kind: "sub", parent: main, agentName: SCRIBE_AGENT });
  writeFileSync(briefPath(h.coordinationDir, chain, 1), sectionMarkdown(BRIEF_SECTIONS));
  return { h, main, owner, chain };
}

function launch(
  main: FakeSession,
  options: { thinking?: string; model?: { provider: string; id: string } | null } = {},
): void {
  main.setCurrentModel(
    options.model === null ? undefined : (options.model ?? { provider: "deepseek", id: "flash" }),
  );
  main.setThinkingLevel(options.thinking);
  main.queueExecResult({ stdout: `${PANE}\n`, stderr: "", code: 0, killed: false });
  main.tick();
}

interface PlainLaunchSetup {
  h: Harness;
  main: FakeSession;
  chain: string;
}

/**
 * A plain attempt driven to the launch step: a main session that supervises no
 * registry, opted in through the harness, arm at the threshold, reach the quiet
 * point, bind the scribe and write the eleven Checkpoint sections. The next
 * poll tick is the launch step.
 */
async function plainReadyToLaunch(): Promise<PlainLaunchSetup> {
  const h = await createHarness({ successionPlain: true });
  harnesses.push(h);
  mkdirSync(h.agentsDir, { recursive: true });
  writeFileSync(successionScribePath(h.agentsDir), "---\nname: succession-scribe\n---\n");
  const main = await h.addSession({ id: "plain-main", kind: "main" });
  main.setContextUsage({ tokens: 500_000, contextWindow: 1_000_000, percent: 50 });
  await main.fire("turn_end", {});
  main.tick();
  const chain = chainOf(h, main);
  assert.equal(recordOf(h, chain).succession?.form, "plain");
  assert.equal(recordOf(h, chain).succession?.state, "armed");
  await main.fire("agent_end", {});
  main.tick();
  assert.equal(recordOf(h, chain).succession?.state, "briefing");
  main.tick();
  assert.equal(await main.fire("before_subagent_spawn", { agent: SCRIBE_AGENT }), undefined);
  await h.addSession({ id: "plain-main.Scribe", kind: "sub", parent: main, agentName: SCRIBE_AGENT });
  writeFileSync(briefPath(h.coordinationDir, chain, 1), sectionMarkdown(CHECKPOINT_BRIEF_SECTIONS));
  return { h, main, chain };
}

/** A branch real omp wrote, trimmed to the fields the refusal predicates read. */
function fixtureBranch(path: string): { type: string; [key: string]: unknown }[] {
  const url = new URL(`../fixtures/${path}.jsonl`, import.meta.url);
  return readFileSync(url, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { type: string });
}

describe("the tmux environment gate (stories 29, 34)", () => {
  test("a missing $TMUX fails before a token is issued and runs no tmux command", async () => {
    const { h, main, chain } = await readyToLaunch();
    launch(main);

    const failed = recordOf(h, chain).succession;
    assert.equal(failed?.state, "failed");
    assert.match(failed?.failure ?? "", /TMUX/);
    assert.equal(failed?.tokenDigest, null, "no token exists after the failure");
    assert.equal(main.execCalls.length, 0, "no tmux command ran");
    assert.equal(registry(h).handover?.phase, "cancelled");
    assert.equal(registry(h).owner?.status, "active", "the old supervisor keeps authority");
  });

  test("a missing $TMUX_PANE fails before a token is issued and runs no tmux command", async () => {
    process.env.TMUX = "/tmp/tmux-1000/default,4242,0";
    const { h, main, chain } = await readyToLaunch();
    launch(main);

    const failed = recordOf(h, chain).succession;
    assert.equal(failed?.state, "failed");
    assert.match(failed?.failure ?? "", /TMUX_PANE/);
    assert.equal(failed?.tokenDigest, null);
    assert.equal(main.execCalls.length, 0);
    assert.equal(registry(h).handover?.phase, "cancelled");
  });
});

describe("the split-window launch (stories 29, 30, 31, 45)", () => {
  test("forwards the pane, cwd, OMP_ variables, model, thinking, extensions and a claimable prompt", async () => {
    setTmuxEnv();
    setForwardedOmpEnv();
    process.argv = [
      "node",
      "omp",
      "-e",
      "./src/omp/extension.ts",
      "--extension=./src/other.ts",
      "--hook",
      "./hooks/hook.ts",
      "--trusted-extension",
      "./trusted.ts",
      "--",
      "-e",
      "./ignored.ts",
    ];
    const { h, main, chain } = await readyToLaunch();
    // Extensions resolve against the old session's cwd, the same cwd passed to
    // the split-window `-c`; in the harness that cwd is not the test process's cwd.
    assert.notEqual(main.ctx.cwd, process.cwd(), "the harness cwd differs from process.cwd()");
    const extensionPath = resolve(main.ctx.cwd, "src/omp/extension.ts");
    const attachedExtension = resolve(main.ctx.cwd, "src/other.ts");
    const hookPath = resolve(main.ctx.cwd, "hooks/hook.ts");
    launch(main, { thinking: "high" });
    await flush();

    assert.equal(recordOf(h, chain).succession?.state, "launching");
    assert.equal(main.execCalls.length, 1);
    const call = main.execCalls[0]!;
    assert.equal(call.command, "tmux");
    const prompt = launchedPrompt(main);
    assert.deepEqual(call.args, [
      "split-window",
      "-t",
      PANE,
      "-c",
      main.ctx.cwd,
      "-P",
      "-F",
      "#{pane_id}",
      "-e",
      "OMP_HANDOVER_THRESHOLD_TOKENS=99000",
      "-e",
      "OMP_SUCCESSION_THRESHOLD_TOKENS=127000",
      "--",
      "omp",
      "--model",
      "deepseek/flash",
      "--thinking",
      "high",
      "-e",
      extensionPath,
      "-e",
      attachedExtension,
      "-e",
      hookPath,
      prompt,
    ]);
    assert.ok(prompt.includes(briefPath(h.coordinationDir, chain, 1)), "the prompt names the brief path");

    const claimant = await h.addSession({ id: "main-b", kind: "main" });
    const claimed = await claimant.callTool("subagent_claim_succession", { token: launchedToken(main) });
    assert.ok(!claimed.isError, text(claimed));
    assert.equal(details(claimed).status, "claimed", text(claimed));
  });

  test("omits --thinking when the thinking level is undefined (story 30)", async () => {
    setTmuxEnv();
    const { h, main, chain } = await readyToLaunch();
    launch(main);
    await flush();

    assert.equal(recordOf(h, chain).succession?.state, "launching");
    const args = main.execCalls[0]!.args;
    assert.equal(args.includes("--thinking"), false);
    assert.equal(args[args.indexOf("--model") + 1], "deepseek/flash");
  });

  test("forwards the active profile so the fresh pane does not fall back to the default profile", async () => {
    setTmuxEnv();
    process.env.OMP_PROFILE = "rehearsal";
    process.env.PI_PROFILE = "rehearsal";
    process.env.PI_CODING_AGENT_DIR = "/profiles/rehearsal/agent";
    const { main } = await readyToLaunch();
    launch(main);
    await flush();

    const args = main.execCalls[0]!.args;
    const forwarded = args.flatMap((value, index) => (args[index - 1] === "-e" && value.includes("=") ? [value] : []));
    assert.deepEqual(forwarded, [
      "OMP_PROFILE=rehearsal",
      "PI_CODING_AGENT_DIR=/profiles/rehearsal/agent",
      "PI_PROFILE=rehearsal",
    ]);
  });

  test("a persistent thinking level is kept when the launched omp is 19.6 or newer", async () => {
    setTmuxEnv();
    const { main } = await readyToLaunch();
    main.queueExecResult({ stdout: "omp/19.8.11\n", stderr: "", code: 0, killed: false });
    launch(main, { thinking: "persistent" });
    await flush();
    await flush();

    assert.deepEqual(main.execCalls[0]!.args, ["--version"]);
    const call = main.execCalls[1]!;
    assert.equal(call.args[call.args.indexOf("--thinking") + 1], "persistent");
  });

  test("a persistent thinking level becomes high for omp 19.4.0 and for an unreadable version", async () => {
    for (const reply of [
      { stdout: "omp/19.4.0\n", code: 0 },
      { stdout: "", code: 1 },
    ]) {
      setTmuxEnv();
      const { main } = await readyToLaunch();
      main.queueExecResult({ stdout: reply.stdout, stderr: "", code: reply.code, killed: false });
      launch(main, { thinking: "persistent" });
      await flush();
      await flush();

      const call = main.execCalls[1]!;
      assert.equal(call.args[call.args.indexOf("--thinking") + 1], "high", reply.stdout);
    }
  });

  test("a missing current model fails the attempt before a token is issued (story 29)", async () => {
    setTmuxEnv();
    const { h, main, chain } = await readyToLaunch();
    launch(main, { model: null });
    await flush();

    const failed = recordOf(h, chain).succession;
    assert.equal(failed?.state, "failed");
    assert.match(failed?.failure ?? "", /model/i);
    assert.equal(failed?.tokenDigest, null);
    assert.equal(main.execCalls.length, 0);
    assert.equal(registry(h).handover?.phase, "cancelled");
  });
});

describe("launch failure paths (stories 32, 33, 34)", () => {
  test("a non-zero split-window fails the attempt, revokes the token and keeps the old supervisor", async () => {
    setTmuxEnv();
    const { h, main, chain } = await readyToLaunch();
    main.setCurrentModel({ provider: "deepseek", id: "flash" });
    main.setThinkingLevel("high");
    main.queueExecResult({ stdout: "", stderr: "no server running", code: 1, killed: false });
    main.tick();
    await flush();

    const failed = recordOf(h, chain).succession;
    assert.equal(failed?.state, "failed");
    assert.match(failed?.failure ?? "", /split-window|exit/i);
    assert.equal(failed?.tokenDigest, null, "the failed launch revokes the token");
    assert.equal(registry(h).handover?.phase, "cancelled");
    assert.equal(registry(h).owner?.status, "active");
    assert.equal(registry(h).execution.state, "running");

    const token = launchedToken(main);
    const secret = token.slice(token.lastIndexOf(".") + 1);
    for (const notice of main.notifies) assert.equal(notice.message.includes(secret), false, "no notice echoes the token");
    const claimant = await h.addSession({ id: "main-b", kind: "main" });
    const refused = await claimant.callTool("subagent_claim_succession", { token });
    assert.equal(refused.isError, true, text(refused));

    assert.equal(
      await main.fire("tool_call", {
        toolName: "subagent_handover",
        toolCallId: "tc-after-failure",
        input: { action: "stop", implementation: IMPL },
      }),
      undefined,
      "the freeze is lifted: the old supervisor keeps authority",
    );
  });

  test("an exec rejection that quotes argv never leaks the token into the failure or notices", async () => {
    setTmuxEnv();
    const { h, main, chain } = await readyToLaunch();
    main.setCurrentModel({ provider: "deepseek", id: "flash" });
    main.setThinkingLevel("high");
    let argv: string[] = [];
    main.pi.exec = async (_command, args) => {
      argv = [...args];
      throw new Error(`spawn failed: ${args.join(" ")}`);
    };
    main.tick();
    await flush();

    const token = /subagent_claim_succession --token ([^`]+)/.exec(argv.at(-1) ?? "")?.[1];
    assert.ok(token, "the rejected argv carried the token");
    const failed = recordOf(h, chain).succession;
    assert.equal(failed?.state, "failed");
    assert.match(failed?.failure ?? "", /split-window failed/);
    assert.equal((failed?.failure ?? "").includes(token), false, "the failure reason never stores the token");
    assert.ok(main.notifies.length >= 1, "the failure is reported once");
    for (const notice of main.notifies) {
      assert.equal(notice.message.includes(token), false, "no notice echoes the token");
    }
  });

  test("the old supervisor fails a launching attempt after 120 s and refuses the late claim", async () => {
    setTmuxEnv();
    const { h, main, chain } = await readyToLaunch();
    launch(main, { thinking: "high" });
    await flush();
    assert.equal(recordOf(h, chain).succession?.state, "launching");

    mutateSuccessionRecord<void>(h.coordinationDir, chain, (record) => {
      assert.ok(record.succession);
      return {
        result: undefined,
        record: {
          ...record,
          succession: { ...record.succession, launchedAt: Date.now() - 120_000 },
        },
      };
    });
    main.tick();
    await flush();

    const failed = recordOf(h, chain).succession;
    assert.equal(failed?.state, "failed");
    assert.match(failed?.failure ?? "", /claim|timeout|120/i);
    assert.equal(failed?.tokenDigest, null);
    assert.equal(registry(h).handover?.phase, "cancelled");
    assert.equal(registry(h).owner?.status, "active");

    const claimant = await h.addSession({ id: "main-b", kind: "main" });
    const refused = await claimant.callTool("subagent_claim_succession", { token: launchedToken(main) });
    assert.equal(refused.isError, true, text(refused));
  });

  test("a claim timeout kills the fresh pane it opened, never the old session's pane (D30)", async () => {
    setTmuxEnv("%7");
    const { h, main, chain } = await readyToLaunch();
    main.setCurrentModel({ provider: "deepseek", id: "flash" });
    main.queueExecResult({ stdout: "%8\n", stderr: "", code: 0, killed: false });
    main.tick();
    await flush();
    assert.equal(recordOf(h, chain).succession?.pane, "%8", "the split-window pane id is recorded");

    mutateSuccessionRecord<void>(h.coordinationDir, chain, (record) => {
      assert.ok(record.succession);
      return {
        result: undefined,
        record: {
          ...record,
          succession: { ...record.succession, launchedAt: Date.now() - 120_000 },
        },
      };
    });
    main.tick();
    await flush();

    const failed = recordOf(h, chain).succession;
    assert.equal(failed?.state, "failed");
    const kills = main.execCalls.filter((call) => call.args[0] === "kill-pane");
    assert.equal(kills.length, 1, "the fresh pane is killed once");
    assert.deepEqual(kills[0]!.args, ["kill-pane", "-t", "%8"]);
    assert.equal(kills.some((call) => call.args.includes("%7")), false, "the old session's pane is not killed");
    main.tick();
    assert.equal(
      main.execCalls.filter((call) => call.args[0] === "kill-pane").length,
      1,
      "a later tick never kills the pane twice",
    );
  });

  test("a split-window success after the attempt failed kills the returned pane once (D30, D32)", async () => {
    setTmuxEnv("%7");
    const { h, main, chain } = await readyToLaunch();
    main.setCurrentModel({ provider: "deepseek", id: "flash" });
    const fakeExec = main.pi.exec;
    let resolveExec: ((result: { stdout: string; stderr: string; code: number; killed: boolean }) => void) | undefined;
    main.pi.exec = () =>
      new Promise((resolve) => {
        resolveExec = resolve;
      });
    main.tick();
    assert.equal(recordOf(h, chain).succession?.state, "launching");

    mutateSuccessionRecord<void>(h.coordinationDir, chain, (record) => {
      assert.ok(record.succession);
      return {
        result: undefined,
        record: {
          ...record,
          succession: { ...record.succession, launchedAt: Date.now() - 120_000 },
        },
      };
    });
    main.tick();
    await flush();
    assert.equal(recordOf(h, chain).succession?.state, "failed");
    assert.equal(
      main.execCalls.filter((call) => call.args[0] === "kill-pane").length,
      0,
      "no pane id was known when the attempt failed",
    );

    main.pi.exec = fakeExec;
    resolveExec?.({ stdout: "%9\n", stderr: "", code: 0, killed: false });
    await flush();
    const kills = main.execCalls.filter((call) => call.args[0] === "kill-pane");
    assert.equal(kills.length, 1, "the late success kills the returned pane once");
    assert.deepEqual(kills[0]!.args, ["kill-pane", "-t", "%9"]);
    assert.equal(kills.some((call) => call.args.includes("%7")), false, "the old session's pane is not killed");
    main.tick();
    assert.equal(
      main.execCalls.filter((call) => call.args[0] === "kill-pane").length,
      1,
      "a later tick never kills the pane twice",
    );
  });

  test("a late success for an older attempt after a newer claim kills the returned pane (D32)", async () => {
    setTmuxEnv("%7");
    const { h, main, chain } = await readyToLaunch();
    main.setCurrentModel({ provider: "deepseek", id: "flash" });
    const fakeExec = main.pi.exec;
    let resolveExec: ((result: { stdout: string; stderr: string; code: number; killed: boolean }) => void) | undefined;
    main.pi.exec = () =>
      new Promise((resolve) => {
        resolveExec = resolve;
      });
    main.tick();
    assert.equal(recordOf(h, chain).succession?.state, "launching");

    mutateSuccessionRecord<void>(h.coordinationDir, chain, (record) => {
      assert.ok(record.succession);
      return {
        result: undefined,
        record: {
          ...record,
          succession: { ...record.succession, launchedAt: Date.now() - 120_000 },
        },
      };
    });
    main.tick();
    await flush();
    assert.equal(recordOf(h, chain).succession?.state, "failed");

    await main.runCommand("succession");
    assert.equal(recordOf(h, chain).succession?.state, "armed");
    mutateSuccessionRecord<void>(h.coordinationDir, chain, (record) => {
      assert.ok(record.succession);
      return {
        result: undefined,
        record: {
          ...record,
          succession: {
            ...record.succession,
            handovers: [{ implementationId: IMPL, handoverId: "handover-next", owner: "Owner" }],
          },
        },
      };
    });
    const { token } = issueSuccessionToken({
      coordinationDir: h.coordinationDir,
      chain,
      supervisor: { sessionId: main.sessionId, sessionFile: main.sessionFile },
      launchedAt: Date.now(),
    });
    const next = await h.addSession({ id: "main-c", kind: "main" });
    const claimedNext = await next.callTool("subagent_claim_succession", { token });
    assert.ok(!claimedNext.isError, text(claimedNext));
    assert.equal(recordOf(h, chain).succession?.state, "claimed");

    main.pi.exec = fakeExec;
    resolveExec?.({ stdout: "%9\n", stderr: "", code: 0, killed: false });
    await flush();

    const kills = main.execCalls.filter((call) => call.args[0] === "kill-pane");
    assert.equal(kills.length, 1, "the older attempt's returned pane is killed once");
    assert.deepEqual(kills[0]!.args, ["kill-pane", "-t", "%9"]);
    assert.equal(kills.some((call) => call.args.includes("%7")), false, "the old session's own pane is not killed");
  });

  test("a late split-window rejection cannot fail a re-armed attempt (D29)", async () => {
    setTmuxEnv();
    const { h, main, chain } = await readyToLaunch();
    main.setCurrentModel({ provider: "deepseek", id: "flash" });
    let rejectExec: ((error: Error) => void) | undefined;
    main.pi.exec = () =>
      new Promise((_resolve, reject) => {
        rejectExec = reject;
      });
    main.tick();
    assert.equal(recordOf(h, chain).succession?.state, "launching");

    mutateSuccessionRecord<void>(h.coordinationDir, chain, (record) => {
      assert.ok(record.succession);
      return {
        result: undefined,
        record: {
          ...record,
          succession: { ...record.succession, state: "failed", tokenDigest: null, owed: [] },
        },
      };
    });
    await main.runCommand("succession");
    assert.equal(recordOf(h, chain).succession?.state, "armed");

    rejectExec?.(new Error("late split-window failure"));
    await flush();
    const after = recordOf(h, chain).succession;
    assert.equal(after?.state, "armed", "the older launch cannot change the newer attempt");
    assert.equal(after?.failure, null);
    assert.equal(registry(h).handover?.phase, "prepared", "the newer attempt's handover is not cancelled");
  });

  test("a claim that wins before a late split-window failure leaves it claimed and every handover prepared (D29)", async () => {
    setTmuxEnv();
    const { h, main, chain } = await readyToLaunch();
    main.setCurrentModel({ provider: "deepseek", id: "flash" });
    let rejectExec: ((error: Error) => void) | undefined;
    let argv: string[] = [];
    main.pi.exec = (_command, args) => {
      argv = [...args];
      return new Promise((_resolve, reject) => {
        rejectExec = reject;
      });
    };
    main.tick();
    const token = /subagent_claim_succession --token ([^`]+)/.exec(argv.at(-1) ?? "")?.[1];
    assert.ok(token, "the pending split-window carried the token");
    const claimant = await h.addSession({ id: "main-b", kind: "main" });
    const claimed = await claimant.callTool("subagent_claim_succession", { token });
    assert.ok(!claimed.isError, text(claimed));
    const before = recordOf(h, chain);

    rejectExec?.(new Error("late split-window failure"));
    await flush();
    const after = recordOf(h, chain);
    assert.deepEqual(after, before, "the winning claim is never overwritten");
    assert.equal(after.succession?.state, "claimed");
    assert.equal(after.succession?.owed.length, 1);
    assert.equal(registry(h).handover?.phase, "prepared", "the winning claim's handover is not cancelled");
    assert.equal(
      main.notifies.filter((notice) => notice.type === "error").length,
      0,
      "a late failure for a claimed attempt is not reported as a new failure",
    );
  });
});

describe("after the claim (stories 38, 39, 40, 41)", () => {
  test("the old session kills its pane once, its tools refuse, and the owed commit closes the record", async () => {
    setTmuxEnv();
    const { h, main, owner, chain } = await readyToLaunch();
    launch(main, { thinking: "high" });
    await flush();
    const token = launchedToken(main);
    const claimant = await h.addSession({ id: "main-b", kind: "main" });
    const claimed = await claimant.callTool("subagent_claim_succession", { token });
    assert.ok(!claimed.isError, text(claimed));

    const owedId = recordOf(h, chain).succession!.owed[0]!.handoverId;

    const claimText = text(claimed);
    assert.ok(claimText.includes(briefPath(h.coordinationDir, chain, 1)), `the claim names the brief: ${claimText}`);
    assert.ok(claimText.includes(owedId), `the claim names each owed handover: ${claimText}`);
    assert.equal(claimText.includes(token), false, "the claim result never echoes the token");

    main.tick();
    const kills = main.execCalls.filter((call) => call.args[0] === "kill-pane");
    assert.equal(kills.length, 1, "the old session kills its own pane once");
    assert.deepEqual(kills[0]!.args, ["kill-pane", "-t", PANE]);
    main.tick();
    assert.equal(
      main.execCalls.filter((call) => call.args[0] === "kill-pane").length,
      1,
      "a later tick never kills the pane twice",
    );

    for (const action of ["prepare", "stop"] as const) {
      const refused = await main.callTool("subagent_handover", { action, implementation: IMPL });
      assert.equal(refused.isError, true, `${action}: ${text(refused)}`);
      assert.equal(details(refused).code, "forbidden", `${action}: ${text(refused)}`);
    }

    const status = await claimant.callTool("subagent_handover", { action: "status", implementation: IMPL });
    assert.equal(details(status).status, "ok", text(status));
    assert.ok(
      text(status).includes(`succession commit owed (handover ${owedId})`),
      `status names the owed commit: ${text(status)}`,
    );

    markOwnerSettled(owner);
    const committed = await claimant.callTool("subagent_handover", { action: "commit", implementation: IMPL });
    assert.equal(details(committed).status, "committed", text(committed));
    const closed = recordOf(h, chain).succession;
    assert.deepEqual(closed?.owed, [], "the committed handover is no longer owed");
    assert.equal(closed?.state, "closed", "the record closes when nothing is owed");

    const taskCall = details(committed).taskCall as { task: string };
    const launchToken = /subagent_adopt \{"token":"([^"]+)"\}/.exec(taskCall.task)?.[1];
    assert.ok(launchToken, "the claimed supervisor's commit returns the fresh owner's launch token");
    assert.equal(await claimant.fire("before_subagent_spawn", { agent: OWNER_AGENT }), undefined);
    const fresh = await h.addSession({ id: "Fresh", kind: "sub", parent: claimant, agentName: OWNER_AGENT });
    const adopted = await fresh.callTool("subagent_adopt", { token: launchToken });
    assert.ok(!adopted.isError, text(adopted));
    assert.equal(registry(h).owner?.sessionFile, fresh.sessionFile, "the fresh owner is the claimed supervisor's child");
    assert.equal(registry(h).owner?.generation, 2);
  });

  test("cancelling the owed handover closes the record and the old session still kills its pane", async () => {
    setTmuxEnv();
    const { h, main, chain } = await readyToLaunch();
    launch(main, { thinking: "high" });
    await flush();
    const claimant = await h.addSession({ id: "main-b", kind: "main" });
    const claimed = await claimant.callTool("subagent_claim_succession", { token: launchedToken(main) });
    assert.ok(!claimed.isError, text(claimed));
    const owedId = recordOf(h, chain).succession!.owed[0]!.handoverId;

    const cancelled = await claimant.callTool("subagent_handover", {
      action: "cancel",
      implementation: IMPL,
      handover_id: owedId,
    });
    assert.equal(details(cancelled).status, "cancelled", text(cancelled));
    const after = recordOf(h, chain).succession;
    assert.deepEqual(after?.owed, [], "the cancelled handover is no longer owed");
    assert.equal(after?.state, "closed", "a claim that owes nothing after the cancel is complete");

    main.tick();
    const kills = main.execCalls.filter((call) => call.args[0] === "kill-pane");
    assert.equal(kills.length, 1, "the superseded session kills its pane even when the record is closed");
    assert.deepEqual(kills[0]!.args, ["kill-pane", "-t", PANE]);
  });

  test("abandoning the owed handover closes the record", async () => {
    setTmuxEnv();
    const { h, main, chain } = await readyToLaunch();
    launch(main, { thinking: "high" });
    await flush();
    const claimant = await h.addSession({ id: "main-b", kind: "main" });
    const claimed = await claimant.callTool("subagent_claim_succession", { token: launchedToken(main) });
    assert.ok(!claimed.isError, text(claimed));
    const owedId = recordOf(h, chain).succession!.owed[0]!.handoverId;

    const abandoned = await claimant.callTool("subagent_handover", {
      action: "recover",
      mode: "abandon",
      confirm: true,
      implementation: IMPL,
      handover_id: owedId,
    });
    assert.equal(details(abandoned).status, "abandoned", text(abandoned));
    const after = recordOf(h, chain).succession;
    assert.deepEqual(after?.owed, [], "the abandoned handover is no longer owed");
    assert.equal(after?.state, "closed", "the record closes when the abandoned handover owed the last commit");
  });
  test("a stale owed entry is settled by a tick and /succession arms again (D26)", async () => {
    setTmuxEnv();
    const { h, main, chain } = await readyToLaunch();
    launch(main, { thinking: "high" });
    await flush();
    const claimant = await h.addSession({ id: "main-b", kind: "main" });
    const claimed = await claimant.callTool("subagent_claim_succession", { token: launchedToken(main) });
    assert.ok(!claimed.isError, text(claimed));
    const owedId = recordOf(h, chain).succession!.owed[0]!.handoverId;

    // The cancel is durable but its owed-settlement write failed: the entry is
    // stale and the registry no longer shows a prepared or committed handover.
    cancelPreparedHandover({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: claimant.sessionId,
      isSubagentProcess: false,
      handoverId: owedId,
    });
    assert.equal(registry(h).handover?.phase, "cancelled");
    assert.equal(recordOf(h, chain).succession?.state, "claimed");
    assert.equal(recordOf(h, chain).succession?.owed.length, 1);

    claimant.tick();
    const settled = recordOf(h, chain).succession;
    assert.deepEqual(settled?.owed, [], "the tick settles the stale owed entry");
    assert.equal(settled?.state, "closed", "the record closes when nothing remains owed");

    await claimant.runCommand("succession");
    assert.equal(recordOf(h, chain).succession?.state, "armed", "re-arm is possible again");
  });
  test("an unreadable registry keeps its owed entry and /succession stays refused (D32)", async () => {
    setTmuxEnv();
    const { h, main, chain } = await readyToLaunch();
    launch(main, { thinking: "high" });
    await flush();
    const claimant = await h.addSession({ id: "main-b", kind: "main" });
    const claimed = await claimant.callTool("subagent_claim_succession", { token: launchedToken(main) });
    assert.ok(!claimed.isError, text(claimed));
    const owedId = recordOf(h, chain).succession!.owed[0]!.handoverId;

    writeFileSync(coordinationPaths(h.coordinationDir, IMPL).statePath, "{ not a registry");
    const before = recordOf(h, chain);
    claimant.tick();
    const after = recordOf(h, chain);
    assert.equal(after.revision, before.revision, "an unreadable registry writes nothing");
    assert.equal(after.succession?.state, "claimed");
    assert.deepEqual(after.succession?.owed, before.succession?.owed, "the owed entry stays");

    await claimant.runCommand("succession");
    const refused = recordOf(h, chain);
    assert.equal(refused.revision, after.revision, "the refusal writes nothing");
    assert.equal(refused.succession?.state, "claimed", "nothing is armed");
    const notice = claimant.notifies.at(-1);
    assert.equal(notice?.type, "warning");
    assert.match(notice?.message ?? "", new RegExp(owedId));
  });

  test("a deleted registry directory settles its owed entry (D32)", async () => {
    setTmuxEnv();
    const { h, main, chain } = await readyToLaunch();
    launch(main, { thinking: "high" });
    await flush();
    const claimant = await h.addSession({ id: "main-b", kind: "main" });
    const claimed = await claimant.callTool("subagent_claim_succession", { token: launchedToken(main) });
    assert.ok(!claimed.isError, text(claimed));
    assert.equal(recordOf(h, chain).succession?.owed.length, 1);

    rmSync(coordinationPaths(h.coordinationDir, IMPL).implementationDir, { recursive: true, force: true });
    claimant.tick();
    const after = recordOf(h, chain).succession;
    assert.deepEqual(after?.owed, [], "the deleted registry settles the entry");
    assert.equal(after?.state, "closed", "the record closes when nothing remains owed");
  });

  test("a committed handover whose settlement write failed is settled on the next tick (D32)", async () => {
    setTmuxEnv();
    const { h, main, owner, chain } = await readyToLaunch();
    launch(main, { thinking: "high" });
    await flush();
    const claimant = await h.addSession({ id: "main-b", kind: "main" });
    const claimed = await claimant.callTool("subagent_claim_succession", { token: launchedToken(main) });
    assert.ok(!claimed.isError, text(claimed));
    const owedId = recordOf(h, chain).succession!.owed[0]!.handoverId;

    markOwnerSettled(owner);
    const committed = await claimant.callTool("subagent_handover", { action: "commit", implementation: IMPL });
    assert.equal(details(committed).status, "committed", text(committed));
    assert.equal(recordOf(h, chain).succession?.state, "closed");

    // The commit is durable but its owed-settlement write failed: the entry is
    // still owed while the registry already shows a committed handover.
    mutateSuccessionRecord<void>(h.coordinationDir, chain, (record) => {
      assert.ok(record.succession);
      return {
        result: undefined,
        record: {
          ...record,
          succession: {
            ...record.succession,
            state: "claimed",
            owed: [{ implementationId: IMPL, handoverId: owedId }],
          },
        },
      };
    });
    assert.equal(recordOf(h, chain).succession?.owed.length, 1);

    claimant.tick();
    const settled = recordOf(h, chain).succession;
    assert.deepEqual(settled?.owed, [], "a committed handover is settled, not outstanding");
    assert.equal(settled?.state, "closed");

    await claimant.runCommand("succession");
    assert.equal(recordOf(h, chain).succession?.state, "armed", "re-arm is possible again");
  });
  test("an abandoned handover whose settlement write was skipped is settled on the next tick (D26)", async () => {
    setTmuxEnv();
    const { h, main, chain } = await readyToLaunch();
    launch(main, { thinking: "high" });
    await flush();
    const claimant = await h.addSession({ id: "main-b", kind: "main" });
    const claimed = await claimant.callTool("subagent_claim_succession", { token: launchedToken(main) });
    assert.ok(!claimed.isError, text(claimed));
    const owedId = recordOf(h, chain).succession!.owed[0]!.handoverId;

    const abandoned = await claimant.callTool("subagent_handover", {
      action: "recover",
      mode: "abandon",
      confirm: true,
      implementation: IMPL,
      handover_id: owedId,
    });
    assert.equal(details(abandoned).status, "abandoned", text(abandoned));
    assert.equal(registry(h).handover?.phase, "failed");

    // The abandon is durable but its owed-settlement write did not land.
    mutateSuccessionRecord<void>(h.coordinationDir, chain, (record) => {
      assert.ok(record.succession);
      return {
        result: undefined,
        record: {
          ...record,
          succession: {
            ...record.succession,
            state: "claimed",
            owed: [{ implementationId: IMPL, handoverId: owedId }],
          },
        },
      };
    });
    assert.equal(recordOf(h, chain).succession?.owed.length, 1);

    claimant.tick();
    const settled = recordOf(h, chain).succession;
    assert.deepEqual(settled?.owed, [], "a failed handover is terminal and settles its owed commit");
    assert.equal(settled?.state, "closed");

    await claimant.runCommand("succession");
    assert.equal(recordOf(h, chain).succession?.state, "armed", "re-arm is possible again");
  });
});

describe("crash after the claim (story 42)", () => {
  test("a resumed new supervisor still sees and can commit the owed commits", async () => {
    setTmuxEnv();
    const { h, main, owner, chain } = await readyToLaunch();
    launch(main, { thinking: "high" });
    await flush();
    const claimant = await h.addSession({ id: "main-b", kind: "main" });
    const claimed = await claimant.callTool("subagent_claim_succession", { token: launchedToken(main) });
    assert.ok(!claimed.isError, text(claimed));
    const owedId = recordOf(h, chain).succession!.owed[0]!.handoverId;

    // The new session is gone: a resumed session with the same id and file
    // reads the same durable authority.
    const resumed = await h.addSession({ id: "main-b", kind: "main" });
    assert.equal(registry(h).handover?.phase, "prepared", "nothing is committed automatically");
    const status = await resumed.callTool("subagent_handover", { action: "status", implementation: IMPL });
    assert.equal(details(status).status, "ok", text(status));
    assert.ok(text(status).includes(`succession commit owed (handover ${owedId})`), text(status));

    markOwnerSettled(owner);
    const committed = await resumed.callTool("subagent_handover", { action: "commit", implementation: IMPL });
    assert.equal(details(committed).status, "committed", text(committed));
    assert.equal(recordOf(h, chain).succession?.state, "closed");
    assert.deepEqual(recordOf(h, chain).succession?.owed, []);
  });
});

describe("the first prompt of the fresh session (stories 11, 14)", () => {
  const TOKEN = "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f.plainSecretForTests";
  const BRIEF = "/coordination/successions/0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f/1/brief.md";
  const CLAIM = `subagent_claim_succession ${JSON.stringify({ token: TOKEN })}`;

  test("plain: claims the token, names the brief and continues from Next Stage without supervisor wording (story 11)", () => {
    const prompt = firstPrompt({ briefPath: BRIEF, token: TOKEN, form: "plain" });
    assert.ok(prompt.includes(`\`subagent_claim_succession --token ${TOKEN}\``), prompt);
    assert.equal(prompt.includes(CLAIM), false, "the JSON text binds the whole object to the positional token");
    assert.ok(prompt.includes(BRIEF), prompt);
    assert.ok(prompt.includes('"Next Stage"'), prompt);
    assert.match(prompt, /continue the current Stage from its "Next Stage" section/i);
    assert.match(prompt, /Do not act before the claim succeeds/, prompt);
    assert.equal(/supervisor/i.test(prompt), false, prompt);
    assert.equal(/implementation/i.test(prompt), false, prompt);
  });

  test("managed: claims with --token as supervisor, reconciles the brief and names the completion report as the only user touchpoint (story 11; Spec #86 story 7)", () => {
    const expected =
      "You are the next supervisor of this omp run, launched in a fresh tmux pane. " +
      `First call \`subagent_claim_succession --token ${TOKEN}\` to take over supervisor authority. ` +
      `Then read the succession brief at ${BRIEF} and reconcile it before dispatching further work. ` +
      "Do not act as supervisor before the claim succeeds. " +
      "Do not ask the user anything while an implementation still runs: decide open choices yourself and record them; the completion report is the only user touchpoint.";
    assert.equal(firstPrompt({ briefPath: BRIEF, token: TOKEN, form: "managed" }), expected);
  });
});

describe("the plain-succession launch (stories 6, 11, 13)", () => {
  test("a plain launch forwards OMP_SUCCESSION_PLAIN=1 in sorted order and ends with the plain prompt (stories 11, 13)", async () => {
    setTmuxEnv();
    setForwardedOmpEnv();
    process.env.OMP_SUCCESSION_PLAIN = "1";
    const { h, main, chain } = await plainReadyToLaunch();
    launch(main);
    await flush();

    assert.equal(recordOf(h, chain).succession?.state, "launching");
    assert.equal(main.execCalls.length, 1);
    const call = main.execCalls[0]!;
    assert.equal(call.command, "tmux");
    assert.equal(call.args[0], "split-window");
    const forwarded: string[] = [];
    for (let index = 0; index < call.args.length - 1; index += 1) {
      const value = call.args[index + 1]!;
      if (call.args[index] === "-e" && value.startsWith("OMP_")) forwarded.push(value);
    }
    assert.deepEqual(forwarded, [
      "OMP_HANDOVER_THRESHOLD_TOKENS=99000",
      "OMP_SUCCESSION_PLAIN=1",
      "OMP_SUCCESSION_THRESHOLD_TOKENS=127000",
    ]);
    assert.equal(
      call.args.at(-1),
      firstPrompt({ briefPath: briefPath(h.coordinationDir, chain, 1), token: launchedToken(main), form: "plain" }),
    );
    assert.equal(/supervisor|implementation/i.test(call.args.at(-1)!), false);
  });

  test("a plain attempt without $TMUX fails once and the threshold path never retries it (story 6)", async () => {
    const { h, main, chain } = await plainReadyToLaunch();
    main.setCurrentModel({ provider: "deepseek", id: "flash" });
    main.tick();

    let failed = recordOf(h, chain).succession;
    assert.equal(failed?.state, "failed");
    assert.equal(failed?.failure, "succession launch requires $TMUX; succession always fails without tmux");
    assert.equal(failed?.tokenDigest, null, "no token exists after the failure");
    assert.equal(main.execCalls.length, 0, "no tmux command ran");
    const errors = () => main.notifies.filter((notice) => notice.type === "error");
    assert.equal(errors().length, 1, "the failure is reported once");
    const revision = recordOf(h, chain).revision;

    await main.fire("turn_end", {});
    main.tick();
    main.tick();
    failed = recordOf(h, chain).succession;
    assert.equal(failed?.state, "failed", "the threshold path never retries a failed attempt");
    assert.equal(recordOf(h, chain).revision, revision, "no later write");
    assert.equal(errors().length, 1, "no second error notice");
  });

  test("a plain attempt with $TMUX but no $TMUX_PANE fails once (story 6)", async () => {
    const { h, main, chain } = await plainReadyToLaunch();
    process.env.TMUX = "/tmp/tmux-1000/default,4242,0";
    main.setCurrentModel({ provider: "deepseek", id: "flash" });
    main.tick();

    const failed = recordOf(h, chain).succession;
    assert.equal(failed?.state, "failed");
    assert.equal(
      failed?.failure,
      "succession launch requires $TMUX_PANE; succession always fails without tmux",
    );
    assert.equal(failed?.tokenDigest, null);
    assert.equal(main.execCalls.length, 0);
    assert.equal(main.notifies.filter((notice) => notice.type === "error").length, 1);
  });
});

describe("the successor launch model after a refusal fallback", () => {
  const OPUS_56 = "claude-code/claude-opus-5-6";
  const OPUS_55 = "claude-code/claude-opus-5-5";
  const SONNET_56 = "claude-code/claude-sonnet-5-6";
  const opus55 = { provider: "claude-code", id: "claude-opus-5-5" };
  const sonnet55 = { provider: "claude-code", id: "claude-sonnet-5-5" };

  const refused = () => fixtureBranch("sessions/print-refusal-opus");

  /** Drive the managed form to the launch and return the split-window argv. */
  async function launchedArgs(
    model: { provider: string; id: string },
    arrange: (main: FakeSession) => void,
    thinking?: string,
  ): Promise<string[]> {
    setTmuxEnv();
    const { h, main, chain } = await readyToLaunch();
    arrange(main);
    launch(main, { model, thinking });
    await flush();
    assert.equal(recordOf(h, chain).succession?.state, "launching");
    return main.execCalls[0]!.args;
  }

  const modelOf = (args: string[]) => args[args.indexOf("--model") + 1];

  test("a successor of an omp fallback starts on the 5.6 model with the supervisor's thinking level (stories 1, 3, 7)", async () => {
    const args = await launchedArgs(opus55, (main) => main.setBranch(refused()), "high");

    assert.equal(modelOf(args), OPUS_56);
    assert.equal(args[args.indexOf("--thinking") + 1], "high", "not the fallback's :medium suffix");
  });

  const cases: {
    name: string;
    branch: () => { type: string; [key: string]: unknown }[];
    current: { provider: string; id: string };
    expected: string;
  }[] = [
    {
      name: "the Sonnet pair returns to 5.6 (story 4)",
      branch: () => fixtureBranch("sessions/print-refusal-sonnet"),
      current: sonnet55,
      expected: SONNET_56,
    },
    {
      name: "a provider extension switch on Opus returns to 5.6 (story 3)",
      branch: () => fixtureBranch("sessions/rpc-visible-text-opus"),
      current: opus55,
      expected: OPUS_56,
    },
    {
      name: "a provider extension switch on Sonnet returns to 5.6 (story 3)",
      branch: () => fixtureBranch("sessions/rpc-visible-text-sonnet"),
      current: sonnet55,
      expected: SONNET_56,
    },
    {
      name: "a double refusal on Opus launches on 5.6 (story 6)",
      branch: () => fixtureBranch("sessions/print-double-refusal-opus"),
      current: opus55,
      expected: OPUS_56,
    },
    {
      name: "a double refusal on Sonnet launches on 5.6 (story 6)",
      branch: () => fixtureBranch("sessions/print-double-refusal-sonnet"),
      current: sonnet55,
      expected: SONNET_56,
    },
    {
      name: "an outage switch to 5.5 is kept (story 5)",
      branch: () => fixtureBranch("refusal-state/print-opus-529"),
      current: opus55,
      expected: OPUS_55,
    },
    {
      name: "a session with no fallback keeps its model (story 5)",
      branch: () => fixtureBranch("refusal-state/prof"),
      current: { provider: "claude-code", id: "claude-opus-5-6" },
      expected: OPUS_56,
    },
    {
      name: "another claude-code model the branch does not show yet is kept (story 5)",
      branch: refused,
      current: { provider: "claude-code", id: "claude-fable-5" },
      expected: "claude-code/claude-fable-5",
    },
    {
      name: "another provider's model the branch does not show yet is kept (story 5)",
      branch: refused,
      current: { provider: "deepseek", id: "flash" },
      expected: "deepseek/flash",
    },
    {
      name: "the same model id on another provider is kept (story 5)",
      branch: refused,
      current: { provider: "anthropic", id: "claude-opus-5-5" },
      expected: "anthropic/claude-opus-5-5",
    },
    {
      name: "a 5.5 model the user chose is kept after it refuses (story 5)",
      branch: () => [
        { type: "model_change", id: "a", parentId: null, model: OPUS_55, role: "default" },
        { type: "message", id: "b", parentId: "a", message: { role: "user" } },
        {
          type: "custom",
          id: "c",
          parentId: "b",
          customType: "provider_refusal",
          data: { stopType: "refusal", model: "claude-opus-5-5", provider: "claude-code" },
        },
      ],
      current: opus55,
      expected: OPUS_55,
    },
    {
      name: "a model chosen after the fallback is kept (story 5)",
      branch: () => [
        ...fixtureBranch("sessions/rpc-visible-text-opus"),
        { type: "model_change", id: "later", model: OPUS_55 },
      ],
      current: opus55,
      expected: OPUS_55,
    },
  ];
  for (const { name, branch, current, expected } of cases) {
    test(name, async () => {
      const args = await launchedArgs(current, (main) => main.setBranch(branch()));

      assert.equal(modelOf(args), expected);
    });
  }

  for (const { name, arrange, reason } of [
    {
      name: "a throwing getBranch",
      arrange: (main: FakeSession) => main.setBranchFailure({ throws: "branch unavailable" }),
      reason: "branch unavailable",
    },
    {
      name: "a getBranch error spanning lines",
      arrange: (main: FakeSession) => main.setBranchFailure({ throws: "branch unavailable\r\nretry later" }),
      reason: "branch unavailable retry later",
    },
    {
      name: "a non-array getBranch",
      arrange: (main: FakeSession) => main.setBranchFailure({ returns: { entries: [] } }),
      reason: "getBranch() returned a non-array",
    },
    {
      name: "a getBranch throwing a value with no string form",
      arrange: (main: FakeSession) => main.setBranchFailure({ throws: Object.create(null) }),
      reason: "the thrown value has no string form",
    },
    {
      name: "a branch with a malformed entry",
      arrange: (main: FakeSession) => main.setBranch([null as never]),
      reason: "Cannot read properties of null (reading 'type')",
    },
  ]) {
    test(`${name} launches on the current model with one diagnostic (story 8)`, async (t) => {
      const errors = t.mock.method(console, "error", () => {});
      const args = await launchedArgs(opus55, arrange);

      assert.equal(modelOf(args), OPUS_55);
      assert.deepEqual(
        errors.mock.calls.map((call) => call.arguments),
        [[
          `[omp-automative-subagents] succession launch could not read the session branch (${reason}); launching on the current model`,
        ]],
      );
    });
  }
});
