import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import {
  CoordinationError,
  isImplementationId,
  OWNER_STATUSES,
  type ExecutionState,
  type ImplementationState,
  type OwnerStatus,
} from "./coordination.ts";

export const AWAIT_MAX_DEADLINE_MS = 86_400_000;
export const AWAIT_DEFAULT_POLL_MS = 10_000;
export const AWAIT_MILESTONES = [
  "authorized",
  "in-progress",
  "candidate",
  "checks",
  "reviewed",
  "integrated",
  "accepted",
] as const;
export type AwaitMilestone = (typeof AWAIT_MILESTONES)[number];
export type AwaitCondition =
  | { kind: "milestone"; implementation: string; milestone: AwaitMilestone }
  | { kind: "owner-state"; implementation: string; state: OwnerStatus | "none" }
  | { kind: "execution"; implementation: string; state: ExecutionState }
  | { kind: "git-ref"; repo: string; ref: string }
  | { kind: "file-line"; path: string; line: string };
export interface AwaitRequest {
  condition: AwaitCondition;
  deadlineMs: number;
  pollMs: number;
}
export type AwaitState =
  | { registry: "absent" | "unreadable"; detail: string }
  | { milestone: AwaitMilestone; established: boolean; detail: string }
  | { ownerState: OwnerStatus | "none" }
  | { executionState: ExecutionState }
  | { ref: string; fullName: string | null; sha: string | null; error?: string }
  | { path: string; exists: boolean; error?: string };
export interface AwaitObservation {
  held: boolean;
  state: AwaitState;
}
export interface AwaitResult {
  held: boolean;
  outcome: "held" | "still waiting";
  condition: string;
  state: AwaitState;
  checkedAt: number;
  deadlineAt: number;
}
export interface AwaitCaller {
  sessionFile: string | null;
}
export interface AwaitProbe {
  readImplementation(implementationId: string): ImplementationState | null;
  milestone(state: ImplementationState, name: AwaitMilestone): { established: boolean; detail: string };
  resolveRef(repo: string, ref: string): { fullName: string | null; sha: string | null; error?: string };
  readText(path: string): string | null;
}

const DURATION_UNITS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};

export function parseDuration(text: string): number {
  const match = /^([1-9]\d*)([smh])$/.exec(text);
  if (!match) {
    throw new CoordinationError(
      "invalid",
      `Invalid duration ${JSON.stringify(text)}. Use <n>s, <n>m or <n>h with a positive decimal integer.`,
      { recoverable: false },
    );
  }
  const amount = Number(match[1]);
  const ms = amount * DURATION_UNITS[match[2]];
  if (!Number.isSafeInteger(ms)) {
    throw new CoordinationError("invalid", `Duration ${JSON.stringify(text)} is too large.`, {
      recoverable: false,
    });
  }
  if (ms > AWAIT_MAX_DEADLINE_MS) {
    throw new CoordinationError("invalid", `Duration ${JSON.stringify(text)} exceeds the 24h maximum.`, {
      recoverable: false,
    });
  }
  return ms;
}

const AWAIT_EXECUTION_STATES: readonly ExecutionState[] = ["running", "stop_requested", "stopped"];
const AWAIT_OWNER_STATES: readonly (OwnerStatus | "none")[] = [...OWNER_STATUSES, "none"];

function assertNever(value: never): never {
  throw new Error(`Unexpected await value: ${JSON.stringify(value)}`);
}

function includesText<T extends string>(list: readonly T[], value: string): value is T {
  return list.some((entry) => entry === value);
}

function invalid(message: string): CoordinationError {
  return new CoordinationError("invalid", message, { recoverable: false });
}

function validateImplementation(implementation: string): string {
  if (!isImplementationId(implementation)) {
    throw invalid(
      `Invalid implementation id ${JSON.stringify(implementation)}. Use 1-64 characters of A-Z a-z 0-9 . _ - (must start alphanumeric).`,
    );
  }
  return implementation;
}

