/**
 * E1 (#34): only allowlisted owner agents take the automatic context-threshold
 * handover. Seam: the `tests/omp/harness.ts` fake host. The owner session's
 * `fire("turn_end")` observes the owner half; the supervisor's `tick()`
 * observes the poll's automatic commit. Registry preconditions are built
 * through `src/core`, never through sibling actions, and the manual
 * `subagent_handover` commit is exercised only to prove it stays unchanged.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, test } from "node:test";

import { getSubagentActivityFile } from "../../src/core/activity.ts";
import {
  beginHandover,
  coordinationPaths,
  establishImplementation,
  ownerFromInput,
  readImplementation,
  recordReadyAck,
  type ImplementationState,
} from "../../src/core/coordination.ts";
import { launchPath } from "../../src/omp/actions/commit.ts";
import { isTicketOwnerAgent, TICKET_OWNER_AGENTS } from "../../src/omp/ticket-owner-brief.ts";
import extension, {
  automaticHandoverAgentsFromEnv,
  DEFAULT_AUTOMATIC_HANDOVER_AGENTS,
  handoverThresholdTokensFromEnv,
} from "../../src/omp/extension.ts";
import type {
  ContextUsage,
  ExtensionAPI,
  ExtensionContext,
  ExtensionEventName,
  ExtensionEvents,
  ToolResult,
} from "../../src/omp/host.ts";
import {
  createHarness,
  type FakeSession,
  type Harness,
  type HarnessOptions,
  type SentMessage,
} from "./harness.ts";

const IMPL = "impl-1";
const WINDOW = 200_000;
const REQUEST = "subagent_handover_request";
const NOTICE = "subagent_handover";
const NOW = 1_700_000_000_000;

/** The six headings Spec #108 fixes, in order; pinned literal, not the production export. */
const TICKET_BRIEF_HEADINGS = [
  "Done",
  "In progress",
  "Failed attempts and why",
  "Decisions",
  "Open review findings",
  "Next step",
] as const;
const TICKET_BRIEF = TICKET_BRIEF_HEADINGS.map((section) => `## ${section}\n\nNone.`).join("\n\n");

const harnesses: Harness[] = [];

afterEach(() => {
  for (const h of harnesses.splice(0)) h.dispose();
});

interface Fixture {
  h: Harness;
  supervisor: FakeSession;
  owner: FakeSession;
}

async function start(agentName: string, options?: HarnessOptions): Promise<Fixture> {
  const h = await createHarness(options);
  harnesses.push(h);
  const supervisor = await h.addSession({ id: "Main", kind: "main" });
  const owner = await h.addSession({ id: "Orch", kind: "sub", parent: supervisor, agentName });
  establishImplementation({
    coordinationDir: h.coordinationDir,
    implementationId: IMPL,
    supervisorSessionId: supervisor.sessionId,
    supervisorSessionFile: supervisor.sessionFile,
    owner: ownerFromInput(leaseInput(owner, agentName, 1), NOW),
  });
  return { h, supervisor, owner };
}

/** Invariant 2 owner identity: runtimeId and surface are the omp agent id. */
function leaseInput(session: FakeSession, agent: string | null, generation: number) {
  return {
    generation,
    name: session.agentName,
    agent,
    runtimeId: session.agentId,
    surface: session.agentId,
    sessionFile: session.sessionFile,
    sessionId: session.sessionId,
    // The P2 path (invariant 7): the owner's own recorder writes it.
    activityFile: getSubagentActivityFile(dirname(session.sessionFile), session.agentId),
    contextStateFile: null,
    task: "brief",
    loadout: null,
    ownerIdentity: { agentId: session.agentId, sessionFile: session.sessionFile, runtimeId: `rt-${session.agentId}` },
  };
}

function usage(tokens: number | null): ContextUsage {
  return { tokens, contextWindow: WINDOW, percent: tokens == null ? null : (tokens / WINDOW) * 100 };
}

async function turnAt(session: FakeSession, value: ContextUsage): Promise<void> {
  session.setContextUsage(value);
  await session.fire("turn_end", {});
}

