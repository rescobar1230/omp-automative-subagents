/**
 * `/blueprint <spec> [ref: <owner>/<repo>]` (issue #37): preflight, story
 * sizing, establishment of the first Manager, and the Supervisor hand-off.
 *
 * The command is the only entry point into a managed Blueprint run. Preflight
 * runs in the main session, in the order the brief fixes: session kind, the
 * extension's own tool surface, `task.maxRecursionDepth`, the derived slug, the
 * `to-blueprint` §1 checks, then the Spec.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import {
  IMPLEMENTATION_ID_MAX_LENGTH,
  listImplementationIds,
  readImplementation,
  type ImplementationState,
} from "../../core/coordination.ts";

import { establish, readPendingEstablishment } from "../actions/establish.ts";
import { blueprintRunMatcher } from "../actions/stop.ts";
import { classifyCaller } from "../caller.ts";
import type { CommandContext, ExtensionAPI } from "../host.ts";
import type { Runtime } from "../extension.ts";
import { errorMessage } from "../results.ts";

export const BLUEPRINT_COMMAND = "blueprint";

const MANAGER_AGENT = "mp-manager";
const STORIES_PER_SLICE = 10;
/** A run holds at most this many Slices; also the deepest Slice the id forms cover. */
const MAX_SLICES = 99;

const PLAN_IMPLEMENTATION_PREFIX = "blueprint-";
const PLAN_IMPLEMENTATION_SUFFIX = "-plan";
/**
 * The id suffix forms a run creates, evaluated at the deepest Slice: the
 * longest one sets the slug budget.
 */
const RUN_ID_SUFFIX_BUILDERS: ReadonlyArray<(slice: number) => string> = [
  () => PLAN_IMPLEMENTATION_SUFFIX,
  (slice) => `-s${slice}-manager`,
  (slice) => `-s${slice}-u99`,
  (slice) => `-s${slice}-amendment-q99`,
  (slice) => `-s${slice}-final-inspection`,
];
const LONGEST_RUN_ID_SUFFIX = Math.max(...RUN_ID_SUFFIX_BUILDERS.map((build) => build(MAX_SLICES).length));
/** Leaves room for `blueprint-` and the longest run id suffix inside the registry's id limit. */
const BLUEPRINT_SLUG_MAX =
  IMPLEMENTATION_ID_MAX_LENGTH - PLAN_IMPLEMENTATION_PREFIX.length - LONGEST_RUN_ID_SUFFIX;
const BLUEPRINT_SLUG_RE = new RegExp(`^[A-Za-z0-9][A-Za-z0-9._-]{0,${BLUEPRINT_SLUG_MAX - 1}}$`);

/** The policy documents every Supervisor prompt makes the session load. */
const SUPERVISOR_POLICY_FILES = [
  "/home/rigo/.omp/agent/skills/to-blueprint/SKILL.md",
  "/home/rigo/.omp/agent/blueprint/PROTOCOL.md",
  "/home/rigo/.omp/agent/skills/matt-pocock-delegation/SKILL.md",
  "/home/rigo/.omp/agent/skills/matt-pocock-delegation/HANDOVER.md",
];

export interface BlueprintCommandDeps {
  pi: ExtensionAPI;
  getRuntime(): Runtime | null;
  readMaxRecursionDepth(): Promise<number | null>;
}

/**
 * Read `task.maxRecursionDepth` through the host's settings scope. Any failure
 * reads as null so preflight can fail closed.
 */
export async function defaultReadMaxRecursionDepth(pi: ExtensionAPI): Promise<number | null> {
  try {
    const settings = pi.pi.settings;
    if (settings === undefined || settings === null) return null;
    // omp serves this subpath as a virtual module and resolves it only for a
    // literal specifier; a computed one escapes its loader and never resolves.
    // It stays a dynamic import because Node (the test runner) has no such
    // package, which the catch below reads as unreadable.
    const registry = await import("@oh-my-pi/pi-coding-agent/config/registry");
    const value = registry.lookup("task.maxRecursionDepth")?.get(settings);
    return Number.isInteger(value) ? (value as number) : null;
  } catch {
    return null;
  }
}

