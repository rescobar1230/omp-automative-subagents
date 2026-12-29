#!/usr/bin/env node
// Probe for the verify skill's feature journeys, run through `omp-verify cli run`.
//
// `omp-verify omp launch` starts omp under an isolated `--profile`, so the
// extension keeps its durable registry in that profile's agent dir
// (`PI_CODING_AGENT_DIR`), `<profile>/agent/coordination/`. The probe reads the
// profile from the omp run's state under $OMP_VERIFY_HOME, else
// <user home>/.omp/agent/omp-verify; `cli run` points HOME at its scratch dir,
// so the user home comes from the passwd entry. A `cli run` step also becomes
// the journey's newest run, so `<run-id>` in a later step names that cli run;
// each journey therefore ends with one probe step that runs every check at once.
//
// Usage: node probe.mjs <check> [+ <check>]...
// Checks run in order; the probe prints one JSON line per check and exits 0
// only when every check passed (1 when one failed, 2 on usage).
//   registry <omp-run-id> <implementation> <assertion>... [--wait <seconds>]
//     Reads <profile>/agent/coordination/implementations/<id>/state.json.
//     <dotted.path>=<value>   the JSON value at the path, as text, equals <value>
//     <dotted.path>#=<n>      the object or array at the path has <n> entries
//     Polls once a second until every assertion holds or --wait passes (default 0).
//   refused <omp-run-id> <subagent-id> <text>
//     Passes when a tool call made inside that subagent of the omp-verify run
//     ended with isError true and a result text containing <text>. Reads the
//     run's evidence log.
//   flag-form <omp-run-id> <subagent-id> <command-prefix> <text>
//     Passes when a bash call made inside that subagent has a command that
//     starts with <command-prefix> and has no -j or --json word, and it ended
//     without error with a result text containing <text>. Reads the run's
//     evidence log.
//   await <expected-exit> <omp-run-id> <omp-await arguments>...
//     Runs this repo's `bin/omp-await.mjs` with PI_CODING_AGENT_DIR set to the
//     run's profile agent dir and passes when it exits <expected-exit>
//     (0 held, 1 still waiting, 2 refused).
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const home = userInfo().homedir;
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const verifyHome = process.env.OMP_VERIFY_HOME || join(home, ".omp", "agent", "omp-verify");

function profileAgentDir(runId) {
  const state = JSON.parse(readFileSync(join(verifyHome, "runs", runId, "state.json"), "utf8"));
  if (state.kind !== "omp" || typeof state.profile !== "string") usage(`run ${runId} is not an omp run with a profile`);
  return join(state.profile, "agent");
}

function usage(message) {
  console.log(JSON.stringify({ error: `${message}; usage: probe.mjs <check> [+ <check>]...` }));
  process.exit(2);
}

function at(state, path) {
  return path.split(".").reduce((value, key) => (value == null ? undefined : value[key]), state);
}

async function registry(args) {
  let waitSec = 0;
  const waitAt = args.indexOf("--wait");
  if (waitAt !== -1) {
    waitSec = Number(args[waitAt + 1]);
    args.splice(waitAt, 2);
  }
  const [runId, implementation, ...assertions] = args;
  if (!runId || !implementation || assertions.length === 0 || !Number.isFinite(waitSec) || waitSec < 0) {
    usage("registry needs <omp-run-id> <implementation> <assertion>... [--wait <seconds>]");
  }
  const statePath = join(profileAgentDir(runId), "coordination", "implementations", implementation, "state.json");
  const check = () => {
    let state;
    try {
      state = JSON.parse(readFileSync(statePath, "utf8"));
    } catch (error) {
      return { ok: false, results: [{ assertion: "registry readable", passed: false, actual: String(error.message) }] };
    }
    const results = assertions.map((assertion) => {
      const count = assertion.includes("#=");
      const [path, expected] = count ? assertion.split("#=") : assertion.split(/=(.*)/s);
      const value = at(state, path);
      const actual = count
        ? value == null ? 0 : Object.keys(value).length
        : typeof value === "string" ? value : JSON.stringify(value);
      return { assertion, passed: String(actual) === expected, actual };
    });
    return { ok: results.every((result) => result.passed), results };
  };
  const deadline = Date.now() + waitSec * 1000;
  let outcome = check();
  while (!outcome.ok && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 1000));
    outcome = check();
  }
  return { check: "registry", implementation, ...outcome };
}