function current(h: Harness): ImplementationState {
  const state = readImplementation(h.coordinationDir, IMPL);
  assert.ok(state);
  return state;
}

function text(result: ToolResult): string {
  return result.content.map((part) => part.text).join("\n");
}

const requests = (session: FakeSession) => session.sent.filter((entry) => entry.message.customType === REQUEST);
const commitNotices = (session: FakeSession) =>
  session.sent.filter(
    (entry) =>
      entry.message.customType === NOTICE &&
      /committed after the checkpoint acknowledgement/i.test(String(entry.message.content)),
  );
function launchExists(h: Harness): boolean {
  try {
    readFileSync(launchPath(h.coordinationDir, IMPL), "utf8");
    return true;
  } catch {
    return false;
  }
}

function acknowledge(h: Harness, state: ImplementationState): void {
  recordReadyAck({
    coordinationDir: h.coordinationDir,
    implementationId: IMPL,
    generation: state.handover!.fromGeneration,
    handoverId: state.handover!.id,
    checkpoint: "# Checkpoint\n\n- stage: test",
  });
}

/** Raw on-disk rewrite, simulating a tampered or partially restored registry. */
function tamper(h: Harness, mutate: (raw: ImplementationState) => void): void {
  const path = coordinationPaths(h.coordinationDir, IMPL).statePath;
  const raw = JSON.parse(readFileSync(path, "utf8")) as ImplementationState;
  mutate(raw);
  writeFileSync(path, JSON.stringify(raw, null, 2), "utf8");
}

interface ProductionRun {
  state: ImplementationState;
  sent: SentMessage[];
}

/**
 * Drive the production default export with a fake `pi` and an isolated HOME, so
 * its default coordination dir is a temp dir. This is the only place the
 * environment setting is read; a broken default export turns these tests red.
 */
async function productionTurn(
  agentName: string,
  env: string | undefined,
  tokens: number,
  thresholdEnv?: string,
): Promise<ProductionRun> {
  const root = mkdtempSync(join(tmpdir(), "omp-production-entry-"));
  const sessionDir = join(root, "Main");
  mkdirSync(sessionDir, { recursive: true });
  const supervisorSessionFile = join(sessionDir, "Main.jsonl");
  const sessionFile = join(sessionDir, "Orch.jsonl");
  writeFileSync(supervisorSessionFile, "");
  writeFileSync(sessionFile, "");
  const coordinationDir = join(root, ".omp", "agent", "coordination");
  establishImplementation({
    coordinationDir,
    implementationId: "impl-prod",
    supervisorSessionId: "Main",
    supervisorSessionFile,
    owner: ownerFromInput(
      {
        generation: 1,
        name: "Orch",
        agent: agentName,
        runtimeId: "Orch",
        surface: "Orch",
        sessionFile,
        sessionId: "Orch",
        activityFile: getSubagentActivityFile(sessionDir, "Orch"),
        contextStateFile: null,
        task: "brief",
        loadout: null,
        ownerIdentity: { agentId: "Orch", sessionFile, runtimeId: "rt-Orch" },
      },
      NOW,
    ),
  });

  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const sent: SentMessage[] = [];
  const ctx: ExtensionContext = {
    cwd: root,
    agent: { kind: "sub", id: "Orch", name: agentName, depth: 1 },
    sessionManager: { getSessionId: () => "Orch", getSessionFile: () => sessionFile, getBranch: () => [] },
    models: { current: () => undefined },
    ui: { notify() {} },
    getContextUsage: () => usage(tokens),
    abort() {},
    isIdle: () => false,
    setInterval: () => 0,
    clearTimer: () => {},
  };
  const pi: ExtensionAPI = {
    registerTool() {},
    async exec() {
      return { stdout: "", stderr: "", code: 0, killed: false };
    },
    registerCommand() {},
    getThinkingLevel: () => undefined,
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler as (event: unknown, ctx: ExtensionContext) => unknown);
      handlers.set(event, list);
    },
    events: {
      on: () => undefined,
      emit: () => {},
    },
    sendMessage(message, options) {
      sent.push({ message, options });
    },
  };

  const previousHome = process.env.HOME;
  const previousEnv = process.env.OMP_AUTOMATIC_HANDOVER_AGENTS;
  const previousThreshold = process.env.OMP_HANDOVER_THRESHOLD_TOKENS;
  try {
    process.env.HOME = root;
    if (env === undefined) delete process.env.OMP_AUTOMATIC_HANDOVER_AGENTS;
    else process.env.OMP_AUTOMATIC_HANDOVER_AGENTS = env;
    if (thresholdEnv === undefined) delete process.env.OMP_HANDOVER_THRESHOLD_TOKENS;
    else process.env.OMP_HANDOVER_THRESHOLD_TOKENS = thresholdEnv;
    extension(pi);
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousEnv === undefined) delete process.env.OMP_AUTOMATIC_HANDOVER_AGENTS;
    else process.env.OMP_AUTOMATIC_HANDOVER_AGENTS = previousEnv;
    if (previousThreshold === undefined) delete process.env.OMP_HANDOVER_THRESHOLD_TOKENS;
    else process.env.OMP_HANDOVER_THRESHOLD_TOKENS = previousThreshold;
  }

  async function fire<K extends ExtensionEventName>(event: K, payload: ExtensionEvents[K]): Promise<void> {
    for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
  }
  await fire("session_start", {});
  await fire("turn_end", {});

  const state = readImplementation(coordinationDir, "impl-prod");
  assert.ok(state);
  rmSync(root, { recursive: true, force: true });
  return { state, sent };
}