export function registerBlueprintCommand(pi: ExtensionAPI, deps: BlueprintCommandDeps): void {
  pi.registerCommand(BLUEPRINT_COMMAND, {
    description: "Start a managed Blueprint run: /blueprint <spec> [ref: <owner>/<repo>]",
    handler: (args, ctx) => runBlueprintCommand(args, ctx, deps),
  });
}

export async function runBlueprintCommand(
  args: string,
  ctx: CommandContext,
  deps: BlueprintCommandDeps,
): Promise<void> {
  if (ctx.agent.kind !== "main") {
    refuse(ctx, "/blueprint is available only in the main session; a subagent session cannot start a Blueprint run.");
    return;
  }
  if (!deps.pi.getActiveTools().includes("subagent_handover")) {
    refuse(
      ctx,
      "The managed-orchestration extension is not loaded or its tools are not active in this session; " +
        "enable it under `extensions:` in ~/.omp/agent/config.yml, then run /blueprint again.",
    );
    return;
  }
  const maxRecursionDepth = await deps.readMaxRecursionDepth();
  if (maxRecursionDepth === null) {
    refuse(
      ctx,
      "task.maxRecursionDepth could not be read; set it to 2 (or -1) in the omp settings so Managers can spawn " +
        "Drafters and Foremen can spawn Builders, then run /blueprint again.",
    );
    return;
  }
  if (maxRecursionDepth !== -1 && maxRecursionDepth < 2) {
    refuse(
      ctx,
      `task.maxRecursionDepth is ${maxRecursionDepth}; set it to at least 2 (or -1) so Managers can spawn ` +
        "Drafters and Foremen can spawn Builders, then run /blueprint again.",
    );
    return;
  }
  const slug = await deriveSlug(ctx, deps);
  if (slug === null) return;
  const { spec: specArg, ref } = parseBlueprintArguments(args);
  if (!(await checkGithubAuth(ctx, deps))) return;
  const spec = await resolveSpec(specArg, ctx, deps);
  if (spec === null) return;
  const stories = parseUserStories(spec.body);
  if (stories.length === 0) {
    refuse(
      ctx,
      `Spec "${spec.label}" has no numbered user stories under "## User Stories"; add them, then run /blueprint again.`,
    );
    return;
  }
  const active = stories.filter((story) => !story.superseded);
  const superseded = stories.filter((story) => story.superseded);
  if (active.length === 0) {
    refuse(
      ctx,
      `Spec "${spec.label}" has no active user stories under "## User Stories" (all ${stories.length} are ` +
        "superseded); mark at least one story active or remove its superseded marker, then run /blueprint again.",
    );
    return;
  }
  const sliceCount = Math.ceil(active.length / STORIES_PER_SLICE);
  if (sliceCount > MAX_SLICES) {
    refuse(
      ctx,
      `Spec "${spec.label}" needs ${sliceCount} Slices (${active.length} active user stories, at most ` +
        `${STORIES_PER_SLICE} per Slice), above the limit of ${MAX_SLICES}; supersede or remove stories so the ` +
        `run needs at most ${MAX_SLICES} Slices, then run /blueprint again.`,
    );
    return;
  }
  const runtime = deps.getRuntime();
  if (!runtime) {
    refuse(ctx, "/blueprint ran before the session started; run it again once this session is ready.");
    return;
  }
  const sizing: Sizing = { spec, ref, active, superseded, sliceCount };
  const runName = `${PLAN_IMPLEMENTATION_PREFIX}${slug}`;
  const registered = registeredRunImplementations(runtime.coordinationDir, slug);
  if (registered.length > 0) {
    // A run that already has implementations resumes: nothing new is
    // established, and the Supervisor reconciles the listed state first.
    ctx.ui.notify(
      `Blueprint run "${runName}" already has ${registered.length} registered implementation(s); nothing new was ` +
        "established. The resume prompt lists them with their registry state for reconciliation.",
      "info",
    );
    deps.pi.sendUserMessage(
      resumePrompt({ runName, coordinationDir: runtime.coordinationDir, registered, sizing, ctx }),
    );
    return;
  }
  const implementation = `${PLAN_IMPLEMENTATION_PREFIX}${slug}${PLAN_IMPLEMENTATION_SUFFIX}`;
  const coordinationDir = join(runtime.coordinationDir, implementation);
  const brief = managerBrief({ implementation, spec, ref, active, superseded, sliceCount, coordinationDir });
  const established = await establish({ implementation, agent: MANAGER_AGENT, task: brief }, ctx, runtime);
  if (established.details?.status !== "reserved") {
    refuse(ctx, `/blueprint could not establish "${implementation}": ${established.content[0]?.text ?? ""}`);
    return;
  }
  const generation = typeof established.details.generation === "number" ? established.details.generation : 0;
  ctx.ui.notify(summaryNotice(implementation, active, superseded, sliceCount), "info");
  deps.pi.sendUserMessage(
    supervisorPrompt({ implementation, generation, spec, ref, active, superseded, sliceCount, brief }),
  );
}