/** The tool events of one subagent in a run's evidence log, each with its result text. */
function toolEvents(runId, subagent) {
  const log = join(verifyHome, "runs", runId, "evidence", "events.jsonl");
  const events = [];
  for (const line of readFileSync(log, "utf8").split("\n")) {
    if (!line) continue;
    const payload = JSON.parse(line).frame?.payload;
    const event = payload?.event;
    if (payload?.id !== subagent || !event?.type?.startsWith("tool_execution_")) continue;
    events.push({ ...event, text: (event.result?.content ?? []).map((part) => part?.text ?? "").join("\n") });
  }
  return events;
}

function refused(args) {
  const [runId, subagent, text] = args;
  if (!runId || !subagent || !text || args.length !== 3) usage("refused needs <omp-run-id> <subagent-id> <text>");
  const refusals = toolEvents(runId, subagent)
    .filter((event) => event.type === "tool_execution_end" && event.isError === true && event.text.includes(text))
    .map((event) => ({ toolName: event.toolName, toolCallId: event.toolCallId, text: event.text.slice(0, 400) }));
  return { check: "refused", runId, subagent, text, ok: refusals.length > 0, refusals };
}

function flagForm(args) {
  const [runId, subagent, prefix, text] = args;
  if (!runId || !subagent || !prefix || !text || args.length !== 4) {
    usage("flag-form needs <omp-run-id> <subagent-id> <command-prefix> <text>");
  }
  const events = toolEvents(runId, subagent);
  const commands = new Map();
  for (const event of events) {
    const command = event.args?.command;
    if (event.type !== "tool_execution_start" || event.toolName !== "bash" || typeof command !== "string") continue;
    if (command.startsWith(prefix) && !/\s(-j|--json)(\s|=|$)/.test(command)) commands.set(event.toolCallId, command);
  }
  const calls = events
    .filter((event) => event.type === "tool_execution_end" && commands.has(event.toolCallId))
    .filter((event) => event.isError !== true && event.text.includes(text))
    .map((event) => ({ toolCallId: event.toolCallId, command: commands.get(event.toolCallId).slice(0, 400) }));
  return { check: "flag-form", runId, subagent, prefix, text, ok: calls.length > 0, calls };
}

function awaitCheck(args) {
  const [expected, runId, ...rest] = args;
  if (!/^[0-2]$/.test(expected ?? "") || !runId || rest.length === 0) {
    usage("await needs <expected-exit> <omp-run-id> <omp-await arguments>...");
  }
  const result = spawnSync(process.execPath, [join(repoRoot, "bin", "omp-await.mjs"), ...rest], {
    cwd: repoRoot,
    env: { ...process.env, HOME: home, PI_CODING_AGENT_DIR: profileAgentDir(runId) },
    encoding: "utf8",
  });
  const exit = result.status ?? null;
  return { check: "await", args: rest, expectedExit: Number(expected), exit, ok: exit === Number(expected), output: (result.stdout ?? "").trim() };
}

const groups = [[]];
for (const arg of process.argv.slice(2)) {
  if (arg === "+") groups.push([]);
  else groups[groups.length - 1].push(arg);
}
if (groups.some((group) => group.length === 0)) usage("empty check");

let ok = true;
for (const [mode, ...args] of groups) {
  let outcome;
  if (mode === "registry") outcome = await registry(args);
  else if (mode === "refused") outcome = refused(args);
  else if (mode === "flag-form") outcome = flagForm(args);
  else if (mode === "await") outcome = awaitCheck(args);
  else usage(`unknown check ${JSON.stringify(mode)}`);
  console.log(JSON.stringify(outcome));
  ok &&= outcome.ok;
}
process.exit(ok ? 0 : 1);