describe("automatic handover allowlist", () => {
  test("default allowlist: an mp-orchestrator owner at 127,000 tokens prepares and the poll commits", async () => {
    const { h, supervisor, owner } = await start("mp-orchestrator");

    await turnAt(owner, usage(126_999));
    assert.equal(current(h).handover, null, "below the threshold nothing is prepared");

    await turnAt(owner, usage(127_000));
    const prepared = current(h);
    assert.equal(prepared.handover?.phase, "prepared");
    assert.equal(prepared.owner?.agent, "mp-orchestrator");
    assert.equal(requests(owner).length, 1, "the owner self-steers one checkpoint request");

    acknowledge(h, prepared);
    await owner.fire("agent_end", {});
    supervisor.tick();

    const committed = current(h);
    assert.equal(committed.handover?.phase, "committed");
    assert.equal(committed.owner?.generation, 2);
    assert.equal(commitNotices(supervisor).length, 1);
  });

  for (const agent of TICKET_OWNER_AGENTS) {
    test(`Story 1: a managed ${agent} owner hands over automatically at 127,000 tokens`, async () => {
      const { h, supervisor, owner } = await start(agent);

      await turnAt(owner, usage(126_999));
      assert.equal(current(h).handover, null, "below the threshold nothing is prepared");

      await turnAt(owner, usage(127_000));
      const prepared = current(h);
      assert.equal(prepared.handover?.phase, "prepared");
      assert.equal(prepared.owner?.agent, agent);
      assert.equal(requests(owner).length, 1, "the owner self-steers one checkpoint request");

      const ready = await owner.callTool("subagent_ready", {
        handover_id: prepared.handover!.id,
        generation: prepared.owner!.generation,
        checkpoint: TICKET_BRIEF,
      });
      assert.ok(!ready.isError, text(ready));
      assert.equal(ready.details?.status, "acknowledged", text(ready));

      await owner.fire("agent_end", {});
      supervisor.tick();

      const committed = current(h);
      assert.equal(committed.handover?.phase, "committed");
      assert.equal(committed.owner?.generation, 2);
      const notices = commitNotices(supervisor);
      assert.equal(notices.length, 1);

      const details = notices[0]!.message.details as { taskCall?: { task?: string } };
      const token = /subagent_adopt \{"token":"([^"]+)"\}/.exec(details.taskCall?.task ?? "")?.[1];
      assert.ok(token, `the commit notice embeds a launch token: ${JSON.stringify(notices[0]!.message)}`);
      assert.equal(await supervisor.fire("before_subagent_spawn", { agent }), undefined);
      const fresh = await h.addSession({ id: "Fresh", kind: "sub", parent: supervisor, agentName: agent });
      const adopted = await fresh.callTool("subagent_adopt", { token });
      assert.ok(!adopted.isError, text(adopted));
      assert.equal(adopted.details?.status, "adopted", text(adopted));

      const afterAdopt = current(h);
      assert.equal(afterAdopt.owner?.generation, 2);
      const checkpointPath = afterAdopt.handover?.checkpointPath;
      assert.ok(checkpointPath, "the handover names its checkpoint path");
      assert.ok(text(adopted).includes(checkpointPath), `the fresh owner receives the checkpoint path: ${text(adopted)}`);
      assert.equal(readFileSync(checkpointPath, "utf8"), `${TICKET_BRIEF}\n`);
    });
  }

  test("an owner absent from the allowlist never prepares an automatic handover at a large reading", async () => {
    const { h, owner } = await start("mp-other");

    await turnAt(owner, usage(190_000));
    const state = current(h);
    assert.equal(state.handover, null, "a non-allowlisted owner is never fenced automatically");
    assert.equal(state.contextHandover, null, "no automatic intent is recorded");
    assert.equal(state.owner?.status, "active");
    assert.equal(requests(owner).length, 0);
  });

  test("an allowlist that names an owner lets it take the automatic path", async () => {
    const { h, owner } = await start("mp-other", { automaticHandoverAgents: ["mp-other"] });

    await turnAt(owner, usage(190_000));
    const state = current(h);
    assert.equal(state.handover?.phase, "prepared", "the allowlist alone decides");
    assert.equal(state.contextHandover?.handoverId, state.handover?.id);
    assert.equal(state.owner?.agent, "mp-other");
    assert.equal(requests(owner).length, 1);
  });

  test("the poll commits a prepared automatic intent for an allowlisted owner", async () => {
    const { h, supervisor, owner } = await start("mp-other", { automaticHandoverAgents: ["mp-other"] });

    // A prepared intent whose durable owner lease agent is allowlisted; the
    // poll's one predicate accepts it and commits after quiescence.
    const prepared = beginHandover({
      coordinationDir: h.coordinationDir,
      implementationId: IMPL,
      supervisorSessionId: supervisor.sessionId,
      isSubagentProcess: false,
      expectedOwner: { generation: 1, sessionFile: owner.sessionFile, runtimeId: owner.agentId },
      contextTrigger: { tokens: 131_000, contextWindow: WINDOW, observedAt: NOW, sessionId: owner.sessionId },
    });
    assert.equal(prepared.handover?.phase, "prepared");
    assert.equal(prepared.contextHandover?.handoverId, prepared.handover?.id);

    acknowledge(h, prepared);
    await owner.fire("agent_end", {});
    supervisor.tick();
    supervisor.tick();

    const state = current(h);
    assert.equal(state.handover?.phase, "committed", "the poll commits for an allowlisted owner");
    assert.equal(state.owner?.generation, 2);
    assert.equal(launchExists(h), true);
    assert.equal(commitNotices(supervisor).length, 1);
  });

  test("Story 1: with the default list the poll commits a prepared automatic intent for a ticket owner and never for an owner outside the list", async () => {
    const pollAutomaticIntent = async (agent: string) => {
      const { h, supervisor, owner } = await start(agent);
      const prepared = beginHandover({
        coordinationDir: h.coordinationDir,
        implementationId: IMPL,
        supervisorSessionId: supervisor.sessionId,
        isSubagentProcess: false,
        expectedOwner: { generation: 1, sessionFile: owner.sessionFile, runtimeId: owner.agentId },
        contextTrigger: { tokens: 131_000, contextWindow: WINDOW, observedAt: NOW, sessionId: owner.sessionId },
      });
      assert.equal(prepared.handover?.phase, "prepared");
      assert.equal(prepared.contextHandover?.handoverId, prepared.handover?.id);

      acknowledge(h, prepared);
      await owner.fire("agent_end", {});
      supervisor.tick();
      supervisor.tick();
      return { h, state: current(h), notices: commitNotices(supervisor) };
    };

    for (const agent of TICKET_OWNER_AGENTS) {
      const { h, state, notices } = await pollAutomaticIntent(agent);
      assert.equal(state.handover?.phase, "committed", `${agent} is allowlisted by the default list`);
      assert.equal(state.owner?.generation, 2);
      assert.equal(launchExists(h), true);
      assert.equal(notices.length, 1);
    }

    const { h, state, notices } = await pollAutomaticIntent("mp-other");
    assert.equal(state.handover?.phase, "prepared", "the poll refuses an owner outside the default list");
    assert.equal(state.owner?.generation, 1);
    assert.equal(launchExists(h), false);
    assert.equal(notices.length, 0);
  });

  test("an allowlist without mp-orchestrator stops an mp-orchestrator owner triggering", async () => {
    const { h, owner } = await start("mp-orchestrator", { automaticHandoverAgents: ["mp-worker"] });

    await turnAt(owner, usage(190_000));
    const state = current(h);
    assert.equal(state.handover, null, "an owner removed from the allowlist no longer triggers");
    assert.equal(state.contextHandover, null);
    assert.equal(requests(owner).length, 0);
  });

  test("a lease without an owner agent fails closed", async () => {
    const { h, owner } = await start("mp-orchestrator");
    tamper(h, (raw) => {
      raw.owner!.agent = null;
    });

    await turnAt(owner, usage(190_000));
    const state = current(h);
    assert.equal(state.handover, null, "an unknown owner agent is not allowlisted");
    assert.equal(state.contextHandover, null);
    assert.equal(requests(owner).length, 0);
  });

  test("the harness never inherits the ambient environment; createExtension defaults to the constant", async () => {
    const previous = process.env.OMP_AUTOMATIC_HANDOVER_AGENTS;
    process.env.OMP_AUTOMATIC_HANDOVER_AGENTS = "mp-worker";
    try {
      const { h, owner } = await start("mp-orchestrator");
      await turnAt(owner, usage(127_000));
      const state = current(h);
      assert.equal(state.handover?.phase, "prepared", "createExtension without the option uses the default allowlist");
      assert.equal(requests(owner).length, 1);
    } finally {
      if (previous === undefined) delete process.env.OMP_AUTOMATIC_HANDOVER_AGENTS;
      else process.env.OMP_AUTOMATIC_HANDOVER_AGENTS = previous;
    }
  });
});