function ids(stories: BlueprintStory[]): string {
  return stories.length > 0 ? stories.map((story) => story.id).join(", ") : "none";
}

interface Sizing {
  spec: ResolvedSpec;
  ref: string | null;
  active: BlueprintStory[];
  superseded: BlueprintStory[];
  sliceCount: number;
}

function sizingLines(sizing: Sizing): string[] {
  return [
    `Spec: ${sizing.spec.label}`,
    ...(sizing.ref ? [`Ref repository: ${sizing.ref}`] : []),
    `Active user stories: ${sizing.active.length} (ids: ${ids(sizing.active)})`,
    `Superseded user stories: ${sizing.superseded.length} (ids: ${ids(sizing.superseded)})`,
    `Required Slices (Managers): ${sizing.sliceCount}`,
  ];
}

function managerBrief(sizing: Sizing & { implementation: string; coordinationDir: string }): string {
  return [
    `You are the first Manager of the Blueprint run "${sizing.implementation}".`,
    "",
    ...sizingLines(sizing),
    `Coordination directory: ${sizing.coordinationDir}/`,
    "",
    `Run \`to-blueprint\` §1–2 first: preflight and the Slice plan, cutting exactly ${sizing.sliceCount} ` +
      `Slices of at most ${STORIES_PER_SLICE} active stories each. End Blocked with the Slice plan for the ` +
      "Supervisor's user Approval.",
  ].join("\n");
}

function summaryNotice(
  implementation: string,
  active: BlueprintStory[],
  superseded: BlueprintStory[],
  sliceCount: number,
): string {
  return (
    `Blueprint run "${implementation}": active stories: ${active.length} (ids: ${ids(active)}); ` +
    `superseded stories: ${superseded.length} (ids: ${ids(superseded)}); required Slices: ${sliceCount}; ` +
    `implementation "${implementation}" reserved for agent ${MANAGER_AGENT}.`
  );
}

/** One registered implementation of the run; an unreadable registry stays listed. */
type RunImplementation =
  | { implementationId: string; state: ImplementationState }
  | { implementationId: string; error: string };

/**
 * The run's registered implementations in sorted id order, matched by the
 * exact matcher `stop` uses. A registry that fails to read is listed as
 * unreadable rather than silently skipped.
 */
function registeredRunImplementations(coordinationDir: string, slug: string): RunImplementation[] {
  const matcher = blueprintRunMatcher(slug);
  return listImplementationIds(coordinationDir)
    .filter((implementationId) => matcher.test(implementationId))
    .map((implementationId): RunImplementation => {
      try {
        const state = readImplementation(coordinationDir, implementationId);
        return state
          ? { implementationId, state }
          : { implementationId, error: "the registry is missing" };
      } catch (error) {
        return { implementationId, error: errorMessage(error) };
      }
    });
}

/** One resume-prompt line: registry state, execution state, supervision. */
function describeRunImplementation(
  entry: RunImplementation,
  ctx: CommandContext,
  coordinationDir: string,
): string {
  if ("error" in entry) {
    return `${entry.implementationId}: registry unreadable (${entry.error}); execution unknown; supervised by this session: unknown`;
  }
  const state = entry.state;
  const pending = state.owner
    ? null
    : readPendingEstablishment(coordinationDir, state.implementationId, state.generationHighWater);
  const owner = state.owner
    ? `owner generation ${state.owner.generation}, ${state.owner.status}`
    : pending
      ? `reserved for agent "${pending.agent}" generation ${pending.generation}`
      : "no owner and no open reservation";
  const supervised = classifyCaller(ctx, state) === "supervisor" ? "yes" : "no";
  return `${state.implementationId}: ${owner}; execution ${state.execution.state}; supervised by this session: ${supervised}`;
}