function parseConditionArgs(kind: string, first: string, second: string, cwd: string): AwaitCondition {
  switch (kind) {
    case "milestone": {
      const implementation = validateImplementation(first);
      if (!includesText(AWAIT_MILESTONES, second)) {
        throw invalid(
          `Unknown milestone ${JSON.stringify(second)}. Use one of ${AWAIT_MILESTONES.join(", ")}.`,
        );
      }
      return { kind: "milestone", implementation, milestone: second };
    }
    case "owner-state": {
      const implementation = validateImplementation(first);
      if (!includesText(AWAIT_OWNER_STATES, second)) {
        throw invalid(`Unknown owner state ${JSON.stringify(second)}. Use one of ${AWAIT_OWNER_STATES.join(", ")}.`);
      }
      return { kind: "owner-state", implementation, state: second };
    }
    case "execution": {
      const implementation = validateImplementation(first);
      if (!includesText(AWAIT_EXECUTION_STATES, second)) {
        throw invalid(
          `Unknown execution state ${JSON.stringify(second)}. Use one of ${AWAIT_EXECUTION_STATES.join(", ")}.`,
        );
      }
      return { kind: "execution", implementation, state: second };
    }
    case "git-ref": {
      if (second.length === 0) throw invalid("A git ref is required.");
      if (second.startsWith("-")) throw invalid(`Git ref ${JSON.stringify(second)} must not start with "-".`);
      return { kind: "git-ref", repo: resolve(cwd, first), ref: second };
    }
    case "file-line": {
      if (second.trimEnd().length === 0) {
        throw invalid("The expected line must not be empty or whitespace only.");
      }
      if (second.includes("\n") || second.includes("\r")) {
        throw invalid("The expected line must not contain a newline.");
      }
      return { kind: "file-line", path: resolve(cwd, first), line: second };
    }
    default:
      throw invalid(
        `Unknown await condition kind ${JSON.stringify(kind)}. Use milestone, owner-state, execution, git-ref or file-line.`,
      );
  }
}

export function parseAwaitArgv(argv: readonly string[], cwd: string): AwaitRequest {
  if (argv.length === 0) {
    throw invalid(
      "An await condition is required: milestone, owner-state, execution, git-ref or file-line.",
    );
  }
  const kind = argv[0];
  if (
    kind !== "milestone" &&
    kind !== "owner-state" &&
    kind !== "execution" &&
    kind !== "git-ref" &&
    kind !== "file-line"
  ) {
    throw invalid(
      `Unknown await condition kind ${JSON.stringify(kind)}. Use milestone, owner-state, execution, git-ref or file-line.`,
    );
  }
  if (argv.length < 3) {
    throw invalid(`Condition ${kind} takes exactly 2 arguments after the condition kind.`);
  }
  const condition = parseConditionArgs(kind, argv[1], argv[2], cwd);

  let deadlineText: string | undefined;
  let pollText: string | undefined;
  for (let index = 3; index < argv.length; ) {
    const token = argv[index];
    if (token !== "--deadline" && token !== "--poll") {
      throw invalid(`Unexpected argument ${JSON.stringify(token)}. Only --deadline and --poll may follow the condition.`);
    }
    const value = argv[index + 1];
    if (value === undefined) throw invalid(`Missing value for ${token}.`);
    if (token === "--deadline") {
      if (deadlineText !== undefined) throw invalid("Duplicate --deadline.");
      deadlineText = value;
    } else {
      if (pollText !== undefined) throw invalid("Duplicate --poll.");
      pollText = value;
    }
    index += 2;
  }

  if (deadlineText === undefined) throw invalid("A --deadline duration is required.");
  const deadlineMs = parseDuration(deadlineText);
  const pollMs = pollText === undefined ? AWAIT_DEFAULT_POLL_MS : parseDuration(pollText);
  if (pollMs < 1_000) throw invalid("Poll interval must be at least 1s.");
  if (pollMs > deadlineMs) throw invalid("Poll interval must not be longer than the deadline.");

  return { condition, deadlineMs, pollMs };
}