describe("automatic handover production entry", () => {
  test("the default export reads OMP_AUTOMATIC_HANDOVER_AGENTS and honors it", async () => {
    const { state, sent } = await productionTurn("mp-orchestrator", "mp-worker", 190_000);
    assert.equal(state.handover, null, "the production entry applied the environment allowlist");
    assert.equal(state.contextHandover, null);
    assert.equal(sent.filter((entry) => entry.message.customType === REQUEST).length, 0);
  });

  test("the production entry accepts any owner the environment allowlists", async () => {
    const { state, sent } = await productionTurn("mp-other", "mp-other", 190_000);
    assert.equal(state.handover?.phase, "prepared", "the environment allowlist alone decides");
    assert.equal(state.contextHandover?.handoverId, state.handover?.id);
    assert.equal(sent.filter((entry) => entry.message.customType === REQUEST).length, 1);
  });
});

describe("automatic handover allowlist setting", () => {
  test("an unset environment keeps the default allowlist", () => {
    assert.deepEqual([...DEFAULT_AUTOMATIC_HANDOVER_AGENTS], [
      "mp-orchestrator",
      "mp-ticket-opus",
      "mp-ticket-sonnet",
    ]);
    assert.deepEqual([...automaticHandoverAgentsFromEnv({})], [
      "mp-orchestrator",
      "mp-ticket-opus",
      "mp-ticket-sonnet",
    ]);
  });

  test("the environment list is comma-separated, trimmed, and drops empty entries", () => {
    assert.deepEqual(
      [...automaticHandoverAgentsFromEnv({ OMP_AUTOMATIC_HANDOVER_AGENTS: "mp-orchestrator, mp-foo" })],
      ["mp-orchestrator", "mp-foo"],
    );
    assert.deepEqual(
      [...automaticHandoverAgentsFromEnv({ OMP_AUTOMATIC_HANDOVER_AGENTS: "  mp-foo ,, mp-orchestrator " })],
      ["mp-foo", "mp-orchestrator"],
    );
  });

  test("an empty environment setting disables automatic handover for every agent", () => {
    assert.deepEqual([...automaticHandoverAgentsFromEnv({ OMP_AUTOMATIC_HANDOVER_AGENTS: "" })], []);
    assert.deepEqual([...automaticHandoverAgentsFromEnv({ OMP_AUTOMATIC_HANDOVER_AGENTS: " , " })], []);
  });
});