/** The Supervisor role and policy load both prompts open with. */
function supervisorHeader(params: { runName: string; resumed: boolean }): string[] {
  return [
    `You are the Supervisor of the ${params.resumed ? "resumed " : ""}managed Blueprint run "${params.runName}". ` +
      "Your only jobs are routing, user Approvals, integration, and pushing; you do no planning.",
    "",
    "Load these before acting:",
    ...SUPERVISOR_POLICY_FILES.map((path) => `- ${path}`),
  ];
}

function resumePrompt(params: {
  runName: string;
  coordinationDir: string;
  registered: RunImplementation[];
  sizing: Sizing;
  ctx: CommandContext;
}): string {
  return [
    ...supervisorHeader({ runName: params.runName, resumed: true }),
    "",
    ...sizingLines(params.sizing),
    "",
    `This run already has ${params.registered.length} registered implementation(s), listed with their registry ` +
      "state; nothing new was established:",
    ...params.registered.map((entry) => `- ${describeRunImplementation(entry, params.ctx, params.coordinationDir)}`),
    "",
    "Before any new establishment: run `subagent_handover` action=status for every implementation listed above, " +
      "then reconcile from the GitHub labels and git. Never establish an implementation id already listed. Never " +
      "restart a stopped or exited implementation without the user's decision. Ask the user about every " +
      "implementation this session does not supervise.",
  ].join("\n");
}

function supervisorPrompt(
  sizing: Sizing & { implementation: string; generation: number; brief: string },
): string {
  const taskCall = { agent: MANAGER_AGENT, task: sizing.brief };
  return [
    ...supervisorHeader({ runName: sizing.implementation, resumed: false }),
    "",
    ...sizingLines(sizing),
    "",
    `Implementation "${sizing.implementation}" is reserved for agent ${MANAGER_AGENT} (generation ${sizing.generation}). ` +
      "Issue exactly this task call once in the background:",
    "",
    `task ${JSON.stringify(taskCall)}`,
    "",
    "Then record the mandate with subagent_handover action=mandate.",
  ].join("\n");
}

export interface BlueprintArguments {
  spec: string;
  /** Optional `ref: <owner>/<repo>` carried into the Manager brief. */
  ref: string | null;
}

export function parseBlueprintArguments(args: string): BlueprintArguments {
  const trimmed = args.trim();
  const refMatch = /(?:^|\s)ref:\s*(\S+)\s*$/i.exec(trimmed);
  if (!refMatch) return { spec: trimmed, ref: null };
  return { spec: trimmed.slice(0, refMatch.index).trim(), ref: refMatch[1] };
}

export interface BlueprintStory {
  id: number;
  text: string;
  superseded: boolean;
}

/**
 * The Spec body's numbered stories under `## User Stories`, until the next
 * `## ` heading. A story is superseded when its text starts with `~~` or
 * carries a parenthesized marker beginning with "superseded"; the bare word
 * elsewhere never marks it (decisions.md, 2026-12-04).
 */
