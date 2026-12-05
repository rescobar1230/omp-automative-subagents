/**
 * `/blueprint` command through the fake omp host (spec #33 Seam 1, confirmed by
 * the user). Drives the public surface only: the command, its `notify` and
 * `sendUserMessage` captures, and `subagent_handover status`.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import { createHarness, type FakeSession, type Harness } from "./harness.ts";
import type { ToolResult } from "../../src/omp/host.ts";

const SPEC = "spec.md";
const ORIGINAL_GH_TOKEN = process.env.GH_TOKEN;

function ok(stdout = ""): { stdout: string; stderr: string; code: number; killed: boolean } {
  return { stdout, stderr: "", code: 0, killed: false };
}

/** Answer `git rev-parse --show-toplevel` with `<harness root>/<folder>` and GitHub calls with success. */
function setRepo(
  h: Harness,
  folder: string,
  options: { issueBody?: string; ghUserCode?: number } = {},
): void {
  h.setExec((call) => {
    if (call.command === "git" && call.args.join(" ") === "rev-parse --show-toplevel") {
      return ok(`${join(h.root, folder)}\n`);
    }
    if (call.command === "gh" && call.args.join(" ") === "api user") {
      return options.ghUserCode === undefined
        ? ok()
        : { stdout: "", stderr: "HTTP 401: Bad credentials", code: options.ghUserCode, killed: false };
    }
    if (call.command === "gh" && call.args[0] === "issue" && call.args[1] === "view") {
      return ok(options.issueBody ?? "");
    }
    return ok();
  });
}

function writeSpec(h: Harness, body: string): void {
  writeFileSync(join(h.root, SPEC), body, "utf8");
}

async function statusOf(session: FakeSession, implementation: string): Promise<ToolResult> {
  return session.callTool("subagent_handover", { action: "status", implementation });
}

function specWithStories(storyLines: string[]): string {
  return [
    "# Spec",
    "",
    "## Problem Statement",
    "",
    "Fixture.",
    "",
    "## User Stories",
    "",
    ...storyLines,
    "",
    "## Implementation Decisions",
    "",
    "- None.",
    "",
  ].join("\n");
}