describe("ticket-owner agent names", () => {
  test("Story 1: only mp-ticket-opus and mp-ticket-sonnet are ticket owners", () => {
    assert.deepEqual([...TICKET_OWNER_AGENTS], ["mp-ticket-opus", "mp-ticket-sonnet"]);
    for (const agent of ["mp-ticket-opus", "mp-ticket-sonnet"]) {
      assert.equal(isTicketOwnerAgent(agent), true, agent);
    }
    for (const agent of ["mp-orchestrator", null, undefined, ""]) {
      assert.equal(isTicketOwnerAgent(agent), false, String(agent));
    }
  });
});

describe("automatic handover threshold setting", () => {
  test("unset, empty, or invalid values keep 127,000; a positive integer overrides it", () => {
    assert.equal(handoverThresholdTokensFromEnv({}), 127_000);
    for (const bad of ["", " ", "0", "-5", "abc", "1.5", "4e4", "40000tokens"]) {
      assert.equal(handoverThresholdTokensFromEnv({ OMP_HANDOVER_THRESHOLD_TOKENS: bad }), 127_000, bad);
    }
    assert.equal(handoverThresholdTokensFromEnv({ OMP_HANDOVER_THRESHOLD_TOKENS: "40000" }), 40_000);
    assert.equal(handoverThresholdTokensFromEnv({ OMP_HANDOVER_THRESHOLD_TOKENS: " 40000 " }), 40_000);
  });

  test("a lowered threshold prepares at that value and names it in the checkpoint request", async () => {
    const { h, owner } = await start("mp-orchestrator", { handoverThresholdTokens: 40_000 });

    await turnAt(owner, usage(39_999));
    assert.equal(current(h).handover, null, "below the lowered threshold nothing is prepared");

    await turnAt(owner, usage(40_000));
    assert.equal(current(h).handover?.phase, "prepared");
    const [request] = requests(owner);
    assert.match(String(request?.message.content), /threshold 40,000/);
  });

  test("the lowered threshold applies to any allowlisted owner", async () => {
    const { h, owner } = await start("mp-other", {
      automaticHandoverAgents: ["mp-other"],
      handoverThresholdTokens: 40_000,
    });
    await turnAt(owner, usage(40_000));
    assert.equal(current(h).handover?.phase, "prepared");
  });

  test("the production entry reads OMP_HANDOVER_THRESHOLD_TOKENS", async () => {
    const lowered = await productionTurn("mp-orchestrator", undefined, 50_000, "40000");
    assert.equal(lowered.state.handover?.phase, "prepared", "50,000 tokens crosses the lowered threshold");
    const unset = await productionTurn("mp-orchestrator", undefined, 50_000);
    assert.equal(unset.state.handover, null, "50,000 tokens stays below the default threshold");
  });

  test("the harness never inherits an ambient OMP_HANDOVER_THRESHOLD_TOKENS", async () => {
    const previous = process.env.OMP_HANDOVER_THRESHOLD_TOKENS;
    process.env.OMP_HANDOVER_THRESHOLD_TOKENS = "40000";
    try {
      const { h, owner } = await start("mp-orchestrator");
      await turnAt(owner, usage(50_000));
      assert.equal(current(h).handover, null, "createExtension without the option keeps 127,000");
    } finally {
      if (previous === undefined) delete process.env.OMP_HANDOVER_THRESHOLD_TOKENS;
      else process.env.OMP_HANDOVER_THRESHOLD_TOKENS = previous;
    }
  });
});
