/**
 * S2-04: the plain succession chain across two terms (Spec #74 stories 1, 6, 7,
 * 8, 11, 12, 13, 14).
 *
 * Seam (user-confirmed): the `tests/omp/harness.ts` fake host with the real
 * extension opted in through `createHarness({ successionPlain: true })`, the
 * repository's own `agents/succession-scribe.md` installed in the harness
 * agents directory, and a Checkpoint-form brief built from the exported
 * `CHECKPOINT_BRIEF_SECTIONS`. `$TMUX`, `$TMUX_PANE`, every `OMP_*` variable,
 * `process.argv` and `console.error` are process-wide, so each case saves and
 * restores them. The term-1 pane is killed while `$TMUX_PANE` still names it;
 * the successor's own pane is a new one.
 */
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import {
  findChainForSession,
  mutateSuccessionRecord,
  readSuccessionRecord,
  SUCCESSION_CLAIM_TIMEOUT_MS,
  type SuccessionRecord,
} from "../../src/core/succession.ts";
import { successionScribePath } from "../../src/omp/hooks/succession-watch.ts";
import { CHECKPOINT_BRIEF_SECTIONS, briefPath } from "../../src/omp/succession-brief.ts";
import type { ToolResult } from "../../src/omp/host.ts";
import { createHarness, sectionMarkdown, type ExecCall, type FakeSession, type Harness } from "./harness.ts";

const SCRIBE_AGENT = "succession-scribe";
const PANE = "%7";
const NEXT_PANE = "%8";
const THRESHOLD_TOKENS = 500_000;

/** The repository's real scribe definition, the honest fixture for a plain brief. */
const REPO_SCRIBE = resolve(import.meta.dirname, "../../agents/succession-scribe.md");

const harnesses: Harness[] = [];
const savedEnv = new Map<string, string | undefined>();
let savedArgv: string[] = [];
let savedConsoleError: typeof console.error;

function clearForwardedEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (key === "TMUX" || key === "TMUX_PANE" || key.startsWith("OMP_")) delete process.env[key];
  }
}

beforeEach(() => {
  savedEnv.clear();
  for (const key of Object.keys(process.env)) {
    if (key === "TMUX" || key === "TMUX_PANE" || key.startsWith("OMP_")) savedEnv.set(key, process.env[key]);
  }
  savedArgv = process.argv;
  savedConsoleError = console.error;
  clearForwardedEnv();
});

afterEach(() => {
  clearForwardedEnv();
  for (const [key, value] of savedEnv) {
    if (value !== undefined) process.env[key] = value;
  }
  process.argv = savedArgv;
  console.error = savedConsoleError;
  for (const h of harnesses.splice(0)) h.dispose();
});

function text(result: ToolResult): string {
  return result.content.map((entry) => entry.text).join("\n");
}

function details(result: ToolResult): Record<string, any> {
  return (result.details ?? {}) as Record<string, any>;
}

function followUps(session: FakeSession) {
  return session.sent.filter(
    (message) => message.options?.deliverAs === "followUp" && message.options?.triggerTurn === true,
  );
}

function flush(): Promise<void> {
  return new Promise((done) => setImmediate(done));
}

function setTmuxEnv(pane: string): void {
  process.env.TMUX = "/tmp/tmux-1000/default,4242,0";
  process.env.TMUX_PANE = pane;
}