export function parseUserStories(body: string): BlueprintStory[] {
  const lines = body.split(/\r?\n/);
  const heading = lines.findIndex((line) => /^##\s+User Stories\s*$/i.test(line.trim()));
  if (heading < 0) return [];
  const stories: BlueprintStory[] = [];
  let current: BlueprintStory | null = null;
  for (const line of lines.slice(heading + 1)) {
    if (/^##\s+/.test(line.trim())) break;
    const item = /^\s*(\d+)\.\s+(.*)$/.exec(line);
    if (item) {
      current = { id: Number(item[1]), text: item[2].trim(), superseded: false };
      stories.push(current);
      continue;
    }
    if (current && line.trim()) current.text = `${current.text} ${line.trim()}`;
  }
  for (const story of stories) {
    story.superseded = story.text.startsWith("~~") || /\(\s*superseded\b/i.test(story.text);
  }
  return stories;
}

async function checkGithubAuth(ctx: CommandContext, deps: BlueprintCommandDeps): Promise<boolean> {
  if (!process.env.GH_TOKEN?.trim()) {
    refuse(ctx, "GH_TOKEN is not set; export a GitHub token in GH_TOKEN, then run /blueprint again.");
    return false;
  }
  const auth = await deps.pi.exec("gh", ["api", "user"], { cwd: ctx.cwd });
  if (auth.code !== 0) {
    const detail = auth.stderr.trim().slice(0, 200);
    refuse(
      ctx,
      `GitHub authentication failed (gh api user exited ${auth.code}${detail ? `: ${detail}` : ""}); ` +
        "run gh auth login or fix GH_TOKEN, then run /blueprint again.",
    );
    return false;
  }
  return true;
}

interface ResolvedSpec {
  body: string;
  label: string;
}

/**
 * `gh issue view` arguments for a Spec issue reference. `gh` accepts a number
 * or an issue URL but rejects `owner/repo#N`, so that form becomes
 * `N -R owner/repo`; anything else is passed through unchanged.
 */
function issueViewArgs(specArg: string): string[] {
  const qualified = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(specArg);
  const target = qualified ? [qualified[2], "-R", qualified[1]] : [specArg];
  return ["issue", "view", ...target, "--json", "body", "--jq", ".body"];
}

async function resolveSpec(
  specArg: string,
  ctx: CommandContext,
  deps: BlueprintCommandDeps,
): Promise<ResolvedSpec | null> {
  if (!specArg) {
    refuse(
      ctx,
      "Usage: /blueprint <spec> [ref: <owner>/<repo>], where <spec> is a file path, an issue number, " +
        "<owner>/<repo>#<number>, or an issue URL.",
    );
    return null;
  }
  const candidate = resolve(ctx.cwd, specArg);
  if (existsSync(candidate)) {
    try {
      return { body: readFileSync(candidate, "utf8"), label: specArg };
    } catch (error) {
      refuse(ctx, `Spec "${specArg}" could not be read (${errorMessage(error)}); pass a readable file path.`);
      return null;
    }
  }
  const result = await deps.pi.exec("gh", issueViewArgs(specArg), { cwd: ctx.cwd });
  if (result.code !== 0) {
    const detail = result.stderr.trim().slice(0, 200);
    refuse(
      ctx,
      `Spec issue "${specArg}" could not be read (gh issue view exited ${result.code}` +
        `${detail ? `: ${detail}` : ""}); check the issue reference, then run /blueprint again.`,
    );
    return null;
  }
  return { body: result.stdout, label: `issue ${specArg}` };
}

/** Kebab-case of the repository folder; the Blueprint implementation id's `<slug>`. */
export function blueprintSlug(folder: string): string {
  return folder
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

async function deriveSlug(ctx: CommandContext, deps: BlueprintCommandDeps): Promise<string | null> {
  const result = await deps.pi.exec("git", ["rev-parse", "--show-toplevel"], { cwd: ctx.cwd });
  const toplevel = result.code === 0 ? result.stdout.trim() : "";
  if (!toplevel) {
    refuse(
      ctx,
      "Cannot derive the blueprint slug: `git rev-parse --show-toplevel` failed in this directory; " +
        "run /blueprint from inside a git repository.",
    );
    return null;
  }
  const folder = basename(toplevel);
  const slug = blueprintSlug(folder);
  if (!BLUEPRINT_SLUG_RE.test(slug)) {
    refuse(
      ctx,
      `Repository folder name "${folder}" gives the blueprint slug "${slug}", which would overflow an implementation ` +
        `id: every id the run creates starts with "${PLAN_IMPLEMENTATION_PREFIX}", and the slug must start with an ` +
        `alphanumeric character, use only A-Za-z0-9._-, and be at most ${BLUEPRINT_SLUG_MAX} characters. ` +
        "Rename or shorten the repository folder, then run /blueprint again.",
    );
    return null;
  }
  return slug;
}

function refuse(ctx: CommandContext, message: string): void {
  ctx.ui.notify(message, "error");
}