function numberedStories(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${index + 1}. As a user, story ${index + 1}.`);
}

/** The supervisor's `task` spawn as omp delivers it: the hook, then the child's session. */
async function spawnOwner(
  h: Harness,
  supervisor: FakeSession,
  id: string,
  agentName: string,
): Promise<FakeSession> {
  const blocked = await supervisor.fire("before_subagent_spawn", { agent: agentName });
  assert.equal(blocked, undefined, "establish never blocks a spawn");
  return h.addSession({ id, kind: "sub", parent: supervisor, agentName });
}

/** The exact `task` call the Supervisor prompt tells it to issue. */
function supervisorTask(session: FakeSession): { agent: string; task: string } {
  const prompt = session.userMessages[0]?.content ?? "";
  const match = /^task (\{.*\})$/m.exec(prompt);
  assert.ok(match, "the Supervisor prompt carries the task call");
  return JSON.parse(match[1]) as { agent: string; task: string };
}

interface BlueprintStatusDetails {
  owner?: { generation: number; status: string; sessionFile: string } | null;
  execution?: { state: string };
  pendingOwner?: { agent: string; generation: number } | null;
}

function statusDetails(result: ToolResult): BlueprintStatusDetails {
  return (result.details ?? {}) as BlueprintStatusDetails;
}

describe("/blueprint command", () => {
  let h: Harness;
  let main: FakeSession;

  beforeEach(async () => {
    process.env.GH_TOKEN = "test-token";
    h = await createHarness({ maxRecursionDepth: 2 });
    main = await h.addSession({ id: "main", kind: "main" });
  });

  afterEach(() => {
    if (ORIGINAL_GH_TOKEN === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = ORIGINAL_GH_TOKEN;
    h.dispose();
  });

  test("refuses when GH_TOKEN is not set", async () => {
    setRepo(h, "my-repo");
    delete process.env.GH_TOKEN;

    await main.callCommand("blueprint", SPEC);

    assert.equal(main.notifications.length, 1, "exactly one refusal notice");
    assert.equal(main.notifications[0].level, "error");
    assert.match(main.notifications[0].message, /GH_TOKEN/);
    assert.equal(main.userMessages.length, 0);
    assert.ok(main.execCalls.every((call) => call.command !== "gh"), "no GitHub call without a token");
    const state = await statusOf(main, "blueprint-my-repo-plan");
    assert.equal(state.details?.code, "not-found", "nothing was established");
  });

  test("refuses when GitHub authentication fails", async () => {
    setRepo(h, "my-repo", { ghUserCode: 1 });

    await main.callCommand("blueprint", SPEC);

    assert.equal(main.notifications.length, 1);
    assert.equal(main.notifications[0].level, "error");
    assert.match(main.notifications[0].message, /GitHub|gh auth login/);
    assert.equal(main.userMessages.length, 0);
    const state = await statusOf(main, "blueprint-my-repo-plan");
    assert.equal(state.details?.code, "not-found");
  });

  test("refuses a Spec without numbered user stories", async () => {
    setRepo(h, "my-repo");
    writeSpec(h, "# Spec\n\n## Problem Statement\n\nNo stories here.\n");

    await main.callCommand("blueprint", SPEC);

    assert.equal(main.notifications.length, 1);
    assert.equal(main.notifications[0].level, "error");
    assert.match(main.notifications[0].message, /## User Stories/);
    assert.equal(main.userMessages.length, 0);
    const state = await statusOf(main, "blueprint-my-repo-plan");
    assert.equal(state.details?.code, "not-found");
  });

  test("refuses a slug that would overflow an id the run creates", async () => {
    const folder = "a".repeat(34);
    setRepo(h, folder);

    await main.callCommand("blueprint", SPEC);

    assert.equal(main.notifications.length, 1, "exactly one refusal notice");
    assert.equal(main.notifications[0].level, "error");
    assert.match(main.notifications[0].message, /slug/i);
    assert.match(main.notifications[0].message, /at most 33/);
    assert.match(main.notifications[0].message, /Rename or shorten/);
    assert.equal(main.userMessages.length, 0);
    assert.ok(
      main.execCalls.every((call) => call.command !== "gh"),
      "the slug check runs before the GitHub checks",
    );
    const state = await statusOf(main, "blueprint-a-plan");
    assert.equal(state.details?.code, "not-found", "nothing was established");
  });

  test("refuses when task.maxRecursionDepth is below 2", async () => {
    setRepo(h, "my-repo");
    h.setMaxRecursionDepth(1);

    await main.callCommand("blueprint", SPEC);

    assert.equal(main.notifications.length, 1, "exactly one refusal notice");
    assert.equal(main.notifications[0].level, "error");
    assert.match(main.notifications[0].message, /task\.maxRecursionDepth/);
    assert.match(main.notifications[0].message, /at least 2/);
    assert.equal(main.userMessages.length, 0);
    assert.ok(
      main.execCalls.every((call) => call.command !== "gh"),
      "no GitHub call before the depth check passes",
    );
    const state = await statusOf(main, "blueprint-my-repo-plan");
    assert.equal(state.details?.code, "not-found", "nothing was established");
  });

  test("fails closed when task.maxRecursionDepth cannot be read", async () => {
    setRepo(h, "my-repo");
    h.setMaxRecursionDepth(null);

    await main.callCommand("blueprint", SPEC);

    assert.equal(main.notifications.length, 1);
    assert.equal(main.notifications[0].level, "error");
    assert.match(main.notifications[0].message, /task\.maxRecursionDepth/);
    assert.equal(main.userMessages.length, 0);
    const state = await statusOf(main, "blueprint-my-repo-plan");
    assert.equal(state.details?.code, "not-found");
  });

  test("refuses from a subagent session", async () => {
    setRepo(h, "my-repo");
    const child = await h.addSession({ id: "Owner", kind: "sub", parent: main, agentName: "mp-orchestrator" });

    await child.callCommand("blueprint", SPEC);

    assert.equal(child.notifications.length, 1, "exactly one refusal notice");
    assert.equal(child.notifications[0].level, "error");
    assert.match(child.notifications[0].message, /main session/i);
    assert.equal(child.userMessages.length, 0, "no Supervisor prompt is sent");
    const state = await statusOf(child, "blueprint-my-repo-plan");
    assert.equal(state.details?.code, "not-found", "nothing was established");
  });

  test("refuses before establishing when the managed tool surface is not active", async () => {
    setRepo(h, "my-repo");
    main.setActiveTools(["read", "bash"]);

    assert.ok(main.commandNames().includes("blueprint"), "the command is registered");
    await main.callCommand("blueprint", SPEC);

    assert.equal(main.notifications.length, 1, "exactly one refusal notice");
    assert.equal(main.notifications[0].level, "error");
    assert.match(main.notifications[0].message, /extensions:/);
    assert.equal(main.userMessages.length, 0, "no Supervisor prompt is sent");

    const state = await statusOf(main, "blueprint-my-repo-plan");
    assert.equal(state.details?.code, "not-found", "nothing was established");
  });

  test("establishes one Manager for 10 active stories and hands the Supervisor the prompt", async () => {
    setRepo(h, "my-repo");
    writeSpec(h, specWithStories(numberedStories(10)));

    await main.callCommand("blueprint", SPEC);

    assert.equal(main.notifications.length, 1, "one informational notice");
    assert.equal(main.notifications[0].level, "info");
    assert.match(main.notifications[0].message, /active stories: 10/i);
    assert.match(main.notifications[0].message, /Slices: 1/i);

    assert.equal(main.userMessages.length, 1, "one Supervisor prompt");
    const prompt = main.userMessages[0].content;
    for (const path of [
      "/home/rigo/.omp/agent/skills/to-blueprint/SKILL.md",
      "/home/rigo/.omp/agent/blueprint/PROTOCOL.md",
      "/home/rigo/.omp/agent/skills/matt-pocock-delegation/SKILL.md",
      "/home/rigo/.omp/agent/skills/matt-pocock-delegation/HANDOVER.md",
    ]) {
      assert.ok(prompt.includes(path), `prompt loads ${path}`);
    }
    assert.match(prompt, /Supervisor/i);
    assert.match(prompt, /no planning/i);
    assert.match(prompt, /exactly this task call once/i);
    assert.match(prompt, /mandate/i);
    assert.match(prompt, /Active user stories: 10/);
    assert.match(prompt, /Required Slices \(Managers\): 1/);

    const task = supervisorTask(main);
    assert.equal(task.agent, "mp-manager");
    assert.match(task.task, /Active user stories: 10 \(ids: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10\)/);
    assert.match(task.task, /Superseded user stories: 0/);
    assert.match(task.task, /Required Slices \(Managers\): 1/);
    assert.match(task.task, /Coordination directory: .*blueprint-my-repo-plan/);
    assert.match(task.task, /to-blueprint/);

    const state = await statusOf(main, "blueprint-my-repo-plan");
    assert.equal(state.details?.status, "ok", "the implementation exists");
    assert.equal(statusDetails(state).owner, null, "no owner started yet");
    assert.deepEqual(statusDetails(state).pendingOwner, { agent: "mp-manager", generation: 1 });
    assert.match(state.content[0]?.text ?? "", /reserved for agent "mp-manager"/);

    const second = await statusOf(main, "blueprint-my-repo-s1-manager");
    assert.equal(second.details?.code, "not-found", "no other implementation was established");
  });

  test("resumes a live run instead of establishing a second implementation", async () => {
    setRepo(h, "my-repo");
    writeSpec(h, specWithStories(numberedStories(10)));
    await main.callCommand("blueprint", SPEC);

    await main.callCommand("blueprint", SPEC);

    assert.deepEqual(
      main.notifications.map((notice) => notice.level),
      ["info", "info"],
      "the first run's notice plus one informational resume notice, never a refusal",
    );
    assert.match(main.notifications[1].message, /blueprint-my-repo/);
    assert.match(main.notifications[1].message, /1 registered implementation/);
    assert.equal(main.userMessages.length, 2, "the second run sends one resume prompt");
    const resume = main.userMessages[1].content;
    assert.match(resume, /blueprint-my-repo-plan/);
    assert.match(resume, /Supervisor/);
    assert.doesNotMatch(resume, /^task \{/m, "the resume prompt issues no establish call");

    const state = await statusOf(main, "blueprint-my-repo-plan");
    assert.equal(state.details?.status, "ok");
    assert.equal(statusDetails(state).owner, null);
    assert.deepEqual(
      statusDetails(state).pendingOwner,
      { agent: "mp-manager", generation: 1 },
      "the original reservation is untouched",
    );
    const second = await statusOf(main, "blueprint-my-repo-s1-manager");
    assert.equal(second.details?.code, "not-found", "no other implementation was established");
  });

  test("resumes a run whose Manager owner is live without replacing it", async () => {
    setRepo(h, "my-repo");
    writeSpec(h, specWithStories(numberedStories(10)));
    await main.callCommand("blueprint", SPEC);
    const manager = await spawnOwner(h, main, "Manager", "mp-manager");

    await main.callCommand("blueprint", SPEC);

    assert.deepEqual(
      main.notifications.map((notice) => notice.level),
      ["info", "info"],
    );
    const resume = main.userMessages[1].content;
    assert.match(resume, /blueprint-my-repo-plan: owner generation 1, active/);
    assert.doesNotMatch(resume, /^task \{/m, "the resume prompt issues no establish call");

    const after = await statusOf(main, "blueprint-my-repo-plan");
    assert.equal(statusDetails(after).owner?.generation, 1, "the live owner generation is unchanged");
    assert.equal(statusDetails(after).owner?.sessionFile, manager.sessionFile);
    assert.equal((await statusOf(main, "blueprint-my-repo-s1-manager")).details?.code, "not-found");
  });

  test("reports a stopped Manager without restarting or re-establishing it", async () => {
    setRepo(h, "my-repo");
    writeSpec(h, specWithStories(numberedStories(10)));
    await main.callCommand("blueprint", SPEC);
    await spawnOwner(h, main, "Manager", "mp-manager");
    const stopped = await main.callTool("subagent_handover", {
      action: "stop",
      implementation: "blueprint-my-repo-plan",
      reason: "user asked to stop",
    });
    assert.equal(stopped.details?.status, "stop-requested", stopped.content[0]?.text ?? "");

    await main.callCommand("blueprint", SPEC);

    assert.deepEqual(
      main.notifications.map((notice) => notice.level),
      ["info", "info"],
    );
    const resume = main.userMessages[1].content;
    assert.match(resume, /blueprint-my-repo-plan: owner generation 1, active; execution stopped/);
    assert.doesNotMatch(resume, /^task \{/m, "the resume prompt issues no establish call");

    const after = await statusOf(main, "blueprint-my-repo-plan");
    assert.equal(statusDetails(after).execution?.state, "stopped", "the stop is not lifted");
    assert.equal(statusDetails(after).owner?.generation, 1, "the stopped owner was not replaced");
    assert.equal((await statusOf(main, "blueprint-my-repo-s1-manager")).details?.code, "not-found");
  });

  test("resumes a later-stage run whose only implementation is a Foreman", async () => {
    setRepo(h, "my-repo");
    writeSpec(h, specWithStories(numberedStories(10)));
    const established = await main.callTool("subagent_handover", {
      action: "establish",
      implementation: "blueprint-my-repo-s1-u01",
      agent: "mp-orchestrator",
      task: "own the first Foreman implementation",
    });
    assert.equal(established.details?.status, "reserved");
    const foreman = await spawnOwner(h, main, "Foreman", "mp-orchestrator");

    await main.callCommand("blueprint", SPEC);

    assert.equal(main.notifications.length, 1);
    assert.equal(main.notifications[0].level, "info");
    assert.equal(main.userMessages.length, 1, "one resume prompt");
    const resume = main.userMessages[0].content;
    assert.match(resume, /blueprint-my-repo-s1-u01: owner generation 1, active/);
    assert.doesNotMatch(resume, /^task \{/m, "the resume prompt issues no establish call");

    assert.equal(
      (await statusOf(main, "blueprint-my-repo-plan")).details?.code,
      "not-found",
      "a later-stage run never restarts at Slice planning",
    );
    assert.equal(statusDetails(await statusOf(main, "blueprint-my-repo-s1-u01")).owner?.sessionFile, foreman.sessionFile);
  });

  test("starts a fresh run when only another slug's implementation exists", async () => {
    setRepo(h, "my-repo");
    writeSpec(h, specWithStories(numberedStories(10)));
    const other = await main.callTool("subagent_handover", {
      action: "establish",
      implementation: "blueprint-my-repo2-plan",
      agent: "mp-manager",
      task: "own the other run",
    });
    assert.equal(other.details?.status, "reserved");

    await main.callCommand("blueprint", SPEC);

    assert.equal(main.notifications.length, 1);
    assert.equal(main.notifications[0].level, "info");
    assert.equal(main.userMessages.length, 1, "the start prompt, not a resume prompt");
    const task = supervisorTask(main);
    assert.equal(task.agent, "mp-manager");
    assert.deepEqual(statusDetails(await statusOf(main, "blueprint-my-repo-plan")).pendingOwner, {
      agent: "mp-manager",
      generation: 1,
    });
    assert.deepEqual(statusDetails(await statusOf(main, "blueprint-my-repo2-plan")).pendingOwner, {
      agent: "mp-manager",
      generation: 1,
    });
  });

  test("requires two Managers for 11 active stories", async () => {
    setRepo(h, "my-repo");
    writeSpec(h, specWithStories(numberedStories(11)));

    await main.callCommand("blueprint", SPEC);

    const task = supervisorTask(main);
    assert.match(task.task, /Active user stories: 11 /);
    assert.match(task.task, /Required Slices \(Managers\): 2/);
    assert.match(main.userMessages[0].content, /Required Slices \(Managers\): 2/);
  });

  test("refuses a Spec that needs more than 99 Slices", async () => {
    setRepo(h, "my-repo");
    writeSpec(h, specWithStories(numberedStories(991)));

    await main.callCommand("blueprint", SPEC);

    assert.equal(main.notifications.length, 1, "exactly one refusal notice");
    assert.equal(main.notifications[0].level, "error");
    assert.match(main.notifications[0].message, /100 Slices/);
    assert.match(main.notifications[0].message, /99/);
    assert.equal(main.userMessages.length, 0, "no Supervisor prompt is sent");
    const state = await statusOf(main, "blueprint-my-repo-plan");
    assert.equal(state.details?.code, "not-found", "nothing was established");
  });

  test("excludes a struck-through story without counting it", async () => {
    setRepo(h, "my-repo");
    const stories = numberedStories(11);
    stories[10] = "11. ~~As a user, story 11.~~";
    writeSpec(h, specWithStories(stories));

    await main.callCommand("blueprint", SPEC);

    const task = supervisorTask(main);
    assert.match(task.task, /Active user stories: 10 /);
    assert.match(task.task, /Superseded user stories: 1 \(ids: 11\)/);
    assert.match(task.task, /Required Slices \(Managers\): 1/);
  });

  test("excludes a story marked superseded in parentheses", async () => {
    setRepo(h, "my-repo");
    const stories = numberedStories(11);
    stories[10] = "11. As a user, story 11 (superseded by 3).";
    writeSpec(h, specWithStories(stories));

    await main.callCommand("blueprint", SPEC);

    const task = supervisorTask(main);
    assert.match(task.task, /Active user stories: 10 /);
    assert.match(task.task, /Superseded user stories: 1 \(ids: 11\)/);
    assert.match(task.task, /Required Slices \(Managers\): 1/);
  });

  test("refuses when every story is superseded", async () => {
    setRepo(h, "my-repo");
    writeSpec(
      h,
      specWithStories([
        "1. ~~As a user, story 1.~~",
        "2. As a user, story 2 (superseded by 1).",
        "3. ~~As a user, story 3.~~",
      ]),
    );

    await main.callCommand("blueprint", SPEC);

    assert.equal(main.notifications.length, 1, "exactly one refusal notice");
    assert.equal(main.notifications[0].level, "error");
    assert.match(main.notifications[0].message, /no active user stories/i);
    assert.match(main.notifications[0].message, /superseded/);
    assert.equal(main.userMessages.length, 0, "no Supervisor prompt is sent");
    const state = await statusOf(main, "blueprint-my-repo-plan");
    assert.equal(state.details?.code, "not-found", "nothing was established");
  });

  test("keeps a live story that only mentions the word superseded", async () => {
    setRepo(h, "my-repo");
    const stories = numberedStories(11);
    stories[10] = `11. As a user, I read the report saying the old path is superseded by the new one.`;
    writeSpec(h, specWithStories(stories));

    await main.callCommand("blueprint", SPEC);

    const task = supervisorTask(main);
    assert.match(task.task, /Active user stories: 11 /);
    assert.match(task.task, /Superseded user stories: 0/);
    assert.match(task.task, /Required Slices \(Managers\): 2/);
  });

  test("accepts a 33-character slug and carries the optional ref repository", async () => {
    const folder = "b".repeat(33);
    setRepo(h, folder);
    writeSpec(h, specWithStories(numberedStories(10)));

    await main.callCommand("blueprint", `${SPEC} ref: owner/repo`);

    const task = supervisorTask(main);
    assert.match(task.task, /Ref repository: owner\/repo/);
    assert.match(main.userMessages[0].content, /owner\/repo/);
    const state = await statusOf(main, `blueprint-${folder}-plan`);
    assert.equal(state.details?.status, "ok", "a 33-character slug is accepted");
  });

  test("accepts task.maxRecursionDepth -1 as unlimited", async () => {
    setRepo(h, "my-repo");
    h.setMaxRecursionDepth(-1);
    writeSpec(h, specWithStories(numberedStories(10)));

    await main.callCommand("blueprint", SPEC);

    assert.equal(main.notifications.length, 1);
    assert.equal(main.notifications[0].level, "info");
    assert.equal(main.userMessages.length, 1);
  });

  test("reads the Spec from a GitHub issue number", async () => {
    const body = specWithStories(numberedStories(10));
    setRepo(h, "my-repo", { issueBody: body });

    await main.callCommand("blueprint", "42");

    const task = supervisorTask(main);
    assert.match(task.task, /Active user stories: 10 /);
    assert.match(task.task, /Spec: issue 42/);
    const issueCall = main.execCalls.find(
      (call) => call.command === "gh" && call.args[0] === "issue" && call.args.includes("42"),
    );
    assert.deepEqual(issueCall?.args, ["issue", "view", "42", "--json", "body", "--jq", ".body"]);
  });

  test("reads the Spec from an owner/repo#N reference, which gh issue view cannot take directly", async () => {
    setRepo(h, "my-repo", { issueBody: specWithStories(numberedStories(10)) });

    await main.callCommand("blueprint", "acme/bm-l1.scratch#7");

    assert.match(supervisorTask(main).task, /Spec: issue acme\/bm-l1\.scratch#7/);
    const issueCall = main.execCalls.find((call) => call.command === "gh" && call.args[0] === "issue");
    assert.deepEqual(issueCall?.args, ["issue", "view", "7", "-R", "acme/bm-l1.scratch", "--json", "body", "--jq", ".body"]);
  });

  test("passes an issue URL to gh unchanged", async () => {
    setRepo(h, "my-repo", { issueBody: specWithStories(numberedStories(10)) });
    const url = "https://github.com/acme/widgets/issues/9";

    await main.callCommand("blueprint", url);

    const issueCall = main.execCalls.find((call) => call.command === "gh" && call.args[0] === "issue");
    assert.deepEqual(issueCall?.args, ["issue", "view", url, "--json", "body", "--jq", ".body"]);
  });
});