function setContext(session: FakeSession): void {
  session.setContextUsage({ tokens: THRESHOLD_TOKENS, contextWindow: 1_000_000, percent: 50 });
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

/** A main session that supervises no registry, opted in through the harness. */
async function plainHarness(): Promise<{ h: Harness; main: FakeSession }> {
  const h = await createHarness({ successionPlain: true });
  harnesses.push(h);
  mkdirSync(h.agentsDir, { recursive: true });
  copyFileSync(REPO_SCRIBE, successionScribePath(h.agentsDir));
  const main = await h.addSession({ id: "main", kind: "main" });
  return { h, main };
}

/** Arm at the threshold, reach the quiet point and enter briefing. */
async function armToBriefing(h: Harness, session: FakeSession): Promise<string> {
  setContext(session);
  await session.fire("turn_end", {});
  session.tick();
  const chain = chainOf(h, session);
  const armed = recordOf(h, chain).succession;
  assert.equal(armed?.state, "armed");
  assert.equal(armed?.form, "plain", "a zero-registry opt-in attempt is plain");
  await session.fire("agent_end", {});
  session.tick();
  assert.equal(recordOf(h, chain).succession?.state, "briefing");
  session.tick();
  return chain;
}

/**
 * Assert the plain scribe task call, bind the scribe session and write the
 * eleven Checkpoint sections at the attempt's term.
 */
async function prepareLaunch(
  h: Harness,
  session: FakeSession,
  chain: string,
  term: number,
  scribeId: string,
): Promise<FakeSession> {
  const briefing = followUps(session)
    .map((message) => message.message.content)
    .find((content) => content.includes('"agent":"succession-scribe"'));
  assert.ok(briefing, "the briefing follow-up issues the scribe task call");
  assert.ok(briefing.includes("Brief form: checkpoint"), briefing);
  assert.ok(briefing.includes(`Brief path: ${briefPath(h.coordinationDir, chain, term)}`), briefing);
  assert.ok(briefing.includes(`Supervisor session file: ${session.sessionFile}`), briefing);
  assert.equal(briefing.includes("Snapshot directory:"), false, "a plain task names no snapshots");

  assert.equal(await session.fire("before_subagent_spawn", { agent: SCRIBE_AGENT }), undefined);
  const scribe = await h.addSession({ id: scribeId, kind: "sub", parent: session, agentName: SCRIBE_AGENT });
  assert.equal(recordOf(h, chain).succession?.scribe?.sessionFile, scribe.sessionFile, "the scribe binds");
  writeFileSync(briefPath(h.coordinationDir, chain, term), sectionMarkdown(CHECKPOINT_BRIEF_SECTIONS));
  return scribe;
}

/** The next poll tick passes the brief check and runs `tmux split-window`. */
async function launchAt(
  h: Harness,
  session: FakeSession,
  chain: string,
  pane: string,
  newPane: string,
  model: { provider: string; id: string } = { provider: "deepseek", id: "flash" },
): Promise<ExecCall> {
  setTmuxEnv(pane);
  session.setCurrentModel(model);
  session.queueExecResult({ stdout: `${newPane}\n`, stderr: "", code: 0, killed: false });
  session.tick();
  await flush();
  const attempt = recordOf(h, chain).succession;
  assert.equal(attempt?.state, "launching");
  assert.equal(attempt?.pane, newPane, "the split-window pane id is recorded");
  const call = session.execCalls.filter((entry) => entry.args[0] === "split-window").at(-1);
  assert.ok(call, "the launch ran tmux split-window");
  return call;
}

/**
 * The token of the claim command in a prompt, read the way a successor's bash
 * tool call reads it: the value after `--token`, up to the closing backtick.
 * The older JSON text binds the whole object to the positional `<token>`, and
 * `parseToken` refuses that chain prefix.
 */
function claimTokenOf(prompt: string): string {
  const match = /`subagent_claim_succession --token ([^`]+)`/.exec(prompt);
  assert.ok(match, "the plain prompt carries a claim command a bash tool call can parse");
  return match[1]!;
}

function tokenOf(call: ExecCall): string {
  const prompt = call.args.at(-1);
  assert.ok(prompt, "the launch prompt is the last argv element");
  return claimTokenOf(prompt);
}

async function claimAs(h: Harness, id: string, token: string): Promise<FakeSession> {
  const claimant = await h.addSession({ id, kind: "main" });
  const claimed = await claimant.callTool("subagent_claim_succession", { token });
  assert.ok(!claimed.isError, text(claimed));
  return claimant;
}

describe("the plain armed freeze (Spec #74 Testing Decisions)", () => {
  test("a plain session's task is refused while armed, naming the chain and armed", async () => {
    const { h, main } = await plainHarness();
    setContext(main);
    await main.fire("turn_end", {});
    main.tick();
    const chain = chainOf(h, main);
    assert.equal(recordOf(h, chain).succession?.state, "armed");

    const blocked = await main.fire("tool_call", {
      toolName: "task",
      toolCallId: "tc-plain-armed-task",
      input: { agent: "mp-worker", task: "slice" },
    });
    assert.equal(blocked?.block, true, "a plain session's task is refused while armed");
    assert.ok(blocked.reason.includes(chain), blocked.reason);
    assert.match(blocked.reason, /armed/);
  });
});

describe("the plain claim and the old pane (story 12)", () => {
  test("a plain claim closes the attempt at once and the old pane dies exactly once", async () => {
    const { h, main } = await plainHarness();
    const chain = await armToBriefing(h, main);
    await prepareLaunch(h, main, chain, 1, "main.Scribe");
    const call = await launchAt(h, main, chain, PANE, "%9");
    const successor = await claimAs(h, "main-b", tokenOf(call));

    const record = recordOf(h, chain);
    assert.equal(record.succession?.state, "closed");
    assert.deepEqual(record.succession?.owed, [], "a plain attempt froze no handover");
    assert.equal(record.current.term, 2);
    assert.equal(record.current.sessionId, successor.sessionId);

    main.tick();
    const kills = main.execCalls.filter((entry) => entry.args[0] === "kill-pane");
    assert.equal(kills.length, 1, "the old session kills its own pane once");
    assert.deepEqual(kills[0]!.args, ["kill-pane", "-t", PANE]);
    main.tick();
    assert.equal(
      main.execCalls.filter((entry) => entry.args[0] === "kill-pane").length,
      1,
      "a later tick never kills the pane twice",
    );
  });

  test("a plain claim past SUCCESSION_CLAIM_TIMEOUT_MS is refused", async () => {
    const { h, main } = await plainHarness();
    const chain = await armToBriefing(h, main);
    await prepareLaunch(h, main, chain, 1, "main.Scribe");
    const call = await launchAt(h, main, chain, PANE, "%9");
    const token = tokenOf(call);

    // D9: the deadline runs from the launch's `launchedAt`; backdate it instead
    // of sleeping so the refusal is deterministic.
    mutateSuccessionRecord<void>(h.coordinationDir, chain, (record) => {
      assert.ok(record.succession);
      return {
        result: undefined,
        record: {
          ...record,
          succession: { ...record.succession, launchedAt: Date.now() - SUCCESSION_CLAIM_TIMEOUT_MS },
        },
      };
    });
    const before = recordOf(h, chain);

    const claimant = await h.addSession({ id: "main-b", kind: "main" });
    const refused = await claimant.callTool("subagent_claim_succession", { token });
    assert.equal(refused.isError, true, text(refused));
    assert.equal(details(refused).code, "conflict", text(refused));
    assert.deepEqual(recordOf(h, chain), before, "the late claim moves no authority");
    assert.equal(recordOf(h, chain).current.term, 1, "the old session keeps the Stage");
  });
});

describe("the plain chain across two terms (stories 1, 7, 8, 11, 12, 13, 14)", () => {
  test("arms, briefs, launches, claims, re-arms and reaches term 3", async () => {
    const { h, main } = await plainHarness();

    // Term 1: arm at the default threshold, quiet point, briefing, scribe bind.
    const chain = await armToBriefing(h, main);
    await prepareLaunch(h, main, chain, 1, "main.Scribe");
    const firstCall = await launchAt(h, main, chain, PANE, "%9");
    const firstPrompt = firstCall.args.at(-1)!;
    assert.ok(firstPrompt.includes('"Next Stage"'), firstPrompt);
    assert.equal(/supervisor|implementation/i.test(firstPrompt), false, firstPrompt);

    const successor = await claimAs(h, "main-b", tokenOf(firstCall));
    const claimed = recordOf(h, chain);
    assert.equal(claimed.succession?.state, "closed");
    assert.deepEqual(claimed.succession?.owed, []);
    assert.equal(claimed.current.term, 2);
    assert.equal(claimed.current.sessionId, successor.sessionId);

    // The superseded session must stay silent for the rest of the run, so the
    // capture starts before its first post-claim tick. `afterEach` restores it
    // if an assertion below throws.
    const logged: string[] = [];
    console.error = (...args: unknown[]) => {
      logged.push(args.map((arg) => String(arg)).join(" "));
    };

    // The term-1 pane dies while `$TMUX_PANE` still names it, once; the
    // durable marker suppresses a later tick on the same attempt.
    main.tick();
    const firstKills = main.execCalls.filter((entry) => entry.args[0] === "kill-pane");
    assert.equal(firstKills.length, 1);
    assert.deepEqual(firstKills[0]!.args, ["kill-pane", "-t", PANE]);
    main.tick();
    assert.equal(
      main.execCalls.filter((entry) => entry.args[0] === "kill-pane").length,
      1,
      "a later tick never kills the pane twice",
    );

    // The successor has its own pane. It inherits the opt-in in production
    // through the forwarded `OMP_*` variables; the harness option covers it here.
    setTmuxEnv(NEXT_PANE);

    // Term 2: the successor arms again on the same chain at its own threshold.
    setContext(successor);
    await successor.fire("turn_end", {});
    successor.tick();
    const second = recordOf(h, chain).succession;
    assert.equal(second?.state, "armed");
    assert.equal(second?.fromTerm, 2, "the successor succeeds the term it claimed");
    assert.equal(second?.form, "plain");

    // While the successor's attempt is in progress, the superseded term-1
    // session ticks and fires turn_end over the threshold: it writes no attempt
    // and runs no pane kill for the successor's attempt.
    const armedRevision = recordOf(h, chain).revision;
    setContext(main);
    await main.fire("turn_end", {});
    main.tick();
    const afterSuperseded = recordOf(h, chain);
    assert.equal(afterSuperseded.revision, armedRevision, "the superseded session writes nothing during term 2");
    assert.equal(afterSuperseded.succession?.state, "armed", "the successor's attempt is untouched");
    assert.equal(afterSuperseded.succession?.fromTerm, 2);
    assert.equal(afterSuperseded.current.sessionId, successor.sessionId);
    assert.equal(
      main.execCalls.filter((entry) => entry.args[0] === "kill-pane").length,
      1,
      "no pane kill for the successor's in-progress attempt",
    );

    await successor.fire("agent_end", {});
    successor.tick();
    assert.equal(recordOf(h, chain).succession?.state, "briefing");
    successor.tick();
    await prepareLaunch(h, successor, chain, 2, "main-b.Scribe");
    const secondCall = await launchAt(h, successor, chain, NEXT_PANE, "%10");
    assert.deepEqual(secondCall.args.slice(0, 3), ["split-window", "-t", NEXT_PANE]);

    const final = await claimAs(h, "main-c", tokenOf(secondCall));
    const closed = recordOf(h, chain);
    assert.equal(closed.succession?.state, "closed");
    assert.equal(closed.current.term, 3);
    assert.equal(closed.current.sessionId, final.sessionId);

    // Story 14: after the third term is claimed, the still-superseded term-1
    // session fires turn_end and `/succession`: it arms no attempt, writes
    // nothing and logs no stale-index error, and the command names the
    // supersession.
    const settled = closed.revision;
    setContext(main);
    await main.fire("turn_end", {});
    await main.runCommand("succession");

    console.error = savedConsoleError;
    assert.deepEqual(logged, [], "no console.error across the rest of the run");
    assert.equal(recordOf(h, chain).revision, settled, "the superseded session writes nothing");
    const finalRecord = recordOf(h, chain);
    assert.equal(finalRecord.succession?.state, "closed", "no attempt is armed again");
    assert.equal(finalRecord.current.term, 3, "the chain stays at the claimed term");
    assert.equal(main.notifies.filter((notice) => notice.type === "error").length, 0);
    const notice = main.notifies.at(-1);
    assert.equal(notice?.type, "warning");
    assert.match(notice?.message ?? "", /superseded/i);
    assert.ok(notice?.message.includes(chain), `the notice names the chain: ${notice?.message}`);
    const kills = main.execCalls.filter((entry) => entry.args[0] === "kill-pane");
    assert.equal(kills.length, 1, "the pane kill stays at one exec");
  });
});

describe("the plain successor's launch model after a refusal fallback", () => {
  for (const { fixture, current, expected } of [
    { fixture: "sessions/print-refusal-opus", current: "claude-opus-5-5", expected: "claude-code/claude-opus-5-6" },
    { fixture: "sessions/rpc-visible-text-sonnet", current: "claude-sonnet-5-5", expected: "claude-code/claude-sonnet-5-6" },
    { fixture: "refusal-state/print-opus-529", current: "claude-opus-5-5", expected: "claude-code/claude-opus-5-5" },
  ]) {
    test(`${fixture} on ${current} launches ${expected} (stories 1, 2, 5)`, async () => {
      const { h, main } = await plainHarness();
      const chain = await armToBriefing(h, main);
      await prepareLaunch(h, main, chain, 1, "main.Scribe");
      const url = new URL(`../fixtures/${fixture}.jsonl`, import.meta.url);
      main.setBranch(readFileSync(url, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { type: string }));
      const call = await launchAt(h, main, chain, PANE, "%9", { provider: "claude-code", id: current });

      assert.equal(call.args[call.args.indexOf("--model") + 1], expected);
    });
  }
});