export function awaitRequestFromParams(params: Record<string, unknown>, cwd: string): AwaitRequest {
  const kind = params.condition;
  if (typeof kind !== "string") {
    throw invalid("Parameter condition must name a condition kind.");
  }
  const text = (name: string): string => {
    const value = params[name];
    if (typeof value !== "string") throw invalid(`Parameter ${name} must be a string.`);
    return value;
  };
  const argv: string[] = [kind];
  switch (kind) {
    case "milestone":
      argv.push(text("implementation"), text("milestone"));
      break;
    case "owner-state":
    case "execution":
      argv.push(text("implementation"), text("state"));
      break;
    case "git-ref":
      argv.push(text("repo"), text("ref"));
      break;
    case "file-line":
      argv.push(text("path"), text("line"));
      break;
    default:
      throw invalid(
        `Unknown await condition kind ${JSON.stringify(kind)}. Use milestone, owner-state, execution, git-ref or file-line.`,
      );
  }
  const deadline = params.deadline;
  if (typeof deadline !== "string") throw invalid("Parameter deadline must be a duration string.");
  argv.push("--deadline", deadline);
  const poll = params.poll;
  if (poll !== undefined) {
    if (typeof poll !== "string") throw invalid("Parameter poll must be a duration string.");
    argv.push("--poll", poll);
  }
  return parseAwaitArgv(argv, cwd);
}

export function formatCondition(condition: AwaitCondition): string {
  switch (condition.kind) {
    case "milestone":
      return `milestone ${condition.implementation} ${condition.milestone}`;
    case "owner-state":
      return `owner-state ${condition.implementation} ${condition.state}`;
    case "execution":
      return `execution ${condition.implementation} ${condition.state}`;
    case "git-ref":
      return `git-ref ${condition.repo} ${condition.ref}`;
    case "file-line":
      return `file-line ${condition.path} ${condition.line}`;
    default:
      return assertNever(condition);
  }
}

export function matchesWholeLine(text: string, line: string): boolean {
  const expected = line.replace(/\s+$/u, "");
  return text.split("\n").some((candidate) => candidate.replace(/\s+$/u, "") === expected);
}

function canonicalPath(path: string): string {
  const absolute = resolve(path);
  const suffix: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = realpathSync(current);
      return suffix.length > 0 ? join(real, ...suffix.reverse()) : real;
    } catch (error) {
      const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : null;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        const detail = code ?? (error instanceof Error ? error.message : String(error));
        throw invalid(`Cannot resolve await file-line path ${JSON.stringify(path)}: ${detail}.`);
      }
      const parent = dirname(current);
      if (parent === current) return absolute;
      suffix.push(basename(current));
      current = parent;
    }
  }
}

export function selfReferenceRefusal(
  request: AwaitRequest,
  caller: AwaitCaller,
  probe: AwaitProbe,
): string | null {
  const callerSession = caller.sessionFile;
  if (!callerSession) return null;
  const condition = request.condition;
  switch (condition.kind) {
    case "file-line": {
      const target = canonicalPath(condition.path);
      if (target === canonicalPath(callerSession)) {
        return `Await refused: the file-line path ${JSON.stringify(condition.path)} is the caller's own session file.`;
      }
      const artifactsDir = canonicalPath(callerSession.replace(/\.jsonl$/, ""));
      const rel = relative(artifactsDir, target);
      if (rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))) {
        return `Await refused: the file-line path ${JSON.stringify(condition.path)} lies inside the caller's artifacts directory.`;
      }
      return null;
    }
    case "milestone":
    case "owner-state":
    case "execution": {
      let state: ImplementationState | null;
      try {
        state = probe.readImplementation(condition.implementation);
      } catch (error) {
        if (error instanceof CoordinationError) return null;
        throw error;
      }
      if (!state) return null;
      if (state.owner?.sessionFile === callerSession) {
        return `Await refused: ${condition.kind} names implementation "${condition.implementation}", whose current owner is the caller's session.`;
      }
      for (const worker of Object.values(state.workers)) {
        if (worker.status === "running" && worker.sessionFile === callerSession) {
          return `Await refused: ${condition.kind} names implementation "${condition.implementation}", which has a running worker in the caller's session.`;
        }
      }
      return null;
    }
    case "git-ref":
      return null;
    default:
      return assertNever(condition);
  }
}

type RegistryRead =
  | { kind: "present"; state: ImplementationState }
  | { kind: "not-held"; observation: AwaitObservation };

function readRegistry(implementation: string, probe: AwaitProbe): RegistryRead {
  try {
    const state = probe.readImplementation(implementation);
    if (state) return { kind: "present", state };
    return {
      kind: "not-held",
      observation: {
        held: false,
        state: { registry: "absent", detail: `implementation "${implementation}" is not in the registry` },
      },
    };
  } catch (error) {
    if (error instanceof CoordinationError) {
      return {
        kind: "not-held",
        observation: { held: false, state: { registry: "unreadable", detail: error.message } },
      };
    }
    throw error;
  }
}

export function observationErrorState(condition: AwaitCondition, message: string): AwaitState {
  switch (condition.kind) {
    case "milestone":
    case "owner-state":
    case "execution":
      return { registry: "unreadable", detail: message };
    case "git-ref":
      return { ref: condition.ref, fullName: null, sha: null, error: message };
    case "file-line":
      return { path: condition.path, exists: false, error: message };
    default:
      return assertNever(condition);
  }
}

export function observeCondition(condition: AwaitCondition, probe: AwaitProbe): AwaitObservation {
  switch (condition.kind) {
    case "milestone": {
      const read = readRegistry(condition.implementation, probe);
      if (read.kind === "not-held") return read.observation;
      const { established, detail } = probe.milestone(read.state, condition.milestone);
      return { held: established, state: { milestone: condition.milestone, established, detail } };
    }
    case "owner-state": {
      const read = readRegistry(condition.implementation, probe);
      if (read.kind === "not-held") return read.observation;
      const actual = read.state.owner?.status ?? "none";
      return { held: actual === condition.state, state: { ownerState: actual } };
    }
    case "execution": {
      const read = readRegistry(condition.implementation, probe);
      if (read.kind === "not-held") return read.observation;
      const actual = read.state.execution.state;
      return { held: actual === condition.state, state: { executionState: actual } };
    }
    case "git-ref": {
      const resolved = probe.resolveRef(condition.repo, condition.ref);
      const state: AwaitState =
        resolved.error === undefined
          ? { ref: condition.ref, fullName: resolved.fullName, sha: resolved.sha }
          : { ref: condition.ref, fullName: resolved.fullName, sha: resolved.sha, error: resolved.error };
      return {
        held:
          resolved.error === undefined && resolved.fullName !== null && resolved.fullName.startsWith("refs/"),
        state,
      };
    }
    case "file-line": {
      let text: string | null;
      try {
        text = probe.readText(condition.path);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return {
          held: false,
          state: { path: condition.path, exists: existsSync(condition.path), error: detail },
        };
      }
      if (text === null) return { held: false, state: { path: condition.path, exists: false } };
      return {
        held: matchesWholeLine(text, condition.line),
        state: { path: condition.path, exists: true },
      };
    }
    default:
      return assertNever(condition);
  }
}

export async function runAwait(
  request: AwaitRequest,
  deps: { probe: AwaitProbe; now(): number; sleep(ms: number): Promise<void> },
): Promise<AwaitResult> {
  const start = deps.now();
  const deadlineAt = start + request.deadlineMs;
  const condition = formatCondition(request.condition);
  for (;;) {
    const checkedAt = deps.now();
    let observation: AwaitObservation;
    try {
      observation = observeCondition(request.condition, deps.probe);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      observation = { held: false, state: observationErrorState(request.condition, message) };
    }
    if (observation.held) {
      return { held: true, outcome: "held", condition, state: observation.state, checkedAt, deadlineAt };
    }
    if (checkedAt >= deadlineAt) {
      return {
        held: false,
        outcome: "still waiting",
        condition,
        state: observation.state,
        checkedAt,
        deadlineAt,
      };
    }
    await deps.sleep(request.pollMs);
  }
}
